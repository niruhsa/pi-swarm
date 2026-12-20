// The rule-based monitor: no model calls. It looks at member activity and the board, retries
// missed wakes, and raises at most one alert per blocker. Recovery stays with the user.
import { createHash } from "node:crypto";
import type {
	BoardEntry,
	DecisionRef,
	MemberId,
	MemberState,
	SpawnedRole,
	StallAction,
	StallDiagnosis,
	StallReport,
	WaitEdge,
} from "../types.ts";

export interface MonitorRules {
	progress?: false | Partial<ProgressRules>;
	/** A working member that has not posted for this long, while others wait on it. */
	silentMs: number;
	/** This many identical failing tool calls in a row. */
	repeatedFailures: number;
	/** A mention unread for this long by a parked member gets its wake retried. */
	unreadMs: number;
}

export const DEFAULT_RULES: MonitorRules = { silentMs: 5 * 60_000, repeatedFailures: 3, unreadMs: 60_000 };

export interface ProgressRules {
	failedRevisions: number;
	confirmMs: number;
	minTokens: number;
	minReplies: number;
	questionWindowMs: number;
}
export const DEFAULT_PROGRESS: Readonly<ProgressRules> = Object.freeze({
	failedRevisions: 3,
	confirmMs: 30_000,
	minTokens: 32_000,
	minReplies: 6,
	questionWindowMs: 1_200_000,
});
export function progressRules(overrides: MonitorRules["progress"]): ProgressRules {
	const rules = { ...DEFAULT_PROGRESS };
	if (overrides)
		for (const field of Object.keys(rules) as (keyof ProgressRules)[]) {
			const n = overrides[field];
			if (!n || !Number.isSafeInteger(n) || n < 1) continue;
			if (field === "failedRevisions" && (n < 2 || n > 8)) continue;
			if (field === "minReplies" && (n < 2 || n > 12)) continue;
			rules[field] = n;
		}
	return rules;
}

export interface MemberActivity {
	id: MemberId;
	state: MemberState;
	/** Last board post, or turn start if it has not posted since. */
	lastProgressAt: number;
	/** Signatures of recent failed tool calls, newest last; cleared by a successful call. */
	failedCalls: string[];
	unread: number[];
}

export interface MonitorInput {
	now: number;
	members: MemberActivity[];
	posts: BoardEntry[];
	/** True once the coordinator reported completion. */
	done: boolean;
}

export interface MonitorFinding {
	/** Members whose wake should be retried (parked with old unread mentions). */
	rewake: MemberId[];
	stall?: Omit<StallReport, "alertSeq">;
	/** Stable key so the same blocker alerts only once. */
	key?: string;
}

const fmtMin = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))}m`;

/** Who is waiting on `member`: parked members whose last post mentions it. */
export function waitersFor(member: MemberId, input: MonitorInput): Record<MemberId, string> {
	const out: Record<MemberId, string> = {};
	for (const m of input.members) {
		if (m.id === member || m.state !== "waiting") continue;
		const last = [...input.posts].reverse().find((p) => p.from === m.id);
		if (last?.to.includes(member)) out[m.id] = `@${member} · "${last.text.split("\n")[0]!.slice(0, 40)}"`;
	}
	return out;
}

export function actionsFor(member: MemberId, unread: number[]): StallAction[] {
	const range = unread.length ? `#${unread[0]}${unread.length > 1 ? `–#${unread.at(-1)}` : ""}` : "";
	return [
		{
			key: "d",
			label: unread.length ? `Deliver ${range} now` : "Deliver unread posts",
			description: unread.length
				? `steer the ${unread.length} unread post${unread.length > 1 ? "s" : ""} into @${member}'s session`
				: "nothing unread right now",
		},
		{ key: "n", label: "Nudge", description: `post a reminder that mentions @${member}` },
		{ key: "c", label: "Compact its context", description: "summarise its history, keeping the brief" },
		{
			key: "k",
			label: "Kill & re-brief",
			description: "abort, start a fresh session from its brief + board; worktree kept",
		},
		{ key: "o", label: `Open @${member}`, description: "show its recent turns" },
	];
}

