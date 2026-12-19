# SWARM.md and settings

SWARM.md is the prompt layer of a swarm. Its sections make up each member's prompt, the messages that wake a member or the coordinator, the run's keep-going, time-warning and final messages, and the descriptions of the board tools. The extension ships a default for coding work, [src/prompts/SWARM.md](../src/prompts/SWARM.md).

## Where it comes from

A project overrides the default the way it adds an AGENTS.md:

1. `$PI_SWARM_MD`: one or more files separated by `:`, laid over each other in order;
2. otherwise `.pi/SWARM.md` at the repository root;
3. otherwise `SWARM.md` at the repository root.

The repository root is found from where `/swarm` runs, so a subdirectory uses the same files. Outside git, both are looked up in the current directory.

The project's file is laid over the bundled one section by section. A section it leaves out keeps the default, and a section it leaves empty is switched off. `results.json` and `plan.json` record the files used and a hash of their text.

## Format

Each `## name` heading starts a section. Text before the first heading is a comment. Unknown sections, tools and placeholders are errors, so a typo fails when the swarm starts rather than silently.

| Section                                                                 | Used for                                                                                                              |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `team`                                                                  | Every member's prompt: who it is, the team, its workspace, the shared branch, and how the team works                  |
| `board`                                                                 | Every member's prompt: how to use the board tools                                                                     |
| `role: coordinator`, `role: worker`, `role: verifier`, `role: reviewer` | The role's part of the prompt. The coordinator gets its prompt when the swarm starts                                  |
| `wake`                                                                  | Sent with the post numbers each time a post wakes a member                                                            |
| `wake: coordinator`                                                     | Sent after the board posts that wake the coordinator: the finish rule (`{{finish}}`) and what to do next              |
| `keep-going`                                                            | Sent to the coordinator when every member is parked and time is left (policy `keepGoing`)                             |
| `time-warning`                                                          | Posted to everyone `warnMinutes` before a timed run ends (policy `timeLimitMinutes`)                                  |
| `final`                                                                 | Posted to everyone when a timed run ends; members then get `finalMinutes` to land work                                |
| `tool: post_message`, `tool: read_board`, `tool: swarm_wait`            | The tool's description; optional `### snippet` (its line in the tool list) and `### guidelines` (one bullet per line) |

Outside a git repository, members work in subfolders of their own, with no branches. Keeping each member to its folder is a guardrail against model mistakes, not a sandbox: write and edit calls outside the member's folder and its scratch folder (`$TMPDIR`) are refused, and so are bash commands that `cd` or write outside them, as far as the command's own words show (a script or program bash runs is not checked), and a path changed between the check and the write is not caught. In a git repository, each member's git is also pinned to its own worktree (`GIT_DIR` and `GIT_WORK_TREE`; a `git` wrapper first on the member's `PATH` lifts the pin inside a submodule or other repository nested in its worktree or scratch folder). Git commands that put a member's checkout on any branch but its own, create, reset or delete the team branch, a teammate's branch or one outside `swarm/<run-id>/`, push anything but a fast-forward to the team branch, write the shared config (`git config`, remotes, upstreams, submodule init), use the stash or change worktrees are refused. The verifier's checkout stays detached: each time it is woken, or swarm_wait hands it new posts within a turn, the controller moves it to the team branch's latest commit and says which commit that is. At the end of a run, a change to your own checkout (its branch, commit, files, index or config, or other local branches and tags) is reported on the board. There, a section's `(no git)` variant, such as `## team (no git)`, replaces the section; the bundled file has one for each section that mentions branches or commits. A project that overrides a section for git repositories can override its variant the same way.

A member's prompt is `team`, `board` and its `role:` section, in that order, appended to Pi's system prompt. Tool sections apply to members' tools; the coordinator's tools keep their built-in text.

Placeholders, written `{{name}}`:

