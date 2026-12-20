import assert from "node:assert/strict";
import test from "node:test";
import { length } from "./range.mjs";

test("range smoke", async () => {
	assert.equal(length(2, 4), 3);
});
