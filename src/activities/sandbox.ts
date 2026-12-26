import { installDeps as install, type DepsResult } from '../sandbox/deps.js';
import { runSandboxed, type EgressDecision } from '../sandbox/docker.js';
import { loadPolicy } from '../sandbox/policy.js';

export type { DepsResult, EgressDecision };

/** Install stage: lockfile-only, scripts off, registry-only egress, cached by lockfile hash. */
export async function installDeps(input: { workdir: string; ticketId: string; runKey: string }): Promise<DepsResult> {
  return install(input, await loadPolicy());
}

export interface TestRunInput {
  workdir: string;
  ticketId: string;
  command: string;
  runKey: string;
  depsVolume?: string;
  timeoutSec?: number;
}

export interface TestRunResult {
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** tail of stdout+stderr, fed back to the coder on failure */
  output: string;
  durationMs: number;
  network: 'none' | 'proxy';
  egress: EgressDecision[];
}

/** Test stage: the repo's tests, offline, on the cached dependencies (mounted read-only). */
export async function runTests(input: TestRunInput): Promise<TestRunResult> {
  // node_modules is a writable folder of links into the read-only cache: the packages can't be
  // changed, but tools that keep scratch files there (vite's .vite-temp, caches) still work.
  const link = input.depsVolume
    ? 'mkdir -p node_modules && for e in /cache/node_modules/* /cache/node_modules/.[!.]*; do [ -e "$e" ] && ln -s "$e" node_modules/; done; '
    : '';
  const r = await runSandboxed({
    ticketId: input.ticketId, stage: 'test', runKey: input.runKey, workdir: input.workdir,
    timeoutSec: input.timeoutSec ?? 600, command: `${link}${input.command}`,
    volumes: input.depsVolume ? [{ name: input.depsVolume, target: '/cache', readOnly: true }] : [],
  }, await loadPolicy());
  return { passed: r.exitCode === 0 && !r.timedOut, ...r };
}
