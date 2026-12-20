import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { RunResults } from "../controller/controller.ts";
import type { KnowledgeRecord } from "../controller/knowledge.ts";
import { normalizeChecks, printable, slug } from "../plan.ts";
import type { BoardEntry, MemberRole, SwarmPlan } from "../types.ts";
import { type Delivery, readContained, validRun } from "./repository.ts";
import {
	allowedCommand,
	factKey,
	hash,
	type Proposal,
	primary,
	type Source,
	type SourceRevision,
	safePath,
	safeText,
	screenProposal,
	validDate,
} from "./schema.ts";

export type Terminal = { plan: Readonly<SwarmPlan>; results: Readonly<RunResults>; posts: readonly BoardEntry[] };
type Request = { cwd: string; runId: string; terminal?: Terminal };
type History = { items: Proposal[]; skipped: Record<string, number>; delivery?: Delivery };
export type Batch = ReturnType<typeof propose>;
type Roles = Map<string, MemberRole>;
const max = 4 * 1024 * 1024;
const invalid = () => new Error("invalid");
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function roster(plan: SwarmPlan, r: RunResults) {
	const roles: Roles = new Map();
	if (!Array.isArray(plan.members) || !r.members || Array.isArray(r.members)) throw invalid();
	for (const { id, role } of plan.members) {
		if (
			typeof id !== "string" ||
			slug(id) !== id ||
			roles.has(id) ||
			["system", "user"].includes(id) ||
			!["worker", "verifier", "reviewer", "coordinator", "monitor"].includes(role) ||
			((role === "monitor" || role === "coordinator") && id !== role)
		)
			throw invalid();
		roles.set(id, role);
	}
	if (
		roles.get("coordinator") !== "coordinator" ||
		![...roles.values()].includes("worker") ||
		!isDeepStrictEqual(
			Object.keys(r.members).sort(),
			[...roles.keys()].filter((k) => roles.get(k) !== "monitor").sort(),
		)
	)
		throw invalid();
	return roles;
}
function participant(roles: Roles, id: string): Source["author"] {
	const role = roles.get(id);
	if (!role || role === "monitor" || role === "reviewer") throw invalid();
	return { role, member: hash(id) };
}
function deliveryRevision(r: RunResults): SourceRevision {
	const rev = r.completion?.revision;
	if (rev) {
		if (rev.kind === "git") return { kind: "git", commit: rev.commit };
		if (rev.kind === "folder") return { kind: "folder", manifest: rev.manifest };
		throw invalid();
	}
	return r.branch?.commit ? { kind: "branch", commit: r.branch.commit } : { kind: "unknown" };
}

