import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ApplicationFailure } from '@temporalio/activity';
import { parseTicketFields, tracker } from '../tracker/index.js';

const exec = promisify(execFile);

export interface IncomingTicket {
  issueId: string;
  identifier: string;
  title: string;
  description: string;
  url?: string;
  repo?: string;
  branch?: string;
}

/** Open tickets with the forge label, with `repo:` / `branch:` lines parsed out. */
export async function pollTickets(): Promise<IncomingTicket[]> {
  const list = await tracker().listReady();
  return list.map((t) => {
    const f = parseTicketFields(t.description);
    return { ...t, description: f.body, repo: f.repo ?? process.env['FORGE_DEFAULT_REPO'], branch: f.branch };
  });
}

/** FORGE_REPOS: comma-separated owner/name list. Tickets for any other repo are refused. */
export function allowedRepos(): string[] {
  return (process.env['FORGE_REPOS'] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Clones (or fetches) an allowlisted repo into ~/.forge/repos/<owner>/<name>.
 * FORGE_REPO_MIRROR=<dir> clones from <dir>/<owner>/<name> instead of GitHub (tests).
 */
export async function ensureRepo(input: { repo: string }): Promise<{ repoPath: string }> {
  const repo = input.repo.toLowerCase();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw ApplicationFailure.nonRetryable(`"${input.repo}" is not owner/name`, 'BadRepo');
  if (!allowedRepos().includes(repo)) {
    throw ApplicationFailure.nonRetryable(`repo ${input.repo} is not in FORGE_REPOS, so forge will not touch it`, 'RepoNotAllowed');
  }
  const root = process.env['FORGE_REPOS_DIR'] ?? path.join(homedir(), '.forge', 'repos');
  const dir = path.join(root, repo);
  const mirror = process.env['FORGE_REPO_MIRROR'];
  await mkdir(path.dirname(dir), { recursive: true });
  // Run from a folder forge owns, not the worker's cwd: macOS privacy controls can stop
  // git's https helper from reading a cwd under ~/Desktop or ~/Documents.
  const cwd = path.dirname(dir);
  if (!existsSync(path.join(dir, '.git'))) {
    if (mirror) await exec('git', ['clone', '--quiet', path.join(mirror, repo), dir], { cwd });
    else await exec('gh', ['repo', 'clone', repo, dir, '--', '--quiet'], { cwd });
  } else {
    await exec('git', ['-C', dir, 'fetch', '--quiet', 'origin'], { cwd });
  }
  return { repoPath: dir };
}
