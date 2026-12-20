import assert from "node:assert/strict";
import test from "node:test";
import { recent } from "./recent.mjs";

test("recent compat", async () => {
	assert.deepEqual(recent([{ at: 3 }], 0), []);
});
