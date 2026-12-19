import type { FileAccess } from "../types.ts";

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
