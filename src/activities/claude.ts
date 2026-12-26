import { spawn, execFileSync } from 'node:child_process';
import { Context, ApplicationFailure } from '@temporalio/activity';
import { detectQuotaHit } from './quota.js';

/**
 * One agent step: the unmodified `claude` CLI in headless mode (-p), billed to the
 * Claude subscription, never to API credits (ANTHROPIC_API_KEY is stripped).
 *
 * Crash recovery:
 * - The workflow chooses the session id. The first attempt creates it with --session-id.
 * - The activity heartbeats { sessionStarted, pgid }. If the worker dies, Temporal
 *   retries the activity on another worker; that attempt reads the last heartbeat,
 *   kills the orphaned claude process group (it would otherwise keep editing the same
 *   files), and continues the conversation with --resume +
 *   CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1.
 * - If the worker died before the CLI saved the session, --resume fails with
 *   "No conversation found"; then the session is started fresh under the same id.
 */

export interface ClaudeStepInput {
  step: string;
  prompt: string;
  cwd: string;
  sessionId: string;
  /** true when the session already exists (fix rounds, after a quota pause) */
  resume: boolean;
  /** start the new session as a branch of this one (--fork-session), so it keeps what that stage already read */
  forkFrom?: string;
  /** built-in tools the model can see and use; nothing else is available */
  tools: string[];
  maxTurns: number;
  model?: string;
  /** JSON Schema the final answer must match (--json-schema); returned as `structured` */
  jsonSchema?: string;
}

export interface StepUsage {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** the CLI's own estimate; a subscription is not billed per token */
  costUsdEstimate: number;
  durationMs: number;
}

export type ClaudeStepResult =
  | ({ kind: 'done'; sessionId: string; text: string; structured: unknown; permissionDenials: number; resumed: boolean; attempt: number; orphanKilled: boolean } & StepUsage)
  | { kind: 'quota'; sessionId: string; limit: string; resetAt: string; parsed: boolean; message: string };

interface Heartbeat {
  sessionStarted: boolean;
  pgid?: number;
}

const HEARTBEAT_EVERY_MS = 2_000;
const NO_SESSION_RE = /no conversation found|session .* not found/i;

export async function claudeStep(input: ClaudeStepInput): Promise<ClaudeStepResult> {
  const ctx = Context.current();
  const prior = ctx.info.heartbeatDetails as Heartbeat | undefined;
  const orphanKilled = prior?.pgid ? await killOrphan(prior.pgid) : false;
  const resume = input.resume || prior?.sessionStarted === true;

  let run = await runClaude(input, resume, ctx);
  if (resume && !input.resume && NO_SESSION_RE.test(run.stdout + run.stderr)) {
    run = await runClaude(input, false, ctx);
  }
  // the parent session is gone (e.g. claude's session store was cleared): the prompt is self-contained, start fresh
  if (!resume && input.forkFrom && NO_SESSION_RE.test(run.stdout + run.stderr)) {
    run = await runClaude({ ...input, forkFrom: undefined }, false, ctx);
  }

  const json = parseJson(run.stdout);
  const quota = detectQuotaHit(`${json?.result ?? ''}\n${run.stderr}`);
  if (quota) {
    const override = Number(process.env['FORGE_QUOTA_RESET_OVERRIDE_MS'] ?? '');
    const resetAt = override > 0 ? new Date(Date.now() + override) : quota.resetAt;
    return { kind: 'quota', sessionId: input.sessionId, limit: quota.limit, resetAt: resetAt.toISOString(), parsed: quota.parsed, message: quota.message };
  }

  // Bad arguments won't fix themselves on retry: fail the step at once.
  if (run.code !== 0 && /is not a valid JSON Schema|unknown option|error: option/i.test(run.stderr + run.stdout)) {
    throw ApplicationFailure.nonRetryable(`claude step "${input.step}" rejected its arguments: ${clip(run.stderr || run.stdout, 500)}`, 'ClaudeBadArguments');
  }
  if (run.code !== 0 || !json || json.is_error) {
    throw ApplicationFailure.retryable(
      `claude step "${input.step}" failed (exit ${run.code}): ${clip(json?.result ?? run.stderr, 500)}`,
      'ClaudeStepFailed',
    );
  }

  return {
    kind: 'done',
    sessionId: json.session_id ?? input.sessionId,
    text: json.result ?? '',
    structured: json.structured_output ?? null,
    permissionDenials: json.permission_denials?.length ?? 0,
    resumed: resume,
    attempt: ctx.info.attempt,
    orphanKilled,
    turns: json.num_turns ?? 0,
    inputTokens: (json.usage?.input_tokens ?? 0) + (json.usage?.cache_creation_input_tokens ?? 0),
    outputTokens: json.usage?.output_tokens ?? 0,
    cacheReadTokens: json.usage?.cache_read_input_tokens ?? 0,
    costUsdEstimate: json.total_cost_usd ?? 0,
    durationMs: json.duration_ms ?? 0,
  };
}

