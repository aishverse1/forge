/**
 * Live end-to-end run with the REAL claude CLI (uses a little subscription quota,
 * never API credits). Copies fixtures/calc (a repo whose add() subtracts) into
 * .demo/, starts a throwaway Temporal dev server and a worker, and runs one ticket
 * through every stage: understand, reproduce, build, sandboxed tests, review, sign-off.
 *
 * Usage: npm run demo [-- --code-model sonnet]
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client, Connection } from '@temporalio/client';

const { values } = parseArgs({ options: { 'fast-model': { type: 'string', default: 'haiku' }, 'code-model': { type: 'string', default: 'sonnet' }, repo: { type: 'string', default: 'mathkit' } } });
const DEMOS = {
  mathkit: {
    src: ['examples', 'mathkit'], test: 'npm test --silent',
    title: 'divide() returns Infinity instead of throwing',
    description: 'divide(1, 0) returns Infinity, and so does percent(5, 0). Dividing by zero should throw a RangeError so bad input does not silently flow into reports.',
  },
  calc: {
    src: ['fixtures', 'calc'], test: 'npm test --silent',
    title: 'add() returns the wrong result', description: 'Calling add(2, 3) returns -1 instead of 5. Fix add so it returns the sum.',
  },
} as const;
const demo = DEMOS[values.repo as keyof typeof DEMOS] ?? DEMOS.mathkit;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORK = path.join(ROOT, '.demo');
const PORT = 7298;
process.env['TEMPORAL_ADDRESS'] = `127.0.0.1:${PORT}`;
process.env['FORGE_TASK_QUEUE'] = 'forge-demo';
process.env['FORGE_DATA_DIR'] = path.join(WORK, 'data');
const { startTicket } = await import('../src/client.js');

const kids: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const killAll = () => { for (const k of kids) { try { process.kill(-k.pid!, 'SIGTERM'); } catch { /* gone */ } } };

rmSync(WORK, { recursive: true, force: true });
const repo = path.join(WORK, 'repo');
mkdirSync(WORK, { recursive: true });
cpSync(path.join(ROOT, ...demo.src), repo, { recursive: true, filter: (s) => !/node_modules|dist/.test(s) });
for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=demo', '-c', 'user.email=demo@localhost', 'commit', '-q', '-m', 'init']]) execFileSync('git', a, { cwd: repo });

kids.push(spawn('temporal', ['server', 'start-dev', '--headless', '--port', String(PORT), '--log-level', 'error'], { stdio: 'ignore', detached: true }));
let client: Client | undefined;
for (let i = 0; i < 60 && !client; i++) {
  try { client = new Client({ connection: await Connection.connect({ address: `127.0.0.1:${PORT}` }) }); } catch { await sleep(500); }
}
if (!client) throw new Error('Temporal did not start');
kids.push(spawn(path.join(ROOT, 'node_modules', '.bin', 'tsx'), [path.join(ROOT, 'src', 'worker.ts')], {
  cwd: ROOT, detached: true, stdio: 'ignore',
  // the demo uses the real claude CLI but never your real Linear or GitHub
  env: { ...process.env, FORGE_NO_DOTENV: '1', FORGE_TRACKER: 'local', FORGE_PR_PROVIDER: 'local', LINEAR_API_KEY: '' },
}));

try {
  const handle = await startTicket({
    ticketId: 'DEMO-1', revision: 1, title: demo.title, description: demo.description,
    repoPath: repo, baseRef: 'main', testCommand: demo.test, worktreeRoot: path.join(WORK, 'worktrees'),
    models: { understand: values['fast-model'], reproduce: values['code-model'], build: values['code-model'], review: values['code-model'] },
  }, client);
  console.log(`started ${handle.workflowId}; waiting (Ctrl-C to stop)…`);
  const result = await handle.result();
  const s = result.status;
  console.log(`\noutcome: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}, loops: ${result.loops}, files: ${result.filesChanged.join(', ')}`);
  console.log('\nsteps:');
  for (const x of s.steps) console.log(`  ${x.step.padEnd(12)} ${String(x.turns).padStart(3)} turns  ${String(x.outputTokens).padStart(6)} out tokens  ${(x.durationMs / 1000).toFixed(1)}s${x.permissionDenials ? `  ${x.permissionDenials} tool denials` : ''}`);
  console.log('\ntests:');
  for (const x of s.tests) console.log(`  ${x.label.padEnd(12)} ${x.passed ? 'pass' : 'FAIL'}  (deps ${x.deps}, network ${x.network})`);
  console.log('\nnetwork:');
  for (const e of s.egress) console.log(`  ${e.stage.padEnd(8)} ${e.decision.padEnd(5)} ${e.target}${e.reason ? ` (${e.reason})` : ''}`);
  console.log('\nticket comments:');
  for (const l of readFileSync(path.join(WORK, 'data', 'notifications.jsonl'), 'utf8').trim().split('\n')) {
    const n = JSON.parse(l);
    console.log(`  ${n.state ? `[${n.state}] ` : ''}${n.text.replace(/\n/g, '\n    ')}`);
  }
  if (result.pullRequest) {
    const ledger = JSON.parse(readFileSync(path.join(WORK, 'data', 'pull-requests.json'), 'utf8'));
    const pr = Object.values(ledger)[0] as { title: string; body: string };
    console.log(`\n── PR: ${pr.title} ──\n${pr.body}`);
  }
  const wt = path.join(WORK, 'worktrees', 'DEMO-1-r1');
  console.log('\n── git log ──\n' + execFileSync('git', ['log', '--oneline', 'main..HEAD'], { cwd: wt }));
  console.log('── diff ──\n' + execFileSync('git', ['diff', 'main', 'HEAD'], { cwd: wt }));
} finally {
  killAll();
}
process.exit(0);
