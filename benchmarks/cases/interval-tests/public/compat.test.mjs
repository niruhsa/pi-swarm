import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { contains } from "./interval.mjs";

test("interval-tests compat", async () => {
	assert.equal(contains(0, 5, 5), true);
	const tap = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "boundary.test.mjs"], {
		env: {},
		encoding: "utf8",
		timeout: 3000,
	});
	assert.match(tap, /^# pass 2$/m);
	assert.match(tap, /^# skipped 0$/m);
});
