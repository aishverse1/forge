# forge

> A ticket goes in, a tested pull request comes out. A durable AI pipeline that reproduces a bug, fixes it,
> tests it in a sandbox, has it independently reviewed, and survives crashes along the way.

![Node](https://img.shields.io/badge/Node-%E2%89%A522-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6)
![Temporal](https://img.shields.io/badge/Temporal-durable%20workflows-000000)
![Status](https://img.shields.io/badge/Status-In%20Development-orange)

---

## Table of Contents

- [Overview](#1-overview)
- [Problem Statement](#2-problem-statement)
- [Existing Approaches and Limitations](#3-existing-approaches-and-limitations)
- [Proposed Solution](#4-proposed-solution)
- [Objectives](#5-objectives)
- [System Architecture](#6-system-architecture)
- [Technical Methodology](#7-technical-methodology)
- [Tech Stack](#8-tech-stack)
- [Features](#9-features)
- [Project Structure](#10-project-structure)
- [Installation and Setup](#11-installation-and-setup)
- [Usage](#12-usage)
- [Evaluation and Results](#13-evaluation-and-results)
- [Challenges and Design Decisions](#14-challenges-and-design-decisions)
- [Limitations](#15-limitations)
- [Future Improvements](#16-future-improvements)
---

## 1. Overview

**forge** turns a ticket (Linear or a local file) into a pull request. The ticket is the whole interface: you
never chat with the agents. Forge posts progress on the ticket, asks questions there, and gives its verdict there.

- **What it does:** reads the code, writes a failing test for the bug, fixes it, runs the suite offline in
  Docker, gets a second Claude session to review the change, and opens a PR.
- **Who it is for:** a developer or small team with well-tested JavaScript/TypeScript repos who wants routine
  tickets handled with evidence attached.
- **What is interesting:** the model is only one part. Ordinary code decides what the agent may touch, what
  counts as "reproduced", when a human must look, and how to recover from a crash.

Claude authentication: Forge uses the locally installed Claude Code CLI and your existing Claude subscription. No Anthropic API key or API billing setup is required. Each user must authenticate Claude Code on their own machine.

## 2. Problem Statement

**Current situation:** asking a coding agent to fix a bug usually means supervising a chat session: pasting the
ticket, watching it work, running the tests and checking what it changed.

**Challenges:**
- A fix that "looks right" may not address the reported bug at all.
- The agent can weaken a test to make it pass.
- Running agent-written code on your machine exposes your files and network.
- A crash, a usage limit or a duplicate event can lose work or open two PRs.

**Impact:** without checks and recovery, every run needs a person watching it, which removes much of the reason
to automate.

## 3. Existing Approaches and Limitations

| Existing approach | Limitation |
|---|---|
| Chat or terminal coding assistant | A person drives every step and judges the result |
| One-shot headless prompt (`claude -p "fix this"`) | No reproduction, no independent review, nothing to resume after a crash |
| A script that chains model calls | State is lost when the process dies; retries can repeat side effects |

forge targets the gap between these: **unattended runs with gates, evidence and durability**. The gates do not
automatically make fixes more accurate. See [Evaluation](#13-evaluation-and-results) for what was measured.

## 4. Proposed Solution

Each ticket becomes one [Temporal](https://temporal.io) workflow that moves through fixed stages. The agents do
the reading and writing; deterministic code controls the flow.

- **Central idea:** a model's answer is never enough on its own. A bug must be reproduced by a failing test,
  the suite must pass in a sandbox, and a fresh session must approve each acceptance criterion.
- **Humans stay in charge:** forge never merges. Changes to auth, billing, CI, migrations, dependencies,
  secrets or agent instructions are escalated.
- **Expected outcome:** one of three messages on the ticket: `READY`, `Escalated: <reason>` or
  `Needs clarification`.

## 5. Objectives

1. Take a ticket to a tested pull request without anyone at the terminal.
2. Finish with exactly one PR despite killed workers, usage limits or duplicate tickets.
3. Keep agent-written code and dependency installs contained, with a logged network policy.
4. Explain every PR: reproduction test, acceptance criteria, review notes, test runs and network activity.
5. Measure the pipeline against a plain one-shot baseline, and report the result either way.

## 6. System Architecture

```mermaid
flowchart LR
    T[Linear or local tracker] <--> I[Intake workflow]
    I --> W[Ticket workflow on Temporal]
    W --> C[claude CLI<br/>per-stage tools]
    W --> S[Docker sandbox<br/>install and test]
    S --> P[Egress proxy<br/>npm registry only]
    W --> G[GitHub PR<br/>or local ledger]
    G --> M[After-merge workflow]
    W --> T
    M --> T
```

| Component | Responsibility |
|---|---|
| Intake workflow (`forge-intake`) | Polls the tracker every 30 s and starts one workflow per labelled ticket |
| Ticket workflow | Orders the stages, loops on failure, waits for answers, escalates |
| Claude activity | Runs one headless agent step, resumes sessions, detects usage limits |
| Sandbox | Installs locked dependencies and runs tests in hardened containers |
| Egress proxy | Enforces `forge-network-policy.yml` and logs every allow and deny |
| After-merge workflow | Waits for you to merge, then tests the merge commit |

## 7. Technical Methodology

```mermaid
flowchart LR
    F[Injection filter] --> U[Understand] --> R[Reproduce] --> B[Build] --> X[Test] --> V[Review] --> O[Sign-off] --> PR[Pull request]
    U -- unclear --> Q[Ask the reporter]
    Q --> U
    X -- fails --> B
    V -- changes requested --> B
    O -- risky area --> E[Escalated + PR]
```

### Step 1: Input collection
A ticket carries `repo: owner/name` and `target_branch: main` lines, then the bug in plain words. The repo must
be on the `FORGE_REPOS` allowlist.

### Step 2: Processing
A regex filter rejects obvious attempts to steer the pipeline. **Understand** (Haiku, read-only) classifies the
ticket as fix or feature and writes acceptance criteria. If the ticket is unclear it asks up to 3 questions and
sleeps, for up to 7 days, until you reply.

### Step 3: Core implementation
- **Reproduce** (fixes only). "Reproduced" means three things: the existing suite passes first, the run with
  the new test finishes and fails, and a fresh read-only session confirms it fails *because of this bug*.
  Edits outside test files are reverted.
- **Build.** One Claude session writes the fix across loops. Edits to the reproduction test are reverted.
- **Test.** Dependencies are installed from the lockfile, then the full suite runs with no network.
- **Review.** A new session judges each criterion, impact and security. Only findings with evidence loop back.
- **Fresh restart.** If 3 loops back to build are not enough, the code is rolled back and a new builder gets one
  attempt and one fix round before escalating.

### Step 4: Integration
Stages exchange Zod-validated handoff objects that point at a branch and commit SHA; inline diffs are rejected.
Agent answers are checked against a JSON schema. Every model call and side effect is a Temporal activity.

### Step 5: Output
**Sign-off** is deterministic code, not a model. It opens the PR and posts the outcome:

```text
READY: <what was fixed>
Tested: reproduction test <file> now passes; full suite passes in the sandbox.
Residual risk: <notes>
PR: <url>
```

After you merge, forge runs the suite on the merge commit and marks the ticket **Done** or **Escalated**.

### Step 6: Evaluation
34 real bug fixes, graded by hidden tests, with a one-shot baseline. See
[Evaluation and Results](#13-evaluation-and-results).

## 8. Tech Stack

| Technology | Purpose |
|---|---|
| TypeScript on Node 22+ | All pipeline code |
| Temporal | Durable workflows, retries, timers, search attributes |
| Claude Code CLI (`claude -p`) | The agents: Haiku for understand, Sonnet for code in evals |
| Docker | Sandboxed installs and tests |
| Zod | Handoff and structured-output validation |
| Linear SDK | Ticket intake, comments and states |
| GitHub CLI (`gh`) | Clone, push and open PRs |
| Vitest | Unit and integration tests |

## 9. Features

- **Ticket as the interface**: progress, questions and results are comments; reply to answer.
- **Proof before fix**: a failing reproduction test for every bug.
- **Crash recovery**: a new worker skips finished steps, kills the orphaned `claude` process and resumes the session.
- **Usage-limit pauses**: a durable timer until the reset, then the same session continues.
- **One PR per branch**: forge looks for an existing PR before creating one.
- **Network policy as code**: default deny, no ingress, per-sandbox network, blocked attempts listed on the PR.
- **Hardened containers**: non-root, no capabilities, read-only root, resource limits, no host mounts.
- **No shell for agents**: each stage gets only the file tools it needs, and no MCP servers.
- **Observability**: `runs.jsonl`, an HTML report and Temporal UI filters (`ForgeTicket`, `ForgeStage`, `ForgeOutcome`).

## 10. Project Structure

```text
forge/
├── src/
│   ├── workflows/     # ticket, intake and after-merge workflows, prompts, rules, schemas
│   ├── activities/    # claude, sandbox, PR, workspace, notify, records
│   ├── sandbox/       # Docker, dependency cache, network policy
│   ├── tracker/       # Linear and local-file trackers
│   ├── cli.ts         # `npm run ticket`
│   ├── worker.ts      # Temporal worker
│   └── doctor.ts      # setup checks
├── sandbox/           # egress proxy
├── scripts/           # up, demo, chaos, report
├── test/              # unit tests, fake claude and fake gh
├── evals/             # eval runner and tasks
├── examples/mathkit/  # demo repository
├── fixtures/          # small test repos
└── forge-network-policy.yml
```

Further reading: [RESULTS.md](RESULTS.md) · [evals/README.md](evals/README.md) · [evals/NOTES.md](evals/NOTES.md) ·
[ROADMAP.md](ROADMAP.md) · [DEMO.md](DEMO.md)

## 11. Installation and Setup

### Prerequisites

- Node.js 22 or newer
- Docker (on macOS, for example Colima)
- [Temporal CLI](https://docs.temporal.io/cli) (`brew install temporal`)
- [Claude Code](https://claude.com/claude-code), logged in with a subscription
- GitHub CLI (`gh auth login`), for real PRs
- A Linear personal API key, only if you use Linear

### Clone and install

```bash
git clone https://github.com/aishverse1/forge.git
cd forge
npm install
docker pull node:22-alpine
```

### Configure environment variables

```bash
cp .env.example .env
```

| Variable | Meaning |
|---|---|
| `FORGE_TRACKER` | `linear`, or `local` for offline use |
| `LINEAR_API_KEY` | Linear personal API key. Never commit it |
| `FORGE_LINEAR_LABEL` | Label that marks tickets for forge (default `forge`) |
| `FORGE_REPOS` | Allowlist of `owner/name` repos; change the example value to your own |
| `FORGE_PR_PROVIDER` | `github` for real PRs, `local` to record them in `.forge-data/` |

### Check and run

```bash
npm run doctor   # checks Docker, Temporal, claude, .env and the tracker
npm run demo     # live run on examples/mathkit; uses a little subscription quota
npm run up       # Temporal + worker + tracker intake
```

The Temporal check in `doctor` needs a running server; `npm run up` or the commands below start one.
Ctrl-C stops forge, and tickets in flight resume next time.

## 12. Usage

### From Linear
Create an issue, label it `forge`, and write:

**Input:**
```text
Title: divide() returns Infinity instead of throwing

repo: <you>/forge-demo
target_branch: main

divide(1, 0) returns Infinity, and so does percent(5, 0). Dividing by zero should
throw a RangeError so bad input does not silently flow into reports.
```

**Output** (excerpt from a real forge PR for this ticket):
```text
divide() in src/math.ts now throws RangeError('division by zero') when the divisor is 0 or -0.
percent() delegates to divide(), so percent(5, 0) now throws too.

Acceptance criteria (independent review): 7 of 7 met
Tests:   repro-0: fail   →   build-0: pass   (network none)
Network: 3 connections, all to registry.npmjs.org:443
```

To try it on your own account, `./scripts/create-demo-repo.sh` creates a private copy of the demo repo.

### From the command line

```bash
# terminal 1 (UI on http://localhost:8233); --db-filename keeps runs across restarts
mkdir -p ~/.forge && temporal server start-dev --db-filename ~/.forge/temporal.db

# terminal 2
npm run worker

# terminal 3
npm run ticket -- start --id BUG-7 --repo ../my-repo --title "..." --desc "..." --test "npm test" --wait
npm run ticket -- status --id BUG-7
npm run ticket -- answer --id BUG-7 --text "answer to the pipeline's questions"
npm run ticket -- retry --id FOR-1    # rerun an escalated ticket as a new revision
npm run report                        # writes .forge-data/report.html
```

## 13. Evaluation and Results

### Tests

| Check | Result | Method |
|---|---|---|
| Type check | Passes | `npm run typecheck`, 1 Jan 2027 |
| Unit tests | 34 passed, 9 skipped, of 43 | `npm test`, 1 Jan 2027; the skipped tests did not run in this pass |
| Chaos suite | 71/71 checks, 25 scenarios | `npm run chaos` on a real Temporal server with a fake `claude`, 26 Dec 2026 |
| Live Linear ticket → GitHub PR | Works | FOR-2, 18 Dec 2026 |
| Recovery after `kill -9` | About 19 s, no repeated steps or duplicate PR | Phase 0 exit test |

The sandbox and network tests need Docker running.

### Benchmark

34 bug-fix commits from small MIT-licensed TypeScript libraries (unjs). The test files from the real fix are
hidden from both systems and used as the grader. Both use Sonnet for code. Measured 19 Dec 2026.

| Metric | forge v1 | forge v2 | Baseline (one `claude -p`) |
|---|---|---|---|
| Runs (3 trials × 34 tasks) | 102 | 102 | 102 |
| Pass rate, mean over trials | 81% | 87% | **91%** |
| All 3 trials pass | 76% | 79% | **91%** |
| Wrong fix delivered as done | 13 | 11 | **9** |
| Median wall time | 1.2 min | 1.2 min | **0.4 min** |
| Mean output tokens | 11,052 | 11,889 | **2,916** |

**The baseline beat the pipeline on this benchmark.** These are small, well-tested utility libraries where one
prompt does well. In wrong forge fixes that were inspected, tests and review were green: the gates are only as
good as the criteria they check. What forge adds is a reproduction test, sandboxed runs, a reviewable record and
recovery from failure, at a cost in time and tokens.

Read these numbers with care:
- A later version (v3, fresh restart) passed 2 of 2 runs, which is too few to conclude anything.
- The stricter reproduction check (26 Dec 2026) is not reflected in any number above.
- The fixes in v2 were tuned on these same tasks.
- The ticket texts were written by forge's author after reading the fixes.

### Not yet observed
The exact usage-limit message from the real CLI is assumed from documentation (unknown text falls back to a
30-minute wait), and `--resume` after a real limit reset has not been seen.

## 14. Challenges and Design Decisions

| Challenge | Decision | Trade-off |
|---|---|---|
| Crashes mid-step | Temporal activities with heartbeats; kill the orphan, then `--resume` | Needs a Temporal server |
| A failing test is not proof | Require a green suite, no timeout, and a second session's confirmation | At least one extra model call, and it is still a judgement |
| Builder stuck on one approach | Roll back and restart with a fresh session | More time and tokens |
| Authors approving their own work | The reviewer never shares the builder's session | It re-reads the code |
| Untrusted code and packages | Offline tests, registry-only installs, install scripts off | Native packages don't work |
| No public URL on a laptop | Poll the tracker instead of using webhooks | Up to 30 s delay |
| An honest security report was blocked as injection | Match only phrases aimed at the pipeline | Regex filtering is weak, so it is not relied on |
| Fixes that patched only the symptom | Builder and reviewer must address the root cause | Pass rate improved (81% → 87%) with other v2 changes |

## 15. Limitations

- npm only; no pnpm, yarn or Python. Install scripts are always off.
- Claude runs on the host (with no shell). Only installs and tests are sandboxed.
- The injection filter is easy to evade. The real guards are per-stage tools, the sandbox, the network policy
  and sign-off rules.
- Bug tickets are escalated if the repo's tests already fail.
- Review and tests run one after the other.
- With a personal Linear key, forge comments as you; it recognises its own comments by a prefix.
- The after-merge check tests code, not a running deployment, and never reverts.

### Troubleshooting

- `Operation not permitted` under `~/Desktop` on macOS: System Settings → Privacy & Security → Files & Folders →
  your terminal → enable Desktop Folder, then reopen the terminal.
- An escalated ticket does not rerun by itself. Fix the cause, then use `npm run ticket -- retry --id <ID>` within
  24 hours, or create a new issue.

## 16. Future Improvements

- Run the agent inside the sandbox, with egress limited to the Anthropic API.
- Run review and tests in parallel.
- Give the reviewer a list of callers from the TypeScript compiler API.
- Add a blind test writer and mutation testing.
- Support pnpm, yarn and Python (`uv`).
- Measure the current code on new bugs that were not used to tune it.

Details and exit tests are in [ROADMAP.md](ROADMAP.md).

