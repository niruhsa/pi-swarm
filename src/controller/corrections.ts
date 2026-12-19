import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckDefinition, DeliveryRevision, MemberId } from "../types.ts";
import type { AcceptanceSnapshot } from "./acceptance.ts";
import type { Actor, Binding, Receipt, Verification } from "./verification.ts";
export type FailureKind = "unclassified" | "environment" | "uncertain" | "implementation";
export type Stage = "route" | "repair" | "retest" | "diagnose" | "decide" | "guidance" | "closed" | "superseded";
export type Defect = { checkId: string; binding?: Binding; taskId?: string; owner?: MemberId; reportedBy: MemberId } & {
	severity: "high" | "normal";
	expected: string;
	actual: string;
	reproduction: string;
} & { failureId: string; failedAt: DeliveryRevision };
export type Issue = Defect & {
	id: string;
	version: number;
	stage: Stage;
	repairs: 0 | 1 | 2;
	diagnosisUsed: boolean;
} & {
	handoff?: { reproduced: string; regression: string; summary: string };
	diagnosis?: string;
	escalation?: "pending" | "failed" | "budget" | "unavailable" | "escalated";
	guidance?: string;
	fix?: DeliveryRevision;
	afterAttempt?: number;
	batch?: string[];
	closure?: { revision: DeliveryRevision; attemptIds: string[]; verifier: MemberId };
};
export type Observation = { attemptId: string; kind: FailureKind; note?: string; binding?: Binding };
export type CorrectionSnapshot = { schemaVersion: 1; serial: number; error?: string } & {
	observations: Observation[];
	issues: Issue[];
	history: Transition[];
};

interface Transition extends Actor {
	at: string;
	attemptId: string;
	revision: DeliveryRevision;
	reason: string;
	issue?: Issue;
	binding?: Binding;
}
export const sameBinding = (a?: Binding, b?: Binding) =>
	a?.criterionId === b?.criterionId && a?.criterionRevision === b?.criterionRevision;

export function sameDelivery(a: DeliveryRevision, b: DeliveryRevision) {
	return a.kind === "git"
		? b.kind === "git" && a.commit === b.commit
		: b.kind === "folder" && a.manifest === b.manifest;
}
export function reruns(issues: readonly Issue[], checks: readonly CheckDefinition[], acceptance?: AcceptanceSnapshot) {
	const targets = new Set(issues.map((i) => i.checkId));
	const related = new Set<string>();
	for (const row of acceptance?.rows ?? []) {
		if (
			row.waiver ||
			!issues.some(
				(i) => i.binding?.criterionId === row.criterion.id && i.binding.criterionRevision === row.criterionRevision,
			)
		)
			continue;
		for (const id of row.criterion.verification.checkIds) related.add(id);
	}
	return {
		first: checks.filter((c) => targets.has(c.id)).map((c) => c.id),
		// biome-ignore lint/suspicious/noThenProperty: The ordered second group is an array, never a thenable.
		then: checks.filter((c) => !targets.has(c.id) && (c.required || related.has(c.id))).map((c) => c.id),
	};
}