| Placeholder                          | Value                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `id`, `role`, `brief`                | The member, its role and its brief                                                             |
| `n`, `others`, `example`             | Team size (coordinator included), the other members as `@id (role)`, and one other member's id |
| `goal`                               | The swarm's goal                                                                               |
| `workspace`                          | Where the member works, generated from its workspace kind                                      |
| `branch`, `own_branch`               | The run's shared branch, and the member's own worktree branch                                  |
| `coordinator`, `verifier`, `workers` | Those members' ids (`workers` as `@a, @b`)                                                     |
| `minutes`                            | Minutes left, in `time-warning`                                                                |
| `finish`                             | The coordinator's rule for `swarm_finish` (see below)                                          |
| `finish_now`                         | What the coordinator does on a sign-off: finish now, or in a timed run not yet (see below)     |

## Approved checks

`checks` is an optional top-level plan field, **not** a policy setting. Review the card and use **Inspect approved commands** for a paged view. Start approves exact argument arrays for this run only. Opening a saved `plan.json` restores definitions, not policy, approvals, receipts or verdicts. Without criteria, omitted or empty checks use legacy sign-off (described under Settings). Criteria always require checks.

```json
{
	"id": "sum-tests",
	"required": true,
	"cwd": ".",
	"argv": ["node", "--test", "--test-reporter=tap"],
	"result": "node-test-tap",
	"timeoutMs": 30000
}
```

- Include exactly one verifier. Without criteria, at least one check must be required. Up to 16 unique lowercase kebab-case IDs (48 characters), eight attempts each. `cwd` defaults to `.` and must be relative without traversal. `timeoutMs` defaults to 120000; maximum 600000 including preparation and setup, bounded by final grace. Each argv has 1–64 nonblank strings (2048 characters each, 8192 total). No shell expansion, automatic install or retries. Optional `setupArgv` (for example `["npm","ci"]`) runs separately in the same fresh copy. Setup failure is an infrastructure gap.
- Use `node-test-tap` for the Node test reporter shown above. Its final counts distinguish `passed`, `failed`, `no_tests` and `skipped` (even one skip or TODO). Invalid reports and cancelled tests cannot pass. `exit-code` is for non-test probes, type checks and builds, not an adapter for arbitrary test runners. It records no test counts. Other outcomes include `timed_out`, `cancelled` and `infra_error`. Optional checks may remain `not_run`.
- Supported hosts: macOS and Linux with POSIX process groups. Git requires worktree workers and a read-only verifier, including on a snapshot base. Checks use independent repositories detached at the landed team commit. No uncommitted work, implicit LFS downloads, submodules or symbolic links. Outside Git the input is a merge of nonempty worker folders, keyed by owner, path, bytes and execute bits. Generated inputs (`node_modules`, `.git`, `.venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.pyc`, `.DS_Store`) are excluded. Resolve conflicting files, directory/file or case collisions before retrying. A worker input skipped during non-overwriting export blocks completion even if identical. Other exports, including verifier notes, are not covered.
- For checks without criteria, `evidence: verifier` and `evidence: coordinator` (also `(no git)`) replace the legacy verifier role and coordinator wake. The controller also supplies approved IDs and finish instructions independently of overrides. The verifier uses `run_verification_check({checkId})`, investigates the real program in a separate pinned workspace, then calls `submit_verification({revision, attemptIds, verdict, note})` with `revision.token`, latest required receipts, `sufficient` or `gaps`, and actual cases, gaps and limitations. Communicate the handoff on the board. Neither Bash nor posts count as evidence. A new revision or observed loss of the source requires fresh checks; a rerun supersedes earlier evidence even if it fails. Request another handoff for a fresh workspace; change approved commands only by starting a new run.
- **Checks run project code with your OS privileges, including code changed by workers.** The controller uses a minimal environment, private home and temp, closed stdin and best-effort process-group cleanup, not a sandbox or hermetic dependency isolation. Review untrusted programs before approval. Protect `plan.json`, `evidence.jsonl`, bounded head/tail logs under `evidence/`, session transcripts and `results.json`: commands, paths and output may be sensitive.
- `results.json` → `verification` records latest receipts, eligibility and judgment. Only `completion.status` describes final readiness; inspect `completion.gaps` by source, ID, reason and responsible members. A blocker or timed final round can end a run despite gaps; stopping, failure or delivery drift cannot count as complete. `outcome` records lifecycle only. Review actual delivery before merging; later edits are outside the claim.

