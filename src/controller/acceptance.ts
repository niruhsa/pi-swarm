// Approved scope and controller-authored facts. Neither plan annotations nor board history are authority.
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AcceptanceReport } from "../board/socket.ts";
import { type CheckInput, nextCriterionId, normalizeChecks, normalizeCriteria, printable } from "../plan.ts";
import type { AcceptanceCriterion, CheckDefinition, DeliveryRevision, SwarmPlan } from "../types.ts";
import type { Actor, Binding, Verification } from "./verification.ts";

interface Report extends Actor, Binding {
	id: string;
	at: string;
	criteriaVersion: number;
	revision: DeliveryRevision;
	kind: AcceptanceReport["kind"];
	note: string;
	attemptIds: string[];
	candidateId?: string;
	assignmentId?: string;
}
interface Waiver extends Binding {
	actor: "user";
	at: string;
	reason: string;
}
interface Row {
	criterion: AcceptanceCriterion;
	criterionRevision: number;
	handoff?: Report;
	assessment?: Report;
	waiver?: Waiver;
}
export interface ScopeChange {
	criteriaVersion: number;
	affected: (Binding & { oldOwner?: string; owner: string })[];
}
interface State {
	schemaVersion: 1;
	criteriaVersion: number;
	/** Mutation serial, independent of approved scope and delivery. Also fences stale waiver prompts. */
	serial: number;
	rows: Row[];
	addedChecks: CheckDefinition[];
	history: (
		| Report
		| Waiver
		| (Binding & {
				actor: "user";
				at: string;
				action: "revoke" | "edit" | "add";
				criterion?: AcceptanceCriterion;
				criteriaVersion: number;
		  })
	)[];
}
export interface AcceptanceRow extends Row {
	status: "pending" | "implemented" | "verified" | "waived";
	assessmentCurrent: boolean;
	attempts: { checkId: string; attemptId?: string; waitingFor?: readonly string[]; eligible: boolean; state: string }[];
	reason?: string;
}
export interface AcceptanceSnapshot extends Omit<State, "history" | "rows"> {
	revision?: DeliveryRevision;
	unavailable?: string;
	rows: AcceptanceRow[];
	counts: { verified: number; waived: number; outstanding: number };
}

export type UserAction =
	| { action: "waive"; reason: string }
	| { action: "revoke" }
	| { action: "edit" | "add"; criterion: AcceptanceCriterion; check?: CheckInput };
export type Amendment = UserAction & Binding & { runId: string; serial: number; criteriaVersion: number };

const binding = (row: Row): Binding => ({ criterionId: row.criterion.id, criterionRevision: row.criterionRevision });

function attempts(row: Row, v?: Verification, revision?: DeliveryRevision) {
	const key = binding(row);
	return row.criterion.verification.checkIds.map((checkId) => {
		const r = v?.latest(checkId, key);
		const eligible = !!(v && r && revision && v.eligible(r.attemptId, checkId, revision, key));
		const waitingFor = v?.waitingForInputs(checkId);
		const state = waitingFor?.length
			? "waiting_for_input"
			: !r
				? "not_run"
				: r.stale || r.revision.token !== revision?.token
					? "stale"
					: r.status;
		return { checkId, ...(waitingFor?.length ? { waitingFor } : {}), attemptId: r?.attemptId, eligible, state };
	});
}
function covers(refs: string[], receipts: AcceptanceRow["attempts"]) {
	return (
		refs.length === receipts.length && receipts.every((r) => r.eligible && r.attemptId && refs.includes(r.attemptId))
	);
}

function project(row: Row, v?: Verification, revision?: DeliveryRevision): AcceptanceRow {
	const latest = attempts(row, v, revision);
	const a = row.assessment;
	const assessmentCurrent = !!(
		a &&
		revision &&
		a.revision.token === revision.token &&
		(a.kind === "gap" || covers(a.attemptIds, latest))
	);
	const verified = assessmentCurrent && a?.kind === "verified";
	const missing = latest
		.filter((r) => !r.eligible)
		.map(
			(r) =>
				`${r.checkId}: ${r.state}${r.waitingFor ? ` ${r.waitingFor.join(", ")}` : ""}${r.attemptId ? ` (${r.attemptId})` : ""}`,
		);
	const reason = verified
		? undefined
		: assessmentCurrent
			? a?.note
			: [a ? "recheck needed" : "verifier assessment needed", ...missing].join(" · ");
	return {
		...row,
		attempts: latest,
		assessmentCurrent,
		reason,
		status: row.waiver ? "waived" : verified ? "verified" : row.handoff ? "implemented" : "pending",
	};
}

