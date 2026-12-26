/**
 * npm run doctor: checks everything forge needs, without printing any secret.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { Connection } from '@temporalio/client';
import { TEMPORAL_ADDRESS } from './config.js';
import { loadPolicy } from './sandbox/policy.js';

const exec = promisify(execFile);
if (existsSync('.env')) process.loadEnvFile('.env');

type Result = { ok: boolean | 'warn'; name: string; detail: string; fix?: string };
const results: Result[] = [];
const check = async (name: string, fn: () => Promise<string>, fix?: string, warnOnly = false) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (e) { results.push({ ok: warnOnly ? 'warn' : false, name, detail: (e as Error).message.split('\n')[0]!.slice(0, 160), fix }); }
};
const run = async (cmd: string, args: string[]) => (await exec(cmd, args, { timeout: 20_000 })).stdout.trim();
const env = process.env;
const tracker = env['FORGE_TRACKER'] === 'linear' ? 'linear' : 'local';
const prs = env['FORGE_PR_PROVIDER'] === 'github' ? 'github' : 'local';

await check('node >= 22', async () => {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) throw new Error(`node ${process.versions.node}`);
  return process.versions.node;
}, 'install Node 22+');
await check('docker running', () => run('docker', ['info', '--format', '{{.ServerVersion}} ({{.OperatingSystem}})']), 'start Colima: colima start');
await check('sandbox image', () => run('docker', ['image', 'inspect', '--format', '{{.Id}}', env['FORGE_SANDBOX_IMAGE'] ?? 'node:22-alpine']).then((s) => s.slice(7, 19)), 'docker pull node:22-alpine');
await check('network policy', async () => { const p = await loadPolicy(); return `default ${p.default}, ingress ${p.ingress}, stages: ${Object.keys(p.stages).join(', ')}`; });
await check('temporal CLI', () => run('temporal', ['--version']), 'brew install temporal');
await check(`temporal server at ${TEMPORAL_ADDRESS}`, async () => {
  const c = await Promise.race([Connection.connect({ address: TEMPORAL_ADDRESS }), new Promise<never>((_, r) => setTimeout(() => r(new Error('not reachable')), 3000))]);
  await c.close();
  return 'reachable';
}, 'mkdir -p ~/.forge && temporal server start-dev --db-filename ~/.forge/temporal.db   (in its own terminal)');
await check('claude CLI', () => run('claude', ['--version']), 'install Claude Code and log in');
await check('ANTHROPIC_API_KEY not in .env', async () => {
  if (env['ANTHROPIC_API_KEY']) return 'set in your shell, but forge strips it before calling claude (subscription only)';
  return 'not set (good: claude uses your subscription)';
});

if (prs === 'github' || tracker === 'linear' || env['FORGE_REPOS']) {
  await check('gh logged in', () => run('gh', ['api', 'user', '--jq', '.login']), 'gh auth login');
}
await check('FORGE_REPOS allowlist', async () => {
  const repos = (env['FORGE_REPOS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!repos.length) throw new Error('empty: intake will refuse every ticket');
  for (const r of repos) await run('gh', ['repo', 'view', r, '--json', 'name']).catch(() => { throw new Error(`${r}: not found or no access`); });
  return repos.join(', ');
}, 'set FORGE_REPOS=owner/name in .env (the repo must exist and gh must see it)', tracker === 'local' && prs === 'local');
await check('PR provider', async () => prs === 'github' ? 'github (real PRs via gh)' : 'local ledger (.forge-data/pull-requests.json)');
await check('tracker', async () => {
  if (tracker === 'local') return 'local file tracker (.forge-data/tracker.json)';
  const key = env['LINEAR_API_KEY'];
  if (!key) throw new Error('FORGE_TRACKER=linear but LINEAR_API_KEY is empty');
  const { LinearClient } = await import('@linear/sdk');
  const me = await new LinearClient({ apiKey: key }).viewer;
  return `linear, authenticated as ${me.name} (key ending …${key.slice(-4)})`;
}, 'put LINEAR_API_KEY in .env (Linear → Settings → Security & access → Personal API keys)');
if (tracker === 'linear' && env['LINEAR_API_KEY']) {
  await check(`label "${env['FORGE_LINEAR_LABEL'] ?? 'forge'}" exists in Linear`, async () => {
    const { LinearClient } = await import('@linear/sdk');
    const labels = await new LinearClient({ apiKey: env['LINEAR_API_KEY'] }).issueLabels({ filter: { name: { eqIgnoreCase: env['FORGE_LINEAR_LABEL'] ?? 'forge' } } });
    if (!labels.nodes.length) throw new Error('not found');
    return 'found';
  }, 'create a label named "forge" in Linear', true);
}

const icon = (r: Result) => (r.ok === true ? '✓' : r.ok === 'warn' ? '!' : '✗');
for (const r of results) {
  console.log(`${icon(r)} ${r.name.padEnd(34)} ${r.detail}`);
  if (r.ok !== true && r.fix) console.log(`  → ${r.fix}`);
}
const failed = results.filter((r) => r.ok === false).length;
console.log(failed ? `\n${failed} problem(s) to fix` : '\nall good');
process.exit(failed ? 1 : 0);
