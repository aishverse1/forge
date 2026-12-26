# forge

A ticket goes in, a tested pull request comes out. The ticket is the interface: you
never talk to the agents, the pipeline reports progress, asks questions and gives its
verdict on the ticket. Every run is a durable Temporal workflow: kill the worker, hit a
usage limit, or send the same ticket twice, and it still finishes with exactly one PR.

Runs entirely on a laptop. The only paid thing is the Claude subscription you already
have; forge never uses API credits (it strips `ANTHROPIC_API_KEY` before calling `claude`).

## How a ticket runs

```
injection filter ─► understand ─► reproduce ─► build ─► test ─► review ─► sign-off ─► PR
                       │ unclear     │ can't        ▲      │fail    │changes     │ risky area
                       ▼             ▼ repro        └──────┴────────┘            ▼
                ask the reporter, wait durably    max 3 loops, then Escalated   Escalated + PR
```

| Stage | Who | Tools | Output (JSON schema, checked twice) |
|---|---|---|---|
| understand | Claude (Haiku) | Read, Grep, Glob | kind (fix/feature), clear?, ≤3 questions, spec with acceptance criteria |
| reproduce (fixes) | Claude | + Edit, Write | a test that must **fail** in the sandbox because of the ticket's bug (see below); non-test edits are reverted |
| build | Claude, one session across loops | + Edit, Write | summary, files, risk notes; edits to the repro test are reverted |
| test | forge | none (sandbox) | install (registry only) + full suite offline |
| review | Claude, fresh session each loop | Read, Grep, Glob | verdict per acceptance criterion, impact, security; only findings **with evidence** loop back |
| sign-off | forge (deterministic) | none | READY, or Escalated if auth/billing/CI/migrations/deps/secrets/agent files changed |