function successes(plan: SwarmPlan, r: RunResults, roles: Roles) {
	const passed = new Map<string, { fact: { argv: string[]; cwd: string }; check: NonNullable<Source["check"]> }>();
	const rev = r.completion?.revision;
	const rows = r.verification?.checks;
	if (
		r.outcome !== "done" ||
		r.earlyFinish ||
		r.cannotGoOn ||
		r.completion?.status !== "complete" ||
		!Array.isArray(r.completion.gaps) ||
		r.completion.gaps.length ||
		!rev ||
		!Number.isSafeInteger(rev.epoch) ||
		!printable(rev.token, 256) ||
		!Array.isArray(rows) ||
		rows.length > 16 ||
		r.tasks?.counts?.blocked ||
		r.acceptance?.counts?.outstanding ||
		r.acceptance?.counts?.waived ||
		r.acceptance?.rows?.some((a) => a.status === "waived") ||
		(r.verification?.judgment &&
			(r.verification.judgment.verdict !== "sufficient" ||
				!r.verification.judgment.current ||
				r.verification.judgment.revision !== rev.token ||
				roles.get(r.verification.judgment.actor) !== "verifier"))
	)
		return passed;
	const defs = normalizeChecks([...(plan.checks ?? []), ...(r.acceptance?.addedChecks ?? [])]);
	const judgment = r.verification?.judgment;
	if (judgment) {
		const expected = defs
			.filter((def) => def.required)
			.map((def) => rows.find((row) => row.checkId === def.id)?.latest?.attemptId);
		if (
			!Array.isArray(judgment.attemptIds) ||
			judgment.attemptIds.length !== expected.length ||
			!expected.every((id) => id && judgment.attemptIds.includes(id))
		)
			return passed;
	}
	const attempts = new Set<string>();
	if (
		new Set(rows.map((row) => row.checkId)).size !== rows.length ||
		rows.length !== defs.length ||
		defs.some((def) => !rows.some((row) => row.checkId === def.id))
	)
		return passed;
	for (const row of rows) {
		const a = row.latest;
		if (!a) continue;
		if (attempts.has(a.attemptId)) return new Map<string, never>();
		attempts.add(a.attemptId);
		const def = defs.find((c) => c.id === row.checkId);
		if (
			!def ||
			def.setupArgv ||
			a.setup !== undefined ||
			row.state !== "passed" ||
			row.waitingFor?.length ||
			row.eligible !== true ||
			row.required !== def.required ||
			a.eligible !== true ||
			a.stale ||
			a.schemaVersion !== 1 ||
			a.stage !== "check" ||
			a.status !== "passed" ||
			a.exitCode !== 0 ||
			a.signal !== null ||
			a.runId !== r.runId ||
			roles.get(a.actor) !== "verifier" ||
			a.checkId !== def.id ||
			!safeText(def.id, 48) ||
			a.cwd !== def.cwd ||
			a.definitionId !== hash(JSON.stringify(def)) ||
			!isDeepStrictEqual(a.argv, def.argv) ||
			!isDeepStrictEqual(a.revision, rev)
		)
			continue;
		const counts = a.counts;
		if (
			def.result === "node-test-tap" &&
			(!counts ||
				!Number.isSafeInteger(counts.tests) ||
				counts.tests < 1 ||
				counts.pass !== counts.tests ||
				counts.skipped !== 0 ||
				counts.fail !== 0 ||
				counts.cancelled !== 0 ||
				counts.todo !== 0)
		)
			continue;
		const fact = { cwd: def.cwd, argv: [...def.argv] };
		if (!allowedCommand(fact)) continue;
		passed.set(def.id, {
			fact,
			check: { checkId: def.id, definitionId: a.definitionId, attemptId: a.attemptId, verifier: hash(a.actor) },
		});
	}
	if (
		defs.some(
			(def) =>
				def.required &&
				!rows.some(
					(row) =>
						row.checkId === def.id &&
						row.state === "passed" &&
						row.eligible === true &&
						row.latest?.eligible === true &&
						!row.latest.stale &&
						row.latest.status === "passed" &&
						isDeepStrictEqual(row.latest.revision, rev),
				),
		)
	)
		passed.clear();
	return passed;
}

const recordFields = new Set([
	"id",
	"sequence",
	"revision",
	"supersedes",
	"kind",
	"author",
	"sourcePost",
	"sourceAuthor",
	"at",
	"taskIds",
	"text",
]);
function knowledge(
	raw: unknown,
	meta: NonNullable<RunResults["knowledge"]>,
	posts: readonly BoardEntry[],
	roles: Roles,
	tasks: Set<string>,
) {
	const data = raw as { schemaVersion: number; sequence: number; records: KnowledgeRecord[] };
	if (
		data.schemaVersion !== 1 ||
		data.sequence !== meta.sequence ||
		!Array.isArray(data.records) ||
		data.records.length !== meta.sequence ||
		data.sequence > 512 ||
		Object.keys(data).some((k) => !["schemaVersion", "sequence", "records"].includes(k))
	)
		throw invalid();
	const latest = new Map<string, KnowledgeRecord>(),
		owners = new Map<string, string>();
	for (const [i, k] of data.records.entries()) {
		const prev = latest.get(k.id),
			post = posts[k.sourcePost - 1],
			role = roles.get(k.author);
		if (
			Object.keys(k).some((field) => !recordFields.has(field)) ||
			k.sequence !== i + 1 ||
			k.revision !== (prev?.revision ?? 0) + 1 ||
			k.supersedes !== prev?.sequence ||
			(prev ? prev.kind !== k.kind : k.id !== `K-${k.sequence}`) ||
			!validDate(k.at) ||
			!printable(k.text, 1000) ||
			!["decision", "constraint", "contract", "discovery", "known_failure", "open_question"].includes(k.kind) ||
			!role ||
			role === "monitor" ||
			role === "reviewer" ||
			!post ||
			post.seq !== k.sourcePost ||
			!["message", "result"].includes(post.kind) ||
			post.from !== k.sourceAuthor ||
			!Array.isArray(k.taskIds) ||
			k.taskIds.some((id) => !tasks.has(id)) ||
			new Set(k.taskIds).size !== k.taskIds.length ||
			(role !== "coordinator" &&
				(k.author !== post.from ||
					(prev && owners.get(k.id) !== k.author) ||
					k.kind === "decision" ||
					k.kind === "constraint"))
		)
			throw invalid();
		if (!prev) owners.set(k.id, k.author);
		latest.set(k.id, k);
	}
	if (latest.size !== meta.activeCount) throw invalid();
	return [...latest.values()];
}

