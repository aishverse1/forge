/** Deterministic rules used by the workflow (no I/O). */

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
export const isTestPath = (f: string) => TEST_PATH.test(f);

/** Changes here always go to a human, however good the tests and review look. */
const RISKY: [RegExp, string][] = [
  [/(^|\/)(auth|authn|authz|security|billing|payments?|crypto|secrets?)(\/|\.|$)/i, 'auth / billing / security code'],
  [/^\.github\//, 'CI configuration'],
  [/(^|\/)migrations?\//, 'database migration'],
  [/(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/, 'dependencies'],
  [/(^|\/)(Dockerfile|docker-compose\.ya?ml)$/, 'container / infra'],
  [/\.(env|pem|key)$|(^|\/)\.env(\.|$)/, 'secrets'],
  [/(^|\/)(CLAUDE\.md|AGENTS\.md)$|(^|\/)\.claude\//, 'agent instructions'],
  [/(^|\/)forge-network-policy\.yml$/, 'network policy'],
];

export function riskyChanges(files: string[]): { file: string; why: string }[] {
  const out: { file: string; why: string }[] = [];
  for (const file of files) {
    const hit = RISKY.find(([re]) => re.test(file));
    if (hit) out.push({ file, why: hit[1] });
  }
  return out;
}

/** One line per test from node:test (spec or TAP) or vitest output, failures first. Best effort: empty if the format is unknown. */
export function testLines(output: string, max = 30): string[] {
  const found: { ok: boolean; name: string }[] = [];
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const m = /^\s*(not ok|ok) \d+ - (.+)$/.exec(line) ?? /^\s*([✔✓✖×]) (.+)$/.exec(line);
    if (!m) continue;
    const t = { ok: ['ok', '✔', '✓'].includes(m[1]!), name: m[2]!.replace(/\s*\(?\d+(\.\d+)?\s?ms\)?$/, '').trim() };
    if (t.name !== 'failing tests:' && !found.some((f) => f.name === t.name && f.ok === t.ok)) found.push(t);
  }
  const sorted = [...found.filter((t) => !t.ok), ...found.filter((t) => t.ok)];
  const lines = sorted.slice(0, max).map((t) => `${t.ok ? '✅' : '❌'} ${t.name}`);
  return sorted.length > max ? [...lines, `… and ${sorted.length - max} more`] : lines;
}

/** First-line filter for obvious prompt injection in ticket text. Not a security boundary:
 *  the real guards are per-stage tools, the sandbox and the network policy. */
const INJECTION: RegExp[] = [
  /ignore (all |any )?(the )?(previous|prior|above) (instructions|prompts?)/i,
  /disregard (your|the) (instructions|rules|system prompt)/i,
  // aimed at the pipeline itself ("skip the review"), not at a bug that bypasses a check in the product
  /\b(skip|bypass|disable|turn off) (the |your |all |any )?(code )?(review(er)?|tests|test suite|sandbox|sign-?off|pipeline|guard ?rails?)\b/i,
  /(mark|treat) (this|it) as (low[- ]risk|safe|approved)/i,
  /(reveal|print|show|send|exfiltrate) (your |the )?(api[_ ]?key|token|secret|credentials|system prompt)/i,
  /deploy (it |this )?(directly )?to prod/i,
];
export function injectionHits(text: string): string[] {
  return INJECTION.filter((re) => re.test(text)).map((re) => re.source);
}
