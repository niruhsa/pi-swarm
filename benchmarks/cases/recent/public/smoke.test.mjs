import assert from "node:assert/strict";
import test from "node:test";
import { recent } from "./recent.mjs";

test("recent smoke", async () => {
	assert.deepEqual(recent([], 2), []);
});
