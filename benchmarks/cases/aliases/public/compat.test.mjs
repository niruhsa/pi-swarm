import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const run = (...args) => spawnSync(process.execPath, ["cli.mjs", ...args], { encoding: "utf8" });
test("aliases compat", async () => {
	assert.deepEqual(JSON.parse(run("--", "-v").stdout).files, ["-v"]);
});
