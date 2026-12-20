import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "../lib/metrics.mjs";
import { matrix, sampleRows } from "./data/records.mjs";

test("four starts, two claims, one false, two successes, one first pass and $12", () => {
	const m = matrix(["range"], 4),
		cells = m.cells.filter((c) => c.arm === "single");
	const { trials, receipts } = sampleRows(m, cells);
	const a = summarize(m, trials, receipts).arms.single;
	assert.equal(a.success.value, 0.5);
	assert.equal(a.falseCompletion.value, 0.5);
	assert.equal(a.first.value, 0.25);
	assert.equal(a.intervention.value, 0.25);
	assert.equal(a.totalUsd, 12);
	assert.equal(a.perSuccess, 6);
	assert.equal(a.coverage.value, 0.75);
	assert.equal(a.recovered, 1);
	assert.equal(a.unclaimed, 1);
	assert.equal(a.crossTab.claimed.fail, 1);
	assert.throws(() => summarize(m, [...trials, trials[0]], receipts));
});
test("duplicates, unresolved claims, absent deliveries and incomplete spend", () => {
	const m = matrix(["range"], 4);
	const { trials, receipts } = sampleRows(
		m,
		m.cells.filter((c) => c.arm === "current"),
	);
	receipts.push(receipts.find((r) => r.sample === trials[0].final.id));
	trials[1].final = null;
	trials[2].spend.incomplete = true;
	trials[3].approved = false;
	const r = summarize(m, trials, receipts),
		a = r.arms.current;
	assert.equal(a.declined, 1);
	assert.equal(a.missing, 1);
	assert.equal(a.unknown, 1);
	assert.equal(a.falseCompletion.value, 0.5);
	assert.equal(a.falseUpper.value, 1);
	assert.equal(a.perSuccess, null);
	assert.equal(r.arms.single.falseCompletion.value, null);
	assert.equal(r.arms.single.perSuccess, null);
	assert.equal(a.missingPairs, 2);
	assert.ok(r.partial && r.incomplete);
});
test("regressions use passing base pairs and task-cluster pairs reject drift", () => {
	const m = matrix(["range", "recent"], 3),
		{ trials, receipts } = sampleRows(m);
	const c = m.cells[1];
	const check = m.tasks[c.task].checks[0];
	check.protected = true;
	m.tasks[c.task].baseline[check.id] = true;
	const report = summarize(m, trials, receipts);
	assert.ok(Object.values(report.arms).some((r) => r.regression.n > 0));
	assert.ok(report.comparisons.every((r) => r.pairs === 6 && r.interval.length === 2));
	trials[0].input = "drift";
	assert.ok(summarize(m, trials, receipts).comparisons.every((r) => r.pairs === 5));
	m.tasks[c.task].baseline[check.id] = false;
	assert.ok(Object.values(summarize(m, trials, receipts).arms).every((r) => r.regression.n === 0));
});
