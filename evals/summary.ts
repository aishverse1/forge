/** Pure summaries of eval results, shared by RESULTS.md and the HTML report. */
import type { EvalResult } from './run.js';

export interface SystemSummary {
  system: string;
  tasks: number;
  trials: number;
  /** mean success over all trials */
  passAt1: number;
  /** share of tasks where every trial succeeded */
  passAllK: number;
  /** share of tasks where at least one trial succeeded */
  passAnyK: number;
  /** forge: READY runs whose hidden tests FAIL (a wrong fix shipped as ready) */
  wrongButReady: number;
  /** runs that ended without delivering (forge: escalated) */
  declined: number;
  medianDurationMs: number;
  meanOutputTokens: number;
  meanCostUsdEstimate: number;
  meanClaudeCalls: number;
}

export const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Latest result per (system, task, trial), only for each task's newest ticket version. */
export function dedupe(rs: EvalResult[]): EvalResult[] {
  const newest = new Map<string, number>();
  for (const r of rs) newest.set(r.task, Math.max(newest.get(r.task) ?? 1, r.ticketVersion ?? 1));
  const m = new Map<string, EvalResult>();
  for (const r of rs) if ((r.ticketVersion ?? 1) === newest.get(r.task)) m.set(`${r.system}:${r.task}:${r.trial}`, r);
  return [...m.values()];
}

export function summarize(all: EvalResult[], system: string, tasksInScope?: Set<string>): SystemSummary {
  const rs = dedupe(all).filter((r) => r.system === system && (!tasksInScope || tasksInScope.has(r.task)));
  const byTask = new Map<string, EvalResult[]>();
  for (const r of rs) byTask.set(r.task, [...(byTask.get(r.task) ?? []), r]);
  const tasks = [...byTask.values()];
  return {
    system, tasks: tasks.length, trials: rs.length,
    passAt1: mean(rs.map((r) => (r.success ? 1 : 0))),
    passAllK: mean(tasks.map((t) => (t.every((r) => r.success) ? 1 : 0))),
    passAnyK: mean(tasks.map((t) => (t.some((r) => r.success) ? 1 : 0))),
    wrongButReady: rs.filter((r) => system.startsWith('forge') && r.outcome === 'ready' && !r.hiddenPass).length,
    declined: rs.filter((r) => r.outcome === 'escalated' || r.outcome === 'error').length,
    medianDurationMs: median(rs.map((r) => r.durationMs)),
    meanOutputTokens: mean(rs.map((r) => r.outputTokens)),
    meanCostUsdEstimate: mean(rs.map((r) => r.costUsdEstimate)),
    meanClaudeCalls: mean(rs.map((r) => r.claudeCalls)),
  };
}

/** Tasks that both systems have results for, so the comparison is like for like. */
export function commonTasks(all: EvalResult[]): Set<string> {
  const f = new Set(all.filter((r) => r.system === 'forge').map((r) => r.task));
  return new Set(all.filter((r) => r.system === 'baseline' && f.has(r.task)).map((r) => r.task));
}

/** Rough failure categories from the escalation reason or grader output. */
export function category(r: EvalResult): string {
  if (r.success) return 'success';
  if (r.system.startsWith('forge') && r.outcome === 'ready') return 'READY but hidden tests fail (wrong fix shipped)';
  const why = r.reason ?? '';
  if (/could not reproduce/i.test(why)) return 'escalated: could not reproduce';
  if (/unclear/i.test(why)) return 'escalated: ticket unclear';
  if (/tests failing/i.test(why)) return 'escalated: tests kept failing';
  if (/review requested/i.test(why)) return 'escalated: review kept rejecting';
  if (/risky/i.test(why)) return 'escalated: risky area';
  if (/no changes/i.test(why)) return 'escalated: no changes';
  if (r.outcome === 'escalated') return 'escalated: other';
  if (r.outcome === 'error') return 'error';
  return 'hidden tests fail';
}
