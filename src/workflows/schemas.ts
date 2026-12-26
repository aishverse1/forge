import { z } from 'zod';

/**
 * What each agent must return (sent to the CLI as --json-schema and checked again
 * here), and the handoff object stages pass along. Pure: safe inside a workflow.
 */

export const Spec = z.object({
  expected: z.string().describe('the behaviour the ticket wants'),
  actual: z.string().describe('the current behaviour (for a fix) or "does not exist" (for a feature)'),
  constraints: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1).max(8).describe('concrete, checkable statements'),
});
export type Spec = z.infer<typeof Spec>;

export const UnderstandOut = z.object({
  kind: z.enum(['fix', 'feature']),
  clear: z.boolean().describe('false only if a competent engineer could not start without asking'),
  questions: z.array(z.string()).max(3).describe('questions for the reporter when clear is false; otherwise empty'),
  summary: z.string().max(600),
  spec: Spec,
  filesOfInterest: z.array(z.string()).max(20),
});
export type UnderstandOut = z.infer<typeof UnderstandOut>;

export const ReproOut = z.object({
  reproduced: z.boolean().describe('true if you wrote a test that should fail on the current code'),
  testFiles: z.array(z.string()).describe('test files you created or changed'),
  summary: z.string().max(600),
});
export type ReproOut = z.infer<typeof ReproOut>;

export const ReproCheckOut = z.object({
  showsTheBug: z.boolean().describe('true only if the test fails because of the bug in the ticket'),
  why: z.string().max(600),
});
export type ReproCheckOut = z.infer<typeof ReproCheckOut>;

export const BuildOut = z.object({
  summary: z.string().max(600),
  filesTouched: z.array(z.string()),
  riskNotes: z.string().max(600).describe('anything a reviewer should look at closely; empty if none'),
});
export type BuildOut = z.infer<typeof BuildOut>;

export const Finding = z.object({
  severity: z.enum(['blocking', 'minor']),
  file: z.string(),
  issue: z.string(),
  evidence: z.string().describe('the exact code, behaviour or test that shows the problem'),
});

export const ReviewOut = z.object({
  verdict: z.enum(['approve', 'changes_requested']),
  criteria: z.array(z.object({ criterion: z.string(), met: z.boolean(), why: z.string() })),
  findings: z.array(Finding),
  impact: z.string().describe('other code that uses the changed code, and whether it still works'),
  securityNotes: z.string(),
});
export type ReviewOut = z.infer<typeof ReviewOut>;

const NO_INLINE_DIFF = (s: string) => !/^(diff --git|@@ |\+\+\+ |--- a\/)/m.test(s);

/** Passed between stages: a pointer to the code (branch + SHA), never the code itself. */
export const Handoff = z.object({
  fromStage: z.enum(['understand', 'reproduce', 'build', 'test', 'review', 'signoff']),
  ticketId: z.string(),
  summary: z.string().max(600).refine(NO_INLINE_DIFF, 'inline diffs are not allowed in a handoff'),
  filesTouched: z.array(z.string()),
  filesOfInterest: z.array(z.string()),
  diffRef: z.object({ branch: z.string(), sha: z.string().regex(/^[0-9a-f]{40}$/) }),
  riskNotes: z.string().max(600).refine(NO_INLINE_DIFF, 'inline diffs are not allowed in a handoff'),
  status: z.enum(['pass', 'fail', 'needs_clarification']),
  artifacts: z.record(z.string(), z.string().max(4000)),
}).strict();
export type Handoff = z.infer<typeof Handoff>;

/** The claude CLI validates --json-schema as draft-07 and rejects a 2020-12 "$schema" header. */
export const jsonSchema = (s: z.ZodType): string => {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(s, { target: 'draft-07' }) as Record<string, unknown>;
  return JSON.stringify(schema);
};