/** Bindings form a set: merely reordering them must not discard valid judgments. */
export function sameCriterion(a: AcceptanceCriterion, b: AcceptanceCriterion) {
	const ids = a.verification.checkIds;
	return (
		a.id === b.id &&
		a.owner === b.owner &&
		a.expected === b.expected &&
		a.mandatory === b.mandatory &&
		a.verification.procedure === b.verification.procedure &&
		ids.length === b.verification.checkIds.length &&
		ids.every((id) => b.verification.checkIds.includes(id))
	);
}

/** One validation path for the parent's before/after preview and controller commit. */
export function definitionChange(plan: SwarmPlan, state: Pick<State, "rows" | "addedChecks">, change: Amendment) {
	if (change.action !== "edit" && change.action !== "add") throw new Error("Expected a definition change");
	const definitions = state.rows.map((r) => r.criterion);
	const index = definitions.findIndex((c) => c.id === change.criterionId);
	const add = change.action === "add";
	if (add ? change.criterionId !== nextCriterionId(definitions) : index < 0) throw new Error("Invalid criterion ID");
	if (change.criterion?.id !== change.criterionId) throw new Error(`Keep ID ${change.criterionId}`);
	const checks = normalizeChecks([
		...(plan.checks ?? []),
		...state.addedChecks,
		...(change.check !== undefined ? [change.check] : []),
	]);
	if (add) definitions.push(change.criterion);
	else definitions[index] = change.criterion;
	const rows = normalizeCriteria(definitions, plan.members, checks);
	const criterion = rows[add ? rows.length - 1 : index]!;
	const check = change.check !== undefined ? checks.at(-1) : undefined;
	if (check && (check.required || !criterion.verification.checkIds.includes(check.id)))
		throw new Error("New check must be non-global and linked to this criterion");
	return { criterion, check };
}

