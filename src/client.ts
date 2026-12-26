import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, type WorkflowHandle } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import { parseTicketFields } from './tracker/types.js';
import { afterMergeWorkflow, ticketWorkflow, type TicketInput } from './workflows/index.js';
import { TASK_QUEUE, TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE, workflowIdFor } from './config.js';

export async function connect(): Promise<Client> {
  return new Client({ connection: await Connection.connect({ address: TEMPORAL_ADDRESS }), namespace: TEMPORAL_NAMESPACE });
}

/**
 * Starts the workflow for a ticket revision, or attaches to it if it already
 * exists. The id comes from the ticket, so a webhook delivered twice (even
 * after the first run finished) never starts a second pipeline.
 */
export async function startTicket(input: TicketInput, client?: Client): Promise<WorkflowHandle<typeof ticketWorkflow>> {
  const c = client ?? (await connect());
  const workflowId = workflowIdFor(input.ticketId, input.revision);
  try {
    return await c.workflow.start(ticketWorkflow, {
      taskQueue: TASK_QUEUE, workflowId, args: [input], workflowIdReusePolicy: 'REJECT_DUPLICATE',
    });
  } catch (err) {
    if (err instanceof WorkflowExecutionAlreadyStartedError) return c.workflow.getHandle(workflowId);
    throw err;
  }
}


/** The highest revision that exists for a ticket, or 0. */
export async function latestRevision(c: Client, ticketId: string): Promise<number> {
  let rev = 0;
  for (let r = 1; r < 100; r++) {
    try { await c.workflow.getHandle(workflowIdFor(ticketId, r)).describe(); rev = r; } catch (err) {
      if (err instanceof WorkflowNotFoundError) break;
      throw err;
    }
  }
  return rev;
}

async function inputOf(h: WorkflowHandle<typeof ticketWorkflow>): Promise<TicketInput> {
  const history = await h.fetchHistory();
  const payload = history.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
  if (!payload) throw new Error(`could not read the input of ${h.workflowId}`);
  return defaultPayloadConverter.fromPayload<TicketInput>(payload);
}

/** Checks the merge of a finished ticket's PR by hand (new tickets do this on their own). */
export async function verifyMerge(c: Client, ticketId: string, revision: number) {
  const h = c.workflow.getHandle<typeof ticketWorkflow>(workflowIdFor(ticketId, revision));
  if ((await h.describe()).status.name !== 'COMPLETED') throw new Error(`${h.workflowId} has not finished`);
  const [input, result] = [await inputOf(h), await h.result()];
  if (!input.repo || !result.pullRequest?.url.startsWith('https://')) throw new Error(`${ticketId} has no GitHub PR`);
  return c.workflow.start(afterMergeWorkflow, {
    taskQueue: TASK_QUEUE, workflowId: `after-merge-${ticketId}-r${revision}`, workflowIdConflictPolicy: 'USE_EXISTING',
    args: [{ ticketId, revision, repo: input.repo, prNumber: result.pullRequest.number, testCommand: input.testCommand, worktreeRoot: input.worktreeRoot, source: input.source }],
  });
}

/**
 * Starts the next revision of a ticket with the same settings as the last one. The title and
 * description are read again from the tracker, so fixing the ticket text and retrying works.
 * Refuses while the last revision is still running.
 */
export async function retryTicket(c: Client, ticketId: string, refresh?: (issueId: string) => Promise<{ title: string; description: string } | undefined>) {
  const rev = await latestRevision(c, ticketId);
  if (rev === 0) throw new Error(`no run found for ${ticketId}`);
  const last = c.workflow.getHandle<typeof ticketWorkflow>(workflowIdFor(ticketId, rev));
  const d = await last.describe();
  if (d.status.name === 'RUNNING') throw new Error(`${ticketId} revision ${rev} is still running`);
  const prev = await inputOf(last);
  const next: TicketInput = { ...prev, revision: rev + 1 };
  if (prev.source && refresh) {
    const t = await refresh(prev.source.issueId);
    if (t) {
      const f = parseTicketFields(t.description);
      Object.assign(next, { title: t.title, description: t.description, repo: f.repo ?? prev.repo, baseRef: f.branch ?? prev.baseRef });
    }
  }
  return startTicket(next, c);
}
