import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { actionsFor } from "../src/controller/monitor.ts";
import { fixtureSnapshot } from "../src/fixtures/gguf-peek.ts";
import type { StallDiagnosis } from "../src/types.ts";
import { plainKit } from "../src/ui/plain.ts";
import { TriageView, waitersOn } from "../src/ui/triage.ts";

const common = { members: ["api", "tests"], taskIds: ["T-1"], recommendation: "Inspect the cited evidence." };
const cases: [StallDiagnosis, string][] = [
	[
		{
			...common,
			kind: "wait-cycle",
			evidence: {
				edges: [
					{ from: "api", to: "tests", generation: 1, turn: 4 },
					{ from: "tests", to: "api", generation: 2, turn: 9 },
				],
			},
		},
		"turn 9",
	],
	[
		{
			...common,
			kind: "decision-conflict",
			evidence: {
				decisions: [
					{ id: "K-1", revision: 2, sourcePost: 3 },
					{ id: "K-4", revision: 5, sourcePost: 12 },
				],
			},
		},
		"K-4 r5 · source #12",
	],
	[
		{
			...common,
			kind: "repeat-check",
			evidence: {
				checkId: "probe",
				sameTest: true,
				scope: ["AC-1 r1"],
				attempts: [{ attemptId: "E-5", delivery: "daf9013ab123" }],
				issues: [{ id: "BUG-2", stage: "diagnose" }],
			},
		},
		"BUG-2 · diagnose",
	],
	[
		{
			...common,
			kind: "edit-reversal",
			evidence: {
				paths: [`src/\x1b[31m秘密\u202e${"文".repeat(60)}.ts\n`],
				omitted: 3,
				contributions: [{ member: "api", taskId: "T-1", version: 3, commit: "abcd1234" }],
			},
		},
		"T-1 v3 · abcd1234",
	],
	[
		{
			...common,
			kind: "repeat-question",
			evidence: { question: 12, answer: 13, repeats: [17, 21], decisions: ["K-1"] },
		},
		"#17, #21",
	],
	[
		{
			...common,
			kind: "no-progress",
			evidence: { generation: 3, replies: 6, input: 30000, output: 2000, milestone: "T-1 assignment" },
		},
		"30000 in + 2000 out",
	],
];
function report(diagnosis: StallDiagnosis) {
	const snap = fixtureSnapshot("stall");
	const team = diagnosis.kind !== "no-progress" && diagnosis.kind !== "repeat-question";
	const actions = team ? [] : actionsFor("api", []);
	if (actions.length) actions.unshift(actions.pop()!);
	snap.stall = {
		member: team ? "coordinator" : "api",
		summary: `Condition · ${diagnosis.kind} \x1b[31mvisible\x1b[0m`,
		diagnosis,
		alertSeq: 88,
		silentForMs: 8000,
		detectedAt: snap.now,
		waitingOn: diagnosis.kind === "wait-cycle" ? { api: "@tests", tests: "@api" } : {},
		unread: [],
		rules: [],
		actions,
	};
	return snap;
}
for (const [diagnosis, fragment] of cases) {
	it(`renders plain ${diagnosis.kind} evidence and manual recovery at narrow widths`, () => {
		const snap = report(diagnosis);
		const view = new TriageView(snap);
		for (const width of [60, 80, 110, 148]) {
			const lines = view.render(
				{
					...plainKit,
					markdown: () => {
						throw Error("unexpected markdown");
					},
				},
				width,
			);
			const body = lines.join("\n");
			expect(lines.every((l) => visibleWidth(l) <= width)).toBe(true);
			expect(body).toContain(`Contact @${snap.stall!.member}`);
			expect(body).toContain("#88");
			expect(body).toContain(fragment);
			expect(body).toContain(`Next step · ${common.recommendation}`);
			expect(body).not.toContain("hasn't posted");
			expect(body.split("member       state")[0]).not.toContain("\x1b");
			expect(body).not.toContain("\u202e");
			if (diagnosis.kind === "edit-reversal") expect(body).toContain(".ts");
			if (snap.stall!.actions.length) expect(body).toContain("Reopen triage");
			else expect(body).not.toContain("select");
			const ansi = view.render(
				{ ...plainKit, theme: { ...plainKit.theme, fg: (_, s) => `\x1b[32m${s}\x1b[39m` } },
				width,
			);
			expect(ansi.every((l) => visibleWidth(l) <= width)).toBe(true);
		}
	});
}
it("navigates only available manual actions, including an explicitly eligible escalation", () => {
	const snap = report(cases[5]![0]);
	const view = new TriageView(snap);
	expect(view.handleInput("\r")).toMatchObject({ action: { key: "o" } });
	view.handleInput("\x1b[B");
	expect(view.handleInput("\r")).toMatchObject({ action: { key: "d" } });
	expect(view.handleInput("k")).toMatchObject({ action: { key: "k" } });
	expect(view.handleInput("e")).toBeUndefined();
	snap.stall!.actions.push({ key: "e", label: "Escalate worker", description: "Approved" });
	view.update(snap);
	expect(view.handleInput("e")).toMatchObject({ action: { key: "e" } });
	const cycle = report(cases[0]![0]);
	view.update(cycle);
	expect(waitersOn(cycle.stall!.waitingOn, "api")).toEqual(["tests"]);
	for (const key of ["\x1b[B", "\x1b[A", "\r", "k", "e", "d"]) expect(view.handleInput(key)).toBeUndefined();
	expect(view.sel).toBe(0);
	expect(view.handleInput("\x1bs")).toEqual({ type: "board" });
	expect(view.handleInput("\x1b")).toEqual({ type: "later" });
});
it("retains the legacy headline and action order", () => {
	const view = new TriageView(fixtureSnapshot("stall"));
	const body = view.render(plainKit, 148).join("\n");
	expect(body).toContain("hasn't posted");
	expect(body).not.toContain("Next step");
	expect(view.handleInput("\r")).toMatchObject({ action: { key: "d" } });
});
