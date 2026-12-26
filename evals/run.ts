/**
 * Eval runner. For every valid task (evals/tasks/*) with ticket text (evals/tickets.json),
 * runs k trials of
 *   forge:    the real workflow (real claude on the subscription, real sandbox, local tracker/PRs)
 *   baseline: one plain `claude -p` with the same model and the same file tools, no pipeline
 * and grades each with the hidden tests in the sandbox. Results append to
 * ~/.forge/eval-work/results.jsonl; the run is resumable (finished trials are skipped,
 * forge workflows live in a Temporal dev server with an on-disk database).
 *
 * Usage: npm run eval -- [--trials 3] [--only ufo-5cd9e67,pathe-e78663c] [--system forge|baseline|both] [--limit 5] [--variant v2]
 *   --variant v2 records forge runs as system "forge-v2", so a changed pipeline is measured next to the old one
 * Then:  npm run eval:report   (writes RESULTS.md)
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client, Connection } from '@temporalio/client';
import { detectQuotaHit } from '../src/activities/quota.js';
import { installDeps, runTests } from '../src/activities/sandbox.js';
import { applyHiddenTests, git, loadTask, materialize, TASKS, TEST_COMMAND, EVALS, type Task } from './lib.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
import { RESULTS, WORK } from './paths.js';
const PORT = 7297;
const ADDRESS = `127.0.0.1:${PORT}`;
const QUEUE = 'forge-eval';
const MODEL = process.env['FORGE_EVAL_MODEL'] ?? 'sonnet';
const FAST_MODEL = process.env['FORGE_EVAL_FAST_MODEL'] ?? 'haiku';
/** what an absent reporter says when forge asks a question */
const NO_MORE_INFO = 'No further information is available beyond the ticket. Use your best judgement.';

const { values } = parseArgs({
  options: {
    trials: { type: 'string', default: '3' }, only: { type: 'string' }, system: { type: 'string', default: 'both' },
    limit: { type: 'string' }, 'baseline-bin': { type: 'string' }, variant: { type: 'string' },
  },
});

process.env['TEMPORAL_ADDRESS'] = ADDRESS;
process.env['FORGE_TASK_QUEUE'] = QUEUE;
const { startTicket } = await import('../src/client.js');

export interface EvalResult {
  /** 'forge', 'baseline', or 'forge-<variant>' for a later version of the pipeline */
  task: string; trial: number; system: string;
  /** version of the ticket text (evals/tickets.json); results for older versions are ignored */
  ticketVersion?: number;
  /** forge: ready/escalated; baseline: done/error */
  outcome: string;
  /** the hidden tests pass on what the system produced */
  hiddenPass: boolean;
  /** forge: READY and hidden tests pass; baseline: hidden tests pass */
  success: boolean;
  durationMs: number; outputTokens: number; inputTokens: number; costUsdEstimate: number;
  loops?: number; clarifications?: number; claudeCalls: number; quotaPauses?: number;
  filesChanged: string[]; reason?: string; graderOutput?: string; at: string;
}

