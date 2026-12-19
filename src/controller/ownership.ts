import type { FileAccess, MemberId } from "../types.ts";

export type Access = FileAccess & { rank?: number; expiresAt?: number };
export type Holding = FileAccess & {
	taskId: string;
	owner: string;
	status: "held" | "conflict" | "reader";
	expiresAt?: number;
};
interface AccessRow {
	id: string;
	owner?: string;
	access?: readonly Access[];
}

export function liveAccess(entries: readonly Access[], now: number) {
	return entries.filter((a) => a.expiresAt === undefined || a.expiresAt > now);
}

export function holdings(rows: readonly AccessRow[], now: number): Holding[] {
	const interests = rows.flatMap(({ id, owner, access }) =>
		owner
			? liveAccess(access ?? [], now).flatMap((a) =>
					a.rank === undefined ? [] : [{ ...a, rank: a.rank, taskId: id, owner }],
				)
			: [],
	);
	interests.sort((a, b) => a.rank - b.rank || Number(a.taskId.slice(2)) - Number(b.taskId.slice(2)));
	const winners = new Map<string, FileAccess["mode"]>();
	return interests.map(({ rank, ...entry }) => {
		const { path, mode } = entry;
		if (mode === "read-only") return { ...entry, status: "reader" };
		const first = winners.get(path);
		if (!first) winners.set(path, mode);
		return { ...entry, status: !first || (mode === "shared" && first === "shared") ? "held" : "conflict" };
	});
}

export function fileWarnings(
	actor: string,
	paths: string[],
	current: Holding[],
	earlier?: ReadonlyMap<string, readonly MemberId[]>,
): string[] {
	const warnings: string[] = [];
	const byPath = new Map<string, Holding[]>();
	for (const h of current) {
		const group = byPath.get(h.path) ?? [];
		group.push(h);
		byPath.set(h.path, group);
	}
	for (const path of [...new Set(paths)].sort()) {
		const group = byPath.get(path) ?? [];
		const own = group.some((h) => h.owner === actor && h.status === "held");
		const writer = group.find((h) => h.status === "held");
		const reader = group.find((h) => h.owner === actor && h.status === "reader");
		const label = JSON.stringify(path);
		if (!own && writer)
			warnings.push(
				`${label} · ${writer.taskId} @${writer.owner} holds ${writer.mode}${writer.expiresAt !== undefined ? " (reserved)" : ""}. Use request_help to propose an edit, transfer or sharing.`,
			);
		if (!own && reader)
			warnings.push(`${label} · ${reader.taskId} @${actor} is read-only. Ask the coordinator to arrange an edit.`);
		const peers = [...new Set(earlier?.get(path))].filter((id) => id !== actor).sort();
		if (peers.length)
			warnings.push(
				`${label} · reported overlap with ${peers.map((id) => `@${id}`).join(", ")}. Compare submissions in list_tasks and coordinate via request_help.`,
			);
	}
	return warnings.length <= 20 ? warnings : [...warnings.slice(0, 19), `${warnings.length - 19} more warnings omitted`];
}

/** Run-local reports are hints only. They never enter task evidence or select a delivery. */
export class FileReports {
	private reports = new Map<string, { actor: string; paths: Map<string, boolean>; incomplete: boolean }>();
	private agreements = new Set<string>();
	agree(path: string, a: string, b: string) {
		this.agreements.add(JSON.stringify([path, ...[a, b].sort()]));
	}
	record(task: string, actor: string, paths: string[], current: Holding[]) {
		const used = new Set<string>();
		for (const [id, r] of this.reports)
			if (id !== task && r.actor === actor) for (const path of r.paths.keys()) used.add(path);
		const shared = new Set(
			current.filter((h) => h.owner === actor && h.status === "held" && h.mode === "shared").map((h) => h.path),
		);
		const report = { actor, paths: new Map<string, boolean>(), incomplete: false };
		for (const path of paths) {
			if (!used.has(path) && used.size >= 4096) {
				report.incomplete = true;
				continue;
			}
			used.add(path);
			report.paths.set(path, shared.has(path));
		}
		this.reports.set(task, report);
	}
	preview(actor: string, paths: string[], current: Holding[]) {
		const earlier = new Map<string, string[]>();
		const shared = new Set(
			current.filter((h) => h.owner === actor && h.status === "held" && h.mode === "shared").map((h) => h.path),
		);
		for (const report of this.reports.values()) {
			if (report.actor === actor) continue;
			for (const [path, wasShared] of report.paths) {
				if (
					(wasShared && shared.has(path)) ||
					this.agreements.has(JSON.stringify([path, ...[actor, report.actor].sort()]))
				)
					continue;
				const ids = earlier.get(path) ?? [];
				ids.push(report.actor);
				earlier.set(path, ids);
			}
		}
		return fileWarnings(actor, paths, current, earlier);
	}
	get incomplete() {
		return [...this.reports.values()].some((r) => r.incomplete);
	}
}
