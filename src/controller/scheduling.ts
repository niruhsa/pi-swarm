import type { TaskState } from "../task-tools.ts";
import type { TaskDefinition } from "../types.ts";

export type ScheduleRow = {
	id: string;
	owner?: string;
	state: TaskState;
	waitingOn: readonly string[];
	ownerAvailable: boolean;
	submissionVersion?: number;
	realInput: boolean;
};
export type ReadyTask = { id: string; owner?: string; unlocks: number; mockFor: readonly string[] };
export const taskOrder = (a: { id: string }, b: { id: string }) => Number(a.id.slice(2)) - Number(b.id.slice(2));

export function readyTasks(tasks: readonly TaskDefinition[], rows: readonly ScheduleRow[]): ReadyTask[] {
	const byId = new Map(rows.map((r) => [r.id, r]));
	const scores = new Map<string, number>();
	for (const { waitingOn } of rows) {
		const last = waitingOn[0];
		if (last && waitingOn.length === 1) scores.set(last, (scores.get(last) ?? 0) + 1);
	}
	return tasks
		.flatMap((t) => {
			const row = byId.get(t.id);
			if (!row || row.waitingOn.length || !["todo", "claimed", "in_progress", "changes_requested"].includes(row.state))
				return [];
			const mockFor = (t.softDependsOn ?? []).filter((e) => !byId.get(e.id)?.realInput).map((e) => e.id);
			return [{ id: t.id, owner: row.ownerAvailable ? row.owner : undefined, unlocks: scores.get(t.id) ?? 0, mockFor }];
		})
		.sort((a, b) => b.unlocks - a.unlocks || taskOrder(a, b));
}

export function nextWake(
	queue: readonly string[],
	ready: readonly ReadyTask[],
	bypasses: ReadonlyMap<string, number>,
): number {
	const forced = queue.findIndex((id) => (bypasses.get(id) ?? 0) >= 2);
	if (forced >= 0) return forced;
	const scores = new Map<string, number>();
	for (const { owner, unlocks } of ready) if (owner) scores.set(owner, Math.max(scores.get(owner) ?? 0, unlocks));
	let best = -1,
		score = -1;
	queue.forEach((id, i) => {
		const value = scores.get(id) ?? 0;
		if (value > score) {
			score = value;
			best = i;
		}
	});
	return best;
}
