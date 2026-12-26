import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { dataDir } from '../config.js';

const exec = promisify(execFile);

/**
 * Opens a pull request, at most once per head branch. The branch name is derived
 * from the ticket revision, so a retried activity, a replayed workflow or a
 * duplicate webhook can never produce a second PR: every path looks for an
 * existing PR on the branch before creating one.
 *
 * FORGE_PR_PROVIDER=local (default) records PRs in a local ledger, for tests and demos.
 * FORGE_PR_PROVIDER=github pushes the branch and uses the gh CLI.
 */

export interface PullRequestInput {
  repoPath: string;
  workdir: string;
  branch: string;
  base: string;
  title: string;
  body: string;
}

export interface PullRequestResult { number: number; url: string; created: boolean }

export async function openPullRequest(input: PullRequestInput): Promise<PullRequestResult> {
  return process.env['FORGE_PR_PROVIDER'] === 'github' ? github(input) : local(input);
}

async function local(input: PullRequestInput): Promise<PullRequestResult> {
  const dir = dataDir();
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'pull-requests.json');
  const ledger: Record<string, { number: number; title: string; base: string; repo: string; body: string }> =
    existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : {};
  const key = `${input.repoPath}#${input.branch}`;
  const found = ledger[key];
  if (found) return { number: found.number, url: `local:${found.number}`, created: false };
  const number = Object.keys(ledger).length + 1;
  ledger[key] = { number, title: input.title, base: input.base, repo: input.repoPath, body: input.body };
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(ledger, null, 2));
  await rename(tmp, file); // atomic replace
  return { number, url: `local:${number}`, created: true };
}

async function github(input: PullRequestInput): Promise<PullRequestResult> {
  const bin = process.env['FORGE_GH_BIN'] ?? 'gh'; // overridable for tests
  const gh = async (...args: string[]) => (await exec(bin, args, { cwd: input.workdir })).stdout.trim();
  await exec('git', ['push', '--quiet', '-u', 'origin', input.branch], { cwd: input.workdir });

  // --state all: a PR that a human closed is not reopened by a retry.
  const existing = JSON.parse(await gh('pr', 'list', '--head', input.branch, '--state', 'all', '--json', 'number,url', '--limit', '1')) as { number: number; url: string }[];
  if (existing[0]) return { ...existing[0], created: false };

  const url = (await gh('pr', 'create', '--head', input.branch, '--base', input.base, '--title', input.title, '--body', input.body)).split('\n').pop()!.trim();
  const number = Number(url.split('/').pop());
  if (!Number.isInteger(number)) throw new Error(`gh pr create returned an unexpected URL: ${url}`);
  return { number, url, created: true };
}

/** Whether a GitHub PR is open, closed or merged, and the commit the merge produced on the base branch. */
export async function pullRequestState(input: { repo: string; number: number }): Promise<{ state: 'OPEN' | 'CLOSED' | 'MERGED'; mergeSha?: string }> {
  const { stdout } = await exec(process.env['FORGE_GH_BIN'] ?? 'gh', ['pr', 'view', String(input.number), '--repo', input.repo, '--json', 'state,mergeCommit']);
  const pr = JSON.parse(stdout) as { state: 'OPEN' | 'CLOSED' | 'MERGED'; mergeCommit: { oid: string } | null };
  return { state: pr.state, mergeSha: pr.mergeCommit?.oid };
}
