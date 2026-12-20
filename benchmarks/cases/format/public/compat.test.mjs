import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

test("format compat", async () => {
	assert.equal(execFileSync(process.execPath, ["cli.mjs", "hi"], { encoding: "utf8" }), "hi\n");
});
