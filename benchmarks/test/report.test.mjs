import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { atomic } from "../cli.mjs";
import { seal } from "../lib/evaluate.mjs";
import { report } from "../lib/report.mjs";
import { hash } from "../lib/spec.mjs";
import { matrix, sampleRows } from "./data/records.mjs";
import { temporary } from "./data/trusted.mjs";

test("sealed records regenerate byte-identical redacted reports and reject repeats", (t) => {
	const dir = temporary(t),
		m = matrix(["range"], 1),
		{ trials, receipts } = sampleRows(m);
	atomic(join(dir, "manifest.json"), m);
	for (const trial of trials) {
		const folder = join(dir, trial.cell);
		mkdirSync(folder);
		const rows = receipts.filter((r) => r.sample.startsWith(trial.cell));
		atomic(join(folder, "receipts.json"), rows);
		const row = seal({ ...trial, receipts: hash(rows), private: "JUDGE_CANARY" });
		atomic(join(folder, "run.json"), row);
		assert.throws(() => atomic(join(folder, "run.json"), row));
	}
	const read = () => ["md", "json"].map((ext) => readFileSync(join(dir, `report.${ext}`), "utf8"));
	assert.ok(report(dir).pilot);
	const previous = read();
	assert.doesNotMatch(previous.join(""), /JUDGE_CANARY|range\.mjs|\/tmp\/|public-plan/);
	report(dir);
	assert.deepEqual(read(), previous);
});
test("interrupted reservations are outstanding and starts remain in the denominator", (t) => {
	const dir = temporary(t),
		m = matrix(["range"], 1);
	atomic(join(dir, "manifest.json"), m);
	const cell = m.cells[0],
		d = join(dir, cell.id);
	mkdirSync(d);
	writeFileSync(
		join(d, "events.jsonl"),
		'{"event":"approved"}\n{"event":"reserved","attempt":1,"maximum":1.2}\n{"event":',
	);
	const r = report(dir).arms[cell.arm];
	assert.equal(r.outstandingUsd, 1.2);
	assert.equal(r.success.value, 0);
	assert.equal(r.incomplete, 1);
});
