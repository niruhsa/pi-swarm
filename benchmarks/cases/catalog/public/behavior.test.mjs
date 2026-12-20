import assert from "node:assert/strict";
import test from "node:test";
import { catalog } from "./catalog.mjs";

test("catalog behavior", async () => {
	assert.deepEqual(await catalog(async (c) => (c ? { items: [2] } : { items: [1], next: "b" })), [1, 2]);
});
