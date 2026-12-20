import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { controls } from "../lib/evaluate.mjs";
import { buildBase, git, recreate } from "../lib/fixtures.mjs";
import { suite, temporary, trusted } from "./data/trusted.mjs";

for (const id of suite.cases)
	test(`stable public Git base and sound controls for ${id}`, (t) => {
		const dir = temporary(t);
		const f = recreate(id, dir);
		const repo = join(dir, "public");
		assert.deepEqual(buildBase(repo, f.files), f.base);
		assert.deepEqual(git(repo, "ls-files").toString().trim().split("\n"), [...f.task.files].sort());
		assert.equal(git(repo, "remote").length, 0);
		assert.equal(git(repo, "rev-list", "--all", "--count").toString().trim(), "1");
		const baseline = controls(f, trusted(dir));
		assert.ok(baseline["replay-smoke"]);
	});
