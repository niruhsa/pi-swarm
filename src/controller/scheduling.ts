import type { TaskState } from "../task-tools.ts";
import type { AcceptanceCriterion, TaskDefinition } from "../types.ts";
import type { Receipt } from "./verification.ts";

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

export type ContractChange = {
	readonly sequence: number;
	readonly contractId: string;
	readonly revision: number;
	readonly affectedTaskIds: readonly string[];
};
export interface ContractFeed {
	contractChangesSince(sequence: number): readonly ContractChange[];
	activeContract(id: string): { readonly revision: number; readonly taskIds: readonly string[] } | undefined;
}
export type CheckState = { checkId: string; key: string; waitingFor: readonly string[] };
export interface DependencyEvidence {
	setDependencyState(checkId: string, key: string, waitingFor: readonly string[]): void;
	dependencyCurrent(receipt: Readonly<Receipt>): boolean;
	waitingForInputs(checkId: string): readonly string[];
}

/** The graph is immutable. Only the mapping from a criterion to its checks can change. */
export class DependencyChecks {
	private paths = new Map<string, TaskDefinition[]>();
	private sequences = new Map<string, number>();
	private producers = new Map<string, string[]>();
	producersFor(checkId: string): readonly string[] {
		return this.producers.get(checkId) ?? [];
	}
	private inputs = new Map<string, string[]>();
	constructor(private tasks: readonly TaskDefinition[]) {
		for (const root of tasks) {
			const ids = new Set([root.id]);
			for (const id of ids)
				for (const t of tasks) {
					if (t.dependsOn?.includes(id) || t.softDependsOn?.some((e) => e.id === id)) ids.add(t.id);
				}
			this.paths.set(
				root.id,
				tasks.filter((t) => ids.has(t.id)),
			);
		}
	}
	softInputs(checkId: string): readonly string[] {
		return this.inputs.get(checkId) ?? [];
	}
	update(
		rows: readonly ScheduleRow[],
		criteria: readonly AcceptanceCriterion[],
		requiredCheckIds: readonly string[],
		changes: readonly ContractChange[] = [],
	): readonly CheckState[] {
		const bindings = new Map(criteria.map((c) => [c.id, c.verification.checkIds]));
		const mapped = new Map<string, Set<string>>();
		const producers = this.producers;
		producers.clear();
		const byId = new Map(rows.map((r) => [r.id, r]));
		this.inputs.clear();
		const soft = new Set(this.tasks.flatMap((t) => t.softDependsOn?.map((e) => e.id) ?? []));
		for (const [id, path] of this.paths) {
			const checks = new Set(
				path.flatMap((t) => [
					...(t.softDependsOn ?? []).flatMap((e) => e.checkIds),
					...(t.criteria ?? []).flatMap((c) => bindings.get(c) ?? []),
				]),
			);
			mapped.set(id, checks);
			if (path.length === 1) continue;
			for (const check of checks.size ? checks : requiredCheckIds) {
				const ids = producers.get(check) ?? [];
				ids.push(id);
				producers.set(check, ids);
			}
		}
		for (const event of changes) {
			const affected = new Set(event.affectedTaskIds.flatMap((id) => [...(mapped.get(id) ?? [])]));
			for (const id of affected.size ? affected : requiredCheckIds)
				this.sequences.set(id, Math.max(this.sequences.get(id) ?? 0, event.sequence));
		}
		const checks = new Set([
			...requiredCheckIds,
			...criteria.flatMap((c) => c.verification.checkIds),
			...producers.keys(),
		]);
		return [...checks].map((checkId) => {
			const ids = (producers.get(checkId) ?? []).sort();
			const inputs = ids.filter((id) => soft.has(id));
			this.inputs.set(checkId, inputs);
			const waitingFor = inputs.filter((id) => !byId.get(id)?.realInput);
			const key = JSON.stringify([
				this.sequences.get(checkId) ?? 0,
				ids.map((id) => [id, byId.get(id)?.submissionVersion ?? "withdrawn"]),
			]);
			return { checkId, key, waitingFor };
		});
	}
}