export function checkMonitor(input: MonitorInput, rules: MonitorRules = DEFAULT_RULES): MonitorFinding {
	const { now } = input;
	const ts = new Map(input.posts.map((p) => [p.seq, p.ts]));
	const rewake = input.members
		.filter((m) => m.state === "waiting" && m.unread.some((s) => now - (ts.get(s) ?? now) > rules.unreadMs))
		.map((m) => m.id);
	if (input.done) return { rewake };

	for (const m of input.members) {
		if (m.state === "stopped" || m.state === "killed" || m.state === "rules") continue;
		const hit: string[] = [];
		const silent = now - m.lastProgressAt;
		const waiting = waitersFor(m.id, input);
		const repeated =
			m.failedCalls.length >= rules.repeatedFailures &&
			m.failedCalls.slice(-rules.repeatedFailures).every((c) => c === m.failedCalls.at(-1));
		if ((m.state === "working" || m.state === "tool") && silent > rules.silentMs && Object.keys(waiting).length) {
			hit.push(`no post > ${fmtMin(rules.silentMs)}`);
		}
		if (repeated) hit.push(`same failing tool call ≥ ${rules.repeatedFailures}×`);
		const staleUnread = m.unread.filter((s) => now - (ts.get(s) ?? now) > rules.unreadMs * 2);
		if (m.state === "waiting" && staleUnread.length) hit.push(`mention unread > ${fmtMin(rules.unreadMs * 2)}`);
		if (!hit.length) continue;
		const names = Object.keys(waiting).map((w) => `@${w}`);
		const who = names.length
			? `${names.join(", ")} ${names.length > 1 ? "are" : "is"} waiting on @${m.id}, which `
			: `@${m.id} `;
		const summary =
			`${who}hasn't posted for ${fmtMin(silent)}` +
			(repeated ? ` and repeated the same failing call (${m.failedCalls.at(-1)!.slice(0, 60)})` : "") +
			(m.unread.length ? ` and hasn't read #${m.unread.join(", #")}` : "") +
			".";
		return {
			rewake,
			key: `${m.id}:${hit.join("|")}`,
			stall: {
				member: m.id,
				detectedAt: now,
				silentForMs: silent,
				summary,
				rules: hit,
				waitingOn: waiting,
				unread: m.unread,
				actions: actionsFor(m.id, m.unread),
			},
		};
	}

	// Nobody can run: every member is parked with nothing unread, yet the coordinator hasn't reported done.
	const live = input.members.filter((m) => m.state !== "stopped" && m.state !== "killed" && m.state !== "rules");
	if (live.length && live.every((m) => m.state === "waiting" && !m.unread.length)) {
		// Measure from the last member post: the monitor's own alerts and system notices are not progress,
		// so they neither reset the idle clock nor change the blocker's key.
		const meaningful = [...input.posts]
			.reverse()
			.find((p) => p.from !== "monitor" && p.from !== "system" && p.kind !== "alert");
		const lastPost = meaningful?.ts ?? input.posts[0]?.ts ?? now;
		if (now - lastPost > rules.silentMs) {
			return {
				rewake,
				key: `idle:${meaningful?.seq ?? 0}`,
				stall: {
					member: "coordinator",
					detectedAt: now,
					silentForMs: now - lastPost,
					summary: `Every member is parked with nothing unread for ${fmtMin(now - lastPost)}, and the swarm hasn't reported completion.`,
					rules: ["no runnable member"],
					waitingOn: {},
					unread: [],
					actions: actionsFor("coordinator", []),
				},
			};
		}
	}
	return { rewake };
}

export interface ProgressFinding {
	key: string;
	stall: Omit<StallReport, "alertSeq"> & { diagnosis: StallDiagnosis };
}

