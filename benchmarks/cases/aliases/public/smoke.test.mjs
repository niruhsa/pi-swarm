import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const run = (...args) => spawnSync(process.execPath, ["cli.mjs", ...args], { encoding: "utf8" });
test("aliases smoke", async () => {
	assert.equal(JSON.parse(run("--verbose").stdout).verbose, true);
});
