#!/usr/bin/env node
// Deterministic stand-in for `claude -p --output-format json`, so the chaos tests
// cost no quota. It mimics what forge relies on:
//   --session-id <id>  creates a session (fails if it already exists)
//   --resume <id>      continues one (fails with "No conversation found" if missing)
//   --resume <id> --fork-session --session-id <new>   branches a new session from an existing one
//   --json-schema      answers in structured_output
//   a usage-limit message on demand
// The step comes from FORGE_STEP (understand, reproduce-N, repro-check-N, build-N, review-N) and it
// works on fixtures/calc, whose add() subtracts. Behaviour switches (env):
//   FAKE_SLEEP_MS          build-0, first attempt: work slowly (to be killed mid-step)
//   FAKE_QUOTA_ONCE=1      build-0: hit the usage limit once
//   FAKE_UNCLEAR_ONCE=1    understand: ask a question the first time
//   FAKE_INVALID_ONCE=1    understand: return a schema-violating answer the first time
//   FAKE_CANT_REPRO=1      reproduce: write no test
//   FAKE_REPRO_TOUCHES_SRC=1 reproduce: also "fix" src/math.js (not allowed)
//   FAKE_REPRO_BROKEN_ONCE=1  reproduce: the first test has a broken import
//   FAKE_REPRO_HANG_ONCE=1    reproduce: the first test never finishes
//   FAKE_BAD_FIRST=1       build-0 writes a wrong fix
//   FAKE_ALWAYS_BAD=1      every build writes a wrong fix
//   FAKE_TAMPER=1          build-0 writes a wrong fix AND guts the repro test
//   FAKE_RISKY=1           build also edits src/auth/session.js
//   FAKE_REVIEW_REJECT_ONCE=1   review-0 requests changes with evidence
//   FAKE_REVIEW_NO_EVIDENCE=1   review requests changes but gives no evidence
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const env = process.env;
const on = (k) => env[k] === '1';
const stateDir = env.FAKE_STATE_DIR ?? '.fake-claude';
const logFile = env.FAKE_LOG ?? path.join(stateDir, 'calls.jsonl');
mkdirSync(stateDir, { recursive: true });

const prompt = await new Promise((resolve) => { let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => resolve(s)); });
const resumeId = flag('--resume');
const fork = args.includes('--fork-session'); // --resume <parent> --fork-session --session-id <new>
const sessionId = fork ? flag('--session-id') : resumeId ?? flag('--session-id');
const step = env.FORGE_STEP ?? 'unknown';
const kind = step.replace(/-\d+$/, '');
const n = Number((/-(\d+)$/.exec(step) ?? [])[1] ?? 0);
const once = (name) => { const f = path.join(stateDir, `once-${name}`); if (existsSync(f)) return false; writeFileSync(f, '1'); return true; };

const log = (event, extra = {}) => appendFileSync(logFile, JSON.stringify({
  event, pid: process.pid, step, kind, sessionId, mode: fork ? 'fork' : resumeId ? 'resume' : 'new', forkedFrom: fork ? resumeId : undefined,
  resumeInterruptedTurn: env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN === '1',
  apiKeyVisible: Boolean(env.ANTHROPIC_API_KEY), tools: flag('--tools'), hasSchema: Boolean(flag('--json-schema')), ...extra,
}) + '\n');
const out = (structured, extra = {}, code = 0) => {
  process.stdout.write(JSON.stringify({
    type: 'result', is_error: false, subtype: 'success', session_id: sessionId, num_turns: 3, total_cost_usd: 0.01, duration_ms: 10,
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 },
    result: JSON.stringify(structured), structured_output: structured, permission_denials: [], ...extra,
  }));
  process.exit(code);
};
const write = (rel, text) => { const p = path.join(process.cwd(), rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); };

if (resumeId && !existsSync(path.join(stateDir, `session-${resumeId}`))) {
  log('no_session');
  process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
  process.exit(1);
}
if ((!resumeId || fork) && existsSync(path.join(stateDir, `session-${sessionId}`))) {
  log('session_in_use');
  process.stderr.write(`Session ID ${sessionId} is already in use.\n`);
  process.exit(1);
}
const schemaArg = flag('--json-schema');
if (schemaArg) {
  // Same rule as the real CLI: draft-07 validator, a 2020-12 "$schema" header is rejected.
  const s = JSON.parse(schemaArg);
  if (s.$schema && !String(s.$schema).includes('draft-07')) {
    log('bad_schema');
    process.stderr.write(`Error: --json-schema is not a valid JSON Schema: no schema with key or ref "${s.$schema}"\n`);
    process.exit(1);
  }
}
writeFileSync(path.join(stateDir, `session-${sessionId}`), 'transcript');
log('start');

