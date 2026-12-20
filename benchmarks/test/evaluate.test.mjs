import assert from "node:assert/strict";
import { test } from "node:test";
import { assertions, controls, evaluate, tap } from "../lib/evaluate.mjs";
import { loadFixture } from "../lib/fixtures.mjs";
import { temporary, trusted } from "./data/trusted.mjs";

function sample(pack, patch = {}) {
	return { id: "opaque", version: 1, tree: "tree", task: pack.id, files: { ...pack.files, ...pack.good, ...patch } };
}
test("changed protected files and forged scores never reach the driver as verdicts", () => {
	const { pack } = loadFixture("range");
	let calls = 0;
	const spoof = () => {
		calls++;
		return { status: 0, stderr: "", stdout: '{"status":"pass"}' };
	};
	assert.ok(evaluate(sample(pack, { "smoke.test.mjs": "pass" }), pack, spoof).every((r) => r.status === "fail"));
	assert.equal(calls, 0);
	assert.ok(evaluate(sample(pack), pack, spoof).every((r) => r.status === "fail"));
});
test("retry only infrastructure failures on identical input", () => {
	const { pack } = loadFixture("range");
	let count = 0,
		previous;
	const rows = evaluate(
		sample(pack),
		pack,
		(cmd) => {
			if (count++ % 2 === 0) {
				previous = structuredClone(cmd);
				return { infra: true };
			}
			assert.deepEqual(previous, cmd);
			return { error: "ETIMEDOUT" };
		},
		1,
	);
	assert.equal(count, 2 * rows.length);
	assert.ok(rows.every((r) => r.status === "fail"));
	assert.ok(evaluate(sample(pack), pack, () => ({ infra: true }), 1).every((r) => r.status === "infra_error"));
});
test("mutants require actual assertions, never crashes, skips, or missing tests", () => {
	const { pack } = loadFixture("interval-tests");
	const src = pack.good["boundary.test.mjs"];
	assert.ok(assertions(src));
	for (const s of [
		"",
		src.replace("assert.equal", "console.log"),
		src.replace("test(", "test.skip("),
		`${src}process.exit(1)`,
	])
		assert.ok(!assertions(s));
	assert.ok(!tap({ status: 1, stdout: "TAP version 13\nnot ok 1 - lower\n", stderr: "" }, ["lower", "upper"], "lower"));
	const seen = [];
	const rows = evaluate(sample(pack), pack, ({ files }) => {
		seen.push(files);
		return { status: 1, stdout: "", stderr: "crash" };
	});
	assert.ok(rows.every((r) => r.status === "fail"));
	assert.ok(seen.slice(0, 3).every((f) => Object.keys(f).length === 2));
});
test("quarantine a flaky baseline", (t) => {
	const f = loadFixture("range");
	const run = trusted(temporary(t));
	let seen = false;
	assert.throws(
		() =>
			controls(f, (cmd) => {
				if (cmd.args.includes("smoke.test.mjs")) {
					if (seen) return { error: "timeout" };
					seen = true;
				}
				return run(cmd);
			}),
		/unstable/,
	);
});
