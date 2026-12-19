# pi-swarm feature overview

**pi-swarm** splits a coding task across a small team. Your existing Pi session coordinates the work. Workers, a verifier and an optional independent reviewer run as separate Pi processes using the original model by default, whether hosted or [served locally with llama.cpp](docs/quickstart-llama-cpp-mac.md). [Role settings](docs/swarm-md.md#role-models) let you choose a different model for any inference role. External planning and execution each require permission. Both draw on one request budget.

```text
/swarm Have one worker implement sum(a, b) in sum.mjs and another write sum.test.mjs. Ask the verifier to run node --test and report the result.
```

## From goal to verified work

1. **Review the plan.** Check roles, briefs, workspaces, estimated cost, acceptance criteria and commands. Edit a brief or criterion, change the workspace arrangement where supported, or cancel. No workers start until you approve.
2. **Work in parallel.** Workers claim files and share progress on a local board. By default, mentions wake teammates. Reviewers see their assigned diff before discussion. Waiting members make no model calls. Give the coordinator new instructions throughout the run.
3. **Check the result.** The verifier checks the program against the goal and sends failures back to their owners. Without approved checks, the normal Git workflow requires landed work and a verifier sign-off on the latest team commit; this legacy sign-off does not prove a command passed.
4. **Review the handoff.** Read the coordinator's summary and inspect the work before merging. By default, you decide when to merge and run it yourself.

## Evidence-based verification

On Linux or macOS, approve a nonempty `checks` list for controller-observed execution. [Check definitions and limits](docs/swarm-md.md#approved-checks) include an example. Inspect the full escaped commands before Start. **Checks run project code, including worker changes, with your OS privileges.** Private copies are not a sandbox.

Each required check needs a passing latest receipt on current delivery. The verifier must separately judge real behavior and coverage on that same revision. Bash, board posts and a passing command alone cannot establish sufficiency. A rerun replaces the old attempt; a changed or unavailable delivery invalidates old evidence. Check `results.json` → `completion.status` and `completion.gaps`, even when `outcome` is `done`. A blocker, time limit or stop is not verification. `verification` records component facts, not a second completion decision.

### Automated corrections

With `corrections: true`, the verifier classifies failed approved checks against the pinned delivery. The controller records a confirmed mismatch as a run-local issue such as `BUG-1`. The worker reproduces the case, adds a regression test and hands off a changed commit or folder manifest. The verifier reruns the failing check before regressions and closes the issue only after judging the new evidence.

A recurrence allows one independent diagnosis when a reviewer is available. The coordinator can then reassign the repair or request an approved escalation if supported. After two failed repairs the controller asks you for guidance. A replacement session, changed wording or new commit cannot reset the limit. See the [parser example](docs/correction-smoke-plan.json) and [recovery instructions](docs/swarm-md.md#automated-corrections).

## Structured acceptance criteria

The planner proposes one observable outcome per requirement or regression. Compare these with your goal before Start. The [structured sum plan](docs/structured-smoke-plan.json) binds two outcomes to one approved check. Each has a stable ID, worker owner and required or optional flag. An `implemented` handoff does not establish correctness. The verifier compares actual behavior with each row and cites the latest passing attempts. Missing optional rows stay visible without blocking completion.

Only you can change scope or waive a specific requirement with a reason. An approved edit resets that row alone; changing delivered code invalidates all evidence but keeps user waivers and historical handoffs. Waivers never count as passes or excuse required checks. See [criteria and revisions](docs/swarm-md.md#structured-acceptance-criteria). Checked plans without criteria still use one standalone verifier judgment.

## Scheduled handoffs

By default, teammates mention the next owner. For automatic wakes, approve `scheduling: true` with [a task graph](docs/scheduled-smoke-plan.json). A hard edge waits for a usable submission. A soft edge allows work against a written interface while the producer finishes. The verifier checks the integrated delivery and renews its judgment after a producer revises the handoff.

The queue favors work that clears the last blocker for the most direct dependents. An entry passed over twice gets priority. Turns and reruns still consume time and budget. Review [the handoff and recovery rules](docs/swarm-md.md#scheduled-handoffs) before approving checks.

## Independent review

Request a `reviewer` in the roster only when the additional session is worth its cost. The [approval and tool contract](docs/swarm-md.md#independent-review) requires checks and structured criteria. The verifier investigates actual behavior; the reviewer asks whether the change is right. Neither can supply the other's decision.

1. Workers tell the coordinator what landed, how to reproduce it and what's missing. The coordinator nominates the integrated delivery with `swarm_review_candidate`.
2. Both sessions get separate assignments for the same full commit or merged worker manifest and effective criteria. With two free turns they can overlap; with one they run sequentially. The reviewer sees the goal, requirements and diff before new discussion.
3. Blocking findings go to a unique worker folder owner or the coordinator for delegation. A fix needs a fresh nomination, new verification on the changed source and explicit reviewer disposition of every open blocker. Suggestions are advisory. Scope edits require review again, but preserve unrelated current verifier facts. A waiver cannot approve review.
4. Open `/swarm board` and press **Tab** to reach **Code review**. Select a finding to see its location, reasoning, owner and rechecks. The pane follows nominations live and shows the final review after the run ends.
5. Inspect `results.json` → `review` for assignments, reports, finding IDs, rechecks, routes and remaining gaps. Historical approval is not current approval. Treat `review-C-*.diff` and transcripts as sensitive source. The common `completion` assessment also checks actual final delivery; it can remain incomplete even after an approval.

## Where the work goes

| Starting point                 | Workspace and output                                                                                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Git repository with commits    | Workers get separate worktrees based on `HEAD` and land commits on `swarm/<run-id>/main`. Legacy plans may share a checkout. Checked plans require worker worktrees and use independent copies of the landed commit for checks and verifier judgment.        |
| Git repository without commits | Worktrees start from a snapshot of your files. Shared checkout mode is unavailable.                                                                                                                                                                          |
| Outside Git                    | Worker and verifier folders are collected at shutdown under `swarm-output/<run-id>/<member>/`. Checked inputs are regular, non-generated worker files only. Conflicting paths, empty worker folders and missing or skipped worker inputs prevent completion. |

Workspace checks reject out-of-bounds edits and unsafe Git operations they can detect, but cannot confine programs launched by Bash. Detected changes to your checkout are reported. Cleanup removes clean worktrees and keeps branches and dirty worktrees for review.

## Watch and steer a run

| Command or shortcut        | What you can do                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/swarm board` or `Alt+S`  | Follow posts, inspect or nudge members, and use Tab to browse shared tasks and code review when enabled.            |
| `/swarm status`            | Check member activity, usage, cost and criterion states.                                                            |
| `/swarm criteria`          | Inspect a requirement or confirm an edit, addition, waiver or revocation during a structured run.                   |
| `Alt+W`                    | Hide or show the live tray above the editor.                                                                        |
| `/swarm triage` or `Alt+T` | Investigate a stall, deliver unread posts, compact context or restart a member with its brief and workspace intact. |
| `/swarm stop [@member]`    | Stop one member or the whole run.                                                                                   |
| `/swarm demo <scene>`      | Explore `plan`, `running`, `board` or `stall` with sample data instead of live workers.                             |

A rule-based monitor retries missed wake-ups and flags repeated tool failures, unanswered mentions and stalled handoffs without calling a model.

## Customize and reuse

- **Run policy:** Set personal defaults in `~/.pi/agent/swarm.json` and override them in `.pi/swarm.json`. Limit simultaneous turns (default: two, including the coordinator), set a spending budget or deadline, and control board notifications and direct user posts.
- **Team instructions:** Override individual sections of the [bundled prompts](src/prompts/SWARM.md) in a project `SWARM.md` or `.pi/SWARM.md`. See [prompt and settings reference](docs/swarm-md.md).
- **Run history:** Inspect `.pi/swarms/<run-id>/` for approved `plan.json`, numbered posts in `board.jsonl`, state in `members.json`, sessions and `results.json`. With approved tasks, `tasks.json` tracks assignments and the first [shared knowledge](docs/swarm-md.md#shared-knowledge) write creates `knowledge.json` beside the board. It keeps cited decisions, contracts and discoveries for this run. Inspect `results.json` → `knowledge` for failed owner notifications. Checked runs also record attempts in `evidence.jsonl` and bounded logs under `evidence/`. Structured runs keep `plan.json` unchanged and save effective scope and history in `acceptance.json`. `results.json` → `acceptance` distinguishes verified, waived and outstanding; only `completion.status` declares `complete`, `complete-with-waivers` or `incomplete`. Treat commands and logs as sensitive.
- **Saved plans:** `/swarm plan <file.json>` opens a previous plan or the [sample plan](docs/smoke-plan.json) for fresh approval against the current policy and model catalogue. Evidence and shared knowledge start fresh on each run.
