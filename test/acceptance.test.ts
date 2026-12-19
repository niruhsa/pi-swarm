import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcceptanceReport } from "../src/board/socket.ts";
import { Acceptance, type UserAction } from "../src/controller/acceptance.ts";
import { CandidateProvider } from "../src/controller/candidate.ts";
import { assess } from "../src/controller/completion.ts";
import type { CorrectionSnapshot, Issue } from "../src/controller/corrections.ts";
import { Verification } from "../src/controller/verification.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { buildPlan } from "../src/plan.ts";

const criterion = {
	id: "AC-1",
	owner: "w",
	expected: "sum(2,3) is 5",
	mandatory: true,
	verification: { procedure: "observe sum", checkIds: ["sum"] },
};
const check = { id: "sum", required: false, result: "exit-code" as const, argv: ["node", "-e", "console.log(5)"] };
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function setup(required = false) {
	const dir = mkdtempSync(join(tmpdir(), "acceptance-"));
	roots.push(dir);
	mkdirSync(join(dir, "w"));
	const file = join(dir, "w", "input");
	writeFileSync(file, "original");
	const plan = buildPlan(
		{
			id: "sum",
			goal: "sum",
			members: [
				{ id: "w", role: "worker", brief: "add" },
				{ id: "x", role: "worker", brief: "tests" },
				{ id: "v", role: "verifier", brief: "check" },
			],
			checks: [{ ...check, required }],
			criteria: [criterion, { ...criterion, id: "AC-2", owner: "x", mandatory: false }],
		},
		fixturePlan().model,
	);
	const provider = new CandidateProvider({ folders: dir, workers: ["w"] }, dir);
	const v = new Verification(dir, "run", provider, plan.checks!, () => {});
	const a = new Acceptance(dir, plan);
	a.initialize();
	const revision = (await provider.ready()).revision;
	const path = join(dir, "acceptance.json");
	const view = () => a.snapshot(v, revision);
	const report = (actor: string, kind: AcceptanceReport["kind"], extra: Partial<AcceptanceReport> = {}) =>
		a.report(v, { actor, generation: 1 }, revision, {
			criterionId: "AC-1",
			expectedCriterionRevision: 1,
			revision: revision.token,
			kind,
			note: "observed five",
			...extra,
		});
	const version = () => ({
		runId: "run",
		serial: a.serial,
		criteriaVersion: a.criteriaVersion,
		criterionId: "AC-1",
		criterionRevision: 1,
	});
	const change = (action: UserAction) => a.amend(v, { ...version(), ...action });
	const run = (id = "sum") =>
		v.run({
			actor: "v",
			generation: 1,
			checkId: id,
			guard: () => {},
			nonce: "nonce",
			capture: () => a.capture(id, false),
		});
	return { a, v, view, change, version, report, run, file, path };
}

