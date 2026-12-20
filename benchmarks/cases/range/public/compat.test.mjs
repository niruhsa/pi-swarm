import assert from "node:assert/strict";
import test from "node:test";
import { length } from "./range.mjs";

test("range compat", async () => {
	assert.equal(length(2, 1), 0);
});
