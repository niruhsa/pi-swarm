// Members talk to the controller's board over local IPC, one JSON object per line.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AcceptanceRow, AcceptanceSnapshot } from "../controller/acceptance.ts";
import { correctionOperation } from "../correction-tools.ts";
import { knowledgeOperation } from "../knowledge-tools.ts";
import { taskOperation } from "../task-tools.ts";
import type { BoardEntry, MemberId } from "../types.ts";
import type { BoardDraft, BoardPage } from "./store.ts";

const strict = { additionalProperties: false };
const nonce = Type.String({ pattern: "^[a-f0-9-]{32,64}$" });
const fingerprints = Type.Record(Type.String(), Type.String({ maxLength: 128 }));
export const reportFields = {
	criterionId: Type.String({ pattern: "^AC-[1-9][0-9]{0,11}$" }),
	expectedCriterionRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
	revision: Type.String({ minLength: 1, maxLength: 128 }),
	kind: Type.Union([Type.Literal("implemented"), Type.Literal("verified"), Type.Literal("gap")]),
	note: Type.String({ minLength: 1, maxLength: 1000, pattern: "\\S" }),
	attemptIds: Type.Optional(
		Type.Array(Type.String({ pattern: "^E-[1-9][0-9]{0,3}$" }), { minItems: 1, maxItems: 16, uniqueItems: true }),
	),
};
export const reportSchema = Type.Object(reportFields, strict);
export type AcceptanceReport = Type.Static<typeof reportSchema>;
const reviewIds = {
	candidateId: Type.String({ pattern: "^C-[1-9][0-9]{0,9}$" }),
	assignmentId: Type.String({ pattern: "^L-[1-9][0-9]{0,9}$" }),
};
const reviewText = Type.String({ minLength: 1, maxLength: 1000, pattern: "\\S" });
const reviewPath = Type.Optional(Type.String({ minLength: 1, maxLength: 1024 }));
const side = Type.Optional(Type.Union([Type.Literal("base"), Type.Literal("current")]));
const line = Type.Optional(Type.Integer({ minimum: 1, maximum: 100000000 }));
const location = { path: reviewPath, side, line, endLine: line, location: Type.Optional(reviewText) };
export const candidateSchema = Type.Object(
	{ ...reviewIds, path: reviewPath, side, page: Type.Optional(Type.Integer({ minimum: 0, maximum: 4095 })) },
	strict,
);
export type CandidateRead = Type.Static<typeof candidateSchema>;
export const reviewSchema = Type.Object(
	{
		...reviewIds,
		verdict: Type.Union([Type.Literal("approved"), Type.Literal("changes_requested"), Type.Literal("incomplete")]),
		note: Type.Optional(reviewText),
		findings: Type.Array(
			Type.Object(
				{
					...location,
					severity: Type.Union([Type.Literal("blocking"), Type.Literal("suggestion")]),
					reasoning: reviewText,
					scenario: reviewText,
					criterionId: Type.Optional(reportFields.criterionId),
					taskId: Type.Optional(Type.String({ pattern: "^T-[1-9][0-9]{0,11}$" })),
				},
				strict,
			),
			{ maxItems: 32 },
		),
		rechecks: Type.Array(
			Type.Object(
				{
					...location,
					findingId: Type.String({ pattern: "^F-[1-9][0-9]{0,9}$" }),
					disposition: Type.Union([Type.Literal("resolved"), Type.Literal("still_open")]),
					rationale: reviewText,
				},
				strict,
			),
			{ maxItems: 64 },
		),
	},
	strict,
);
export type ReviewSubmission = Type.Static<typeof reviewSchema>;
const Operation = Type.Union([
	knowledgeOperation,
	Type.Object({ op: Type.Literal("knowledge_brief") }, strict),
	correctionOperation,
	taskOperation,
	Type.Object({ op: Type.Literal("read_review_candidate"), ...candidateSchema.properties, nonce }, strict),
	Type.Object({ op: Type.Literal("cancel_review_read"), nonce }, strict),
	Type.Object({ op: Type.Literal("submit_review"), ...reviewSchema.properties }, strict),
	Type.Object({ op: Type.Literal("list_acceptance") }, strict),
	Type.Object({ op: Type.Literal("report_acceptance"), ...reportFields }, strict),
	Type.Object(
		{ op: Type.Literal("run_verification_check"), checkId: Type.String({ minLength: 1, maxLength: 48 }), nonce },
		strict,
	),
	Type.Object({ op: Type.Literal("cancel_check"), nonce }, strict),
	Type.Object(
		{
			op: Type.Literal("submit_verification"),
			revision: Type.String({ minLength: 1, maxLength: 128 }),
			attemptIds: Type.Array(Type.String({ pattern: "^E-[1-9][0-9]{0,3}$" }), { maxItems: 16, uniqueItems: true }),
			verdict: Type.Union([Type.Literal("sufficient"), Type.Literal("gaps")]),
			note: Type.String({ minLength: 1, maxLength: 2000, pattern: "\\S" }),
		},
		strict,
	),
]);
export type Operation = Type.Static<typeof Operation>;
const nat = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const actor = Type.String({ minLength: 1, maxLength: 128 });
const modelRequest = Type.Object(
	{
		op: Type.Literal("model_request"),
		nonce,
		fingerprint: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		reason: Type.Union([
			Type.Literal("user"),
			Type.Literal("continuation"),
			Type.Literal("retry"),
			Type.Literal("direct"),
		]),
	},
	strict,
);
const Frame = Type.Object(
	{
		id: nat,
		member: actor,
		capability: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
		req: Type.Union([
			modelRequest,
			Operation,
			Type.Object(
				{
					op: Type.Literal("read"),
					since: Type.Optional(nat),
					limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
				},
				strict,
			),
			Type.Object({ op: Type.Literal("park"), reason: Type.Optional(Type.String({ maxLength: 8192 })) }, strict),
			Type.Object(
				{
					op: Type.Literal("post"),
					draft: Type.Object(
						{
							text: Type.String({ maxLength: 65536 }),
							to: Type.Optional(Type.Array(actor, { maxItems: 128 })),
							ref: Type.Optional(nat),
							kind: Type.Optional(Type.Union([Type.Literal("message"), Type.Literal("result")])),
						},
						strict,
					),
					tested: Type.Optional(Type.String({ maxLength: 64 })),
					ran: Type.Optional(Type.Object({ before: fingerprints, after: fingerprints }, strict)),
				},
				strict,
			),
		]),
	},
	strict,
);
const MAX_FRAME = 1024 * 1024;

