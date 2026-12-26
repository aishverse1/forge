import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from '../config.js';
import { FORGE_PREFIX, footer, type Tracker, type TicketState, type TrackerTicket } from './types.js';

/**
 * A file-backed tracker (.forge-data/tracker.json) with the same behaviour as Linear:
 * tickets, comments with authors, states. Used by the chaos tests and for offline demos.
 * Add tickets with `npm run ticket -- local-create ...` and reply with `local-reply`.
 */

interface Store {
  tickets: (TrackerTicket & { state: string; labels: string[] })[];
  comments: { issueId: string; body: string; author: 'forge' | 'human'; createdAt: string }[];
}

const file = () => path.join(dataDir(), 'tracker.json');

export async function loadStore(): Promise<Store> {
  return existsSync(file()) ? JSON.parse(await readFile(file(), 'utf8')) : { tickets: [], comments: [] };
}

export async function saveStore(s: Store): Promise<void> {
  await mkdir(dataDir(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(s, null, 2));
  await rename(tmp, file());
}

export class LocalTracker implements Tracker {
  async listReady() {
    const s = await loadStore();
    return s.tickets.filter((t) => t.labels.includes('forge') && !['Done', 'Canceled'].includes(t.state))
      .map(({ issueId, identifier, title, description, url }) => ({ issueId, identifier, title, description, url }));
  }

  async get(issueId: string) {
    const t = (await loadStore()).tickets.find((x) => x.issueId === issueId);
    return t && { issueId: t.issueId, identifier: t.identifier, title: t.title, description: t.description, url: t.url };
  }

  async comment(issueId: string, key: string, body: string) {
    const s = await loadStore();
    if (s.comments.some((c) => c.issueId === issueId && c.body.includes(footer(key)))) return;
    s.comments.push({ issueId, body: `${FORGE_PREFIX} ${body}${footer(key)}`, author: 'forge', createdAt: new Date().toISOString() });
    await saveStore(s);
  }

  async setState(issueId: string, state: TicketState) {
    const s = await loadStore();
    const t = s.tickets.find((x) => x.issueId === issueId);
    if (t) { t.state = state; await saveStore(s); }
  }

  async repliesSince(issueId: string, sinceIso: string) {
    const s = await loadStore();
    return s.comments.filter((c) => c.issueId === issueId && c.createdAt > sinceIso && !c.body.startsWith(FORGE_PREFIX)).map((c) => c.body);
  }
}

export async function createLocalTicket(t: { identifier: string; title: string; description: string }): Promise<TrackerTicket> {
  const s = await loadStore();
  const ticket = { issueId: `local-${t.identifier}`, ...t, state: 'Todo', labels: ['forge'] };
  s.tickets = s.tickets.filter((x) => x.identifier !== t.identifier).concat(ticket);
  await saveStore(s);
  return ticket;
}

export async function replyLocal(identifier: string, body: string): Promise<void> {
  const s = await loadStore();
  s.comments.push({ issueId: `local-${identifier}`, body, author: 'human', createdAt: new Date().toISOString() });
  await saveStore(s);
}
