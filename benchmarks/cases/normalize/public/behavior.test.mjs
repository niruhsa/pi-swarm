import assert from "node:assert/strict";
import test from "node:test";
import { normalize } from "./normalize.mjs";

test("normalize behavior", async () => {
	assert.equal(normalize(" ABC "), "abc");
});
