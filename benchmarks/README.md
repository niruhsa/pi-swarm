# Delivery benchmarks

This harness measures execution after plan approval on small Git projects. Run commands from the repository root with Node ≥22.19 and Git. The product is fixed at `a4c6dae02c2c970e0216c1515639e942b18a6e51` with Pi 1.9.1. The harness digest, product revision, task version, public Git base, private pack, prices and image identities are frozen separately. Benchmark files are outside the product build and Vitest discovery.

## Offline checks

```sh
npm ci
node --test benchmarks/test/*.test.mjs
VITEST_MAX_WORKERS=2 npm run check
```

The Node tests exercise all seven repository-authored controls using a test-only local executor. They launch real Pi against a loopback script with disposable homes and no provider credentials. Never feed untrusted submissions to this test adapter. No synthetic result can be loaded as a live campaign. The optional Docker test needs the two local images below. If either is unavailable, container isolation remains unverified. Production commands never switch to host execution.

## Images

Use a dedicated Docker Engine on a fixed host with sufficient space. Disable Docker client proxy injection. Use a reviewed, digest-pinned official full Node bookworm image with Git and the node user (UID 1000). Set `NODE_IMAGE` to its complete repository and sha256 digest. Build only from the pinned product archive and the recipe. Building requires the base image and locked npm packages. Prepare and run use installed image IDs with pulling disabled.

```sh
set -eu
: "${NODE_IMAGE:?select a pinned Node image}"
stage=$(mktemp -d)
git archive a4c6dae02c2c970e0216c1515639e942b18a6e51 src package.json package-lock.json | tar -x -C "$stage"
for target in evaluator agent
do
  tag=pi-bench-agent
  if [ "$target" = evaluator ]; then tag=pi-bench-eval; fi
  docker build --build-arg NODE_IMAGE="$NODE_IMAGE" --target "$target" -t "$tag" -f benchmarks/runtime/Containerfile "$stage"
done
BENCH_TEST_IMAGES=1 node --test benchmarks/test/isolation.test.mjs
```

Remove the temporary staging directory after the builds. Verify the image provenance locally. The evaluator stage contains no product, Pi or judge. Every execution uses a read-only root, UID 1000, no capabilities, no external network, bounded CPU, memory, processes and temporary storage. The agent gets a fresh named volume, fresh home and a public repository initialized from the explicit file list. There is no Docker socket or host checkout mount. Keep the host and daemon trusted, dedicate the machine to one campaign, and protect access to the runner, images and results.

## Profile and limits

Copy `benchmarks/model.example.json` outside the checkout and replace all placeholders. Version 1 supports the Pi provider key `bench` for one text-only OpenAI-compatible physical deployment. Supply an exact model ID including any route pin, an immutable revision or weights digest, a serving build, numeric context and output limits, temperature, and whether the deployment applies seeds. Use thinking off, disabled shared caching and an HTTPS origin without a path or credentials. HTTP is allowed only on literal loopback. Ensure the origin enforces these settings and forbids fallback. Each request targets `/v1/chat/completions` with streaming usage. The endpoint must honor the requested revision and build, return those values as `X-Model-Revision` and `X-Serving-Build`, and identify the exact model on every SSE chunk. The gateway checks the full response before releasing it. Redirects, missing confirmations and ambiguous usage stop the run. Endpoint attestations rely on a trusted operator.

Set the four USD rates **per million tokens** from the same dated price schedule. Prompt totals include cache reads and writes. Output is separately charged. Documented free inference requires loopback and four zero rates. Record the cost of compute separately using the frozen hardware, token totals and elapsed times. The stock limits allow 150 requests, 2 million aggregate tokens, 20 minutes and $10 for the entire team per trial. The campaign cap is $1,050. A gateway reservation holds the entire context at the highest input/cache rate plus the full output allowance. Pending requests consume both token and spend ceilings. The runner also sets Pi's budget and concurrency policy. Keep one profile per output directory.

## Prepare and approve

Use a new owner-only location outside the checkout for each preparation. A five-cell wiring pilot uses one case and one repeat. The default matrix has 105 cells over three repeats. Separate preparations have separate identities.

```sh
profile="$HOME/pi-bench-profile.json"
out="$HOME/pi-bench-pilot-01"
node benchmarks/cli.mjs prepare --suite benchmarks/suite.json --model "$profile" --out "$out" --case range --repeats 1
# For a separate full campaign, set a new out and omit --case and --repeats.
```

