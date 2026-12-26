/**
 * One static HTML page from the run records (runs.jsonl) and eval results. No server.
 * Usage: npm run report [-- --data .forge-data,~/.forge/eval-work/data --out .forge-data/report.html]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { RunRecord } from '../src/activities/record.js';
import { RESULTS } from '../evals/paths.js';
import type { EvalResult } from '../evals/run.js';
import { category, commonTasks, dedupe, median, summarize } from '../evals/summary.js';

const { values } = parseArgs({ options: { data: { type: 'string' }, out: { type: 'string', default: '.forge-data/report.html' } } });
const expand = (p: string) => path.resolve(p.replace(/^~/, homedir()));
const dirs = (values.data ?? `.forge-data,${path.join(homedir(), '.forge', 'eval-work', 'data')}`).split(',').map(expand);
const jsonl = <T,>(f: string): T[] => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const runs = dirs.flatMap((d) => jsonl<RunRecord>(path.join(d, 'runs.jsonl')).map((r) => ({ ...r, source: d.includes('eval-work') ? 'eval' : 'live' })));
const evals = dedupe(jsonl<EvalResult>(RESULTS));

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Horizontal bars, one series (one color); value labels at the bar end; native tooltips. */
function bars(rows: { label: string; value: number; text: string; tip: string }[], max?: number): string {
  if (!rows.length) return '<p class="muted">No data yet.</p>';
  const W = 640, L = 150, H = 28, top = 4, m = max ?? Math.max(...rows.map((r) => r.value), 1);
  const scale = (v: number) => ((W - L - 90) * v) / m;
  const body = rows.map((r, i) => {
    const y = top + i * H, w = Math.max(2, scale(r.value));
    return `<g class="bar"><title>${esc(r.tip)}</title><rect x="0" y="${y}" width="${W}" height="${H}" fill="transparent"/>
<text x="${L - 10}" y="${y + H / 2 + 4}" text-anchor="end" class="lbl">${esc(r.label)}</text>
<path d="M${L},${y + 6} h${w - 4} a4,4 0 0 1 4,4 v${H - 20} a4,4 0 0 1 -4,4 h-${w - 4} z" class="mark"/>
<text x="${L + w + 8}" y="${y + H / 2 + 4}" class="val">${esc(r.text)}</text></g>`;
  }).join('\n');
  return `<svg viewBox="0 0 ${W} ${top * 2 + rows.length * H}" role="img" width="100%" style="max-width:${W}px"><line x1="${L}" x2="${L}" y1="0" y2="${top * 2 + rows.length * H}" class="axis"/>${body}</svg>`;
}

