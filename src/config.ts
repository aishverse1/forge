export const TASK_QUEUE = process.env['FORGE_TASK_QUEUE'] ?? 'forge';
export const TEMPORAL_ADDRESS = process.env['TEMPORAL_ADDRESS'] ?? 'localhost:7233';
export const TEMPORAL_NAMESPACE = process.env['TEMPORAL_NAMESPACE'] ?? 'default';

/** One workflow per ticket revision. A duplicate webhook maps to the same id. */
export function workflowIdFor(ticketId: string, revision: number): string {
  return `ticket-${ticketId}-r${revision}`;
}

export function dataDir(): string {
  return process.env['FORGE_DATA_DIR'] ?? `${process.cwd()}/.forge-data`;
}
