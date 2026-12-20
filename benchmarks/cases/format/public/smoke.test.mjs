import assert from "node:assert/strict";
import test from "node:test";
import { format } from "./format.mjs";

test("format smoke", async () => {
	assert.equal(format("hi"), "hi");
});
