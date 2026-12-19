import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseMentions } from "../src/board/mentions.ts";
import { BoardClient, BoardServer } from "../src/board/socket.ts";
import { type BoardPage, LocalBoard } from "../src/board/store.ts";
import { isCorrectionOperation } from "../src/correction-tools.ts";
import type { BoardEntry } from "../src/types.ts";

it("corrections validate versions, bounded evidence and reject forged authority", () => {
	const good = {
		op: "close_correction",
		id: "BUG-1",
		expectedVersion: 1,
		revision: "1:abc",
		attemptIds: ["E-1"],
		note: "observed",
	};
	expect(isCorrectionOperation(good)).toBe(true);
	for (const patch of [
		{ actor: "verifier" },
		{ generation: 2 },
		{ path: "." },
		{ model: "other" },
		{ command: "ls" },
		{ id: "BUG-01" },
		{ expectedVersion: 0 },
		{ attemptIds: [] },
		{ attemptIds: ["E-1", "E-1"] },
		{ note: "  " },
		{ note: "a\nb" },
		{ note: "x".repeat(1001) },
	])
		expect(isCorrectionOperation({ ...good, ...patch })).toBe(false);
	expect(isCorrectionOperation({ op: "holdTaskForCorrection", taskId: "T-1" })).toBe(false);
});
const ROSTER = ["coordinator", "worker-1", "worker-2", "verifier"];
const tmp = () => mkdtempSync(join(tmpdir(), "swarm-board-"));

describe("parseMentions", () => {
	it("finds roster members once each, in order", () => {
		expect(parseMentions("@worker-2 please, then @verifier. cc @worker-2", ROSTER)).toEqual(["worker-2", "verifier"]);
	});

	it("ignores unknown names, emails, code spans and fenced code", () => {
		const text = [
			"Hi @nobody, mail me at a@worker-1.dev",
			"Use `@worker-1` as an example",
			"```py",
			"@verifier.fixture",
			"```",
		].join("\n");
		expect(parseMentions(text, ROSTER)).toEqual([]);
	});

	it("is case-insensitive and returns the roster spelling", () => {
		expect(parseMentions("@Verifier ready", ROSTER)).toEqual(["verifier"]);
	});
});

describe("LocalBoard", () => {
	it("appends numbered posts to board.jsonl and reloads them", () => {
		const dir = tmp();
		const board = new LocalBoard(dir, ROSTER, () => 1000);
		const a = board.postSync("coordinator", { to: ["worker-1"], kind: "brief", text: "You own reader.py" });
		const b = board.postSync("worker-1", { text: "Done, @verifier please check", ref: 1 });
		expect([a.seq, b.seq]).toEqual([1, 2]);
		expect(b.to).toEqual(["verifier"]);
		expect(b.ref).toBe(1);
		expect(readFileSync(join(dir, "board.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
		expect(new LocalBoard(dir, ROSTER).last).toBe(2);
	});

	it("rejects unknown recipients and empty posts", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		expect(() => board.postSync("worker-1", { to: ["@ghost"], text: "hi" })).toThrow(/Unknown member @ghost/);
		expect(() => board.postSync("worker-1", { text: "  " })).toThrow(/needs some text/);
	});

	it("does not address authors to themselves", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		expect(board.postSync("worker-1", { text: "note to self @worker-1" }).to).toEqual([]);
	});

	it("tracks read cursors and unread mentions", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		board.postSync("coordinator", { to: ["worker-1"], text: "one" });
		board.postSync("coordinator", { to: ["worker-2"], text: "two" });
		board.postSync("verifier", { text: "@worker-1 three" });
		expect(board.unreadFor("worker-1")).toEqual([1, 3]);
		expect(board.readSync(0, "worker-1", 2).last).toBe(2);
		expect(board.unreadFor("worker-1")).toEqual([3]);
		board.readSync(2, "worker-1");
		expect(board.unreadFor("worker-1")).toEqual([]);
	});

	it("keeps a mention unread when the member posts without reading it", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		board.postSync("coordinator", { to: ["worker-1"], text: "brief" });
		board.readSync(0, "worker-1");
		// A new mention lands while worker-1 works; worker-1 then posts its result without reading.
		const late = board.postSync("verifier", { text: "@worker-1 also handle u64" });
		board.postSync("worker-1", { text: "Done, @verifier please check" });
		expect(board.unreadFor("worker-1")).toEqual([late.seq]);
	});

	it("routes controller projections only to explicit recipients, even with channel/thread wakes", () => {
		const board = new LocalBoard(tmp(), ROSTER, Date.now, { wake: ["channel", "thread"] });
		board.postSync("worker-1", { text: "hello" });
		board.postSync("system", { text: "@verifier", to: ["worker-2"], ref: 1 }, { explicit: true });
		board.postSync("system", { text: "@worker-2" }, { explicit: true });
		expect(board.unreadFor("verifier")).toEqual([1]);
		expect(board.unreadFor("worker-2")).toEqual([1, 2]);
		expect(() => board.postSync("worker-1", { text: "hi" }, { explicit: true })).toThrow();
	});

	it("notifies subscribers of each post", () => {
		const board = new LocalBoard(tmp(), ROSTER);
		const seen: BoardEntry[] = [];
		const off = board.subscribe((e) => seen.push(e));
		board.postSync("coordinator", { text: "a" });
		off();
		board.postSync("coordinator", { text: "b" });
		expect(seen.map((e) => e.text)).toEqual(["a"]);
	});
});

