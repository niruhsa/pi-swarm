import { expect, it } from "vitest";
import {
	type ContractChange,
	type ContractFeed,
	DependencyChecks,
	nextWake,
	readyTasks,
	type ScheduleRow,
} from "../src/controller/scheduling.ts";
import type { TaskDefinition } from "../src/types.ts";

const edge = { id: "T-1", contract: "v1", checkIds: ["parse"] };
const graph: TaskDefinition[] = [
	{ id: "T-4", description: "mock", owner: "ui", softDependsOn: [edge] },
	{ id: "T-3", description: "cli", dependsOn: ["T-1"] },
	{ id: "T-1", description: "api", owner: "api" },
	{ id: "T-2", description: "web", dependsOn: ["T-1"] },
];
function rows(tasks = graph): ScheduleRow[] {
	return tasks.map(({ id, owner, dependsOn }) => ({
		id,
		owner,
		state: "todo",
		waitingOn: dependsOn ?? [],
		ownerAvailable: !!owner,
		realInput: false,
	}));
}
it("ranks fan-out and bounds overtaking", () => {
	const r = rows();
	const before = readyTasks(graph, r);
	expect(before.map((x) => [x.id, x.unlocks])).toEqual([
		["T-1", 2],
		["T-4", 0],
	]);
	expect(before[1]?.mockFor).toEqual(["T-1"]);
	expect(nextWake(["ui", "api"], before, new Map())).toBe(1);
	expect(nextWake(["ui", "api"], before, new Map([["ui", 2]]))).toBe(0);
	for (const row of r) row.waitingOn = [];
	Object.assign(r[2]!, { state: "review", realInput: true, submissionVersion: 4 });
	const after = readyTasks(graph, r);
	expect(after.map((x) => x.id)).toEqual(["T-2", "T-3", "T-4"]);
	expect(after[2]?.mockFor).toEqual([]);
	expect(nextWake(["foo", "ui"], after, new Map())).toBe(0);
});
it("invalidates the downstream diamond once", () => {
	const tasks = [
		...graph,
		{ id: "T-5", description: "judge", dependsOn: ["T-2", "T-3"], criteria: ["AC-1"] },
		{ id: "T-6", description: "new", criteria: ["AC-2"] },
	];
	const criteria = ["shared", "other"].map((id, i) => ({
		id: `AC-${i + 1}`,
		owner: "api",
		expected: "ok",
		mandatory: true,
		verification: { procedure: "run", checkIds: [id] },
	}));
	const checks = new DependencyChecks(tasks);
	const r = rows(tasks);
	const changes: ContractChange[] = [];
	const feed: ContractFeed = {
		contractChangesSince: (seq) => changes.filter((c) => c.sequence > seq),
		activeContract: () => ({ revision: changes.length, taskIds: ["T-1", "T-6"] }),
	};
	const state = () =>
		Object.fromEntries(
			checks
				.update(r, criteria, ["parse", "shared", "other", "unrelated"], feed.contractChangesSince(0))
				.map((c) => [c.checkId, c]),
		);
	const before = state();
	expect(before.parse?.waitingFor).toEqual(["T-1"]);
	Object.assign(r[2]!, { state: "review", submissionVersion: 4, realInput: true });
	const real = state();
	expect(real.parse?.waitingFor).toEqual([]);
	expect(real.shared?.key).not.toEqual(before.shared?.key);
	changes.push({ sequence: 1, contractId: "K-1", revision: 1, affectedTaskIds: ["T-1", "T-2"] });
	const first = state();
	expect(first.shared?.key).not.toEqual(real.shared?.key);
	expect(first.other).toEqual(real.other);
	changes.push({ sequence: 2, contractId: "K-1", revision: 2, affectedTaskIds: ["T-1", "T-2", "T-6"] });
	const second = state();
	expect(second.shared?.key).not.toEqual(first.shared?.key);
	expect(second.other?.key).not.toEqual(first.other?.key);
	expect(second.unrelated).toEqual(before.unrelated);
	expect(state()).toEqual(second);
});
it("falls back to required checks for hard-only chains without mappings", () => {
	const tasks = graph.slice(1);
	const checks = new DependencyChecks(tasks);
	const r = rows(tasks);
	const state = () => checks.update(r, [], ["parse"])[0]?.key;
	const before = state();
	r[1]!.submissionVersion = 4;
	const submitted = state();
	expect(submitted).not.toEqual(before);
	r[1]!.submissionVersion = undefined;
	expect(state()).not.toEqual(submitted);
	r[1]!.submissionVersion = 7;
	expect(state()).not.toEqual(submitted);
	expect(checks.update(r, [], [])).toEqual([]);
});
