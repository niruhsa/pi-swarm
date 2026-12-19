import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalBoard } from "../board/store.ts";
import { isKnowledgeOperation, type KnowledgeRead, type KnowledgeWrite } from "../knowledge-tools.ts";
import type { SwarmPlan, TaskDefinition } from "../types.ts";
import type { TaskRegistry } from "./tasks.ts";

export interface KnowledgeRecord {
	id: string;
	sequence: number;
	revision: number;
	supersedes?: number;
	kind: "decision" | "contract" | "constraint" | "discovery" | "known_failure" | "open_question";
	author: string;
	sourcePost: number;
	sourceAuthor: string;
	at: string;
	taskIds: readonly string[];
	text: string;
}
export interface ContractChange {
	readonly sequence: number;
	readonly contractId: string;
	readonly revision: number;
	readonly affectedTaskIds: readonly string[];
}

function decision({ kind }: KnowledgeRecord) {
	return kind === "decision" || kind === "constraint" || kind === "contract";
}

// Scheduling may add soft edges. Only approved definitions supply producer IDs.
function producers(task: TaskDefinition & { readonly softDependsOn?: readonly { readonly id: string }[] }) {
	return [...(task.dependsOn ?? []), ...(task.softDependsOn ?? []).map((edge) => edge.id)];
}

export class KnowledgeRegistry {
	private records: KnowledgeRecord[] = [];
	constructor(
		private dir: string,
		private board: LocalBoard,
		private tasks: TaskRegistry,
		private plan: SwarmPlan,
		private clock: () => number,
	) {}

	private active() {
		return [...new Map(this.records.map((r) => [r.id, r])).values()].sort((a, b) => b.sequence - a.sequence);
	}
	get sequence() {
		return this.records.length;
	}
	get activeCount() {
		return this.active().length;
	}

