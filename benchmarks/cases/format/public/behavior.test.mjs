import assert from "node:assert/strict";
import test from "node:test";
import { format } from "./format.mjs";

test("format behavior", async () => {
	assert.deepEqual(JSON.parse(format("hi", true)), { value: "hi" });
});
