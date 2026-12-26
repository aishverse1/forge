# Forge eval results

Generated 2026-12-19 by `npm run eval:report` from `~/.forge/eval-work/results.jsonl`.

## Setup
- **Tasks:** 34 real bug-fix commits from small MIT-licensed TypeScript libraries (unjs). Each starts at the
  commit's parent; the test files the real fix changed are the **hidden grader**, never shown to either system.
  A task is only used if the repo's tests pass at the base, the hidden tests fail there, and they pass with the real fix.
- **Ticket text** is written like a user report (symptom and an example), without the fix.
- **forge:** the full workflow (understand → reproduce → build ⇄ sandboxed tests ⇄ review → sign-off), `sonnet` for
  code, `haiku` for understand. Questions to the reporter get "no further information".
- **baseline:** one `claude -p` with the same model and the same file tools (Read, Grep, Glob, Edit, Write), no pipeline.
- **Grading:** hidden tests + the full suite, offline in the forge sandbox. forge succeeds only if it says READY *and*
  the hidden tests pass; escalating counts as a failure.
- Tooling is pinned per task (devDependencies reduced to vitest + what the tests import, generated lockfile).

## Headline (102 forge runs, 102 forge v2 runs, 2 forge v3 runs, 102 baseline runs)

**forge v2** = forge after the fixes in evals/NOTES.md (injection filter aimed at the pipeline only, root-cause instructions for builder and reviewer, author sessions branched understand → reproduce → build instead of three cold starts). Same tasks, tickets, models and grader.

**forge v3** = v2 plus a fresh restart: when the second build attempt still fails, the code is rolled back to the repro test and a new builder session starts from the failure summary instead of continuing the stuck conversation.

