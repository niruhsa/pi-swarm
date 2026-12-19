import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { TaskRegistry } from "../src/controller/tasks.ts";
import { fixtureSnapshot } from "../src/fixtures/gguf-peek.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import type { SwarmSnapshot, TaskDefinition } from "../src/types.ts";
import { BoardView } from "../src/ui/board.ts";
import type { RenderKit } from "../src/ui/format.ts";
import { plainKit } from "../src/ui/plain.ts";

const tasks = [
	{ id: "T-1", description: "Implement parser", criteria: ["AC-1"], files: ["parser.ts"] },
	{ id: "T-2", description: "Check parser", owner: "worker-2", dependsOn: ["T-1"] },
];
function tracked(definitions: TaskDefinition[] = tasks): SwarmSnapshot {
	const snap = fixtureSnapshot("board");
	snap.plan = { ...snap.plan, tasks: definitions };
	snap.tasks = new TaskRegistry("unused", snap.plan, () => true).snapshot({});
	return snap;
}
function open(snap = tracked()) {
	const view = new BoardView(snap, { ...DEFAULT_POLICY, userPosts: "direct" });
	view.handleInput("\t");
	view.handleInput("\t");
	expect(view.pane).toBe("tasks");
	return view;
}
const screen = (v: BoardView, width = 80, height = 24) => v.render(plainKit, width, height).join("\n");

