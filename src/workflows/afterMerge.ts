import { ActivityFailure, continueAsNew, proxyActivities, sleep, workflowInfo } from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import type { TicketState } from '../activities/notify.js';
import { testLines } from './rules.js';

/**
 * Runs after a PR is opened (id: after-merge-<ticket>-r<rev>). Waits for a human to merge it, then runs
 * the full suite on the merge commit: a PR can pass alone and still break main together with other changes.
 * It only reports. It never merges or reverts.
 */
export interface AfterMergeInput {
  ticketId: string;
  revision: number;
  repo: string;
  prNumber: number;
  testCommand: string;
  worktreeRoot: string;
  source?: { issueId: string; url?: string };
  /** how often to check the PR (default 60) */
  pollSeconds?: number;
  /** stop waiting at this time, ms (default 30 days from the start) */
  deadline?: number;
}
export interface AfterMergeResult { outcome: 'healthy' | 'broken' | 'not_checked' | 'closed' | 'expired'; sha?: string; reason?: string }

export async function afterMergeWorkflow(input: AfterMergeInput): Promise<AfterMergeResult> {
  const a = proxyActivities<typeof activities>({ startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 5 } });
  // short: if the worker dies during this quick check, the next one retries it soon
  const gh = proxyActivities<typeof activities>({ startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 5 } });
  const sbx = proxyActivities<typeof activities>({ startToCloseTimeout: '20 minutes', heartbeatTimeout: '30 seconds', retry: { maximumAttempts: 3 } });
  const wid = workflowInfo().workflowId;
  const deadline = input.deadline ?? Date.now() + 30 * 864e5;

  let sha: string | undefined;
  for (let polls = 0; !sha; polls++) {
    // GitHub or the network may be down for a while: keep waiting instead of giving up
    const pr = await gh.pullRequestState({ repo: input.repo, number: input.prNumber }).catch(() => undefined);
    if (pr?.state === 'CLOSED') return { outcome: 'closed' };
    if (pr?.state === 'MERGED' && pr.mergeSha) { sha = pr.mergeSha; break; }
    if (Date.now() >= deadline) return { outcome: 'expired' };
    if (polls >= 500) await continueAsNew<typeof afterMergeWorkflow>({ ...input, deadline }); // keeps history small
    await sleep(`${input.pollSeconds ?? 60} seconds`);
  }

  const short = sha.slice(0, 7);
  const checks = [`✅ PR #${input.prNumber} is merged (commit ${short})`];
  // keyed by run: a retried activity posts once, checking again by hand posts a new report
  const say = (outcome: string, text: string, state: TicketState) =>
    a.notify({ key: `${wid}:${workflowInfo().runId.slice(0, 8)}:${outcome}`, ticketId: input.ticketId, issueId: input.source?.issueId, text: `${text}\n\nChecks:\n${checks.map((c) => `- ${c}`).join('\n')}`, state });
  const notChecked = async (reason: string): Promise<AfterMergeResult> => {
    checks.push('⚠️ The full test suite did not run');
    await say('not_checked', `Escalated: PR #${input.prNumber} was merged, but forge could not test the result. ${reason}.`, 'Escalated');
    return { outcome: 'not_checked', sha, reason };
  };
  try {
    const { repoPath } = await a.ensureRepo({ repo: input.repo }); // fetches the merge commit
    const name = `after-merge-${input.ticketId}-r${input.revision}-${short}`;
    const { workdir } = await a.prepareWorkspace({ repoPath, baseRef: sha, branch: `forge/${name}`, workdir: `${input.worktreeRoot}/${name}` });
    const deps = await sbx.installDeps({ workdir, ticketId: input.ticketId, runKey: `${wid}:install` });
    if (deps.status === 'failed') {
      checks.push(`❌ Dependencies install from the lockfile: ${deps.reason}`);
      return await notChecked('The dependency install failed');
    }
    checks.push(deps.status === 'none' ? '✅ No dependencies to install' : '✅ Dependencies install from the lockfile');
    const t = await sbx.runTests({ workdir, ticketId: input.ticketId, command: input.testCommand, runKey: `${wid}:test`, depsVolume: deps.volume });
    checks.push(`${t.passed ? '✅' : '❌'} Full test suite (\`${input.testCommand}\`, sandboxed, offline)${t.timedOut ? ': timed out' : ''}`, ...testLines(t.output));
    if (t.passed) {
      await say('healthy', `Merged and checked: the full test suite passes on the merge commit ${short}.`, 'Done');
      return { outcome: 'healthy', sha };
    }
    const reason = t.timedOut ? 'the tests timed out' : 'the tests fail';
    await say('broken', `Escalated: ${reason} on the merge commit ${short}, although PR #${input.prNumber} passed on its own. Fix it, or revert the PR on GitHub.\n\n\`\`\`\n${t.output.slice(-1500)}\n\`\`\``, 'Escalated');
    return { outcome: 'broken', sha, reason };
  } catch (err) {
    if (!(err instanceof ActivityFailure)) throw err;
    return notChecked(err.cause?.message ?? err.message);
  }
}