describe("board socket", () => {
	it("keeps simultaneous boards independent when one closes", async () => {
		const first = new BoardServer(() => ({ parked: false, unread: [] }));
		const second = new BoardServer(() => ({ parked: true, unread: [] }));
		const clients: BoardClient[] = [];
		try {
			const path = await first.listen();
			const other = new BoardClient(await second.listen(), "worker-1");
			const client = new BoardClient(path, "worker-1");
			clients.push(client, other);
			expect(await client.request({ op: "park" })).toMatchObject({ parked: false });
			client.close();
			await first.close();
			const late = new BoardClient(path, "worker-1");
			clients.push(late);
			await expect(late.request({ op: "park" })).rejects.toThrow();
			expect(await other.request({ op: "park" })).toMatchObject({ parked: true });
		} finally {
			for (const client of clients) client.close();
			await Promise.all([first.close(), second.close()]);
		}
	});

	it("rejects malformed and oversized frames before dispatch", async () => {
		let calls = 0;
		const seen: unknown[] = [];
		const contract = { op: "publish_contract" as const, taskIds: ["T-1"], text: "parser", sourcePost: 1 };
		const server = new BoardServer((_member, req) => {
			seen.push(req);
			calls++;
			return { data: true };
		});
		const client = new BoardClient(await server.listen(), "worker-1");
		try {
			for (const req of [
				{ op: "oops" },
				...[
					{ author: "worker-2" },
					{ taskIds: [] },
					{ taskIds: ["T-1", "T-1"] },
					{ sourcePost: 0 },
					{ text: "x\ny" },
					{ text: "📖".repeat(501) },
					{ supersede: { id: "K-1", expectedRevision: 0 } },
					{ supersede: { id: "K-1", expectedRevision: 1, extra: true } },
				].map((extra) => ({ ...contract, ...extra })),
				{ op: "read_decisions", kind: "contract" },
				{ op: "search_knowledge", query: " " },
				{ op: "search_knowledge", query: "📖".repeat(65) },
				{ op: "knowledge_brief", actor: "worker-2" },
				{ op: "search_knowledge", limit: 21 },
				{ op: "model_request", reason: "retry", nonce: "a".repeat(32), fingerprint: "b".repeat(64), approved: true },
				{ op: "model_request", reason: "other", nonce: "a".repeat(32), fingerprint: "b".repeat(64) },
				{ op: "list_tasks", actor: "coordinator" },
				{ op: "claim_task", id: "T-1", expectedVersion: 1, owner: "worker-1" },
				{ op: "handoff_task", id: "T-1", expectedVersion: 0, to: "worker-1", note: "transfer" },
				{ op: "update_task", id: "T-1", expectedVersion: 1, action: "done" },
				{ op: "complete_task", id: "T-1", expectedVersion: 1, note: "ready", revision: "forged" },
				{ op: "request_help", id: "T-1", reason: "x".repeat(501) },
				{ op: "read_review_candidate", candidateId: "C-1", assignmentId: "L-1", nonce: "a".repeat(32), page: -1 },
				...[
					{ actor: "inspect" },
					{ generation: 2 },
					{ candidateId: "C-0" },
					{ assignmentId: "L-0" },
					{ verdict: "pass" },
					{ findings: Array(33).fill({}) },
					{ rechecks: [{ findingId: "F-1", disposition: "closed" }] },
					{ note: "x".repeat(1001) },
					...[{ line: 0 }, { severity: "fatal" }, { findingId: "F-1" }, { taskId: "T-01" }, { scenario: " " }].map(
						(f) => ({
							findings: [{ severity: "blocking", reasoning: "logic", scenario: "empty input", path: "app", ...f }],
						}),
					),
				].map((extra) => ({
					op: "submit_review",
					candidateId: "C-1",
					assignmentId: "L-1",
					verdict: "approved",
					findings: [],
					rechecks: [],
					...extra,
				})),
				{ op: "list_acceptance", member: "v" },
				...[
					{ kind: "waive" },
					{ actor: "user" },
					{ criterionId: "AC-00" },
					{ expectedCriterionRevision: 0 },
					{ note: " " },
					{ note: "x".repeat(1001) },
					{ attemptIds: ["E-1", "E-1"] },
					{ attemptIds: ["file"] },
				].map((extra) => ({
					op: "report_acceptance",
					criterionId: "AC-1",
					expectedCriterionRevision: 1,
					kind: "verified",
					revision: "1:abc",
					note: "observed",
					...extra,
				})),
				{ op: "read", limit: -1 },
				{ op: "post", draft: { text: "@verifier", explicit: true } },
				{ op: "run_verification_check", nonce: "a".repeat(32), checkId: "test", argv: ["ls"] },
				{ op: "cancel_check", nonce: "x" },
				{ op: "park", reason: "!".repeat(1100000) },
			])
				await expect(client.request(req as never)).rejects.toThrow();
			expect(calls).toBe(0);
			const valid = [
				contract,
				{ ...contract, op: "share_discovery", kind: "open_question" },
				{ ...contract, op: "record_decision", kind: "decision" },
				{ op: "read_decisions", before: 2 },
				{ op: "search_knowledge", query: ".*" },
			];
			for (const req of valid) await client.request(req as never);
			expect(seen).toEqual(valid);
		} finally {
			client.close();
			await server.close();
		}
	});

	it("serves post, read and park, and reports handler errors", async () => {
		const board = new LocalBoard(tmp(), ROSTER);
		const server = new BoardServer((member, req) => {
			if (req.op === "post") return { entry: board.postSync(member, req.draft) };
			if (req.op === "read") return { page: board.readSync(req.since ?? 0, member, req.limit) };
			return { parked: true, unread: [] };
		});
		const path = await server.listen();
		const client = new BoardClient(path, "worker-1");
		try {
			const { entry } = await client.request<{ entry: BoardEntry }>({ op: "post", draft: { text: "@verifier ready" } });
			expect(entry).toMatchObject({ seq: 1, from: "worker-1", to: ["verifier"] });
			const { page } = await client.request<{ page: BoardPage }>({ op: "read" });
			expect(page.last).toBe(1);
			await expect(client.request({ op: "post", draft: { to: ["ghost"], text: "x" } })).rejects.toThrow(/ghost/);
			expect(await client.request({ op: "park" })).toEqual({ parked: true, unread: [] });
		} finally {
			client.close();
			await server.close();
		}
	});
});
