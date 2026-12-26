# Forge roadmap

Budget: Claude subscription only (`claude -p`). The $200 API credits are a capped reserve,
never the engine. Everything below uses free tools only.
A phase is done when its **exit test** passes. Numbers go in `RESULTS.md`.

Recommended order: **0.5 → 1 → 2**, then 3 when wanted, or pick from 4–8.
Phases 1–3 are what make the project strong; 4–8 are optional depth.

---

## Phase 0: durable pipeline ✅ done
- Workflow per ticket revision: understand → reproduce → build ⇄ test ⇄ review (max 3 loops) → sign-off
- `claude -p` on the subscription with `ANTHROPIC_API_KEY` stripped; per-stage tools; no MCP; no shell for the agent
- Crash recovery: resume the same Claude session, orphaned claude killed first; usage limit → durable timer → same session
- Network policy as code: per-run internal network, logging egress proxy, default deny, no ingress
- Lockfile-only install stage (scripts off, registry only, cached) + offline test stage
- Guards: repro test protected, reproduce may only touch tests, risky areas escalate, prompt-injection filter
- Tracker in/out (Linear + local), clarification wait, Zod handoffs, structured agent output
- Tests: 43 unit, chaos suite 71/71 across 25 scenarios
- **Live:** real Linear ticket → real GitHub PR (FOR-2 → aishverse1/forge-demo PR #1, 18 Dec 2026)

**Exit test:** kill -9 mid-step → no re-run steps, no duplicate PR. ✅ ~19 s recovery.

## Phase 0.5: loose ends (½ session)
- [x] Add an **In Review** state to the FORGE team in Linear so tickets move instead of getting a label
- [x] Live clarification: a vague ticket, answer by replying on Linear, run continues (FOR-4 → PR #3, 26 Dec 2026)
- [x] Finished tickets ran again once Temporal deleted the old run (24 h); intake now goes by the ticket's own state (chaos V)
- [x] `npm run ticket -- retry --id <id>`: next revision of an escalated ticket, text re-read from the tracker (chaos R)
- [ ] Record the demo video (DEMO.md), including the kill -9 scene
- [ ] Observe one real usage-limit message and the resume after reset (happens on its own; check the log)

**Exit test:** a vague Linear ticket goes question → reply → PR with no terminal input.

## Phase 1: evals, the resume numbers (2–3 sessions) ⭐ most important
- [x] Pick small MIT TypeScript repos with fast, dependency-light test suites (unjs: ufo, pathe, radix3, defu, knitwork, scule, cookie-es)
- [x] Task format (`evals/tasks/<id>/`): upstream, base SHA, hidden tests, pinned tooling; ticket text in `evals/tickets.json`
- [x] 34 tasks validated in the sandbox from 50 real bug-fix commits (no injected bugs needed)
- [x] Runner (`npm run eval`): local tracker + local PR ledger, one workflow per task, k=3 trials, runs overnight, pauses on usage limits by itself
- [x] Grader: copy hidden tests into the final branch and run them in the sandbox. Forge never sees them
- [x] Record per task: pass@1, pass^3 (all 3 trials pass), escalations, loops, tokens, wall time
- [x] Baseline to compare against: one plain `claude -p "fix this"` per task with no pipeline
- [ ] Read 10 transcripts by hand before trusting any score; write what failed and why
- [x] `RESULTS.md` with the table and the failure categories (`npm run eval:report`)

Found by the evals and fixed in forge: vite/vitest projects could not start in the sandbox (read-only `node_modules`);
the injection filter blocking honest security reports; narrow symptom-only fixes (builder + reviewer now target the root cause).
- [x] Re-run the forge side with those fixes and report before/after (v2 in `RESULTS.md`: 81% → 87%, baseline 91%)
- [x] Reproduce accepted any failing test run; now it needs a green suite first, no timeout, and a failure caused by the bug (chaos S, T, U)
- [ ] Measure the current code on ~10 new bugs that were not used to tune it

**Exit test:** `npm run eval` reproduces the numbers in `RESULTS.md`; the pipeline vs. bare-claude comparison is in it, even if the pipeline loses.

Cost: subscription quota only. ~25 tasks × 3 trials ≈ 75 runs, spread over 2–3 nights.

## Phase 2: observability (1 session)
- [x] `runs.jsonl`: one line per finished ticket (outcome, stage times, loops, tokens, cost estimate, egress counts)
- [x] Temporal search attributes (ForgeTicket, ForgeStage, ForgeOutcome) so the Temporal UI can filter runs
- [x] `npm run report`: a single static HTML page from `runs.jsonl` (no server, opens in a browser)
- [x] Eval results feed the same page

**Exit test:** after the eval run, one command produces the page with per-stage time and tokens.

## Phase 3: agent inside the sandbox (1–2 sessions), not started (paused by choice after Phase 2)
Today only the tests are sandboxed; Claude runs on your Mac (with no shell, but still on the host).
- [ ] Image with the claude CLI; worktree streamed in as today, diff streamed back out
- [ ] Auth with a subscription token (`claude setup-token`) passed as an env var, never written to disk
- [ ] Egress policy for a new `agent` stage: api.anthropic.com:443 only (+ registry if it needs to install)
- [ ] Now Bash can be allowed for the builder, since it is inside the box
- [ ] Doc: the token can be read by code in the container → short-lived token, revoke after demo
- [ ] New-dependency check: package exists and is older than 72 h (slopsquatting guard)

**Exit test:** automated test that, inside the agent container, api.anthropic.com works and npmjs.org, github.com, 169.254.169.254 and the host are unreachable.

## Phase 4: review ∥ test (½ session)
- [ ] Run review and tests in parallel (matches the original v1 design: D ∥ E)
- [ ] Merge their feedback into one build round

**Exit test:** chaos suite still passes; median ticket time drops (measured with Phase 2).

## Phase 5: impact analysis (2 sessions)
- [ ] Use the TypeScript compiler API (free) to list callers of every changed export
- [ ] Give the reviewer that list instead of making it grep; flag changes to widely used exports as risky
- [ ] Eval: tasks where a fix breaks a caller; does impact analysis catch more?

**Exit test:** measurable difference on the impact-related eval tasks, either way, written down.

## Phase 6: stronger tests (2 sessions)
- [ ] Blind test writer: a separate session that writes tests from the spec without seeing the implementation
- [ ] Mutation testing with Stryker (free) on changed files: did the new tests actually catch broken code?
- [ ] Human approval for risky PRs via a Temporal update (approve/reject from the CLI or a Linear reply)

**Exit test:** a fix with weak tests is caught by mutation score and loops back.

## Phase 7: more languages (1 session each)
- [ ] pnpm and yarn lockfiles
- [ ] Python with `uv` (lockfile-only, same proxy, PyPI allowlisted)

**Exit test:** one live ticket per added ecosystem.

## Phase 8: after merge (2–3 sessions)
- [x] Test the merge commit and report on the ticket (chaos W, X, Y)
- [ ] Local Kubernetes with kind (free), demo app deployed
- [ ] Canary rollout + automatic rollback on error rate (Argo Rollouts)
- [ ] Forge comments the deploy result on the ticket

**Exit test:** a bad merge rolls back on its own and the ticket says so.

---

## Not doing (and why)
- **Linear webhooks:** need a public URL; polling every 10–30 s is fine for one person.
- **Hosted deployment of forge itself:** costs money; it runs on your laptop.
- **API credits as the engine:** subscription only; credits are kept for emergencies.
