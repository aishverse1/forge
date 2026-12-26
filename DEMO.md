# Recording the forge demo (about 3 minutes)

Do the one-time setup in the README first, then run `npm run doctor` until it says "all good".

## Before you press record
Four terminals in ~/Desktop/forge:

| Terminal | Command |
|---|---|
| 1 | `temporal server start-dev --db-filename ~/.forge/temporal.db` (UI: http://localhost:8233) |
| 2 | `npm run worker` |
| 3 | `npm run ticket -- intake --poll 10` |
| 4 | free, for the kill command |

Open in a browser: Linear (your team's board), the Temporal UI, and your forge-demo repo's Pull requests tab.
Run `docker volume ls -q --filter name=forge-deps- | xargs docker volume rm -f` so the install stage shows up.

## Scene 1: the ticket is the interface (30 s)
Create a Linear issue, label **forge**:

    Title: divide() returns Infinity instead of throwing

    repo: <you>/forge-demo
    target_branch: main

    divide(1, 0) returns Infinity, and so does percent(5, 0). Dividing by zero should
    throw a RangeError so bad input does not silently flow into reports.

Within ~10 s: the issue moves to **In Progress** and forge comments "Picked up by forge".

## Scene 2: kill it (45 s)
In the Temporal UI open `ticket-<ID>-r1` and wait until the pending activity is
`claudeStep` for **build-0** (after "Reproduced the bug" appears on the ticket). Then in terminal 4:

    pkill -9 -f "src/worker.ts"

Show terminal 2 is dead. Restart it: `npm run worker`. Narrate: "a new worker replays the
history, skips finished stages, kills the orphaned Claude process and resumes the same
Claude session". The run continues; the ticket gets the next comments.

## Scene 3: evidence (60 s)
Ticket ends **In Review** with the READY comment (fixed X, tested Y, residual risk Z).
Open the PR: acceptance-criteria checklist from the independent reviewer, the reproduction
test, tests run offline in the sandbox, and the Network section (registry.npmjs.org only).

## Scene 4: the network policy (30 s)

    npx vitest run test/network.test.ts -t "registry only"

Show the proxy blocking example.com, github.com, 169.254.169.254 and 10.0.0.1, each logged
with the ticket id. Show `forge-network-policy.yml` (default deny, no ingress).

## Scene 5 (bonus): a vague ticket (30 s)
Issue labelled forge: title "make the stats better", body `repo: <you>/forge-demo` and
"percent is weird sometimes". forge asks up to 3 questions (**Needs Clarification**
label or state). Reply on the issue; within ~30 s it continues.

## If something goes wrong
- Nothing happens: is intake running (terminal 3)? Is the label exactly `forge`? Is the repo in FORGE_REPOS?
- Escalated "not in FORGE_REPOS": fix .env, restart the worker, remove and re-add the label... or create a new issue (a finished ticket never re-runs).
- `npm run ticket -- status --id <ID>` shows the current stage at any time.
