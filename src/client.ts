import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, type WorkflowHandle } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import { parseTicketFields } from './tracker/types.js';
import { ticketWorkflow, type TicketInput } from './workflows/index.js';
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

/**
 * Starts the next revision of a ticket with the same settings as the last one. The title and
 * description are read again from the tracker, so fixing the ticket text and retrying works.
 * Refuses while the last revision is still running.
 */
export async function retryTicket(c: Client, ticketId: string, refresh?: (issueId: string) => Promise<{ title: string; description: string } | undefined>) {
  const rev = await latestRevision(c, ticketId);
  if (rev === 0) throw new Error(`no run found for ${ticketId}`);
  const last = c.workflow.getHandle(workflowIdFor(ticketId, rev));
  const d = await last.describe();
  if (d.status.name === 'RUNNING') throw new Error(`${ticketId} revision ${rev} is still running`);
  const history = await last.fetchHistory();
  const payload = history.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0];
  if (!payload) throw new Error(`could not read the input of ${last.workflowId}`);
  const prev = defaultPayloadConverter.fromPayload<TicketInput>(payload);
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
