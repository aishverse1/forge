import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd })).stdout.trim();

/**
 * Every activity here is idempotent: Temporal may run one again if the worker
 * dies after the side effect but before the result is recorded.
 */

export interface WorkspaceInput { repoPath: string; baseRef: string; branch: string; workdir: string }

/** Creates the ticket's git worktree on its feature branch, or reuses it. */
export async function prepareWorkspace(input: WorkspaceInput): Promise<{ workdir: string; baseSha: string }> {
  const baseSha = await git(input.repoPath, 'rev-parse', input.baseRef);
  if (!existsSync(input.workdir)) {
    await mkdir(path.dirname(input.workdir), { recursive: true });
    await git(input.repoPath, 'worktree', 'prune');
    const branchExists = (await git(input.repoPath, 'branch', '--list', input.branch)) !== '';
    if (branchExists) await git(input.repoPath, 'worktree', 'add', input.workdir, input.branch);
    else await git(input.repoPath, 'worktree', 'add', '-b', input.branch, input.workdir, baseSha);
  }
  return { workdir: input.workdir, baseSha };
}

/**
 * Commits whatever the agent changed. A resumed Claude session restores the
 * conversation; this restores the files. Nothing to commit -> returns HEAD.
 */
export async function checkpoint(input: { workdir: string; message: string }): Promise<{ sha: string; changed: boolean }> {
  await git(input.workdir, 'add', '-A');
  const changed = (await git(input.workdir, 'status', '--porcelain')) !== '';
  if (changed) {
    await git(input.workdir, '-c', 'user.name=forge-bot', '-c', 'user.email=forge-bot@localhost', 'commit', '-q', '-m', input.message);
  }
  return { sha: await git(input.workdir, 'rev-parse', 'HEAD'), changed };
}

/** Files changed on the branch since the base, for the PR body and the risk report. */
export async function diffSummary(input: { workdir: string; baseSha: string }): Promise<{ stat: string; files: string[] }> {
  const stat = await git(input.workdir, 'diff', '--stat', input.baseSha, 'HEAD');
  const names = await git(input.workdir, 'diff', '--name-only', input.baseSha, 'HEAD');
  return { stat, files: names ? names.split('\n') : [] };
}

/** Files changed between `sinceSha` and HEAD (committed changes only; call after checkpoint). */
export async function changedFiles(input: { workdir: string; sinceSha: string }): Promise<string[]> {
  const out = await git(input.workdir, 'diff', '--name-only', input.sinceSha, 'HEAD');
  return out ? out.split('\n') : [];
}

/**
 * Puts `paths` back to how they were at `fromSha` (deleting files that didn't exist then)
 * and commits. Used to undo edits a stage was not allowed to make.
 */
export async function restoreFiles(input: { workdir: string; fromSha: string; paths: string[]; message: string }): Promise<{ sha: string }> {
  for (const p of input.paths) {
    const existed = await exec('git', ['cat-file', '-e', `${input.fromSha}:${p}`], { cwd: input.workdir }).then(() => true, () => false);
    if (existed) await git(input.workdir, 'checkout', input.fromSha, '--', p);
    else await git(input.workdir, 'rm', '-q', '-f', '--ignore-unmatch', '--', p);
  }
  return checkpoint({ workdir: input.workdir, message: input.message });
}

/** The branch diff as text for the reviewer, capped so it fits in a prompt. */
export async function diffText(input: { workdir: string; baseSha: string; maxChars?: number }): Promise<string> {
  const max = input.maxChars ?? 40_000;
  const d = await git(input.workdir, 'diff', input.baseSha, 'HEAD');
  return d.length > max ? `${d.slice(0, max)}\n… (diff truncated at ${max} chars; read the files for the rest)` : d;
}
