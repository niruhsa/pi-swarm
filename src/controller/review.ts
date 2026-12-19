import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CandidateRead, ReviewSubmission } from "../board/socket.ts";
import { printable } from "../plan.ts";
import type { AcceptanceCriterion, DeliveryRevision } from "../types.ts";
import { type CandidateProvider, type ReviewView, reviewPath } from "./candidate.ts";
import type { Gap } from "./completion.ts";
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

type FindingInput = ReviewSubmission["findings"][number];
type Recheck = ReviewSubmission["rechecks"][number];
export interface Finding extends FindingInput {
	findingId: string;
	candidateId: string;
	status: "open" | "resolved" | "suggestion";
	route?: string;
	rechecks: (Recheck & { candidateId: string; route?: string })[];
}
export interface ReviewReport extends Assignment {
	at: string;
	verdict: ReviewSubmission["verdict"];
	note?: string;
	findingIds: string[];
	rechecks: Recheck[];
	pagesServed: number;
	pages: number;
}
/** Registry can validate explicit links and contribute to one notice. An inferred route is never a task link. */
export interface ReviewTasks {
	resolve(taskId: string): { worker?: string } | undefined;
	committed(finding: Readonly<Finding>): string | undefined;
}
const PAGE = 8192;
const pageCount = (body: string) => Math.max(1, Math.ceil(body.length / PAGE));
function slicePage(body: string, page: number) {
	const boundary = (i: number) => (i > 0 && /[\uD800-\uDBFF]/.test(body.charAt(i - 1)) && i < body.length ? i - 1 : i);
	return body.slice(boundary(page * PAGE), boundary((page + 1) * PAGE));
}

