import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from '../config.js';

/** One line of .forge-data/runs.jsonl: everything `npm run report` and the evals need about a finished run. */
export interface RunRecord {
  workflowId: string;
  ticketId: string;
  revision: number;
  outcome: 'ready' | 'escalated';
  reason?: string;
  kind?: 'fix' | 'feature';
  startedAt: string;
  endedAt: string;
  durationMs: number;
  loops: number;
  clarifications: number;
  quotaPauses: number;
  filesChanged: number;
  risky: number;
  pullRequest?: string;
  steps: { step: string; durationMs: number; turns: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsdEstimate: number; resumed: boolean }[];
  tests: { label: string; passed: boolean; durationMs: number; deps: string }[];
  egress: { allowed: number; denied: number };
  guardReverts: number;
  /** free-form tags, e.g. { eval: "mathkit-001", trial: "2" } */
  tags?: Record<string, string>;
}

/** Appends a run record; idempotent by workflowId, so a retried activity never writes it twice. */
export async function recordRun(r: RunRecord): Promise<void> {
  const dir = dataDir();
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'runs.jsonl');
  const existing = await readFile(file, 'utf8').catch(() => '');
  if (existing.includes(`"workflowId":${JSON.stringify(r.workflowId)}`)) return;
  await appendFile(file, JSON.stringify(r) + '\n');
}
