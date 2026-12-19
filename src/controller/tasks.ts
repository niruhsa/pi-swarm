// One run's registry. No board replay, filesystem inference or automatic dispatch.
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { printable } from "../plan.ts";
import type { TaskOperation, TaskState } from "../task-tools.ts";
import type { DeliveryRevision, SwarmPlan, TaskDefinition } from "../types.ts";

type Mutation = Extract<TaskOperation, { expectedVersion: number }>;
type Filter = Extract<TaskOperation, { op: "list_tasks" }>;
export interface Contribution {
	value: string;
	status: "delivered" | "draft";
}
interface Submission {
	actor: string;
	at: string;
	note: string;
	revision?: DeliveryRevision;
	contributions?: Contribution[];
}
interface Assessment {
	criterionId: string;
	criterionRevision: number;
	assessmentId: string;
	attemptIds: string[];
}
interface Verdict {
	revision: DeliveryRevision;
	assessments: Assessment[];
}
interface Change {
	actor: string;
	at: string;
	version: number;
	state: TaskState;
	owner?: string;
	note?: string;
	submission?: Submission;
	verdict?: Verdict;
	findingIds?: string[];
}
interface Row extends TaskDefinition {
	owner?: string;
	version: number;
	state: TaskState;
	blocker?: string;
	submission?: Submission;
	verdict?: Verdict;
	history: Change[];
	truncated: number;
}
interface State {
	schemaVersion: 1;
	serial: number;
	rows: Row[];
}
export interface Delivery {
	revision?: DeliveryRevision;
	unavailable?: string;
}
const HISTORY = 16;
const submitted = (s: TaskState) => s === "review" || s === "verified" || s === "done";
const reason = (text?: string) => {
	if (!printable(text, 500)) throw new Error("Supply a concrete note (1–500 printable characters)");
	return text.trim();
};

function waitingOn(row: Row, rows: Row[]) {
	return (row.dependsOn ?? []).flatMap((id) => {
		const dep = rows.find((r) => r.id === id)!;
		return submitted(dep.state) ? [] : [{ id, state: dep.state }];
	});
}

function changed(row: Row, patch: Partial<Row>, actor: string, note?: string): Row {
	const event: Change = {
		actor,
		note,
		at: new Date().toISOString(),
		version: row.version + 1,
		state: patch.state ?? row.state,
		owner: patch.owner ?? row.owner,
		// Keep the original provenance when replacing or withdrawing a submission or verdict.
		submission: "submission" in patch ? row.submission : undefined,
		verdict: "verdict" in patch ? row.verdict : undefined,
	};
	return {
		...row,
		...patch,
		version: event.version,
		history: [...row.history.slice(1 - HISTORY), event],
		truncated: row.truncated + Number(row.history.length === HISTORY),
	};
}

