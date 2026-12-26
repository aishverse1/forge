# forge evals

How well does forge fix real bugs, compared with just asking Claude?

## Tasks
`evals/tasks/<id>/` holds one task per real bug-fix commit from small MIT-licensed TypeScript
libraries (unjs: ufo, pathe, radix3, defu, knitwork, scule, cookie-es):

| file | what |
|---|---|
| `task.json` | upstream repo, fix commit, base (its parent), hidden test files, validation result |
| `hidden/` | the test files from the fix commit: the grader, never shown to forge or the baseline |
| `package.json`, `package-lock.json` | pinned tooling: devDependencies reduced to vitest + what the code and tests import, lockfile generated |
| `fix.patch` | the real fix, for analysis only |
| `REJECTED.txt` | present when the task failed validation (not used) |

The ticket text for each task is in `evals/tickets.json`: written like a user report (symptom,
example, expected result), without the fix.

A task is used only if, in the forge sandbox: the tests pass at the base, the hidden tests fail
there, and they pass once the real fix is applied (`npm run eval:prepare` checks all three).
50 candidates → 34 valid. Rejected ones mostly had tests that depend on the Node version
(error messages) or on a bundler.

## Systems
- **forge**: the full workflow; `sonnet` for reproduce/build/review, `haiku` for understand.
  An absent reporter answers any question with "no further information".
- **baseline**: one `claude -p` call, same model, same tools (Read, Grep, Glob, Edit, Write; no shell,
  like forge's agents), prompt = the ticket.

## Grading
The hidden tests are copied over the result and the full suite runs offline in the sandbox.
forge succeeds only if it ends **READY** and the tests pass; an escalation counts as a failure.
"READY but wrong" (a wrong fix delivered as done) is reported separately, because that is the
number that matters most for trusting an automated pipeline.

## Run
```sh
npm run eval:prepare          # (re)build and validate tasks from evals/candidates.json
npm run eval -- --trials 3    # resumable; results in ~/.forge/eval-work/results.jsonl
npm run eval:report           # RESULTS.md
npm run report                # HTML page incl. eval charts
```
Uses the Claude subscription only (ANTHROPIC_API_KEY is stripped); on a usage limit forge
sleeps durably and the baseline waits, then both continue.
Options: `--only id,id`, `--system forge|baseline`, `--limit N`.

## Caveats
- 34 tasks from one family of libraries: small, well-tested utility code. Not representative of
  large applications.
- Ticket texts were written by the author of forge after reading the fix; they try not to leak
  it, but they are more precise than many real reports.
- The baseline has no way to run tests (no shell), like forge's agents; forge runs the tests
  for its agents in the sandbox, which is part of what is being measured.
