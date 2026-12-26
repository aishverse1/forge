import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { installDeps, runTests } from '../src/activities/sandbox.js';
import { runSandboxed } from '../src/sandbox/docker.js';
import { loadPolicy, NetworkPolicy, type NetworkPolicy as Policy } from '../src/sandbox/policy.js';

const dockerUp = (() => { try { execFileSync('docker', ['info'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const ROOT = path.resolve(import.meta.dirname, '..');
let policy: Policy;
beforeAll(async () => { policy = await loadPolicy(); });

const tmp = () => mkdtempSync(path.join(tmpdir(), 'forge-net-'));
const plain = tmp();
writeFileSync(path.join(plain, 'hello.txt'), 'hi');

/** Opens a raw CONNECT tunnel request to the stage proxy and prints the status line. */
const connectVia = (target: string) =>
  `node -e "const u=new URL(process.env.HTTPS_PROXY);const s=require('net').connect(u.port,u.hostname,()=>s.write('CONNECT ${target} HTTP/1.1\\r\\n\\r\\n'));s.on('data',d=>{console.log(String(d).split('\\r\\n')[0]);s.destroy()});s.on('error',e=>console.log('ERR',e.code))"`;
const direct = (url: string) =>
  `node -e "fetch('${url}',{signal:AbortSignal.timeout(4000)}).then(()=>console.log('REACHED'),e=>console.log('BLOCKED',e.cause?.code??e.name))"`;
const inStage = (stage: string, command: string, key: string) =>
  runSandboxed({ ticketId: 'NET-TEST', stage, runKey: `net-test:${key}`, workdir: plain, command, timeoutSec: 60 }, policy);

describe('network policy file', () => {
  it('loads and is deny-by-default with no ingress', () => {
    expect(policy.default).toBe('deny');
    expect(policy.ingress).toBe('none');
    expect(policy.stages['test']!.egress).toEqual([]);
    expect(policy.alwaysBlock).toContain('169.254.0.0/16');
  });
  it('rejects a policy that tries to allow by default', () => {
    expect(() => NetworkPolicy.parse({ ...policy, default: 'allow' })).toThrow();
  });
  it('rejects malformed egress entries', () => {
    expect(() => NetworkPolicy.parse({ ...policy, stages: { x: { egress: ['*'] } } })).toThrow();
  });
});

describe.skipIf(!dockerUp)('test stage: fully offline', () => {
  it('has no route anywhere and reaches nothing', async () => {
    const r = await inStage('test', `${direct('https://registry.npmjs.org')}; ${direct('http://169.254.169.254/')}; echo ROUTES=$(tail -n +2 /proc/net/route | wc -l)`, 'offline');
    expect(r.network).toBe('none');
    expect(r.output).not.toContain('REACHED');
    expect(r.output).toContain('ROUTES=0');
  });
  it('cannot change the host worktree and cannot see host files', async () => {
    const r = await inStage('test', 'echo pwned > hello.txt && cat hello.txt && test ! -e /Users', 'host');
    expect(r.exitCode).toBe(0);
    expect(readFileSync(path.join(plain, 'hello.txt'), 'utf8')).toBe('hi');
  });
  it('runs as non-root with no capabilities', async () => {
    const r = await inStage('test', 'id -u && grep CapEff /proc/self/status', 'caps');
    expect(r.output).toMatch(/^1000$/m);
    expect(r.output).toMatch(/CapEff:\s+0+$/m);
  });
  it('kills a command that runs past its timeout', async () => {
    const r = await runSandboxed({ ticketId: 'NET-TEST', stage: 'test', runKey: 'net-test:timeout', workdir: plain, command: 'sleep 60', timeoutSec: 2 }, policy);
    expect(r.timedOut).toBe(true);
  }, 30_000);
});

describe.skipIf(!dockerUp)('install stage: registry only, through the egress proxy', () => {
  it('reaches registry.npmjs.org and nothing else, and logs every decision', async () => {
    const r = await inStage('install', [
      connectVia('registry.npmjs.org:443'),
      connectVia('example.com:443'),
      connectVia('github.com:443'),
      connectVia('169.254.169.254:80'),
      connectVia('10.0.0.1:443'),
      direct('https://example.com'), // bypassing the proxy: no route
      'nslookup example.com >/dev/null 2>&1 && echo DNS-OK || echo DNS-BLOCKED',
    ].join('; '), 'egress');
    const lines = r.output.trim().split('\n');
    expect(r.network).toBe('proxy');
    expect(lines[0]).toContain('200');
    for (const i of [1, 2, 3, 4]) expect(lines[i]).toContain('403');
    expect(r.output).toContain('BLOCKED');
    expect(r.output).toContain('DNS-BLOCKED');
    const denied = r.egress.filter((e) => e.decision === 'deny').map((e) => e.target).sort();
    expect(denied).toEqual(['10.0.0.1:443', '169.254.169.254:80', 'example.com:443', 'github.com:443']);
    expect(r.egress.some((e) => e.decision === 'allow' && e.target === 'registry.npmjs.org:443')).toBe(true);
  }, 60_000);

  it('blocks an allowlisted name that resolves to a blocked address', async () => {
    const trap: Policy = { ...policy, stages: { ...policy.stages, trap: { egress: ['localhost:443'] } } };
    const r = await runSandboxed({ ticketId: 'NET-TEST', stage: 'trap', runKey: 'net-test:trap', workdir: plain, command: connectVia('localhost:443'), timeoutSec: 60 }, trap);
    expect(r.output).toContain('403');
    expect(r.egress[0]?.reason).toMatch(/internal-address|dns-failed/);
  }, 60_000);

  it('cannot reach another sandbox', async () => {
    const other = runSandboxed({ ticketId: 'OTHER', stage: 'install', runKey: 'net-test:other', workdir: plain, command: 'sleep 8', timeoutSec: 30 }, policy);
    await new Promise((r) => setTimeout(r, 3000));
    const r = await inStage('install', `node -e "require('net').connect(3128,'forge-proxy-'+process.argv[1]).on('connect',()=>console.log('REACHED')).on('error',e=>console.log('BLOCKED',e.code))" ${'x'}; nslookup forge-sbx-other >/dev/null 2>&1 && echo SEEN || echo UNSEEN`, 'isolation');
    await other;
    expect(r.output).not.toContain('REACHED');
    expect(r.output).toContain('UNSEEN');
  }, 60_000);
});

describe.skipIf(!dockerUp)('dependencies: lockfile-only install, cached, used offline', () => {
  const repo = tmp();
  cpSync(path.join(ROOT, 'fixtures', 'with-deps'), repo, { recursive: true });

  it('installs through the proxy, then reuses the cache, then tests offline', async () => {
    execFileSync('sh', ['-c', 'docker volume ls -q --filter name=forge-deps- | xargs docker volume rm -f'], { stdio: 'ignore' });
    const first = await installDeps({ workdir: repo, ticketId: 'DEPS-1', runKey: 'net-test:deps-1' });
    expect(first.status).toBe('installed');
    expect(first.egress.every((e) => e.target === 'registry.npmjs.org:443' && e.decision === 'allow')).toBe(true);
    const second = await installDeps({ workdir: repo, ticketId: 'DEPS-2', runKey: 'net-test:deps-2' });
    expect(second.status).toBe('cached');
    expect(second.volume).toBe(first.volume);
    const t = await runTests({ workdir: repo, ticketId: 'DEPS-1', command: 'npm test --silent', runKey: 'net-test:deps-test', depsVolume: first.volume });
    expect(t.network).toBe('none');
    expect(t.passed).toBe(true);
  }, 180_000);

  it('refuses to install without a lockfile', async () => {
    const noLock = tmp();
    writeFileSync(path.join(noLock, 'package.json'), JSON.stringify({ dependencies: { 'is-odd': '3.0.1' } }));
    const r = await installDeps({ workdir: noLock, ticketId: 'DEPS-3', runKey: 'net-test:nolock' });
    expect(r.status).toBe('failed');
    expect(r.reason).toMatch(/lockfile/);
  });
});
