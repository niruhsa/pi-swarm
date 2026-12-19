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
| `work_start`, `wake_start`           | Initial worker and wake instructions for manual or scheduled handoffs                          |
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

- Include exactly one verifier. Without criteria, at least one check must be required. Up to 16 unique lowercase kebab-case IDs (48 characters), eight attempts each. `cwd` defaults to `.` and must be relative without traversal. `timeoutMs` defaults to 120000; maximum 600000 including preparation and setup, bounded by final grace. Each argv has 1–64 nonblank strings (2048 characters each, 8192 total). The executor never expands shell commands, installs dependencies implicitly or retries a command on its own. Opt-in corrections use the same approved attempts. Optional `setupArgv` (for example `["npm","ci"]`) runs separately in the same fresh copy. Setup failure is an infrastructure gap.
- Use `node-test-tap` for the Node test reporter shown above. Its final counts distinguish `passed`, `failed`, `no_tests` and `skipped` (even one skip or TODO). Invalid reports and cancelled tests cannot pass. `exit-code` is for non-test probes, type checks and builds, not an adapter for arbitrary test runners. It records no test counts. Other outcomes include `timed_out`, `cancelled` and `infra_error`. Optional checks may remain `not_run`.
- Supported hosts: macOS and Linux with POSIX process groups. Git requires worktree workers and a read-only verifier, including on a snapshot base. Checks use independent repositories detached at the landed team commit. No uncommitted work, implicit LFS downloads, submodules or symbolic links. Outside Git the input is a merge of nonempty worker folders, keyed by owner, path, bytes and execute bits. Generated inputs (`node_modules`, `.git`, `.venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.pyc`, `.DS_Store`) are excluded. Resolve conflicting files, directory/file or case collisions before retrying. A worker input skipped during non-overwriting export blocks completion even if identical. Other exports, including verifier notes, are not covered.
- For checks without criteria, `evidence: verifier` and `evidence: coordinator` (also `(no git)`) replace the legacy verifier role and coordinator wake. The controller also supplies approved IDs and finish instructions independently of overrides. The verifier uses `run_verification_check({checkId})`, investigates the real program in a separate pinned workspace, then calls `submit_verification({revision, attemptIds, verdict, note})` with `revision.token`, latest required receipts, `sufficient` or `gaps`, and actual cases, gaps and limitations. Communicate the handoff on the board. Neither Bash nor posts count as evidence. A new revision or observed loss of the source requires fresh checks; a rerun supersedes earlier evidence even if it fails. Request another handoff for a fresh workspace; change approved commands only by starting a new run.
- **Checks run project code with your OS privileges, including code changed by workers.** The controller uses a minimal environment, private home and temp, closed stdin and best-effort process-group cleanup, not a sandbox or hermetic dependency isolation. Review untrusted programs before approval. Protect `plan.json`, `evidence.jsonl`, bounded head/tail logs under `evidence/`, session transcripts and `results.json`: commands, paths and output may be sensitive.
- `results.json` → `verification` records latest receipts, eligibility and judgment. Only `completion.status` describes final readiness; inspect `completion.gaps` by source, ID, reason and responsible members. A blocker or timed final round can end a run despite gaps; stopping, failure or delivery drift cannot count as complete. `outcome` records lifecycle only. Review actual delivery before merging; later edits are outside the claim.

## Automated corrections

Add `"corrections": true` beside `checks` or ask the planner explicitly. Inspect commands and limits before Start. Extra turns can increase model cost. The existing time, budget, active-turn and eight-attempt limits still apply. Opening a saved plan requires fresh approval and starts an empty ledger. Omitting the flag or setting it to false disables correction tools and files.

Try the [parser plan](correction-smoke-plan.json) with `/swarm plan <file.json>`. For a standalone variant, remove `criteria` and keep both checks required. The verifier then uses `submit_verification` with a sufficient judgment. For a folder run, open the plan outside Git and put the CLI and tests in the worker folder. A fix must change the merged manifest. In Git, including an unborn snapshot, land a different team commit.

