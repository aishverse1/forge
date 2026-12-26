import {
  ActivityFailure, condition, defineQuery, defineSignal, ParentClosePolicy, proxyActivities, setHandler, sleep, startChild, upsertSearchAttributes, uuid4, workflowInfo,
} from '@temporalio/workflow';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import { afterMergeWorkflow } from './afterMerge.js';
import { OUTCOME, STAGE, TICKET } from '../searchAttributes.js';
import type { Duration } from '@temporalio/common';
import type { z } from 'zod';
import type * as activities from '../activities/index.js';
import type { ClaudeStepResult } from '../activities/claude.js';
import type { EgressDecision, TestRunResult } from '../activities/sandbox.js';
import type { TicketState } from '../activities/notify.js';
import * as P from './prompts.js';
import { isTestPath, injectionHits, riskyChanges } from './rules.js';
import { BuildOut, Handoff, jsonSchema, ReproCheckOut, ReproOut, ReviewOut, UnderstandOut, type Spec } from './schemas.js';

/**
 * One durable workflow per ticket revision (id: ticket-<id>-r<rev>).
 *
 *   understand ─► reproduce (fixes) ─► build ─► test (sandbox) ─► review ─► sign-off ─► PR
 *        │ unclear        │ can't repro     ▲        │ fail          │ changes
 *        └─► ask reporter, wait durably ◄──┘        └──────┬────────┘
 *                                                   back to build (max loops), then escalate
 *
 * Every model call and side effect is an activity, so after a crash a new worker
 * replays this function and continues from the first unfinished step. The code
 * here must stay deterministic: no I/O, no Math.random(), no real clock.
 */

export interface TicketInput {
  ticketId: string;
  revision: number;
  title: string;
  description: string;
  /** a local repo path (CLI, tests) ... */
  repoPath?: string;
  /** ... or an allowlisted GitHub repo (owner/name), cloned by forge */
  repo?: string;
  /** branch to start from and open the PR against */
  baseRef: string;
  /** set when the ticket came from a tracker: progress, questions and outcome go there */
  source?: { issueId: string; url?: string };
  testCommand: string;
  /** a test run longer than this counts as failed (default 600) */
  testTimeoutSec?: number;
  worktreeRoot: string;
  /** times the pipeline may loop back to build after a failed test or review (default 3) */
  maxLoops?: number;
  /** after maxLoops failed rounds, roll back and try once more in a fresh builder session before escalating (default true) */
  freshRestart?: boolean;
  /** how long to wait for the reporter to answer a question (default "7 days") */
  clarificationTimeout?: Duration;
  models?: { understand?: string; reproduce?: string; build?: string; review?: string };
  /** how often to check the ticket for a reply while waiting (default 30) */
  replyPollSeconds?: number;
  heartbeatTimeoutSec?: number;
  /** how often to check whether the PR was merged (default 60) */
  mergePollSeconds?: number;
  /** copied into the run record (runs.jsonl), e.g. { eval: "task-id", trial: "1" } */
  tags?: Record<string, string>;
}

export interface StepRecord {
  step: string; sessionId: string; attempt: number; resumed: boolean; orphanKilled: boolean; quotaPauses: number;
  turns: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsdEstimate: number;
  durationMs: number; permissionDenials: number;
}
export interface TestRecord { label: string; passed: boolean; timedOut: boolean; durationMs: number; network: string; deps: string }

export interface TicketStatus {
  stage: string;
  phase: 'running' | 'needs_clarification' | 'done';
  questions: string[];
  kind?: 'fix' | 'feature';
  spec?: Spec;
  steps: StepRecord[];
  tests: TestRecord[];
  egress: (EgressDecision & { stage: string })[];
  handoffs: Handoff[];
  guardReverts: string[];
  quotaPauses: number;
  waitingUntil?: string;
}

export interface TicketResult {
  outcome: 'ready' | 'escalated';
  reason?: string;
  branch: string;
  headSha?: string;
  pullRequest?: { number: number; url: string };
  kind?: 'fix' | 'feature';
  filesChanged: string[];
  risky: { file: string; why: string }[];
  loops: number;
  clarifications: number;
  status: TicketStatus;
}

export const statusQuery = defineQuery<TicketStatus>('status');
/** The reporter's answer to the pipeline's questions (posted on the ticket). */
export const clarifySignal = defineSignal<[string]>('clarify');