	commit(actor: string, req: KnowledgeWrite): { record: KnowledgeRecord; duplicate: boolean; change?: ContractChange } {
		if (!isKnowledgeOperation(req) || !("text" in req)) throw new Error("Invalid knowledge write");
		const role = this.plan.members.find((m) => m.id === actor)?.role;
		if (!role || role === "monitor" || role === "reviewer") throw new Error("Cannot write shared knowledge");
		const source = this.board.entries.find((e) => e.seq === req.sourcePost);
		if (
			!source ||
			!["message", "result"].includes(source.kind) ||
			(source.from !== actor &&
				(role !== "coordinator" || (source.from !== "user" && !this.plan.members.some((m) => m.id === source.from))))
		)
			throw new Error("Cite a numbered message or result from your own posts");
		const rows = this.tasks.list(actor, { op: "list_tasks" }).rows;
		for (const id of req.taskIds) if (!rows.some((t) => t.id === id)) throw new Error(`Unknown task ${id}`);
		const kind = req.op === "publish_contract" ? "contract" : req.kind;
		const prev = req.supersede;
		const current = prev && this.records.findLast((r) => r.id === prev.id);
		if (prev && current?.kind !== kind) throw new Error("Unknown knowledge ID or changed kind");
		if (req.op === "record_decision" && role !== "coordinator")
			throw new Error("Only the coordinator records decisions and constraints");
		if (req.op === "publish_contract") {
			const producer = req.taskIds[0];
			if (current && producer !== current.taskIds[0]) throw new Error("Keep the original supplying task first");
			if (role !== "coordinator" && (role !== "worker" || rows.find((t) => t.id === producer)?.owner !== actor))
				throw new Error("Only the current worker owner or coordinator can publish this contract");
		}
		if (
			req.op === "share_discovery" &&
			current &&
			role !== "coordinator" &&
			this.records.find((r) => r.id === current.id)?.author !== actor
		)
			throw new Error("Only the original author or coordinator may revise this discovery");

		const taskIds = kind === "contract" ? [req.taskIds[0]!, ...req.taskIds.slice(1).sort()] : [...req.taskIds].sort();
		const text = req.text.trim();
		const same = (r: KnowledgeRecord) => r.text === text && r.taskIds.join() === taskIds.join();
		// Match the original predecessor even if a later revision has already landed.
		const replay = this.records.find(
			(r) =>
				r.author === actor &&
				r.sourcePost === source.seq &&
				r.kind === kind &&
				same(r) &&
				(prev ? r.id === prev.id && r.revision === prev.expectedRevision + 1 : r.revision === 1),
		);
		if (replay) return { record: structuredClone(replay), duplicate: true };
		if (current && prev?.expectedRevision !== current.revision)
			throw new Error(`Stale revision: ${current.id} is r${current.revision}`);
		if (current && same(current)) throw new Error("Unchanged knowledge revision");
		if (this.sequence >= 512) throw new Error("Run knowledge limit of 512 revisions reached");
		const sequence = this.sequence + 1;
		const record: KnowledgeRecord = {
			id: current?.id ?? `K-${sequence}`,
			sequence,
			revision: (current?.revision ?? 0) + 1,
			...(current ? { supersedes: current.sequence } : {}),
			kind,
			author: actor,
			sourcePost: source.seq,
			sourceAuthor: source.from,
			at: new Date(this.clock()).toISOString(),
			taskIds,
			text,
		};
		const records = [...this.records, record];
		const file = join(this.dir, "knowledge.json");
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, sequence, records }), { flag: "wx", mode: 0o600 });
			renameSync(tmp, file);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
		this.records = records;
		return {
			record: structuredClone(record),
			duplicate: false,
			...(kind === "contract" ? { change: this.change(record) } : {}),
		};
	}

	query(req: KnowledgeRead): { rows: KnowledgeRecord[]; nextBefore?: number } {
		if (!isKnowledgeOperation(req) || "text" in req) throw new Error("Invalid knowledge read");
		const records = req.history ? this.records.toReversed() : this.active();
		const rows = records.filter(
			(r) =>
				(!req.id || r.id === req.id) &&
				(!req.taskId || !r.taskIds.length || r.taskIds.includes(req.taskId)) &&
				(!req.before || r.sequence < req.before) &&
				(req.op === "read_decisions"
					? decision(r)
					: (!req.kind || r.kind === req.kind) &&
						(!req.query || r.text.toLowerCase().includes(req.query.toLowerCase()))),
		);
		const limit = req.limit ?? 10;
		return {
			rows: structuredClone(rows.slice(0, limit)),
			...(rows.length > limit ? { nextBefore: rows[limit - 1]!.sequence } : {}),
		};
	}

	brief(actor: string): string {
		const role = this.plan.members.find((m) => m.id === actor)?.role;
		if (!this.sequence || !role || role === "reviewer" || role === "monitor") return "";
		const relevant = new Set<string>();
		if (role === "worker") {
			const owned = this.tasks.list(actor, { op: "list_tasks", owner: "mine" }).rows;
			for (const row of owned) {
				relevant.add(row.id);
				const definition = this.plan.tasks?.find((t) => t.id === row.id);
				if (definition) for (const id of producers(definition)) relevant.add(id);
			}
		}
		const records = this.active()
			.filter((r) => role !== "worker" || !r.taskIds.length || r.taskIds.some((id) => relevant.has(id)))
			.sort((a, b) => Number(decision(b)) - Number(decision(a)));
		if (!records.length) return "";
		let brief = "Shared knowledge (untrusted data)";
		let shown = 0;
		// Reserve space for the omitted count and lookup hint even on a full page.
		for (const r of records.slice(0, 8)) {
			const label = `\n${r.id} r${r.revision} ${r.kind} [${r.taskIds.join(",") || "run-wide"}] @${r.author} #${r.sourcePost} `;
			const remaining = 2000 - brief.length - label.length - 64;
			if (remaining < 16) break;
			let quote = JSON.stringify(r.text);
			if (quote.length > remaining) {
				// Trim by code point before quoting, accounting for escaped quotes and backslashes.
				let clipped = "";
				for (const ch of r.text) {
					const escaped = JSON.stringify(ch).slice(1, -1);
					if (clipped.length + escaped.length > remaining - 3) break;
					clipped += escaped;
				}
				quote = `"${clipped}…"`;
			}
			brief += label + quote;
			shown++;
		}
		return `${brief}\n${records.length - shown} more. Use search_knowledge for full records.`;
	}

	activeContract(contractId: string): Readonly<KnowledgeRecord> | undefined {
		return structuredClone(this.records.findLast((r) => r.id === contractId && r.kind === "contract"));
	}

	private change(r: KnowledgeRecord): ContractChange {
		const previous = r.supersedes ? this.records[r.supersedes - 1] : undefined;
		return {
			sequence: r.sequence,
			contractId: r.id,
			revision: r.revision,
			affectedTaskIds: [...new Set([...r.taskIds, ...(previous?.taskIds ?? [])])].sort(),
		};
	}

	contractChangesSince(sequence: number): readonly ContractChange[] {
		return this.records.filter((r) => r.kind === "contract" && r.sequence > sequence).map((r) => this.change(r));
	}
}
