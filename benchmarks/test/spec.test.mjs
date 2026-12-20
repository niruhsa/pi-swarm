import assert from "node:assert/strict";
import { test } from "node:test";
import { freeze, main } from "../cli.mjs";
import { loadFixture } from "../lib/fixtures.mjs";
import { approval, card, startOption } from "../lib/pi-rpc.mjs";
import { hash, parse, validateModel, validateSuite, validateTask } from "../lib/spec.mjs";
import { matrix } from "./data/records.mjs";
import { temporary, trusted } from "./data/trusted.mjs";

test("pilot preparation freezes controls and digests without credentials", async (t) => {
	const dir = temporary(t),
		pilot = { ...suite, cases: ["range"], repeats: 1 };
	const runtime = { agent: "test", evaluator: "test" };
	const { manifest } = freeze(pilot, profile, dir, runtime, trusted(dir));
	const again = freeze(pilot, profile, dir, runtime, undefined, manifest).manifest;
	assert.equal(manifest.digest, again.digest);
	assert.notEqual(
		freeze(pilot, profile, dir, { ...runtime, agent: "drift" }, undefined, manifest).manifest.digest,
		manifest.digest,
	);
	assert.equal(manifest.cells.length, 5);
	await assert.rejects(main(["prepare", "--live"]), /Unknown option/);
	await assert.rejects(main(["run", "--out", dir]), /outside the repository/);
});

import { profile, suite } from "./data/trusted.mjs";

test("all 105 cells, fixed assignments, evidence and reviewer are orthogonal", () => {
	const m = matrix();
	assert.equal(m.cells.length, 105);
	assert.equal(hash(matrix()), hash(m));
	assert.equal(new Set(m.cells.map((c) => c.block)).size, 21);
	for (const group of Map.groupBy(m.cells, (c) => c.block).values()) {
		assert.equal(new Set(group.map((c) => c.arm)).size, 5);
		assert.equal(new Set(group.map((c) => c.seed)).size, 1);
	}
	for (const { task, bundles } of Object.values(m.tasks)) {
		const cells = m.cells.filter((c) => c.task === task.id);
		assert.equal(new Set(cells.map((c) => c.seed)).size, 3);
		assert.notEqual(cells[0].arm, cells[5].arm);
		assert.ok(bundles.single.prompt.includes(task.goal));
		for (const arm of suite.arms.slice(1)) {
			const plan = bundles[arm].plan;
			const bundle = { plan, profile, limits: suite.limits };
			const choice = startOption(plan);
			assert.equal(approval(bundle)({ method: "select", id: 1, title: card(bundle), options: [choice] }).value, choice);
			assert.equal(plan.members.filter((m) => m.role === "verifier").length, 1);
			assert.deepEqual(plan.tasks, task.tasks);
			assert.equal(plan.scheduling, false);
			assert.equal(plan.corrections, false);
			assert.deepEqual(
				plan.members.filter((m) => m.role !== "reviewer"),
				bundles.current.plan.members,
			);
			assert.ok(task.checks.every((c) => plan.goal.includes(c.argv.join(" "))));
		}
		assert.deepEqual(bundles.review.plan.checks, bundles.current.plan.checks);
		assert.deepEqual(bundles.combined.plan.criteria, bundles.evidence.plan.criteria);
		assert.deepEqual(bundles.review.plan.members, bundles.combined.plan.members);
		assert.equal(bundles.current.plan.checks.length, 1);
		assert.equal(bundles.evidence.plan.checks.length, 3);
	}
	assert.equal(m.tasks.format.task.workers.length, 2);
	assert.equal(matrix(["range"], 1).cells.length, 5);
});
test("strict schemas reject aliases, duplicate keys, bad routes, traversal and unbounded runs", () => {
	assert.throws(() => parse('{"x":1,"\\u0078":2}'));
	for (const patch of [
		{ id: "latest" },
		{ credentials: "x" },
		{ origin: "https://x.com/v1" },
		{ thinking: "high" },
		{ prices: { ...profile.prices, input: 0, output: 0 } },
		{ context: 0 },
	])
		assert.throws(() => validateModel({ ...profile, ...patch }));
	for (const patch of [{ tokens: 0 }, { campaignUsd: 1 }, { usd: undefined }, { requests: -1 }])
		assert.throws(() => validateSuite({ ...suite, limits: { ...suite.limits, ...patch } }));
	for (const mutate of [
		(t) => t.criteria.splice(0),
		(t) => t.checks.splice(0),
		(t) => t.files.push("../judge.mjs"),
		(t) => t.tasks[0].criteria.push("AC-5"),
		(t) => (t.workers[0].id = "reviewer"),
		(t) => (t.checks[1].argv[0] = "bash"),
		(t) => t.criteria[0].evidence.splice(1),
		(t) => t.criteria.push(t.criteria[0]),
		(t) => (t.notes = "no"),
	]) {
		const { task } = loadFixture("range");
		mutate(task);
		assert.throws(() => validateTask(task));
	}
});
