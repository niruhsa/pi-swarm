import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { ReviewSummary } from "../src/controller/completion.ts";
import { type Finding, Review, type ReviewReport } from "../src/controller/review.ts";
import { TaskRegistry } from "../src/controller/tasks.ts";
import { fixtureSnapshot } from "../src/fixtures/gguf-peek.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import type { SwarmSnapshot } from "../src/types.ts";
import { BoardView } from "../src/ui/board.ts";
import { plainKit } from "../src/ui/plain.ts";

const tab = "\t",
	enter = "\r",
	esc = "\x1b",
	up = "\x1b[A",
	down = "\x1b[B";
const empty = () => new Review("inspect", "verifier", "unused").snapshot();
const blocker: Finding = {
	findingId: "F-1",
	candidateId: "C-1",
	severity: "blocking",
	status: "open",
	route: "worker-1",
	path: "src/parse.ts",
	side: "base",
	line: 9,
	endLine: 12,
	reasoning: "Drops empty input",
	scenario: "Missing first row",
	taskId: "T-1",
	criterionId: "AC-1",
	rechecks: [],
};
const suggestion: Finding = {
	findingId: "F-2",
	candidateId: "C-1",
	severity: "suggestion",
	status: "suggestion",
	location: "All parsers",
	reasoning: "Share the trim helper",
	scenario: "Divergent normalization",
	rechecks: [],
};
const report: ReviewReport = {
	candidateId: "C-1",
	assignmentId: "L-1",
	generation: 1,
	member: "inspect",
	at: "2026-01-01",
	pages: 2,
	pagesServed: 2,
	verdict: "changes_requested",
	note: "Check input boundaries",
	findingIds: ["F-1", "F-2"],
	rechecks: [],
};
function reviewed(overrides: Partial<ReviewSummary> = {}): ReviewSummary {
	return {
		...empty(),
		candidateId: "C-1",
		current: true,
		criteriaVersion: 3,
		gaps: [],
		revision: { kind: "git", commit: "abcdef1234567890", epoch: 1, token: "1:abcdef1234567890" },
		verdict: report.verdict,
		reports: [report],
		findings: [suggestion, blocker],
		...overrides,
	};
}
function snap(review?: ReviewSummary): SwarmSnapshot {
	const s = fixtureSnapshot("board");
	s.plan = {
		...s.plan,
		members: [...s.plan.members, { id: "inspect", role: "reviewer", workspace: { kind: "readonly" }, brief: "Review" }],
	};
	return { ...s, review };
}
function open(s: SwarmSnapshot) {
	const board = new BoardView(s, { ...DEFAULT_POLICY, userPosts: "direct" });
	board.handleInput(tab);
	board.handleInput(tab);
	return board;
}
const screen = (board: BoardView, width = 120, rows = 24) => board.render(plainKit, width, rows).join("\n");

