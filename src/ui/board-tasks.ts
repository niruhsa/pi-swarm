import { matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { TaskSnapshot } from "../controller/tasks.ts";
import type { SwarmSnapshot } from "../types.ts";
import { cell, clip, hints, type RenderKit, type Th } from "./format.ts";

type Task = TaskSnapshot["rows"][number];
const text = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");
const owner = (row: Task) => (row.owner ? `@${text(row.owner)}` : "unassigned");
const waiting = (row: Task) => row.waitingOn.map((d) => `${d.id} (${d.state})`).join(", ");

function details(row: Task, width: number, final: boolean) {
	const lines: string[] = [];
	let heading = ` ${row.id} v${row.version} · ${row.state}`;
	const unavailable = !final && row.ownerAvailable === false ? " (unavailable)" : "";
	const assignment = `${owner(row)}${unavailable}${row.trackingOnly ? " · tracking only" : ""}`;
	if (visibleWidth(`${heading} · ${assignment}`) <= width) heading += ` · ${assignment}`;
	else lines.push(assignment);
	if (row.stale) lines.push("Stale: submission or proof is no longer current");
	if (row.blocker) lines.push(`Blocker: ${row.blocker}`);
	if (row.waitingOn.length) lines.push(`Waiting on: ${waiting(row)}`);
	if (row.findingIds.length) lines.push(`Open findings: ${row.findingIds.join(", ")}`);
	if (row.gapIds.length) lines.push(`Gaps: ${row.gapIds.join(", ")}`);
	lines.push(row.description);
	if (row.dependsOn?.length) lines.push(`Depends on: ${row.dependsOn.join(", ")}`);
	const sub = row.submission;
	if (sub) {
		lines.push(`Submitted by @${sub.actor}: ${sub.note}`, `Revision: ${sub.revision ?? "unversioned"}`);
		for (const c of sub.contributions ?? []) lines.push(`${c.status}: ${c.value}`);
	}
	if (row.criteria?.length) lines.push(`Criteria: ${row.criteria.join(", ")}`);
	if (row.files?.length) lines.push(`Files: ${row.files.join(", ")}`);
	const body = lines.flatMap((s) => wrapTextWithAnsi(text(s), Math.max(1, width - 3)).map((l) => `   ${l}`));
	return { heading, body };
}

function list(t: Th, rows: Task[], selected: number, width: number, count: number) {
	const idWidth = Math.max(5, ...rows.map((r) => r.id.length));
	const stateWidth = Math.max(5, ...rows.map((r) => r.state.length));
	const ownerWidth = Math.min(width < 120 ? 13 : 33, Math.max(5, ...rows.map((r) => visibleWidth(owner(r)))));
	const columns = (id: string, state: string, who: string, note: string) =>
		`${cell(id, idWidth)}  ${cell(state, stateWidth)}  ${cell(who, ownerWidth)}  ${note}`;
	const lines = [t.fg("dim", `   ${columns("task", "state", "owner", "details")}`)];
	const start = Math.max(0, Math.min(selected - Math.floor(count / 2), rows.length - count));
	for (const [i, row] of rows.slice(start, start + count).entries()) {
		const active = start + i === selected;
		const reason = row.blocker ?? (row.waitingOn.length ? `Waiting on ${waiting(row)}` : undefined);
		const note = reason ? `${reason} · ${row.description}` : row.description;
		const label = row.stale ? t.fg("warning", "stale · ") : "";
		const line = columns(text(row.id), row.state, owner(row), label + text(note));
		lines.push(active ? ` ${t.fg("accent", ">")} ${t.bold(line)}` : `   ${line}`);
	}
	return lines;
}

// Two header lines, three footer lines, one selected-task heading.
const detailHeight = (rows: number) => Math.max(1, rows - 6);

export class BoardTasks {
	private selected = 0;
	private expanded = false;
	private scroll = 0;

	constructor(private snap: SwarmSnapshot) {}

	private get final() {
		return this.snap.phase === "done" || this.snap.phase === "stopped";
	}

	update(snap: SwarmSnapshot) {
		const id = this.snap.tasks?.rows[this.selected]?.id;
		this.snap = snap;
		const rows = snap.tasks?.rows ?? [];
		const index = rows.findIndex((r) => r.id === id);
		if (index < 0) {
			this.selected = Math.max(0, Math.min(this.selected, rows.length - 1));
			this.expanded = false;
			this.scroll = 0;
		} else this.selected = index;
	}

	handleInput(data: string, terminal?: { columns: number; rows: number }) {
		const rows = this.snap.tasks?.rows ?? [];
		const row = rows[this.selected];
		const back = matchesKey(data, "escape") || data === "q";
		if (back && !this.expanded) return { type: "close" } as const;
		if (!row) return;
		if (back || matchesKey(data, "enter")) {
			this.expanded = !this.expanded;
			this.scroll = 0;
			return;
		}
		const delta = matchesKey(data, "up") || data === "k" ? -1 : matchesKey(data, "down") || data === "j" ? 1 : 0;
		if (!delta) return;
		if (this.expanded) {
			const max = terminal
				? Math.max(0, details(row, terminal.columns, this.final).body.length - detailHeight(terminal.rows))
				: Infinity;
			this.scroll = Math.max(0, Math.min(max, Math.min(this.scroll, max) + delta));
		} else this.selected = Math.max(0, Math.min(rows.length - 1, this.selected + delta));
	}

	render({ theme: t }: RenderKit, width: number, height: number, next: string): string[] {
		const rows = this.snap.tasks?.rows ?? [];
		const row = rows[this.selected];
		const border = t.fg("borderMuted", "─".repeat(width));
		const title = ` ${t.fg("accent", t.bold("Swarm board · Tasks"))} · ${this.final ? "final" : "live"} · read-only · ${text(this.snap.plan.id)}`;
		const out = [title, border];
		const keys: [string, string][] = [["tab", next]];
		let status = `${rows.length} tasks`;
		if (!row) out.push(this.final ? " No tasks recorded" : " No tasks yet");
		else {
			const { heading, body } = details(row, width, this.final);
			let budget = detailHeight(height);
			if (!this.expanded && budget >= 3) {
				const count = Math.min(rows.length, Math.max(1, Math.floor((budget - 2) / 2)));
				out.push(...list(t, rows, this.selected, width, count), border);
				budget -= count + 2;
			}
			const at = Math.min(this.scroll, Math.max(0, body.length - budget));
			out.push(t.bold(text(heading)), ...body.slice(at, at + budget));
			status = `Task ${this.selected + 1}/${rows.length} · lines ${at + 1}–${Math.min(at + budget, body.length)} of ${body.length}`;
			keys.push(["↑↓", this.expanded ? "scroll" : "select"], ["enter", this.expanded ? "collapse" : "expand"]);
		}
		keys.push(["esc", "back"]);
		const info = this.snap.tasks?.gap ? t.fg("warning", "Task changes not saved") : t.fg("muted", status);
		const footer = [border, ` ${info}`, ` ${hints(t, keys)}`];
		while (out.length + footer.length < height) out.push("");
		return [...out.slice(0, Math.max(1, height - footer.length)), ...footer]
			.slice(0, height)
			.map((l) => clip(l, width));
	}
}
