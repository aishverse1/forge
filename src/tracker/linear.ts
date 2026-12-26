import { LinearClient } from '@linear/sdk';
import { FORGE_PREFIX, footer, type Tracker, type TicketState, type TrackerTicket } from './types.js';

/**
 * Linear, through the official SDK and a personal API key (LINEAR_API_KEY, free plan).
 * Tickets: open issues labelled "forge". States: moved to a workflow state with the same
 * name when the team has one (Linear's defaults include "In Progress" and "In Review");
 * otherwise a "forge: <state>" label is added. Polled, not webhooks: no public URL is
 * needed, and 30 s polling stays far below the 2,500 requests/hour API-key limit.
 */
export class LinearTracker implements Tracker {
  private client: LinearClient;
  private label: string;

  constructor(apiKey = process.env['LINEAR_API_KEY'], label = process.env['FORGE_LINEAR_LABEL'] ?? 'forge') {
    if (!apiKey) throw new Error('LINEAR_API_KEY is not set');
    if (process.env['FORGE_NO_DOTENV'] === '1') throw new Error('refusing to use the real Linear from a test or demo worker');
    this.client = new LinearClient({ apiKey });
    this.label = label;
  }

  async listReady(): Promise<TrackerTicket[]> {
    const page = await this.client.issues({
      first: 50,
      filter: {
        // a "forge: <state>" label means forge already handled it, e.g. refused it before starting
        labels: { some: { name: { eqIgnoreCase: this.label } }, every: { name: { notStartsWith: 'forge: ' } } },
        state: { type: { in: ['triage', 'backlog', 'unstarted'] } },
      },
    });
    return page.nodes.map((i) => ({ issueId: i.id, identifier: i.identifier, title: i.title, description: i.description ?? '', url: i.url }));
  }

  async get(issueId: string): Promise<TrackerTicket | undefined> {
    const i = await this.client.issue(issueId).catch(() => undefined);
    return i && { issueId: i.id, identifier: i.identifier, title: i.title, description: i.description ?? '', url: i.url };
  }

  async comment(issueId: string, key: string, body: string): Promise<void> {
    const issue = await this.client.issue(issueId);
    const existing = await issue.comments({ first: 100 });
    if (existing.nodes.some((c) => c.body.includes(footer(key)))) return; // posted before a crash
    await this.client.createComment({ issueId, body: `${FORGE_PREFIX} ${body}${footer(key)}` });
  }

  async setState(issueId: string, state: TicketState): Promise<void> {
    const issue = await this.client.issue(issueId);
    const team = await issue.team;
    if (!team) return;
    const states = await team.states();
    const match = states.nodes.find((s) => s.name.toLowerCase() === state.toLowerCase());
    if (match) {
      // the state says it now, so drop any older "forge: ..." label
      const labels = (await issue.labels()).nodes;
      const keep = labels.filter((l) => !l.name.startsWith('forge: ')).map((l) => l.id);
      await this.client.updateIssue(issueId, { stateId: match.id, ...(keep.length < labels.length ? { labelIds: keep } : {}) });
      return;
    }
    const name = `forge: ${state}`;
    const labels = await this.client.issueLabels({ filter: { name: { eq: name } } });
    const labelId = labels.nodes[0]?.id ?? (await (await this.client.createIssueLabel({ name, teamId: team.id })).issueLabel)?.id;
    if (!labelId) return;
    // one forge state label at a time: drop any other "forge: ..." label
    const current = (await issue.labels()).nodes;
    const keep = current.filter((l) => !l.name.startsWith('forge: ') || l.id === labelId).map((l) => l.id);
    const next = keep.includes(labelId) ? keep : [...keep, labelId];
    if (next.length !== current.length || !current.some((l) => l.id === labelId)) await this.client.updateIssue(issueId, { labelIds: next });
  }

  async repliesSince(issueId: string, sinceIso: string): Promise<string[]> {
    const issue = await this.client.issue(issueId);
    const comments = await issue.comments({ first: 100 });
    return comments.nodes
      .filter((c) => c.createdAt.toISOString() > sinceIso && !c.body.startsWith(FORGE_PREFIX))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((c) => c.body);
  }
}