export class Acceptance {
	private state: State;
	constructor(
		private dir: string,
		private plan: SwarmPlan,
	) {
		this.state = {
			schemaVersion: 1,
			serial: 0,
			criteriaVersion: 1,
			rows: plan.criteria!.map((criterion) => ({ criterion, criterionRevision: 1 })),
			addedChecks: [],
			history: [],
		};
	}
	get serial() {
		return this.state.serial;
	}
	get criteriaVersion() {
		return this.state.criteriaVersion;
	}
	get definitions() {
		return this.state.rows.map((r) => r.criterion);
	}
	initialize() {
		this.persist(this.state);
	}
	private persist(next: State) {
		const path = join(this.dir, "acceptance.json");
		const tmp = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
			renameSync(tmp, path);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
	}
	private commit(next: State, addCheck?: () => void) {
		next.serial++;
		this.persist(next);
		// Staged and committed synchronously: no change to the ledger if writing failed.
		addCheck?.();
		this.state = next;
	}
	snapshot(v?: Verification, revision?: DeliveryRevision, unavailable?: string): AcceptanceSnapshot {
		if (revision && !v?.provider.current(revision)) revision = undefined;
		const rows = this.state.rows.map((row) => project(row, v, revision));
		const verified = rows.filter((r) => r.status === "verified").length;
		const waived = rows.filter((r) => r.status === "waived").length;
		return structuredClone({
			schemaVersion: 1,
			serial: this.serial,
			criteriaVersion: this.criteriaVersion,
			revision,
			unavailable: revision ? undefined : (unavailable ?? "Delivery unavailable"),
			rows,
			addedChecks: this.state.addedChecks,
			counts: { verified, waived, outstanding: rows.length - verified - waived },
		});
	}
	bindings(checkId: string) {
		return this.state.rows.filter((r) => r.criterion.verification.checkIds.includes(checkId)).map(binding);
	}
	capture(checkId: string, required: boolean) {
		const bindings = this.bindings(checkId);
		if (!bindings.length && !required) throw new Error("Unbound non-global check is not runnable");
		return { bindings };
	}
	/** Called under the authenticated turn fence after observing source and validating positive inputs. */
	report(
		v: Verification,
		actor: Actor & { candidateId?: string; assignmentId?: string },
		revision: DeliveryRevision,
		req: AcceptanceReport,
	) {
		const row = this.state.rows.find((r) => r.criterion.id === req.criterionId);
		if (!row || req.expectedCriterionRevision !== row.criterionRevision)
			throw new Error("Unknown or stale criterion revision; list_acceptance again");
		if (req.revision !== revision.token || !v.provider.current(revision)) throw new Error("Stale delivery revision");
		if (!["implemented", "gap", "verified"].includes(req.kind)) throw new Error("Unknown report kind");
		const handoff = req.kind === "implemented";
		const who = handoff ? row.criterion.owner : this.plan.members.find((m) => m.role === "verifier")?.id;
		if (actor.actor !== who) throw new Error(`Only @${who} may report ${req.kind} for ${req.criterionId}`);
		if (!printable(req.note, 1000)) throw new Error("Supply a short observation");
		const refs = [...(req.attemptIds ?? [])].sort();
		if (req.kind === "verified" ? !covers(refs, attempts(row, v, revision)) : req.attemptIds !== undefined)
			throw new Error(
				"Only verified reports cite attemptIds; cite exactly the latest eligible passes for this binding",
			);
		const previous = handoff ? row.handoff : row.assessment;
		if (
			previous?.kind === req.kind &&
			previous.revision.token === revision.token &&
			previous.note === req.note.trim() &&
			previous.attemptIds.join() === refs.join()
		)
			return false;
		const entry: Report = {
			...actor,
			...binding(row),
			id: `A-${this.serial + 1}`,
			at: new Date().toISOString(),
			criteriaVersion: this.criteriaVersion,
			revision,
			kind: req.kind,
			note: req.note.trim(),
			attemptIds: refs,
		};
		const updated = handoff ? { ...row, handoff: entry } : { ...row, assessment: entry };
		this.commit({
			...this.state,
			rows: this.state.rows.map((r) => (r === row ? updated : r)),
			history: [...this.state.history, entry],
		});
		return true;
	}
	amend(v: Verification, change: Amendment): { scope?: ScopeChange; recipients: string[]; text: string } | undefined {
		const { criterionId, criterionRevision, action } = change;
		const row = this.state.rows.find((r) => r.criterion.id === criterionId);
		if (
			change.serial !== this.serial ||
			change.criteriaVersion !== this.criteriaVersion ||
			(action === "add" ? row || criterionRevision !== 0 : !row || criterionRevision !== row.criterionRevision)
		)
			throw new Error("Stale criteria dialog; reopen /swarm criteria");
		const next = { ...this.state, rows: [...this.state.rows], history: [...this.state.history] };
		const at = new Date().toISOString();
		if (action === "waive" || action === "revoke") {
			if (!row) throw new Error("Missing criterion");
			const updated = { ...row };
			if (action === "waive") {
				if (!printable(change.reason, 1000)) throw new Error("A waiver needs a reason");
				if (row.waiver) return;
				updated.waiver = { actor: "user", at, ...binding(row), reason: change.reason.trim() };
				next.history.push(updated.waiver);
			} else {
				if (!row.waiver) return;
				delete updated.waiver;
				next.history.push({ ...binding(row), at, actor: "user", action, criteriaVersion: this.criteriaVersion });
			}
			next.rows[next.rows.indexOf(row)] = updated;
			this.commit(next);
			return {
				text: `${criterionId} r${criterionRevision}: user ${updated.waiver ? `waived · ${updated.waiver.reason}` : "revoked waiver"}`,
				recipients: ["coordinator"],
			};
		}
		const { criterion, check } = definitionChange(this.plan, this.state, change);
		if (row && sameCriterion(row.criterion, criterion)) return;
		const added = check && v.stageAddition(check);
		if (check) next.addedChecks = [...next.addedChecks, check];
		const replacement = { criterion, criterionRevision: criterionRevision + 1 };
		if (row) next.rows[next.rows.indexOf(row)] = replacement;
		else next.rows.push(replacement);
		const criteriaVersion = ++next.criteriaVersion;
		const affected = { ...binding(replacement), oldOwner: row?.criterion.owner, owner: criterion.owner };
		next.history.push({ ...binding(replacement), actor: "user", at, action, criterion, criteriaVersion });
		this.commit(next, added);
		const recipients = [
			...(row ? [row.criterion.owner] : []),
			criterion.owner,
			this.plan.members.find((m) => m.role === "verifier")!.id,
		];
		return {
			scope: { criteriaVersion, affected: [affected] },
			recipients: [...new Set(recipients)],
			text: `Criteria v${criteriaVersion}: ${criterionId} r${replacement.criterionRevision} ${row ? `@${row.criterion.owner} → ` : "added "}@${criterion.owner}. Use list_acceptance for updated scope.`,
		};
	}
}
