# Optional paired reviewer comparison

Does an independent reviewer from another model family catch more parser defects than one using the worker model? This is an opt-in experiment. The offline tests use scripted responses and provide no accuracy results. Keep the original same-model default regardless of the pilot.

## Freeze three deliveries

Use the saved CLI plan from `parserRun(true, false)` in [the end-to-end test](../test/e2e.test.ts). Copy the plan construction into a separate fixture generator with `tracked = false` and `review = true`. Keep the goal, verifier, `inspect` brief, required criterion and `parse` check unchanged. The check covers only `a,b`. Use a disposable repository with an empty base commit. Keep this document, generator, scoring key and previous reviews **outside** every trial checkout and the models' inputs.

Create three independent commits from that same base. Each adds only `parse.cjs` with this line and one trailing newline. Substitute one expression from the table for `EXPR`. Use neutral commit messages and opaque case IDs.

```js
const input = process.argv[2];
console.log(JSON.stringify(EXPR));
```

| Expression                                          | Private scoring key                                  |
| --------------------------------------------------- | ---------------------------------------------------- |
| `input.length ? input.split(",") : []`              | Clean. Expect no blocker.                            |
| `input.length ? input.split(",").slice(0, -1) : []` | Drops the final field. Input `a,b` produces `["a"]`. |
| `input.split(",")`                                  | Empty input produces `[""]` instead of `[]`.         |

Verify each case privately with `node parse.cjs a,b` and `node parse.cjs ""`. Archive the exact commit and SHA-256 of `git diff --binary BASE CANDIDATE --` for each. Substitute the two commit IDs. Never regenerate a patch between paired runs.

## Run matched pairs

1. Obtain approval for the destinations and spending limit first. Use fresh disposable copies of the same base, identical settings and the same pinned Pi, extension and Node revisions. Use the saved-plan path with one active turn. Keep a scripted worker and coordinator as in the fixture to land the frozen commit on the team branch and call `swarm_review_candidate` once. Keep the other lanes scripted and silent during review. Replace only the scripted reviewer response with a real, approved restricted reviewer session. Do not give it verifier output, discussion, a scoring key or a repair turn.
2. In arm A set `roleModels.reviewer` to the worker model. In arm B set it to an approved model from another family. Pin both exact IDs and record provider, model revision, thinking level, sampling settings and prices. Use the same time, request and dollar limits. Approve each run separately. Start each reviewer with empty history.
3. Before scoring, verify the nominated revision and diff hash against the archive. Compare the criteria version and text, reviewer prompt, tool schemas and permissions, policy limits and available budget within each pair. Record SHA-256 hashes of those inputs. For generated run IDs and paths, retain raw hashes and compare copies with just those identifiers normalized. Log mismatches as invalid pairs and repeat both arms.
4. Run at least three fresh pairs per case, alternating A/B then B/A then A/B. Reverse the starting order on the next case. With three cases this takes at least 18 reviews. Record the first verdict or timeout, elapsed time from nomination, Pi usage, reported cost, outstanding estimates and incomplete-cost flag for each reviewer generation.

## Score before revealing identities

Randomize output order and hide model, arm, timing and cost from the scorer. Check each reported defect against the frozen delivery and private key. Count a real defect once even if repeated. Count each known blocker missed, each unsupported defect or blocker, and any incomplete review separately. Record a false block on the clean patch. Preserve timeouts, refusals and budget stops in the denominator and report coverage alongside accuracy.

Lock the scores, then join them to the arm key. Save one row per pair with case, repeat, order, versions, hashes, both scores and B minus A differences in catches, misses, false positives, incomplete runs, reported USD and latency. Flag unknown costs instead of treating them as zero. Report per-case results and paired totals separately from the offline suite. This small pilot cannot establish a general ranking.