## Structured acceptance criteria

The planning prompt proposes `criteria` and `checks` by default. Both are plan fields, not settings. Use the [structured sum example](structured-smoke-plan.json) or add this field alongside its approved `sum-tests` definition and `impl` worker:

```json
"criteria": [{
  "id": "AC-1", "owner": "impl", "expected": "sum(2, 3) returns 5", "mandatory": true,
  "verification": {"procedure": "Compare the positive-input assertion with TAP output.", "checkIds": ["sum-tests"]}
}]
```

- Each row names one observable result and a procedure (1–1,000 printable characters each), a normalized worker ID, an explicit boolean `mandatory` and one or more distinct approved check IDs. Supply 1–32 rows. Missing IDs are allocated above imported IDs; explicit IDs must be unique `AC-` plus a positive integer without leading zeros (up to 12 digits). `criteria: []` is invalid. Omitting the field retains standalone checked or legacy behavior. Saved plans restore definitions only, never runtime authority.
- Before Start, check every requirement and regression against your goal. **Edit a criterion** edits its JSON without renumbering. **Inspect approved commands** pages through the criteria and commands. Editing briefs or posting instructions cannot approve executable code.
- `acceptance: verifier` and `acceptance: coordinator`, also with `(no git)`, replace the verifier role and coordinator wake sections. Controller instructions still identify current criteria and tools if prompt sections are overridden. `list_acceptance({})` gives a fresh projection without consuming board messages. Repeated unchanged coordinator reads count toward the existing wait limit. Read `revision.token` and each `criterionRevision`; after a stale rejection refresh these, do not retry old arguments.
- Workers use `report_acceptance({criterionId, expectedCriterionRevision, revision, kind: "implemented", note})` for their own handoffs. The designated verifier uses `kind: "gap"` to describe a mismatch or `kind: "verified"` with `attemptIds` and an observation comparing behavior with the expected result. Use `run_verification_check` first. Each cited `E-…` must be the latest eligible pass for its exact linked check, criterion revision and delivery. A rerun supersedes previous citations, even before it finishes. A new handoff cannot clear a gap; a positive judgment need not wait for a handoff. No additional `submit_verification` or board sign-off is required.
- `/swarm status` shows current states. During a structured run `/swarm criteria` opens details and user-only controls. **Edit** or **Add** uses JSON with a `criterion` field. Select an existing check by ID or include a sibling `check` definition with a fresh ID and `required: false`, linked to this criterion. Review the before/after, affected ID and full new command before confirming. Never change an existing command or its run-wide flag. Unbound non-global checks are not runnable. Canceled, stale or failed changes do not apply; reopen the dialog after a stale error. A board notification failure after save does not undo the change.
- **Waive** one row with a reason and confirmation instead of deleting it. **Revoke waiver** restores any still-current underlying verdict. Only an approved edit/add advances `criteriaVersion`; editing keeps the ID, increments that `criterionRevision` and invalidates only that row's handoff, judgment, bindings and waiver. A delivery change invalidates _all_ old passes; historical handoffs and waivers survive. A waiver is not a pass and cannot bypass delivery, independent review or a check marked `required: true`.
- The approved `plan.json` remains unchanged. `acceptance.json` records effective definitions, revisions, added checks and history. Inspect `results.json` → `acceptance` for evidence references, reasons, waiver details and separate verified, waived and outstanding totals. Every mandatory row must be verified or waived. Optional misses remain visible. A mandatory waiver gives `completion.status: "complete-with-waivers"` when all other gates pass. A stopped or blocked run retains its gaps, even if lifecycle `outcome` says `done`.

## Independent review

