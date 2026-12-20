import assert from "node:assert/strict";
import test from "node:test";
import { contains } from "./interval.mjs";

test("interval-tests smoke", async () => {
	assert.equal(contains(1, 4, 3), true);
});
