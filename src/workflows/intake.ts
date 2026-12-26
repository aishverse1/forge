import {
  continueAsNew, ParentClosePolicy, proxyActivities, sleep, startChild, WorkflowIdReusePolicy,
} from '@temporalio/workflow';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import type * as activities from '../activities/index.js';
import { ticketWorkflow, type TicketInput } from './ticket.js';

/**
 * Ticket intake: one long-lived workflow (id "forge-intake") that polls the tracker for
 * open tickets labelled "forge" and starts one ticket workflow per ticket. The ticket
 * workflow id comes from the ticket (ticket-<identifier>-r1) with REJECT_DUPLICATE, so a
 * ticket seen on every poll still runs exactly once. Ticket workflows are ABANDONed, so
 * they keep running when intake restarts or continues-as-new.
 */

export interface IntakeInput {
  pollSeconds?: number;
  /** polls before continue-as-new (keeps history small) */
  pollsPerRun?: number;
  defaults: Pick<TicketInput, 'testCommand' | 'worktreeRoot' | 'maxLoops' | 'clarificationTimeout' | 'models' | 'heartbeatTimeoutSec' | 'replyPollSeconds'>;
  /** ticket workflow ids already started, carried across continue-as-new */
  seen?: string[];
}

export async function intakeWorkflow(input: IntakeInput): Promise<void> {
  const { pollTickets } = proxyActivities<typeof activities>({ startToCloseTimeout: '1 minute', retry: { maximumAttempts: 10, maximumInterval: '2 minutes' } });
  const seen = new Set(input.seen ?? []);
  for (let i = 0; i < (input.pollsPerRun ?? 200); i++) {
    for (const t of await pollTickets()) {
      const workflowId = `ticket-${t.identifier}-r1`;
      if (seen.has(workflowId)) continue;
      try {
        await startChild(ticketWorkflow, {
          workflowId,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [{
            ...input.defaults,
            ticketId: t.identifier, revision: 1, title: t.title, description: t.description,
            repo: t.repo, baseRef: t.branch ?? 'main', source: { issueId: t.issueId, url: t.url },
          }],
        });
      } catch (err) {
        if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
      }
      seen.add(workflowId);
    }
    await sleep(`${input.pollSeconds ?? 30} seconds`);
  }
  await continueAsNew<typeof intakeWorkflow>({ ...input, seen: [...seen].slice(-1000) });
}