function table(head: string[], rows: (string | number)[][]): string {
  return `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

// ── pipeline runs ──────────────────────────────────────────────────────────────
const ready = runs.filter((r) => r.outcome === 'ready').length;
const stageOf = (s: string) => s.replace(/-\d+$/, '');
const stageMs = new Map<string, number[]>();
for (const r of runs) {
  const per = new Map<string, number>();
  for (const s of r.steps) per.set(stageOf(s.step), (per.get(stageOf(s.step)) ?? 0) + s.durationMs);
  for (const t of r.tests) per.set('sandbox tests', (per.get('sandbox tests') ?? 0) + t.durationMs);
  for (const [k, v] of per) stageMs.set(k, [...(stageMs.get(k) ?? []), v]);
}
const order = ['understand', 'reproduce', 'build', 'sandbox tests', 'review'];
const stageRows = [...stageMs.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
  .map(([k, v]) => ({ label: k, value: median(v), text: secs(median(v)), tip: `${k}: median ${secs(median(v))} per ticket over ${v.length} runs` }));
const tokenRows = [...new Set(runs.flatMap((r) => r.steps.map((s) => stageOf(s.step))))].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((k) => {
  const v = runs.map((r) => r.steps.filter((s) => stageOf(s.step) === k).reduce((a, s) => a + s.outputTokens, 0)).filter((x) => x > 0);
  return { label: k, value: median(v), text: `${Math.round(median(v)).toLocaleString()} tokens`, tip: `${k}: median ${Math.round(median(v))} output tokens per ticket` };
});

// ── evals ──────────────────────────────────────────────────────────────────────
const scope = commonTasks(evals);
const fs_ = summarize(evals, 'forge', scope), bs = summarize(evals, 'baseline', scope);
const evalBars = scope.size ? bars([
  { label: 'forge', value: fs_.passAt1, text: pct(fs_.passAt1), tip: `forge: ${pct(fs_.passAt1)} of ${fs_.trials} runs fixed the bug and said READY` },
  { label: 'plain claude -p', value: bs.passAt1, text: pct(bs.passAt1), tip: `baseline: ${pct(bs.passAt1)} of ${bs.trials} runs pass the hidden tests` },
], 1) : '<p class="muted">No eval results yet: run <code>npm run eval</code>.</p>';
const cats = new Map<string, number>();
for (const r of evals.filter((r) => r.system === 'forge' && scope.has(r.task))) cats.set(category(r), (cats.get(category(r)) ?? 0) + 1);

const tile = (v: string, l: string) => `<div class="tile"><div class="big">${esc(v)}</div><div class="muted">${esc(l)}</div></div>`;
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>forge report</title><style>
.viz-root{color-scheme:light;--surface-1:#ffffff;--text-primary:#191919;--text-secondary:#666666;--series-1:#257de0;--rule:#e2e2e2}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--surface-1:#191919;--text-primary:#efefef;--text-secondary:#9c9c9c;--series-1:#338ced;--rule:#333}}
body{margin:0}.viz-root{background:var(--surface-1);color:var(--text-primary);font:14px/1.5 -apple-system,system-ui,sans-serif;padding:32px;min-height:100vh;box-sizing:border-box}
main{max-width:900px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:36px 0 8px}
.muted{color:var(--text-secondary)}.tiles{display:flex;gap:12px;flex-wrap:wrap;margin:20px 0}
.tile{border:1px solid var(--rule);border-radius:8px;padding:12px 16px;min-width:140px}.big{font-size:24px;font-weight:600}
svg .mark{fill:var(--series-1)}svg .lbl,svg .val{fill:var(--text-primary);font-size:13px}svg .val{fill:var(--text-secondary)}
svg .axis{stroke:var(--rule)}svg .bar:hover rect{fill:var(--rule);fill-opacity:.35}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--rule)}th{color:var(--text-secondary);font-weight:500}
details{margin-top:8px}code{font-size:12px}
</style></head><body><div class="viz-root"><main>
<h1>forge report</h1><div class="muted">Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC from ${runs.length} run records and ${evals.length} eval results.</div>
<div class="tiles">${tile(String(runs.length), 'pipeline runs')}${tile(runs.length ? pct(ready / runs.length) : '–', 'ended READY')}${tile(runs.length ? secs(median(runs.map((r) => r.durationMs))) : '–', 'median time per ticket')}${tile(runs.length ? String(median(runs.map((r) => r.steps.length))) : '–', 'median Claude calls per ticket')}</div>

<h2>Eval: share of runs that fixed the bug (hidden tests)</h2>
<div class="muted">${scope.size} tasks, ${fs_.trials} forge runs, ${bs.trials} baseline runs. forge counts only when it also said READY. Wrong fixes forge marked READY: <b>${fs_.wrongButReady}</b>.</div>
${evalBars}
${scope.size ? `<details><summary>Table</summary>${table(['', 'forge', 'baseline'], [['pass@1', pct(fs_.passAt1), pct(bs.passAt1)], ['pass^k (all trials)', pct(fs_.passAllK), pct(bs.passAllK)], ['median time', secs(fs_.medianDurationMs), secs(bs.medianDurationMs)], ['mean output tokens', Math.round(fs_.meanOutputTokens), Math.round(bs.meanOutputTokens)]])}</details>
<h2>forge eval outcomes</h2>${table(['category', 'runs'], [...cats.entries()].sort((a, b) => b[1] - a[1]))}` : ''}

<h2>Where the time goes (median per ticket)</h2>${bars(stageRows)}
<details><summary>Table</summary>${table(['stage', 'median', 'runs'], stageRows.map((r) => [r.label, r.text, stageMs.get(r.label)!.length]))}</details>
<h2>Output tokens by stage (median per ticket)</h2>${bars(tokenRows)}

<h2>Runs</h2>${table(['ticket', 'source', 'outcome', 'time', 'loops', 'Claude calls', 'output tokens', 'egress allowed / blocked', 'reason'],
  runs.slice(-80).reverse().map((r) => [`${r.ticketId} r${r.revision}`, r.source, r.outcome, secs(r.durationMs), r.loops, r.steps.length, r.steps.reduce((a, s) => a + s.outputTokens, 0), `${r.egress.allowed} / ${r.egress.denied}`, (r.reason ?? '').slice(0, 90)]))}
</main></div></body></html>`;
const out = expand(values.out!);
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(`wrote ${out}`);
