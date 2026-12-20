import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { contains } from "./interval.mjs";

test("interval-tests behavior", async () => {
	assert.equal(contains(-2, 1, -2), true);
	const source = readFileSync("boundary.test.mjs", "utf8");
	assert.match(source, /test\s*\(\s*["']lower["']/);
	assert.match(source, /test\s*\(\s*["']upper["']/);
});