describe("Task registry on /swarm board", () => {
	it("uses only applicable tabs and hints, including an empty tracked run", () => {
		const disabled = fixtureSnapshot("board");
		const v = new BoardView(disabled, DEFAULT_POLICY);
		expect(screen(v)).toContain("tab roster");
		v.handleInput("\t");
		expect(screen(v)).toContain("tab posts");
		v.handleInput("\t");
		expect(v.pane).toBe("posts");
		const snap = tracked();
		v.update({ ...snap, tasks: undefined });
		v.handleInput("\t");
		expect(screen(v)).toContain("tab tasks");
		v.handleInput("\t");
		expect(screen(v)).toContain("No tasks yet");
		v.update(tracked([]));
		for (const key of ["j", "k", "\r", "o", "n"]) expect(v.handleInput(key)).toBeUndefined();
		expect(screen(v)).toContain("tab posts");
		v.update(snap);
		expect(screen(v)).toContain("> T-1");
		v.handleInput("\t");
		expect(v.pane).toBe("posts");
		v.handleInput("\t");
		v.handleInput("\t");
		v.update(disabled);
		expect(v.pane).toBe("posts");
	});

	it("tracks selected ID across live changes, isolates post keys and keeps roster and post selection", () => {
		const snap = tracked();
		const v = new BoardView(snap, { ...DEFAULT_POLICY, userPosts: "direct" }, 10);
		v.handleInput("\t");
		v.handleInput("j");
		v.handleInput("\t");
		for (const key of ["p", "f", "o", "n", "@", "\x1b[A", "\x1b[B", "j"]) expect(v.handleInput(key)).toBeUndefined();
		expect(screen(v)).toContain("Waiting on: T-1 (todo)");
		const next = tracked();
		next.tasks!.rows.reverse();
		Object.assign(next.tasks!.rows[0]!, {
			state: "blocked",
			blocker: "Need samples",
			version: 3,
			ownerAvailable: false,
		});
		v.update(next);
		const shown = screen(v);
		for (const s of ["> T-2", "T-2 v3 · blocked · @worker-2 (unavailable)", "Blocker: Need samples", "Depends on: T-1"])
			expect(shown).toContain(s);
		expect(shown).not.toMatch(/Message ·|nudge|post as you|follow:/);
		v.handleInput("\t");
		expect(v).toMatchObject({ pane: "posts", follow: false, sel: 10, rosterSel: 1 });
		expect(v.filter).toBeUndefined();
		expect(v.handleInput("@")).toEqual({ type: "post" });
		v.handleInput("\t");
		v.handleInput("\t");
		expect(screen(v)).toContain("> T-2");
		v.update(tracked(tasks.slice(0, 1)));
		expect(screen(v)).toContain("> T-1");
		expect(v.handleInput("q")).toEqual({ type: "close" });
	});

	it("uses detached, in-memory registry facts, including stale submissions and final details", () => {
		const snap = tracked();
		const dir = mkdtempSync(join(tmpdir(), "swarm-board-tasks-"));
		const registry = new TaskRegistry(dir, snap.plan, () => true);
		const revision = { kind: "git", commit: "abc", epoch: 1, token: "1:abc" } as const;
		const id = "T-1";
		try {
			registry.mutate("worker-1", { op: "claim_task", id, expectedVersion: 1 });
			registry.mutate("worker-1", { op: "update_task", id, action: "start", expectedVersion: 2 });
			registry.mutate("worker-1", { op: "complete_task", id, note: "Parser ready", expectedVersion: 3 }, { revision }, [
				{ value: "abc", status: "delivered" },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const live = registry.snapshot({ revision });
		expect(live.rows[0]).not.toHaveProperty("history");
		expect(live.rows[0]?.stale).toBe(false);
		expect(live.rows[1]?.waitingOn).toEqual([]);
		live.rows[0]!.submission!.contributions![0]!.value = "forged";
		const final = registry.snapshot({});
		expect(final.rows[0]?.stale).toBe(true);
		expect(registry.serial).toBe(3);
		const v = open({ ...snap, tasks: final, phase: "stopped" });
		const markdown = vi.fn();
		const kit = { ...plainKit, markdown };
		const before = structuredClone(final);
		const lines = v.render(kit, 148, 24);
		expect(v.render(kit, 148, 24)).toEqual(lines);
		expect(final).toEqual(before);
		expect(markdown).not.toHaveBeenCalled();
		for (const part of [
			"Tasks · final",
			"stale",
			"review",
			"Submitted by @worker-1: Parser ready",
			"1:abc",
			"delivered: abc",
			"Criteria: AC-1",
			"Files: parser.ts",
		])
			expect(lines.join("\n")).toContain(part);
	});

	it("shows scoped blockers and storage gaps without passing control sequences through to the terminal", () => {
		const snap = tracked();
		snap.tasks!.gap = true;
		Object.assign(snap.tasks!.rows[0]!, {
			state: "changes_requested",
			description: "Fix\nparser\x1b[2J",
			findingIds: ["F-3"],
			gapIds: ["A-2"],
		});
		const lines = open(snap).render(plainKit, 60, 16);
		expect(lines.every((l) => !l.includes("\x1b[2J") && !/[\r\n]/.test(l))).toBe(true);
		for (const s of ["changes_requested", "unassigned", "Open findings: F-3", "Gaps: A-2", "Task changes not saved"])
			expect(lines.join("\n")).toContain(s);
	});

	it("windows many rows, scrolls long details, collapses before closing and fits ANSI terminals", () => {
		const snap = tracked(
			Array.from({ length: 64 }, (_, i) => ({
				id: `T-${i + 1}`,
				description: `Start ${"測試".repeat(120)} END`,
				owner: "worker-2",
			})),
		);
		const v = open(snap);
		for (let i = 0; i < 66; i++) v.handleInput("j");
		expect(screen(v, 60, 12)).toContain("> T-64");
		v.handleInput("k");
		expect(screen(v, 60, 12)).toContain("> T-63");
		const ansi: RenderKit = {
			...plainKit,
			theme: {
				fg: (_, s) => `\x1b[32m${s}\x1b[39m`,
				bold: (s) => `\x1b[1m${s}\x1b[22m`,
			},
		};
		for (const key of ["", "\r"]) {
			if (key) v.handleInput(key);
			for (const [w, h] of [
				[32, 8],
				[60, 12],
				[80, 24],
				[148, 42],
			] as const) {
				const lines = v.render(ansi, w, h);
				expect(lines).toHaveLength(h);
				expect(lines.every((l) => visibleWidth(l) <= w && !/[\r\n]/.test(l))).toBe(true);
			}
		}
		expect(screen(v, 60, 12)).not.toContain("END");
		const size = { columns: 60, rows: 12 };
		for (let i = 0; i < 20; i++) v.handleInput("\x1b[B", size);
		expect(screen(v, 60, 12)).toContain("END");
		v.handleInput("\x1b[A", size);
		expect(screen(v, 60, 12)).not.toContain("END");
		expect(v.handleInput("\x1b")).toBeUndefined();
		expect(screen(v, 60, 12)).toContain("> T-63");
		expect(v.handleInput("\x1b")).toEqual({ type: "close" });
	});
});