/** A batch shares a handoff boundary and a single, deduplicated sequence of receipts. */
export function retestProof(
	issues: readonly Issue[],
	v: Verification,
	revision: DeliveryRevision,
	acceptance: AcceptanceSnapshot | undefined,
	assigned: (r: Readonly<Receipt>) => boolean,
) {
	const { first, then } = reruns(issues, v.checks, acceptance);
	const order = [...first, ...then],
		ids: string[] = [];
	let boundary = Math.max(...issues.map((i) => i.afterAttempt ?? 0));
	for (const checkId of order) {
		const bindings: (Binding | undefined)[] = [];
		for (const row of acceptance?.rows ?? []) {
			if (
				row.criterion.verification.checkIds.includes(checkId) &&
				!row.waiver &&
				issues.some(
					(i) => i.binding?.criterionId === row.criterion.id && i.binding.criterionRevision === row.criterionRevision,
				)
			)
				bindings.push({ criterionId: row.criterion.id, criterionRevision: row.criterionRevision });
		}
		if (!bindings.length || v.checks.some((c) => c.id === checkId && c.required)) bindings.push(undefined);
		const r = v.latest(checkId, bindings[0]);
		if (!r || Number(r.attemptId.slice(2)) <= boundary) break;
		const current = bindings.every((binding) => {
			const latest = v.latest(checkId, binding);
			return (
				latest?.attemptId === r.attemptId &&
				!latest.stale &&
				latest.status === "passed" &&
				latest.revision.token === revision.token &&
				assigned(latest) &&
				v.eligible(r.attemptId, checkId, revision, binding)
			);
		});
		if (!current) break;
		ids.push(r.attemptId);
		boundary = Number(r.attemptId.slice(2));
	}
	return { order, ids, next: order[ids.length] };
}
export class CorrectionRegistry {
	private state: CorrectionSnapshot = { schemaVersion: 1, serial: 0, observations: [], issues: [], history: [] };
	private pending?: CorrectionSnapshot;
	private error?: string;
	constructor(private dir: string) {}
	snapshot(): CorrectionSnapshot {
		return structuredClone({ ...this.state, ...(this.error ? { error: this.error } : {}) });
	}
	get serial() {
		return this.state.serial;
	}
	get issues() {
		return structuredClone(this.state.issues);
	}
	// A failed atomic rename leaves the entire transition staged, including its original attribution.
	retry() {
		if (!this.pending) return;
		const file = join(this.dir, "corrections.json"),
			tmp = `${file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(this.pending), { flag: "wx", mode: 0o600 });
			renameSync(tmp, file);
			this.state = this.pending;
			this.pending = undefined;
			this.error = undefined;
		} catch (err) {
			this.error = `Correction save failed: ${(err as Error).message}`;
			rmSync(tmp, { force: true });
			throw new Error(this.error);
		}
	}
	private save(next: CorrectionSnapshot) {
		next.serial++;
		this.pending = structuredClone(next);
		this.retry();
	}
	observe(r: Readonly<Receipt>) {
		this.retry();
		if (
			!["failed", "timed_out", "infra_error"].includes(r.status) ||
			this.state.observations.some((o) => o.attemptId === r.attemptId)
		)
			return;
		const next = this.snapshot();
		const kind = r.stage === "check" && r.status === "failed" ? "unclassified" : "environment";
		for (const binding of r.bindings.length ? r.bindings : [undefined])
			next.observations.push({ attemptId: r.attemptId, binding, kind });
		next.history.push({
			attemptId: r.attemptId,
			actor: r.actor,
			generation: r.generation,
			at: new Date().toISOString(),
			revision: r.revision,
			reason: r.status,
		});
		this.save(next);
	}
	private classification(attemptId: string, kind: FailureKind, note: string, binding?: Binding, actor?: Actor) {
		this.retry();
		const next = this.snapshot();
		const o = next.observations.find((o) => o.attemptId === attemptId && sameBinding(binding, o.binding));
		if (!o) throw new Error("Unknown failed attempt or binding");
		if (o.kind === kind) return;
		if (o.kind !== "unclassified") throw new Error("Already classified. Fresh evidence required");
		Object.assign(o, { kind, note });
		const receipt = next.history.find((t) => t.attemptId === attemptId)!;
		next.history.push({ ...receipt, ...actor, binding, at: new Date().toISOString(), reason: note });
		return next;
	}
	classify(attemptId: string, kind: "environment" | "uncertain", note: string, binding?: Binding, actor?: Actor) {
		const next = this.classification(attemptId, kind, note, binding, actor);
		if (next) this.save(next);
	}
	confirm(defect: Defect, actor?: Actor): Issue {
		const next = this.classification(defect.failureId, "implementation", defect.actual, defect.binding, actor);
		const issues = (next ?? this.state).issues;
		const prior = issues.find(
			(i) => i.checkId === defect.checkId && i.binding?.criterionId === defect.binding?.criterionId,
		);
		if (!next) {
			if (!prior) throw new Error("Conflicting defect");
			return structuredClone(prior);
		}
		const issue: Issue = prior ?? {
			...defect,
			id: `BUG-${issues.length + 1}`,
			version: 0,
			stage: "route",
			repairs: 0,
			diagnosisUsed: false,
		};
		if (!prior) issues.push(issue);
		// Rewording or re-running an outstanding failure does not nominate another editor.
		const previousOwner = issue.owner;
		const previousTask = issue.taskId;
		Object.assign(issue, defect, { version: issue.version + 1 });
		if (prior && issue.repairs && issue.stage !== "superseded") {
			issue.owner = previousOwner;
			issue.taskId = previousTask;
		}
		if (issue.stage === "closed" || issue.stage === "superseded") {
			issue.closure = undefined;
			issue.stage = issue.repairs ? "retest" : "route";
		}

		next.history.at(-1)!.issue = structuredClone(issue);
		this.save(next);
		return structuredClone(issue);
	}
	update(
		id: string,
		expectedVersion: number,
		change: (issue: Issue) => void,
		reason = "Transition",
		actor: Actor = { actor: "controller", generation: 0 },
	): Issue {
		this.retry();
		const next = this.snapshot(),
			issue = next.issues.find((i) => i.id === id);
		if (!issue || issue.version !== expectedVersion) throw new Error("Stale correction version");
		const { repairs, diagnosisUsed } = issue;
		change(issue);
		if (issue.repairs < repairs || issue.repairs > 2 || (diagnosisUsed && !issue.diagnosisUsed))
			throw new Error("Correction limit");
		issue.version++;
		next.history.push({
			...actor,
			at: new Date().toISOString(),
			attemptId: issue.failureId,
			revision: issue.fix ?? issue.failedAt,
			reason,
			issue: structuredClone(issue),
		});
		this.save(next);
		return structuredClone(issue);
	}
}
