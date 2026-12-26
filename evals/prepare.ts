/**
 * Builds eval tasks from candidate bug-fix commits (evals/candidates.json) and keeps only
 * those that are valid in the forge sandbox:
 *   1. the repo's tests pass at the base commit (with pinned tooling)
 *   2. the hidden tests (from the fix commit) FAIL on the base   → the bug is real and tested
 *   3. the hidden tests PASS once the real fix is applied        → the grader is fair
 *
 * Usage: npx tsx evals/prepare.ts [--only ufo-5cd9e67] [--jobs 3]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { installDeps, runTests } from '../src/activities/sandbox.js';
import { applyHiddenTests, EVALS, ensureUpstream, git, materialize, normalizePackageJson, TASKS, TEST_COMMAND, writeJson, type Task } from './lib.js';

const { values } = parseArgs({ options: { only: { type: 'string' }, jobs: { type: 'string', default: '3' } } });
const WORK = path.join(homedir(), '.forge', 'eval-work', 'prepare');
const LOCKS = path.join(homedir(), '.forge', 'eval-work', 'locks');

const isTest = (f: string) => /^test\//.test(f) && !/\.test-d\.ts$/.test(f) && !/bench/.test(f);

function lockfileFor(pkg: Record<string, any>): string {
  const key = createHash('sha256').update(JSON.stringify([pkg.dependencies ?? {}, pkg.devDependencies ?? {}, pkg.peerDependencies ?? {}, pkg.optionalDependencies ?? {}])).digest('hex').slice(0, 16);
  const cached = path.join(LOCKS, `${key}.json`);
  if (existsSync(cached)) return readFileSync(cached, 'utf8');
  const dir = path.join(tmpdir(), `forge-lock-${key}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, name: pkg.name ?? 'x' }, null, 2));
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: 'pipe' });
  const lock = readFileSync(path.join(dir, 'package-lock.json'), 'utf8');
  mkdirSync(LOCKS, { recursive: true });
  writeFileSync(cached, lock);
  rmSync(dir, { recursive: true, force: true });
  return lock;
}

async function sandboxTest(id: string, dir: string, label: string) {
  const deps = await installDeps({ workdir: dir, ticketId: id, runKey: `eval-prep:${id}:${label}:install` });
  if (deps.status === 'failed') return { passed: false, output: `install failed: ${deps.reason}\n${deps.output ?? ''}` };
  const t = await runTests({ workdir: dir, ticketId: id, command: TEST_COMMAND, runKey: `eval-prep:${id}:${label}:test`, depsVolume: deps.volume, timeoutSec: 300 });
  return { passed: t.passed, output: t.output };
}

async function prepare(c: { repo: string; sha: string }): Promise<string> {
  const up = ensureUpstream(c.repo);
  const fixSha = git(up, 'rev-parse', c.sha);
  const baseSha = git(up, 'rev-parse', `${fixSha}^`);
  const id = `${c.repo.split('/')[1]}-${fixSha.slice(0, 7)}`;
  const files = git(up, 'show', '--name-only', '--format=', fixSha).split('\n').filter(Boolean);
  const task: Task = { id, upstream: c.repo, fixSha, baseSha, srcFiles: files.filter((f) => f.startsWith('src/')), hiddenTests: files.filter(isTest) };
  const tdir = path.join(TASKS, id);
  rmSync(tdir, { recursive: true, force: true });
  for (const f of task.hiddenTests) {
    mkdirSync(path.dirname(path.join(tdir, 'hidden', f)), { recursive: true });
    writeFileSync(path.join(tdir, 'hidden', f), execFileSync('git', ['show', `${fixSha}:${f}`], { cwd: up }));
  }
  const rawPkg = JSON.parse(git(up, 'show', baseSha + ':package.json'));
  // dev dependencies that the source, the tests (base or hidden) or the vitest config import are kept
  const testFiles = git(up, 'ls-tree', '-r', '--name-only', baseSha).split('\n').filter((f) => /^(test|src)\/.*\.[cm]?[jt]sx?$|^vite(st)?\.config\./.test(f));
  const testText = [
    ...testFiles.map((f) => git(up, 'show', baseSha + ':' + f)),
    ...task.hiddenTests.map((f) => git(up, 'show', fixSha + ':' + f)),
  ].join('\n');
  const keep = Object.keys(rawPkg.devDependencies ?? {}).filter((d) => importsPackage(testText, d));
  const pkg = normalizePackageJson(rawPkg, keep);
  writeJson(path.join(tdir, 'package.json'), pkg);
  writeFileSync(path.join(tdir, 'package-lock.json'), lockfileFor(pkg));
  // the real fix, for analysis only (never given to forge or the baseline)
  writeFileSync(path.join(tdir, 'fix.patch'), execFileSync('git', ['show', '--format=%H %s', fixSha, '--', ...task.srcFiles], { cwd: up }));
  writeJson(path.join(tdir, 'task.json'), task);

  const dir = path.join(WORK, id);
  materialize(task, dir);
  const base = await sandboxTest(id, dir, 'base');
  applyHiddenTests(task, dir);
  const hidden = await sandboxTest(id, dir, 'hidden');
  for (const f of task.srcFiles) writeFileSync(path.join(dir, f), execFileSync('git', ['show', `${fixSha}:${f}`], { cwd: up }));
  const fixed = await sandboxTest(id, dir, 'fixed');
  task.validation = { basePasses: base.passed, hiddenFailsOnBase: !hidden.passed, hiddenPassesWithFix: fixed.passed, checkedAt: new Date().toISOString() };
  writeJson(path.join(tdir, 'task.json'), task);
  const ok = base.passed && !hidden.passed && fixed.passed;
  if (!ok) {
    writeFileSync(path.join(tdir, 'REJECTED.txt'), [`base: ${base.passed}`, base.output.slice(-1500), `hidden-on-base fails: ${!hidden.passed}`, hidden.output.slice(-800), `with fix: ${fixed.passed}`, fixed.output.slice(-1500)].join('\n\n'));
  } else {
    rmSync(path.join(tdir, 'REJECTED.txt'), { force: true });
  }
  rmSync(dir, { recursive: true, force: true });
  return `${ok ? 'OK  ' : 'SKIP'} ${id}  base=${base.passed} hiddenFails=${!hidden.passed} fixPasses=${fixed.passed}`;
}

const all: { repo: string; sha: string }[] = JSON.parse(readFileSync(path.join(EVALS, 'candidates.json'), 'utf8'));
const todo = values.only ? all.filter((c) => values.only!.split(',').some((o) => `${c.repo.split('/')[1]}-${c.sha.slice(0, 7)}` === o || c.sha.startsWith(o))) : all;
// one queue per upstream repo (same lockfiles, so installs never race), a few repos at a time
const byRepo = new Map<string, typeof todo>();
for (const c of todo) byRepo.set(c.repo, [...(byRepo.get(c.repo) ?? []), c]);
const queues = [...byRepo.values()];
async function lane() {
  for (let q = queues.shift(); q; q = queues.shift()) {
    for (const c of q) {
      try { console.log(await prepare(c)); } catch (e) { console.log(`ERR  ${c.repo}@${c.sha}: ${String(e).slice(0, 300)}`); }
    }
  }
}
await Promise.all(Array.from({ length: Number(values.jobs) }, lane));

function importsPackage(text: string, name: string): boolean {
  const n = name.replace(/[.*+?^$(){}|[\]\\/]/g, '\\$&');
  return new RegExp('(from\\s+|import\\s*\\(\\s*|import\\s+)["\']' + n + '(/[^"\']*)?["\']').test(text);
}
