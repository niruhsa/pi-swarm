import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ReviewSummary } from "../controller/completion.ts";
import type { Finding } from "../controller/review.ts";
import type { SwarmSnapshot } from "../types.ts";
import { cell, clip, hints, type RenderKit, type Th } from "./format.ts";

// Errors (unlike validated finding text) can contain terminal controls or newlines.
const text = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]+/gu, " ");
const label = (s: string) => s.replaceAll("_", " ");
const countLabel = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const finished = (s: SwarmSnapshot) => s.phase === "done" || s.phase === "stopped";
const status = (f: Finding) => (f.status === "open" ? "open blocker" : f.status);
const color = (f: Finding) => (f.status === "open" ? "error" : f.status === "resolved" ? "success" : "muted");

function where(f: Finding | Finding["rechecks"][number]) {
	if (!f.path) return f.location;
	const lines = f.line ? `:${f.line}${f.endLine ? `–${f.endLine}` : ""}` : "";
	return `${f.side === "base" ? "base " : ""}${f.path}${lines}${f.location ? ` · ${f.location}` : ""}`;
}

function candidate(r: ReviewSummary, id: string) {
	if (id !== r.candidateId) return `${id} (superseded)`;
	return r.current ? id : `${id} (stale)`;
}

function findingDetails(r: ReviewSummary, f: Finding) {
	const lines = [
		[`From ${candidate(r, f.candidateId)}`, f.route && `@${f.route}`, f.taskId, f.criterionId]
			.filter(Boolean)
			.join(" · "),
		`Where: ${where(f)}`,
		`Reason: ${f.reasoning}`,
		`Scenario: ${f.scenario}`,
	];
	for (const check of f.rechecks.toReversed()) {
		lines.push(`Recheck ${candidate(r, check.candidateId)} · ${label(check.disposition)}: ${check.rationale}`);
		lines.push(`Where: ${where(check)}${check.route ? ` · @${check.route}` : ""}`);
	}
	return lines;
}

function history(snap: SwarmSnapshot) {
	const r = snap.review;
	const lines: string[] = [];
	if (!r?.candidateId && !finished(snap)) {
		lines.push("After integration, @coordinator nominates a candidate with swarm_review_candidate.");
	}
	if (!r) return lines;
	for (const gap of r.gaps) {
		if (gap.id !== "nomination" && !gap.id.startsWith("F-")) lines.push(gap.reason);
	}
	if (r.failure) lines.push(`Review error: ${r.failure}`);
	for (const warning of r.notificationFailures) lines.push(warning);
	const reported = new Set<string>();
	for (const report of r.reports.toReversed()) {
		reported.add(report.candidateId);
		const current = r.current && r.verdict && report.candidateId === r.candidateId && report === r.reports.at(-1);
		const prefix = current ? "Current" : "Historical";
		lines.push(
			`${prefix} · ${candidate(r, report.candidateId)} · ${label(report.verdict)} · diff pages ${report.pagesServed}/${report.pages}`,
		);
		if (report.note) lines.push(report.note);
	}
	for (const n of r.nominations.toReversed()) {
		if (n.candidateId !== r.candidateId && !reported.has(n.candidateId))
			lines.push(`${candidate(r, n.candidateId)} · no report${n.stale ? ` · ${n.stale}` : ""}`);
	}
	return lines;
}

/** Findings keep their identity through rechecks. The last row opens the report history. */
export class BoardReview {
	private findings: Finding[] = [];
	private index = 0;
	private scroll = 0;

	constructor(private snap: SwarmSnapshot) {
		this.update(snap);
	}

	get reviewer() {
		return this.snap.review?.reviewer ?? this.snap.plan.members.find((m) => m.role === "reviewer")?.id;
	}

	update(snap: SwarmSnapshot) {
		const selected = this.findings[this.index];
		const historySelected = this.findings.length > 0 && !selected;
		this.snap = snap;
		const rank = { open: 0, suggestion: 1, resolved: 2 };
		this.findings = snap.review?.findings.toSorted((a, b) => rank[a.status] - rank[b.status]) ?? [];
		this.index = historySelected
			? this.findings.length
			: Math.max(
					0,
					this.findings.findIndex((f) => f.findingId === selected?.findingId),
				);
		if (selected?.findingId !== this.findings[this.index]?.findingId) this.scroll = 0;
	}

	private details(width: number) {
		const f = this.findings[this.index];
		const lines = f ? findingDetails(this.snap.review!, f) : history(this.snap);
		return lines.flatMap((line) => wrapTextWithAnsi(text(line), Math.max(1, width - 4)));
	}