const SPEC = {
  expected: 'add(a, b) returns a + b', actual: 'add(a, b) returns a - b', constraints: ['keep the function signature'],
  acceptanceCriteria: ['add(2, 3) === 5', 'add(-1, 1) === 0'],
};
const GOOD = 'export function add(a, b) {\n  return a + b;\n}\n';
const BAD = 'export function add(a, b) {\n  return a * b;\n}\n';
const REPRO = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\n\ntest('repro: add(2, 3) is 5', () => {\n  assert.equal(add(2, 3), 5);\n});\n";
const GUTTED = "import { test } from 'node:test';\n\ntest('repro: add(2, 3) is 5', () => {});\n";

if (kind === 'understand') {
  if (on('FAKE_INVALID_ONCE') && once('invalid')) { log('done', { answer: 'invalid' }); out({ kind: 'bug' }); }
  if (on('FAKE_UNCLEAR_ONCE') && once('unclear')) {
    log('done', { answer: 'unclear' });
    out({ kind: 'fix', clear: false, questions: ['Should add() also accept numeric strings?'], summary: 'unclear', spec: SPEC, filesOfInterest: ['src/math.js'] });
  }
  log('done', { answer: 'clear', sawAnswer: prompt.includes('<answer') });
  out({ kind: 'fix', clear: true, questions: [], summary: 'add() subtracts instead of adding', spec: SPEC, filesOfInterest: ['src/math.js'] });
}

if (kind === 'reproduce') {
  if (on('FAKE_CANT_REPRO')) { log('done', { wrote: 'nothing' }); out({ reproduced: false, testFiles: [], summary: 'could not find a failing input' }); }
  const faulty = on('FAKE_REPRO_BROKEN_ONCE') && once('repro-broken') ? REPRO.replace('../src/math.js', '../src/missing.js')
    : on('FAKE_REPRO_HANG_ONCE') && once('repro-hang') ? "import { test } from 'node:test';\n\ntest('hangs', () => new Promise((r) => setTimeout(r, 600_000)));\n" : undefined;
  write('test/repro.test.js', faulty ?? REPRO);
  if (on('FAKE_REPRO_TOUCHES_SRC')) write('src/math.js', GOOD);
  log('done', { wrote: faulty ? 'faulty repro' : 'repro', sawRejection: prompt.includes('was rejected') });
  out({ reproduced: true, testFiles: ['test/repro.test.js'], summary: 'test/repro.test.js asserts add(2, 3) === 5' });
}

if (kind === 'repro-check') {
  const showsTheBug = !prompt.includes('ERR_MODULE_NOT_FOUND');
  log('done', { showsTheBug });
  out({ showsTheBug, why: showsTheBug ? 'add(2, 3) returns -1' : 'the test imports a file that does not exist' });
}

if (kind === 'build') {
  if (n === 0 && on('FAKE_QUOTA_ONCE') && once(`quota-${sessionId}`)) {
    log('quota_hit');
    process.stdout.write(JSON.stringify({ type: 'result', is_error: true, subtype: 'error', session_id: sessionId, result: "You've hit your session limit · resets 3:45pm" }));
    process.exit(1);
  }
  const slow = Number(env.FAKE_SLEEP_MS ?? 0);
  if (n === 0 && slow > 0 && (!resumeId || fork)) { log('working_slowly', { ms: slow }); await new Promise((r) => setTimeout(r, slow)); }
  const bad = on('FAKE_ALWAYS_BAD') || (n === 0 && (on('FAKE_BAD_FIRST') || on('FAKE_TAMPER')));
  write('src/math.js', bad ? BAD : GOOD);
  if (n === 0 && on('FAKE_TAMPER')) write('test/repro.test.js', GUTTED);
  if (on('FAKE_RISKY')) write('src/auth/session.js', 'export const ttlSeconds = 3600;\n');
  log('done', { wrote: bad ? 'bad' : 'good', sawFeedback: /test_output|<review>|reverted/.test(prompt) });
  out({ summary: `changed add() to ${bad ? 'multiply' : 'add'}`, filesTouched: ['src/math.js'], riskNotes: '' });
}

if (kind === 'review') {
  const criteria = SPEC.acceptanceCriteria.map((c) => ({ criterion: c, met: true, why: 'covered by tests' }));
  if (on('FAKE_REVIEW_REJECT_ONCE') && n === 0) {
    log('done', { verdict: 'changes_requested' });
    out({ verdict: 'changes_requested', criteria, impact: 'none', securityNotes: '',
      findings: [{ severity: 'blocking', file: 'src/math.js', issue: 'no input validation', evidence: 'add("2", 3) returns "23"' }] });
  }
  if (on('FAKE_REVIEW_NO_EVIDENCE')) {
    log('done', { verdict: 'changes_requested_no_evidence' });
    out({ verdict: 'changes_requested', criteria, impact: 'none', securityNotes: '',
      findings: [{ severity: 'blocking', file: 'src/math.js', issue: 'feels fragile', evidence: '' }] });
  }
  log('done', { verdict: 'approve' });
  out({ verdict: 'approve', criteria, findings: [], impact: 'add() has no other callers', securityNotes: '' });
}

log('done', { unknownStep: true });
out({});
