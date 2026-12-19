import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CorrectionRegistry, type Defect, type Issue, reruns } from "../src/controller/corrections.ts";
import type { Receipt } from "../src/controller/verification.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function registry() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-bug-"));
	dirs.push(dir);
	return { book: new CorrectionRegistry(dir), file: join(dir, "corrections.json") };
}
const binding = { criterionId: "AC-2", criterionRevision: 1 };
function failure(n: number) {
	const receipt = {
		attemptId: `E-${n}`,
		checkId: "test",
		actor: "verifier",
		generation: n,
		stage: "check",
		status: "failed",
		revision: { kind: "git", token: String(n), commit: String(n), epoch: n },
		bindings: [binding, { ...binding, criterionId: "AC-1" }],
	} as Receipt;
	const defect: Defect = {
		reportedBy: receipt.actor,
		failureId: receipt.attemptId,
		failedAt: receipt.revision,
		checkId: "test",
		binding,
		owner: `worker-${n}`,
		severity: "high",
		expected: "5",
		actual: String(n),
		reproduction: "test",
	};
	return { receipt, defect };
}
it("corrections retain one budget across evidence and wording", () => {
	const { book, file } = registry();
	const a = failure(1),
		b = failure(2);
	book.observe(a.receipt);
	const issue = book.confirm(a.defect);
	book.update(issue.id, issue.version, (i) => {
		i.stage = "repair";
		i.repairs = 1;
	});
	expect(() => book.update(issue.id, issue.version, () => {})).toThrow(/version/);
	book.observe(b.receipt);
	book.confirm(b.defect);
	const state = book.snapshot();
	book.confirm({ ...b.defect, actual: "different" });
	expect(book.snapshot()).toEqual(state);
	expect(state.issues).toMatchObject([{ id: "BUG-1", repairs: 1 }]);
	expect(() => book.classify("E-2", "environment", "service", binding)).toThrow();
	expect(() => book.confirm({ ...b.defect, binding: undefined })).toThrow();
	renameSync(file, `${file}.old`);
	mkdirSync(file);
	const other = { ...b.defect, binding: b.receipt.bindings[1] };
	expect(() => book.confirm(other)).toThrow();
	expect(book.snapshot()).toMatchObject({ ...state, error: expect.any(String) });
	rmSync(file, { recursive: true });
	expect(book.confirm(other).id).toBe("BUG-2");
	expect(book.snapshot().issues).toHaveLength(2);
	expect(book.snapshot().error).toBeUndefined();
	expect(JSON.parse(readFileSync(file, "utf8")).history).toContainEqual(
		expect.objectContaining({ generation: 2, attemptId: "E-2" }),
	);
});
it("corrections separate environmental observations and ignore non-evidence", () => {
	const { book } = registry();
	for (const [n, status] of (
		["passed", "cancelled", "skipped", "no_tests", "timed_out", "infra_error"] as const
	).entries())
		book.observe({ ...failure(n + 1).receipt, status, bindings: [] });
	expect(book.snapshot().observations).toMatchObject([
		{ attemptId: "E-5", kind: "environment" },
		{ attemptId: "E-6", kind: "environment" },
	]);
});

it("corrections run failed checks before shared regressions", () => {
	const checks = ["compat", "empty", "parse", "build", "other"].map((id) => ({
		id,
		required: id === "build",
		argv: ["node"],
		result: "exit-code" as const,
		cwd: ".",
		timeoutMs: 1000,
	}));
	const acceptance = {
		rows: [
			{ criterionRevision: 1, criterion: { id: "AC-2", verification: { checkIds: ["parse", "empty", "compat"] } } },
		],
	} as unknown as import("../src/controller/acceptance.ts").AcceptanceSnapshot;
	const issues = ["parse", "empty", "empty"].map((checkId) => ({ checkId, binding, stage: "retest" }) as Issue);
	const both = reruns(issues, checks, acceptance);
	expect(both.first).toEqual(["empty", "parse"]);
	expect(both.then).toEqual(["compat", "build"]);
	const single = reruns(issues.slice(1), checks, acceptance);
	expect(single.first).toEqual(["empty"]);
	expect(single.then).toEqual(["compat", "parse", "build"]);
	expect(reruns(issues.slice(1), checks.slice(1, 2)).then).toEqual([]);
});
