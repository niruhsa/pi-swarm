import assert from "node:assert/strict";
import test from "node:test";
import { label } from "./labels.mjs";

test("normalize smoke", async () => {
	assert.equal(label(" A   B "), "a-b");
});
