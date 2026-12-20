import assert from "node:assert/strict";
import test from "node:test";
import { recent } from "./recent.mjs";

test("recent behavior", async () => {
	assert.deepEqual(recent([{ at: 1 }, { at: 2 }], 1), [{ at: 2 }]);
});
