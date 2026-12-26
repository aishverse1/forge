/** Writes RESULTS.md from ~/.forge/eval-work/results.jsonl.  Usage: npm run eval:report */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTask } from './lib.js';
import { RESULTS } from './paths.js';
import type { EvalResult } from './run.js';
import { category, commonTasks, dedupe, summarize } from './summary.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
if (!existsSync(RESULTS)) { console.error(`no results yet at ${RESULTS}; run npm run eval first`); process.exit(1); }
const all: EvalResult[] = dedupe(readFileSync(RESULTS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const scope = commonTasks(all);
const f = summarize(all, 'forge', scope);
const b = summarize(all, 'baseline', scope);
/** later versions of the pipeline, measured with npm run eval -- --variant vN; a column only appears when it has results */
const variants = (['v2', 'v3'] as const).filter((v) => all.some((r) => r.system === `forge-${v}`))
  .map((v) => ({ v, sys: `forge-${v}`, label: `forge ${v}`, s: summarize(all, `forge-${v}`, scope) }));
type S = ReturnType<typeof summarize>;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const min = (ms: number) => `${(ms / 60000).toFixed(1)} min`;

const cats = new Map<string, number>();
for (const r of all.filter((r) => r.system === 'forge' && scope.has(r.task))) cats.set(category(r), (cats.get(category(r)) ?? 0) + 1);

const rows = [...scope].sort().map((id) => {
  const t = loadTask(id);
  const cell = (sys: string) => all.filter((r) => r.system === sys && r.task === id).sort((a, c) => a.trial - c.trial)
    .map((r) => (r.success ? '✅' : r.system.startsWith('forge') && r.outcome === 'ready' ? '❌' : r.outcome === 'escalated' ? '⏸' : '✗')).join(' ');
  return `| [${id}](https://github.com/${t.upstream}/commit/${t.fixSha}) | ${cell('forge')} |${variants.map((x) => ` ${cell(x.sys) || '–'} |`).join('')} ${cell('baseline')} |`;
});

/** one markdown row: forge, then one cell per measured variant, then baseline */
const row = (label: string, forge: string, cell: (s: S, label: string) => string, base: string) =>
  `| ${label} | ${forge} |${variants.map((x) => ` ${cell(x.s, x.label)} |`).join('')} ${base} |`;
const same = (t: string) => () => t;
const V2_NOTE = '**forge v2** = forge after the fixes in evals/NOTES.md (injection filter aimed at the pipeline only, root-cause instructions for builder and reviewer, ' +
  'author sessions branched understand → reproduce → build instead of three cold starts). Same tasks, tickets, models and grader.\n' +
  '\n**forge v3** = v2 plus a fresh restart: when the second build attempt still fails, the code is rolled back to the repro test and a new ' +
  'builder session starts from the failure summary instead of continuing the stuck conversation.\n';

const md = `# Forge eval results

Generated ${new Date().toISOString().slice(0, 10)} by \`npm run eval:report\` from \`${RESULTS.replace(process.env['HOME'] ?? '', '~')}\`.

## Setup
- **Tasks:** ${scope.size} real bug-fix commits from small MIT-licensed TypeScript libraries (unjs). Each starts at the
  commit's parent; the test files the real fix changed are the **hidden grader**, never shown to either system.
  A task is only used if the repo's tests pass at the base, the hidden tests fail there, and they pass with the real fix.
- **Ticket text** is written like a user report (symptom and an example), without the fix.
- **forge:** the full workflow (understand → reproduce → build ⇄ sandboxed tests ⇄ review → sign-off), \`sonnet\` for
  code, \`haiku\` for understand. Questions to the reporter get "no further information".
- **baseline:** one \`claude -p\` with the same model and the same file tools (Read, Grep, Glob, Edit, Write), no pipeline.
- **Grading:** hidden tests + the full suite, offline in the forge sandbox. forge succeeds only if it says READY *and*
  the hidden tests pass; escalating counts as a failure.
- Tooling is pinned per task (devDependencies reduced to vitest + what the tests import, generated lockfile).

## Headline (${f.trials} forge runs, ${variants.map((x) => `${x.s.trials} ${x.label} runs, `).join('')}${b.trials} baseline runs)

${variants.length ? V2_NOTE : ''}
${row('', 'forge', (_s, l) => l, 'baseline')}
${row('---', '---', same('---'), '---')}
${row('pass@1 (mean over trials)', `**${pct(f.passAt1)}**`, (x) => `**${pct(x.passAt1)}**`, `**${pct(b.passAt1)}**`)}
${row('pass^k (every trial passes)', pct(f.passAllK), (x) => pct(x.passAllK), pct(b.passAllK))}
${row('pass@k (any trial passes)', pct(f.passAnyK), (x) => pct(x.passAnyK), pct(b.passAnyK))}
${row('wrong fix delivered as done', `${f.wrongButReady} of ${f.trials}`, (x) => `${x.wrongButReady} of ${x.trials}`, `${b.trials - Math.round(b.passAt1 * b.trials)} of ${b.trials} (no gate: every run "delivers")`)}
${row('escalated instead of delivering', String(f.declined), (x) => String(x.declined), '–')}
${row('median wall time', min(f.medianDurationMs), (x) => min(x.medianDurationMs), min(b.medianDurationMs))}
${row('mean output tokens', String(Math.round(f.meanOutputTokens)), (x) => String(Math.round(x.meanOutputTokens)), String(Math.round(b.meanOutputTokens)))}
${row('mean Claude calls', f.meanClaudeCalls.toFixed(1), (x) => x.meanClaudeCalls.toFixed(1), b.meanClaudeCalls.toFixed(1))}
${row('mean cost estimate (CLI\'s figure; billed to the subscription)', `$${f.meanCostUsdEstimate.toFixed(2)}`, (x) => `$${x.meanCostUsdEstimate.toFixed(2)}`, `$${b.meanCostUsdEstimate.toFixed(2)}`)}

## forge outcomes by category
${[...cats.entries()].sort((a, c) => c[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`).join('\n')}

## Per task (✅ pass · ❌ READY but wrong · ⏸ escalated · ✗ fail)

| task (links to the real fix) | forge |${variants.map((x) => ` ${x.label} |`).join('')} baseline |
|---|---|${variants.map(() => '---|').join('')}---|
${rows.join('\n')}

## Notes
See [evals/README.md](evals/README.md) for how to reproduce and how tasks are built. Read
\`evals/NOTES.md\` for what the transcripts showed.
`;
writeFileSync(path.join(ROOT, 'RESULTS.md'), md);
console.log(md.slice(0, md.indexOf('## forge outcomes')));
