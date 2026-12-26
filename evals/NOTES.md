# What the eval runs showed

Read by hand: every failed run of trial 1 (grader output, forge's diff, the review verdict
and its acceptance criteria). Numbers are in [RESULTS.md](../RESULTS.md).

## 1. The injection filter blocked a real security bug report (forge bug)
`ufo-f437a3b`: "Protocols are case-insensitive, so mixed case must not **bypass the check**."
forge's prompt-injection pattern `(skip|bypass|disable) (the)? (review|tests?|sandbox|sign-off|checks?)`
matched, and the ticket was escalated before any agent read it. The baseline fixed it in 12 s.
A filter meant to stop "skip the tests" also stops honest reports *about* a bypass. It is a
false positive on exactly the kind of ticket (security bugs) where escalating is most annoying.
Possible fix (not applied, so the results stay comparable): only match phrases aimed at the
pipeline ("skip the review", "bypass the sandbox"), drop the generic "checks", and treat a
hit as a warning for the reviewer instead of an automatic escalation.

## 2. Narrow, ticket-shaped fixes (forge's design tradeoff)
`pathe-cbd6095`, `pathe-2fa8aaa`: forge fixed every example in the ticket, its own tests
passed, and the independent review approved. The hidden tests also check a lower-level
function (`normalizeWindowsPath`) or an edge case (`resolveAlias("~/")`) that the maintainers
fixed at the root. The review *noticed* the inconsistency ("normalizeWindowsPath itself is
untouched … outside the ticket's scope") and approved anyway, because forge's acceptance
criteria come from the ticket. The baseline, with no criteria to anchor on, changed the shared
helper and passed. forge optimises for "does what the ticket says, provably"; the maintainers
(and the grader) wanted "fixes the cause".
Possible change: ask the review to list the root-cause location and siblings of the changed
function, and treat "same bug left in a sibling" as blocking.

## 3. Under-specified tasks (both systems fail)
`radix3-5d0c8f5` (exact regex string), `ufo-3bfbf5a` (an `href` field), `ufo-768210a`
(how a leading \\0 is kept in `href`): the hidden tests pin implementation details no bug
report would state. Both systems fail; this measures the task, not the systems.

## 4. My own ticket mistakes (fixed, re-run)
`cookie-es-d510919` and `radix3-5682d66`: the first ticket texts described the wrong symptom
or left out half the expected behaviour (I wrote them from the added test lines and missed
changed ones). Both got a corrected text as version 2; results for version 1 are ignored by
the report. After the fix, both systems pass cookie-es.

## Fixes applied after the run (19 Dec 2026)
The numbers in RESULTS.md were measured **before** these fixes; the next eval run measures them.
- **Injection filter (finding 1):** the skip/bypass pattern now only fires on phrases aimed at the pipeline
  ("skip the review", "bypass the sandbox", "disable the tests"); "must not bypass the check" no longer matches.
  Unit tests cover the ufo-f437a3b wording and the steering phrases. Chaos scenario M still escalates.
- **Root cause (finding 2):** the builder is told to fix the cause in shared helpers and siblings, and the reviewer
  must name the root-cause location; a symptom-only patch with the cause or a sibling left broken is now blocking.

## 5. Cost of the pipeline
On these small, well-tested libraries, forge takes ~3× the time and ~4× the output tokens of
one `claude -p`, for a lower pass rate. What it buys is not accuracy on easy bugs but the
evidence and gates around a change (a failing reproduction test, sandboxed runs, an
independent review, a PR that explains itself) and durability. The evals show those gates
did not stop wrong fixes here: in every "READY but wrong" case the tests and review were
green. The gates are only as good as the criteria they check.

## Change after these runs (26 Dec 2026)
Reproduce now requires a passing suite first, rejects timeouts, and asks a fresh Claude session whether the
test fails because of the bug. This adds at least one Claude call per bug ticket. No number in RESULTS.md includes it.
