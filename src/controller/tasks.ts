// One run's registry. No board replay, filesystem inference or automatic dispatch.
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasFileAccess, printable, taskPath, validateTaskOwner } from "../plan.ts";
import type { TaskOperation, TaskState } from "../task-tools.ts";
import type { DeliveryRevision, SwarmPlan, TaskDefinition } from "../types.ts";
import type { AcceptanceSnapshot } from "./acceptance.ts";
import type { Issue } from "./corrections.ts";
import { type Access, type Holding, holdings, liveAccess } from "./ownership.ts";
import type { Finding } from "./review.ts";
import type { ScheduleRow } from "./scheduling.ts";
import type { InputRef } from "./task-delivery.ts";

export type AccessMutation = Extract<TaskOperation, { op: "reserve_file" | "grant_file" }>;
type Mutation = Exclude<Extract<TaskOperation, { expectedVersion: number }>, AccessMutation>;
type Filter = Extract<TaskOperation, { op: "list_tasks" }>;
export interface Contribution {
	value: string;
	status: "delivered" | "draft";
}
interface Submission {
	version?: number;
	inputs?: readonly InputRef[];
	actor: string;
	at: string;
	note: string;
	revision?: DeliveryRevision;
	contributions?: Contribution[];
	/** A draft cannot be upgraded by repeating a submission without landing new work. */
	draftAt?: DeliveryRevision;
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
	gapIds?: string[];
}
interface Row extends TaskDefinition {
	access?: Access[];
	owner?: string;
	version: number;
	state: TaskState;
	blocker?: string;
	scope: Record<string, number>;
	correctionFailures?: Record<string, string>;
	openFindings: Record<string, string>;
	gapIds: string[];
	staleProof?: boolean;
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
export interface TaskFacts extends Delivery {
	acceptance?: AcceptanceSnapshot;
	open?: readonly Finding[];
	corrections?: readonly Issue[];
}
export type TaskSummary = ReturnType<TaskRegistry["summary"]>;
export type TaskSnapshot = ReturnType<TaskRegistry["snapshot"]>;
const HISTORY = 16;
const submitted = (s: TaskState) => s === "review" || s === "verified" || s === "done";
const reason = (text?: string) => {
	if (!printable(text, 500)) throw new Error("Supply a concrete note (1–500 printable characters)");
	return text.trim();
};

function waitingOn(row: Row, rows: Row[], scheduled = false) {
	const memo = new Map<string, boolean>();
	function usable(dep: Row): boolean {
		const cached = memo.get(dep.id);
		if (cached !== undefined) return cached;
		const ready =
			submitted(dep.state) &&
			!Object.keys(dep.openFindings).length &&
			!dep.gapIds.length &&
			(!scheduled || (dep.dependsOn ?? []).every((id) => usable(rows.find((r) => r.id === id)!)));
		memo.set(dep.id, ready);
		return ready;
	}
	return (row.dependsOn ?? []).flatMap((id) => {
		const dep = rows.find((r) => r.id === id)!;
		return usable(dep) ? [] : [{ id, state: dep.state }];
	});
}

function changed(row: Row, patch: Partial<Row>, actor: string, note?: string, preview = false): Row {
	const event: Change = {
		actor,
		note,
		at: preview ? "pending" : new Date().toISOString(),
		version: row.version + 1,
		findingIds: patch.openFindings
			? [...new Set([...Object.keys(row.openFindings), ...Object.keys(patch.openFindings)])]
			: undefined,
		gapIds: patch.gapIds?.length ? patch.gapIds : undefined,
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

/** Fold only committed, scoped facts. A change of source withdraws proof, not the handoff. */
function reconcile(row: Row, facts: TaskFacts, preview = false): Row {
	const { revision, acceptance } = facts;
	const linked = acceptance?.rows.filter((a) => row.criteria?.includes(a.criterion.id)) ?? [];
	const edited = linked.some((a) => row.scope[a.criterion.id] !== a.criterionRevision);
	const scope = edited ? Object.fromEntries(linked.map((a) => [a.criterion.id, a.criterionRevision])) : row.scope;
	const open = (facts.open ?? []).filter((f) => f.taskId === row.id && f.status === "open");
	const openFindings = Object.fromEntries(
		open.map((f) => [f.findingId, f.rechecks.at(-1)?.candidateId ?? f.candidateId]),
	);
	const current = linked.flatMap((a) =>
		a.assessmentCurrent && a.assessment && a.assessment.revision.token === revision?.token ? [a.assessment] : [],
	);
	const gapIds = current.filter((a) => a.kind === "gap").map((a) => a.id);
	const failures = facts.corrections?.filter(
		(i) => i.taskId === row.id && row.correctionFailures?.[i.id] !== i.failureId,
	);
	const defect =
		!!failures?.length ||
		gapIds.some((id) => !row.gapIds.includes(id)) ||
		Object.keys(openFindings).some((id) => openFindings[id] !== row.openFindings[id]);
	const patch: Partial<Row> = {};
	if (failures?.length)
		patch.correctionFailures = {
			...row.correctionFailures,
			...Object.fromEntries(failures.map((i) => [i.id, i.failureId])),
		};
	if (edited) patch.scope = scope;
	if (defect || open.length !== Object.keys(row.openFindings).length) patch.openFindings = openFindings;
	if (gapIds.join() !== row.gapIds.join()) patch.gapIds = gapIds;
	if ((edited || defect) && submitted(row.state)) {
		Object.assign(patch, { state: "changes_requested", submission: undefined, verdict: undefined, staleProof: false });
	} else if (submitted(row.state)) {
		const eligible =
			revision &&
			row.submission?.revision?.token === revision.token &&
			!open.length &&
			!gapIds.length &&
			current.length > 0 &&
			current.length === row.criteria?.length &&
			current.every((a) => a.kind === "verified" && a.attemptIds.length);
		if (revision && eligible) {
			const assessments = current.map(({ criterionId, criterionRevision, id, attemptIds }) => ({
				criterionId,
				criterionRevision,
				assessmentId: id,
				attemptIds,
			}));
			if (
				row.verdict?.assessments.map((a) => a.assessmentId).join() !== assessments.map((a) => a.assessmentId).join()
			) {
				patch.verdict = { revision, assessments };
				patch.staleProof = false;
				// A clarified verifier note gets a new assessment ID without changing the proof.
				const sameAttempts = row.verdict?.assessments.every(
					(a, i) => a.attemptIds.join() === assessments[i]?.attemptIds.join(),
				);
				if (row.state !== "done" || !sameAttempts) patch.state = "verified";
			}
		} else if (row.verdict) {
			patch.state = "review";
			patch.verdict = undefined;
			patch.staleProof = true;
		}
	}
	if (!Object.keys(patch).length) return row;
	const note = edited
		? "Approved scope changed"
		: defect
			? "Scoped changes requested"
			: patch.verdict
				? "Current scoped assessments"
				: patch.staleProof
					? "Proof stale"
					: "Scoped blockers updated";
	return changed(row, patch, "controller", note, preview);
}

/** Synchronous stage → persist → publish. Callers do all observations and admission checks before entering. */
export class TaskRegistry {
	private state: State;
	constructor(
		private dir: string,
		private plan: SwarmPlan,
		private available: (id: string) => boolean,
		private clock: () => number = Date.now,
	) {
		const rows = plan.tasks!.map(
			(t): Row => ({
				...t,
				...(t.fileAccess ? { access: t.fileAccess.map((a) => ({ ...a })) } : {}),
				state: "todo",
				version: 1,
				history: [],
				truncated: 0,
				scope: Object.fromEntries((t.criteria ?? []).map((id) => [id, 1])),
				openFindings: {},
				gapIds: [],
			}),
		);
		rows.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
		this.state = { schemaVersion: 1, serial: 0, rows };
	}
	get serial() {
		return this.state.serial;
	}
	initialize() {
		try {
			this.publish(this.state);
		} catch (err) {
			this.failure = `Task initialization failed: ${(err as Error).message}`;
			throw err;
		}
	}
	holdings(): Holding[] {
		return holdings(this.state.rows, this.clock());
	}
	private active(row: Row) {
		return (
			row.state !== "todo" &&
			!submitted(row.state) &&
			this.plan.members.some((m) => m.id === row.owner && m.role === "worker")
		);
	}
	// Derive ranks once, from the final rows of a real publication. Never during projection.
	private stage(rows: Row[], serial: number, now: number) {
		return rows.map((row, i) => {
			if (!row.access) return row;
			const active = this.active(row);
			const sameOwner = row.owner === this.state.rows[i]!.owner;
			const access = liveAccess(row.access, now).flatMap((a) => {
				if (a.expiresAt !== undefined && (!active || !sameOwner)) return [];
				return active ? [{ ...a, rank: a.rank ?? serial }] : [{ path: a.path, mode: a.mode }];
			});
			return { ...row, access };
		});
	}
	private publish(next: State, now = this.clock()) {
		if (hasFileAccess(this.plan)) next = { ...next, rows: this.stage(next.rows, next.serial, now) };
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
	isPrerequisite(id: string) {
		return (
			!!this.plan.scheduling &&
			this.state.rows.some((r) => r.dependsOn?.includes(id) || r.softDependsOn?.some((e) => e.id === id))
		);
	}
	inputs(id: string): readonly InputRef[] {
		return structuredClone(this.get(id).submission?.inputs ?? []);
	}
	scheduleRows(): readonly ScheduleRow[] {
		return this.state.rows.map((row) => ({
			id: row.id,
			owner: row.owner,
			state: row.state,
			waitingOn: waitingOn(row, this.state.rows, this.plan.scheduling).map((d) => d.id),
			ownerAvailable: !!row.owner && this.available(row.owner),
			submissionVersion: row.submission?.version,
			realInput: submitted(row.state) && !!row.submission?.inputs?.length,
		}));
	}
	resolve(id: string) {
		const row = this.state.rows.find((t) => t.id === id);
		if (!row) return undefined;
		const worker = this.plan.members.find((m) => m.role === "worker" && m.id === row.owner);
		return { worker: worker && this.available(worker.id) ? worker.id : undefined };
	}
	linked(ids: string[]) {
		return this.state.rows
			.filter((t) => t.criteria?.some((id) => ids.includes(id)))
			.map(({ id, owner }) => ({ id, owner }));
	}
	private failure?: string;
	/** Recompute on every upstream event, before mutation and at shutdown. Fail closed without reverting the source fact. */
	sync(facts: TaskFacts) {
		const rows = this.state.rows.map((r) => reconcile(r, facts));
		const updates = rows.filter((r, i) => r !== this.state.rows[i]);
		try {
			if (updates.length || this.failure)
				this.publish({ ...this.state, serial: this.serial + Number(!!updates.length), rows });
			this.failure = undefined;
		} catch (err) {
			this.failure = `Task reconciliation not saved: ${(err as Error).message}`;
			throw new Error(this.failure);
		}
		return updates.map((r) => `${r.id} v${r.version} ${r.state}`);
	}
	private view(row: Row, delivery: TaskFacts, rows = this.state.rows) {
		const results = delivery.acceptance?.rows.flatMap((a) => {
			if (!row.criteria?.includes(a.criterion.id) || !a.assessment) return [];
			const { id, criterionId, criterionRevision, kind, revision, attemptIds } = a.assessment;
			return [
				{ assessmentId: id, criterionId, criterionRevision, kind, revision, attemptIds, current: a.assessmentCurrent },
			];
		});
		return {
			...row,
			...(row.access ? { access: liveAccess(row.access, this.clock()) } : {}),
			...(results?.length ? { results } : {}),
			...this.status(row, delivery, rows),
		};
	}
	private status(row: Row, delivery: Delivery, rows: Row[]) {
		return {
			ownerAvailable: row.owner ? this.available(row.owner) : undefined,
			waitingOn: waitingOn(row, rows, this.plan.scheduling),
			stale:
				!!row.staleProof || (!!row.submission?.revision && row.submission.revision.token !== delivery.revision?.token),
			trackingOnly: !row.criteria?.length || (!!row.submission && !row.submission.revision),
		};
	}
	/** Reads project freshness without a write, notice or new turn. Never project an unsaved promotion. */
	private project(facts: TaskFacts) {
		return this.state.rows.map((row) => {
			const next = reconcile(row, facts, true);
			if (this.failure && next !== row && next.state === "verified")
				return { ...next, state: "review" as const, verdict: undefined, staleProof: true };
			return next;
		});
	}
	/** Detached board data only: don't copy history, raw errors or the evidence ledger on every refresh. */
	snapshot(facts: TaskFacts) {
		const all = this.project(facts);
		const rows = all.map((row) => {
			const { submission } = row;
			return {
				id: row.id,
				description: row.description,
				state: row.state,
				version: row.version,
				owner: row.owner,
				dependsOn: row.dependsOn,
				blocker: row.blocker,
				criteria: row.criteria,
				files: row.files,
				gapIds: row.gapIds,
				findingIds: Object.keys(row.openFindings),
				...this.status(row, facts, all),
				submission: submission && {
					actor: submission.actor,
					note: submission.note,
					revision: submission.revision?.token,
					contributions: submission.contributions,
				},
			};
		});
		return structuredClone({ serial: this.serial, gap: !!this.failure, rows });
	}
	list(actor: string, filter: Filter, facts?: TaskFacts) {
		const owner = filter.owner === "mine" ? actor : filter.owner;
		const delivery = { revision: facts?.revision, unavailable: facts?.unavailable };
		const all = facts ? this.project(facts) : this.state.rows;
		const rows = all.filter(
			(t) =>
				(!filter.id || t.id === filter.id) &&
				(!owner || t.owner === owner) &&
				(!filter.state || t.state === filter.state),
		);
		return structuredClone({
			serial: this.serial,
			...delivery,
			gap: this.failure,
			...(hasFileAccess(this.plan)
				? { holdings: this.holdings().filter((h) => rows.some((r) => r.id === h.taskId)) }
				: {}),
			rows: rows.map((row) => this.view(row, facts ?? {}, all)),
		});
	}
	summary(facts: TaskFacts) {
		const { rows, ...meta } = this.list("coordinator", { op: "list_tasks" }, facts);
		return {
			schemaVersion: 1,
			path: "tasks.json",
			...meta,
			counts: {
				unfinished: rows.filter((r) => r.state !== "done").length,
				blocked: rows.filter(
					(r) =>
						r.blocker ||
						r.waitingOn.length ||
						r.gapIds.length ||
						Object.keys(r.openFindings).length ||
						r.state === "changes_requested",
				).length,
				stale: rows.filter((r) => r.stale).length,
			},
			rows: rows.map(
				({ id, state, version, owner, stale, verdict, blocker, openFindings, gapIds, waitingOn, trackingOnly }) => ({
					id,
					state,
					version,
					owner,
					stale,
					verdict,
					blocker,
					openFindings,
					gapIds,
					waitingOn,
					trackingOnly,
				}),
			),
		};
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
	changeAccess(actor: string, req: AccessMutation): { rows: Row[]; holdings: Holding[] } {
		if (!hasFileAccess(this.plan)) throw new Error("File access disabled");
		this.eligible(actor);
		const now = this.clock();
		const source = this.get(req.id);
		const coordinator = actor === "coordinator";
		if (!this.active(source) || (!coordinator && actor !== source.owner) || source.version !== req.expectedVersion)
			throw new Error("Expected active worker task, current version and owner or coordinator");
		const path = taskPath(req.path);
		const note = reason(req.note);
		const serial = this.serial + 1;
		const current = holdings(this.state.rows, now).filter((h) => h.path === path && h.status === "held");
		const updates: Row[] = [];
		const access = liveAccess(source.access ?? [], now);
		const entry = access.find((a) => a.path === path);
		const without = access.filter((a) => a.path !== path);
		if (req.op === "reserve_file") {
			const minutes = req.minutes;
			if (!Number.isInteger(minutes) || minutes < 0 || minutes > 30) throw new Error("Expected 0–30 whole minutes");
			if (minutes === 0) {
				if (!entry?.expiresAt || (coordinator && this.available(source.owner!)))
					throw new Error("Only cancel your live reservation or recover one for an unavailable worker");
			} else {
				if (coordinator || entry || current.length || access.length >= 32)
					throw new Error("Worker must reserve a free new path within the task limit");
				without.push({ path, mode: "exclusive", expiresAt: now + minutes * 60000, rank: serial });
			}
			updates.push(
				changed(
					source,
					{ access: without },
					actor,
					`${minutes ? "reserve" : "cancel"} ${JSON.stringify(path)} (${minutes} min) · ${note}`,
				),
			);
		} else {
			const target = this.get(req.toTask);
			if (
				target === source ||
				!this.active(target) ||
				!this.available(target.owner!) ||
				target.version !== req.expectedTargetVersion
			)
				throw new Error("Expected a different active task with an available worker and current target version");
			if (!entry || entry.expiresAt !== undefined || !current.some((h) => h.taskId === source.id))
				throw new Error("Only a permanent holder can grant access");
			const other = liveAccess(target.access ?? [], now);
			const prior = other.find((a) => a.path === path);
			if (prior?.mode === "read-only" || prior?.expiresAt !== undefined || (!prior && other.length >= 32))
				throw new Error("Ineligible target path or task limit reached");
			const share = req.action === "share";
			if (share) without.push({ ...entry, mode: "shared" });
			const received = other.filter((a) => a.path !== path);
			received.push({ path, mode: share ? "shared" : entry.mode, rank: share ? (prior?.rank ?? serial) : entry.rank });
			const history = (peer: Row) => `${req.action} ${JSON.stringify(path)} with ${peer.id} · ${note}`;
			updates.push(
				changed(source, { access: without }, actor, history(target)),
				changed(target, { access: received }, actor, history(source)),
			);
		}
		const rows = this.state.rows.map((r) => updates.find((u) => u.id === r.id) ?? r);
		const proposed = holdings(rows, now).filter((h) => h.path === path);
		const held = (id: string) => proposed.some((h) => h.taskId === id && h.status === "held");
		if (req.op === "grant_file" && (!held(req.toTask) || held(req.id) !== (req.action === "share")))
			throw new Error("Conflicting file grant");
		this.publish({ ...this.state, serial, rows }, now);
		return structuredClone({ rows: updates.map((u) => this.get(u.id)), holdings: proposed });
	}
	mutate(
		actor: string,
		req: Mutation,
		delivery: TaskFacts = {},
		contributions?: Contribution[],
		inputs?: readonly InputRef[],
	) {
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
			const deps = waitingOn(row, this.state.rows, this.plan.scheduling);
			if (deps.length) throw new Error(`Blocked by ${deps.map((d) => d.id).join(", ")}`);
		};
		let patch: Partial<Row> | undefined;
		const note = "note" in req && req.note !== undefined ? reason(req.note) : undefined;
		switch (req.op) {
			case "claim_task":
				validateTaskOwner(this.plan, row.id, actor);
				if (state === "todo" && (!row.owner || owner)) patch = { state: "claimed", owner: actor };
				break;
			case "handoff_task":
				this.eligible(req.to);
				validateTaskOwner(this.plan, row.id, req.to);
				if ((owner || coordinator) && state !== "verified" && state !== "done" && row.owner !== req.to && note)
					patch = { owner: req.to, state: state === "todo" ? "claimed" : state };
				break;
			case "update_task":
				if (req.action === "reopen" && coordinator && submitted(state) && note)
					patch = { state: "changes_requested", submission: undefined, verdict: undefined, staleProof: false };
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
				const refresh =
					state === "review" &&
					revision &&
					revision.token !== (row.submission?.revision ?? row.submission?.draftAt)?.token;
				const draft = contributions?.some((c) => c.status === "draft");
				if (owner && (state === "in_progress" || refresh) && note) {
					if (this.isPrerequisite(row.id)) {
						const soft = this.state.rows.some((t) => t.softDependsOn?.some((e) => e.id === row.id));
						if ((soft || contributions?.length) && (!contributions?.length || inputs?.length !== contributions.length))
							throw new Error("Submit landed worker contributions for this prerequisite");
					}
					patch = {
						state: "review",
						staleProof: false,
						submission: {
							...(this.plan.scheduling ? { version: row.version + 1, inputs: structuredClone(inputs) } : {}),
							actor,
							note,
							at: new Date().toISOString(),
							...(draft ? { draftAt: revision } : { revision }),
							contributions,
						},
					};
				}
				break;
			}
		}
		if (!patch)
			throw new Error(`${req.op} not allowed for @${actor} on ${row.id} (${state}); check owner, action and note`);
		const staged = changed(row, patch, actor, note);
		const next = patch.submission ? reconcile(staged, delivery) : staged;
		this.publish({ ...this.state, serial: this.serial + 1, rows: this.state.rows.map((r) => (r === row ? next : r)) });
		return structuredClone(this.view(this.get(row.id), delivery));
	}
}