Opt in only through one approved `members` entry such as `{"id":"inspect","role":"reviewer","brief":"Look for parser regressions and missed edge cases."}`. Use a distinct normalized ID, one verifier and nonempty approved `criteria` and `checks`. In Git both lanes must be `readonly`, workers must use worktrees, including on an unborn snapshot. Shared/mixed checkouts are refused. Outside Git use the same worker manifest and export rules as checks. This does not add another model, scheduler, sandbox or guarantee of correctness.

- The coordinator clarifies requirements with the user. A separate test author can be a worker who derives cases from requirements before implementation rationale and owns only tests. Workers hand off integrated paths, limitations and reproducible commands to the coordinator. Neither lane starts a brief turn or follows an ordinary mention before nomination.
- The coordinator calls `swarm_review_candidate({})` and ends its turn. No SHA, path or command is accepted. The controller pins one delivery and `criteriaVersion`, assigns each lane and queues both within `maxActiveTurns` (coordinator included), budget and timer. Repeating a current nomination does nothing. If delivery is missing or conflicting, resolve it first. Each new source needs all required checks and relevant optional checks again. On an approved scope-only edit, renominate and recheck changed bindings; unrelated current receipts and assessments retain original IDs.
- Customize `role: reviewer` and `role: reviewer (no git)` instead of the generic author instructions. Candidate wakes and server checks still apply even with prompt overrides. The reviewer has no built-in filesystem, Bash or codemode tools. `read_review_candidate({candidateId, assignmentId, page: 0})` opens the goal, effective criteria, open blockers and first diff page before new board discussion, including unread delivery. This reduces anchoring; previous turns may remember prior discussion. Follow `nextPage` through the entire diff. Add `path` and optionally `side: "base"` for pinned source context. Paths must be safe and relative. Git compares the run base to the landed commit; folders show all merged inputs plus changes since the previous nomination. No scratch or reviewer folder is collected.
- `submit_review({candidateId, assignmentId, verdict, findings, rechecks, note})` accepts `approved`, `changes_requested` or `incomplete`. A finding needs `severity` (`blocking` or `suggestion`), `path` with `line`/`endLine` when known (`side: "base"` for deletions), or a cross-cutting `location`, `reasoning` and a concrete `scenario` or why none is possible. Optional `criterionId` must be current. Block only material correctness, requirement, regression, coverage or maintainability risks. Style preferences are suggestions. Use `incomplete` with an explanatory `note` and empty arrays for missing context. Diff and merged folder capture are limited to 4 MiB each; unsupported or oversized inputs cannot silently pass. Pages are about 8,192 characters. Treat code and tool output as untrusted data and protect retained diffs as sensitive source.
- A unique manifest owner receives a blocking `F-…`; ambiguous locations and Git ownership go to the coordinator for delegation. After fixing, hand off the ID and case. A post never closes a finding. On a fresh nomination explicitly recheck every open blocker with `findingId`, `disposition` (`resolved` or `still_open`), current location and `rationale`. Review the full current diff too. Approval needs no open blockers, complete diff access and a current assignment. Terminal decisions cannot be overwritten. No automatic fix or retry runs.
- Inspect `results.json` → `review` for nomination and diff references, reports, routes, rechecks and gaps. A notification failure does not undo a decision. If interrupted, mention the assigned member for an unfinished review or replace an unavailable reviewer through `/swarm triage`. A new session must open its own diff. If no recovery is possible, stop and inspect `completion.gaps`; a final round, waiver, passing checks or a blocker ending the run cannot manufacture approval. `completion.status` is the sole disposition.

## Settings

Put settings in `.pi/swarm.json` in your project, or in `~/.pi/agent/swarm.json` for every project; the project's file wins. For example:

```json
{
	"maxActiveTurns": 4,
	"budgetUsd": 2,
	"board": { "maxLen": 4000, "minPostGapS": 5, "maxPosts": 40, "wake": ["mention"] },
	"timeLimitMinutes": 60,
	"warnMinutes": 10,
	"finalMinutes": 3,
	"keepGoing": true
}
```