Preparation does not read a model key. It checks the local product and runtime, rebuilds every Git base twice, replays baseline checks twice and verifies good and defective patches before writing the ordered manifest. If a control fails, investigate the task before preparing again. Review the destination, prices, profile, public plans, run count and maximum exposure. Keep the digest from this preparation.

Only the following explicit command enables model traffic and may incur charges. Supply `BENCH_API_KEY` to the host from your secret manager and set `digest` to the approved SHA-256. Never put credentials in JSON or the command line.

```sh
node benchmarks/cli.mjs run --out "$out" --live --approve "$digest"
node benchmarks/cli.mjs report --out "$out"
```

The only model endpoint visible to Pi is the loopback relay inside its network namespace. It carries a trial capability over Docker stdio to the host gateway. External Pi consent would indicate route drift and is refused. The host pins the actual upstream through the manifest approval. Trials run serially. No participant receives private feedback.

## Protocol

- **single** uses one coding session with a committed HEAD and an explicit COMPLETE or BLOCKED line.
- **current** uses a saved plan with worktree workers, structured criteria, a verifier and required smoke checks.
- **evidence** also requires the public behavior and compatibility checks for the corresponding criteria.
- **review** adds independent read-only review of nominated work to current.
- **combined** adds review to evidence. Every public command is visible in every arm. Optional scheduling, automatic corrections, role escalation and scope changes are disabled.

The seven tasks cover a singleton range, split JSON formatting, shared normalization, pagination, interval tests, recent items and flag aliases. The interval assignment uses a restricted assertion grammar so the judge can distinguish genuine mutation kills from skips and crashes. Each case carries its own public allowlist and private manifests with fixed input vectors and seed. Authored code is checked against one implementation per disposable execution. Do not give operators acting as participants access to `judge/` or campaign records.

The controller's completion status and the solo terminal line establish claims. Only independent receipts on the pinned delivery grant success. The first integrated check start or first nomination marks a swarm submission. Solo uses the first settled terminal decision. A base commit, dirty files, unknown boundary, symlink, non-regular file or ambiguous branch cannot substitute for a committed solution. The final candidate is evaluated first. The same object can share one verdict. Missing, duplicated, stale or unverifiable receipts earn no coverage. The evaluator retries infrastructure errors only on the same sample.

## Interruption and retention

Use Ctrl-C or SIGTERM once and allow cleanup to finish. Admission closes before Pi is stopped. The runner removes the agent container before exporting objects through an offline reader, then removes its volume. A stopped trial with a valid pinned delivery is still scored. A clean restart with the same approval skips sealed completed cells. The campaign refuses duplicate terminal records, invalid history and interrupted cells. An interrupted journal contributes approved starts, known charges and outstanding reservations to the offline report.

After a host crash, inspect the process ID in `running` and the exact container and volume identity in that cell's first journal entry. Confirm the process is gone before removing any orphaned benchmark resources. Preserve the original directory and spend. Use a separately approved complete replacement campaign for mismatched or incomplete blocks. Never rerun only losses or pool replacements with the originals. Use the offline report command at any point after stopping. No evaluation or model execution occurs during reporting.

Keep `manifest.json`, per-cell `events.jsonl`, `run.json`, frozen objects, diagnostics, samples and sealed receipts private. They can contain sensitive code, answers and logs. Receipts are content-hashed for integrity within this owner-only trust boundary. Share only `report.json` and `report.md` after reviewing model identifiers. Delete the entire private campaign directory and any private backups after the agreed retention period. Remove credentials from the shell when done.

## Interpretation

Every approved start remains in the success denominator. Unclaimed correct deliveries count. Claims with unavailable evaluations contribute to the upper false-completion bound. Compare mandatory coverage with native verifier coverage separately. Regression denominators include only comparable base-passing checks. Rework counts transitions per task version, including withdrawn submissions. Path overlap from distinct workers is a proxy for duplicate work. Missing task histories and ambiguous attribution are flagged.

Exact spend per success requires complete usage and a nonzero success count. Time to verified delivery includes the independent final evaluation. Pair differences are first arm minus second, with latency differences only on joint successes. The seeded 95% bootstrap resamples whole tasks with their repeats 2,000 times. The pilot is a wiring check. Even the seven-task matrix is exploratory. Review missing starts, incomplete accounting, mismatches, unknown evaluations and timeout counts before interpreting any improvement.

Before drawing comparisons, validate a separately authorized pilot end to end, including response attestations, request hashes, evidence, costs, teardown and report redaction. Require a terminal row for every approved start, all cells accounted for and byte-identical offline regeneration.
