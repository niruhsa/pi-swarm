import { describe, expect, it } from "vitest";
import { QWEN_LOCAL } from "../src/fixtures/gguf-peek.ts";
import { buildPlan, type PlanInput, savedPlanInput } from "../src/plan.ts";
import { buildLivePlan } from "../src/sizing.ts";
import type { SwarmPlan } from "../src/types.ts";

const worker = (id: string) => ({
	id,
	role: "worker" as const,
	brief: `Build ${id}.ts and notify @verifier.`,
	outputs: [`${id}.ts`],
});
const verifier = { id: "verifier", role: "verifier" as const, brief: "Verify the integrated result." };
const proposal = (...ids: string[]): PlanInput => ({
	id: "formats",
	goal: "Implement the requested format support",
	members: [...ids.map(worker), verifier],
});
const workers = (plan: SwarmPlan) => plan.members.filter((m) => m.role === "worker");
const live = (input: PlanInput, maxActiveTurns = 2) => buildLivePlan(input, QWEN_LOCAL, { maxActiveTurns });
const check = { id: "formats", required: true, result: "exit-code" as const, argv: ["node", "run.js"] };

describe("worker sizing for new plans", () => {
	it("keeps a standalone fix and all its regression criteria on one worker even with spare slots", () => {
		const plan = live(
			{
				...proposal("csv"),
				goal: "Handle a trailing blank line in the CSV parser",
				checks: [check],
				criteria: ["blank line ignored", "quoted spaces preserved"].map((expected) => ({
					expected,
					owner: "csv",
					mandatory: true,
					verification: { procedure: "compare", checkIds: ["formats"] },
				})),
			},
			10,
		);
		expect(plan.members.map((m) => m.role)).toEqual(["coordinator", "worker", "verifier", "monitor"]);
		expect(plan.sizing).toMatch(/one workstream/i);
		expect(plan.tasks).toBeUndefined();
	});

	it("groups a hard chain while keeping a parallel branch and a mock consumer independent", () => {
		const input: PlanInput = {
			...proposal("schema", "reader", "encoder", "docs", "tests"),
			scheduling: true,
			checks: [check],
			criteria: [
				{
					owner: "encoder",
					expected: "round trips",
					mandatory: true,
					verification: { procedure: "exercise both", checkIds: ["formats"] },
				},
			],
			tasks: [
				{ id: "T-3", owner: "encoder", description: "Encode", dependsOn: ["T-2"], criteria: ["AC-1"] },
				{ id: "T-2", owner: "reader", description: "Read", dependsOn: ["T-1"] },
				{ id: "T-1", owner: "schema", description: "Define schema" },
				{ id: "T-4", owner: "docs", description: "Document", dependsOn: ["T-1"] },
				{
					id: "T-5",
					owner: "tests",
					description: "Test",
					softDependsOn: [{ id: "T-3", contract: "encode()", checkIds: ["formats"] }],
				},
			],
		};
		const plan = live(input);
		expect(workers(plan).map((w) => w.id)).toEqual(["schema", "docs", "tests"]);
		expect(plan.sizing).toMatch(/dependenc/i);
		expect(plan.tasks?.map((t) => t.owner)).toEqual(["schema", "schema", "schema", "docs", "tests"]);
		expect(plan.tasks?.[0]?.dependsOn).toEqual(["T-2"]);
		expect(plan.tasks?.[4]?.softDependsOn).toEqual(input.tasks?.[4]?.softDependsOn);
		expect(plan.criteria?.[0]?.owner).toBe("schema");
		expect(input.tasks?.[0]?.owner).toBe("encoder");
	});

	it("retains a worker with independent work even if one of its tasks has a prerequisite", () => {
		const plan = live({
			...proposal("schema", "reader"),
			tasks: [
				{ id: "T-1", owner: "schema", description: "Define schema" },
				{ id: "T-2", owner: "reader", description: "Read", dependsOn: ["T-1"] },
				{ id: "T-3", owner: "reader", description: "Prepare examples" },
			],
		});
		expect(workers(plan)).toHaveLength(2);
	});

	it("combines transitive output overlaps in folders without treating inputs as writes", () => {
		const plan = buildLivePlan(
			{
				...proposal("csv", "xml", "shared", "reader"),
				tasks: [
					{ id: "T-1", owner: "csv", description: "CSV", fileAccess: [{ path: "lib\\index.ts", mode: "shared" }] },
					{ id: "T-2", owner: "xml", description: "XML", fileAccess: [{ path: "lib/util.ts", mode: "exclusive" }] },
					{
						id: "T-3",
						owner: "shared",
						description: "Glue",
						fileAccess: [
							{ path: "lib/./index.ts", mode: "shared" },
							{ path: "lib/util.ts", mode: "exclusive" },
						],
					},
					{ id: "T-4", owner: "reader", description: "Read", fileAccess: [{ path: "lib/util.ts", mode: "read-only" }] },
				],
			},
			QWEN_LOCAL,
			{ git: false, maxActiveTurns: 2 },
		);
		expect(workers(plan).map((m) => [m.id, m.workspace.kind])).toEqual([
			["csv", "folder"],
			["reader", "folder"],
		]);
		expect(plan.tasks?.map((t) => t.owner)).toEqual(["csv", "csv", "csv", "reader"]);
	});

	it("retargets handoffs while preserving code samples and package names in briefs", () => {
		const plan = live({
			...proposal("csv", "xml"),
			members: [
				worker("csv"),
				{ ...worker("xml"), outputs: ["csv.ts"] },
				{ ...verifier, brief: "Ask @XML about `@xml` and @xml/parser." },
			],
		});
		expect(plan.members.find((m) => m.id === "verifier")?.brief).toBe("Ask @csv about `@xml` and @xml/parser.");
	});

	it("preserves workspace boundaries when the last assignment uses a different checkout", () => {
		const plan = live(
			{
				...proposal("csv", "xml", "docs"),
				members: [worker("csv"), worker("xml"), { ...worker("docs"), workspace: "shared" }, verifier],
			},
			1,
		);
		expect(workers(plan).map((m) => m.workspace.kind)).toEqual(["worktree", "shared"]);
		expect(workers(plan)[0]?.brief).toContain("xml.ts");
		expect(workers(plan)[1]?.brief).toBe(worker("docs").brief);
	});

	it("warns about conflicting outputs even when a requested split overrides grouping", () => {
		const plan = buildLivePlan(
			{
				...proposal("csv", "xml"),
				requestedWorkers: 2,
				members: [worker("csv"), { ...worker("xml"), outputs: ["csv.ts"] }, verifier],
			},
			QWEN_LOCAL,
			{ git: false, maxActiveTurns: 1 },
		);
		expect(workers(plan)).toHaveLength(2);
		expect(plan.sizing).toMatch(/same output/);
	});

	it("bounds coordination without dropping work or equating roster size with concurrency", () => {
		const input = proposal("csv", "xml", "toml", "yaml", "ini", "parquet");
		const limited = live(input);
		expect(workers(limited)).toHaveLength(4);
		expect(limited.sizing).toMatch(/coordination/);
		const briefs = workers(limited)
			.map((w) => w.brief)
			.join("\n");
		for (const m of input.members.filter((m) => m.role === "worker")) expect(briefs).toContain(m.brief);
		expect(workers(live(input, 3))).toHaveLength(6);
		expect(workers(live(input, 1))).toHaveLength(2);
		const wide = proposal("a", "b", "c", "d", "e", "f", "g", "h", "i");
		expect(workers(live(wide, 20))).toHaveLength(8);
		expect(() => live({ ...wide, requestedWorkers: 9 }, 20)).toThrow(/requestedWorkers/);
		expect(workers(buildPlan(savedPlanInput(wide), QWEN_LOCAL))).toHaveLength(9);
	});

	it("honors a requested split across a hard handoff and keeps review separate", () => {
		const plan = live(
			{
				...proposal("csv", "xml", "tests"),
				goal: "Use three workers including an independent test author. Add independent review.",
				requestedWorkers: 3,
				members: [
					worker("csv"),
					worker("xml"),
					worker("tests"),
					verifier,
					{ id: "inspect", role: "reviewer", brief: "Review" },
				],
				checks: [check],
				criteria: [
					{
						owner: "csv",
						expected: "converts",
						mandatory: true,
						verification: { procedure: "observe", checkIds: ["formats"] },
					},
				],
				tasks: [
					{ id: "T-1", owner: "csv", description: "Implement" },
					{ id: "T-2", owner: "tests", description: "Test", dependsOn: ["T-1"] },
				],
			},
			1,
		);
		expect(workers(plan)).toHaveLength(3);
		expect(plan.sizing).toMatch(/request/i);
		expect(plan.members.map((m) => m.role)).toEqual([
			"coordinator",
			"worker",
			"worker",
			"worker",
			"verifier",
			"reviewer",
			"monitor",
		]);
	});

	it("keeps old saved rosters verbatim and discards planning hints on reload", () => {
		const input = {
			...proposal("schema", "reader"),
			tasks: [
				{ id: "T-1", owner: "schema", description: "Define schema" },
				{ id: "T-2", owner: "reader", description: "Read", dependsOn: ["T-1"] },
			],
		};
		const saved = buildPlan(savedPlanInput({ ...input, sizing: "forged", requestedWorkers: 1 }), QWEN_LOCAL);
		expect(workers(saved)).toHaveLength(2);
		expect(saved.sizing).toBeUndefined();
		const sized = live(input);
		expect(workers(sized)).toHaveLength(1);
		expect(buildPlan(savedPlanInput(sized), QWEN_LOCAL).members).toEqual(sized.members);
	});

	it("rejects invalid counts, paths, missing verification and unsafe rationale before approval", () => {
		const input = proposal("csv");
		for (const requestedWorkers of [0, 1.5, 2, 9])
			expect(() => live({ ...input, requestedWorkers })).toThrow(/requestedWorkers/);
		expect(() => live({ ...input, members: [worker("csv")] })).toThrow(/verifier/);
		expect(() => live({ ...input, members: [worker("../escape"), verifier] })).toThrow(/path/);
		expect(() => live({ ...input, sizingReason: "a\nForged row" })).toThrow(/sizingReason/);
	});
});