const done = new Set(existsSync(RESULTS) ? readFileSync(RESULTS, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return `${r.system}:${r.task}:v${r.ticketVersion ?? 1}:${r.trial}`; }) : []);
const record = (r: EvalResult) => { mkdirSync(WORK, { recursive: true }); appendFileSync(RESULTS, JSON.stringify(r) + '\n'); done.add(`${r.system}:${r.task}:v${r.ticketVersion ?? 1}:${r.trial}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const children: ChildProcess[] = [];
const FORGE = values.variant ? `forge-${values.variant}` : 'forge';

type EvalTask = Task & { title: string; description: string; version?: number };
function tasks(): EvalTask[] {
  const tickets: Record<string, { title: string; description: string; version?: number }> = JSON.parse(readFileSync(path.join(EVALS, 'tickets.json'), 'utf8'));
  let ids = readdirSync(TASKS).filter((id) => existsSync(path.join(TASKS, id, 'task.json')));
  if (values.only) ids = ids.filter((id) => values.only!.split(',').includes(id));
  const out = ids.map(loadTask).filter((t) => t.validation && t.validation.basePasses && t.validation.hiddenFailsOnBase && t.validation.hiddenPassesWithFix && tickets[t.id])
    .map((t) => ({ ...t, ...tickets[t.id]! }));
  return values.limit ? out.slice(0, Number(values.limit)) : out;
}

/** Grades a working tree: hidden tests copied in, full suite run offline in the sandbox. */
async function grade(task: Task, tree: string, label: string): Promise<{ pass: boolean; output: string }> {
  const dir = path.join(WORK, 'grade', label);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.dirname(dir), { recursive: true });
  execFileSync('cp', ['-R', tree, dir]);
  rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
  applyHiddenTests(task, dir);
  const deps = await installDeps({ workdir: dir, ticketId: `grade-${task.id}`, runKey: `eval-grade:${label}:install` });
  if (deps.status === 'failed') return { pass: false, output: `install failed: ${deps.reason}` };
  const t = await runTests({ workdir: dir, ticketId: `grade-${task.id}`, command: TEST_COMMAND, runKey: `eval-grade:${label}:test`, depsVolume: deps.volume, timeoutSec: 300 });
  rmSync(dir, { recursive: true, force: true });
  return { pass: t.passed, output: t.output.slice(-2000) };
}

// ── forge ──────────────────────────────────────────────────────────────────────
async function startInfra(): Promise<Client> {
  const db = path.join(WORK, 'temporal.db');
  mkdirSync(WORK, { recursive: true });
  const up = await Connection.connect({ address: ADDRESS, connectTimeout: 1000 }).then((c) => c, () => undefined);
  if (!up) children.push(spawn('temporal', ['server', 'start-dev', '--headless', '--port', String(PORT), '--db-filename', db, '--log-level', 'error'], { stdio: 'ignore', detached: true }));
  const env = {
    ...process.env, FORGE_NO_DOTENV: '1', FORGE_TRACKER: 'local', FORGE_PR_PROVIDER: 'local', LINEAR_API_KEY: '',
    FORGE_DATA_DIR: path.join(WORK, 'data'), TEMPORAL_ADDRESS: ADDRESS, FORGE_TASK_QUEUE: QUEUE,
  };
  for (let i = 0; i < 60; i++) {
    try {
      const client = new Client({ connection: await Connection.connect({ address: ADDRESS }) });
      const w = spawn(path.join(ROOT, 'node_modules', '.bin', 'tsx'), [path.join(ROOT, 'src', 'worker.ts')], { cwd: ROOT, env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
      w.stderr?.on('data', (d) => { const s = String(d); if (/Error|ERROR/.test(s) && !/Workflow bundle/.test(s)) process.stderr.write(`[worker] ${s.slice(0, 500)}`); });
      children.push(w);
      return client;
    } catch { await sleep(500); }
  }
  throw new Error('Temporal dev server did not come up');
}

async function runForge(client: Client, task: EvalTask, trial: number): Promise<EvalResult> {
  // a corrected ticket text gets a new version, so its runs never reuse the old workflows
  const ticketId = `${task.id}${task.version ? `-v${task.version}` : ''}${values.variant ? `-${values.variant}` : ''}-t${trial}`;
  const repo = path.join(WORK, 'repos', ticketId);
  const worktreeRoot = path.join(WORK, 'worktrees');
  const wid = `ticket-${ticketId}-r1`;
  const exists = await client.workflow.getHandle(wid).describe().then(() => true, () => false);
  if (!exists) { rmSync(path.join(worktreeRoot, `${ticketId}-r1`), { recursive: true, force: true }); materialize(task, repo); }
  const h = await startTicket({
    ticketId, revision: 1, title: task.title, description: task.description, repoPath: repo, baseRef: 'main',
    testCommand: TEST_COMMAND, worktreeRoot, clarificationTimeout: '1 hour',
    models: { understand: FAST_MODEL, reproduce: MODEL, build: MODEL, review: MODEL },
    tags: { eval: task.id, trial: String(trial) },
  }, client);
  // an absent reporter: any question gets "no more information"
  let signaled = false; // once per question round
  const timer = setInterval(async () => {
    try {
      const s: any = await h.query('status');
      if (s.phase !== 'needs_clarification') { signaled = false; return; }
      if (!signaled) { signaled = true; await h.signal('clarify', NO_MORE_INFO); }
    } catch { /* finished */ }
  }, 3000);
  const result: any = await h.result().finally(() => clearInterval(timer));
  const s = result.status;
  const tree = path.join(worktreeRoot, `${ticketId}-r1`);
  const g = existsSync(tree) ? await grade(task, tree, `forge-${ticketId}`) : { pass: false, output: 'no worktree' };
  const sum = (k: string) => s.steps.reduce((a: number, x: any) => a + (x[k] ?? 0), 0);
  return {
    task: task.id, ticketVersion: task.version ?? 1, trial, system: FORGE, outcome: result.outcome, hiddenPass: g.pass, success: result.outcome === 'ready' && g.pass,
    durationMs: Date.parse((await h.describe()).closeTime?.toISOString() ?? new Date().toISOString()) - Date.parse((await h.describe()).startTime.toISOString()),
    outputTokens: sum('outputTokens'), inputTokens: sum('inputTokens') + sum('cacheReadTokens'), costUsdEstimate: sum('costUsdEstimate'),
    loops: result.loops, clarifications: result.clarifications, claudeCalls: s.steps.length, quotaPauses: s.quotaPauses,
    filesChanged: result.filesChanged, reason: result.reason, graderOutput: g.pass ? undefined : g.output, at: new Date().toISOString(),
  };
}

// ── baseline: one plain claude -p, same model, same file tools ─────────────────
async function runBaseline(task: EvalTask, trial: number): Promise<EvalResult> {
  const repo = path.join(WORK, 'baseline', `${task.id}${task.version ? `-v${task.version}` : ''}-t${trial}`);
  materialize(task, repo);
  const tools = 'Read,Grep,Glob,Edit,Write';
  const prompt = `Fix this bug, reported in a ticket. Edit the code in this repository; add or update tests if useful.\n\nTitle: ${task.title}\n\n${task.description}`;
  const env = { ...process.env };
  delete env['ANTHROPIC_API_KEY'];
  const started = Date.now();
  for (;;) {
    const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const p = spawn(values['baseline-bin'] ?? 'claude', ['-p', '--output-format', 'json', '--max-turns', '60', '--permission-mode', 'dontAsk', '--tools', tools, '--allowedTools', tools, '--strict-mcp-config', '--model', MODEL], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      p.stdout.on('data', (d) => (stdout += d)); p.stderr.on('data', (d) => (stderr += d));
      p.on('error', (err) => resolve({ code: -1, stdout: '', stderr: String(err) }));
      p.on('close', (code) => resolve({ code, stdout, stderr }));
      p.stdin.end(prompt);
    });
    // the CLI can vanish for a moment while it auto-updates: wait instead of recording a failure
    if (out.code === -1) { if (Date.now() - started > 30 * 60_000) throw new Error(`claude not runnable: ${out.stderr}`); console.log(`  claude not runnable (${out.stderr.slice(0, 80)}), retrying in 60s`); await sleep(60_000); continue; }
    let json: any; try { json = JSON.parse(out.stdout); } catch { json = undefined; }
    const quota = detectQuotaHit(`${json?.result ?? ''}\n${out.stderr}`);
    if (quota) { console.log(`  quota (${quota.limit}), sleeping until ${quota.resetAt.toISOString()}`); await sleep(Math.max(60_000, quota.resetAt.getTime() - Date.now())); rmSync(repo, { recursive: true, force: true }); materialize(task, repo); continue; }
    git(repo, 'add', '-A');
    const changed = git(repo, 'diff', '--cached', '--name-only').split('\n').filter(Boolean);
    const g = await grade(task, repo, `baseline-${task.id}-t${trial}`);
    return {
      task: task.id, ticketVersion: task.version ?? 1, trial, system: 'baseline', outcome: out.code === 0 && json && !json.is_error ? 'done' : 'error', hiddenPass: g.pass, success: g.pass,
      durationMs: Date.now() - started, outputTokens: json?.usage?.output_tokens ?? 0,
      inputTokens: (json?.usage?.input_tokens ?? 0) + (json?.usage?.cache_creation_input_tokens ?? 0) + (json?.usage?.cache_read_input_tokens ?? 0),
      costUsdEstimate: json?.total_cost_usd ?? 0, claudeCalls: 1, filesChanged: changed, graderOutput: g.pass ? undefined : g.output,
      reason: out.code === 0 ? undefined : (json?.result ?? out.stderr).slice(0, 300), at: new Date().toISOString(),
    };
  }
}

async function main() {
  // fail fast if the CLI is missing, instead of recording a wrong result for every task
  try { execFileSync(values['baseline-bin'] ?? 'claude', ['--version'], { stdio: 'pipe' }); } catch (e) {
    throw new Error(`the claude CLI is not runnable (${String(e).split('\n')[0]}); reinstall it, then run this again`);
  }
  const list = tasks();
  const k = Number(values.trials);
  const sys = values.system!;
  console.log(`${list.length} tasks × ${k} trials, systems: ${sys}, model ${MODEL}`);
  const client = sys === 'baseline' ? undefined : await startInfra();
  for (let trial = 1; trial <= k; trial++) {
    for (const task of list) {
      for (const system of ['forge', 'baseline'] as const) {
        if (sys !== 'both' && sys !== system) continue;
        if (done.has(`${system === 'forge' ? FORGE : system}:${task.id}:v${task.version ?? 1}:${trial}`)) continue;
        const t0 = Date.now();
        try {
          const r = system === 'forge' ? await runForge(client!, task, trial) : await runBaseline(task, trial);
          record(r);
          console.log(`${system.padEnd(8)} ${task.id} t${trial}: ${r.success ? 'PASS' : 'fail'} (${r.outcome}${r.hiddenPass ? '' : ', hidden tests fail'}) ${Math.round((Date.now() - t0) / 1000)}s`);
        } catch (e) {
          console.log(`${system.padEnd(8)} ${task.id} t${trial}: ERROR ${String(e).slice(0, 300)}`);
        }
      }
    }
  }
}

const cleanup = () => { for (const c of children) { try { process.kill(-c.pid!, 'SIGTERM'); } catch { /* gone */ } } };
process.on('SIGINT', () => { cleanup(); process.exit(130); });
main().then(() => { cleanup(); process.exit(0); }, (e) => { console.error(e); cleanup(); process.exit(1); });