describe.skipIf(process.platform === "win32")("acceptance state", () => {
	it("corrections block only applicable criteria across waiver, revocation and shared-check edits", async () => {
		const { a, v, view, change } = await setup();
		const issues = ["AC-1", "AC-2"].map(
			(criterionId, n) =>
				({
					id: `BUG-${n + 1}`,
					binding: { criterionId, criterionRevision: 1 },
					checkId: "sum",
					failureId: "E-1",
					stage: "repair",
				}) as Issue,
		);
		const corrections: CorrectionSnapshot = { schemaVersion: 1, serial: 1, observations: [], issues, history: [] };
		const gaps = () =>
			assess(v, "v", undefined, [], { acceptance: view(), corrections })
				.gaps.filter((g) => g.source === "correction")
				.map((g) => g.id);
		expect(gaps()).toEqual(["BUG-1"]);
		change({ action: "waive", reason: "defer" });
		expect(gaps()).toEqual([]);
		change({ action: "revoke" });
		expect(gaps()).toEqual(["BUG-1"]);
		change({ action: "edit", criterion: { ...criterion, expected: "updated" } });
		expect(gaps()).toEqual([]);
		expect(a.bindings("sum")).toEqual([
			{ criterionId: "AC-1", criterionRevision: 2 },
			{ criterionId: "AC-2", criterionRevision: 1 },
		]);
		corrections.error = "save failed";
		expect(gaps()).toEqual(["ledger"]);
	});
	it("distinguishes actor claims and verifier gaps; prose and invalid references cannot verify", async () => {
		const { view, report, a, path } = await setup();
		const before = readFileSync(path, "utf8");
		for (const actor of ["x", "v", "coordinator"]) expect(() => report(actor, "implemented")).toThrow(/Only @w/);
		for (const kind of ["verified", "gap"] as const) expect(() => report("w", kind)).toThrow(/Only @v/);
		expect(() => report("v", "verified", { note: "E-1 passed!" })).toThrow(/eligible/);
		expect(() => report("v", "verified", { attemptIds: ["E-99"] })).toThrow(/eligible/);
		expect(() => report("v", "gap", { revision: "stale" })).toThrow(/Stale/);
		expect(() => report("v", "gap", { expectedCriterionRevision: 2 })).toThrow(/stale/);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(report("v", "gap", { note: "wrong number" })).toBe(true);
		expect(report("w", "implemented")).toBe(true);
		expect(report("w", "implemented")).toBe(false);
		expect(view().rows[0]).toMatchObject({
			status: "implemented",
			reason: "wrong number",
			handoff: { actor: "w" },
			assessment: { kind: "gap" },
		});
		expect(a.serial).toBe(2);
		expect(a.criteriaVersion).toBe(1);
	});
	it("allows direct verification and preserves underlying facts through waiver/revoke, not reruns or new delivery", async () => {
		const { v, view, report, run, change, a, file, path } = await setup();
		const r = await run();
		expect(r.bindings).toEqual([
			{ criterionId: "AC-1", criterionRevision: 1 },
			{ criterionId: "AC-2", criterionRevision: 1 },
		]);
		expect(view().counts).toEqual({ verified: 0, waived: 0, outstanding: 2 });
		const pass = () => report("v", "verified", { attemptIds: [r.attemptId] });
		expect(pass()).toBe(true);
		expect(pass()).toBe(false);
		expect(view().counts.verified).toBe(1);
		expect(() => change({ action: "waive", reason: "  " })).toThrow();
		expect(change({ action: "waive", reason: "not needed" })?.scope).toBeUndefined();
		expect(view().counts).toEqual({ verified: 0, waived: 1, outstanding: 1 });
		expect(view().rows[0]?.assessmentCurrent).toBe(true);
		change({ action: "revoke" });
		expect(view().counts.verified).toBe(1);
		report("v", "gap", { note: "missing inputs" });
		expect(view().counts.verified).toBe(0);
		pass();
		await run();
		expect(() => pass()).toThrow(/eligible/);
		expect(view().rows[0]).toMatchObject({ status: "pending", reason: "recheck needed" });
		report("v", "verified", { attemptIds: ["E-2"] });
		report("w", "implemented");
		change({ action: "waive", reason: "defer" });
		writeFileSync(file, "new");
		const next = (await v.provider.ready()).revision;
		expect(a.snapshot(v, next).rows[0]).toMatchObject({ status: "waived", assessmentCurrent: false });
		change({ action: "revoke" });
		expect(a.snapshot(v, next).rows[0]).toMatchObject({
			status: "implemented",
			reason: expect.stringContaining("stale"),
		});
		expect(JSON.parse(readFileSync(path, "utf8")).history.length).toBe(a.serial);
		expect(a.criteriaVersion).toBe(1);
	});
	it("edits one binding atomically, retaining current and historical neighbor references", async () => {
		const { view, change, version, report, run, a, v } = await setup();
		const { attemptId } = await run();
		for (const criterionId of ["AC-1", "AC-2"]) report("v", "verified", { criterionId, attemptIds: [attemptId] });
		report("w", "implemented");
		const stale = version();
		change({ action: "waive", reason: "later" });
		expect(() => a.amend(v, { ...stale, action: "revoke" })).toThrow(/Stale/);
		expect(change({ action: "edit", criterion })).toBeUndefined();
		const edit = {
			action: "edit" as const,
			criterion: { ...criterion, owner: "x", verification: { procedure: "assert five", checkIds: ["fresh"] } },
			check: { ...check, id: "fresh" },
		};
		expect(() => change({ ...edit, check: { ...edit.check, required: true } })).toThrow(/non-global/);
		expect(() => change({ ...edit, check })).toThrow(/duplicate/);
		expect(change(edit)).toMatchObject({
			scope: {
				criteriaVersion: 2,
				affected: [{ criterionId: "AC-1", criterionRevision: 2, oldOwner: "w", owner: "x" }],
			},
			recipients: ["w", "x", "v"],
		});
		const [row, neighbor] = view().rows;
		expect(row).toMatchObject({ criterionRevision: 2, status: "pending" });
		expect(row?.handoff ?? row?.assessment ?? row?.waiver).toBeUndefined();
		expect(neighbor).toMatchObject({
			criterionRevision: 1,
			status: "verified",
			assessment: { criteriaVersion: 1, attemptIds: [attemptId] },
		});
		expect(() => report("v", "verified", { attemptIds: [attemptId], expectedCriterionRevision: 2 })).toThrow(
			/eligible/,
		);
		await run("fresh");
		expect(report("v", "verified", { attemptIds: ["E-2"], expectedCriterionRevision: 2 })).toBe(true);
		expect(view().counts.verified).toBe(2);
		const add = {
			...version(),
			criterionId: "AC-3",
			criterionRevision: 0,
			action: "add" as const,
			criterion: { ...criterion, id: "AC-3" },
		};
		a.amend(v, add);
		expect(view().rows[2]?.attempts[0]?.attemptId).toBeUndefined();
		expect(a.criteriaVersion).toBe(3);
	});
	it("requires all exact binding receipts, ignores link order, and retires an unbound non-global check", async () => {
		const { a, v, version, change, run, report, view } = await setup();
		const both = { ...criterion, verification: { ...criterion.verification, checkIds: ["sum", "more"] } };
		change({ action: "edit", criterion: both, check: { ...check, id: "more" } });
		await run();
		await run("more");
		const verify = (attemptIds: string[]) => report("v", "verified", { attemptIds, expectedCriterionRevision: 2 });
		for (const ids of [["E-1"], ["E-2"], ["E-1", "E-1"], ["E-1", "E-2", "E-3"]])
			expect(() => verify(ids)).toThrow(/eligible/);
		expect(verify(["E-2", "E-1"])).toBe(true);
		expect(verify(["E-1", "E-2"])).toBe(false);
		expect(
			a.amend(v, {
				...version(),
				action: "edit",
				criterionRevision: 2,
				criterion: { ...both, verification: { ...both.verification, checkIds: ["more", "sum"] } },
			}),
		).toBeUndefined();
		expect(view().counts.verified).toBe(1);
		a.amend(v, { ...version(), action: "edit", criterionRevision: 2, criterion });
		await expect(run("more")).rejects.toThrow(/Unbound/);
		expect(v.latest("more")?.attemptId).toBe("E-2");
		expect(view().rows[0]?.attempts[0]?.attemptId).toBeUndefined();
	});
	it("refuses failed persistence before publishing a report or appending a check", async () => {
		const { a, v, view, change, report, path } = await setup();
		const before = view();
		rmSync(path);
		mkdirSync(path);
		expect(() => report("w", "implemented")).toThrow();
		expect(() =>
			change({
				action: "edit",
				criterion: { ...criterion, verification: { procedure: "probe", checkIds: ["new"] } },
				check: { ...check, id: "new" },
			}),
		).toThrow();
		expect(a.serial).toBe(0);
		expect(view()).toEqual(before);
		expect(v.checks).toHaveLength(1);
	});
});
it("withdraws linked proof and preserves required gaps through a waiver", async () => {
	const { v, run, report, view, change } = await setup(true);
	v.setDependencyState("sum", "real", []);
	const r = await run();
	report("v", "verified", { attemptIds: [r.attemptId] });
	change({ action: "waive", reason: "defer" });
	v.setDependencyState("sum", "withdrawn", ["T-1"]);
	expect(view().rows[0]?.assessmentCurrent).toBe(false);
	expect(view().rows[0]?.attempts[0]?.state).toBe("waiting_for_input");
	expect(view().rows[0]?.attempts[0]?.waitingFor).toEqual(["T-1"]);
	const result = assess(v, "v", await v.provider.ready(), [], { acceptance: view() });
	expect(result.gaps).toContainEqual(
		expect.objectContaining({ id: "sum", reason: expect.stringMatching(/waiting_for_input.*T-1/) }),
	);
});