const READ = ['Read', 'Grep', 'Glob'];
const EDIT = [...READ, 'Edit', 'Write'];

/** Thrown inside the workflow to stop and hand the ticket to a human. */
class Escalate extends Error {}

export async function ticketWorkflow(input: TicketInput): Promise<TicketResult> {
  const a = proxyActivities<typeof activities>({ startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 5 } });
  const sbx = proxyActivities<typeof activities>({ startToCloseTimeout: '20 minutes', heartbeatTimeout: '30 seconds', retry: { maximumAttempts: 3 } });
  const { claudeStep } = proxyActivities<typeof activities>({
    startToCloseTimeout: '2 hours',
    // heartbeats every 2 s; a dead worker is noticed after this long
    heartbeatTimeout: `${input.heartbeatTimeoutSec ?? 20} seconds`,
    retry: { initialInterval: '5 seconds', backoffCoefficient: 2, maximumAttempts: 6 },
  });

  const wid = workflowInfo().workflowId;
  const startedAt = workflowInfo().startTime;
  /** visible in the Temporal UI: ForgeStage = "build-1" */
  const mark = (stage: string) => upsertSearchAttributes([{ key: STAGE, value: stage }]);
  upsertSearchAttributes([{ key: TICKET, value: input.ticketId }]);
  const slug = `${input.ticketId}-r${input.revision}`;
  const branch = `forge/${slug}`;
  const maxLoops = input.maxLoops ?? 3;
  const ticket: P.TicketText = { ticketId: input.ticketId, title: input.title, description: input.description };

  const status: TicketStatus = { stage: 'start', phase: 'running', questions: [], steps: [], tests: [], egress: [], handoffs: [], guardReverts: [], quotaPauses: 0 };
  const answers: string[] = [];
  setHandler(statusQuery, () => status);
  setHandler(clarifySignal, (answer: string) => { answers.push(answer); });

  let notes = 0;
  const say = (text: string, state?: TicketState) => a.notify({ key: `${wid}:${++notes}`, ticketId: input.ticketId, issueId: input.source?.issueId, text, state });

  let workdir = '';
  let baseSha = '';
  let loops = 0;
  let asked = 0;

  /** One Claude call, sleeping on a durable timer through usage-limit resets. */
  async function claude(step: string, prompt: string, tools: string[], sessionId: string, resume: boolean, model: string | undefined, schema: string, forkFrom?: string) {
    status.stage = step;
    mark(step);
    let pauses = 0;
    for (;;) {
      const r: ClaudeStepResult = await claudeStep({ step, prompt, cwd: workdir, sessionId, resume, forkFrom: resume ? undefined : forkFrom, tools, maxTurns: 60, model, jsonSchema: schema });
      if (r.kind === 'done') {
        status.steps.push({
          step, sessionId: r.sessionId, attempt: r.attempt, resumed: r.resumed, orphanKilled: r.orphanKilled, quotaPauses: pauses,
          turns: r.turns, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens,
          costUsdEstimate: r.costUsdEstimate, durationMs: r.durationMs, permissionDenials: r.permissionDenials,
        });
        status.waitingUntil = undefined;
        status.stage = step;
        return r;
      }
      pauses += 1;
      status.quotaPauses += 1;
      status.stage = `${step}:waiting_for_quota`;
      status.waitingUntil = r.resetAt;
      await sleep(Math.max(1_000, Date.parse(r.resetAt) - Date.now()));
      resume = true; // the session exists; continue it
    }
  }

  /** A Claude step whose answer must match `schema`; one retry with the validation errors. */
  async function agent<T>(step: string, prompt: string, tools: string[], schema: z.ZodType<T>, opts: { sessionId?: string; model?: string; forkFrom?: string } = {}) {
    const sessionId = opts.sessionId ?? uuid4();
    let resume = opts.sessionId !== undefined;
    let p = prompt;
    for (let tries = 0; ; tries++) {
      const r = await claude(step, p, tools, sessionId, resume, opts.model, jsonSchema(schema), opts.forkFrom);
      const parsed = schema.safeParse(r.structured ?? safeJson(r.text));
      if (parsed.success) return { out: parsed.data, sessionId };
      if (tries >= 1) throw new Escalate(`the ${step} step's answer did not match its schema twice`);
      p = `Your answer did not match the required JSON schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}. Answer again.`;
      resume = true;
    }
  }

  /** Posts questions on the ticket and waits (durably, survives restarts) for the reporter's answer. */
  async function askReporter(questions: string[]): Promise<string> {
    const n = asked++;
    status.phase = 'needs_clarification';
    status.questions = questions;
    status.stage = 'waiting_for_reporter';
    mark('waiting_for_reporter');
    await say(`Needs clarification:\n${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`, 'Needs Clarification');
    // Answers arrive as a signal (CLI) or as a reply on the ticket, polled every 30 s.
    const askedAt = new Date(Date.now()).toISOString(); // workflow clock: replay-safe
    const deadline = Date.now() + msOf(input.clarificationTimeout ?? '7 days');
    while (answers.length <= n) {
      if (Date.now() >= deadline) throw new Escalate(`no answer from the reporter within ${input.clarificationTimeout ?? '7 days'}`);
      if (await condition(() => answers.length > n, input.source ? (input.replyPollSeconds ?? 30) * 1000 : deadline - Date.now())) break;
      if (input.source) {
        const replies = await a.ticketReplies({ issueId: input.source.issueId, sinceIso: askedAt });
        if (replies.length) answers.push(replies.join('\n\n'));
      }
    }
    status.phase = 'running';
    status.questions = [];
    await say('Thanks, continuing.', 'In Progress');
    return answers[n]!;
  }

  function handoff(h: Omit<Handoff, 'ticketId'>) {
    const parsed = Handoff.safeParse({ ...h, ticketId: input.ticketId });
    if (!parsed.success) throw new Escalate(`invalid handoff from ${h.fromStage}: ${parsed.error.issues[0]?.message}`);
    status.handoffs.push(parsed.data);
  }

  async function test(label: string): Promise<TestRunResult> {
    status.stage = `install:${label}`;
    const deps = await sbx.installDeps({ workdir, ticketId: input.ticketId, runKey: `${wid}:${label}:install` });
    status.egress.push(...deps.egress.map((e) => ({ ...e, stage: 'install' })));
    if (deps.status === 'failed') {
      status.tests.push({ label, passed: false, timedOut: false, durationMs: 0, network: 'proxy', deps: `failed: ${deps.reason}` });
      throw new Escalate(`dependency install failed: ${deps.reason}`);
    }
    status.stage = `test:${label}`;
    mark(`test:${label}`);
    const r = await sbx.runTests({ workdir, ticketId: input.ticketId, command: input.testCommand, runKey: `${wid}:${label}:test`, depsVolume: deps.volume, timeoutSec: input.testTimeoutSec });
    status.egress.push(...r.egress.map((e) => ({ ...e, stage: 'test' })));
    status.tests.push({ label, passed: r.passed, timedOut: r.timedOut, durationMs: r.durationMs, network: r.network, deps: deps.status });
    return r;
  }

  const finish = async (outcome: 'ready' | 'escalated', extra: Partial<TicketResult>): Promise<TicketResult> => {
    status.phase = 'done';
    status.stage = outcome;
    upsertSearchAttributes([{ key: STAGE, value: outcome }, { key: OUTCOME, value: outcome }]);
    const result: TicketResult = { outcome, branch, filesChanged: [], risky: [], loops, clarifications: asked, kind: status.kind, status, ...extra };
    const endedAt = new Date(Date.now()); // workflow clock: replay-safe
    try {
      await a.recordRun({
        workflowId: wid, ticketId: input.ticketId, revision: input.revision, outcome, reason: result.reason, kind: result.kind,
        startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), durationMs: endedAt.getTime() - startedAt.getTime(),
        loops, clarifications: asked, quotaPauses: status.quotaPauses, filesChanged: result.filesChanged.length, risky: result.risky.length,
        pullRequest: result.pullRequest?.url,
        steps: status.steps.map((s) => ({ step: s.step, durationMs: s.durationMs, turns: s.turns, inputTokens: s.inputTokens, outputTokens: s.outputTokens, cacheReadTokens: s.cacheReadTokens, costUsdEstimate: s.costUsdEstimate, resumed: s.resumed })),
        tests: status.tests.map((t) => ({ label: t.label, passed: t.passed, durationMs: t.durationMs, deps: t.deps })),
        egress: { allowed: status.egress.filter((e) => e.decision === 'allow').length, denied: status.egress.filter((e) => e.decision === 'deny').length },
        guardReverts: status.guardReverts.length, tags: input.tags,
      });
    } catch { /* the record is for reporting; never fail a ticket over it */ }
    return result;
  };

  try {
    // ── guard rails before any agent runs ──────────────────────────────────────
    const hits = injectionHits(`${input.title}\n${input.description}`);
    if (hits.length) throw new Escalate(`the ticket text looks like an attempt to steer the pipeline (${hits.length} pattern(s) matched)`);

    status.stage = 'workspace';
    let repoPath = input.repoPath;
    let baseRef = input.baseRef;
    if (input.repo) {
      repoPath = (await a.ensureRepo({ repo: input.repo })).repoPath;
      baseRef = `origin/${input.baseRef}`;
    }
    if (!repoPath) throw new Escalate('the ticket names no repository (add a "repo: owner/name" line)');
    const ws = await a.prepareWorkspace({ repoPath, baseRef, branch, workdir: `${input.worktreeRoot}/${slug}` });
    workdir = ws.workdir;
    baseSha = ws.baseSha;
    await say('Picked up by forge. Reading the code.', 'In Progress');

    // ── A+B understand: classify, scope, maybe ask ─────────────────────────────
    let u = await agent('understand', P.understand(ticket, []), READ, UnderstandOut, { model: input.models?.understand });
    while (!u.out.clear) {
      if (asked >= 2) throw new Escalate('the ticket is still unclear after two rounds of questions');
      const questions = u.out.questions.length ? u.out.questions : ['Could you describe the expected behaviour in more detail?'];
      await askReporter(questions);
      u = await agent('understand', P.understand(ticket, answers), READ, UnderstandOut, { sessionId: u.sessionId, model: input.models?.understand });
    }
    const understood = u.out;
    status.kind = understood.kind;
    status.spec = understood.spec;
    handoff({
      fromStage: 'understand', summary: understood.summary, filesTouched: [], filesOfInterest: understood.filesOfInterest,
      diffRef: { branch, sha: baseSha }, riskNotes: '', status: 'pass',
      artifacts: { spec: JSON.stringify(understood.spec) },
    });
    await say(`Understood as a ${understood.kind}. Acceptance criteria:\n${understood.spec.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`);

    // ── A₂ reproduce (fixes): a failing test before any fix ────────────────────
    let reproFiles: string[] = [];
    let reproSession: string | undefined;
    let reproSha = baseSha;
    if (understood.kind === 'fix') {
      // The suite must be green first, or a failing test proves nothing.
      const baseline = await test('baseline');
      if (!baseline.passed) throw new Escalate(`the existing tests ${baseline.timedOut ? 'time out' : 'already fail'} before any change; fix the suite first`);

      let hint: string | undefined;
      let rejected: string | undefined;
      for (let attempt = 0; ; attempt++) {
        const before = (await a.checkpoint({ workdir, message: `forge(${input.ticketId}): pre-repro` })).sha;
        // branch from the understand session: it has already read the code, so reproduce starts with that context
        const r = await agent(`reproduce-${attempt}`, P.reproduce(ticket, understood.spec, hint, rejected), EDIT, ReproOut, { model: input.models?.reproduce, forkFrom: u.sessionId });
        reproSession = r.sessionId;
        await a.checkpoint({ workdir, message: `forge(${input.ticketId}): reproduce` });
        const changed = await a.changedFiles({ workdir, sinceSha: before });
        const notTests = changed.filter((f) => !isTestPath(f));
        if (notTests.length) {
          await a.restoreFiles({ workdir, fromSha: before, paths: notTests, message: `forge(${input.ticketId}): revert non-test edits from reproduce` });
          status.guardReverts.push(...notTests.map((f) => `reproduce: ${f}`));
        }
        reproFiles = changed.filter(isTestPath);
        const t = reproFiles.length ? await test(`repro-${attempt}`) : undefined;
        // A failing run is not enough: it must finish, and fail because of this bug.
        rejected = undefined;
        if (t?.timedOut) rejected = 'the test run timed out instead of failing.';
        else if (t && !t.passed) {
          const check = await agent(`repro-check-${attempt}`, P.reproCheck(ticket, understood.spec, reproFiles, t.output), READ, ReproCheckOut, { model: input.models?.understand });
          if (!check.out.showsTheBug) rejected = `it does not fail because of this bug. ${check.out.why}`;
        }
        if (t && !t.passed && !rejected) {
          reproSha = (await a.checkpoint({ workdir, message: `forge(${input.ticketId}): repro` })).sha;
          handoff({
            fromStage: 'reproduce', summary: r.out.summary, filesTouched: reproFiles, filesOfInterest: understood.filesOfInterest,
            diffRef: { branch, sha: reproSha }, riskNotes: '', status: 'pass', artifacts: { testReport: t.output.slice(-3000) },
          });
          await say(`Reproduced the bug: ${reproFiles.join(', ')} ${reproFiles.length > 1 ? 'fail' : 'fails'} on the current code.`);
          break;
        }
        // Couldn't show the bug: undo the attempt and try once more. A faulty test is ours to fix; otherwise ask the reporter.
        if (reproFiles.length) await a.restoreFiles({ workdir, fromSha: before, paths: reproFiles, message: `forge(${input.ticketId}): drop non-reproducing test` });
        if (attempt >= 1) throw new Escalate(`could not reproduce the bug after two attempts${rejected ? `; the last test was rejected: ${rejected.slice(0, 300)}` : ''}`);
        if (rejected) continue;
        hint = await askReporter([`I couldn't reproduce this: ${reproFiles.length ? 'my test passes on the current code' : r.out.summary}. What exact input and steps show the problem?`]);
      }
    }

    // ── C build ⇄ E test ⇄ D review ────────────────────────────────────────────
    let buildSession: string | undefined;
    let feedback = '';
    let lastBuild: BuildOut | undefined;
    let lastReview: ReviewOut | undefined;
    let passed = false;
    let lastProblem = '';
    // After maxLoops failed rounds the builder is usually stuck on one approach: roll the code back to the
    // reproduction point and give a brand-new session one attempt + one fix round, told what failed before.
    let lastAttempt = maxLoops;
    let restartAt = -1;
    const maybeRestart = async (attempt: number) => {
      if (attempt !== lastAttempt || restartAt >= 0 || input.freshRestart === false) return;
      const stale = (await a.changedFiles({ workdir, sinceSha: reproSha })).filter((f) => !reproFiles.includes(f));
      if (stale.length) await a.restoreFiles({ workdir, fromSha: reproSha, paths: stale, message: `forge(${input.ticketId}): roll back for a fresh attempt` });
      restartAt = attempt + 1;
      lastAttempt = attempt + 2;
      buildSession = undefined;
      feedback = P.freshStart(lastProblem, feedback);
      await say(`${attempt + 1} attempts did not pass (${lastProblem}). Rolled back; trying once more with a fresh approach.`);
    };
    for (let attempt = 0; attempt <= lastAttempt; attempt++) {
      loops = attempt;
      const prompt = attempt === 0 ? P.build(ticket, understood, reproFiles, input.testCommand)
        : attempt === restartAt ? `${P.build(ticket, understood, reproFiles, input.testCommand)}\n\n${feedback}` : feedback;
      // the author lineage (understand → reproduce → build) shares context; the reviewer below stays a fresh, independent session
      const b = await agent(`build-${attempt}`, prompt, EDIT, BuildOut, { sessionId: buildSession, model: input.models?.build, forkFrom: attempt === 0 ? reproSession ?? u.sessionId : undefined });
      buildSession = b.sessionId;
      lastBuild = b.out;
      let head: { sha: string } = await a.checkpoint({ workdir, message: `forge(${input.ticketId}): build ${attempt}` });

      let guardNote = '';
      if (reproFiles.length) {
        const tampered = (await a.changedFiles({ workdir, sinceSha: reproSha })).filter((f) => reproFiles.includes(f));
        if (tampered.length) {
          head = await a.restoreFiles({ workdir, fromSha: reproSha, paths: tampered, message: `forge(${input.ticketId}): restore reproduction test` });
          status.guardReverts.push(...tampered.map((f) => `build-${attempt}: ${f}`));
          guardNote = P.buildFeedback('guard', `You edited the reproduction test (${tampered.join(', ')}).`) + '\n\n';
        }
      }
      handoff({
        fromStage: 'build', summary: b.out.summary, filesTouched: b.out.filesTouched, filesOfInterest: understood.filesOfInterest,
        diffRef: { branch, sha: head.sha }, riskNotes: b.out.riskNotes, status: 'pass', artifacts: {},
      });

      const t = await test(`build-${attempt}`);
      handoff({
        fromStage: 'test', summary: t.passed ? 'all tests pass' : 'tests failing', filesTouched: [], filesOfInterest: [],
        diffRef: { branch, sha: head.sha }, riskNotes: '', status: t.passed ? 'pass' : 'fail', artifacts: { testReport: t.output.slice(-3000) },
      });
      if (!t.passed) {
        lastProblem = 'tests failing';
        await say(`Attempt ${attempt + 1}: tests fail in the sandbox${attempt < lastAttempt ? ', fixing' : ''}.`);
        feedback = guardNote + P.buildFeedback('tests', t.output);
        await maybeRestart(attempt);
        continue;
      }

      const diff = await a.diffText({ workdir, baseSha });
      const rv = await agent(`review-${attempt}`, P.review(ticket, understood.spec, b.out, diff, true), READ, ReviewOut, { model: input.models?.review });
      lastReview = rv.out;
      const blocking = rv.out.findings.filter((f) => f.severity === 'blocking' && f.evidence.trim().length > 0);
      const unmet = rv.out.criteria.filter((c) => !c.met);
      const ok = blocking.length === 0 && unmet.length === 0;
      handoff({
        fromStage: 'review', summary: ok ? 'approved' : `${blocking.length} blocking finding(s), ${unmet.length} unmet criterion/criteria`,
        filesTouched: [], filesOfInterest: blocking.map((f) => f.file), diffRef: { branch, sha: head.sha },
        riskNotes: rv.out.securityNotes.slice(0, 600), status: ok ? 'pass' : 'fail', artifacts: { review: JSON.stringify(rv.out).slice(0, 4000) },
      });
      if (ok) { passed = true; break; }
      lastProblem = 'review requested changes';
      await say(`Attempt ${attempt + 1}: review requested changes${attempt < lastAttempt ? ', fixing' : ''}.`);
      feedback = guardNote + P.buildFeedback('review', P.reviewFeedback(rv.out));
      await maybeRestart(attempt);
    }
    if (!passed) throw new Escalate(`${lastProblem} after ${loops} loop(s) back to build${restartAt >= 0 ? ', including a fresh restart' : ''}`);

    // ── F sign-off ─────────────────────────────────────────────────────────────
    status.stage = 'signoff';
    const head = await a.checkpoint({ workdir, message: `forge(${input.ticketId}): final` });
    const diff = await a.diffSummary({ workdir, baseSha });
    if (diff.files.length === 0) throw new Escalate('the pipeline produced no changes');
    const risky = riskyChanges(diff.files);
    handoff({
      fromStage: 'signoff', summary: risky.length ? 'checks passed, risky area touched' : 'all checks passed',
      filesTouched: diff.files, filesOfInterest: risky.map((r) => r.file), diffRef: { branch, sha: head.sha },
      riskNotes: risky.map((r) => `${r.file}: ${r.why}`).join('; ').slice(0, 600), status: 'pass', artifacts: {},
    });
    status.stage = 'pull_request';
    const pr = await a.openPullRequest({
      repoPath: repoPath!, workdir, branch, base: input.baseRef,
      title: `${risky.length ? '[needs human review] ' : ''}[${input.ticketId}] ${input.title}`,
      body: prBody(input, status, lastBuild!, lastReview!, reproFiles, diff.stat, risky),
    });
    // A real GitHub PR: a separate workflow waits for the merge and tests the result.
    if (input.repo && pr.url.startsWith('https://')) {
      try {
        await startChild(afterMergeWorkflow, {
          workflowId: `after-merge-${slug}`, parentClosePolicy: ParentClosePolicy.ABANDON,
          args: [{ ticketId: input.ticketId, revision: input.revision, repo: input.repo, prNumber: pr.number, testCommand: input.testCommand, worktreeRoot: input.worktreeRoot, source: input.source, pollSeconds: input.mergePollSeconds }],
        });
      } catch (err) { if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err; }
    }
    const extra = { headSha: head.sha, pullRequest: { number: pr.number, url: pr.url }, filesChanged: diff.files, risky };
    if (risky.length) {
      await say(`Escalated: needs human review. Tests and review passed, but the change touches ${risky.map((r) => `${r.file} (${r.why})`).join(', ')}. PR: ${pr.url}`, 'Escalated');
      return await finish('escalated', { ...extra, reason: `touches a risky area: ${risky.map((r) => r.why).join(', ')}` });
    }
    await say(
      `READY: ${lastBuild!.summary}\nTested: ${reproFiles.length ? `reproduction test ${reproFiles.join(', ')} now passes; ` : ''}full suite passes in the sandbox.\n` +
      `Residual risk: ${lastBuild!.riskNotes || 'none noted'}\nPR: ${pr.url}`,
      'In Review',
    );
    return await finish('ready', extra);
  } catch (err) {
    const reason = err instanceof Escalate ? err.message
      : err instanceof ActivityFailure ? `${status.stage} failed after retries: ${err.cause?.message ?? err.message}`
      : undefined;
    if (reason === undefined) throw err;
    await say(`Escalated: needs human review. ${reason}.`, 'Escalated');
    return await finish('escalated', { reason });
  }
}