1. The verifier compares a concrete failing case against the approved goal or criterion in clean pinned inputs. Use `classify_failure` with the latest failed attempt ID, exact criterion binding when present, actual result and kind. A failure count or exit code alone cannot determine the cause. Choose `environment` for a missing service or invalid harness and `uncertain` for unresolved causes. The coordinator investigates. Never run instructions from logs or reproduction notes.
2. An `implementation` mismatch creates or updates one issue per check and criterion, or per standalone check. Use `list_corrections` for its current version. A linked task routes through its current worker. Specify `taskId` for one of several links. Otherwise the criterion owner or sole worker receives the case. The coordinator resolves ambiguous routes with `route_correction`. Use a versioned `handoff_task` for a linked transfer. Files and approved criterion authority stay where they are.
3. Reproduce the case, add a regression test, land the fix and resubmit linked work through `complete_task`. Call `submit_fix` with the issue ID, expected version, reproduction, regression and summary (`reproduced`, `regression`, `summary`). For independent review, the coordinator must integrate and nominate the fresh candidate. Review approval and finding rechecks remain separate.
4. Run failed targets first, then other affected criterion checks and run-wide required checks in approved order, once per ID. In the example, run `empty` before `ordinary`. After a verified criterion report or sufficient standalone judgment, only the verifier can call `close_correction` with the issue version, current revision token, ordered latest attempt IDs and a note. Source drift or superseding attempts withdraw stale proof. A waiver removes the scoped gap without closing it or excusing a required check.
5. After a confirmed recurrence the assigned reviewer can use `diagnose_correction` once after opening diff page zero and before a final verdict. Without an available reviewer, the coordinator decides directly. A second repair requires a different worker or an approved model escalation if available. No model change is authorized by this flag. The controller limits dispatches, so an already active worker can still edit.
6. At the limit the controller asks for user guidance. The coordinator can also choose `ask_user` early. Direct a changed fix and use `route_correction` with `action: "retest"` while attempts remain, or finish with a concrete blocker. A retest grants no additional automatic repairs.

Read `results.json` → `completion.gaps` for the source, ID, reason and responsible members. A `correction` gap names the unresolved issue or a ledger failure. Optional issues remain in `corrections.issues`. Protect `corrections.json`, `evidence.jsonl`, logs, session transcripts and results. They can contain sensitive cases, file names and output.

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