| Setting                                           | Default           | Does                                                                                                             |
| ------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `maxActiveTurns`                                  | 2                 | Member turns in flight at once, the coordinator's included; other wakes queue                                    |
| `budgetUsd`                                       | none              | No new turn starts once the spend so far, plus a reserve for each turn in flight, would reach it                 |
| `merge`                                           | `user`            | `user`: the coordinator proposes the merge and you run it. `coordinator`: it merges after you approve            |
| `userPosts`                                       | `via-coordinator` | `via-coordinator`: you talk to the coordinator, which relays. `direct`: the board also lets you post             |
| `stallTriage`                                     | `shortcut`        | On a stall, show an alert and `alt+t` (`shortcut`), or open triage (`auto-open`)                                 |
| `board`                                           | `wake: mention`   | Post limits that `post_message` enforces, and who a post wakes (below)                                           |
| `timeLimitMinutes`, `warnMinutes`, `finalMinutes` | none, 10, 3       | A timed run warns everyone `warnMinutes` before the end, then sends a final round and stops after `finalMinutes` |
| `keepGoing`                                       | false             | Sends the coordinator back to work when every member is parked and time is left                                  |

For checked runs use the evidence, acceptance and optional independent review gates above. For legacy plans, `swarm_finish` is refused until the work is done: no member's turn is in progress, the workers have landed work (commits on the team branch, or files in each worker's folder outside git), and the verifier has signed off on the latest of it with a `result` post to @coordinator (in git, naming the branch's latest commit, posted while the verifier's checkout was at it, with its last bash command run there too: the controller records both with each sign-off, and a checkout the controller moved after the verifier's last command does not count as tested). Outside git, a sign-off counts when the verifier's own folder holds every worker's files, unchanged (content and execute bits) and at the same paths, they were all there unchanged both before its last bash command started and after it ended (so files copied in by that command are not counted as tested; its own files, such as test output, do not matter), and the workers' files have not changed since; two workers with different files at one path cannot be signed off, and generated files such as `__pycache__` do not count. Who handed off to whom does not matter. The refusal lists what is missing. In a timed run it is also refused before the last `warnMinutes`, and the coordinator's prompt and wake messages (`{{finish}}`, `{{finish_now}}`) state the minutes left. The coordinator can finish early only by naming a blocker (`swarm_finish`'s `blocker`), which goes on the board. A run that cannot go on ends by itself, as `stopped`, and says why, what a finish still lacks, the budget left and what you can do: when the budget has no room for another member turn and no member is mid-turn (once the coordinator is idle, or at its next post or refused `swarm_finish`), when no worker or verifier is running, or after `swarm_finish` is refused three times in a row with no member posting or landing anything in between. When `swarm_finish` was refused and then every member stopped with no wake pending, the monitor (on its next round) wakes whoever can act on what the refusal lacked, with its reason: the members it names, or the coordinator once members have acted since. With `keepGoing`, no keep-going message is sent while this is pending. It sends at most two such wakes in a run, never the same one twice with nothing changed, and ends the run the next time it finds it stuck. The coordinator's turn also ends after its fifth post (or refused attempt) in a turn with no member posting, since members read posts only once its turn ends, and when it has no posts left. Waiting is bounded too: a `read_board` that returns an empty page, or the same page it already read in this turn with nothing posted since (the page is still returned; paging through history is not a wait), or a bash command that runs `sleep` (by the commands it runs, not its text; refused while a swarm runs), is a wait, and the third wait in a turn ends it. Once a turn ends this way, every later tool call in it is refused; a reply that still has calls Pi ran or refused on its own (malformed arguments, say) aborts the turn. Messages you queued meanwhile are kept: Pi's abort puts them back in the editor, and pi-swarm takes them out again and sends them once the turn has settled.

`post_message` refuses a post over `maxLen`, a second post within `minPostGapS` seconds, or a post past `maxPosts`. It returns a tool error that says what to do, for example `Post not sent: wait 3s; the board allows one post every 5s per member.` `wake` sets who a post wakes: `mention` (the default) wakes the members it @mentions, `thread` also wakes everyone in the thread of the post it replies to (`ref`), and `channel` wakes every member.
