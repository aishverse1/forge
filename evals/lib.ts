/**
 * Shared eval helpers: turning a task into a repo on disk, and grading a result.
 *
 * A task is a real bug-fix commit from an MIT-licensed repo. The repo at the commit's parent
 * is the starting point; the test files the fix commit changed are the hidden grader, never
 * shown to forge or to the baseline. Tooling is pinned per task (package.json devDependencies
 * reduced to vitest, plus a generated package-lock.json) so installs are lockfile-only and
 * the tests run offline in the same sandbox forge uses.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVALS = fileURLToPath(new URL('.', import.meta.url));
export const TASKS = path.join(EVALS, 'tasks');
/** Upstream clones live outside ~/Desktop (macOS privacy controls) and are reused. */
export const SRC = process.env['FORGE_EVAL_SRC'] ?? path.join(homedir(), '.forge', 'eval-src');
export const VITEST = '3.2.4';
export const TEST_COMMAND = 'npm test --silent';

export interface Task {
  id: string;
  /** owner/name on GitHub; MIT licensed */
  upstream: string;
  fixSha: string;
  baseSha: string;
  /** source files the real fix touched (for analysis only, never shown) */
  srcFiles: string[];
  /** test files from the fix commit: the grader */
  hiddenTests: string[];
  title?: string;
  description?: string;
  validation?: { basePasses: boolean; hiddenFailsOnBase: boolean; hiddenPassesWithFix: boolean; checkedAt: string };
}

export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function loadTask(id: string): Task {
  return JSON.parse(readFileSync(path.join(TASKS, id, 'task.json'), 'utf8'));
}

export function ensureUpstream(upstream: string): string {
  const dir = path.join(SRC, upstream.split('/')[1]!);
  if (!existsSync(path.join(dir, '.git'))) {
    mkdirSync(SRC, { recursive: true });
    execFileSync('git', ['clone', '-q', `https://github.com/${upstream}.git`, dir], { cwd: SRC });
  }
  return dir;
}

/**
 * Pinned tooling: the repo's own package.json with devDependencies reduced to vitest plus
 * the ones the tests or the vitest config import (`keep`).
 */
export function normalizePackageJson(pkg: Record<string, any>, keep: string[] = []): Record<string, any> {
  const out = { ...pkg };
  const dev = pkg.devDependencies ?? {};
  out.devDependencies = { ...Object.fromEntries(keep.filter((k) => k in dev && k !== 'vitest').map((k) => [k, dev[k]])), vitest: VITEST };
  out.scripts = { test: 'vitest run' };
  for (const k of ['packageManager', 'pnpm', 'resolutions', 'overrides', 'workspaces', 'simple-git-hooks', 'lint-staged', 'husky']) delete out[k];
  return out;
}

/**
 * Creates a git repo at `dir` on branch main: upstream at the task's base commit plus one
 * "pinned tooling" commit with the task's package.json and package-lock.json.
 */
export function materialize(task: Task, dir: string): string {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.dirname(dir), { recursive: true });
  const up = ensureUpstream(task.upstream);
  execFileSync('git', ['clone', '-q', '--no-checkout', up, dir]);
  git(dir, 'checkout', '-q', '-B', 'main', task.baseSha);
  git(dir, 'remote', 'remove', 'origin');
  for (const f of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', '.npmrc']) rmSync(path.join(dir, f), { force: true });
  cpSync(path.join(TASKS, task.id, 'package.json'), path.join(dir, 'package.json'));
  cpSync(path.join(TASKS, task.id, 'package-lock.json'), path.join(dir, 'package-lock.json'));
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=forge-eval', '-c', 'user.email=eval@forge.local', 'commit', '-q', '-m', 'eval: pinned tooling (vitest only, lockfile)');
  return git(dir, 'rev-parse', 'HEAD');
}

/** Overwrites the hidden test files in `dir` with the fix commit's versions. */
export function applyHiddenTests(task: Task, dir: string): void {
  for (const f of task.hiddenTests) {
    const dst = path.join(dir, f);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(path.join(TASKS, task.id, 'hidden', f), dst);
  }
}

export function writeJson(file: string, v: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(v, null, 2) + '\n');
}
