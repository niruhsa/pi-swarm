// Shared data model for the swarm UI and (later) the controller.
// The UI renders a SwarmSnapshot; it never reaches into processes or files directly.

export type MemberId = string;

export type SpawnedRole = "worker" | "verifier" | "reviewer";
export type MemberRole = "coordinator" | SpawnedRole | "monitor";
export const isSpawnedRole = (m: { role: string }): m is { role: SpawnedRole } =>
	m.role === "worker" || m.role === "verifier" || m.role === "reviewer";

/**
 * Member lifecycle: working during inference or tools, waiting once settled and
 * parked, stopped after a deliberate abort, killed once the process is terminated.
 * `tool` is a display sub-state of working; `starting` covers spawn; `rules` is the
 * monitor, which never runs inference.
 */
export type MemberState = "starting" | "working" | "tool" | "waiting" | "stopped" | "killed" | "rules";

export type WorkspaceKind = "session" | "worktree" | "shared" | "readonly" | "folder" | "none";

export interface Workspace {
	kind: WorkspaceKind;
	/** Branch for a worktree, or the ref a read-only member checks. */
	branch?: string;
	path?: string;
}

/** Token use and cost, in Pi's categories: `input` is uncached prompt tokens. */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

export const addUsage = (a: Usage, b: Usage, sign = 1): Usage => ({
	input: a.input + sign * b.input,
	output: a.output + sign * b.output,
	cacheRead: a.cacheRead + sign * b.cacheRead,
	cacheWrite: a.cacheWrite + sign * b.cacheWrite,
	costUsd: a.costUsd + sign * b.costUsd,
});

/** Prompt tokens of every kind, for display. */
export const promptTokens = (u: Usage): number => u.input + u.cacheRead + u.cacheWrite;

/** Pi's usage record (an assistant message's, a compaction's) as a Usage. */
export interface PiUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}
export const fromPiUsage = (u: PiUsage | undefined): Usage => ({
	input: u?.input ?? 0,
	output: u?.output ?? 0,
	cacheRead: u?.cacheRead ?? 0,
	cacheWrite: u?.cacheWrite ?? 0,
	costUsd: u?.cost?.total ?? 0,
});

/**
 * A session's total usage from its entries, summed the way Pi's get_session_stats does: assistant
 * and tool-result messages, usage entries, and compaction and branch summaries.
 */
export function sessionUsage(
	entries: readonly { type: string; usage?: PiUsage; message?: { role?: string; usage?: PiUsage } }[],
): Usage {
	let total = ZERO_USAGE;
	for (const e of entries) {
		if (e.type === "usage" || e.type === "compaction" || e.type === "branch_summary")
			total = addUsage(total, fromPiUsage(e.usage));
		else if (e.type === "message" && (e.message?.role === "assistant" || e.message?.role === "toolResult"))
			total = addUsage(total, fromPiUsage(e.message.usage));
	}
	return total;
}

export interface ModelGeneration {
	generation: number;
	reason: "initial" | "replacement" | "escalation";
	model: RouteView;
	attempts: number;
	usage: Usage;
	outstandingUsd: number;
}
export interface MemberView {
	model?: RouteView;
	costIncomplete?: boolean;
	outstandingUsd?: number;
	id: MemberId;
	role: MemberRole;
	state: MemberState;
	/** One-line description of what the member is doing now. */
	activity: string;
	workspace: Workspace;
	brief: string;
	usage: Usage;
	/** Tokens in the member's current Pi context. */
	contextTokens: number;
	/** Highest post number the member has read. */
	readCursor: number;
	lastPost?: number;
	lastPostAt?: number;
	wakes: number;
	toolErrors: number;
	/** Set by the monitor when it flags this member. */
	flagged?: boolean;
}

export type PostKind = "brief" | "result" | "message" | "system" | "alert";

export interface BoardEntry {
	seq: number;
	ts: number;
	from: MemberId | "system" | "user";
	to: MemberId[];
	kind: PostKind;
	text: string;
	/** Post this one answers or refers to. */
	ref?: number;
	/** Members the post wakes, when the board's wake rules reach beyond `to` (threads, channel). */
	wake?: MemberId[];
}

export type ModelRole = Exclude<MemberRole, "monitor">;
export type RouteKey = ModelRole | "workerEscalation";
export interface ModelRef {
	provider: string;
	id: string;
}
export interface RouteView extends HostedModel {
	exposure: "local" | "hosted" | "unknown";
	priceKnown: boolean;
}
export type Routes = Partial<Record<RouteKey, RouteView>>;
export const routeKeys: readonly string[] = ["coordinator", "worker", "reviewer", "verifier", "workerEscalation"];
export function validModelRef(value: unknown): value is ModelRef {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return false;
	const { provider, id } = value as ModelRef;
	return [provider, id].every(
		(s) =>
			typeof s === "string" &&
			s.length > 0 &&
			s.trim() === s &&
			!s.startsWith("-") &&
			!/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s),
	);
}

export interface HostedModel {
	/** Pi provider id, e.g. `llamacpp`. */
	provider: string;
	/** Model id without the provider suffix, e.g. `qwen3.5-9b`. */
	model: string;
	/** HF router provider pin (the `:provider` suffix of a `huggingface` model id). Empty means unpinned. */
	pin?: string;
	/** Human label for the route: `HF router` for `huggingface`, else the provider id. */
	route: string;
	contextWindow: number;
	maxOutputTokens: number;
	/** USD per million tokens. */
	price: { input: number; output: number };
}