- **"Reproduced" means three things.** The existing suite passes before any change; the run with the
  new test finishes (a timeout doesn't count); and a fresh read-only Claude session confirms it fails
  because of this bug, not a broken import or wrong expectation. A rejected test is rewritten once.
- **Clarification is a durable wait.** The question goes on the ticket and the workflow
  sleeps until the reporter answers (signal `clarify`), for up to 7 days, through worker
  restarts. The understand session is resumed with the answer.
- **Handoffs** between stages are Zod-validated objects with a branch + SHA pointer;
  inline diffs are rejected.
- **Outcomes** posted on the ticket: `READY: fixed X, tested Y, residual risk Z`,
  `Escalated: <reason>`, or `Needs clarification: <≤3 questions>`.

### After the merge
Forge never merges. When it opens a GitHub PR it also starts a small workflow (`after-merge-<ID>-r<rev>`)
that waits up to 30 days for you to merge. Then it runs the full suite on the merge commit, because a PR can
pass alone and still break `main` together with other changes. Pass: the ticket moves to **Done**. Fail: it is
**Escalated** with the test output. Either way the comment lists every check and, for node:test and
vitest, each test (vitest: each file). It only reports; reverting is your call. It tests code, not a running
deployment. By hand, within 24 h of the run: `npm run ticket -- verify --id <ID> --wait`.

### Tickets in, comments out
- **Intake** is one long-lived workflow (`forge-intake`) that polls the tracker every 30 s
  for tickets labelled `forge` that are not started yet (Triage, Backlog, Todo) and starts one
  ticket workflow each. Two things stop a second run: the workflow id, while Temporal still has the
  run (24 h by default), and after that the ticket itself, which is In Progress or later, or has a
  `forge: <state>` label. Polling needs no public URL.
- Tickets use the v1 format: `repo: owner/name` and `target_branch: main` lines, then the
  bug. **Repos must be on the `FORGE_REPOS` allowlist**; anything else is escalated untouched.
- Progress, questions and the outcome are posted as comments; the ticket moves to
  In Progress / In Review (or gets a `forge: <state>` label). A reply on the ticket answers
  the pipeline's questions. Comments are idempotent (a key in each comment).
- Trackers: **Linear** (official SDK, personal API key, free plan) or a **local** file
  tracker with identical behaviour, used by the chaos tests and offline demos.

### Durability
- Each Claude call, test run and side effect is a Temporal activity; after a crash a new
  worker continues from the first unfinished step without re-running finished ones.
- The activity heartbeats the session and the claude process group. A retry kills the
  orphaned claude left by the dead worker, then continues the same conversation with `--resume`.
- A usage-limit message becomes a durable timer until the reset; then the same session resumes.
- One PR per branch: every path looks for an existing PR before creating one.

### Sandbox and network
- **Network policy as code** (`forge-network-policy.yml`): default deny, no ingress.
  Every sandbox gets its own internal Docker network; the only way out is a forge egress
  proxy that allows HTTPS tunnels to the stage's allowlist, re-checks the resolved IP
  against `alwaysBlock` (metadata, private ranges), and logs every allow/deny with the
  ticket id. Blocked attempts are listed on the PR.
  - **install**: `npm ci --ignore-scripts`, lockfile required, only `registry.npmjs.org:443`;
    `node_modules` cached in a volume keyed by the lockfile hash.
  - **test**: `--network none`, cached deps mounted read-only.
- **Hardening.** Non-root, all capabilities dropped, no-new-privileges, read-only root,
  CPU/memory/pid limits. Nothing from the host is mounted: the worktree is streamed in as a tar.
- **Agents never run commands.** Each stage gets only the built-in tools it needs
  (`--tools`), no MCP servers, `--permission-mode dontAsk`.

## Run it

```sh
npm install
npm run doctor    # checks Docker, Temporal, claude, gh, .env, Linear, the repo allowlist
npm test          # 43 unit tests: rules, schemas, quota parsing, network policy (needs Docker)
npm run chaos     # 25 scenarios / 71 checks on a real Temporal server, fake claude (no quota)
npm run demo      # live: the divide() ticket on examples/mathkit with the real claude CLI (~50 s)
```

Run it for real with one command (Temporal + worker + tracker intake; Ctrl-C stops it, tickets in flight resume next time):

```sh
npm run up            # then label a Linear issue "forge"; add -- --no-intake to skip polling the tracker
```

Or piece by piece, on your own repo:

```sh
mkdir -p ~/.forge && temporal server start-dev --db-filename ~/.forge/temporal.db   # terminal 1 (UI on http://localhost:8233)
# without --db-filename the dev server keeps everything in memory and forgets all runs when it stops
npm run worker                                  # terminal 2
npm run ticket -- start --id BUG-7 --repo ../my-repo --title "..." --desc "..." --test "npm test" --wait
npm run ticket -- status --id BUG-7
npm run ticket -- answer --id BUG-7 --text "answer to the pipeline's questions"
npm run ticket -- retry --id FOR-1   # run an escalated ticket again as revision 2, with its current text
npm run report                       # .forge-data/report.html: outcomes, time and tokens per stage, eval results
```

Every finished run is appended to `.forge-data/runs.jsonl`, and the Temporal UI can filter runs by
`ForgeTicket`, `ForgeStage` and `ForgeOutcome` (e.g. `ForgeOutcome = "escalated"`).

Evals: `npm run eval` runs forge and a plain `claude -p` baseline on 34 real bug fixes and grades
both with hidden tests; `npm run eval:report` writes [RESULTS.md](RESULTS.md). See [evals/README.md](evals/README.md).

Demo repo on GitHub: `./scripts/create-demo-repo.sh` creates a private repo from
`examples/mathkit` under your account. Recording the demo: see [DEMO.md](DEMO.md).

Tickets from Linear: copy `.env.example` to `.env`, fill in `LINEAR_API_KEY` and
`FORGE_REPOS`, start the worker, then `npm run ticket -- intake`. Create a Linear issue
labelled `forge` with a `repo: owner/name` line and watch the comments.

Set `FORGE_PR_PROVIDER=github` to push the branch and open a real PR with `gh`
(default is a local ledger in `.forge-data/`).

## Verified vs assumed

| Behaviour | Status |
|---|---|
| `--tools` restricts the model to the listed tools | Verified with Claude Code 2.1.352 |
| `--json-schema` structured output (draft-07) | Verified with the real CLI |
| All stages live on examples/mathkit (TypeScript, real deps): understand → failing repro → install via proxy → fix → offline tests → review → READY | Verified (`npm run demo`, ~50 s) |
| Intake from a tracker, reply-as-answer, comments, states, started once (also after Temporal deleted the old run), repo allowlist | Verified by `npm run chaos` with the local tracker (O, P, V) |
| **Real Linear ticket → real GitHub PR** (intake, comments, states, clone, push, `gh pr create`) | **Verified live** 18 Dec 2026: FOR-2 → aishverse1/forge-demo PR #1 |
| Replying on a real Linear ticket to answer a question | **Verified live** 26 Dec 2026: FOR-4 → aishverse1/forge-demo PR #3 |
| After-merge check: waits across a restart, passing and broken `main`, closed PR | Verified by `npm run chaos` (W, X, Y) with a fake `gh`; passing `main` also **verified live** 26 Dec 2026 (FOR-4, PR #3) |
| Retry of an escalated ticket (`retry`), run records, Temporal search attributes | Verified by `npm run chaos` (R) |
| vite/vitest projects in the sandbox (writable `node_modules` of links to the read-only cache) | Verified on 34 eval tasks |
| kill -9 + orphan cleanup, quota pause, duplicates, test/review loops, loop limit, clarification wait across a worker restart, risky area, repro-test tampering, can't-reproduce, broken or hanging repro test, already failing suite, injection, invalid agent output | Verified by `npm run chaos` (fake CLI), 71/71 for the whole suite on 26 Dec 2026 |
| Install stage reaches only registry.npmjs.org; example.com, github.com, 169.254.169.254, 10.x, DNS, direct egress, other sandboxes all blocked and logged | Verified by `npm test` (real Docker on Colima) |
| Lockfile-only install, cache reuse, offline tests on cached deps | Verified by `npm test` |
| Test stage: no routes, non-root, no caps, host untouched, timeout | Verified by `npm test` |
| Exact usage-limit text and exit code from the real CLI | Assumed from docs; unknown text falls back to a 30-min wait |
| `--resume` after a real limit reset | Not yet observed |
| `FORGE_PR_PROVIDER=github`: retry finds the existing PR | Verified by `npm run chaos` (Q) with a local remote and a fake `gh` |

## Troubleshooting

- `Operation not permitted` from git or any file under ~/Desktop: macOS has blocked your
  terminal from the Desktop folder. System Settings → Privacy & Security → Files & Folders →
  your terminal → Desktop Folder on, then quit and reopen the terminal.
- An escalated ticket does not run again by itself. Fix the cause, then use
  `npm run ticket -- retry --id <ID>` within 24 h (Temporal deletes finished runs after that), or
  create a new issue.

## Known limits

- npm only for now (no pnpm/yarn/pip). Install scripts are always off, so packages that
  need a native build step won't work.
- Two tickets installing the same new lockfile at the same moment may both install; the
  result is the same, only slower.
- The injection filter is a first line of defence only (regexes are easy to evade); the
  real guards are per-stage tools, the sandbox, the network policy and sign-off rules.
- Review and test run one after the other, not in parallel.
- A bug ticket is escalated if the repo's tests already fail (or there are none and the test command
  exits non-zero): forge needs a passing suite to start from.
- Whether a test fails for the right reason is a model's judgement, so it can be wrong.
- A personal Linear API key posts comments as you; forge tells its own comments apart by
  a prefix. A Linear OAuth app would give forge its own identity.
- Claude itself still runs on the host (with no shell access). Moving it into a sandbox
  with an `agent` stage (egress: api.anthropic.com only) is planned.
