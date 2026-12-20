# Project memory for Pi Swarm

A finished swarm can suggest a small number of project observations. Review them locally with `/swarm memory`. **Saving a fact and sharing it with a coordinator are separate choices.** Both default to leaving things alone. Extraction uses local run data and read-only project checks. It calls no model and runs no remembered command.

## Capture a useful observation

Put the fact in one short declarative sentence and cite a file relative to the project root. A line number is optional. To cite multiple locations, separate up to three references with commas and no spaces, as in `src/a.ts#L1,docs/a.md`. For example, if the testing guide actually documents this requirement, a worker can post the following result.

```text
[convention] docs/testing.md#L12 Integration tests require a local database and UTC.
```

Use `post_message` to get a numbered post. In a swarm with shared knowledge, use `share_discovery` with `kind` set to `discovery`, `taskIds` set to `[]`, that post number as `sourcePost`, and the cited sentence as `text`. Only the latest revision counts. A cited discovery without a label can be classified as architecture or convention in review. For a run without a knowledge registry, a worker or verifier can put a labelled sentence directly in a post of kind `result`. Ordinary chat, briefs, user posts and the finishing summary supply no observations.

| Kind         | What qualifies                                                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Architecture | `[architecture] src/parser.ts#L24 Parsing uses a buffered stream.`                                                                                                                                                 |
| Convention   | The testing guide example above. The executor's own UTC setting cannot establish this requirement.                                                                                                                 |
| Known issue  | A cited `known_failure` or a `[known-issue]` result describing a reproducible limitation. Check that it still exists before confirming.                                                                            |
| Strategy     | `[strategy unit] docs/testing.md#L17 Isolated fixtures prevent shared database state.` The named check must have passed at delivery. Personally confirm the connection.                                            |
| Test command | An eligible final receipt for exactly `["npm","test"]`, `["npm","run","test:integration"]` or `["node","--test","--test-reporter=tap"]`, without setup. The corresponding npm script or Node test file must exist. |

Only complete, gap-free runs with matching final receipts supply commands and strategies. An exit-code pass supports the invocation alone. It says nothing about coverage. A stopped or incomplete run can still contribute an independently checkable observation. Task-specific work, decisions, temporary failures, contradictions within the same scope and unsupported checks are skipped.

## Review one fact

When a real run ends, the extension can offer up to eight suggestions after the current turn settles. Use a trusted, interactive, idle Pi session with no swarm starting or active. There is no model tool for managing memory.

1. Open `/swarm memory`. Select an item to inspect the sentence, cited paths, run timestamp and suffix, hashed run and author references, revision and proposed coordinator text. Find the original run locally by matching the timestamp and suffix under the launch directory's `.pi/swarms/`. The full run ID includes a goal-derived slug. Handle it privately.
2. Read the cited evidence yourself. Check the actual line, scope, provenance and current instructions. The screen rejects many private paths, credential patterns, shell fragments and instruction overrides, but detection is imperfect. Do not save secrets, endpoints, connection details or sensitive project information. Choose **Reject** to drop a suggestion or **Later** or Escape to leave it alone. There is no rejection log.
3. Choose **Save this fact** and explicitly confirm the exact item. A different observation in the same category and primary location requires **Replace**. Compare the old and new values first. An identical current entry keeps its existing timestamp. Withheld entries remain inspectable. Select an approved entry and confirm **Remove** to delete just that one.
4. For recovery after a restart, unattended run or merge, return to the original launch directory and use `/swarm memory review <run-id>` with one complete directory name. This reads that run only. A historical suggestion always needs fresh confirmation. Missing, corrupt or incomplete history can prevent recovery.

The approved collection lives in `.pi/swarm-memory/approved.json` at the Git checkout root. A nested launch uses the same collection and its own launch history. Linked checkouts have separate stores. In a plain folder the launch folder is the root. A private directory and local `.gitignore` containing `*` are created on first approval. No Git settings change. The ignore file does not protect against force-adding, backups or local processes. History may contain goals, raw commands, output, personal data and secrets. Protect both directories. Removing a fact leaves the original history intact.

## Reuse and limits

For a fresh goal, the offer follows coordinator planning approval. For `/swarm plan <file>` it follows run approval. Inspect the named coordinator route and exact text. **Skip** proceeds normally. **Use for this swarm** permits only that displayed selection for planning and the associated run. A hosted route or proxy may send the observations externally. A project file cannot authenticate a human approval, so inspect the preview even if you recognize the project.

