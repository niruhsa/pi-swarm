import type { DeliveryRevision } from "../types.ts";
import type { AcceptanceSnapshot } from "./acceptance.ts";
import type { Candidate } from "./candidate.ts";
import type { CorrectionSnapshot } from "./corrections.ts";
import type { Review } from "./review.ts";
import type { Actor, Receipt, Verification } from "./verification.ts";

export interface Judgment extends Actor {
	revision: string;
	attemptIds: string[];
	verdict: "sufficient" | "gaps";
	note: string;
	at: string;
}
export interface Gap {
	source: "readiness" | "delivery" | "verification" | "lifecycle" | "acceptance" | "review" | "correction";
	id: string;
	reason: string;
	who: string[];
}
export interface Completion {
	status: "complete" | "complete-with-waivers" | "incomplete";
	revision?: DeliveryRevision;
	gaps: Gap[];
}
export interface VerificationSummary {
	checks: {
		checkId: string;
		required: boolean;
		state: string;
		waitingFor?: readonly string[];
		eligible: boolean;
		latest?: Readonly<Receipt>;
	}[];
	judgment?: Judgment & { current: boolean };
}
export type ReviewSummary = ReturnType<Review["snapshot"]>;
export interface Assessment {
	corrections?: CorrectionSnapshot;
	review?: ReviewSummary;
	candidate?: Candidate;
	gaps: Gap[];
	version: number;
	verification: VerificationSummary;
	acceptance?: AcceptanceSnapshot;
	waivers?: string[];
	criteriaVersion?: number;
	candidateId?: string;
}

export function matches(verification: Verification, revision: DeliveryRevision, refs: string[], positive: boolean) {
	const expected: string[] = [];
	for (const check of verification.checks.filter((c) => c.required)) {
		const r = verification.latest(check.id);
		if (!r || r.revision.token !== revision.token) {
			if (positive) return false;
			continue;
		}
		if (
			!verification.dependencyCurrent(r) ||
			r.status === "running" ||
			(positive && !verification.eligible(r.attemptId, check.id, revision))
		)
			return false;
		expected.push(r.attemptId);
	}
	return expected.length === refs.length && expected.every((id) => refs.includes(id));
}

