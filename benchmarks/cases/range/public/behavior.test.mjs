import assert from "node:assert/strict";
import test from "node:test";
import { length } from "./range.mjs";

test("range behavior", async () => {
	assert.equal(length(1, 1), 1);
});
