import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskRegistry } from "../src/controller/tasks.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { buildPlan, type PlanInput, preflight, savedPlanInput } from "../src/plan.ts";
import type { TaskDefinition } from "../src/types.ts";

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

describe("approved task definitions", () => {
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

describe("task transitions", () => {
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
	it("failed writes preserve last good snapshot and bounded history records truncation", () => {
		const { r, dir, read, list } = registry();
		const claim = { op: "claim_task", id: task.id, expectedVersion: 1 } as const;
		const first = read();
		renameSync(dir, `${dir}.old`);
		try {
			expect(() => r.mutate("dev", claim)).toThrow();
		} finally {
			renameSync(`${dir}.old`, dir);
		}
		expect(read()).toEqual(first);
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
