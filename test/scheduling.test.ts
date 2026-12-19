import { expect, it } from "vitest";
import { nextWake, readyTasks, type ScheduleRow } from "../src/controller/scheduling.ts";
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