function cliArgs(input: ClaudeStepInput, resume: boolean): string[] {
  const tools = input.tools.join(',');
  return [
    '-p',
    '--output-format', 'json',
    '--max-turns', String(input.maxTurns),
    '--permission-mode', 'dontAsk', // anything not pre-approved is denied, never prompted
    '--tools', tools, // the only built-in tools that exist for this step
    '--allowedTools', tools, // ...and they are pre-approved
    '--strict-mcp-config', // no MCP servers from the user's config
    ...(resume ? ['--resume', input.sessionId]
      : input.forkFrom ? ['--resume', input.forkFrom, '--fork-session', '--session-id', input.sessionId]
      : ['--session-id', input.sessionId]),
    ...(input.model ? ['--model', input.model] : []),
    ...(input.jsonSchema ? ['--json-schema', input.jsonSchema] : []),
  ];
}

interface RunOutput { code: number | null; stdout: string; stderr: string }

function runClaude(input: ClaudeStepInput, resume: boolean, ctx: Context): Promise<RunOutput> {
  const env: NodeJS.ProcessEnv = { ...process.env, FORGE_STEP: input.step };
  if (process.env['FORGE_ALLOW_API_KEY'] !== '1') delete env['ANTHROPIC_API_KEY'];
  if (resume) env['CLAUDE_CODE_RESUME_INTERRUPTED_TURN'] = '1';

  return new Promise((resolve, reject) => {
    const child = spawn(process.env['CLAUDE_BIN'] ?? 'claude', cliArgs(input, resume), {
      cwd: input.cwd,
      env,
      detached: true, // own process group, so a later attempt can kill it and its children
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.stdin.end(input.prompt); // on stdin, so it can't be read as another --tools value

    const beat = () => ctx.heartbeat({ sessionStarted: true, pgid: child.pid } satisfies Heartbeat);
    beat();
    const timer = setInterval(beat, HEARTBEAT_EVERY_MS);
    const onCancel = () => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ } };
    ctx.cancellationSignal.addEventListener('abort', onCancel, { once: true });

    child.on('error', (err) => { clearInterval(timer); reject(err); });
    child.on('close', (code) => {
      clearInterval(timer);
      ctx.cancellationSignal.removeEventListener('abort', onCancel);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Kills the claude process group left behind by a worker that died mid-step.
 * Checks the command line first so a recycled pid is never touched.
 */
async function killOrphan(pgid: number): Promise<boolean> {
  let cmd = '';
  try {
    cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pgid)]).toString();
  } catch {
    return false; // not running
  }
  const bin = (process.env['CLAUDE_BIN'] ?? 'claude').split('/').pop()!;
  if (!cmd.includes(bin)) return false;
  try { process.kill(-pgid, 'SIGTERM'); } catch { return false; }
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { process.kill(pgid, 0); } catch { return true; }
  }
  try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ }
  return true;
}

interface ClaudeJson {
  is_error?: boolean;
  result?: string;
  session_id?: string;
  num_turns?: number;
  total_cost_usd?: number;
  duration_ms?: number;
  structured_output?: unknown;
  permission_denials?: unknown[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
}

function parseJson(stdout: string): ClaudeJson | null {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    if (!line.trim().startsWith('{')) continue;
    try { return JSON.parse(line) as ClaudeJson; } catch { /* keep looking */ }
  }
  try { return JSON.parse(stdout) as ClaudeJson; } catch { return null; }
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
