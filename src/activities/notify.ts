import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from '../config.js';
import { tracker, type TicketState } from '../tracker/index.js';

export type { TicketState };

/**
 * Status updates for the ticket. The ticket is the interface: everything a human should
 * see goes through here. With an issueId it is posted to the tracker (Linear or local);
 * it is always appended to .forge-data/notifications.jsonl as a local audit trail.
 * Idempotent by key, so a retried activity never posts the same comment twice.
 */
export interface Notification { key: string; ticketId: string; issueId?: string; text: string; state?: TicketState }

export async function notify(n: Notification): Promise<void> {
  if (n.issueId) {
    await tracker().comment(n.issueId, n.key, n.text);
    if (n.state) await tracker().setState(n.issueId, n.state);
  }
  const dir = dataDir();
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'notifications.jsonl');
  const existing = await readFile(file, 'utf8').catch(() => '');
  if (existing.includes(`"key":${JSON.stringify(n.key)}`)) return;
  await appendFile(file, JSON.stringify({ ts: new Date().toISOString(), ...n }) + '\n');
  console.log(`[ticket ${n.ticketId}]${n.state ? ` (${n.state})` : ''} ${n.text.split('\n')[0]}`);
}

/** Replies people wrote on the ticket after `sinceIso` (forge's own comments excluded). */
export async function ticketReplies(input: { issueId: string; sinceIso: string }): Promise<string[]> {
  return tracker().repliesSince(input.issueId, input.sinceIso);
}
