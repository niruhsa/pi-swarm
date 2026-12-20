import assert from "node:assert/strict";
import test from "node:test";
import { catalog } from "./catalog.mjs";

test("catalog smoke", async () => {
	assert.deepEqual(await catalog(async () => ({ items: [1] })), [1]);
});