|  | forge | forge v2 | forge v3 | baseline |
| --- | --- | --- | --- | --- |
| pass@1 (mean over trials) | **81%** | **87%** | **100%** | **91%** |
| pass^k (every trial passes) | 76% | 79% | 100% | 91% |
| pass@k (any trial passes) | 85% | 91% | 100% | 91% |
| wrong fix delivered as done | 13 of 102 | 11 of 102 | 0 of 2 | 9 of 102 (no gate: every run "delivers") |
| escalated instead of delivering | 6 | 2 | 0 | – |
| median wall time | 1.2 min | 1.2 min | 1.3 min | 0.4 min |
| mean output tokens | 11052 | 11889 | 10601 | 2916 |
| mean Claude calls | 4.2 | 4.5 | 5.0 | 1.0 |
| mean cost estimate (CLI's figure; billed to the subscription) | $0.28 | $0.49 | $0.41 | $0.09 |

## forge outcomes by category
- success: 83
- READY but hidden tests fail (wrong fix shipped): 13
- escalated: other: 3
- escalated: review kept rejecting: 2
- escalated: tests kept failing: 1

## Per task (✅ pass · ❌ READY but wrong · ⏸ escalated · ✗ fail)

| task (links to the real fix) | forge | forge v2 | forge v3 | baseline |
|---|---|---|---|---|
| [cookie-es-d510919](https://github.com/unjs/cookie-es/commit/d510919849ceffd21e993f9a76cdb7759ce393fb) | ✅ ✅ ✅ | ✅ ✅ ✅ | ✅ | ✅ ✅ ✅ |
| [defu-11ba022](https://github.com/unjs/defu/commit/11ba02213d4b1c6b02dd686041f75edc479c98e9) | ✅ ✅ ✅ | ✅ ✅ ✅ | ✅ | ✅ ✅ ✅ |
| [defu-3942bfb](https://github.com/unjs/defu/commit/3942bfbbcaa72084bd4284846c83bd61ed7c8b29) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [knitwork-b8583d4](https://github.com/unjs/knitwork/commit/b8583d4db48aa2195667ae161973c54b81160f5d) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [knitwork-c39d740](https://github.com/unjs/knitwork/commit/c39d7407c4b4a59b7cc0155e9729b3e156a8f3ae) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-2fa8aaa](https://github.com/unjs/pathe/commit/2fa8aaaa6fdf88eaf3713e016cc0a324b9ecc691) | ❌ ✅ ⏸ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-4353c6a](https://github.com/unjs/pathe/commit/4353c6aa69db3ec90adc4a30fd54bbe1f5f0b675) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-5930a85](https://github.com/unjs/pathe/commit/5930a8574f6c717d47e37455bfb79a5dc31a07fa) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-7534c0c](https://github.com/unjs/pathe/commit/7534c0cba5c688c255d39b338847f7a99ca406d1) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-b52fcac](https://github.com/unjs/pathe/commit/b52fcacc59717a1e4a8783d4bbfae7fa81b4db07) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-cbd6095](https://github.com/unjs/pathe/commit/cbd609509af084dac5cd5f22506dda75d51c5d13) | ❌ ❌ ❌ | ✅ ❌ ✅ | – | ✅ ✅ ✅ |
| [pathe-e68f5cd](https://github.com/unjs/pathe/commit/e68f5cd2c9360a000c2907d53a9dfc06582c712e) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-e78663c](https://github.com/unjs/pathe/commit/e78663c58ef172169f9c1c4d4dbc64191eee3885) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [pathe-faa2b11](https://github.com/unjs/pathe/commit/faa2b11f90a70befd6af6f58365391b6ec385fcc) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [radix3-13c522e](https://github.com/unjs/radix3/commit/13c522ef283827b1f572d58c83492dcb1531424d) | ✅ ✅ ✅ | ✅ ⏸ ✅ | – | ✅ ✅ ✅ |
| [radix3-379cfb6](https://github.com/unjs/radix3/commit/379cfb6c088a83e2b88694833a39ef391d9a6838) | ✅ ⏸ ✅ | ⏸ ✅ ✅ | – | ✅ ✅ ✅ |
| [radix3-5682d66](https://github.com/unjs/radix3/commit/5682d6688e2704897ae77888b38227fd4f57058f) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [radix3-5d0c8f5](https://github.com/unjs/radix3/commit/5d0c8f5c049f5b401d23db486c3c29795ba814fc) | ❌ ⏸ ❌ | ❌ ❌ ❌ | – | ✗ ✗ ✗ |
| [scule-57cfd15](https://github.com/unjs/scule/commit/57cfd1528a03720392604a2e582782fc481657dd) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-0e060c7](https://github.com/unjs/ufo/commit/0e060c7f92744a6541bc22f3863cffe85f620480) | ✅ ✅ ❌ | ✅ ✅ ❌ | – | ✅ ✅ ✅ |
| [ufo-229e83e](https://github.com/unjs/ufo/commit/229e83e6b6c9c6edec4baa3a699bd6207ab031e1) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-31bc600](https://github.com/unjs/ufo/commit/31bc6001316b5fb9f43e72932b56ac81f243738f) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-3910926](https://github.com/unjs/ufo/commit/3910926c2666c8dafd193d6dd485cc7527d8ecbf) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-3bfbf5a](https://github.com/unjs/ufo/commit/3bfbf5ac78085db4d7513fe96900dcce13776226) | ❌ ❌ ❌ | ❌ ❌ ❌ | – | ✗ ✗ ✗ |
| [ufo-47f4070](https://github.com/unjs/ufo/commit/47f4070ea63f4ecbb4a8d72cc5fbb8532e86930e) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-4d024df](https://github.com/unjs/ufo/commit/4d024df0134e2484b1e22ba17a08fea31e90de92) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-5cd9e67](https://github.com/unjs/ufo/commit/5cd9e676711af3f4e4b5398ddf6ca8d52c1c7e1f) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-62199a0](https://github.com/unjs/ufo/commit/62199a0cc84727b7b4666aaca8ff04cca2f68f3a) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-6cd1fcd](https://github.com/unjs/ufo/commit/6cd1fcd39d53f89e27b487f80f01c12fbee4ab88) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-6e1ea34](https://github.com/unjs/ufo/commit/6e1ea3488a70a97b9246228387116f36ebcd7340) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-75a280c](https://github.com/unjs/ufo/commit/75a280c9e0d2bdfce597c36a64ea9ca5de7872f0) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-768210a](https://github.com/unjs/ufo/commit/768210a3cd4df99051d2f2981a7791030224db5b) | ❌ ❌ ❌ | ❌ ❌ ❌ | – | ✗ ✗ ✗ |
| [ufo-eb29945](https://github.com/unjs/ufo/commit/eb29945470c8629309764f026a36e7f477a9a1ff) | ✅ ✅ ✅ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |
| [ufo-f437a3b](https://github.com/unjs/ufo/commit/f437a3b458e378579de45fd09b1f129d3ddc8952) | ⏸ ⏸ ⏸ | ✅ ✅ ✅ | – | ✅ ✅ ✅ |

## Notes
See [evals/README.md](evals/README.md) for how to reproduce and how tasks are built. Read
`evals/NOTES.md` for what the transcripts showed.