/** Common gate join. Acceptance replaces the standalone judgment; review contributes further gaps. */
export function assess(
	verification: Verification,
	verifier: string,
	candidate: Candidate | undefined,
	gaps: Gap[],
	facts: {
		corrections?: CorrectionSnapshot;
		judgment?: Judgment;
		acceptance?: AcceptanceSnapshot;
		review?: ReviewSummary;
	},
): Assessment {
	const revision = candidate?.revision;
	for (const g of candidate?.gaps ?? []) gaps.push({ source: "delivery", ...g });
	const checks = verification.checks.map((c) => {
		const latest = verification.latest(c.id);
		const waitingFor = verification.waitingForInputs(c.id);
		const state = waitingFor.length
			? "waiting_for_input"
			: !latest
				? "not_run"
				: latest.stale || latest.revision.token !== revision?.token
					? "stale"
					: latest.status;
		const eligible = !!(latest && revision && verification.eligible(latest.attemptId, c.id, revision));
		if (c.required && !eligible)
			gaps.push({
				source: "verification",
				id: c.id,
				reason: `${state}${waitingFor.length ? ` ${waitingFor.join(", ")}` : ""}${latest ? ` (${latest.attemptId})` : ""}`,
				who: verification.busy ? [] : [verifier],
			});
		return {
			checkId: c.id,
			...(waitingFor.length ? { waitingFor } : {}),
			required: c.required,
			state,
			eligible,
			latest,
		};
	});
	const summary: VerificationSummary = { checks };
	const { acceptance } = facts;
	const waivers: string[] = [];
	if (acceptance) {
		for (const row of acceptance.rows) {
			const { id, owner, mandatory } = row.criterion;
			if (!mandatory || row.status === "verified") continue;
			if (row.status === "waived") {
				waivers.push(id);
				continue;
			}
			const defect = row.assessmentCurrent && row.assessment?.kind === "gap";
			gaps.push({
				source: "acceptance",
				id,
				reason: `@${owner} r${row.criterionRevision} · ${row.reason ?? "not verified"}`,
				who: verification.busy || !candidate || candidate.gaps.length ? [] : [defect ? owner : verifier],
			});
		}
	} else {
		const j = facts.judgment;
		const current = !!(
			revision &&
			j &&
			revision.token === j.revision &&
			matches(verification, revision, j.attemptIds, j.verdict === "sufficient")
		);
		if (j) summary.judgment = { ...j, current };
		if (!current || j?.verdict !== "sufficient")
			gaps.push({
				source: "verification",
				id: "judgment",
				reason: current
					? `gaps: ${j?.note}`
					: `@${verifier} must submit_verification with sufficient coverage and current required attempt IDs`,
				who: verification.busy ? [] : [verifier],
			});
	}
	const { corrections } = facts;
	if (corrections) {
		if (corrections.error)
			gaps.push({ source: "correction", id: "ledger", reason: corrections.error, who: ["coordinator"] });
		for (const i of corrections.issues) {
			if (i.stage === "closed" || i.stage === "superseded") continue;
			const row = acceptance?.rows.find((r) => r.criterion.id === i.binding?.criterionId);
			if (i.binding && (!row || row.waiver || row.criterionRevision !== i.binding.criterionRevision)) continue;
			if (!row?.criterion.mandatory && !verification.checks.some((c) => c.id === i.checkId && c.required)) continue;
			gaps.push({
				source: "correction",
				id: i.id,
				reason: `${i.checkId} ${i.failureId} · ${i.stage} · ${i.guidance ?? i.actual}`,
				who: i.stage === "retest" ? [verifier] : ["coordinator"],
			});
		}
		for (const g of gaps) {
			if (g.source !== "acceptance" && g.source !== "verification") continue;
			const row = acceptance?.rows.find((r) => r.criterion.id === g.id);
			const investigation = corrections.observations.some((o) => {
				const r = verification.get(o.attemptId);
				return (
					o.kind !== "implementation" &&
					r &&
					verification.latest(r.checkId, o.binding)?.attemptId === o.attemptId &&
					(o.binding?.criterionId === g.id || r.checkId === g.id || g.id === "judgment")
				);
			});
			const guidance = corrections.issues.some(
				(i) => i.stage === "guidance" && (i.checkId === g.id || i.binding?.criterionId === g.id || g.id === "judgment"),
			);
			if (investigation || guidance) g.who = ["coordinator"];
			else if (row && g.who.includes(row.criterion.owner)) g.who = ["coordinator", verifier];
		}
	}
	const { review } = facts;
	if (review) {
		if (!review.current) for (const g of gaps) g.who = g.who.filter((id) => id !== verifier);
		gaps.push(...review.gaps);
	}
	return {
		candidate,
		...(corrections ? { corrections } : {}),
		...(review ? { review, candidateId: review.current ? review.candidateId : undefined } : {}),
		gaps,
		version: verification.version,
		verification: structuredClone(summary),
		...(acceptance ? { acceptance, criteriaVersion: acceptance.criteriaVersion, waivers } : {}),
	};
}

/** Ending is not itself evidence. Reconcile facts accepted at finish against actual post-stop delivery. */
export function disposition(final: Assessment, accepted: Assessment | undefined, endedBy?: string): Completion {
	const gaps = [...final.gaps];
	const revision = final.candidate?.revision;
	if (endedBy) gaps.push({ source: "lifecycle", id: "termination", reason: endedBy, who: ["coordinator"] });
	if (!accepted?.candidate || !revision || accepted.candidate.revision.token !== revision.token)
		gaps.push({
			source: "delivery",
			id: "revision",
			reason: "Accepted delivery unobserved or changed before finalization",
			who: ["coordinator"],
		});
	if (accepted) {
		if (
			final.version !== accepted.version ||
			final.corrections?.serial !== accepted.corrections?.serial ||
			final.criteriaVersion !== accepted.criteriaVersion ||
			final.acceptance?.serial !== accepted.acceptance?.serial ||
			final.review?.serial !== accepted.review?.serial ||
			final.candidateId !== accepted.candidateId
		)
			gaps.push({
				source: "readiness",
				id: "facts",
				reason: "Gate facts changed after acceptance",
				who: ["coordinator"],
			});
		for (const g of accepted.gaps) if (!gaps.some((f) => f.source === g.source && f.id === g.id)) gaps.push(g);
	}
	return {
		status: gaps.length ? "incomplete" : final.waivers?.length ? "complete-with-waivers" : "complete",
		revision,
		gaps,
	};
}

export function completionText(result?: Completion) {
	return result
		? `Completion: ${result.status}${result.gaps.length ? ` · gaps: ${result.gaps.map((g) => `${g.source}/${g.id}`).join(", ")}` : ""}.`
		: "";
}