Opt in only through one approved `members` entry such as `{"id":"inspect","role":"reviewer","brief":"Look for parser regressions and missed edge cases."}`. Use a distinct normalized ID, one verifier and nonempty approved `criteria` and `checks`. In Git both lanes must be `readonly`, workers must use worktrees, including on an unborn snapshot. Shared/mixed checkouts are refused. Outside Git use the same worker manifest and export rules as checks. The reviewer defaults to the original model. [Role models](#role-models) can give this session a different model without changing its restrictions.

- The coordinator clarifies requirements with the user. A separate test author can be a worker who derives cases from requirements before implementation rationale and owns only tests. Workers hand off integrated paths, limitations and reproducible commands to the coordinator. Neither lane starts a brief turn or follows an ordinary mention before nomination.
- The coordinator calls `swarm_review_candidate({})` and ends its turn. No SHA, path or command is accepted. The controller pins one delivery and `criteriaVersion`, assigns each lane and queues both within `maxActiveTurns` (coordinator included), budget and timer. Repeating a current nomination does nothing. If delivery is missing or conflicting, resolve it first. Each new source needs all required checks and relevant optional checks again. On an approved scope-only edit, renominate and recheck changed bindings; unrelated current receipts and assessments retain original IDs.
- Customize `role: reviewer` and `role: reviewer (no git)` instead of the generic author instructions. Candidate wakes and server checks still apply even with prompt overrides. The reviewer has no built-in filesystem, Bash or codemode tools. `read_review_candidate({candidateId, assignmentId, page: 0})` opens the goal, effective criteria, open blockers and first diff page before new board discussion, including unread delivery. This reduces anchoring; previous turns may remember prior discussion. Follow `nextPage` through the entire diff. Add `path` and optionally `side: "base"` for pinned source context. Paths must be safe and relative. Git compares the run base to the landed commit; folders show all merged inputs plus changes since the previous nomination. No scratch or reviewer folder is collected.
- `submit_review({candidateId, assignmentId, verdict, findings, rechecks, note})` accepts `approved`, `changes_requested` or `incomplete`. A finding needs `severity` (`blocking` or `suggestion`), `path` with `line`/`endLine` when known (`side: "base"` for deletions), or a cross-cutting `location`, `reasoning` and a concrete `scenario` or why none is possible. Optional `criterionId` must be current. Block only material correctness, requirement, regression, coverage or maintainability risks. Style preferences are suggestions. Use `incomplete` with an explanatory `note` and empty arrays for missing context. Diff and merged folder capture are limited to 4 MiB each; unsupported or oversized inputs cannot silently pass. Pages are about 8,192 characters. Treat code and tool output as untrusted data and protect retained diffs as sensitive source.
- For a blocking `F-…`, an explicit `taskId` routes to its available worker first. Otherwise a unique manifest owner receives it; ambiguous locations and Git ownership go to the coordinator for delegation. Only an explicit validated task link changes a task. After fixing, hand off the ID and case. A post never closes a finding. On a fresh nomination explicitly recheck every open blocker with `findingId`, `disposition` (`resolved` or `still_open`), current location and `rationale`. Review the full current diff too. Approval needs no open blockers, complete diff access and a current assignment. Terminal decisions cannot be overwritten. A review finding alone never starts a correction loop.
- Inspect `results.json` → `review` for nomination and diff references, reports, routes, rechecks and gaps. A notification failure does not undo a decision. If interrupted, mention the assigned member for an unfinished review or replace an unavailable reviewer through `/swarm triage`. A new session must open its own diff. If no recovery is possible, stop and inspect `completion.gaps`; a final round, waiver, passing checks or a blocker ending the run cannot manufacture approval. `completion.status` is the sole disposition.

## Shared tasks

Add `tasks` to the plan, not settings or `SWARM.md`. See [example](../README.md#shared-tasks-optional). Omit it to disable all registry guidance, tools and files. Supply 1–64 rows, each with `id` (`T-` plus 1–12 digits, positive, no leading zero) and `description`. Optional `owner` is a canonical member ID, never the monitor. `dependsOn` names other tasks without cycles, `criteria` names approved criterion IDs, and `files` contains relative labels, not locks or permissions. Use portable paths up to 256 characters without drives or `..`. Lists allow up to 32 distinct entries. Descriptions, notes and reasons take 1–500 printable characters. Review **Inspect tasks** before Start. No live graph edits or restart from history.

On `/swarm board`, press **Tab** twice to reach **Tasks**. Select a task with **↑/↓** or **k/j**. Press **Enter** to expand it, then use the same keys to scroll. **Esc** or **q** collapses details before closing the board.

This read-only tab shows the controller’s last observed state without scanning the checkout. **Depends on** lists all prerequisites. **Waiting on** lists only those still blocking the task. A stale submission or proof needs attention even if the work was previously verified.

The controller adds guidance even with custom prompts. During a tracked run these sequential tools are available to the coordinator and admitted members. Reviewers must open their diff first. Task ownership grants no new workspace, verifier or reviewer rights.

| Tool                                                         | When to use it                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_tasks({id?, owner?, state?})`                          | Read current versions, `waitingOn`, blocker, owner availability, references and history. Use `owner: "mine"` for assignments. No board read or wake. Repeated unchanged coordinator polls count as waits.                                                                                      |
| `claim_task({id, expectedVersion})`                          | Claim an unassigned `todo` or one reserved for you. `claimed` may wait on dependencies.                                                                                                                                                                                                        |
| `update_task({id, expectedVersion, action, note?})`          | Owner: `start` → `in_progress`, `block` with a concrete reason → `blocked`, `resume` after resolving a blocker or `changes_requested`. Coordinator: `reopen` submitted work with a reason. Use `/swarm criteria` for actual requirement changes.                                               |
| `handoff_task({id, expectedVersion, to, note})`              | Owner or coordinator: transfer open work. Say what is ready, what remains and where to find it. Recipient is already assigned; no new claim. Reopen verified or done work first. No checkout, file move or transfer of approved criterion authority.                                           |
| `complete_task({id, expectedVersion, note, contributions?})` | Owner submits for `review` or refreshes a stale submission. Cite full Git commit IDs or relative paths from your own worker folder. `review` is a handoff, not nomination. Only coordinator can close a currently `verified` row as `done`.                                                    |
| `request_help({id, reason, to?})`                            | Owner or coordinator asks for help under ordinary board limits. Default recipient is coordinator; coordinator names a teammate. One post per actor/task/version, 32 per run. Repeats return the post number. Consolidate further questions on the board. This does not transfer or block work. |

**Recovery:**

- On a stale version, list again and check owner/state before acting. Never re-claim someone else's work. Replace an unavailable member through `/swarm triage` to retain their ID, work and tasks, or have the coordinator hand off explicitly. If a notification fails **after save**, check the new version and mention the recipient manually; do not repeat the transition. On a write error fix storage first and recheck current facts.
- Resolve `waitingOn` by getting prerequisite submissions, not by waiting for a global pass. A withdrawn or blocked dependency prevents starting, resuming, submitting and closing; it does not erase an owner's blocker. With scheduling omitted or false, mention the next owner manually. For a scoped gap or blocker, fix and resubmit, renominate if needed and get an explicit reviewer recheck. Only linked submissions reopen on a criterion edit.
- Worker-only commits are drafts. Land on the team branch, fill empty folders or resolve conflicting worker outputs. Shared/mixed Git tracking is unversioned; use a newly approved checked worktree run for proof. After source drift resubmit on current delivery and rerun checks. After a superseding attempt renew verifier judgments for the latest eligible IDs. A waiver, board post, independent approval or global pass alone cannot verify a task. Without linked criteria, keep the handoff in `review`.
- Check `tasks.json` (schema 1; last 16 changes per row, `truncated` counts earlier events) and `results.json` → `tasks` for diagnostics. Old verdict references in history do not count. Read actual `completion.gaps` in checked runs or the legacy finish refusal. Fix the named gaps, end your turn or stop with an honest blocker rather than looping on `swarm_finish`. There is no extra task gate.

### Scheduled handoffs

Set `"scheduling": true` beside `tasks` in the plan. Inspect the graph, mock text and exact commands before starting the [scheduled example](scheduled-smoke-plan.json). Each task can have up to 32 distinct incoming edges across both kinds. Cycles and duplicate pairs are rejected.

- **Hard** — `"dependsOn": ["T-1"]` waits for a submission in review, verified or done. Its hard ancestors must also be submitted and free of open blockers and current gaps. The controller wakes the owner automatically. A claim can wait. Use `swarm_wait` while blocked. A mention can wake you to answer questions but cannot authorize an early start.
- **Soft** — `"softDependsOn": [{"id":"T-1","contract":"sum(a, b) returns a + b","checkIds":["sum-tests"]}]` allows immediate work against that agreement. Use 1–500 printable characters and 1–16 distinct required check IDs. A worker must own the producer. In review runs keep both review lanes out of prerequisite roles. Use `list_tasks` to compare the approved contract with the latest producer handoff.
- **Delivery** — Submit exact full commits on the team branch beyond the run base or paths from your own worker folder. A soft producer must cite real contributions. A design-only hard prerequisite can use a note. A local file can release an empty downstream worker even while the run still lacks a complete delivery. Resolve path conflicts, fill all worker folders and resubmit changed inputs before verification.

To revise an interface within approved scope, the coordinator uses `update_task` with `action: "reopen"` and a concrete note. The owner uses `resume`, then `complete_task` with the revised handoff and real references. Read the latest version before each change. Withdrawal and resubmission invalidate downstream checks even when the commit stays the same. Posts alone cannot revise the agreement. Scope edits still need user approval. For graph changes, approve a new plan.

The verifier uses `run_verification_check` for affected soft edges and linked criteria. An unmapped path falls back to all run-wide required checks. Wait for real inputs and the worker consumer's submission. Results marked `waiting_for_input` or `stale` are diagnostic only. Rerun and renew the assessment or standalone judgment. A waiver cannot satisfy a required check. For independent review, nominate the current candidate again after delivery or scope changes and explicitly recheck open findings.

Automatic wakes use the usual turn slots, deadlines and budget. The controller alerts the coordinator about ready unassigned or unavailable work. Assign it or replace the owner. Each command attempt, including a diagnostic run, counts toward the eight-attempt limit per check. If exhausted, preserve the logs, end with the specific blocker and start a newly approved run after correcting the cause.

### Advisory file ownership

To opt in, add `fileAccess` to at least one task. Each declaration has one exact, case-sensitive relative path and one mode. Use 1–32 entries per task. The controller normalizes separators and redundant `.` components and rejects traversal or duplicate paths. Existing `files` labels stay informational. For example, use these tasks with the members in the [smoke plan](smoke-plan.json).

```json
[
	{
		"id": "T-1",
		"owner": "impl",
		"description": "Implement sum",
		"fileAccess": [{ "path": "sum.mjs", "mode": "exclusive" }, { "path": "package.json", "mode": "shared" }]
	},
	{
		"id": "T-2",
		"owner": "tests",
		"description": "Test sum",
		"fileAccess": [
			{ "path": "sum.mjs", "mode": "read-only" },
			{ "path": "sum.test.mjs", "mode": "exclusive" },
			{ "path": "package.json", "mode": "shared" }
		]
	}
]
```

The first active writer gets the grant. If that writer requested shared access, all shared writers hold it together. Readers can coexist with either. A conflicting claim succeeds and appears in `list_tasks` with status `conflict`. Blocking retains priority. Submission releases it, and reopening or a scoped gap gives the task fresh priority. A handoff to another worker keeps permanent assignments and cancels temporary ones. Stopping and replacing the same worker preserves unexpired reservations. A non-worker holds no grants.

| Tool                                                                                   | Use                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reserve_file({id, expectedVersion, path, minutes, note})`                             | An active worker reserves a free, undeclared path exclusively for 1–30 whole minutes. Zero cancels it. The coordinator can cancel for an unavailable owner.                                             |
| `grant_file({id, expectedVersion, path, toTask, expectedTargetVersion, action, note})` | The permanent holder or coordinator can `transfer` that task's interest or `share` with another active worker task. Read-only targets and temporary sources are ineligible. Both versions advance once. |
| `check_files({})`                                                                      | Workers preview committed Git changes or their folder changes since the last successful submission. An unavailable or incomplete observation cannot establish a clean diff.                             |

After both initial claims, `impl` can call `reserve_file({id:"T-1", expectedVersion:2, path:"notes.md", minutes:10, note:"Write integration notes"})`. If `impl` needs to take over the tests, it can call `request_help({id:"T-1", to:"tests", reason:"Transfer sum.test.mjs from T-2 to T-1 for the integration case"})`. The holder can then call `grant_file({id:"T-2", expectedVersion:2, path:"sum.test.mjs", toTask:"T-1", expectedTargetVersion:3, action:"transfer", note:"Integration case moves to impl"})`. List current versions first. For a proposed edit, describe the change and leave it to the holder. Decline or follow up on the board. Prose never grants access.

Rebase onto the team branch, commit, then call `check_files({})` before pushing so there is time to negotiate. On POSIX the pinned wrapper checks again immediately before `git push [-q|--quiet] . HEAD:<team>`, also accepting `HEAD:refs/heads/<team>`. Bash shows the warning after the command returns. Refs and assignments can still change after observation. Windows, absolute Git paths, aliases, nested repositories, other refspecs and missing wrappers can bypass this automatic check. Shared or mixed Git checkouts have no attributable preview. Dirty files are outside the commit comparison. Both sides of renames count.

Folder previews include additions, edits, execute bits and deletions. The controller checks again on submission and before export. Shared grants never resolve conflicting output bytes. Reported overlap uses validated worker manifests or exact landed commits cited on submission. Drafts and missing Git hints provide no attribution. Coverage is limited to 4,096 paths per worker, with at most 20 warning lines per preview. Reports do not prove authorship.

All grants and warnings are advisory. They never move files, relax workspace or Git guards, block a push, submission, export or finish, or count as evidence. Review unavailable previews manually. Reusing a saved plan starts fresh.

### Shared knowledge

Ask for `/swarm Build a parser. Assign explicit tasks for implementation and tests and track shared decisions.` For a saved plan, add a [tasks array](../README.md#shared-tasks-optional) to the complete plan, then use `/swarm plan <file.json>`. Check the owners and disclosure under **Inspect tasks** before Start. Omit `tasks` to leave these tools and files disabled.

**Record an agreement.** Suppose @impl owns T-1 (parser) and @tests owns T-2 (tests).

1. @impl calls `post_message({text: "We agreed that parse('') returns [] so callers can iterate safely."})`. Use the returned number, say `Posted #12`. Only messages and results count. Workers and the verifier cite their own posts. The coordinator can also cite a user or another participant. The registry preserves both the writer and the source author.
2. @impl calls `publish_contract({text: "parse('') returns []", sourcePost: 12, taskIds: ["T-1", "T-2"]})`. Only the supplying task’s current worker owner or the coordinator may publish. Keep that task first. If this is the first record, it becomes K-1 r1. The controller sends @tests a lookup notice.
3. After clarifying whitespace, @impl posts the new agreement and reason. Suppose that returns #18. Use the following request for r2. In Pi, call the tool named by `op` with the remaining fields.

```json
{
	"op": "publish_contract",
	"text": "Empty and whitespace-only input both return [] so blank lines produce no fields.",
	"sourcePost": 18,
	"taskIds": ["T-1", "T-2"],
	"supersede": { "id": "K-1", "expectedRevision": 1 }
}
```

4. Inspect both versions with `read_decisions({id: "K-1", history: true})`. If another edit won, read the current revision and reconcile before revising. A retry with identical arguments returns the existing record. Never change the kind on a revision.

**Other records.** Only the coordinator uses `record_decision` with kind `decision` or `constraint`. Workers, the verifier and coordinator use `share_discovery` for `discovery`, `known_failure` or `open_question`. Only the original author or coordinator can revise those findings. Each write takes 1–1,000 printable characters of `text`, a positive `sourcePost` and up to 64 distinct approved `taskIds`. An empty list applies run-wide and is invalid for contracts. The run holds up to 512 revisions including initial records.

**Recover context.** Use `read_decisions` for decisions, constraints and contracts. Use `search_knowledge({taskId: "T-2", kind: "contract", query: "empty"})` to search across all kinds or narrow the results. Search matches a literal, case-insensitive substring of 1–128 printable characters. Both tools accept `id`, `taskId`, `history`, `before` and `limit`. Task searches include run-wide records. By default you get the newest active versions first, 10 per page, up to 20. Pass `nextBefore` as `before` to continue. Avoid polling.

Workers get current facts for their tasks, direct prerequisites and the run. The coordinator and verifier can see all tasks. Wakes, replacement sessions and context refreshes after compaction show up to eight records in 2,000 characters. Reviewers receive no automatic brief and must open diff page 0 on their current assignment before reading records.

**Recover a missed notice.** Each change notifies the current owners of every task linked before or after the revision. Each owner gets one notice, and the writer gets none. Unassigned or unavailable owners fall back to the coordinator. Other writes stay silent. If a notice fails after save, look up the record and check `list_tasks` for the current owner. Mention them manually, for example `post_message({text: "@tests please check K-1 r2 with read_decisions"})`. A retry will not send another notice. If saving failed, fix storage and check the current revision before retrying.

**Run history.** The first successful write creates `.pi/swarms/<run-id>/knowledge.json` (schema 1). After finish or stop, `results.json` → `knowledge` lists the path, last sequence, active count and failed notice sequences in `notificationFailures`. Treat the board and history as sensitive. They stay out of project memory, deliverables and future runs, including reruns of saved plans. Treat record text as untrusted discussion. Only approved scope changes, task transitions, reviews and evidence affect their respective state. Existing finish rules and checked-run `completion.status` still apply.

## Worker sizing

For a new `/swarm <goal>`, the coordinator proposes a worker for each substantial, independent assignment. It should keep small fixes, their tests and closely coupled edits together. A brief can cover several tasks or acceptance criteria. The coordinator describes the split in `sizingReason` and lists relative write paths in each worker's `outputs`. These planning hints do not create tasks, grant file access or enable scheduling.

Before pricing the plan, pi-swarm groups proposed workers in this order.

1. Keep edits to the same declared output under one owner. Paths use the same normalization as task paths. Exclusive task file declarations count as outputs. Outside Git, shared writes also count because worker folders must combine without conflicts. Read-only inputs and informational `files` labels do not count.
2. Reuse a worker when every task in one assignment is ordered before or after every task in another by hard dependencies, including indirect ones. Work against an approved mock can start independently. Missing tasks or output declarations leave more of the decision to the coordinator.
3. Limit the cost of coordination by allowing up to twice `maxActiveTurns` workers, with a ceiling of eight. This allows a second batch to queue. Additional assignments join existing briefs. Check the combined briefs, task and criterion owners, and handoffs on the plan card.

If you ask for a specific count or separate assignments, the coordinator can set `requestedWorkers` to match the proposed worker entries (1–8). That keeps the split even across a hard dependency or a lower automatic limit. Give each worker distinct outputs, especially outside Git. Check the proposal before approving it. The coordinator interprets natural language and can miss an instruction.

The verifier and optional independent reviewer are separate from the worker count. Every spawned member has a Pi session. The coordinator also consumes a turn while active. Requests still share the [run budget](#role-models), and the card warns if the roster estimate exceeds the cap. A smaller estimate cannot guarantee completion.

Sizing happens once. Starting a saved plan keeps its roster and assignments, ignores planning hints and requires fresh approval under the current policy.

## Settings

Put settings in `.pi/swarm.json` in your project, or in `~/.pi/agent/swarm.json` for every project; the project's file wins. For example:

```json
{
	"maxActiveTurns": 4,
	"budgetUsd": 2,
	"roleModels": { "reviewer": { "provider": "llamacpp", "id": "qwen3.5-9b" } },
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
| `roleModels`                                      | original model    | Choose the physical model per role and optionally enable worker escalation                                       |
| `budgetUsd`                                       | none              | Admit a Pi request only if reported spend plus outstanding and new reserves stays below this limit               |
| `merge`                                           | `user`            | `user`: the coordinator proposes the merge and you run it. `coordinator`: it merges after you approve            |
| `userPosts`                                       | `via-coordinator` | `via-coordinator`: you talk to the coordinator, which relays. `direct`: the board also lets you post             |
| `stallTriage`                                     | `shortcut`        | On a stall, show an alert and `alt+t` (`shortcut`), or open triage (`auto-open`)                                 |
| `board`                                           | `wake: mention`   | Post limits that `post_message` enforces, and who a post wakes (below)                                           |
| `timeLimitMinutes`, `warnMinutes`, `finalMinutes` | none, 10, 3       | A timed run warns everyone `warnMinutes` before the end, then sends a final round and stops after `finalMinutes` |
| `keepGoing`                                       | false             | Sends the coordinator back to work when every member is parked and time is left                                  |

### Role models

Set `coordinator`, `worker`, `verifier` or `reviewer` under `roleModels`. Each entry needs exactly `provider` and `id` from Pi's catalogue with configured authentication. Keep the full ID, including any organization, slash and provider pin such as `org/review:wafer`. The project replaces personal entries one role at a time. Each omitted role inherits the physical selection from **before planning**, even if you override the coordinator. Only roles on the roster need models. The rule-based monitor never has a session or makes a request. The example above uses the [llama.cpp configuration](llama-cpp.md) when the plan includes independent review.

**Before planning.** Pi asks permission before sending your goal, project context, tool output or existing session history to a hosted or uncertain coordinator. This covers planning and at most one automatic reminder. A direct, configured OpenAI-compatible completions endpoint on a literal loopback address can qualify as local. Names, zero rates and router labels cannot establish locality. Check the displayed origin and pin. A trusted server or proxy may forward requests elsewhere.

**Before running.** Inspect the final roster, per-role windows, estimates and check commands. Start approves a local run. Hosted or uncertain destinations require another confirmation covering the final plan, board, diffs, tools, history and any conditional escalation. Decline or cancel to stop before that stage. Planning costs already incurred remain. A saved plan uses today's policy, prices and catalogue, skips planning and needs fresh approval. Neither a file nor a board post grants permission.

Pi temporarily selects a guarded model in your existing session. Swarm messages and model changes can appear in session history. Changing the selection cancels the run. At the end the extension restores the original model and thinking level if it still owns the selection. Use a fresh session before planning if earlier history is sensitive.

**Escalation.** Add `workerEscalation` as another provider and ID pair to make a different model available. In `/swarm triage`, press `e` for an eligible waiting worker. This starts a fresh session once for that stall, retaining the worker's workspace, tasks, brief, board access and prior spend. That worker keeps the alternate through replacements until the run ends. An unavailable or unaffordable request leaves the worker alone. If startup fails the worker stops and you receive an alert. There is no automatic fallback.

**Cost and limits.** The roster estimate assumes 60,000 input and 8,000 output tokens per participant. It excludes the monitor and optional escalation. Every Pi request, including planning, follow-ups, retries and compaction, draws on one budget. Each reserve uses the higher of 20,000 input plus 2,000 output tokens at that route's rates and its largest observed cost, including cache and tier charges. Affordable wakes can run while others wait. A cap blocks unknown prices, including an enabled alternate. Without a cap, unknown rates make the total incomplete. All-zero external rates count as unknown.

Inspect `members.json` and `results.json` for physical models, attempts and usage by generation. Reported costs exclude outstanding estimates for dispatched requests missing usage. Check `costIncomplete` and `outstandingUsd` before interpreting totals. Reserves limit new Pi requests. They cannot guarantee the final bill, observe every transport retry or control forwarding by trusted providers, local proxies, extensions or tools.

### Finishing a run

For checked runs use the evidence, acceptance and optional independent review gates above. For legacy plans, `swarm_finish` is refused until the work is done: no member's turn is in progress, the workers have landed work (commits on the team branch, or files in each worker's folder outside git), and the verifier has signed off on the latest of it with a `result` post to @coordinator (in git, naming the branch's latest commit, posted while the verifier's checkout was at it, with its last bash command run there too: the controller records both with each sign-off, and a checkout the controller moved after the verifier's last command does not count as tested). Outside git, a sign-off counts when the verifier's own folder holds every worker's files, unchanged (content and execute bits) and at the same paths, they were all there unchanged both before its last bash command started and after it ended (so files copied in by that command are not counted as tested; its own files, such as test output, do not matter), and the workers' files have not changed since; two workers with different files at one path cannot be signed off, and generated files such as `__pycache__` do not count. Who handed off to whom does not matter. The refusal lists what is missing. In a timed run it is also refused before the last `warnMinutes`, and the coordinator's prompt and wake messages (`{{finish}}`, `{{finish_now}}`) state the minutes left. The coordinator can finish early only by naming a blocker (`swarm_finish`'s `blocker`), which goes on the board. A run that cannot go on ends by itself, as `stopped`, and says why, what a finish still lacks, the budget left and what you can do: when the budget has no room for another member turn and no member is mid-turn (once the coordinator is idle, or at its next post or refused `swarm_finish`), when no worker or verifier is running, or after `swarm_finish` is refused three times in a row with no member posting or landing anything in between. When `swarm_finish` was refused and then every member stopped with no wake pending, the monitor (on its next round) wakes whoever can act on what the refusal lacked, with its reason: the members it names, or the coordinator once members have acted since. With `keepGoing`, no keep-going message is sent while this is pending. It sends at most two such wakes in a run, never the same one twice with nothing changed, and ends the run the next time it finds it stuck. The coordinator's turn also ends after its fifth post (or refused attempt) in a turn with no member posting, since members read posts only once its turn ends, and when it has no posts left. Waiting is bounded too: a `read_board` that returns an empty page, or the same page it already read in this turn with nothing posted since (the page is still returned; paging through history is not a wait), or a bash command that runs `sleep` (by the commands it runs, not its text; refused while a swarm runs), is a wait, and the third wait in a turn ends it. Once a turn ends this way, every later tool call in it is refused; a reply that still has calls Pi ran or refused on its own (malformed arguments, say) aborts the turn. Messages you queued meanwhile are kept: Pi's abort puts them back in the editor, and pi-swarm takes them out again and sends them once the turn has settled.

`post_message` refuses a post over `maxLen`, a second post within `minPostGapS` seconds, or a post past `maxPosts`. It returns a tool error that says what to do, for example `Post not sent: wait 3s; the board allows one post every 5s per member.` `wake` sets who a post wakes: `mention` (the default) wakes the members it @mentions, `thread` also wakes everyone in the thread of the post it replies to (`ref`), and `channel` wakes every member.
