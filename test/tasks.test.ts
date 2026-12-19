import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readyTasks } from "../src/controller/scheduling.ts";
import { type TaskFacts, TaskRegistry } from "../src/controller/tasks.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { buildPlan, hasFileAccess, type PlanInput, preflight, savedPlanInput } from "../src/plan.ts";
import { isTaskOperation, type TaskOperation, type TaskState } from "../src/task-tools.ts";
import type { TaskDefinition } from "../src/types.ts";

import { taskLines } from "../src/ui/plan.ts";

const task = { id: "T-1", description: "Build parser" };
const dependent = { id: "T-10", description: "Check parser", owner: "qa", dependsOn: ["T-1"] };
const input: PlanInput = {
	id: "run",
	goal: "parse",
	members: [
		{ id: "Dev", role: "worker", brief: "code" },
		{ id: "qa", role: "verifier", brief: "test" },
	],
};
function plan(tasks: readonly TaskDefinition[]) {
	return buildPlan({ ...input, tasks }, fixturePlan().model);
}
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function registry() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-tasks-"));
	dirs.push(dir);
	const unavailable = new Set<string>();
	const r = new TaskRegistry(dir, plan([dependent, task]), (id) => !unavailable.has(id));
	r.initialize();
	const read = () => JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8"));
	const list = () => r.list("dev", { op: "list_tasks" }).rows;
	return { r, dir, read, list, unavailable };
}

const edge = { id: "T-1", contract: "parse('') returns []", checkIds: ["parse"] };
const scheduled = {
	...input,
	scheduling: true,
	checks: [{ id: "parse", required: true, result: "exit-code" as const, argv: ["node", "parse.cjs"] }],
	tasks: [
		{ ...task, owner: "dev" },
		{ id: "T-2", description: "Test", softDependsOn: [edge], owner: "qa" },
	],
};
const reviewed = {
	...scheduled,
	members: [...input.members, { id: "critic", role: "reviewer" as const, brief: "Review" }],
	criteria: [
		{ owner: "dev", mandatory: true, expected: "works", verification: { procedure: "parse", checkIds: ["parse"] } },
	],
};
describe("approved task definitions", () => {
	it("scheduled graph survives approval and saved-plan import", () => {
		const saved = { ...scheduled, tasks: [scheduled.tasks[0], { ...scheduled.tasks[1], state: "done" }] };
		const approved = buildPlan(savedPlanInput(saved), fixturePlan().model);
		expect(approved.tasks?.[1]?.softDependsOn).toEqual([edge]);
		expect(approved.tasks?.[1]).not.toHaveProperty("state");
		expect(Object.isFrozen(approved.tasks?.[1]?.softDependsOn?.[0]?.checkIds)).toBe(true);
		expect(() => preflight({ ...approved, scheduling: false }, false)).toThrow(/scheduling/);
		expect(() => preflight({ ...approved, tasks: undefined })).toThrow();
	});
	it("rejects mixed cycles and malformed or unapproved soft links", () => {
		const p = buildPlan(scheduled, fixturePlan().model);
		const [a, b] = p.tasks as [TaskDefinition, TaskDefinition];
		for (const tasks of [
			[{ ...a, dependsOn: [b.id] }, b],
			[{ ...a, softDependsOn: [{ ...edge, id: b.id }] }, b],
			[{ ...a, owner: "qa" }, b],
			[task, b],
			[a, { ...b, dependsOn: [a.id] }],
			[a, { ...b, softDependsOn: [edge, edge] }],
			...[
				{ id: b.id },
				{ id: "T-3" },
				{ contract: " " },
				{ contract: "a".repeat(501) },
				{ runtime: 1 },
				{ checkIds: [] },
				{ checkIds: ["other"] },
				{ checkIds: ["parse", "parse"] },
			].map((bad) => [a, { ...b, softDependsOn: [{ ...edge, ...bad }] }]),
		])
			expect(() => preflight({ ...p, tasks })).toThrow();
		expect(() => preflight({ ...p, checks: p.checks!.map((c) => ({ ...c, required: false })) })).toThrow(/required/);
		const review = buildPlan(reviewed, fixturePlan().model);
		for (const owner of ["qa", "critic"])
			expect(() => preflight({ ...review, tasks: [{ ...a, owner }, dependent] })).toThrow();
	});

	it("round-trips only approved file access", () => {
		const entry = { path: "./src\\p.ts", mode: "exclusive" } as const;
		const t = { ...task, files: ["label"], fileAccess: [entry] };
		const approved = plan([t]);
		expect(hasFileAccess(plan([{ ...task, files: ["label"] }]))).toBe(false);
		expect(hasFileAccess(approved)).toBe(true);
		expect(approved.tasks![0]!.fileAccess).toEqual([{ path: "src/p.ts", mode: "exclusive" }]);
		expect(taskLines(approved, 32).join("")).toContain("exclusive");
		expect(Object.isFrozen(approved.tasks![0]!.fileAccess)).toBe(true);
		expect(Object.isFrozen(approved.tasks![0]!.fileAccess![0])).toBe(true);
		expect(
			buildPlan(
				savedPlanInput({ ...input, tasks: [{ ...t, access: [{ ...entry, rank: 1 }], holdings: [entry] }] }),
				fixturePlan().model,
			),
		).toEqual(approved);
		for (const fileAccess of [
			[],
			null,
			[null],
			[{ ...entry, rank: 1 }],
			[{ ...entry, mode: "write" }],
			[entry, { path: "src/p.ts", mode: "shared" }],
			Array.from({ length: 33 }, (_, i) => ({ ...entry, path: String(i) })),
			...["../x", "/x", "x\n", "x".repeat(257)].map((path) => [{ ...entry, path }]),
		])
			expect(() => plan([{ ...task, fileAccess } as TaskDefinition])).toThrow();
	});

	it("validates canonical roster, bounded labels, linked criteria and the whole DAG", () => {
		for (const rows of [
			null,
			{},
			[],
			[null],
			[task, task],
			[dependent],
			Array(65).fill(task),
			[{ ...task, dependsOn: [dependent.id] }, dependent],
			...[
				{ id: "T-0" },
				{ id: "T-01" },
				{ id: "t-2" },
				{ id: 1 },
				{ owner: "Dev" },
				{ owner: "monitor" },
				{ owner: "nobody" },
				{ description: " " },
				{ description: "x".repeat(501) },
				{ files: Array(33).fill("x") },
				{ criteria: ["AC-1"] },
				{ dependsOn: ["T-1"] },
				{ state: "done" },
				...["/src", "../x", "x/../y", "C:\\x", "\\\\server", "a\n", "."].map((path) => ({ files: [path] })),
			].map((bad) => [{ ...task, ...bad }]),
		])
			expect(() => plan(rows as TaskDefinition[]), JSON.stringify(rows)).toThrow();
		const saved = savedPlanInput({
			...input,
			tasks: [{ ...task, files: ["./a\\b"], owner: "dev", state: "done", version: 42, verdict: "passed" }],
		});
		const approved = buildPlan(saved, fixturePlan().model);
		expect(approved.tasks).toEqual([{ ...task, files: ["a/b"], owner: "dev" }]);
		expect(Object.isFrozen(approved.tasks?.[0]?.files)).toBe(true);
		expect(() => preflight({ ...approved, tasks: [dependent] })).toThrow(/dependsOn/);
	});
});

