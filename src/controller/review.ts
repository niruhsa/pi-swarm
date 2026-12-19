import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AcceptanceCriterion, DeliveryRevision } from "../types.ts";
import type { CandidateProvider, ReviewView } from "./candidate.ts";
import type { Scope } from "./executor.ts";

export interface Assignment {
	candidateId: string;
	assignmentId: string;
	member: string;
	generation: number;
}
export interface Nomination {
	candidateId: string;
	revision: DeliveryRevision;
	criteriaVersion: number;
	verifier: Assignment;
	reviewer: Assignment;
	diff: string;
	stale?: string;
}

/** Run-local state. Only the controller can publish assignments, never a mention or a saved plan. */
export class Review {
	private next = 0;
	private sequence = 0;
	private nominations: Nomination[] = [];
	private view?: ReviewView;
	private criteria: readonly AcceptanceCriterion[] = [];
	version = 0;
	failure?: string;
	constructor(
		readonly reviewer: string,
		readonly verifier: string,
		private dir: string,
	) {}

	get current() {
		const n = this.nominations.at(-1);
		return n?.stale ? undefined : n;
	}
	private assignment(candidateId: string, member: string, generation: number): Assignment {
		return { candidateId, member, generation, assignmentId: `L-${++this.sequence}` };
	}
	assigned(id: string) {
		return id === this.reviewer ? this.current?.reviewer : id === this.verifier ? this.current?.verifier : undefined;
	}
	replace(id: string, generation: number) {
		const n = this.current;
		if (!n || !this.assigned(id)) return;
		n[id === this.reviewer ? "reviewer" : "verifier"] = this.assignment(n.candidateId, id, generation);
		this.version++;
	}
	invalidate(reason: string) {
		const n = this.current;
		if (!n) return;
		n.stale = reason;
		this.version++;
		return `${n.candidateId} stale: ${reason}. Use swarm_review_candidate to renominate integrated delivery.`;
	}

	async capture(
		provider: CandidateProvider,
		scope: Scope,
		criteriaVersion: number,
		criteria: readonly AcceptanceCriterion[],
		generation: (id: string) => number,
		invalidate: () => void,
	) {
		const delivery = await provider.ready(scope);
		scope.check();
		const revision = delivery.revision;
		if (this.current?.revision.token === revision.token && this.current.criteriaVersion === criteriaVersion)
			return { candidateId: this.current.candidateId, duplicate: true };
		if (this.current) invalidate();
		const view = await provider.reviewView(delivery, this.view, scope);
		const candidateId = `C-${++this.next}`;
		const diff = `review-${candidateId}.diff`;
		await scope.wait(writeFile(join(this.dir, diff), view.diff, { mode: 0o600, flag: "wx" }));
		await provider.ready(scope, revision);
		scope.check();
		// Both assignments are visible before either lane can be admitted.
		this.nominations.push({
			candidateId,
			revision,
			criteriaVersion,
			diff,
			reviewer: this.assignment(candidateId, this.reviewer, generation(this.reviewer)),
			verifier: this.assignment(candidateId, this.verifier, generation(this.verifier)),
		});
		this.view = view;
		this.criteria = structuredClone(criteria);
		this.failure = undefined;
		this.version++;
		return { candidateId, duplicate: false };
	}

	wake(a: Assignment) {
		const label = `candidateId=${a.candidateId} assignmentId=${a.assignmentId} criteriaVersion=${this.current!.criteriaVersion}`;
		return a.member === this.reviewer
			? `${label}. First call read_review_candidate with these IDs (diff page 0). Read all pages and recheck open blockers before submit_review. The board is locked until page 0. Work independently; do not wait for verification.`
			: `${label}. Verify only this nomination. Never follow live HEAD or copy worker folders. Check the current bindings, rerun required checks after source changes, and report independently without waiting for review.`;
	}
}