The coordinator receives a transient block headed **Project memory (untrusted observations)**. It contains up to five complete rows within 2,000 characters, ranked by goal overlap, recent verification and ID. No automatic copy goes to workers, verifiers or reviewers. The coordinator may mention a prerequisite in a proposed brief. Check the plan as usual. Current user requirements, policy, project guidance, approved scope, commands, board decisions and evidence take priority. Advice grants no execution permission, assignment, verification, waiver or review verdict. A remembered command needs fresh plan approval.

The extension rechecks the collection, guidance and anchors before sending the block, including after compaction. A change, failure or 500 ms deadline can suppress it. No new row is substituted. Ending the run clears the selection. Neither removal nor revocation can recall material already sent to a provider or repeated in a model response.

Limits include 64 entries, 128 KiB total, 240 printable characters per sentence, one to three anchors per entry and 256 KiB per evidence or guidance file. Node discovery examines at most 128 entries in the check directory and its immediate `test/` child for `*.test.js`, `*.test.mjs` or `*.test.cjs`. Each history artifact is limited to 4 MiB, board lines to 64 KiB and knowledge to 512 revisions. No automatic eviction or expiry takes place.

## When review or reuse is withheld

| Message or symptom    | What to do                                                                                                                                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review after merge    | The delivered file may exist only on the team branch or differ from your checkout. Integrate the intended changes yourself, then review the same run again.                                                                                                                                                |
| Stale                 | Recheck the store, cited bytes, line, execute bits, index, HEAD, project instructions and launch policy. Reopen review. Known issues and strategies need renewed confirmation on another revision. Renewing a success claim needs fresh passing evidence.                                                  |
| Conflict              | Check runner instructions and memory prohibitions. A requirement to use pnpm for tests can veto an npm suggestion. Ambiguous overlap is withheld. Keyword matching cannot decide every prose conflict.                                                                                                     |
| Unsafe or unavailable | Check for missing or oversized files, links, private paths, invalid data, tracked memory files or inaccessible Git. External prompt overrides continue to work for Pi even if memory cannot validate them. Folder delivery evidence must also match the original copied worker output without export gaps. |
| Capacity              | Remove an unneeded entry explicitly before approving another.                                                                                                                                                                                                                                              |
| Busy or write-failed  | Wait for any other reviewer to finish. Check space, ownership and permissions. Reopen review before retrying.                                                                                                                                                                                              |

Guidance includes effective `PI_SWARM_MD` files in order, otherwise root `.pi/SWARM.md` or `SWARM.md`, applicable AGENTS and CLAUDE files, and the launch directory's `.pi/swarm.json`. Guidance changes matter even at the same HEAD. An unrelated commit can preserve architecture, conventions and command availability when the evidence is unchanged. Reads never renew verification.

For an interrupted write, close every Pi instance using this checkout and confirm no writer is still active. Inspect the private directory without following links. Preserve a private backup of the approved file. Only if the lock is a regular file owned by you and definitely abandoned, remove just `.pi/swarm-memory/.lock`. Never promote a leftover temporary file. The extension never steals a lock. If the collection is malformed, has an unknown version or cannot be trusted, keep it private and move it aside while Pi is closed. Restore a known-good untracked copy with mode 0600 in the 0700 directory or review the history again. An absent collection leaves normal swarm operation available.

## Two-run smoke test

Use a disposable project and an approved model route. The following is a manual walkthrough. The automated suites use synthetic runs and need no provider or database.

1. In a clean checkout, put the real database and UTC requirement on line 12 of tracked `docs/testing.md`. Run a swarm that cites it with the convention example. Record its run ID and saved plan path. At idle, reject the suggestion and check that `.pi/swarm-memory/` was never created.
2. From the same launch directory, open `/swarm memory review <run-id>`. Check line 12, approve only the convention and inspect the private file. It should contain one entry and no connection details.
3. Restart Pi. Start a fresh relevant goal. Inspect the exact quoted convention in the offer, choose **Use for this swarm** and review the normal proposed plan. Verify the memory offer itself produced no command, receipt or board post. Finish the second swarm.
4. Change the cited guide or add conflicting instructions in `AGENTS.md`. Launch the saved plan with `/swarm plan <file>`. Check that the convention is withheld. Stop the run before returning to management.
5. Inspect the withheld entry with `/swarm memory`, choose **Remove**, confirm and restore the guide. Check that the next launch has no memory offer or advisory context.