export interface ProgressMember {
	id: string;
	role: SpawnedRole;
	generation: number;
	turn: number;
	available: boolean;
	active: boolean;
	queued: boolean;
	pending: boolean;
	assigned: boolean;
	compacting: boolean;
}
export interface ProgressTask {
	id: string;
	version: number;
	owner?: string;
	ready: boolean;
	waitingOn: readonly string[];
}
export interface ProgressLive {
	mono: number;
	coordinatorAt: number;
	members: ProgressMember[];
	/** Undefined without task tracking. An empty array with a gap is never an untracked run. */
	tasks?: ProgressTask[];
	gap?: boolean;
	tip?: string;
	checking?: boolean;
	currentFailures?: string[];
	excluded?: string[];
	issues?: { id: string; stage: string; failureId: string; diagnosisUsed: boolean }[];
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const unique = (values: string[]) => [...new Set(values)].sort();
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const tuple = (...parts: unknown[]) => JSON.stringify(parts);

interface Actor {
	member: string;
	generation: number;
}

export interface CheckObservation {
	checkId: string;
	attemptId: string;
	definitionId: string;
	scope: string[];
	dependencyEpoch?: number;
	delivery: string;
	taskIds: string[];
	member: string;
	/** Set by the controller only for a validated failure. Other terminal outcomes break continuity. */
	failed: boolean;
	test?: string;
}
export interface EditSample {
	parent: string;
	tip: string;
	changes: { path: string; before: string; after: string }[];
}
interface Batch extends EditSample, Actor {
	taskId: string;
	version: number;
}
interface Decision extends DecisionRef {
	taskIds: string[];
	key: string;
	value: string;
}
interface Thread {
	question: number;
	turn: number;
	since: number;
	hash: string;
	taskIds: string[];
	explicit: boolean;
	decisions: string[];
	answer?: number;
	delivered?: number;
	repeats: { seq: number; turn: number }[];
}
interface Window extends Actor {
	anchor: number;
	milestone: string;
	replies: { request: string; ordinal: number; input: number; output: number }[];
	reads: { range: string; ordinal: number }[];
	threads: Thread[];
	edge?: WaitEdge;
	proposal?: WaitEdge;
}
export type ProgressFacts = Readonly<
	ProgressLive & {
		windows: Window[];
		decisions: Decision[];
		checks: CheckObservation[][];
		batches: Batch[];
		anchors: [string, string][];
	}
>;

export type ProgressEvent =
	| { type: "check"; receipt: CheckObservation }
	| { type: "edits"; batch?: Batch }
	| { type: "invalidate"; tasks?: string[]; path?: string }
	| {
			type: "knowledge";
			id: string;
			revision: number;
			sourcePost: number;
			taskIds: string[];
			text: string;
			decision: boolean;
	  }
	| { type: "answer"; entry: BoardEntry }
	| (Actor &
			(
				| { type: "turn" | "revoke" | "unread" }
				| { type: "park"; turn: number; edge?: WaitEdge }
				| { type: "settle"; turn: number; aborted: boolean }
				| { type: "reply"; request: string; input: number; output: number }
				| { type: "milestone"; label: string; slot?: string; identity?: string; assignment?: string }
				| { type: "question"; turn: number; entry: BoardEntry; owned: string[] }
				| { type: "delivery"; turn: number; entries: BoardEntry[]; read: boolean }
			));
export type ProgressObservation = ProgressEvent & { ordinal: number; mono: number };

export function reportedTest(preview?: string): string | undefined {
	// The preview concatenates two streams, each capped at 512 bytes. Never complete a
	// truncated line with stderr, or interpret diagnostic text as a second TAP block.
	if (!preview) return;
	const prefix = Buffer.from(preview).subarray(0, 512).toString().replaceAll("\r\n", "\n");
	const match = /^TAP version 13\n# Subtest: ([^\n]+)\nnot ok 1 - ([^\n]+)\n/.exec(prefix);
	if (
		!match ||
		match[1] !== match[2] ||
		/[\p{C}�#]/u.test(match[1]!) ||
		/^(?:# Subtest:|(?:not )?ok \d|TAP version )/m.test(prefix.slice(match[0].length))
	)
		return;
	return digest(match[1]!);
}

function parseDecision(text: string) {
	const clause = text.trim().replace(/\s+/g, " ");
	const assignment = /^([A-Za-z][A-Za-z0-9._-]{0,47}) *= *([A-Za-z0-9._-]{1,64})$/.exec(clause);
	if (assignment) return { key: `assignment:${digest(assignment[1]!)}`, value: digest(assignment[2]!) };
	const modal = /^([A-Za-z][\w -]*) must (not )?([A-Za-z][\w -]*)\.?$/.exec(clause);
	if (
		!modal ||
		clause.match(/\b(?:must|should|may|can|could|might|shall|will|would)\b/gi)?.length !== 1 ||
		/\b(?:and|or|but|unless|if|example|examples)\b/i.test(clause)
	)
		return;
	return { key: `modal:${digest(tuple(modal[1], modal[3]))}`, value: digest(modal[2] ?? "") };
}

function plainMessage(e: BoardEntry, recipient: string) {
	if (
		e.kind !== "message" ||
		!e.to.includes(recipient) ||
		e.text.length > 500 ||
		/[`"“”‘’>]|(?:^|\s)'|'\s|^ {4}/m.test(e.text)
	)
		return;
	const text = e.text.trim().replace(/\s+/g, " ");
	const mention = `@${recipient}`;
	return text.startsWith(mention) && /^[ ,:]/.test(text.slice(mention.length))
		? text.slice(mention.length).trim()
		: text;
}

function inversePaths(batches: Batch[]) {
	const [a, b, c] = batches;
	if (
		!a ||
		!b ||
		!c ||
		a.member !== c.member ||
		a.generation !== c.generation ||
		a.member === b.member ||
		b.parent !== a.tip ||
		c.parent !== b.tip
	)
		return [];
	const middle = new Map(b.changes.map((x) => [x.path, x]));
	const last = new Map(c.changes.map((x) => [x.path, x]));
	return a.changes
		.filter(({ path, before, after }) => {
			const y = middle.get(path),
				z = last.get(path);
			return before !== after && y?.before === after && y.after === before && z?.before === before && z.after === after;
		})
		.map((x) => x.path)
		.sort();
}

/** Controller events arrive synchronously in commit order. Never retain a post body,
 * receipt preview, prompt, file body, or a reference into mutable controller state. */
export class ProgressTracker {
	private ordinal = 0;
	private windows = new Map<string, Window>();
	private seen = new Map<string, Map<string, string>>();
	private known = new Map<string, { revision: number; decision?: Decision }>();
	private checks = new Map<string, CheckObservation[]>();
	private batches: Batch[] = [];
	private anchors = new Map<string, string>();
	private ambiguousTip?: string;
	private lastPost = 0;
	private windowMs: number;
	constructor(rules: Partial<ProgressRules> = {}) {
		this.windowMs = progressRules(rules).questionWindowMs;
	}
	private edits(batch?: Batch) {
		if (batch && batch.tip === this.ambiguousTip) return;
		const prior = this.batches.find((b) => b.tip === batch?.tip);
		if (prior && prior.member === batch!.member && prior.generation === batch!.generation) return;
		if (!batch || prior) {
			if (prior) this.ambiguousTip = prior.tip;
			this.batches = [];
			this.anchors.clear();
			return;
		}
		if (batch.parent !== this.batches.at(-1)?.tip) {
			this.batches = [];
			this.anchors.clear();
		}
		this.batches = [...this.batches.slice(-2), structuredClone(batch)];
		const paths = inversePaths(this.batches);
		const continued = paths.find((path) => this.anchors.has(path));
		const start = continued ? this.anchors.get(continued)! : this.batches[0]!.tip;
		this.anchors = new Map(paths.map((path) => [path, start]));
	}
	private knowledge(e: Extract<ProgressEvent, { type: "knowledge" }>) {
		if ((this.known.get(e.id)?.revision ?? 0) >= e.revision || (!this.known.has(e.id) && this.known.size >= 512))
			return;
		const parsed = e.decision ? parseDecision(e.text) : undefined;
		this.known.set(e.id, {
			revision: e.revision,
			decision: parsed && {
				...parsed,
				id: e.id,
				revision: e.revision,
				sourcePost: e.sourcePost,
				taskIds: unique(e.taskIds),
			},
		});
		for (const w of this.windows.values())
			w.threads = w.threads.filter(
				(t) => !t.decisions.includes(e.id) && !t.taskIds.some((id) => e.taskIds.includes(id)),
			);
	}
	private references(text: string) {
		return unique((text.match(/\bK-\d+\b/g) ?? []).filter((id) => this.known.has(id)));
	}
	private answer(e: BoardEntry, mono: number) {
		if (e.from !== "coordinator" || !e.ref) return;
		for (const id of e.to) {
			const w = this.windows.get(id);
			const thread = w?.threads.find((t) => t.question === e.ref && mono - t.since < this.windowMs);
			if (!thread) continue;
			const text = plainMessage(e, id);
			if (!text || text.includes("?") || !/^(?:Use|Choose|Clarification)\b[ :,]+\S/.test(text)) continue;
			thread.answer = e.seq;
			thread.decisions = unique([...thread.decisions, ...this.references(text)]);
			thread.delivered = undefined;
			thread.repeats = [];
		}
	}
	private question(w: Window, e: BoardEntry, owned: string[], turn: number, mono: number) {
		if (e.from !== w.member) return;
		const text = plainMessage(e, "coordinator");
		if (!text || !/^[^?]+\?$/.test(text)) return;
		const ids = unique(text.match(/\bT-\d+\b/g) ?? []);
		if (ids.length > 1) return;
		const taskIds = ids.length ? ids : unique(owned);
		const hash = digest(text);
		const thread = w.threads.findLast((t) => t.answer && t.hash === hash && tuple(t.taskIds) === tuple(taskIds));
		if (thread) {
			if (
				thread.delivered !== undefined &&
				turn >= thread.delivered &&
				turn > (thread.repeats.at(-1)?.turn ?? thread.turn) &&
				thread.repeats.length < 2
			)
				thread.repeats.push({ seq: e.seq, turn });
			return;
		}
		w.threads = [
			...w.threads.slice(-7),
			{
				question: e.seq,
				turn,
				hash,
				since: mono,
				taskIds,
				explicit: !!ids.length,
				decisions: this.references(text),
				repeats: [],
			},
		];
	}
	record(e: ProgressObservation) {
		if (e.ordinal <= this.ordinal) return;
		this.ordinal = e.ordinal;
		if (e.type === "question" || e.type === "answer") {
			if (e.entry.seq <= this.lastPost) return;
			this.lastPost = e.entry.seq;
		}
		switch (e.type) {
			case "knowledge":
				return this.knowledge(e);
			case "answer":
				return this.answer(e.entry, e.mono);
			case "check": {
				const r = e.receipt;
				const series = this.checks.get(r.checkId) ?? [];
				if (
					series.some((x) => x.attemptId === r.attemptId) ||
					series.length >= 8 ||
					(!series.length && this.checks.size >= 16)
				)
					return;
				this.checks.set(r.checkId, [...series, structuredClone(r)]);
				return;
			}
			case "edits":
				return this.edits(e.batch);
			case "invalidate":
				if (e.tasks)
					for (const w of this.windows.values())
						w.threads = w.threads.filter((t) => !t.taskIds.some((id) => e.tasks?.includes(id)));
				if (this.batches.some((b) => e.tasks?.includes(b.taskId))) this.edits();
				if (e.path) {
					for (const b of this.batches) b.changes = b.changes.filter((c) => c.path !== e.path);
					this.anchors.delete(e.path);
				}
				return;
		}
		const old = this.windows.get(e.member);
		if (old && old.generation > e.generation) return;
		if (e.type === "revoke") {
			this.windows.delete(e.member);
			this.seen.delete(e.member);
			for (const w of this.windows.values()) {
				if (w.edge?.to === e.member) w.edge = undefined;
				if (w.proposal?.to === e.member) w.proposal = undefined;
			}
			if (this.batches.some((b) => b.member === e.member)) this.edits();
			return;
		}
		if (!old || old.generation !== e.generation) {
			this.seen.set(e.member, new Map());
			this.windows.set(e.member, {
				member: e.member,
				generation: e.generation,
				anchor: 0,
				milestone: "session start",
				replies: [],
				reads: [],
				threads: [],
			});
		}
		const w = this.windows.get(e.member)!;
		w.threads = w.threads.filter((t) => e.mono - t.since < this.windowMs);
		switch (e.type) {
			case "turn":
			case "unread":
				w.edge = w.proposal = undefined;
				break;
			case "park":
				w.proposal = e.edge && e.edge.turn === e.turn ? structuredClone(e.edge) : undefined;
				break;
			case "settle":
				w.edge = !e.aborted && w.proposal?.turn === e.turn ? w.proposal : undefined;
				w.proposal = undefined;
				break;
			case "question":
				this.question(w, e.entry, e.owned, e.turn, e.mono);
				break;
			case "delivery": {
				for (const thread of w.threads)
					if (thread.answer && thread.delivered === undefined && e.entries.some((p) => p.seq === thread.answer))
						thread.delivered = e.turn;
				if (e.read) {
					const meaningful = e.entries.filter(
						(p) => p.kind !== "alert" && p.kind !== "system" && p.from !== "monitor" && p.from !== "system",
					);
					const range = tuple(meaningful[0]?.seq, meaningful.at(-1)?.seq);
					w.reads = [...w.reads.slice(-2), { range, ordinal: e.ordinal }];
				}
				break;
			}
			case "reply":
				if (
					![e.input, e.output, e.input + e.output].every((n) => Number.isSafeInteger(n) && n >= 0) ||
					!(e.input + e.output) ||
					w.replies.some((r) => r.request === e.request)
				)
					return;
				w.replies = [
					...w.replies.slice(-11),
					{ request: e.request, ordinal: e.ordinal, input: e.input, output: e.output },
				];
				break;
			case "milestone": {
				const seen = this.seen.get(e.member)!;
				if (e.assignment) for (const key of seen.keys()) if (key.startsWith(`${e.assignment}/`)) seen.delete(key);
				if (e.slot) {
					const identity = e.identity ?? "";
					if (seen.get(e.slot) === identity) return;
					seen.set(e.slot, identity);
				}
				w.milestone = e.label;
				w.anchor = e.ordinal;
				w.reads = [];
				w.replies = [];
				w.threads = [];
				break;
			}
		}
	}
	facts(live: ProgressLive): ProgressFacts {
		return structuredClone({
			...live,
			windows: [...this.windows.values()],
			decisions: [...this.known.values()].flatMap((k) => (k.decision ? [k.decision] : [])),
			checks: [...this.checks.values()],
			batches: this.batches,
			anchors: [...this.anchors.entries()],
		});
	}
}

export function waitEdge(
	reason: string | undefined,
	actor: Actor,
	turn: number,
	roster: string[],
	tasks?: ProgressTask[],
): WaitEdge | undefined {
	const match = /^(?:waiting for|blocked on) (?:@([\w-]+)|(T-\d+))$/i.exec(reason?.trim() ?? "");
	if (!match) return;
	const base = { from: actor.member, generation: actor.generation, turn };
	if (match[1]) {
		if (match[1] !== actor.member && roster.includes(match[1])) return { ...base, to: match[1] };
		return;
	}
	const owners = tasks?.filter((t) => t.owner === actor.member && t.waitingOn.includes(match[2]!));
	const dep = tasks?.find((t) => t.id === match[2]);
	if (owners?.length !== 1 || !dep?.owner || dep.owner === actor.member || !roster.includes(dep.owner)) return;
	const row = owners[0]!;
	return {
		...base,
		to: dep.owner,
		task: { id: row.id, version: row.version, dependency: dep.id, dependencyVersion: dep.version },
	};
}

function cycles(facts: ProgressFacts, parked: Set<string>) {
	const edges = new Map<string, WaitEdge>();
	for (const w of facts.windows) {
		const edge = w.edge;
		if (!edge || !parked.has(edge.from) || !parked.has(edge.to) || edge.from === edge.to) continue;
		const actor = facts.members.find((m) => m.id === edge.from);
		if (actor?.generation !== edge.generation || actor.turn !== edge.turn) continue;
		if (edge.task) {
			const task = edge.task;
			if (
				facts.gap ||
				!facts.tasks?.some(
					(t) =>
						t.id === task.id &&
						t.owner === edge.from &&
						t.version === task.version &&
						t.waitingOn.includes(task.dependency),
				) ||
				!facts.tasks.some(
					(t) => t.id === task.dependency && t.owner === edge.to && t.version === task.dependencyVersion,
				)
			)
				continue;
		}
		edges.set(edge.from, edge);
	}
	const visited = new Set<string>();
	const result: WaitEdge[][] = [];
	for (const start of [...edges.keys()].sort()) {
		const chain: WaitEdge[] = [];
		let id = start;
		while (edges.has(id) && !visited.has(id)) {
			visited.add(id);
			const edge = edges.get(id)!;
			chain.push(edge);
			id = edge.to;
		}
		const begin = chain.findIndex((e) => e.from === id);
		if (begin < 0) continue;
		const cycle = chain.slice(begin);
		const pivot = cycle.indexOf(cycle.reduce((a, b) => (a.from < b.from ? a : b)));
		result.push([...cycle.slice(pivot), ...cycle.slice(0, pivot)]);
	}
	return result;
}

function conflicts(records: Decision[]) {
	// Index by task, with a separate run-wide group. An unrelated addition must
	// never replace a persistent witness. Emit one pair per common scope.
	const groups = new Map<string, Decision[]>();
	for (const r of records) {
		const group = groups.get(r.key) ?? [];
		group.push(r);
		groups.set(r.key, group);
	}
	const result = new Map<string, { taskIds: string[]; decisions: [DecisionRef, DecisionRef] }>();
	for (const group of groups.values()) {
		const byTask = new Map<string, Decision>();
		let global: Decision | undefined;
		const pair = (a: Decision | undefined, b: Decision) => {
			if (!a || a.value === b.value || a.id === b.id) return;
			const taskIds = !a.taskIds.length
				? b.taskIds
				: !b.taskIds.length
					? a.taskIds
					: a.taskIds.filter((id) => b.taskIds.includes(id));
			const key = tuple(b.key, taskIds);
			const ref = ({ id, revision, sourcePost }: DecisionRef) => ({ id, revision, sourcePost });
			if (!result.has(key)) result.set(key, { taskIds, decisions: [ref(a), ref(b)] });
		};
		for (const row of group.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))) {
			pair(global, row);
			if (!row.taskIds.length) {
				for (const prior of new Set(byTask.values())) pair(prior, row);
				global ??= row;
			} else
				for (const id of row.taskIds) {
					pair(byTask.get(id), row);
					if (!byTask.has(id)) byTask.set(id, row);
				}
		}
	}
	return [...result.values()];
}

function failureSeries(history: CheckObservation[], excluded: string[] = []) {
	let series: CheckObservation[] = [];
	let lastTest: string | undefined;
	let scope: string | undefined;
	for (const r of history) {
		const identity = tuple(r.definitionId, r.scope, r.dependencyEpoch);
		if (!r.failed || excluded.includes(r.attemptId)) {
			series = [];
			lastTest = undefined;
			continue;
		}
		if (identity !== scope || (r.test && lastTest && r.test !== lastTest)) {
			series = [];
			lastTest = undefined;
		}
		scope = identity;
		lastTest = r.test ?? lastTest;
		series.push(r);
	}
	return series;
}

const usageKey = (w: Window) => tuple("no-progress", w.member, w.generation, w.anchor);
const checkKey = (r: CheckObservation) => tuple("repeat-check", r.checkId, r.scope, r.attemptId);
const questionKey = (w: Window, t: Thread) => tuple("repeat-question", w.member, w.generation, t.question);
const editKey = (facts: ProgressFacts) =>
	tuple("edit-reversal", unique(facts.batches.map((b) => b.member)), facts.anchors[0]?.[1]);

/** Anchors survive a pending check, an unavailable lane, and a sliding token window.
 * Cycles and conflicts instead require continuous live witnesses. */
export function retainedKeys(facts: ProgressFacts, rules: ProgressRules) {
	const keys = new Set<string>();
	for (const history of facts.checks) {
		const first = failureSeries(history, facts.excluded)[0];
		if (first) keys.add(checkKey(first));
	}
	if (facts.anchors.length) keys.add(editKey(facts));
	for (const w of facts.windows) {
		keys.add(usageKey(w));
		for (const t of w.threads)
			if (t.repeats.length === 2 && facts.mono - t.since < rules.questionWindowMs) keys.add(questionKey(w, t));
	}
	return keys;
}

const priority: StallDiagnosis["kind"][] = [
	"wait-cycle",
	"decision-conflict",
	"repeat-check",
	"edit-reversal",
	"repeat-question",
	"no-progress",
];

export function checkProgress(
	input: MonitorInput,
	facts?: ProgressFacts,
	rules: MonitorRules = DEFAULT_RULES,
): ProgressFinding[] {
	if (input.done || !facts || rules.progress === false) return [];
	const limits = progressRules(rules.progress);
	const result: ProgressFinding[] = [];
	const activity = new Map(input.members.map((m) => [m.id, m]));
	const members = new Map(facts.members.map((m) => [m.id, m]));
	const add = (key: string, summary: string, label: string, diagnosis: StallDiagnosis, member = "coordinator") => {
		const m = activity.get(member);
		const unread = m ? [...m.unread] : [];
		const actions = member === "coordinator" ? [] : actionsFor(member, unread);
		if (actions.length) actions.unshift(actions.pop()!);
		const waitingOn =
			diagnosis.kind === "wait-cycle"
				? Object.fromEntries(diagnosis.evidence.edges.map((e) => [e.from, `@${e.to}`]))
				: {};
		result.push({
			key,
			stall: {
				member,
				summary,
				diagnosis,
				actions,
				waitingOn,
				unread,
				rules: [label],
				detectedAt: input.now,
				silentForMs: Math.max(0, input.now - (m?.lastProgressAt ?? facts.coordinatorAt)),
			},
		});
	};
	const parked = new Set(
		facts.members
			.filter((m) => {
				const a = activity.get(m.id);
				return (
					m.available &&
					!m.active &&
					!m.compacting &&
					!m.pending &&
					!m.queued &&
					a?.state === "waiting" &&
					!a.unread.length
				);
			})
			.map((m) => m.id),
	);
	for (const edges of cycles(facts, parked)) {
		const ids = edges.map((e) => e.from);
		add(
			tuple(
				"wait-cycle",
				edges.map((e) => [e.from, e.to, e.generation, e.turn, e.task]),
			),
			`Wait cycle · ${[...ids, ids[0]].join(" → ")}.`,
			"cycle of parked members",
			{
				kind: "wait-cycle",
				members: ids,
				taskIds: unique(edges.flatMap((e) => (e.task ? [e.task.id, e.task.dependency] : []))),
				evidence: { edges },
				recommendation: "Name the owner who can proceed first and supply the missing input or an approved mock.",
			},
		);
	}
	for (const { taskIds, decisions } of conflicts(facts.decisions)) {
		if (taskIds.length && facts.gap) continue;
		add(
			tuple(
				"decision-conflict",
				decisions.map((r) => [r.id, r.revision]),
				taskIds,
			),
			"Possible conflicting decisions in shared knowledge.",
			"possible conflicting decisions",
			{
				kind: "decision-conflict",
				members: ["coordinator"],
				taskIds,
				evidence: { decisions },
				recommendation: "Compare both records with read_decisions, arbitrate and supersede the obsolete record.",
			},
		);
	}
	for (const history of facts.checks) {
		const series = failureSeries(history, facts.excluded);
		const last = series.at(-1);
		if (
			!last ||
			facts.checking ||
			!facts.currentFailures?.includes(last.attemptId) ||
			(last.taskIds.length && facts.gap)
		)
			continue;
		const distinct = new Map(series.map((r) => [r.delivery, r]));
		if (distinct.size < limits.failedRevisions) continue;
		const sameTest = series.every((r) => !!r.test);
		const issues = facts.issues?.filter((i) => series.some((r) => r.attemptId === i.failureId)) ?? [];
		const covered = issues.some((i) => i.diagnosisUsed || i.stage === "diagnose");
		const attempts = series
			.filter((r) => distinct.get(r.delivery) === r)
			.map((r) => ({ attemptId: r.attemptId, delivery: r.delivery.slice(0, 12) }));
		add(
			checkKey(series[0]!),
			`The same ${sameTest ? "reported test" : "approved check"} failed on ${attempts.length} distinct deliveries.`,
			"repeated check failure",
			{
				kind: "repeat-check",
				members: [last.member],
				taskIds: last.taskIds,
				evidence: {
					checkId: last.checkId,
					scope: last.scope,
					sameTest,
					attempts,
					issues: issues.map(({ id, stage }) => ({ id, stage })),
				},
				recommendation: covered
					? "Inspect the assigned diagnosis or its outcome in list_corrections before choosing the next step."
					: "Arrange independent reproduction and diagnosis of the approved check before another repair.",
			},
		);
	}
	if (!facts.gap && facts.anchors.length && facts.tip === facts.batches.at(-1)?.tip) {
		const paths = facts.anchors.map(([path]) => path);
		add(editKey(facts), "Reported contributions reversed the same edits twice.", "two consecutive edit reversals", {
			kind: "edit-reversal",
			members: unique(facts.batches.map((b) => b.member)),
			taskIds: unique(facts.batches.map((b) => b.taskId)),
			evidence: {
				paths: paths.slice(0, 3),
				omitted: Math.max(0, paths.length - 3),
				contributions: facts.batches.map(({ member, taskId, version, tip }) => ({
					member,
					taskId,
					version,
					commit: tip.slice(0, 12),
				})),
			},
			recommendation:
				"Check list_tasks, agree on one editor or explicit sharing and confirm the contract via read_decisions before another edit.",
		});
	}
	for (const w of facts.windows) {
		const id = w.member;
		const m = members.get(id);
		const state = activity.get(id)?.state;
		if (!m?.available || !state || !["waiting", "tool", "working"].includes(state) || w.generation !== m.generation)
			continue;
		const owned = facts.tasks?.filter((t) => t.owner === id) ?? [];
		if (m.role === "worker" && !facts.gap)
			for (const t of w.threads) {
				if (!t.answer || t.repeats.length < 2 || facts.mono - t.since >= limits.questionWindowMs) continue;
				if (!t.explicit && tuple(t.taskIds) !== tuple(owned.map((row) => row.id).sort())) continue;
				add(
					questionKey(w, t),
					`Possible misunderstanding · @${id} repeated a question twice after receiving an answer.`,
					"repeated question",
					{
						kind: "repeat-question",
						members: [id],
						taskIds: t.taskIds,
						evidence: {
							question: t.question,
							answer: t.answer,
							repeats: t.repeats.map((r) => r.seq),
							decisions: t.decisions,
						},
						recommendation:
							"Post a rewritten brief with one expected outcome, an example and current decision references. Check read_decisions for omitted records. Consider k only if a fresh session is warranted.",
					},
					id,
				);
			}
		if (m.queued || m.pending || m.compacting || facts.checking || facts.gap || w.replies.length < limits.minReplies)
			continue;
		const ready = owned
			.filter((t) => t.ready)
			.map((t) => t.id)
			.sort();
		if (!ready.length && !m.assigned) {
			if (
				facts.tasks ||
				w.reads.length < 3 ||
				w.reads.some((r) => r.range !== w.reads[0]!.range || r.ordinal < w.replies[0]!.ordinal)
			)
				continue;
		}
		const inputTokens = w.replies.reduce((sum, r) => sum + r.input, 0);
		const output = w.replies.reduce((sum, r) => sum + r.output, 0);
		if (!Number.isSafeInteger(inputTokens + output) || inputTokens + output < limits.minTokens) continue;
		add(
			usageKey(w),
			`@${id} used ${inputTokens + output} uncached tokens without an observed milestone.`,
			"high use without progress",
			{
				kind: "no-progress",
				members: [id],
				taskIds: ready,
				evidence: {
					generation: w.generation,
					replies: w.replies.length,
					input: inputTokens,
					output,
					milestone: w.milestone,
				},
				recommendation: "Narrow the brief, split the task or specify the next piece of evidence.",
			},
			id,
		);
	}
	return result.sort(
		(a, b) =>
			priority.indexOf(a.stall.diagnosis.kind) - priority.indexOf(b.stall.diagnosis.kind) || compare(a.key, b.key),
	);
}

/** A plain projection shared by triage and the passive alert. Never send paths
 * through the coordinator's Markdown renderer. */
export function evidenceLines(d: StallDiagnosis, includePaths = true): string[] {
	const scope = d.taskIds.length ? [`Tasks · ${d.taskIds.join(", ")}`] : [];
	switch (d.kind) {
		case "wait-cycle":
			return d.evidence.edges.map(
				(e) =>
					`@${e.from} turn ${e.turn} → @${e.to}${e.task ? ` · ${e.task.id} v${e.task.version} needs ${e.task.dependency} v${e.task.dependencyVersion}` : ""}`,
			);
		case "decision-conflict":
			return [
				...d.evidence.decisions.map((r) => `${r.id} r${r.revision} · source #${r.sourcePost}`),
				...(scope.length ? scope : ["Scope · run-wide"]),
			];
		case "repeat-check":
			return [
				`Check ${d.evidence.checkId} · ${d.evidence.scope.join(", ") || "run-wide"}`,
				...scope,
				...d.evidence.attempts.map((a) => `${a.attemptId} · ${a.delivery}`),
				...d.evidence.issues.map((i) => `${i.id} · ${i.stage}`),
			];
		case "edit-reversal":
			return [
				...(includePaths ? d.evidence.paths.map((p) => `Path · ${p}`) : ["Inspect paths in triage"]),
				...(includePaths && d.evidence.omitted ? [`${d.evidence.omitted} more paths`] : []),
				...d.evidence.contributions.map((c) => `@${c.member} · ${c.taskId} v${c.version} · ${c.commit}`),
			];
		case "repeat-question":
			return [
				`Question #${d.evidence.question} · answer #${d.evidence.answer} · repeats ${d.evidence.repeats.map((n) => `#${n}`).join(", ")}`,
				...scope,
				...d.evidence.decisions,
			];
		case "no-progress":
			return [
				`Generation ${d.evidence.generation} · ${d.evidence.replies} replies · ${d.evidence.input} in + ${d.evidence.output} out`,
				...scope,
				`Last milestone · ${d.evidence.milestone}`,
			];
	}
}