/** Synchronous stage → persist → publish. Callers do all observations and admission checks before entering. */
export class TaskRegistry {
	private state: State;
	constructor(
		private dir: string,
		private plan: SwarmPlan,
		private available: (id: string) => boolean,
	) {
		const rows = plan.tasks!.map((t): Row => ({ ...t, state: "todo", version: 1, history: [], truncated: 0 }));
		rows.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
		this.state = { schemaVersion: 1, serial: 0, rows };
	}
	get serial() {
		return this.state.serial;
	}
	initialize() {
		this.publish(this.state);
	}
	private publish(next: State) {
		const file = join(this.dir, "tasks.json");
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
			renameSync(tmp, file);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
		this.state = next;
	}
	private eligible(id: string) {
		if (!this.plan.members.some((m) => m.id === id && m.role !== "monitor") || !this.available(id))
			throw new Error(`Ineligible or unavailable task member @${id}`);
	}
	private get(id: string) {
		const row = this.state.rows.find((t) => t.id === id);
		if (!row) throw new Error(`Unknown task ${id}`);
		return row;
	}
	private view(row: Row, delivery: Delivery) {
		return {
			...row,
			ownerAvailable: row.owner ? this.available(row.owner) : undefined,
			waitingOn: waitingOn(row, this.state.rows),
			stale: !!row.submission?.revision && row.submission.revision.token !== delivery.revision?.token,
		};
	}
	list(actor: string, filter: Filter, delivery: Delivery = {}) {
		const owner = filter.owner === "mine" ? actor : filter.owner;
		const rows = this.state.rows.filter(
			(t) =>
				(!filter.id || t.id === filter.id) &&
				(!owner || t.owner === owner) &&
				(!filter.state || t.state === filter.state),
		);
		return structuredClone({ serial: this.serial, ...delivery, rows: rows.map((row) => this.view(row, delivery)) });
	}
	help(actor: string, req: Extract<TaskOperation, { op: "request_help" }>) {
		const row = this.get(req.id);
		this.eligible(actor);
		if (actor !== row.owner && actor !== "coordinator") throw new Error("Only owner or coordinator can request help");
		const to = req.to ?? "coordinator";
		if (to === actor) throw new Error("Specify a teammate for help");
		this.eligible(to);
		return {
			to,
			key: `${actor}:${row.id}:${row.version}`,
			text: `${row.id} v${row.version} help: ${reason(req.reason)}`,
		};
	}
	mutate(actor: string, req: Mutation, delivery: Delivery = {}, contributions?: Contribution[]) {
		this.eligible(actor);
		const row = this.get(req.id);
		if (row.version !== req.expectedVersion)
			throw new Error(
				`${row.id} now v${row.version}, ${row.owner ? `@${row.owner}` : "unassigned"} · ${row.state}; list_tasks again`,
			);
		const owner = actor === row.owner;
		const coordinator = actor === "coordinator";
		const { state } = row;
		const ready = () => {
			const deps = waitingOn(row, this.state.rows);
			if (deps.length) throw new Error(`Blocked by ${deps.map((d) => d.id).join(", ")}`);
		};
		let patch: Partial<Row> | undefined;
		const note = "note" in req && req.note !== undefined ? reason(req.note) : undefined;
		switch (req.op) {
			case "claim_task":
				if (state === "todo" && (!row.owner || owner)) patch = { state: "claimed", owner: actor };
				break;
			case "handoff_task":
				this.eligible(req.to);
				if ((owner || coordinator) && state !== "verified" && state !== "done" && row.owner !== req.to && note)
					patch = { owner: req.to, state: state === "todo" ? "claimed" : state };
				break;
			case "update_task":
				if (req.action === "reopen" && coordinator && submitted(state) && note)
					patch = { state: "changes_requested", submission: undefined, verdict: undefined };
				if (!owner) break;
				if (req.action === "block" && (state === "claimed" || state === "in_progress") && note)
					patch = { state: "blocked", blocker: note };
				if (
					(req.action === "start" && state === "claimed") ||
					(req.action === "resume" && (state === "blocked" || state === "changes_requested"))
				) {
					ready();
					patch = { state: "in_progress", blocker: undefined };
				}
				break;
			case "complete_task": {
				ready();
				const revision = delivery.revision;
				if (
					state === "verified" &&
					coordinator &&
					!req.contributions &&
					revision &&
					row.verdict?.revision.token === revision.token
				)
					patch = { state: "done" };
				const refresh = state === "review" && revision && revision.token !== row.submission?.revision?.token;
				if (owner && (state === "in_progress" || refresh) && note)
					patch = {
						state: "review",
						submission: { actor, note, at: new Date().toISOString(), revision, contributions },
					};
				break;
			}
		}
		if (!patch)
			throw new Error(`${req.op} not allowed for @${actor} on ${row.id} (${state}); check owner, action and note`);
		const next = changed(row, patch, actor, note);
		this.publish({ ...this.state, serial: this.serial + 1, rows: this.state.rows.map((r) => (r === row ? next : r)) });
		return structuredClone(this.view(next, delivery));
	}
}