	handleInput(data: string, expanded: boolean, width: number, rows: number) {
		const delta = matchesKey(data, "up") || data === "k" ? -1 : matchesKey(data, "down") || data === "j" ? 1 : 0;
		if (matchesKey(data, "enter")) this.scroll = 0;
		if (!delta) return;
		if (expanded) {
			// Two header lines, detail heading and two footer lines. Clamp on input,
			// not render, so resizing or receiving a shorter report never mutates selection.
			const max = Math.max(0, this.details(width).length - Math.max(0, rows - 5));
			const start = Math.min(max, this.scroll);
			this.scroll = Math.max(0, Math.min(max, start + delta));
		} else {
			this.index = Math.max(0, Math.min(this.findings.length, this.index + delta));
		}
	}

	private candidateLine(t: Th, width: number) {
		const r = this.snap.review;
		if (!r?.candidateId)
			return t.fg("muted", finished(this.snap) ? "No candidate nominated" : "Awaiting first nomination");
		const verdict = r.current ? label(r.verdict ?? (finished(this.snap) ? "incomplete" : "pending")) : "stale";
		const state = t.fg(verdict === "approved" ? "success" : "warning", t.bold(verdict));
		const rev = r.revision;
		const digits = width < 72 ? 8 : 12;
		const ref =
			rev?.kind === "git" ? `git ${rev.commit.slice(0, digits)}` : `manifest ${rev?.manifest.slice(0, digits)}`;
		const current = r.current && width >= 72 ? " · current" : "";
		return `${r.candidateId} · ${state}${current} · criteria v${r.criteriaVersion}${rev ? ` · ${ref}` : ""}`;
	}

	private list(t: Th, width: number, count: number) {
		const r = this.snap.review!;
		const start = Math.max(0, Math.min(this.index - Math.floor(count / 2), this.findings.length + 1 - count));
		const out: string[] = [];
		for (let i = start; i < start + count; i++) {
			const f = this.findings[i];
			let line = `Review history · ${countLabel(r.reports.length, "report")}`;
			if (f) {
				const context =
					width < 100
						? ""
						: `${cell(f.candidateId, 6)} ${cell(f.route ? `@${f.route}` : "–", 14)} ${cell(text(where(f) ?? ""), 26)} `;
				line = `${cell(f.findingId, 6)} ${t.fg(color(f), cell(status(f), 13))} ${context}${text(f.reasoning)}`;
			}
			out.push(i === this.index ? ` ${t.fg("accent", "> ")}${t.bold(line)}` : `   ${line}`);
		}
		return out;
	}

	render(kit: RenderKit, width: number, rows: number, expanded: boolean, next: string) {
		const t = kit.theme;
		const r = this.snap.review;
		const border = t.fg("borderMuted", "─".repeat(width));
		const run = finished(this.snap) ? `final · ${this.snap.phase}` : "live";
		const out = [
			` ${t.fg("accent", t.bold("Code review"))} · @${this.reviewer} · ${run} · ${t.fg("muted", `Swarm board ${this.snap.plan.id}`)}`,
			` ${this.candidateLine(t, width)}`,
		];
		const f = this.findings[this.index];
		if (!expanded && this.findings.length && r) {
			const open = this.findings.filter((item) => item.status === "open").length;
			const resolved = this.findings.filter((item) => item.status === "resolved").length;
			const suggestions = this.findings.length - open - resolved;
			out.push(
				` ${countLabel(open, "open blocker")} · ${countLabel(suggestions, "suggestion")} · ${resolved} resolved`,
			);
			const note =
				r.gaps.find((g) => g.id === "unavailable")?.reason ??
				r.gaps.find((g) => g.id === "stale" || g.id === "incomplete")?.reason ??
				(r.current && r.verdict ? r.reports.at(-1)?.note : undefined);
			// Reserve a selection, a heading, one detail line and both footer lines.
			const spare = rows - out.length - 5;
			if (note && spare >= 3) out.push(` ${t.fg("muted", text(note))}`);
			if (spare >= 2) {
				const count = Math.min(this.findings.length + 1, Math.floor((rows - out.length - 5) / 2));
				out.push(border, ...this.list(t, width, count), border);
			} else out.push(...this.list(t, width, 1));
		}
		const details = this.details(width);
		const available = Math.max(0, rows - out.length - 3);
		const start = expanded ? Math.min(this.scroll, Math.max(0, details.length - available)) : 0;
		const shown = details.slice(start, start + available);
		const range =
			available && details.length > available
				? ` · lines ${start + 1}–${start + shown.length} of ${details.length}`
				: "";
		const title = f ? `${f.findingId} · ${status(f)}` : r?.reports.length ? "Review history" : "No review report";
		out.push(` ${t.bold(title)}${t.fg("muted", range)}`, ...shown.map((line) => `   ${line}`));
		const keys: [string, string][] = [
			["esc", "back"],
			["tab", next],
		];
		if (expanded || this.findings.length) keys.push(["↑↓", expanded ? "scroll" : "select"]);
		keys.push(["enter", expanded ? "collapse" : "expand"]);
		while (out.length < rows - 2) out.push("");
		return [...out.slice(0, Math.max(0, rows - 2)), border, ` ${hints(t, keys)}`]
			.slice(0, rows)
			.map((line) => clip(line, width));
	}
}
