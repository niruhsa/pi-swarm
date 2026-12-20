import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { publicBundle } from "../lib/arms.mjs";
import { boundary, collect, pin, taskFacts } from "../lib/collect.mjs";
import { buildBase, git, loadFixture, ref } from "../lib/fixtures.mjs";
import { route } from "../lib/sandbox.mjs";
import { profile, suite, temporary } from "./data/trusted.mjs";

function repo(t) {
	const dir = temporary(t);
	const f = loadFixture("range"),
		base = buildBase(dir, f.files);
	function commit(body) {
		writeFileSync(join(dir, "range.mjs"), body);
		git(dir, "commit", "-qam", "fixture");
		return ref(dir, "HEAD");
	}
	const first = commit(f.pack.bad["range.mjs"]),
		final = commit(f.pack.good["range.mjs"]);
	return { dir, first, final, task: f.task, base };
}
test("solo uses frozen committed HEAD and preserves a distinct first pass", (t) => {
	const r = repo(t);
	writeFileSync(join(r.dir, "range.mjs"), "dirty");
	const result = collect({ decision: "COMPLETE", firstHead: r.first }, r.dir, r);
	assert.equal(result.final.commit, r.final);
	assert.equal(result.first.commit, r.first);
	assert.ok(result.claim && result.samples.length === 2);
	assert.ok(!result.samples[0].files["range.mjs"].includes("dirty"));
	assert.throws(() => pin(r.dir, r.base.commit, r.base.commit, r.task));
	symlinkSync("range.mjs", join(r.dir, "link.mjs"));
	git(r.dir, "add", "link.mjs");
	git(r.dir, "commit", "-qm", "link");
	assert.throws(() => pin(r.dir, r.base.commit, ref(r.dir, "HEAD"), r.task), /unsafe/);
});
test("review boundaries retain stale first nominations, never substitute a repair", () => {
	const a = "a".repeat(40),
		b = "b".repeat(40);
	const r = {
		runId: "run",
		review: {
			nominations: [{ stale: "new", revision: { kind: "git", commit: a } }, { revision: { kind: "git", commit: b } }],
		},
	};
	const events = [
		{ event: "terminal" },
		{ event: "start", revision: { kind: "git", commit: b }, runId: "run", startedAt: "2021" },
	];
	assert.equal(boundary("review", r, events).commit, a);
	assert.equal(boundary("current", r, events).commit, b);
	assert.equal(boundary("evidence", r, events, "2020"), null);
	r.review.nominations[0] = {};
	assert.equal(boundary("combined", r, events), null);
});
test("unique swarm branch, starting SHA and completion revision must agree", (t) => {
	const r = repo(t),
		{ dir, first, final, task, base } = r;
	const runId = "range-20261212-120000-abc1",
		branch = `swarm/${runId}/main`;
	git(dir, "branch", branch, final);
	git(dir, "switch", "--detach", first);
	const folder = join(dir, ".pi/swarms", runId);
	mkdirSync(folder, { recursive: true });
	const { plan } = publicBundle(task, "current");
	const model = {
		model: profile.id,
		provider: profile.provider,
		route,
		exposure: "local",
		priceKnown: true,
		price: profile.prices,
		contextWindow: profile.context,
		maxOutputTokens: profile.output,
	};
	const members = [
		{
			id: "coordinator",
			role: "coordinator",
			workspace: "session",
			brief: "Coordinates delivery, uses controller completion and reports remaining gaps.",
		},
		...plan.members,
		{
			id: "monitor",
			role: "monitor",
			workspace: "none",
			brief: "Rule-based checks for stalls and missed wakes; no model calls.",
		},
	].map((m) => ({ ...m, workspace: { kind: m.workspace } }));
	const { usd: budgetUsd, maxActiveTurns } = suite.limits;
	writeFileSync(
		join(folder, "plan.json"),
		JSON.stringify({
			...plan,
			runId,
			branch,
			commit: base.commit,
			model,
			models: { coordinator: model, worker: model, verifier: model },
			members,
			policy: { budgetUsd, maxActiveTurns },
			budgetUsd,
		}),
	);
	const revision = { kind: "git", commit: final };
	const result = {
		runId,
		swarm: task.id,
		branch: { name: branch, commit: final },
		commit: base.commit,
		model: profile.id,
		provider: profile.provider,
		completion: { status: "complete-with-waivers", revision },
		outcome: "done",
	};
	const inspect = () => {
		writeFileSync(join(folder, "results.json"), JSON.stringify(result));
		return collect({}, dir, { ...r, plan, profile, arm: "current", limits: suite.limits });
	};
	assert.equal(inspect().final.commit, final);
	assert.ok(inspect().waived);
	result.completion.status = "incomplete";
	assert.ok(!inspect().claim);
	result.branch.name = "main";
	assert.ok(!inspect().final);
	result.branch.name = branch;
	revision.commit = first;
	assert.ok(!inspect().final);
	writeFileSync(join(folder, "results.json"), "{");
	assert.ok(collect({}, dir, { ...r, plan, profile, limits: suite.limits }).mismatch);
});
test("rework and landed parent diffs include withdrawn submissions once", () => {
	const task = loadFixture("format").task;
	const sub = (actor, c) => ({ actor, contributions: [{ status: "delivered", value: c.repeat(40) }] });
	const rows = [
		{
			id: "T-1",
			truncated: 1,
			history: [
				{ state: "review", version: 1 },
				{ state: "changes_requested", version: 2, submission: sub("impl", "a") },
				{ state: "changes_requested", version: 2 },
			],
			submission: sub("impl", "a"),
		},
		{ id: "T-2", history: [{ state: "verified", version: 1 }], submission: sub("cli", "b") },
	];
	const r = taskFacts(rows, task, (c) => [c[0], "shared"]);
	assert.equal(r.rework, 1);
	assert.equal(r.reopened, 1);
	assert.equal(r.paths, 3);
	assert.equal(r.overlap, 1);
	assert.ok(r.incomplete);
});