// Project immediately into screened fields. The caller never retains a transcript or receipt.
export function readHistory({ cwd, runId, terminal }: Request): History | undefined {
	if (!validRun(runId)) return;
	try {
		const root = realpathSync(cwd);
		const artifact = (name: "plan.json" | "results.json" | "board.jsonl" | "knowledge.json") => {
			const file = readContained(root, `.pi/swarms/${runId}/${name}`, max);
			if (!file) throw invalid();
			return file.text;
		};
		const plan: SwarmPlan & { runId?: string } = terminal ? terminal.plan : JSON.parse(artifact("plan.json"));
		const r: RunResults = terminal ? terminal.results : JSON.parse(artifact("results.json"));
		if (terminal && [plan, r].some((x) => Buffer.byteLength(JSON.stringify(x)) > max)) return;
		if (
			((!terminal || plan.runId !== undefined) && plan.runId !== runId) ||
			r.runId !== runId ||
			r.completion?.gaps?.some((g) => g.source === "lifecycle" && g.id === "startup") ||
			plan.id !== runId.slice(0, -21) ||
			r.swarm !== plan.id ||
			(r.outcome !== "done" && r.outcome !== "stopped") ||
			!validDate(r.endedAt) ||
			!validDate(r.startedAt) ||
			r.startedAt > r.endedAt ||
			r.startedAt.slice(0, 19).replace(/[-:]/g, "").replace("T", "-") !== runId.slice(-20, -5)
		)
			return;
		const roles = roster(plan, r),
			sourceRevision = deliveryRevision(r);
		const history: History = { items: [], skipped: {} };
		const output = r.output;
		if (
			output &&
			!output.error &&
			Array.isArray(output.skipped) &&
			!output.skipped.length &&
			Array.isArray(output.copied) &&
			sourceRevision.kind === "folder"
		) {
			const copied = output.copied.filter(
				(path) => typeof path === "string" && roles.get(path.split("/")[0]!) === "worker" && safePath(path),
			);
			history.delivery = { runId, copied };
		}
		const base = {
			run: runId.slice(-20),
			digest: hash(runId),
			endedAt: r.endedAt,
			outcome: r.outcome,
			...(r.completion ? { status: r.completion.status } : {}),
		};
		const add = (raw: unknown) => {
			const item = screenProposal(raw);
			if (item) history.items.push(item);
			else history.skipped.unsafe = (history.skipped.unsafe ?? 0) + 1;
		};
		let passes: ReturnType<typeof successes> = new Map();
		try {
			passes = successes(plan, r, roles);
			for (const { fact, check } of passes.values()) {
				add({
					kind: "test-command",
					fact,
					anchors: [],
					sourceRevision,
					source: { ...base, check, author: { role: "verifier", member: check.verifier } },
				});
			}
		} catch {
			history.skipped.checks = 1;
		}
		try {
			const diskPosts = () => {
				const text = artifact("board.jsonl");
				if (!text.endsWith("\n")) throw invalid();
				return text
					.slice(0, -1)
					.split("\n")
					.map((line) => {
						if (Buffer.byteLength(line) > 65536) throw invalid();
						return JSON.parse(line) as BoardEntry;
					});
			};
			const posts = terminal ? terminal.posts : diskPosts();
			let bytes = 0;
			if (!Array.isArray(posts) || posts.length !== r.posts) throw invalid();
			for (const [i, p] of posts.entries()) {
				const size = Buffer.byteLength(JSON.stringify(p));
				bytes += size + 1;
				if (
					size > 65536 ||
					bytes > max ||
					p.seq !== i + 1 ||
					typeof p.text !== "string" ||
					!Number.isFinite(p.ts) ||
					!["message", "result", "system", "brief", "alert"].includes(p.kind) ||
					!Array.isArray(p.to) ||
					p.to.some((id: string) => !roles.has(id)) ||
					(!roles.has(p.from) && !["user", "system"].includes(p.from))
				)
					throw invalid();
			}
			const note = (post: BoardEntry, k?: KnowledgeRecord) => {
				if (
					post.from === "user" ||
					post.from === "system" ||
					roles.get(post.from) === "reviewer" ||
					roles.get(post.from) === "monitor"
				)
					return;
				const text = k?.text ?? post.text;
				if (!printable(text, 1000)) return;
				const match = /^(?:\[(architecture|convention|known-issue|strategy ([a-z0-9-]+))\] +)?(\S+) +(.+)$/.exec(text);
				if (!match) return;
				const [, label, id, refs, fact] = match;
				const anchors = [];
				for (const ref of refs!.split(",")) {
					const citation = /^([^#]+)(?:#L([1-9]\d*))?$/.exec(ref);
					if (!citation || anchors.length === 3) return;
					const [, path, line] = citation;
					if (!label && !line && !/[./]/.test(path!)) return;
					anchors.push({ path, ...(line ? { line: Number(line) } : {}) });
				}
				const issue = k?.kind === "known_failure";
				if (
					(!k && !label) ||
					(k && ((!issue && label === "known-issue") || (issue && label && label !== "known-issue")))
				)
					return;
				const kind = issue ? "known-issue" : id ? "strategy" : (label ?? "unclassified");
				const check = id ? passes.get(id)?.check : undefined;
				if (id && !check) return;
				const source = {
					...base,
					author: participant(roles, k?.author ?? post.from),
					post: post.seq,
					sourceAuthor: participant(roles, post.from),
					...(k ? { knowledge: { id: k.id, revision: k.revision, sequence: k.sequence } } : {}),
					...(check ? { check } : {}),
				};
				add({ kind, fact, source, sourceRevision, anchors });
			};
			if (r.knowledge !== undefined) {
				if (r.knowledge.schemaVersion !== 1 || r.knowledge.path !== "knowledge.json") throw invalid();
				const tasks = new Set([...(plan.tasks ?? []), ...(r.tasks?.rows ?? [])].map((t) => t.id));
				const records = knowledge(JSON.parse(artifact("knowledge.json")), r.knowledge, posts, roles, tasks);
				for (const k of records)
					if (!k.taskIds.length && (k.kind === "discovery" || k.kind === "known_failure"))
						note(posts[k.sourcePost - 1]!, k);
			} else {
				for (const post of posts)
					if (post.kind === "result" && ["worker", "verifier"].includes(roles.get(post.from) ?? "")) note(post);
			}
		} catch {
			history.skipped.history = 1;
		}
		return history;
	} catch {
		return;
	}
}

export function propose(history: History | undefined) {
	const skipped: Record<string, number> = history ? { ...history.skipped } : { unavailable: 1 };
	const rows = [...(history?.items ?? [])].sort(
		(a, b) =>
			compare(a.kind, b.kind) ||
			(a.source.knowledge?.sequence ?? a.source.post ?? 0) - (b.source.knowledge?.sequence ?? b.source.post ?? 0) ||
			compare(a.source.check?.checkId ?? "", b.source.check?.checkId ?? ""),
	);
	const seen = new Set<string>(),
		scopes = new Map<string, number>();
	const unique = rows.filter((row) => {
		const key = factKey(row.kind, row.fact, row.anchors);
		if (seen.has(key)) {
			skipped.duplicate = (skipped.duplicate ?? 0) + 1;
			return false;
		}
		seen.add(key);
		scopes.set(primary(row), (scopes.get(primary(row)) ?? 0) + 1);
		return true;
	});
	const proposals: Proposal[] = [];
	for (const row of unique) {
		if (scopes.get(primary(row)) !== 1) skipped.conflict = (skipped.conflict ?? 0) + 1;
		else if (proposals.length >= 8) skipped.limit = (skipped.limit ?? 0) + 1;
		else proposals.push(row);
	}
	return { proposals, skipped, ...(history?.delivery ? { delivery: history.delivery } : {}) };
}
