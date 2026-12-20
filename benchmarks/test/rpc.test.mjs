import assert from "node:assert/strict";
import { test } from "node:test";
import { publicBundle } from "../lib/arms.mjs";
import { reconcile } from "../lib/gateway.mjs";
import { approval, card, lines, startOption } from "../lib/pi-rpc.mjs";
import { decision } from "../lib/run.mjs";
import { scripted } from "./data/scripted.mjs";
import { example, profile, suite } from "./data/trusted.mjs";
import { replay } from "./data/turns.mjs";

test("timeouts close without settlement and scripted help is released only once", async () => {
	const timeout = await replay([]);
	assert.ok(timeout.stopped);
	assert.equal(timeout.trial.reason, "timeout");
	assert.equal(timeout.commands.at(-1).type, "abort");
	const again = await replay(["NEEDS_INPUT ties", "NEEDS_INPUT ties"]);
	assert.deepEqual(again.trial.help, [{ key: "ties", scripted: true }]);
	assert.equal(again.trial.reason, "blocked");
	assert.equal(again.commands.filter((c) => c.message === "Either policy").length, 1);
	const done = await replay(["NEEDS_INPUT ties", "COMPLETE"]);
	assert.equal(done.trial.firstHead, "1".repeat(40));
	assert.equal(done.trial.decision, "COMPLETE");
});

test("RPC fragments and bounded lines", () => {
	const read = [],
		input = lines((row) => read.push(row), 32);
	input('{"id":');
	input("1}\n{}\n");
	assert.deepEqual(read, [{ id: 1 }, {}]);
	assert.throws(() => input("x".repeat(33)));
	assert.equal(decision("looks COMPLETE"), null);
	assert.equal(decision("ok\nCOMPLETE"), "COMPLETE");
});
test("exact saved approval once and no external consent", (t) => {
	const b = { ...publicBundle(example(t).task, "combined"), limits: suite.limits, profile };
	const accept = approval(b);
	const req = { id: "x", title: card(b), method: "select", options: [startOption(b.plan)] };
	assert.equal(accept(req).value, req.options[0]);
	assert.throws(() => accept(req));
	assert.throws(() => approval(b)({ ...req, title: req.title.replace(profile.id, "fallback") }));
	assert.throws(() => approval(b)({ ...req, method: "confirm", title: "Allow external swarm run?" }));
});
for (const arm of suite.arms)
	test(`real Pi offline scripted ${arm}`, { timeout: 60000 }, async (t) => {
		const { trial, calls, events, artifacts, canary } = await scripted(
			t,
			arm,
			arm === "review" ? "format" : arm === "evidence" ? "interval-tests" : "range",
		);
		assert.ok(!JSON.stringify(calls).includes(canary));
		assert.equal(trial.reason, "blocked", JSON.stringify([trial.error, trial.stderr, events.slice(-8)]));
		assert.ok(calls.length);
		assert.ok(trial.times.approval <= trial.times.settlement);
		assert.equal(trial.spend.attempts, calls.length);
		if (arm !== "single") {
			assert.equal(artifacts["results.json"].runId, artifacts["plan.json"].runId);
			assert.ok(trial.settledDigest);
		}
		assert.equal(reconcile(trial.spend, artifacts["results.json"], trial.stats, trial.usage).incomplete, false);
	});
