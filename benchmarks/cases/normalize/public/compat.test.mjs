import assert from "node:assert/strict";
import test from "node:test";
import { key } from "./keys.mjs";

test("normalize compat", async () => {
	assert.equal(key(" A B "), "key:a-b");
});