export type BoardRequest =
	| Type.Static<typeof modelRequest>
	| Operation
	/**
	 * `tested`: the commit the member's checkout was at when its last bash command ended (none: no
	 * command yet), so a sign-off counts only for a commit that was there while something ran.
	 */
	| {
			op: "post";
			draft: BoardDraft;
			tested?: string;
			/**
			 * Without git: the member's folder (file fingerprints by path, see folderFiles) just before
			 * its last bash command started and just after it ended, so a sign-off counts only for files
			 * that were there, unchanged, the whole time the command ran.
			 */
			ran?: { before: Record<string, string>; after: Record<string, string> };
	  }
	| { op: "read"; since?: number; limit?: number }
	| { op: "park"; reason?: string };

/** A reply; `note` is a line from the controller for the member (where its checkout is, say). */
export type BoardReply = (
	| { acceptance: AcceptanceSnapshot }
	| { report: { row: AcceptanceRow; changed: boolean; warning?: string } }
	| { data: unknown }
	| { entry: BoardEntry }
	| { page: BoardPage }
	| { parked: boolean; unread: BoardEntry[] }
) & {
	note?: string;
};

export type BoardHandler = (
	member: MemberId,
	req: BoardRequest,
	capability?: string,
) => Promise<BoardReply> | BoardReply;

interface Wire {
	id: number;
	member: MemberId;
	req: BoardRequest;
	capability?: string;
}

