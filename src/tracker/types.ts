/** The ticket system is the interface: tickets come in, comments and states go out. */

export type TicketState = 'In Progress' | 'In Review' | 'Needs Clarification' | 'Escalated' | 'Done';

export interface TrackerTicket {
  /** the tracker's own id, used for comments and updates */
  issueId: string;
  /** human id, e.g. FOR-12; becomes the forge ticket id */
  identifier: string;
  title: string;
  description: string;
  url?: string;
}

export interface Tracker {
  /**
   * Tickets with the forge label that nobody has started. The ticket's own state is the lasting record
   * that forge took it: Temporal's duplicate check only works until it deletes old runs (24 h by default).
   */
  listReady(): Promise<TrackerTicket[]>;
  /** one ticket by its tracker id, current title and description (for retries) */
  get(issueId: string): Promise<TrackerTicket | undefined>;
  /** idempotent: a comment carrying `key` is never posted twice */
  comment(issueId: string, key: string, body: string): Promise<void>;
  /** moves the ticket to a matching workflow state, or labels it when no such state exists */
  setState(issueId: string, state: TicketState): Promise<void>;
  /** comments written by people (not forge) after `sinceIso` */
  repliesSince(issueId: string, sinceIso: string): Promise<string[]>;
}

/** Every forge comment starts with this, so replies can be told apart from forge's own comments
 *  even though a personal API key posts them as the key's owner. */
export const FORGE_PREFIX = '**forge** ·';

/** Ends every forge comment; also how a retried post finds the comment it already made.
 *  Plain markdown, because Linear shows HTML tags like <sub> literally. */
export const footer = (key: string) => `\n\n_forge ref ${key}_`;

/** Ticket fields parsed from the description: `repo: owner/name` and `branch: main` lines. */
export function parseTicketFields(description: string): { repo?: string; branch?: string; body: string } {
  const pick = (re: RegExp) => re.exec(description)?.[1]?.trim();
  const repo = pick(/^\s*repo:\s*(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?\s*$/im);
  const branch = pick(/^\s*(?:target_)?branch:\s*([\w./-]+)\s*$/im);
  const body = description.replace(/^\s*(repo|branch|target_branch):.*$/gim, '').trim();
  return { repo, branch, body };
}