describe("Code review board pane", () => {
	it("cycles through both optional tabs and keeps their selections independent", () => {
		const s = snap(reviewed());
		s.plan.tasks = [
			{ id: "T-1", description: "Implement parser" },
			{ id: "T-2", description: "Test parser" },
		];
		s.tasks = new TaskRegistry("unused", s.plan, () => true).snapshot({ open: [blocker] });
		const board = new BoardView(s, DEFAULT_POLICY, 10);
		board.handleInput(tab);
		expect(screen(board)).toContain("tab tasks");
		board.handleInput(tab);
		expect(board.pane).toBe("tasks");
		expect(screen(board)).toContain("Open findings: F-1");
		expect(screen(board, 60)).toContain("tab code review");
		board.handleInput(down);
		board.handleInput(enter);
		expect(screen(board)).toContain("T-2 v1");
		board.handleInput(tab);
		expect(board.pane).toBe("review");
		expect(screen(board)).toContain("> F-1");
		expect(screen(board)).toContain("tab posts");
		board.handleInput(down);
		board.handleInput(enter);
		board.update({ ...s, phase: "done" });
		expect(screen(board)).toContain("F-2 · suggestion");
		board.handleInput(tab);
		expect(board).toMatchObject({ pane: "posts", sel: 10, expanded: false });
		board.handleInput(tab);
		board.handleInput(tab);
		expect(screen(board)).toContain("> T-2");
		expect(screen(board)).toContain("Tasks · final");
		board.handleInput(tab);
		expect(screen(board)).toContain("> F-2");
		expect(screen(board)).toContain("final · done");
	});

	it("cycles only applicable panes and restores post and roster controls", () => {
		const board = new BoardView(fixtureSnapshot("board"), { ...DEFAULT_POLICY, userPosts: "direct" });
		board.handleInput(tab);
		expect(screen(board)).toContain("tab posts");
		board.handleInput(tab);
		expect(board.pane).toBe("posts");
		board.update(snap());
		board.handleInput(up);
		const selected = board.sel;
		board.handleInput(tab);
		board.handleInput("j");
		expect(screen(board)).toContain("tab code review");
		board.handleInput(tab);
		expect(screen(board, 60)).toContain("Code review · @inspect");
		expect(screen(board)).toContain("tab posts");
		for (const key of ["o", "n", "@", "f", "p", down, "k"]) expect(board.handleInput(key)).toBeUndefined();
		expect(board.filter).toBeUndefined();
		expect(board.follow).toBe(false);
		board.handleInput(tab);
		expect(board.pane).toBe("posts");
		expect(board.sel).toBe(selected);
		expect(board.handleInput("@")).toEqual({ type: "post" });
		board.handleInput(tab);
		expect(board.handleInput("o")).toEqual({ type: "open", member: "worker-1" });
		board.handleInput(tab);
		board.handleInput(enter);
		board.update(fixtureSnapshot("board"));
		expect(board.pane).toBe("posts");
		expect(board.expanded).toBe(false);
	});

	it("explains the first nomination, progress, incomplete report and reviewer failure without interpreting posts", () => {
		const s = snap(empty());
		s.posts = [{ seq: 1, from: "inspect", to: [], kind: "result", text: "approved", ts: 1 }];
		const board = open(s);
		expect(screen(board)).toContain("Awaiting first nomination");
		expect(screen(board)).toContain("@coordinator nominates");
		expect(screen(board)).not.toContain("approved");
		const review = new Review("inspect", "verifier", "unused");
		review.failure = "missing\ninput\x1b[31m";
		review.unavailable = "stopped";
		board.update(snap(review.snapshot()));
		expect(screen(board)).toContain("missing input");
		expect(screen(board)).not.toContain(esc);
		expect(screen(board)).toContain("@inspect unavailable: stopped");
		board.update(
			snap(
				reviewed({
					verdict: undefined,
					findings: [],
					reports: [],
					gaps: [{ source: "review", id: "incomplete", who: ["inspect"], reason: "diff pages 1/2" }],
				}),
			),
		);
		expect(screen(board)).toContain("C-1 · pending");
		expect(screen(board)).toContain("diff pages 1/2");
		board.update(
			snap(
				reviewed({
					verdict: "incomplete",
					findings: [],
					reports: [{ ...report, verdict: "incomplete", note: "Need more context" }],
				}),
			),
		);
		expect(screen(board)).toContain("C-1 · incomplete");
		expect(screen(board)).toContain("Need more context");
	});

	it("keeps finding IDs selected across resort, explicit rechecks and final delivery", () => {
		const board = open(snap(reviewed()));
		const initial = screen(board);
		for (const fact of [
			"C-1 · changes requested",
			"criteria v3",
			"git abcdef123456",
			"Check input boundaries",
			"> F-1",
			"1 open blocker · 1 suggestion · 0 resolved",
			"@worker-1",
			"base src/parse.ts:9–12",
			"Missing first row",
			"T-1",
			"AC-1",
			"suggestion",
		])
			expect(initial).toContain(fact);
		board.handleInput(down);
		expect(screen(board)).toContain("Where: All parsers");
		const stillOpen: Finding = {
			...blocker,
			rechecks: [
				{
					candidateId: "C-2",
					findingId: "F-1",
					disposition: "still_open",
					location: "new parser",
					rationale: "Still drops zero",
					route: "worker-1",
				},
			],
		};
		board.update(
			snap(reviewed({ candidateId: "C-2", findings: [{ ...blocker, findingId: "F-3" }, stillOpen, suggestion] })),
		);
		expect(screen(board)).toContain("> F-2");
		board.handleInput("k");
		expect(screen(board)).toContain("still open: Still drops zero");
		board.handleInput(enter);
		const resolved: Finding = {
			...stillOpen,
			status: "resolved",
			rechecks: [
				...stillOpen.rechecks,
				{
					candidateId: "C-3",
					findingId: "F-1",
					disposition: "resolved",
					path: "parse.ts",
					line: 15,
					rationale: "Empty rows preserved",
				},
			],
		};
		const final = reviewed({
			candidateId: "C-3",
			revision: { kind: "folder", epoch: 3, token: "3:feed", manifest: "feed" },
			verdict: "approved",
			reports: [report, { ...report, candidateId: "C-3", verdict: "approved", note: "Rechecked" }],
			findings: [resolved, suggestion],
		});
		board.update({ ...snap(final), phase: "done" });
		const detail = screen(board, 60);
		for (const fact of [
			"final · done",
			"C-3 · approved",
			"manifest feed",
			"F-1 · resolved",
			"From C-1 (superseded)",
			"Recheck C-3 · resolved: Empty rows preserved",
			"parse.ts:15",
			"C-2 (superseded)",
		])
			expect(detail).toContain(fact);
		expect(board.handleInput(esc)).toBeUndefined();
		expect(screen(board)).toContain("> F-1");
		board.handleInput("j");
		expect(screen(board)).toContain("Historical · C-1 (superseded) · changes requested");
		expect(screen(board)).toContain("Current · C-3 · approved");
		expect(board.handleInput("q")).toEqual({ type: "close" });
	});

	it("shows a superseded nomination even if the reviewer never submitted", () => {
		const assignment = { candidateId: "C-1", generation: 1 };
		const r = reviewed({ candidateId: "C-2", findings: [], reports: [], verdict: undefined });
		r.nominations.push({
			candidateId: "C-1",
			revision: r.revision!,
			criteriaVersion: 2,
			stale: "Approved scope changed",
			reviewer: { ...assignment, member: "inspect", assignmentId: "L-1" },
			verifier: { ...assignment, member: "verifier", assignmentId: "L-2" },
			diff: "private.diff",
		});
		const output = screen(open(snap(r)), 60);
		expect(output).toContain("C-2 · pending · criteria v3 · git abcdef12");
		expect(output).toContain("C-1 (superseded) · no report · Approved scope changed");
		expect(output).not.toContain("private.diff");
	});

	it("keeps a selected finding and a valid detail range on short terminals", () => {
		const board = open(snap(reviewed()));
		for (const rows of [8, 9, 10, 11]) {
			const output = screen(board, 60, rows);
			expect(output).toContain("> F-1");
			expect(output).toContain("From C-1");
			expect(output).not.toContain("lines 1–0");
			expect(output).toContain("tab posts");
		}
	});

	it("never promotes historical approval when stale, renominated or stopped", () => {
		const old = reviewed({
			findings: [],
			current: false,
			verdict: undefined,
			reports: [{ ...report, verdict: "approved" }],
			gaps: [{ source: "review", id: "stale", who: ["coordinator"], reason: "Approved scope changed" }],
		});
		const board = open(snap(old));
		expect(screen(board)).toContain("C-1 · stale");
		expect(screen(board)).toContain("Approved scope changed");
		expect(screen(board)).toContain("Historical · C-1 (stale) · approved");
		board.update({ ...snap({ ...old, current: true, candidateId: "C-2", gaps: [] }), phase: "stopped" });
		expect(screen(board)).toContain("C-2 · incomplete");
		expect(screen(board)).toContain("Historical · C-1 (superseded) · approved");
		expect(screen(board)).not.toContain("Current ·");
	});

	it("windows many findings, scrolls wrapped details and renders without mutation or Markdown", () => {
		const findings = Array.from({ length: 50 }, (_, i) => ({
			...blocker,
			findingId: `F-${i + 1}`,
			reasoning: "測試長い文 ".repeat(60),
			scenario: "last visible line",
		}));
		const s = snap(reviewed({ findings }));
		const original = structuredClone(s);
		const board = open(s);
		for (let i = 0; i < 35; i++) board.handleInput("j");
		const kit = {
			...plainKit,
			markdown: vi.fn(() => []),
			theme: { fg: (_: string, s: string) => `\x1b[31m${s}\x1b[39m`, bold: (s: string) => `\x1b[1m${s}\x1b[22m` },
		};
		for (const [width, rows] of [
			[40, 12],
			[60, 24],
			[100, 30],
			[148, 42],
		] as const) {
			const lines = board.render(kit, width, rows);
			expect(lines).toHaveLength(rows);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(stripTerminalSequences(lines.join("\n"))).toContain("> F-36");
		}
		expect(kit.markdown).not.toHaveBeenCalled();
		expect(s).toEqual(original);
		board.handleInput(enter);
		const top = screen(board, 40, 12);
		expect(top).not.toContain("last visible line");
		for (let i = 0; i < 60; i++) board.handleInput(down, 40, 12);
		const bottom = screen(board, 40, 12);
		expect(bottom).toContain("last visible line");
		screen(board, 148, 42);
		expect(screen(board, 40, 12)).toEqual(bottom);
		board.handleInput(up, 40, 12);
		expect(screen(board, 40, 12)).not.toEqual(bottom);
		board.handleInput(tab);
		expect(board.expanded).toBe(false);
		board.handleInput(tab);
		board.handleInput(tab);
		expect(screen(board)).toContain("> F-36");
		expect(board.handleInput(esc)).toEqual({ type: "close" });
	});
});
