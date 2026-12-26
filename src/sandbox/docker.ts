import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import { egressFor, type NetworkPolicy } from './policy.js';

/**
 * Runs one command in a throwaway container, under the network policy for its stage.
 *
 * Isolation for every run: non-root, all capabilities dropped, no-new-privileges,
 * read-only root filesystem, tmpfs /tmp, CPU / memory / pid limits. Nothing from the
 * host is bind-mounted: the worktree is streamed in as a tar on stdin.
 *
 * Network:
 *  - stage egress []      -> --network none (no interfaces at all)
 *  - stage egress [hosts] -> a fresh --internal Docker network for this run only, shared
 *    with nothing but a forge egress proxy. The proxy is the only container with a route
 *    out, allows HTTPS CONNECT to the listed hosts, and logs every decision. Ingress: none
 *    (no published ports; other runs live on other networks and can't resolve or reach it).
 */

const IMAGE = () => process.env['FORGE_SANDBOX_IMAGE'] ?? 'node:22-alpine';
const EGRESS_NET = 'forge-egress';
const PROXY_SCRIPT = fileURLToPath(new URL('../../sandbox/egress-proxy.mjs', import.meta.url));
const OUTPUT_TAIL = 6_000;

export interface EgressDecision {
  ts: string;
  decision: 'allow' | 'deny';
  target: string;
  reason?: string;
  ip?: string;
  bytesUp?: number;
  bytesDown?: number;
}

export interface SandboxRun {
  ticketId: string;
  stage: string;
  /** stable per logical run, so a retried attempt first removes its own leftovers */
  runKey: string;
  workdir: string;
  command: string;
  timeoutSec: number;
  volumes?: { name: string; target: string; readOnly: boolean }[];
}

export interface SandboxResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
  network: 'none' | 'proxy';
  egress: EgressDecision[];
}

export const runId = (runKey: string) => createHash('sha256').update(runKey).digest('hex').slice(0, 16);

export async function runSandboxed(run: SandboxRun, policy: NetworkPolicy): Promise<SandboxResult> {
  const allow = egressFor(policy, run.stage);
  const id = runId(run.runKey);
  const names = { box: `forge-sbx-${id}`, net: `forge-net-${id}`, proxy: `forge-proxy-${id}` };
  await teardown(names);

  const started = Date.now();
  let netArgs = ['--network', 'none'];
  if (allow.length > 0) {
    await startProxy(names, run, allow, policy.alwaysBlock);
    const px = `http://${names.proxy}:3128`;
    netArgs = ['--network', names.net];
    for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'npm_config_https_proxy', 'npm_config_proxy']) netArgs.push('-e', `${k}=${px}`);
  }

  try {
    const args = [
      'run', '--rm', '-i', '--name', names.box,
      '--label', `forge.ticket=${run.ticketId}`, '--label', `forge.stage=${run.stage}`,
      ...netArgs,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,exec,size=1g',
      '--pids-limit', '256', '--memory', '1g', '--cpus', '2',
      '--user', '1000:1000',
      '-e', 'HOME=/tmp', '-e', 'npm_config_cache=/tmp/.npm', '-e', 'CI=1',
      ...(run.volumes ?? []).flatMap((v) => ['-v', `${v.name}:${v.target}${v.readOnly ? ':ro' : ''}`]),
      '-w', '/tmp', IMAGE(),
      'sh', '-c', `mkdir /tmp/w && tar -xf - -C /tmp/w && cd /tmp/w && ${run.command}`,
    ];
    const tar = spawn('tar', ['-C', path.resolve(run.workdir), '--exclude=./node_modules', '--exclude=./.git', '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const r = await exec('docker', args, run.timeoutSec * 1000, () => exec('docker', ['kill', names.box], 10_000), tar.stdout);
    const egress = allow.length > 0 ? parseProxyLog((await exec('docker', ['logs', names.proxy], 15_000)).out) : [];
    return {
      exitCode: r.code, timedOut: r.timedOut,
      output: r.out.length > OUTPUT_TAIL ? `…${r.out.slice(-OUTPUT_TAIL)}` : r.out,
      durationMs: Date.now() - started, network: allow.length > 0 ? 'proxy' : 'none', egress,
    };
  } finally {
    await teardown(names);
  }
}

async function startProxy(names: { net: string; proxy: string }, run: SandboxRun, allow: string[], block: string[]) {
  if ((await exec('docker', ['network', 'inspect', EGRESS_NET], 15_000)).code !== 0) {
    await must('docker', ['network', 'create', '--label', 'forge=egress', EGRESS_NET]);
  }
  await must('docker', ['network', 'create', '--internal', '--label', `forge.ticket=${run.ticketId}`, names.net]);
  await must('docker', [
    'run', '-d', '--name', names.proxy, '--network', EGRESS_NET,
    '--label', `forge.ticket=${run.ticketId}`,
    '-e', `ALLOW=${allow.join(',')}`, '-e', `BLOCK=${block.join(',')}`,
    '-e', `TICKET=${run.ticketId}`, '-e', `STAGE=${run.stage}`,
    '-v', `${PROXY_SCRIPT}:/proxy.mjs:ro`,
    '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '1000:1000',
    '--memory', '128m', '--pids-limit', '64',
    IMAGE(), 'node', '/proxy.mjs',
  ]);
  await must('docker', ['network', 'connect', names.net, names.proxy]);
  for (let i = 0; i < 50; i++) {
    if ((await exec('docker', ['logs', names.proxy], 5_000)).out.includes('"listening"')) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('egress proxy did not start');
}

async function teardown(names: { box: string; net: string; proxy: string }) {
  await exec('docker', ['rm', '-f', names.box, names.proxy], 30_000);
  await exec('docker', ['network', 'rm', names.net], 30_000);
}

export function parseProxyLog(text: string): EgressDecision[] {
  const out: EgressDecision[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line) as Partial<EgressDecision> & { decision?: string };
      if (o.decision === 'allow' || o.decision === 'deny') {
        out.push({ ts: String(o.ts), decision: o.decision, target: String(o.target), reason: o.reason, ip: o.ip, bytesUp: o.bytesUp, bytesDown: o.bytesDown });
      }
    } catch { /* not a decision line */ }
  }
  return out;
}

export async function must(cmd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  const r = await exec(cmd, args, timeoutMs);
  if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed (${r.code}): ${r.out.slice(-500)}`);
  return r.out;
}

export function exec(cmd: string, args: string[], timeoutMs: number, onTimeout?: () => Promise<unknown>, stdin?: NodeJS.ReadableStream | null) {
  return new Promise<{ code: number | null; out: string; timedOut: boolean }>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (stdin && child.stdin) {
      child.stdin.on('error', () => { /* container exited before reading everything */ });
      stdin.pipe(child.stdin);
    }
    let out = '';
    let timedOut = false;
    child.stdout!.on('data', (d: Buffer) => (out += d));
    child.stderr!.on('data', (d: Buffer) => (out += d));
    let ctx: Context | undefined;
    try { ctx = Context.current(); } catch { /* outside an activity (unit tests) */ }
    const beat = setInterval(() => ctx?.heartbeat(), 2_000);
    const timer = setTimeout(() => {
      timedOut = true;
      void (onTimeout ? onTimeout() : Promise.resolve()).finally(() => child.kill('SIGKILL'));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); clearInterval(beat); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); clearInterval(beat); resolve({ code, out, timedOut }); });
  });
}