export class BoardServer {
	private server: Server | undefined;
	private dir: string | undefined;
	private sockets = new Set<Socket>();
	path = "";

	constructor(private handler: BoardHandler) {}

	async listen(): Promise<string> {
		if (process.platform === "win32") {
			// Windows removes the named pipe when the last handle closes.
			this.path = `\\\\.\\pipe\\pi-swarm-${randomUUID()}`;
		} else {
			// Keep the Unix socket inside a private directory (mode 0700).
			this.dir = mkdtempSync(join(tmpdir(), "pi-swarm-"));
			this.path = join(this.dir, "board.sock");
		}
		this.server = createServer((sock) => this.accept(sock));
		await new Promise<void>((res, rej) => {
			this.server?.once("error", rej);
			this.server?.listen(this.path, () => res());
		});
		return this.path;
	}

	private accept(sock: Socket): void {
		this.sockets.add(sock);
		sock.on("close", () => this.sockets.delete(sock));
		sock.on("error", () => {});
		let buf = "";
		sock.setEncoding("utf8");
		sock.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				if (Buffer.byteLength(line) > MAX_FRAME) {
					sock.destroy();
					return;
				}
				if (line.trim()) void this.answer(sock, line);
			}
			if (Buffer.byteLength(buf) > MAX_FRAME) sock.destroy();
		});
	}

	private async answer(sock: Socket, line: string): Promise<void> {
		let id = 0;
		try {
			let wire: unknown;
			try {
				wire = JSON.parse(line);
			} catch {
				throw new Error("Invalid JSON frame");
			}
			if (wire && typeof wire === "object" && "id" in wire && typeof wire.id === "number") id = wire.id;
			if (!Value.Check(Frame, wire)) throw new Error("Invalid board request");
			const result = await this.handler(wire.member, wire.req, wire.capability);
			sock.write(`${JSON.stringify({ id, ok: true, result })}\n`);
		} catch (err) {
			sock.write(`${JSON.stringify({ id, ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
		}
	}

	async close(): Promise<void> {
		for (const s of this.sockets) s.destroy();
		await new Promise<void>((res) => (this.server ? this.server.close(() => res()) : res()));
		this.server = undefined;
		if (this.dir) rmSync(this.dir, { recursive: true, force: true });
	}
}

/** The member side: one connection, requests matched to replies by id. */
export class BoardClient {
	private sock: Socket | undefined;
	private seq = 0;
	private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();

	constructor(
		private path: string,
		readonly member: MemberId,
		private capability?: string,
	) {}

	private connect(): Promise<Socket> {
		if (this.sock && !this.sock.destroyed) return Promise.resolve(this.sock);
		return new Promise((res, rej) => {
			const sock = createConnection(this.path);
			let buf = "";
			sock.setEncoding("utf8");
			sock.once("connect", () => {
				this.sock = sock;
				res(sock);
			});
			sock.on("error", (err) => {
				rej(err);
				for (const p of this.pending.values()) p.rej(err);
				this.pending.clear();
			});
			sock.on("close", () => {
				for (const p of this.pending.values()) p.rej(new Error("The swarm board closed"));
				this.pending.clear();
			});
			sock.on("data", (chunk: string) => {
				buf += chunk;
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const msg = JSON.parse(buf.slice(0, i)) as { id: number; ok: boolean; result?: unknown; error?: string };
					buf = buf.slice(i + 1);
					const p = this.pending.get(msg.id);
					this.pending.delete(msg.id);
					if (msg.ok) p?.res(msg.result);
					else p?.rej(new Error(msg.error ?? "board error"));
				}
			});
		});
	}

	async request<T extends BoardReply>(req: BoardRequest): Promise<T> {
		const sock = await this.connect();
		const id = ++this.seq;
		return new Promise<T>((res, rej) => {
			this.pending.set(id, { res: res as (v: unknown) => void, rej });
			sock.write(`${JSON.stringify({ id, member: this.member, req, capability: this.capability } satisfies Wire)}\n`);
		});
	}

	close(): void {
		this.sock?.destroy();
	}
}
