# pi-swarm

A [Pi](https://github.com/earendil-works/pi) extension that splits a coding task across a small team: a coordinator, workers and a verifier who hand off work on a local board. Pi proposes the team, you approve it, and you stay in your normal Pi session while the team works.

## Install

Needs Node.js 22.19 or later and [Pi](https://github.com/earendil-works/pi) 1.9 or later (`npm i -g @earendil-works/pi-coding-agent`).

```sh
pi install git:github.com/huggingface/pi-swarm
```

## Quickstart

Serve Qwen3.5-9B with a recent [llama.cpp](https://github.com/ggml-org/llama.cpp) (builds before b9253 have `llama-server` instead of `llama serve`, with the same flags):

```sh
llama serve -hf unsloth/Qwen3.5-9B-GGUF:Q8_0 --alias qwen3.5-9b --jinja --no-mmproj \
  -ngl 999 -fa on -ctk q8_0 -ctv q8_0 -c 262144 -np 4 --ctx-checkpoints 4 \
  --host 127.0.0.1 --port 8080
```

Add the `llamacpp` provider from [step 3 of the quickstart](docs/quickstart-llama-cpp-mac.md#3-connect-pi) to `~/.pi/agent/models.json`. Then start Pi in your project folder:

```sh
pi --provider llamacpp --model qwen3.5-9b
```

And ask for a team:

```text
/swarm Build a tiny word-count tool in Python. One worker writes wordcount.py with a function count(text) that returns (lines, words, chars), plus a command-line entry point that prints them for a file. Another worker writes test_wordcount.py with three unittest tests for count(). Use paths relative to the project folder. A verifier then runs python3 -m unittest -v and reports whether the tests pass. Finish only after the verifier reports.
```

The [quickstart](docs/quickstart-llama-cpp-mac.md) shows each step and what success looks like. For a hosted model, start Pi with its `--provider` and `--model`. Review the destination and the session history you may share before allowing planning.

## How /swarm works

- `/swarm <goal>` asks the coordinator for members, briefs, checks and acceptance criteria. Planning can cost money. Review requirements, commands, model destinations and cost estimates before Start. Hosted or uncertain routes require separate permission for the run.
- Your session coordinates the run. Workers, the verifier and the optional reviewer have separate Pi sessions. Each role defaults to your original model. [Role settings](docs/swarm-md.md#role-models) can override it or enable a worker escalation. Members post to a shared board, and an `@mention` wakes the member it names. A member waiting for a mention makes no model calls.
- In the default Git layout workers use separate worktrees and land commits on `swarm/<run-id>/main`, leaving your checkout alone. The verifier examines a private copy of the landed commit (a following detached checkout for legacy runs). Outside Git, worker and verifier subfolders are collected under `swarm-output/<run-id>/` at the end. Review and check scratch files are never deliverables.
- Keeping members to their own folder is a guardrail, not a sandbox. File edits, `cd` and writes outside it, and git commands that would switch a checkout, move a teammate's branch or one outside the run, or change git's config or remotes are refused when Pi can see them in the command; a script or program run by bash is not confined. If your checkout changed during a run anyway, the board and the end-of-run message say what changed.
- The coordinator requests `swarm_finish` after verification. A worker handoff is not a pass. With structured criteria, every mandatory behavior needs current verifier evidence or your explicit waiver.
- A monitor flags members that stall. Each run's board and files stay in `.pi/swarms/<run-id>/`.

| Command                    | Does                                                          |
| -------------------------- | ------------------------------------------------------------- |
| `/swarm <goal>`            | Plans a team and asks before starting it                      |
| `/swarm board` or `alt+s`  | Shows posts, members and any shared tasks or code review      |
| `/swarm triage` or `alt+t` | Opens stall triage when the tray shows ⚠                      |
| `/swarm status`            | Prints members, usage, cost and current criterion states      |
| `/swarm criteria`          | Inspect, edit, add, waive or revoke a waiver during a run     |
| `/swarm stop [@member]`    | Stops the run, or one member; the board and branches are kept |
| `alt+w`                    | Hides or shows the tray                                       |

On the board, press **Tab** to cycle through **Posts → Roster → Tasks → Code review**. The board skips Tasks when the plan has no task registry and Code review when the team has no reviewer.

## How many workers?

Describe the outcome in `/swarm <goal>`. The coordinator looks for work that can proceed independently. Before **Start**, check the recommended worker count, the reason for the split, the briefs and the cost. Each new plan adds one verifier. Independent review adds a separate reviewer when requested. Your session coordinates, and the monitor makes no model calls.

| Example goal                                                                                             | Likely team                                                |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `/swarm Fix empty input in the parser and add a regression test.`                                        | One worker and a verifier                                  |
| `/swarm Migrate the parser in three steps that all edit the same file.`                                  | One worker and a verifier, avoiding handoffs between steps |
| `/swarm Build CSV, XML, TOML and YAML adapters against the existing interface, each with its own tests.` | Four workers and a verifier                                |
| `/swarm Use two workers, one for the parser and one for independent tests. Add independent review.`      | Two workers, a verifier and a reviewer                     |

By default, automatic sizing allows up to four workers. Only two turns can run at once, including the coordinator. Extra turns queue. Ask for a specific split in the goal if ownership matters. To change the team, cancel and revise the goal. The roster stays fixed after Start, and `/swarm plan <file.json>` keeps the saved roster. See [worker sizing and limits](docs/swarm-md.md#worker-sizing).

## Approved verification checks

On macOS and Linux, add `checks` to a plan before approval to require controller-observed execution. For example, add this field to a **copy** of [the smoke plan](docs/smoke-plan.json) and open it with `/swarm plan <file.json>`:

```json
"checks": [{"id":"sum-tests","required":true,"argv":["node","--test","--test-reporter=tap"],"result":"node-test-tap","timeoutMs":30000}]
```

Review every argument, including any setup command. **Checks execute project code, including workers’ changes, with your OS privileges.** Private copies are not sandboxes. Commands and logs in `.pi/swarms/<run-id>/` can contain sensitive information. Checked Git plans require worker worktrees, not shared checkouts. Outside Git, only regular worker inputs are checked; conflicting paths or missed exports prevent completion.

The verifier must also assess coverage on that revision. A passing test alone, a Bash call or a confident post cannot finish a checked run. Read `results.json` → `completion` for disposition and gaps, not `outcome: "done"` or a merge suggestion. Plans without checks keep the legacy sign-off behavior. See [check contracts and limits](docs/swarm-md.md#approved-checks).

### Automated corrections (optional)

Try `/swarm plan docs/correction-smoke-plan.json` in a test project with the [parser example](docs/correction-smoke-plan.json). Inspect both probes and the extra model cost before Start. The plan opts in with `"corrections": true`. Omit the flag to keep ordinary verification.

If the CLI returns `[""]` for empty input, the verifier compares the result with the expected `[]` and classifies the failed check. A confirmed defect goes to the current worker. A missing service or uncertain cause goes to the coordinator for investigation. After a fix, the verifier runs `empty` before `ordinary` and closes the issue with fresh evidence. Each issue allows at most two repair attempts, with one independent diagnosis if available. See [routing, limits and recovery](docs/swarm-md.md#automated-corrections).

## Structured acceptance criteria

Try `/swarm plan <file.json>` with the [structured sum example](docs/structured-smoke-plan.json). Check each numbered row's owner, expected behavior, verification procedure, linked checks and required/optional flag. Edit a criterion before Start if the plan missed the intended behavior. The controller validates references, not whether the proposal covers your entire goal.

During a run, `/swarm criteria` lets you confirm one amendment or waiver at a time. A waiver needs a reason and excuses only that requirement, never a run-wide required check. Read `results.json` → `acceptance` for verified, waived and outstanding rows, including optional misses. A mandatory waiver yields `complete-with-waivers` only if all other gates pass. Checks without criteria use one standalone coverage judgment; the [legacy smoke plan](docs/smoke-plan.json) uses neither. See [criteria and revisions](docs/swarm-md.md#structured-acceptance-criteria).

## Optional independent review

Ask `/swarm` for independent review, or add this entry to `members` in a **copy** of the [structured plan](docs/structured-smoke-plan.json) and use `/swarm plan <file.json>`:

```json
{
	"id": "inspect",
	"role": "reviewer",
	"brief": "Review the change for missing cases, regressions and incorrect assumptions."
}
```

Check the extra member, cost and gate before Start. Exactly one reviewer and one verifier, approved criteria and checks are required. The reviewer works independently on the original model by default. See the [optional reviewer comparison](docs/reviewer-comparison.md) for a way to evaluate a different family. An independent test author, if wanted, is an ordinary worker with a tests-only brief.

In `/swarm board`, press **Tab** until you reach **Code review**. This read-only tab shows the reviewer before the first nomination, then follows the candidate, verdict and findings. Use **↑/↓** or **k/j** to select a finding or review history, **Enter** to expand, the same movement keys to scroll and **Esc** to collapse or leave. Open blockers carry over to new candidates. Stale and superseded approvals apply only to earlier work.

The coordinator calls `swarm_review_candidate` after integration. Both lanes inspect the same pinned delivery under existing turn and budget limits. Blocking findings require fixes and explicit rechecks on a fresh nomination; suggestions never block. Only `results.json` → `completion` says whether all gates passed. Inspect `review` for current versus historical verdicts, owners and gaps. See [review tools and recovery](docs/swarm-md.md#independent-review).

## Shared tasks (optional)

Ask for explicit tasks, or add this field to a **copy** of the [structured plan](docs/structured-smoke-plan.json). Check assignments, dependencies and links on the approval card before Start.

```json
"tasks": [
  {"id":"T-1","description":"Implement sum","owner":"impl","files":["sum.mjs"],"criteria":["AC-1","AC-2"]},
  {"id":"T-2","description":"Write regression tests","owner":"tests","files":["sum.test.mjs"]},
  {"id":"T-3","description":"Exercise integrated sum","owner":"verifier","dependsOn":["T-1","T-2"]}
]
```

The `files` entries are labels. For advisory ownership, add `"fileAccess": [{"path":"sum.mjs","mode":"exclusive"}]` to a task. Workers can also declare shared paths such as `package.json`, mark inputs read-only, reserve a path briefly or arrange a transfer. After rebasing and committing, use `check_files({})` before pushing. Supported team pushes check again automatically and still run Git. See the [two-task example, negotiation steps and coverage limits](docs/swarm-md.md#advisory-file-ownership).

Open `/swarm board` (`Alt+S`) and press **Tab** twice (Posts → Roster → Tasks). Use **↑/↓** or **k/j** to select a task, **Enter** to expand its details and **Esc** to collapse or close. This read-only view shows live owners, blockers and submissions without waking anyone, then keeps the final state after the run.

Ask the coordinator to use `list_tasks` for history and evidence. An assignment reserves the first claim. By default, submission unblocks dependent work before verification and you mention the next owner on the board. Handoffs move responsibility, not files or criterion ownership. Only current evidence for **all** linked criteria can verify a submission. Unlinked tasks stay tracking-only.

For automatic handoffs, try `/swarm plan docs/scheduled-smoke-plan.json` from this checkout or copy the [scheduled sum plan](docs/scheduled-smoke-plan.json) into your project. With `scheduling: true`, hard dependencies wake owners after submission. A soft dependency lets the tests worker start from the approved interface. The verifier runs the named required checks on the real inputs. Revising the handoff requires fresh evidence even at the same commit.

Run history in `.pi/swarms/<run-id>/`: `plan.json` keeps approved seeds, `tasks.json` keeps versioned rows and bounded history, and `results.json` → `tasks` summarizes outstanding, blocked and stale work even after stop or failure. Reusing a saved plan starts fresh. **Tasks never gate `swarm_finish` or prove run completion.** Omit `tasks` for the existing workflow without registry tools or artifacts. See [tools, transitions and recovery](docs/swarm-md.md#shared-tasks).

### Shared knowledge

Try `/swarm Build a parser with separate implementation and test tasks. Track shared decisions and the empty-input contract.` Or add the `tasks` field above to a complete saved plan and run `/swarm plan <file.json>`. Review **Inspect tasks** before Start.

Approved tasks enable a [run-specific record of decisions and contracts](docs/swarm-md.md#shared-knowledge). Members cite numbered posts. A contract change alerts affected owners, and current facts return on wakes, replacement and context compaction. The first write creates `.pi/swarms/<run-id>/knowledge.json`. Keep this sensitive history private. A saved plan starts a new history.

## Learn more

- [Quickstart](docs/quickstart-llama-cpp-mac.md): a first swarm on a 32 GB Mac in four steps.
- [llama.cpp guide](docs/llama-cpp.md): the model, its memory use, checking the server, troubleshooting and teardown.
- [SWARM.md and settings](docs/swarm-md.md): the members' prompts, and settings such as turns at once, a budget or a time limit.

## Development

```bash
git clone https://github.com/huggingface/pi-swarm.git && cd pi-swarm
npm ci
pi -e .
npm run check
```

`npm run check` runs biome, tsc and vitest against a local stub model, so it needs no model server. To try a model without the planning step, copy [docs/smoke-plan.json](docs/smoke-plan.json) into a test repository and run `/swarm plan <path>`.

## License

Apache-2.0: see [LICENSE](LICENSE).