import type { Issue } from "../src/controller/corrections.ts";

it("corrections reopen linked submissions once per new failure", () => {
	const { r } = registry();
	const id = task.id;
	r.mutate("dev", { op: "claim_task", id, expectedVersion: 1 });
	r.mutate("dev", { op: "update_task", id, action: "start", expectedVersion: 2 });
	r.mutate("dev", { op: "complete_task", id, expectedVersion: 3, note: "landed" });
	const issue = { id: "BUG-1", taskId: id, failureId: "E-1" } as Issue;
	const facts = { corrections: [issue] };
	expect(r.sync(facts)).toEqual(["T-1 v5 changes_requested"]);
	r.mutate("dev", { op: "update_task", id, action: "resume", expectedVersion: 5 }, facts);
	r.mutate("dev", { op: "complete_task", id, expectedVersion: 6, note: "fixed" }, facts);
	expect(r.sync(facts)).toEqual([]);
	expect(r.sync({ corrections: [{ ...issue, failureId: "E-2" }] })).toEqual(["T-1 v8 changes_requested"]);
});
describe("task transitions", () => {
	it("rejects disabled operations and malformed file requests", () => {
		const { r } = registry();
		const req = { op: "reserve_file", id: "T-1", expectedVersion: 2, path: "a", minutes: 1, note: "update" } as const;
		expect(isTaskOperation(req)).toBe(true);
		expect(isTaskOperation({ ...req, minutes: 0.5 })).toBe(false);
		expect(isTaskOperation({ ...req, owner: "dev" })).toBe(false);
		r.mutate("dev", { op: "claim_task", id: "T-1", expectedVersion: 1 });
		expect(() => r.changeAccess("dev", req)).toThrow(/disabled/);
	});

	it("reserves without claiming, serializes claims, rejects wrong actor and stale or repeated actions", async () => {
		const { r, read, list } = registry();
		const claim = { op: "claim_task", id: task.id, expectedVersion: 1 } as const;
		expect(list().map((t) => t.id)).toEqual([task.id, dependent.id]);
		expect(() => r.mutate("monitor", claim)).toThrow();
		expect(() => r.mutate("dev", { ...claim, id: dependent.id })).toThrow();
		const results = await Promise.allSettled(["dev", "qa"].map(async (id) => r.mutate(id, claim)));
		expect(results.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
		expect(() => r.mutate("dev", claim)).toThrow(/v2, @dev/);
		expect(() => r.mutate("dev", { ...claim, expectedVersion: 2 })).toThrow();
		expect(read()).toMatchObject({ serial: 1, schemaVersion: 1 });
		expect(list()[0]).toMatchObject({ owner: "dev", state: "claimed", version: 2 });
	});
	it("allows reserved claims while waiting; explicit blockers survive handoff; reopened dependencies prevent submit", () => {
		const { r, list, unavailable } = registry();
		const claim = { op: "claim_task", id: dependent.id, expectedVersion: 1 } as const;
		const start = { ...claim, op: "update_task", action: "start", expectedVersion: 2 } as const;
		const complete = { op: "complete_task", id: task.id, note: "ready in parser", expectedVersion: 3 } as const;
		r.mutate("qa", claim);
		expect(() => r.mutate("qa", start)).toThrow(/Blocked by T-1/);
		expect(() => r.mutate("qa", { ...start, action: "block" })).toThrow();
		r.mutate("qa", { ...start, action: "block", note: "missing sample" });
		expect(list()[1]).toMatchObject({ blocker: "missing sample", waitingOn: [{ id: task.id, state: "todo" }] });
		const handoff = {
			op: "handoff_task",
			id: dependent.id,
			expectedVersion: 3,
			note: "tests ready, need sample in data",
			to: "dev",
		} as const;
		unavailable.add("dev");
		expect(() => r.mutate("qa", handoff)).toThrow();
		unavailable.clear();
		r.mutate("coordinator", handoff);
		expect(list()[1]).toMatchObject({ owner: "dev", blocker: "missing sample" });
		const resume = { ...start, action: "resume", expectedVersion: 4 } as const;
		expect(() => r.mutate("qa", resume)).toThrow();
		expect(() => r.mutate("dev", resume)).toThrow(/Blocked/);
		r.mutate("coordinator", { ...handoff, id: task.id, expectedVersion: 1 });
		expect(() => r.mutate("dev", { ...complete, expectedVersion: 2 })).toThrow();
		r.mutate("dev", { ...start, id: task.id });
		expect(() => r.mutate("qa", complete)).toThrow();
		r.mutate("dev", complete);
		expect(list()[0]?.state).toBe("review");
		expect(() => r.mutate("dev", { ...complete, expectedVersion: 4 })).toThrow();
		r.mutate("dev", resume);
		const reopen = { ...resume, action: "reopen", id: task.id, note: "fix blanks" } as const;
		expect(() => r.mutate("dev", reopen)).toThrow();
		r.mutate("coordinator", reopen);
		expect(list()[1]).toMatchObject({ state: "in_progress", waitingOn: [{ id: task.id, state: "changes_requested" }] });
		expect(() => r.mutate("dev", { ...complete, id: dependent.id, expectedVersion: 5 })).toThrow(/Blocked/);
		r.mutate("dev", { ...resume, id: task.id, expectedVersion: 5 });
		r.mutate("dev", { ...complete, expectedVersion: 6 });
		expect(list()[1]?.waitingOn).toEqual([]);
	});
	it("accepts only the specified actions at each state; current proof requires every linked judgment", () => {
		const { dir } = registry();
		const revision = { kind: "git", commit: "abc", epoch: 1, token: "1:abc" } as const;
		const criteria = ["AC-1", "AC-2"].map((id) => ({
			id,
			owner: "dev",
			expected: "parsed",
			mandatory: true,
			verification: { procedure: "check", checkIds: ["parse"] },
		}));
		const facts: TaskFacts = {
			revision,
			acceptance: {
				schemaVersion: 1,
				serial: 2,
				criteriaVersion: 1,
				revision,
				addedChecks: [],
				counts: { verified: 2, outstanding: 0, waived: 0 },
				rows: criteria.map((criterion, i) => ({
					criterion,
					criterionRevision: 1,
					assessmentCurrent: true,
					status: "verified",
					attempts: [{ checkId: "parse", attemptId: "E-1", eligible: true, state: "passed" }],
					assessment: {
						actor: "qa",
						generation: 1,
						id: `A-${i + 1}`,
						criterionId: criterion.id,
						criterionRevision: 1,
						criteriaVersion: 1,
						at: "now",
						revision,
						note: "checked",
						kind: "verified",
						attemptIds: ["E-1"],
					},
				})),
			},
		};
		const p = buildPlan(
			{
				...input,
				tasks: [
					{
						...task,
						owner: "dev",
						fileAccess: [{ path: "src/p.ts", mode: "exclusive" }],
						criteria: criteria.map((c) => c.id),
					},
				],
				criteria,
				checks: [{ id: "parse", required: true, argv: ["node", "test"], result: "exit-code" }],
			},
			fixturePlan().model,
		);
		const immediate = new TaskRegistry(dir, p, () => true);
		immediate.initialize();
		immediate.mutate("dev", { op: "claim_task", id: task.id, expectedVersion: 1 });
		immediate.mutate("dev", { op: "update_task", action: "start", id: task.id, expectedVersion: 2 });
		expect(
			immediate.mutate("dev", { op: "complete_task", id: task.id, expectedVersion: 3, note: "parsed" }, facts).state,
		).toBe("verified");
		expect(immediate.holdings()).toEqual([]);
		const allowed: Record<TaskState, string[]> = {
			todo: ["claim", "handoff"],
			claimed: ["start", "block", "handoff"],
			in_progress: ["block", "submit", "handoff"],
			blocked: ["resume", "handoff"],
			review: ["reopen", "handoff"],
			changes_requested: ["resume", "handoff"],
			verified: ["close", "reopen"],
			done: ["reopen"],
		};
		type Mutation = Extract<TaskOperation, { expectedVersion: number }>;
		for (const state of Object.keys(allowed) as TaskState[]) {
			for (const action of ["claim", "start", "block", "resume", "reopen", "handoff", "submit", "close"] as const) {
				const r = new TaskRegistry(dir, p, () => true);
				const id = task.id;
				if (state !== "todo") r.mutate("dev", { op: "claim_task", id, expectedVersion: 1 });
				if (state === "blocked")
					r.mutate("dev", { op: "update_task", id, action: "block", note: "missing sample", expectedVersion: 2 });
				else if (state !== "todo" && state !== "claimed") {
					r.mutate("dev", { op: "update_task", id, action: "start", expectedVersion: 2 });
					if (state !== "in_progress") {
						r.mutate("dev", { op: "complete_task", id, expectedVersion: 3, note: "implemented" }, { revision });
						const partial = structuredClone(facts);
						partial.acceptance!.rows[1]!.assessmentCurrent = false;
						expect(r.sync(partial)).toEqual([]);
						if (state === "changes_requested")
							r.mutate("coordinator", { op: "update_task", id, expectedVersion: 4, action: "reopen", note: "revisit" });
						if (state === "verified" || state === "done") r.sync(facts);
						if (state === "done")
							r.mutate("coordinator", { op: "complete_task", id, expectedVersion: 5, note: "accepted" }, facts);
					}
				}
				const before = r.list("dev", { op: "list_tasks" }).rows[0]!;
				expect(before.state).toBe(state);
				expect(r.holdings()).toHaveLength(
					["claimed", "in_progress", "blocked", "changes_requested"].includes(state) ? 1 : 0,
				);
				const base = { id, expectedVersion: before.version };
				const note = "partial in parser; check blanks";
				const req: Mutation =
					action === "claim"
						? { ...base, op: "claim_task" }
						: action === "handoff"
							? { ...base, op: "handoff_task", to: "qa", note }
							: action === "submit" || action === "close"
								? { ...base, op: "complete_task", note }
								: { ...base, op: "update_task", action, note };
				const mutate = () =>
					r.mutate(action === "close" || action === "reopen" ? "coordinator" : "dev", req, { revision });
				if (allowed[state].includes(action))
					expect(mutate(), `${state} ${action}`).toHaveProperty("version", before.version + 1);
				else {
					expect(mutate, `${state} ${action}`).toThrow();
					expect(r.list("dev", { op: "list_tasks" }).rows[0]).toEqual(before);
					if (state === "done" && action === "close") {
						r.sync({});
						expect(r.holdings()).toEqual([]);
						const gap = structuredClone(facts);
						gap.acceptance!.rows[0]!.assessment!.kind = "gap";
						r.sync(gap);
						expect(r.holdings()[0]).toMatchObject({ status: "held", owner: "dev" });
					}
				}
			}
		}
	});

	it("failed writes preserve last good snapshot and bounded history records truncation", () => {
		const { r, dir, read, list } = registry();
		const claim = { op: "claim_task", id: task.id, expectedVersion: 1 } as const;
		const first = read();
		const before = r.scheduleRows();
		renameSync(dir, `${dir}.old`);
		try {
			expect(() => r.mutate("dev", claim)).toThrow();
		} finally {
			renameSync(`${dir}.old`, dir);
		}
		expect(read()).toEqual(first);
		expect(r.scheduleRows()).toEqual(before);
		expect(list()[0]?.state).toBe("todo");
		r.mutate("dev", claim);
		for (let i = 2; i <= 20; i++)
			r.mutate("coordinator", {
				op: "handoff_task",
				id: task.id,
				expectedVersion: i,
				to: i % 2 ? "dev" : "qa",
				note: "partial code in parser, finish tests",
			});
		expect(read().rows[0].history).toHaveLength(16);
		expect(list()[0]?.truncated).toBe(4);
	});
});

it("only a usable handoff releases a hard edge", () => {
	const { dir } = registry();
	const p = buildPlan(
		{
			...input,
			scheduling: true,
			tasks: [
				task,
				{ ...task, id: "T-2" },
				{ ...task, id: "T-3", dependsOn: ["T-1", "T-2"] },
				{ ...dependent, dependsOn: ["T-3"] },
			],
		},
		fixturePlan().model,
	);
	const r = new TaskRegistry(dir, p, () => true);
	r.initialize();
	const claim = (id: string) => r.mutate("dev", { op: "claim_task", id, expectedVersion: 1 });
	const start = (id: string) => r.mutate("dev", { op: "update_task", id, expectedVersion: 2, action: "start" });
	const submit = (id: string) => r.mutate("dev", { op: "complete_task", id, expectedVersion: 3, note: "design" });
	expect(r.scheduleRows()[0]?.ownerAvailable).toBe(false);
	claim("T-3");
	expect(() => start("T-3")).toThrow(/T-1, T-2/);
	for (const id of ["T-1", "T-2"]) {
		claim(id);
		start(id);
		submit(id);
	}
	start("T-3");
	submit("T-3");
	const before = r.scheduleRows();
	expect(before[3]?.waitingOn).toEqual([]);
	const facts: TaskFacts = {
		open: [
			{
				severity: "blocking",
				reasoning: "broken",
				scenario: "blank",
				taskId: "T-1",
				findingId: "F-1",
				candidateId: "C-1",
				rechecks: [],
				status: "open",
			},
		],
	};
	expect(r.list("qa", { op: "list_tasks" }, facts).rows[3]?.waitingOn).toHaveLength(1);
	r.snapshot(facts).rows[0]!.state = "blocked";
	expect(r.scheduleRows()).toEqual(before);
	r.mutate("qa", { op: "claim_task", expectedVersion: 1, id: "T-10" });
	r.mutate("qa", { op: "update_task", action: "block", note: "need doc", expectedVersion: 2, id: "T-10" });
	r.sync(facts);
	expect(r.scheduleRows()[3]?.waitingOn).toEqual(["T-3"]);
	expect(r.snapshot(facts).rows[3]?.blocker).toBe("need doc");
	r.mutate("coordinator", { op: "update_task", action: "reopen", id: "T-2", expectedVersion: 4, note: "revise" });
	expect(r.scheduleRows()[1]?.submissionVersion).toBeUndefined();
	expect(r.scheduleRows()[2]?.waitingOn).toEqual(["T-1", "T-2"]);
});
it("reserves producer roles and keeps detached submission refs across transfers", () => {
	const { dir } = registry();
	const p = buildPlan(
		{ ...reviewed, members: [...reviewed.members, { id: "other", role: "worker", brief: "help" }] },
		fixturePlan().model,
	);
	const r = new TaskRegistry(dir, p, () => true);
	r.initialize();
	const id = "T-1";
	const transfer = { op: "handoff_task", id, expectedVersion: 1, to: "qa", note: "help" } as const;
	expect(() => r.mutate("dev", transfer)).toThrow(/worker/);
	r.mutate("dev", { ...transfer, to: "other" });
	expect(readyTasks(p.tasks!, r.scheduleRows()).map((t) => t.owner)).not.toContain("dev");
	r.mutate("other", { ...transfer, to: "dev", expectedVersion: 2 });
	r.mutate("dev", { op: "update_task", id, expectedVersion: 3, action: "start" });
	const req = { op: "complete_task", id, expectedVersion: 4, note: "ready" } as const;
	expect(() => r.mutate("dev", req)).toThrow(/contribution/);
	r.mutate("dev", req, {}, [{ value: "abc", status: "delivered" }], [{ commit: "abc" }]);
	r.mutate("dev", { ...transfer, to: "other", expectedVersion: 5 });
	Object.assign(r.inputs(id)[0]!, { commit: "changed" });
	expect(r.inputs(id)).toEqual([{ commit: "abc" }]);
	expect(r.scheduleRows()[0]).toMatchObject({ realInput: true, submissionVersion: 5, owner: "other" });
});

it("keeps a hard edge blocked by a scoped gap while the submitted fix is available for rechecking", () => {
	const { dir } = registry();
	const p = buildPlan(
		{ ...reviewed, tasks: [{ ...task, owner: "dev", criteria: ["AC-1"] }, ...scheduled.tasks.slice(1), dependent] },
		fixturePlan().model,
	);
	const r = new TaskRegistry(dir, p, () => true);
	r.initialize();
	const revision = { kind: "git", token: "1:abc", epoch: 1, commit: "abc" } as const;
	const id = "T-1";
	r.mutate("dev", { op: "claim_task", id, expectedVersion: 1 });
	r.mutate("dev", { op: "update_task", id, action: "start", expectedVersion: 2 });
	const submit = (expectedVersion: number, facts: TaskFacts) =>
		r.mutate(
			"dev",
			{ op: "complete_task", id, expectedVersion, note: "input" },
			facts,
			[{ value: "abc", status: "delivered" }],
			[{ commit: "abc" }],
		);
	submit(3, { revision });
	const facts: TaskFacts = {
		revision,
		acceptance: {
			schemaVersion: 1,
			serial: 1,
			criteriaVersion: 1,
			revision,
			addedChecks: [],
			counts: { verified: 0, waived: 0, outstanding: 1 },
			rows: [
				{
					criterion: p.criteria![0]!,
					criterionRevision: 1,
					status: "pending",
					assessmentCurrent: true,
					attempts: [],
					assessment: {
						actor: "qa",
						generation: 1,
						id: "A-1",
						criterionId: "AC-1",
						criterionRevision: 1,
						criteriaVersion: 1,
						at: "now",
						revision,
						note: "bad case",
						kind: "gap",
						attemptIds: [],
					},
				},
			],
		},
	};
	r.sync(facts);
	expect(r.scheduleRows()[0]).toMatchObject({ state: "changes_requested", realInput: false });
	r.mutate("dev", { op: "update_task", id, action: "resume", expectedVersion: 5 });
	submit(6, facts);
	expect(r.scheduleRows()[0]).toMatchObject({ state: "review", submissionVersion: 7, realInput: true });
	expect(r.scheduleRows()[2]?.waitingOn).toEqual([id]);
	r.sync({ revision });
	expect(r.scheduleRows()[2]?.waitingOn).toEqual([]);
	expect(r.scheduleRows()[0]?.submissionVersion).toBe(7);
});
it("rejects review lane claims and transfers of unassigned hard prerequisites", () => {
	const { dir } = registry();
	const p = buildPlan({ ...reviewed, tasks: [task, dependent] }, fixturePlan().model);
	const r = new TaskRegistry(dir, p, () => true);
	r.initialize();
	for (const actor of ["critic", "qa"]) {
		expect(() => r.mutate(actor, { op: "claim_task", id: task.id, expectedVersion: 1 })).toThrow(/prerequisites/);
		expect(() =>
			r.mutate("coordinator", { op: "handoff_task", id: task.id, expectedVersion: 1, to: actor, note: "help" }),
		).toThrow(/prerequisites/);
	}
	expect(r.serial).toBe(0);
});