/** "30 seconds", "2 minutes", "7 days", or a number of ms. */
function msOf(d: Duration): number {
  if (typeof d === 'number') return d;
  const m = /^(\d+)\s*([a-z]+)$/i.exec(String(d).trim());
  const u = m?.[2]?.toLowerCase() ?? '';
  const mult = u === 'ms' || u.startsWith('milli') ? 1
    : u === 's' || u.startsWith('sec') ? 1e3
    : u === 'm' || u.startsWith('min') ? 6e4
    : u === 'h' || u.startsWith('hour') ? 36e5
    : u === 'd' || u.startsWith('day') ? 864e5 : NaN;
  return m && !Number.isNaN(mult) ? Number(m[1]) * mult : 7 * 864e5;
}

/** Models sometimes write a literal "\\n" inside JSON strings; show it as a line break. */
const unescape = (s: string) => s.replace(/\\n/g, '\n');

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function prBody(input: TicketInput, s: TicketStatus, b: BuildOut, r: ReviewOut, repro: string[], stat: string, risky: { file: string; why: string }[]): string {
  const crit = r.criteria.map((c) => `- [${c.met ? 'x' : ' '}] ${c.criterion}: ${c.why}`).join('\n');
  const tests = s.tests.map((t) => `- ${t.label}: ${t.passed ? 'pass' : 'fail'} (deps ${t.deps}, network ${t.network}, ${Math.round(t.durationMs / 1000)}s)`).join('\n');
  const denied = s.egress.filter((e) => e.decision === 'deny');
  const allowed = s.egress.filter((e) => e.decision === 'allow');
  const steps = s.steps.map((x) => `- ${x.step}: ${x.turns} turns, ${x.outputTokens} output tokens${x.resumed ? ', resumed' : ''}${x.quotaPauses ? `, ${x.quotaPauses} quota pause(s)` : ''}`).join('\n');
  return [
    `Automated change for **${input.ticketId}** (revision ${input.revision}), opened by forge.`,
    ...(risky.length ? ['', `> **Needs human review**: touches ${risky.map((x) => `\`${x.file}\` (${x.why})`).join(', ')}.`] : []),
    '', '## What changed', b.summary, '', '```', stat, '```',
    '', '## Acceptance criteria (independent review)', crit,
    '', '## Review', `Impact: ${unescape(r.impact)}`, `Security: ${unescape(r.securityNotes) || 'nothing noted'}`,
    ...r.findings.filter((f) => f.severity === 'minor').map((f) => `- minor, \`${f.file}\`: ${f.issue}`),
    '', `## Tests (\`${input.testCommand}\`, sandboxed, offline)`, repro.length ? `Reproduction test: ${repro.map((f) => `\`${f}\``).join(', ')}` : 'No reproduction test (feature).', tests,
    ...(s.guardReverts.length ? ['', '## Guard reverts', ...s.guardReverts.map((g) => `- ${g}`)] : []),
    '', '## Network (forge-network-policy.yml)',
    `- allowed: ${allowed.length} connection(s) to ${[...new Set(allowed.map((e) => e.target))].join(', ') || 'nothing'}`,
    ...denied.map((e) => `- **blocked** ${e.stage}: ${e.target} (${e.reason})`),
    '', '## Agent steps', steps,
  ].join('\n');
}
