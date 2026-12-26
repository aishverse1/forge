import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exec, must, runSandboxed, type EgressDecision } from './docker.js';
import type { NetworkPolicy } from './policy.js';

/**
 * Install stage. Dependencies come only from the lockfile (npm ci), install scripts
 * never run (--ignore-scripts), and the only reachable host is the npm registry.
 * The result is cached in a Docker volume keyed by the lockfile hash, so tickets on
 * the same lockfile skip the install entirely.
 */

export interface DepsResult {
  status: 'none' | 'cached' | 'installed' | 'failed';
  volume?: string;
  lockHash?: string;
  reason?: string;
  output?: string;
  egress: EgressDecision[];
}

export async function installDeps(
  input: { workdir: string; ticketId: string; runKey: string; timeoutSec?: number },
  policy: NetworkPolicy,
): Promise<DepsResult> {
  const pkgPath = path.join(input.workdir, 'package.json');
  if (!existsSync(pkgPath)) return { status: 'none', egress: [] };
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as Record<string, Record<string, string> | undefined>;
  const count = ['dependencies', 'devDependencies', 'optionalDependencies'].reduce((n, k) => n + Object.keys(pkg[k] ?? {}).length, 0);
  if (count === 0) return { status: 'none', egress: [] };

  const lockPath = path.join(input.workdir, 'package-lock.json');
  if (!existsSync(lockPath)) {
    return { status: 'failed', reason: 'package-lock.json is required: installs are lockfile-only', egress: [] };
  }
  const lockHash = createHash('sha256').update(await readFile(lockPath)).digest('hex').slice(0, 16);
  const volume = `forge-deps-${lockHash}`;
  const image = process.env['FORGE_SANDBOX_IMAGE'] ?? 'node:22-alpine';

  // inspect first: "docker run -v name:..." would silently create an unlabelled volume
  const exists = (await exec('docker', ['volume', 'inspect', volume], 15_000)).code === 0;
  if (exists) {
    const done = await exec('docker', ['run', '--rm', '--network', 'none', '-v', `${volume}:/cache:ro`, image, 'test', '-f', '/cache/.forge-complete'], 60_000);
    if (done.code === 0) return { status: 'cached', volume, lockHash, egress: [] };
  }

  // Fresh volume, owned by the sandbox user. This helper has no network and runs nothing from the repo.
  await must('docker', ['volume', 'create', '--label', 'forge=deps', volume]);
  await must('docker', ['run', '--rm', '--network', 'none', '-v', `${volume}:/cache`, image, 'sh', '-c', 'rm -rf /cache/* /cache/.forge-complete; chown 1000:1000 /cache']);

  const r = await runSandboxed({
    ticketId: input.ticketId, stage: 'install', runKey: input.runKey, workdir: input.workdir, timeoutSec: input.timeoutSec ?? 600,
    command: 'npm ci --ignore-scripts --no-audit --no-fund && cp -R node_modules /cache/node_modules && touch /cache/.forge-complete',
    volumes: [{ name: volume, target: '/cache', readOnly: false }],
  }, policy);
  if (r.exitCode !== 0 || r.timedOut) {
    return { status: 'failed', volume, lockHash, reason: r.timedOut ? 'install timed out' : `npm ci exited ${r.exitCode}`, output: r.output, egress: r.egress };
  }
  return { status: 'installed', volume, lockHash, egress: r.egress };
}