export interface StallAction {
	key: string;
	label: string;
	description: string;
}

export interface WaitEdge {
	from: MemberId;
	to: MemberId;
	generation: number;
	turn: number;
	task?: { id: string; version: number; dependency: string; dependencyVersion: number };
}

export interface DecisionRef {
	id: string;
	revision: number;
	sourcePost: number;
}

/** References into this run only. Agent text and comparison digests stay out of the UI. */
export type StallDiagnosis = {
	members: MemberId[];
	taskIds: string[];
	recommendation: string;
} & (
	| { kind: "wait-cycle"; evidence: { edges: WaitEdge[] } }
	| { kind: "decision-conflict"; evidence: { decisions: [DecisionRef, DecisionRef] } }
	| {
			kind: "repeat-check";
			evidence: {
				checkId: string;
				scope: string[];
				sameTest: boolean;
				attempts: { attemptId: string; delivery: string }[];
				issues: { id: string; stage: string }[];
			};
	  }
	| {
			kind: "edit-reversal";
			evidence: {
				paths: string[];
				omitted: number;
				contributions: { member: string; taskId: string; version: number; commit: string }[];
			};
	  }
	| { kind: "repeat-question"; evidence: { question: number; answer: number; repeats: number[]; decisions: string[] } }
	| {
			kind: "no-progress";
			evidence: { generation: number; replies: number; input: number; output: number; milestone: string };
	  }
);

export interface StallReport {
	diagnosis?: StallDiagnosis;
	member: MemberId;
	detectedAt: number;
	/** Time since the member last posted. */
	silentForMs: number;
	summary: string;
	/** Rules that fired, e.g. `same tool ≥ 3×`. */
	rules: string[];
	/** Who is waiting on whom. */
	waitingOn: Record<MemberId, string>;
	unread: number[];
	alertSeq: number;
	actions: StallAction[];
}

export interface PlanMember {
	id: MemberId;
	role: MemberRole;
	workspace: Workspace;
	brief: string;
}

/** Opaque token is run-local: observing drift or loss advances the epoch, even on a return to old bytes. */
export type DeliveryRevision = { token: string; epoch: number } & (
	| { kind: "git"; commit: string }
	| { kind: "folder"; manifest: string }
);

export interface CheckDefinition {
	id: string;
	required: boolean;
	argv: readonly string[];
	setupArgv?: readonly string[];
	cwd: string;
	result: "exit-code" | "node-test-tap";
	timeoutMs: number;
}

export interface AcceptanceCriterion {
	readonly id: string;
	readonly owner: MemberId;
	readonly expected: string;
	readonly mandatory: boolean;
	readonly verification: { readonly procedure: string; readonly checkIds: readonly string[] };
}

export interface SoftDependency {
	readonly id: string;
	readonly contract: string;
	readonly checkIds: readonly string[];
}

export type FileAccess = Readonly<{ path: string; mode: "exclusive" | "shared" | "read-only" }>;
export interface TaskDefinition {
	readonly id: string;
	readonly description: string;
	readonly owner?: MemberId;
	readonly dependsOn?: readonly string[];
	readonly softDependsOn?: readonly SoftDependency[];
	readonly files?: readonly string[];
	readonly fileAccess?: readonly FileAccess[];
	readonly criteria?: readonly string[];
}

export interface SwarmPlan {
	/** Explanation of the fresh recommendation, never restored as a sizing instruction. */
	sizing?: string;
	tasks?: readonly TaskDefinition[];
	scheduling?: boolean;
	criteria?: readonly AcceptanceCriterion[];
	corrections?: boolean;
	checks?: readonly Readonly<CheckDefinition>[];
	id: string;
	goal: string;
	model: HostedModel;
	models?: Routes;
	budgetUsd?: number;
	members: PlanMember[];
	boardPath: string;
	estimatedCostUsd?: number;
	/**
	 * The folder is not in a git repository: each member works in a subfolder of its own
	 * (workspace kind "folder"), with no worktrees, team branch or merge, and the subfolders are
	 * copied into swarm-output/ at the end of the run.
	 */
	noGit?: boolean;
	/**
	 * The repository has no commits yet: worktrees branch from a snapshot of the working tree, and
	 * every editing member gets one (there is no shared checkout to land work from).
	 */
	snapshot?: boolean;
}

export interface SwarmSnapshot {
	tasks?: import("./controller/tasks.ts").TaskSnapshot;
	acceptance?: import("./controller/acceptance.ts").AcceptanceSnapshot;
	review?: import("./controller/completion.ts").ReviewSummary;
	plan: SwarmPlan;
	phase: "planned" | "running" | "stalled" | "done" | "stopped";
	startedAt: number;
	now: number;
	members: MemberView[];
	posts: BoardEntry[];
	stall?: StallReport;
	/** Monitor's last check, for the tray. */
	monitorCheckedAt?: number;
}

export const fullModelId = (m: HostedModel): string => (m.pin ? `${m.model}:${m.pin}` : m.model);

export const totals = (members: readonly MemberView[]): Usage =>
	members.reduce((acc, m) => addUsage(acc, m.usage), ZERO_USAGE);