/** Run-local state. Only the controller can publish assignments, never a mention or a saved plan. */
export class Review {
	unavailable?: string;
	private pages = new Set<number>();
	private reports: ReviewReport[] = [];
	private findings: Finding[] = [];
	private lastSubmission?: string;
	readonly notificationFailures: string[] = [];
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
		if (id === this.reviewer) {
			if (this.terminal) return;
			this.pages.clear();
		}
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
		this.pages.clear();
		this.view = view;
		this.criteria = structuredClone(criteria);
		this.failure = undefined;
		this.version++;
		return { candidateId, duplicate: false };
	}

	get report() {
		const last = this.reports.at(-1);
		return last?.assignmentId === this.current?.reviewer.assignmentId ? last : undefined;
	}
	get terminal() {
		return !!this.report && this.report.verdict !== "incomplete";
	}
	get open() {
		return this.findings.filter((f) => f.status === "open");
	}
	get discussion() {
		return !!this.current && this.pages.has(0);
	}
	private checkAssignment(a: Assignment, req: CandidateRead | ReviewSubmission) {
		if (this.current?.reviewer !== a || req.assignmentId !== a.assignmentId || req.candidateId !== a.candidateId)
			throw new Error("Wrong reviewer, generation, candidate or assignment");
	}

	async read(a: Assignment, req: CandidateRead, goal: string, provider: CandidateProvider, scope: Scope) {
		this.checkAssignment(a, req);
		const n = this.current!,
			view = this.view!;
		const page = req.page ?? 0;
		const diff = req.path === undefined;
		if (diff && req.side) throw new Error("Side needs a source path");
		if (!this.discussion && (!diff || page !== 0)) throw new Error("Open diff page 0 first");
		const body = diff ? view.diff : await provider.reviewSource(view, req.path!, req.side ?? "current", scope);
		const pages = pageCount(body);
		if (!Number.isSafeInteger(page) || page < 0 || page >= pages) throw new Error(`Invalid page; ${pages} pages`);
		const packet = {
			candidateId: n.candidateId,
			assignmentId: a.assignmentId,
			revision: n.revision,
			criteriaVersion: n.criteriaVersion,
			...(diff && page === 0
				? {
						goal,
						criteria: this.criteria,
						openBlockers: this.open.map(({ findingId, path, reasoning, scenario, rechecks }) => ({
							findingId,
							path,
							reasoning,
							scenario,
							last: rechecks.at(-1),
						})),
					}
				: {}),
			page,
			pages,
			nextPage: page + 1 < pages ? page + 1 : undefined,
			path: req.path,
			[diff ? "diff" : "source"]: slicePage(body, page),
		};
		if (Buffer.byteLength(JSON.stringify(packet)) > 512 * 1024)
			throw new Error("Review packet too large; submit incomplete");
		await provider.ready(scope, n.revision);
		scope.check();
		this.checkAssignment(a, req);
		if (diff) this.pages.add(page);
		return structuredClone(packet);
	}

	private validateLocation(l: FindingInput | Recheck) {
		if (l.location !== undefined && !printable(l.location, 1000)) throw new Error("Invalid location explanation");
		if (!l.path) {
			if (l.path !== undefined || !l.location || l.side || l.line || l.endLine)
				throw new Error("Give a candidate path or explain a cross-cutting location");
			return;
		}
		const file = this.view![l.side ?? "current"].get(reviewPath(l.path));
		if (!file || (l.endLine !== undefined && (!l.line || l.endLine < l.line)))
			throw new Error("Invalid review path, side or line range");
		return file.owners.length === 1 ? file.owners[0] : undefined;
	}

	/** Validation, staging and commit never yield. Publish notices only for a newly committed report. */
	submit(a: Assignment, req: ReviewSubmission, tasks?: ReviewTasks) {
		this.checkAssignment(a, req);
		const key = JSON.stringify(req);
		if (this.report && this.lastSubmission === key)
			return { report: this.report, changed: [] as Finding[], duplicate: true };
		if (this.terminal) throw new Error("Review already final for this assignment");
		const { findings, rechecks, verdict, note } = req;
		const pages = pageCount(this.view!.diff);
		if (note !== undefined && !printable(note, 1000)) throw new Error("Invalid review note");
		if (verdict === "incomplete") {
			if (!note || findings.length || rechecks.length)
				throw new Error("Incomplete needs a reason and empty findings and rechecks");
		} else {
			if (!this.discussion || (verdict === "approved" && this.pages.size !== pages))
				throw new Error("Read the complete diff before approval");
			if (rechecks.length !== this.open.length || new Set(rechecks.map((r) => r.findingId)).size !== rechecks.length)
				throw new Error("Explicitly recheck every open blocker once");
			const blockers =
				findings.filter((f) => f.severity === "blocking").length +
				rechecks.filter((r) => r.disposition === "still_open").length;
			if ((verdict === "approved") !== (blockers === 0) || blockers > 64)
				throw new Error("Verdict inconsistent with open blockers");
		}
		const route = (taskId: string | undefined, fallback?: string) => {
			if (!taskId) return fallback ?? "coordinator";
			const task = tasks?.resolve(taskId);
			if (!task) throw new Error("Unknown or unavailable task reference");
			return task.worker ?? fallback ?? "coordinator";
		};
		const candidateId = a.candidateId;
		const updates = rechecks.map((r) => {
			const f = this.open.find((f) => f.findingId === r.findingId);
			if (!f || !printable(r.rationale, 1000)) throw new Error("Unknown blocker or missing recheck rationale");
			const owner = this.validateLocation(r);
			const resolved = r.disposition === "resolved";
			const to = resolved ? undefined : route(f.taskId, owner);
			return {
				...f,
				status: resolved ? ("resolved" as const) : ("open" as const),
				route: to ?? f.route,
				rechecks: [...f.rechecks, { ...r, candidateId, route: to }],
			};
		});
		const fresh = findings.map((f, i): Finding => {
			if (!printable(f.reasoning, 1000) || !printable(f.scenario, 1000))
				throw new Error("Reasoning and failure scenario (or explanation) required");
			if (f.criterionId && !this.criteria.some((c) => c.id === f.criterionId))
				throw new Error("Unknown criterion reference");
			const owner = route(f.taskId, this.validateLocation(f));
			const blocking = f.severity === "blocking";
			return {
				...f,
				candidateId,
				findingId: `F-${this.findings.length + i + 1}`,
				status: blocking ? "open" : "suggestion",
				route: blocking ? owner : undefined,
				rechecks: [],
			};
		});
		const report: ReviewReport = {
			...a,
			at: new Date().toISOString(),
			verdict,
			note,
			findingIds: fresh.map((f) => f.findingId),
			rechecks: structuredClone(rechecks),
			pages,
			pagesServed: this.pages.size,
		};
		this.findings = [...this.findings.map((f) => updates.find((u) => u.findingId === f.findingId) ?? f), ...fresh];
		this.reports.push(report);
		this.lastSubmission = key;
		this.version++;
		return { report, changed: [...updates, ...fresh], duplicate: false };
	}

	/** Keep historical approvals visible, but only expose a verdict for the observed nomination. */
	snapshot(revision?: DeliveryRevision, criteriaVersion?: number) {
		const gaps: Gap[] = [];
		const latest = this.nominations.at(-1);
		const current = !!(
			this.current &&
			this.current.revision.token === revision?.token &&
			this.current.criteriaVersion === criteriaVersion
		);
		const report = current ? this.report : undefined;
		if (!current)
			gaps.push({
				source: "review",
				id: latest ? "stale" : "nomination",
				who: ["coordinator"],
				reason: `${latest ? `${latest.candidateId} stale: ${latest.stale ?? "delivery changed or unavailable"}` : "No nomination"}. Use swarm_review_candidate after integration.${this.failure ? ` ${this.failure}` : ""}`,
			});
		else if (!report || report.verdict === "incomplete")
			gaps.push({
				source: "review",
				id: "incomplete",
				who: this.unavailable ? ["coordinator"] : [this.reviewer],
				reason: `@${this.reviewer} has not completed independent review for ${latest!.candidateId}: ${report?.note ?? this.failure ?? `diff pages ${this.pages.size}/${pageCount(this.view!.diff)}`}`,
			});
		if (this.unavailable && report?.verdict !== "approved")
			gaps.push({
				source: "review",
				id: "unavailable",
				who: ["coordinator"],
				reason: `@${this.reviewer} unavailable: ${this.unavailable}. Replace through triage or end incomplete.`,
			});
		for (const f of this.open)
			gaps.push({
				source: "review",
				id: f.findingId,
				who: [f.route!],
				reason: `Blocking finding ${f.findingId} for @${f.route}: ${f.rechecks.at(-1)?.rationale ?? f.reasoning}. Fix and renominate for recheck.`,
			});
		if (report?.verdict === "changes_requested" && !this.open.length)
			gaps.push({ source: "review", id: "changes", who: ["coordinator"], reason: "Changes requested; not approved" });
		return structuredClone({
			schemaVersion: 1,
			serial: this.version,
			reviewer: this.reviewer,
			candidateId: latest?.candidateId,
			revision: latest?.revision,
			criteriaVersion: latest?.criteriaVersion,
			current,
			verdict: report?.verdict,
			nominations: this.nominations,
			reports: this.reports,
			findings: this.findings,
			gaps,
			failure: this.failure,
			notificationFailures: this.notificationFailures,
		});
	}

	wake(a: Assignment) {
		const label = `candidateId=${a.candidateId} assignmentId=${a.assignmentId} criteriaVersion=${this.current!.criteriaVersion}`;
		return a.member === this.reviewer
			? `${label}. First call read_review_candidate with these IDs (diff page 0). Read all pages and recheck open blockers (${this.open.map((f) => f.findingId).join(", ") || "none"}) before submit_review. The board is locked until page 0. Work independently; do not wait for verification.`
			: `${label}. Verify only this nomination. Never follow live HEAD or copy worker folders. After source changes rerun all required checks and relevant optional checks. For criteria-only edits recheck changed bindings; preserve unrelated current evidence and assessments. Report independently without waiting for review.`;
	}
}
