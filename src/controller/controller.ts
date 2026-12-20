// The swarm controller: spawns one persistent `pi --mode rpc` child per worker and verifier,
// owns the board, wakes members on @mentions, and keeps turns within the policy's limits.
// The coordinator is the user's own Pi session; its mentions are handed to the extension.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BoardHandler, type BoardReply, BoardServer, type Operation } from "../board/socket.ts";
import { LocalBoard } from "../board/store.ts";
import { type CorrectionOperation, isCorrectionOperation, triage } from "../correction-tools.ts";
import { isKnowledgeOperation, type KnowledgeOperation, knowledgeGuide } from "../knowledge-tools.ts";
import { formatEntry } from "../member.ts";
import type { ModelGate } from "../model-gate.ts";
import { physicalFingerprint } from "../models.ts";
import { hasFileAccess, preflight, taskPath } from "../plan.ts";
import type { SwarmPolicy } from "../policy.ts";
import { loadPrompts, memberSystemPrompt, type SwarmPrompts, section, type Vars, withoutGit } from "../prompts.ts";
import type { SwarmSource } from "../source.ts";
import { fileAccessGuide, isTaskOperation, type TaskOperation, type TaskReply, taskGuideFor } from "../task-tools.ts";
import {
	addUsage,
	type BoardEntry,
	type DeliveryRevision,
	fromPiUsage,
	fullModelId,
	isSpawnedRole,
	type MemberId,
	type MemberState,
	type MemberView,
	type ModelGeneration,
	type PiUsage,
	type PlanMember,
	type RouteKey,
	type RouteView,
	type StallDiagnosis,
	type StallReport,
	type SwarmPlan,
	type SwarmSnapshot,
	totals,
	type Usage,
	ZERO_USAGE,
} from "../types.ts";
import { Acceptance, type AcceptanceSnapshot, type Amendment, type ScopeChange } from "./acceptance.ts";
import { type Candidate, CandidateProvider, type ManifestEntry } from "./candidate.ts";
import {
	type Assessment,
	assess,
	type Completion,
	completionText,
	disposition,
	type Gap,
	type Judgment,
	matches,
	type ReviewSummary,
	type VerificationSummary,
} from "./completion.ts";
import {
	CorrectionRegistry,
	type CorrectionSnapshot,
	type Issue,
	reruns,
	retestProof,
	sameBinding,
	sameDelivery,
} from "./corrections.ts";
import { bounded, Scope } from "./executor.ts";
import { folderChanges, gitChanges, reportedChanges } from "./file-diff.ts";
import { type Collected, collectFolder, folderFiles, folderState, hasFiles } from "./folders.ts";
import {
	addScratchWorktree,
	addWorktree,
	type CheckoutState,
	checkoutChanges,
	checkoutState,
	cleanupWorktrees,
	findGit,
	git,
	gitWrapper,
	headSync,
	repoRoot,
	setAside,
	snapshotCommit,
	type Worktree,
} from "./git.ts";
import { JudgmentLane } from "./judgment.ts";
import { KnowledgeRegistry } from "./knowledge.ts";
import {
	checkMonitor,
	checkProgress,
	DEFAULT_RULES,
	type EditSample,
	evidenceLines,
	type MonitorInput,
	type MonitorRules,
	type ProgressEvent,
	type ProgressFinding,
	type ProgressTask,
	ProgressTracker,
	progressRules,
	reportedTest,
	retainedKeys,
	waitEdge,
} from "./monitor.ts";
import { FileReports } from "./ownership.ts";
import { type Assignment, Review, type ReviewTasks } from "./review.ts";
import { RpcChild, type RpcEvent } from "./rpc.ts";
import {
	type ContractChange,
	type ContractFeed,
	DependencyChecks,
	nextWake,
	type ReadyTask,
	readyTasks,
	taskOrder,
} from "./scheduling.ts";
import { type InputRef, submissionInputs, taskContributions, validateTaskInputs } from "./task-delivery.ts";
import {
	type Contribution,
	type Delivery,
	type TaskFacts,
	TaskRegistry,
	type TaskSnapshot,
	type TaskSummary,
} from "./tasks.ts";
import { type Binding, type Receipt, Verification } from "./verification.ts";

export interface ControllerOptions {
	gate: ModelGate;
	cwd: string;
	plan: SwarmPlan;
	policy: SwarmPolicy;
	/**
	 * The coordinator's usage since the run started, from its session (compaction included), in place of
	 * the sum of the responses passed to recordCoordinatorUsage.
	 */
	coordinatorUsage?: () => Usage;
	/** How to run Pi: the executable and leading arguments (e.g. node and Pi's cli.js), or one per member. */
	pi: PiCommand | ((member: PlanMember) => PiCommand);
	/** Path to src/member.ts, loaded into every child. */
	memberExtension: string;
	env?: NodeJS.ProcessEnv;
	/** Wall time, for board timestamps and display. */
	clock?: () => number;
	/**
	 * Elapsed time for the time limit, the warning, the final round and the finish window
	 * (default performance.now): monotonic, so a wall-clock step never moves the deadline.
	 */
	monotonic?: () => number;
	rules?: MonitorRules;
	monitorIntervalMs?: number;
	/**
	 * How long swarm_finish waits for members' turns in progress to end before it aborts them
	 * (default 10s): a member that is committing gets to finish the commit.
	 */
	finishGraceMs?: number;
	/** Posts that mention the coordinator, to deliver into the user's session. */
	/**
	 * Posts that mention the coordinator, to deliver into the user's session. They are handed over
	 * only between the session's turns, when the controller has admitted a new coordinator turn
	 * (`triggerTurn`, its slot reserved until setCoordinatorBusy(false)); posts that arrive
	 * mid-turn wait for it to end.
	 */
	onCoordinatorMention?: (entries: BoardEntry[], opts: { triggerTurn: boolean }) => void;
	/** Committed requirement changes only. Downstream consumers can extend the single targeted notice. */
	onScopeChange?: (change: ScopeChange) => readonly MemberId[];
	reviewTasks?: ReviewTasks;
	/** A new stall alert was posted. */
	onAlert?: (report: StallReport, entry: BoardEntry) => void;
	/** The board or members changed. */
	onNotice?: (text: string) => void;
	/** Every RPC event from a member's Pi, for measuring a run (counting tool calls, say). */
	onMemberEvent?: (member: MemberId, e: RpcEvent) => void;
	/** The SWARM.md prompt layer. Default: the bundled one with the project's SWARM.md over it. */
	prompts?: SwarmPrompts;
}

export interface PiCommand {
	command: string;
	args: string[];
}

interface Requests {
	pendingTurn?: number;
	sequence: number;
	held?: string;
	pending?: string;
	direct?: string;
	sent: string[];
	nonces: Set<string>;
}
function requests(): Requests {
	return { sequence: 0, sent: [], nonces: new Set() };
}

const deliveryIdentity = (revision: DeliveryRevision) =>
	revision.kind === "git" ? revision.commit : revision.manifest;
type Escalation = "escalated" | "unavailable" | "budget" | "failed";
interface Member {
	history: ModelGeneration[];
	reason: ModelGeneration["reason"];
	escalating?: boolean;
	route: RouteKey;
	account: Requests;
	compacting?: RpcChild;

	plan: PlanMember;
	child?: RpcChild;
	state: MemberState;
	activity: string;
	cwd: string;
	worktree?: Worktree;
	sessionDir: string;
	generation: number;
	capability?: string;
	previewCapability?: string;
	admitted?: number;
	bound?: Assignment;
	preparing?: Scope;
	reading?: { scope: Scope; nonce: string };
	changing?: Promise<string>;
	queued: boolean;
	turnActive: boolean;
	stopping: boolean;
	usage: Usage;
	baseUsage: Usage;
	contextTokens: number;
	wakes: number;
	turns: number;
	toolErrors: number;
	failedCalls: string[];
	lastProgressAt: number;
	lastPost?: number;
	lastPostAt?: number;
	recent: string[];
	/** Board read cursor when the current turn started, to tell a productive turn from a failed one. */
	cursorAtTurn: number;
	lastError?: string;
	/** Board posts made and read_board calls, to spot silent members. */
	posts: number;
	reads: number;
}

export interface RunResults {
	corrections?: CorrectionSnapshot;
	completion?: Completion;
	verification?: VerificationSummary;
	acceptance?: AcceptanceSnapshot;
	tasks?: TaskSummary;
	knowledge?: {
		schemaVersion: 1;
		path: "knowledge.json";
		sequence: number;
		activeCount: number;
		notificationFailures: number[];
	};
	review?: ReviewSummary;
	runId: string;
	swarm: string;
	goal: string;
	model: string;
	provider: string;
	pin?: string;
	outcome: "done" | "stopped" | "failed";
	summary?: string;
	startedAt: string;
	endedAt: string;
	wallMs: number;
	commit?: string;
	policy: SwarmPolicy;
	costIncomplete: boolean;
	outstandingUsd: number;
	members: Record<
		MemberId,
		Usage & {
			model: RouteView;
			generations: ModelGeneration[];
			wakes: number;
			turns: number;
			toolErrors: number;
			posts: number;
			reads: number;
		}
	>;
	/** Workers and verifiers that never posted. */
	silent: MemberId[];
	/** The team's shared branch and its last commit. */
	branch: { name: string; commit?: string };
	prompts: { sources: string[]; hash: string };
	totals: Usage;
	posts: number;
	stalls: { member: MemberId; rules: string[]; at: string; alertSeq: number; kind?: StallDiagnosis["kind"] }[];
	worktrees: { removed: string[]; kept: { path: string; reason: string }[] };
	/**
	 * Set when swarm_finish was accepted for a blocker: before a timed run's time warning
	 * (minutesLeft), or before the work was done (unmet: what the finish check found missing).
	 */
	earlyFinish?: { minutesLeft?: number; unmet?: string[]; blocker: string };
	/**
	 * Set when the run stopped because it could not go on: why, what a finish still lacked, the
	 * spend and budget then, and the explanation given to the user and the coordinator.
	 */
	cannotGoOn?: { reason: string; missing: string[]; spentUsd: number; budgetUsd?: number; explanation: string };
	/** Subfolder mode: where members' folders were collected, what was copied, and what was not overwritten. */
	output?: { dir: string; copied: string[]; skipped: string[]; error?: string };
	/**
	 * In a git repository, the user's checkout when the run started and ended. `changes` is empty
	 * when nothing moved; otherwise it says what did (by a member, the coordinator or the user).
	 */
	checkout?: { root: string; before: CheckoutState; after?: CheckoutState; changes: string[] };
}

/** Where a read-only member's checkout was moved on a wake, and what was kept from it first. */
interface Followed {
	head: string;
	/** Paths put in `keptIn` (relative to the checkout). */
	kept: string[];
	keptIn?: string;
	/** Why the checkout could not be moved to `head`; it is still at `at`. */
	failed?: string;
	at?: string;
}

/** Pi tools a read-only member never gets: file edits, and codemode, which can call them. */
export const READONLY_EXCLUDED = ["edit", "write", "codemode"];

const ZERO = ZERO_USAGE;

export const runIdFor = (plan: SwarmPlan, now: number): string => {
	const d = new Date(now);
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
	return `${plan.id}-${stamp}-${randomBytes(2).toString("hex")}`;
};

/**
 * Where a member works, for the {{workspace}} placeholder. `root` is the project folder; `branch`
 * the team branch, where a read-only member's checkout starts.
 */
export function workspaceText(m: PlanMember, cwd: string, noGit = false, root = cwd, branch?: string): string {
	if (noGit) {
		const others = `your teammates' folders next to it (${dirname(cwd)}/<name>)`;
		if (m.workspace.kind === "folder")
			return m.role === "verifier"
				? `your own folder at ${cwd}, for your tests and notes. Read the workers' work in ${others} and the project folder at ${root}, but never change their files: to run it, copy their files into your own folder.`
				: `your own folder at ${cwd}. Write files only there. You may read the project folder at ${root} and ${others}. When the run ends, every member's folder is copied into ${root}/swarm-output/.`;
		return `this session, in the project folder at ${root}. It is not a git repository: each member works in a folder of its own, under ${join(root, ".pi", "swarms")}.`;
	}
	const team = branch ? `\`${branch}\`` : "the team branch";
	const stay = `Run every command there and never cd out of it: the user's own checkout is not part of the run, and git works only on yours. Put temporary files in $TMPDIR, not /tmp. Never check out ${team} or a teammate's branch, because a branch checked out anywhere refuses everyone's pushes; to see another commit, use git show <sha>:<file> or git checkout --detach <sha>.`;
	switch (m.workspace.kind) {
		case "worktree":
			return `your own git worktree at ${cwd}, on branch ${m.workspace.branch}. Stay on that branch. ${stay}`;
		case "readonly":
			return `your own checkout at ${cwd}, detached, without file-editing tools. Each time you are woken it is moved to the latest commit of ${team}, so you test what landed there. Never edit project files. ${stay}`;
		case "session":
			return `this Pi session, in the user's own checkout at ${cwd}. Leave it as it is: members work in worktrees of their own.`;
		default:
			return `the shared checkout at ${cwd}. Other workers edit it too, so keep to the files you claimed.`;
	}
}

/** Values for SWARM.md placeholders, for one member of a plan. */
export function promptVars(
	plan: SwarmPlan,
	m: PlanMember,
	cwd: string,
	branch: string,
	noGit = false,
	root = cwd,
): Vars {
	const team = plan.members.filter((x) => x.role !== "monitor");
	const others = team.filter((x) => x.id !== m.id);
	const ofRole = (r: PlanMember["role"]) => team.filter((x) => x.role === r).map((x) => x.id);
	return {
		id: m.id,
		role: m.role,
		n: team.length,
		others: others.map((x) => `@${x.id} (${x.role})`).join(", "),
		goal: plan.goal,
		brief: m.brief,
		work_start: plan.scheduling
			? "Use list_tasks for ready work and approved mocks. Submit your handoff with complete_task."
			: `Claim before you build, ${noGit ? "save small working steps in your folder" : `land small commits on \`${branch}\``} often, and @mention @${ofRole("verifier")[0] ?? "coordinator"} with the ${noGit ? "files you saved" : "commit SHA"} when a piece is ready for checking.\n\nStart on your piece now; do not wait for teammates. If you need a teammate's part, stub it and say so on the board. ${noGit ? "Save" : "Land"} your first working piece as soon as you have one, then improve it.`,
		wake_start: plan.scheduling
			? "Read the board and list_tasks. Work on ready assignments only. Park with swarm_wait if blocked."
			: "Read the board first; if you have not posted yet, claim your piece in one line, then start on it in this same turn.",
		workspace:
			plan.checks?.length && m.role === "verifier"
				? "a private scratch area. Inspect only the pinned candidate path in each wake; never edit its inputs."
				: workspaceText(m, cwd, noGit, root, branch),
		branch,
		own_branch: m.workspace.branch ?? branch,
		example: others[0]?.id ?? m.id,
		coordinator: ofRole("coordinator")[0] ?? "coordinator",
		verifier: ofRole("verifier")[0] ?? "coordinator",
		workers: ofRole("worker")
			.map((id) => `@${id}`)
			.join(", "),
		finish: finishRule(
			ofRole("verifier")[0] ?? "coordinator",
			noGit ? undefined : branch,
			undefined,
			!!plan.checks?.length,
			!!plan.criteria,
			ofRole("reviewer")[0],
		),
		finish_now: finishNow(),
	};
}

/**
 * The coordinator's one rule for swarm_finish ({{finish}}). Without a time limit: once the verifier
 * has signed off (on a commit of the team branch; without git, on the workers' files as they are
 * now). With one, while more than the warning time is left the work is not done, so swarm_finish
 * is refused unless a stated blocker stops all useful work.
 */
export function finishRule(
	verifier: string,
	branch: string | undefined,
	timed?: { leftMs: number; warnMinutes: number },
	checked = false,
	structured = false,
	reviewer?: string,
): string {
	const verification = structured
		? `all required checks pass on current delivery and every mandatory criterion is verified by @${verifier} via report_acceptance with current evidence or explicitly waived by the user. Use list_acceptance; Bash, handoffs and posts are not evidence`
		: checked
			? `all required approved checks pass on current delivery and @${verifier} submits sufficient coverage via submit_verification (Bash and board posts are not evidence)`
			: branch
				? `@${verifier} has signed off on a commit of \`${branch}\`, saying which commit`
				: `@${verifier} has signed off on the workers' files as they are now`;
	const signed = reviewer
		? `${verification}. Also require independent approval from @${reviewer} on the current nomination with no open blockers. Use swarm_review_candidate when integrated delivery is ready and again after fixes or approved scope edits. Delegate ambiguous blockers; only reviewer rechecks resolve them. A waiver or post cannot substitute for approval`
		: verification;
	if (!timed) return `Call swarm_finish when ${signed}.`;
	return [
		`This run has a time budget: about ${minutesOf(timed.leftMs)} minutes remain.`,
		"While time remains the work is not done: keep improving the weakest results.",
		`Call swarm_finish only in the last ${timed.warnMinutes} minutes, when ${signed}; earlier calls are refused.`,
		"Only if a real blocker stops all useful work, call it earlier with blocker set to the reason, which goes on the board.",
	].join(" ");
}

/**
 * What the coordinator does on the verifier's sign-off ({{finish_now}}): finish, unless a timed run
 * is still before the window in which swarm_finish is accepted (the same check as finish()).
 */
export function finishNow(timed?: { leftMs: number; warnMinutes: number }): string {
	if (!timed || timed.leftMs <= timed.warnMinutes * 60_000) return "call swarm_finish now";
	return `do not call swarm_finish yet: hand out the next improvement or end your turn, and finish in the last ${timed.warnMinutes} minutes`;
}

const minutesOf = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/**
 * Posts the coordinator may make in one turn with no member posting in between: members read them
 * only once its turn ends, so the last one ends its turn.
 */
export const COORDINATOR_POSTS_PER_TURN = 5;
/** Refused swarm_finish calls in a row, with nothing posted or landed by members between them, that end the run. */
export const REFUSALS_WITHOUT_PROGRESS = 3;
/**
 * Wakes the controller sends, in a whole run, to get going again a run in which every member has
 * stopped after a refused swarm_finish. The next time it is stuck, the run ends.
 */
export const STUCK_WAKES = 2;

/** What swarm_finish returns when it is too early to finish. */
export interface FinishRefusal {
	refused: string;
	/**
	 * End the coordinator's turn: the same refusal came twice in one turn, so calling again cannot
	 * help until a member posts (which wakes the coordinator).
	 */
	endTurn?: boolean;
}

/** Something a finish still lacks, and the members who can do something about it. */
interface Unmet {
	text: string;
	who: MemberId[];
}

/** Why a no-git sign-off whose last command did not run on the workers' files does not count. */
const UNTESTED =
	"the workers' files were not all in its folder, unchanged, both before its last command started and after it ended, so that command did not run on them (copy them in one command, then run the checks in the next).";

/** "@a", "@a and @b", "@a, @b and @c". */
const names = (ids: MemberId[]): string => {
	const at = ids.map((id) => `@${id}`);
	return at.length > 1 ? `${at.slice(0, -1).join(", ")} and ${at.at(-1)}` : (at[0] ?? "");
};

/** What the coordinator's tool call returns once the run has ended because it could not go on. */
const stuckNote = (text: string) =>
	`${text}\n\nTell the user this in plain words, then end your turn. Do not call swarm tools again: the run is over.`;

/** A member's appended system prompt, from the SWARM.md team, board and role sections. */
export function memberPrompt(
	plan: SwarmPlan,
	m: PlanMember,
	cwd: string,
	prompts: SwarmPrompts,
	branch: string,
	noGit = false,
): string {
	return (
		memberSystemPrompt(noGit ? withoutGit(prompts) : prompts, m.role, promptVars(plan, m, cwd, branch, noGit)) +
		(plan.tasks ? `\n\n${taskGuideFor(plan)}\n${knowledgeGuide(m.role)}` : "") +
		(m.role === "worker" && hasFileAccess(plan) ? `\n\n${fileAccessGuide(false, noGit)}` : "")
	);
}

export class SwarmController implements SwarmSource {
	readonly runId: string;
	readonly runDir: string;
	readonly plan: SwarmPlan;
	readonly board: LocalBoard;
	private server: BoardServer;
	private members = new Map<MemberId, Member>();
	private queue: MemberId[] = [];
	private listeners = new Set<() => void>();
	private phase: SwarmSnapshot["phase"] = "planned";
	private startedAt: number;
	private stall: StallReport | undefined;
	private alerted = new Set<string>();
	private tracker?: ProgressTracker;
	private ordinal = 0;
	private episodes = new Map<string, { first: number; report?: StallReport; warned?: boolean }>();
	private legacy?: StallReport;
	private lastCoordinatorPost?: number;
	private lastActivity?: number;
	private postingTurn?: number;
	private failedLegacy?: string;
	private stalls: RunResults["stalls"] = [];
	private monitorTimer: NodeJS.Timeout | undefined;
	private monitorCheckedAt: number | undefined;
	private coordinatorBusy = false;
	private budgetNoticed = false;
	private escalations = new Map<string, { id: string; result: Promise<Escalation> }>();

	private commit: string | undefined;
	private root = "";
	private clock: () => number;
	private mono: () => number;
	private coordinatorUsage: Usage = ZERO;
	// The coordinator's usage once the run is over: set when it ends with the coordinator idle, or when
	// the coordinator turn in flight at the end settles. Nothing later is the run's.
	private coordinatorFinal: Usage | undefined;
	private coordinatorQueued = false;
	private coordinatorPosts = 0;
	private branchHead: string | undefined;
	private deadline: number | undefined;
	private earlyFinish: RunResults["earlyFinish"];
	private output: RunResults["output"];
	private checkout: RunResults["checkout"];
	/** The folder of the members' git wrapper (see gitWrapper), in a git repository. */
	private gitBin: string | undefined;
	/** The run's one shutdown, shared by every caller (swarm_finish, /swarm stop, the time limit). */
	private ended: Promise<RunResults> | undefined;
	/** A swarm_finish is being checked or has been accepted: a second call is refused. */
	private finishing = false;
	/** Counts the coordinator's turns, so a refusal repeated within one turn can end it. */
	private coordinatorTurn = 0;
	private lastRefusal: { turn: number; unmet: string } | undefined;
	/** Refused finishes in a row with the same members' progress (their last post and the team head). */
	private refusals = { progress: "", count: 0 };
	/** The coordinator's posts in its current turn since a member last posted. */
	private coordinatorStreak = { turn: -1, posts: 0, refused: 0 };
	/** The explanation, once the run has ended because it could not go on (see endStuck). */
	private stuckEnd: Promise<string> | undefined;
	private stuckDetails: RunResults["cannotGoOn"];
	/**
	 * In a git repository: the commit the verifier's checkout was at when it posted each of its
	 * results to the coordinator, by post number, and whether its last bash command ended there
	 * (`tested`). A sign-off counts for the commit it was tested on, not the one its text names.
	 */
	private checkedAt = new Map<number, { at?: string; tested: boolean }>();
	/**
	 * Subfolder mode: the verifier's sign-offs, by post number. Each records the workers' files when
	 * it was posted (`state`, and each file's fingerprint in `team`), why the verifier's folder did not
	 * hold them as they were (`gap`; undefined when it did), and whether every one of them was in its
	 * folder, unchanged, both just before its last bash command started and just after it ended
	 * (`tested`). It is the folder equivalent of a git sign-off's commit: it counts only for files the
	 * verifier's last command ran on. The verifier's own files (test output, notes) do not matter.
	 */
	private covered = new Map<number, { state: string; team: Map<string, string>; gap?: Unmet; tested: boolean }>();
	/** A finish was refused while members worked: tell the coordinator when they have all stopped. */
	private wakeWhenIdle = false;
	/**
	 * The last swarm_finish refused with no member at work: what it lacked and who can act on each,
	 * and the members' progress then. Cleared by a refusal while members work.
	 */
	private stuck: { progress: string; gaps: Unmet[] } | undefined;
	/** The wakes checkStuck has sent: whom, and the members' progress when it did. */
	private stuckWakes: { who: MemberId[]; progress: string }[] = [];
	private checkingStuck = false;
	private warned = false;
	private ending = false;
	private endingAt: number | undefined;
	private lastNudgeAt = 0;
	/** The SWARM.md layer every prompt and tool description comes from. */
	/** The SWARM.md prompts; without git, their `(no git)` variants (set by start). */
	prompts: SwarmPrompts;
	/**
	 * Subfolder mode: the folder is not in a git repository (or the plan asked for folders), so
	 * each member works in a folder of its own, with no team branch.
	 */
	private noGit = false;
	/** The team's shared branch: members land work on it, and it is what the run produces. */
	readonly branch: string;
	results: RunResults | undefined;
	private provider?: CandidateProvider;
	private verification?: Verification;
	private acceptance?: Acceptance;
	private tasks?: TaskRegistry;
	private dependencies?: DependencyChecks;
	private contractFeed?: ContractFeed;
	private contractCursor = 0;
	private contractIds = new Set<string>();
	private pendingEdits = new Map<string, string>();
	private pendingChecks = new Set<string>();
	private reruns: string[] = [];
	private ready: ReadyTask[] = [];
	private bypasses = new Map<string, number>();
	private scheduleOnly = new Set<string>();
	private briefed = new Set<string>();
	private scheduleStarted = false;
	private scheduleFailed = false;
	private reconciling = false;
	private nominationNotice?: string;
	private completeDelivery?: DeliveryRevision;
	private previewProvider?: CandidateProvider;
	private reports = new FileReports();
	private baselines = new Map<string, ManifestEntry[]>();
	private previewing = new Set<string>();
	private knowledge?: KnowledgeRegistry;
	private knowledgeNotificationFailures: number[] = [];
	private corrections?: CorrectionRegistry;
	private pendingRepairs = new Map<string, string>();
	private correctionOnly = new Set<string>();
	private postingCorrection = false;
	private issued = new Set<string>();
	private escalating = new Set<MemberId>();
	private finalTasks?: { summary: TaskSummary; snapshot: TaskSnapshot };
	private helpPosts = new Map<string, number>();
	private observed?: DeliveryRevision;
	private unavailable?: string;
	private observing?: Promise<void>;
	private lane?: JudgmentLane;
	private review?: Review;
	private nominating?: { scope: Scope; result: Promise<{ candidateId: string; duplicate: boolean; warning?: string }> };
	private judgment?: Judgment;
	private accepted?: Assessment;
	private finalFacts?: Pick<RunResults, "completion" | "verification" | "acceptance" | "review" | "corrections">;
	private closing = false;
	private startup?: Promise<void>;

	private get verifierId() {
		return this.plan.members.find((m) => m.role === "verifier")?.id ?? "verifier";
	}

	constructor(private opts: ControllerOptions) {
		if (opts.rules?.progress !== false) this.tracker = new ProgressTracker(opts.rules?.progress);
		this.clock = opts.clock ?? Date.now;
		this.mono = opts.monotonic ?? (() => performance.now());
		this.startedAt = this.clock();
		if (!/^[a-z0-9_-]+$/i.test(opts.plan.id)) throw new Error("Invalid plan id");
		this.runId = runIdFor(opts.plan, this.startedAt);
		this.runDir = join(opts.cwd, ".pi", "swarms", this.runId);
		this.prompts = opts.prompts ?? loadPrompts(opts.cwd);
		this.branch = `swarm/${this.runId}/main`;
		// Branches are unique to the run, so a new run never reuses an old base or a retained worktree.
		this.plan = structuredClone({
			...opts.plan,
			boardPath: `.pi/swarms/${this.runId}/`,
			members: opts.plan.members.map((m) =>
				m.workspace.kind === "worktree"
					? { ...m, workspace: { ...m.workspace, branch: `swarm/${this.runId}/${m.id}` } }
					: m,
			),
		});
		const roster = opts.plan.members.filter((m) => m.role !== "monitor").map((m) => m.id);
		if (!roster.includes("coordinator")) roster.unshift("coordinator");
		if (opts.plan.members.some((m) => m.role === "monitor")) roster.push("monitor");
		this.board = new LocalBoard(this.runDir, roster, this.clock, opts.policy.board ?? { wake: ["mention"] });
		this.server = new BoardServer(this.handle);
		this.board.subscribe((e) => this.onPost(e));
	}

	// ── SwarmSource ──────────────────────────────────────────────────────────

	private reviewSnapshot(): ReviewSummary | undefined {
		if (this.finalFacts?.review) return structuredClone(this.finalFacts.review);
		// Capture observes delivery before the verifier updates this.observed. Check the
		// nomination against the provider's in-memory epoch, never poll from the UI.
		const revision = this.review?.current?.revision;
		return this.review?.snapshot(
			revision && this.provider?.current(revision) ? revision : undefined,
			this.acceptance?.criteriaVersion,
		);
	}

	snapshot(): SwarmSnapshot {
		const now = this.clock();
		const plan = this.plan;
		const review = this.reviewSnapshot();
		const views: MemberView[] = plan.members.map((pm) => {
			const m = this.members.get(pm.id);
			const model = pm.role === "monitor" ? undefined : this.opts.gate.binding(m?.route ?? pm.role).view;
			const outstandingUsd = m ? this.outstanding(m) : this.opts.gate.outstanding;
			const base = {
				...(model
					? {
							model,
							outstandingUsd,
							costIncomplete:
								!model.priceKnown ||
								!!outstandingUsd ||
								m?.history.some((h) => !h.model.priceKnown || h.outstandingUsd > 0),
						}
					: {}),
				id: pm.id,
				role: pm.role,
				workspace: pm.workspace,
				brief: pm.brief,
				readCursor: this.board.cursors.get(pm.id) ?? 0,
				wakes: m?.wakes ?? 0,
				toolErrors: m?.toolErrors ?? 0,
				flagged: this.stall?.member === pm.id,
				lastPost: m?.lastPost ?? this.lastPostBy(pm.id)?.seq,
				lastPostAt: m?.lastPostAt ?? this.lastPostBy(pm.id)?.ts,
			};
			if (pm.role === "coordinator") {
				return {
					...base,
					state: this.coordinatorBusy ? "working" : "waiting",
					activity: this.coordinatorBusy ? "this session · working" : "this session · parked until you or an @mention",
					usage: this.coordinator(),
					contextTokens: 0,
				};
			}
			if (pm.role === "monitor") {
				return {
					...base,
					state: "rules",
					activity: `rule-based · 0 model calls · checks every ${Math.round((this.opts.monitorIntervalMs ?? 30_000) / 1000)} s`,
					usage: ZERO,
					contextTokens: 0,
				};
			}
			return {
				...base,
				state: m?.state ?? "starting",
				activity: m?.activity ?? "starting",
				usage: m?.usage ?? ZERO,
				contextTokens: m?.contextTokens ?? 0,
			};
		});
		const facts = this.tasks && !this.finalTasks ? this.taskFacts() : undefined;
		const tasks = this.finalTasks ? structuredClone(this.finalTasks.snapshot) : facts && this.tasks?.snapshot(facts);
		const acceptance = this.finalFacts?.acceptance
			? structuredClone(this.finalFacts.acceptance)
			: (facts?.acceptance ?? this.acceptance?.snapshot(this.verification, this.observed, this.unavailable));
		return {
			plan,
			phase: this.phase,
			startedAt: this.startedAt,
			now,
			members: views,
			...(tasks ? { tasks } : {}),
			...(acceptance ? { acceptance } : {}),
			...(review ? { review } : {}),
			posts: [...this.board.entries],
			...(this.stall ? { stall: this.triage(structuredClone(this.stall)) } : {}),
			...(this.monitorCheckedAt ? { monitorCheckedAt: this.monitorCheckedAt } : {}),
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}

	private lastPostBy(id: MemberId): BoardEntry | undefined {
		for (let i = this.board.entries.length - 1; i >= 0; i--) {
			if (this.board.entries[i]?.from === id) return this.board.entries[i];
		}
		return undefined;
	}

	/**
	 * Why the verifier's reports do not sign off on `head`, or undefined when one does: a sign-off
	 * names that commit and was posted while the verifier's checkout was at it (recorded on posting).
	 */
	private async signOffGap(verifier: MemberId, reports: BoardEntry[], head: string): Promise<string | undefined> {
		for (const e of reports.slice(-20).reverse()) {
			const rec = this.checkedAt.get(e.seq);
			if (rec?.at === head && rec.tested && (await this.namesCommit([e], head))) return undefined;
		}
		const sha = head.slice(0, 7);
		const missing = `@${verifier} has not signed off on the last commit of \`${this.branch}\` (${sha})`;
		const last = reports.at(-1);
		if (!last)
			return `${missing}: a sign-off is a post to @coordinator with kind result that names ${sha}, made while its checkout is at ${sha} (each wake moves it there).`;
		const rec = this.checkedAt.get(last.seq);
		if (rec?.at !== head)
			return `${missing}: its last sign-off (#${last.seq}) was posted with its checkout at ${rec?.at?.slice(0, 7) ?? "no commit"}, so it covers that commit, not ${sha}. @mention it to check ${sha}: each wake moves its checkout there.`;
		if (!rec.tested)
			return `${missing}: its last sign-off (#${last.seq}) was posted at ${sha}, but none of its commands ran there after its checkout moved to it, so ${sha} was not tested. @mention it to run the tests at ${sha}.`;
		return `${missing}: its last sign-off (#${last.seq}) was made at ${sha} but must name that commit.`;
	}

	/** Whether any of these posts names `commit` (a SHA or a prefix of 7 or more hex digits of it). */
	private async namesCommit(posts: BoardEntry[], commit: string): Promise<boolean> {
		for (const e of posts.slice(-20).reverse()) {
			for (const sha of new Set(e.text.match(/\b[0-9a-f]{7,40}\b/gi) ?? [])) {
				const named = await git(this.root, "rev-parse", "--verify", "-q", `${sha}^{commit}`).catch(() => undefined);
				if (named === commit) return true;
			}
		}
		return false;
	}

	/** The content of the workers' folders, as one hash, in subfolder mode. */
	private workersState(): string {
		return folderState(this.plan.members.filter((m) => m.role === "worker").map((m) => this.folderOf(m.id)));
	}

	/**
	 * Subfolder mode: why the verifier's folder does not hold the workers' files as they are now, or
	 * undefined when it does. Each worker file must be in it at the same path with the same content
	 * (the verifier's own extra files do not matter). Two workers with different files at one path
	 * cannot both be covered: the run would deliver both, so the coordinator must settle which counts.
	 */
	private coverage(verifier: MemberId, team = this.teamFiles()): Unmet | undefined {
		const clip = (xs: string[]) =>
			xs.length > 4 ? `${xs.slice(0, 4).join(", ")} and ${xs.length - 4} more` : xs.join(", ");
		const conflicts = [...team].filter(([, versions]) => versions.size > 1);
		if (conflicts.length)
			return {
				text: `${conflicts
					.slice(0, 3)
					.map(([rel, versions]) => `${names([...versions.values()].flat())} have different versions of ${rel}`)
					.join(
						"; ",
					)}, so the run would deliver more than one. The worker who does not own the file deletes its copy, then @${verifier} copies the files again and checks them.`,
				who: ["coordinator"],
			};
		const mine = folderFiles(this.folderOf(verifier));
		const missing: string[] = [];
		const differ: string[] = [];
		for (const [rel, versions] of team) {
			const [hash, owners] = [...versions][0]!;
			const at = `${rel} (@${owners[0]}'s)`;
			if (!mine.has(rel)) missing.push(at);
			else if (mine.get(rel) !== hash) differ.push(at);
		}
		if (!missing.length && !differ.length) return undefined;
		const what = [
			differ.length ? `${clip(differ)} ${differ.length === 1 ? "is" : "are"} not the same in its folder` : "",
			missing.length ? `${clip(missing)} ${missing.length === 1 ? "is" : "are"} not in its folder` : "",
		]
			.filter(Boolean)
			.join(", and ");
		return {
			text: `@${verifier} did not check the workers' files as they are: ${what}. It copies each worker's folder into its own unchanged (cp -r <their folder>/. .), runs the checks there, then signs off again.`,
			who: [verifier],
		};
	}

	/** Subfolder mode: the workers' files, by path, with each version's fingerprint and its owners. */
	private teamFiles(): Map<string, Map<string, MemberId[]>> {
		const team = new Map<string, Map<string, MemberId[]>>();
		for (const w of this.plan.members.filter((m) => m.role === "worker")) {
			for (const [rel, hash] of folderFiles(this.folderOf(w.id))) {
				const versions = team.get(rel) ?? new Map<string, MemberId[]>();
				versions.set(hash, [...(versions.get(hash) ?? []), w.id]);
				team.set(rel, versions);
			}
		}
		return team;
	}

	/**
	 * Subfolder mode: why no sign-off of the verifier's covers the workers' files as they are now, or
	 * undefined when one does (see `covered`).
	 */
	private coverageGap(verifier: MemberId, reports: BoardEntry[]): Unmet | undefined {
		const state = this.workersState();
		for (const e of reports.slice(-20).reverse()) {
			const r = this.covered.get(e.seq);
			if (r && !r.gap && r.tested && r.state === state) return undefined;
		}
		const v = [verifier];
		const last = reports.at(-1);
		const r = last && this.covered.get(last.seq);
		if (!last || !r)
			return { text: `@${verifier} has not signed off (a post to @coordinator with kind result).`, who: v };
		if (r.state !== state)
			return { text: `Files in the workers' folders changed after @${verifier}'s sign-off (#${last.seq}).`, who: v };
		if (r.gap) return { text: `@${verifier}'s sign-off (#${last.seq}) does not count: ${r.gap.text}`, who: r.gap.who };
		return {
			text: `@${verifier}'s sign-off (#${last.seq}) does not count: ${UNTESTED} @mention it to run the checks again and sign off.`,
			who: v,
		};
	}

	/** A member's own folder in subfolder mode. */
	private folderOf(id: MemberId): string {
		return join(this.runDir, "folders", id);
	}

	/**
	 * Subfolder mode, at the end of the run: copy each member's folder into
	 * swarm-output/<run>/<member>/ in the project, never overwriting a file that is there.
	 */
	private collectOutputs(): NonNullable<RunResults["output"]> {
		const dir = join(this.opts.cwd, "swarm-output", this.runId);
		const all: Collected = { copied: [], skipped: [], failed: [] };
		for (const m of this.plan.members.filter((entry) => entry.role === "worker" || entry.role === "verifier")) {
			let got: Collected;
			try {
				got = collectFolder(this.folderOf(m.id), join(dir, m.id), this.opts.cwd, !!this.verification);
			} catch (err) {
				all.failed.push({ path: m.id, error: (err as Error).message });
				continue;
			}
			all.copied.push(...got.copied.map((f) => join(m.id, f)));
			all.skipped.push(...got.skipped.map((f) => join(m.id, f)));
			all.failed.push(...got.failed.map((f) => ({ ...f, path: join(m.id, f.path) })));
		}
		return {
			dir,
			copied: all.copied,
			skipped: all.skipped,
			...(all.failed.length
				? { error: `could not copy ${all.failed.map((f) => `${f.path} (${f.error})`).join(", ")}` }
				: {}),
		};
	}

	// ── Start ────────────────────────────────────────────────────────────────

	/** Create worktrees, spawn every member, post the briefs. A partial failure tears everything down. */
	async start(): Promise<void> {
		if (this.startup || this.closing) throw new Error("Swarm already started or stopped");
		const plan = this.plan;
		const approved = preflight(plan);
		if (!this.opts.gate || this.opts.policy.budgetUsd !== this.opts.gate.budget.capUsd)
			throw new Error("Missing or stale swarm model approval");
		this.opts.gate.claim(plan);
		Object.defineProperty(plan, "scheduling", { value: approved.scheduling, writable: false, configurable: false });
		if (approved.scheduling) this.dependencies = new DependencyChecks(approved.tasks!);
		if (approved.checks?.length)
			Object.defineProperty(plan, "checks", { value: approved.checks, writable: false, configurable: false });
		if (approved.corrections) {
			Object.defineProperty(plan, "corrections", { value: true, writable: false, configurable: false });
			this.corrections = new CorrectionRegistry(this.runDir);
		}
		if (approved.criteria) {
			Object.defineProperty(plan, "criteria", { value: approved.criteria, writable: false, configurable: false });
			this.acceptance = new Acceptance(this.runDir, plan);
		}
		if (approved.tasks) {
			Object.defineProperty(plan, "tasks", { value: approved.tasks, writable: false, configurable: false });
			this.tasks = new TaskRegistry(
				this.runDir,
				plan,
				(id) => {
					const m = this.members.get(id);
					return (
						id === "coordinator" ||
						!!(
							m?.child &&
							!m.stopping &&
							!m.child.exited &&
							m.state !== "starting" &&
							m.state !== "killed" &&
							m.state !== "stopped"
						)
					);
				},
				this.clock,
			);
			this.knowledge = new KnowledgeRegistry(this.runDir, this.board, this.tasks, plan, this.clock);
		}
		const reviewer = plan.members.find((m) => m.role === "reviewer");
		if (reviewer) this.review = new Review(reviewer.id, this.verifierId, this.runDir);
		try {
			this.tasks?.initialize();
			this.acceptance?.initialize();
			this.startup = this.startMembers(plan);
			await this.startup;
		} catch (err) {
			this.notice(`Start failed: ${(err as Error).message}`);
			await this.shutdown("failed", (err as Error).message);
			throw err;
		}
	}

	private async startMembers(plan: SwarmPlan) {
		const root = await repoRoot(this.opts.cwd);
		if (this.closing) throw new Error("Swarm stopped during startup");
		if (plan.checks?.length && !!root === !!plan.noGit)
			throw new Error("Checked workspace changed; approve a fresh plan");
		this.root = root ?? this.opts.cwd;
		const folders = plan.members.some((m) => m.workspace.kind === "folder");
		this.commit = root
			? await git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}").catch(() => undefined)
			: undefined;
		// A repository with no commits yet: branch from a snapshot of the working tree instead. Only
		// run files are left out: a project's own .pi/ (SWARM.md, settings) is in the snapshot, as it
		// is in HEAD once committed. The user's checkout has no history to land work on, so buildPlan
		// gave shared members worktrees.
		if (root && !this.commit && !folders) {
			if (plan.members.some((m) => m.workspace.kind === "shared"))
				throw new Error("A shared checkout needs a commit to land on; give each editing member a worktree");
			this.commit = await snapshotCommit(root, join(this.runDir, "base.index"), [
				"**/.pi/swarms/**",
				"**/swarm-output/**",
			]);
		}
		if (!this.commit && plan.members.some((m) => m.workspace.kind === "worktree"))
			throw new Error("Worktrees need a git repository; run /swarm inside one or use a shared checkout");
		// Outside a repository there is no team branch: members work in folders of their own
		// (buildPlan gave them "folder" workspaces).
		this.noGit = !this.commit || folders;
		if (this.noGit) this.prompts = withoutGit(this.prompts);
		const trackDelivery =
			this.tasks && (this.noGit || plan.members.every((m) => m.role !== "worker" || m.workspace.kind === "worktree"));
		if (plan.checks?.length || trackDelivery) {
			const workers = plan.members.filter((m) => m.role === "worker").map((m) => m.id);
			this.provider = new CandidateProvider(
				this.noGit
					? { folders: join(this.runDir, "folders"), workers }
					: { git: this.root, branch: this.branch, base: this.commit!, workers },
				this.runDir,
			);
		}
		if (hasFileAccess(plan) && this.provider && this.noGit)
			this.previewProvider = new CandidateProvider(this.provider.source, this.runDir);
		if (plan.checks?.length && this.provider) {
			const warn = (s: string) => this.opts.onNotice?.(s);
			this.verification = new Verification(this.runDir, this.runId, this.provider, plan.checks, warn);
			this.lane = new JudgmentLane(this.provider, join(this.runDir, "scratch", this.verifierId), warn);
			const sections = { ...this.prompts.sections };
			sections["role: verifier"] = sections[this.acceptance ? "acceptance: verifier" : "evidence: verifier"];
			sections["wake: coordinator"] = sections[this.acceptance ? "acceptance: coordinator" : "evidence: coordinator"];
			this.prompts = { ...this.prompts, sections };
		}
		if (this.closing) throw new Error("Swarm stopped during startup");
		if (root && this.commit) await git(root, "branch", this.branch, this.commit);
		if (this.opts.policy.timeLimitMinutes) this.deadline = this.mono() + this.opts.policy.timeLimitMinutes * 60_000;
		// Keep run files (board, sessions, worktrees) out of the user's git status.
		const ignore = join(this.opts.cwd, ".pi", "swarms", ".gitignore");
		if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
		if (root) {
			this.gitBin = gitWrapper(this.runDir);
			// The user's checkout as the run found it, to tell them at the end if anything moved it.
			const before = await checkoutState(root, `refs/heads/swarm/${this.runId}/`).catch(() => undefined);
			if (before) this.checkout = { root, before, changes: [] };
		}
		this.board.writeJson("plan.json", {
			runId: this.runId,
			...plan,
			commit: this.commit,
			branch: this.branch,
			policy: this.opts.policy,
			prompts: { sources: this.prompts.sources, hash: this.prompts.hash },
		});
		writeFileSync(join(this.runDir, "tools.json"), JSON.stringify(this.prompts.tools));
		const socket = await this.server.listen();

		const spawned: Member[] = [];
		for (const pm of plan.members.filter(isSpawnedRole)) {
			if (this.closing) throw new Error("Swarm stopped during startup");
			let cwd = this.root;
			let worktree: Worktree | undefined;
			if (pm.role === "reviewer") {
				cwd = join(this.runDir, "scratch", pm.id);
			} else if (pm.workspace.kind === "worktree") {
				worktree = await addWorktree(this.root, this.runDir, pm.id, pm.workspace.branch!, this.commit!);
				cwd = worktree.path;
			} else if (pm.workspace.kind === "folder") {
				cwd = this.folderOf(pm.id);
				mkdirSync(cwd, { recursive: true });
			} else if (pm.workspace.kind === "readonly") {
				// A checkout of its own, never the user's; with nothing to check out, a folder of its own.
				if (this.verification && pm.role === "verifier") {
					cwd = join(this.runDir, "scratch", pm.id);
				} else if (this.commit) {
					worktree = await addScratchWorktree(this.root, this.runDir, pm.id, this.commit);
					cwd = worktree.path;
				} else {
					cwd = this.folderOf(pm.id);
					mkdirSync(cwd, { recursive: true });
				}
			}
			const m: Member = {
				route: pm.role as RouteKey,
				history: [],
				reason: "initial",
				account: requests(),
				plan: pm,
				state: "starting",
				activity: "starting",
				cwd,
				worktree,
				sessionDir: join(this.runDir, "sessions", pm.id),
				generation: 1,
				queued: false,
				turnActive: false,
				stopping: false,
				usage: ZERO,
				baseUsage: ZERO,
				contextTokens: 0,
				wakes: 0,
				turns: 0,
				toolErrors: 0,
				failedCalls: [],
				lastProgressAt: this.clock(),
				recent: [],
				cursorAtTurn: 0,
				posts: 0,
				reads: 0,
			};
			this.members.set(pm.id, m);
			spawned.push(m);
		}
		const results = await Promise.allSettled(spawned.map((m) => this.spawnChild(m, socket)));
		const failed = results
			.map((r, i) => ({ r, m: spawned[i]! }))
			.filter((x) => x.r.status === "rejected")
			.map((x) => `@${x.m.plan.id}: ${(x.r as PromiseRejectedResult).reason?.message ?? x.r}`);
		if (failed.length) throw new Error(`Could not start ${failed.join("; ")}`);
		if (this.closing) throw new Error("Swarm stopped during startup");
		// Queue the full roster before testing whether any initial wake is affordable.
		this.writeMembers();
		for (const pm of plan.members.filter(isSpawnedRole)) {
			if (plan.scheduling)
				this.board.postSync("system", { kind: "brief", to: [], text: `@${pm.id} · ${pm.brief}` }, { explicit: true });
			else this.board.postSync("coordinator", { to: [pm.id], kind: "brief", text: pm.brief });
		}
		this.phase = "running";
		this.pump();
		const trees = spawned.filter((m) => m.worktree).map((m) => m.worktree!.branch);
		this.board.postSync(
			"system",
			{
				kind: "system",
				text: `started ${spawned.length} members on ${this.rosterModels()} · ${trees.length ? `worktrees ${trees.join(", ")}` : this.noGit ? `no git repo: members work in their own subfolders of ${join(this.runDir, "folders")}` : "shared checkout"}`,
			},
			plan.scheduling ? { explicit: true } : undefined,
		);
		this.reconcileSchedule();
		const every = this.opts.monitorIntervalMs ?? 30_000;
		this.monitorTimer = setInterval(() => this.runMonitor(), every);
		this.monitorTimer.unref?.();
		this.emit();
	}

	/**
	 * A member with a worktree of its own has git pinned to it: GIT_DIR and GIT_WORK_TREE name its
	 * worktree, so a git command run from anywhere (after a cd, or by a script) acts on the member's
	 * checkout and never on the user's. The member's guardrail gets the run's branch names.
	 */
	private gitPin(m: Member, scratch: string): NodeJS.ProcessEnv {
		const wt = m.worktree;
		if (!wt?.gitDir) return {};
		const path = this.opts.env?.PATH ?? process.env.PATH;
		const real = findGit(path);
		if (real && this.gitBin && hasFileAccess(this.plan) && m.plan.role === "worker" && !wt.scratch)
			m.previewCapability = randomBytes(32).toString("hex");
		// Inside a repository nested in the worktree or scratch folder (a submodule, a test's own
		// repository), the wrapper lifts the pin so git finds that repository.
		const wrapper =
			real && this.gitBin
				? {
						PATH: [this.gitBin, path].filter(Boolean).join(delimiter),
						PI_SWARM_GIT: real,
						...(m.previewCapability
							? {
									PI_SWARM_PREVIEW_CAPABILITY: m.previewCapability,
									PI_SWARM_PREVIEW_NODE: process.execPath,
									PI_SWARM_PREVIEW_CLIENT: fileURLToPath(new URL("./push-preview.mjs", import.meta.url)),
								}
							: {}),
						PI_SWARM_GIT_DIR: wt.gitDir,
						PI_SWARM_WORKTREE: realpathSync(wt.path),
						PI_SWARM_SCRATCH_DIR: realpathSync(scratch),
					}
				: {};
		return {
			...wrapper,
			GIT_DIR: wt.gitDir,
			GIT_WORK_TREE: wt.path,
			PI_SWARM_REFS: `swarm/${this.runId}/`,
			PI_SWARM_OWN_BRANCH: wt.branch,
			PI_SWARM_TEAM_BRANCH: this.branch,
			// Every member's own branch: only its owner may check it out, reset or delete it.
			PI_SWARM_BRANCHES: this.plan.members
				.flatMap((x) => (x.workspace.kind === "worktree" && x.workspace.branch ? [x.workspace.branch] : []))
				.join(" "),
		};
	}

	private async spawnChild(m: Member, socket: string): Promise<void> {
		if (this.closing || m.stopping) throw new Error("Member start superseded");
		const plan = this.plan;
		const binding = this.opts.gate.binding(m.route);
		const guard = `swarm-${randomBytes(16).toString("hex")}`;
		const pi = typeof this.opts.pi === "function" ? this.opts.pi(m.plan) : this.opts.pi;
		const args = [
			...pi.args,
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"-e",
			this.opts.memberExtension,
			"--provider",
			binding.view.provider,
			"--model",
			fullModelId(binding.view),
			"--session-dir",
			m.sessionDir,
			"--append-system-prompt",
			// {{finish}} is the run's live rule, timed or not, in every section the controller renders.
			memberSystemPrompt(this.prompts, m.plan.role, {
				...promptVars(plan, m.plan, m.cwd, this.branch, this.noGit, this.root),
				...this.finishVars(),
			}) +
				this.verificationBrief(m) +
				this.correctionGuide(m) +
				(this.tasks ? `\n\n${taskGuideFor(plan)}\n${knowledgeGuide(m.plan.role)}` : "") +
				(m.plan.role === "worker" && hasFileAccess(plan) ? `\n\n${fileAccessGuide(false, this.noGit)}` : ""),
			// Read-only members cannot edit files; their commands run in a scratch checkout.
			...(m.plan.role === "reviewer"
				? ["--no-builtin-tools", "--no-mcp", "--no-context-files"]
				: m.plan.workspace.kind === "readonly" || (this.verification && m.plan.role === "verifier")
					? ["--exclude-tools", READONLY_EXCLUDED.join(",")]
					: []),
		];
		const gen = m.generation;
		m.capability = randomBytes(32).toString("hex");
		const scratch = join(this.runDir, "scratch", m.plan.id);
		mkdirSync(scratch, { recursive: true });
		const child = new RpcChild({
			command: pi.command,
			args,
			cwd: m.cwd,
			env: {
				...process.env,
				...this.opts.env,
				PI_SWARM_SOCKET: socket,
				PI_SWARM_MEMBER: m.plan.id,
				PI_SWARM_CAPABILITY: m.capability,
				PI_SWARM_PREVIEW_CAPABILITY: undefined,
				PI_SWARM_PREVIEW_NODE: undefined,
				PI_SWARM_PREVIEW_CLIENT: undefined,
				PI_SWARM_KNOWLEDGE_ROLE: this.tasks ? m.plan.role : undefined,
				PI_SWARM_CORRECTIONS: this.corrections ? "1" : undefined,
				PI_SWARM_MODEL_GUARD: guard,
				PI_SWARM_MODEL_FINGERPRINT: binding.fingerprint,
				PI_SWARM_TASKS: this.tasks ? "1" : undefined,
				PI_SWARM_FILE_ACCESS: hasFileAccess(plan) && m.plan.role === "worker" ? "1" : undefined,
				PI_SWARM_VERIFICATION:
					this.verification && m.plan.role === "verifier" ? (this.acceptance ? "criteria" : "standalone") : undefined,
				PI_SWARM_ACCEPTANCE: this.acceptance && m.plan.role !== "reviewer" ? "1" : undefined,
				PI_SWARM_REVIEWER: m.plan.role === "reviewer" ? "1" : undefined,
				PI_SWARM_TOOLS: join(this.runDir, "tools.json"),
				// A private temp folder: the member may write there and nowhere else outside its workspace.
				PI_SWARM_SCRATCH: scratch,
				TMPDIR: scratch,
				TMP: scratch,
				TEMP: scratch,
				...this.gitPin(m, scratch),
				...(this.verification && m.plan.role === "verifier"
					? {
							GIT_DIR: undefined,
							GIT_INDEX_FILE: undefined,
							GIT_WORK_TREE: undefined,
							GIT_COMMON_DIR: undefined,
							GIT_CEILING_DIRECTORIES: realpathSync(this.runDir),
						}
					: {}),
				// A verifier's sign-off counts only where its last command ran: it reports that commit.
				PI_SWARM_REPORT_HEAD: !this.verification && m.plan.role === "verifier" && !this.noGit ? "1" : undefined,
				// Without git, the state of its own folder there: a sign-off counts only for files it ran on.
				PI_SWARM_REPORT_FOLDER: !this.verification && m.plan.role === "verifier" && this.noGit ? "1" : undefined,
			},
			onEvent: (e) => {
				if (m.generation === gen && m.child === child && !child.exited) this.onEvent(m, e);
			},
			onExit: (code, stderr) => {
				if (m.generation !== gen || m.child !== child) return;
				const wasStopping = m.stopping;
				this.revoke(m);
				m.turnActive = false;
				m.state = wasStopping ? "stopped" : "killed";
				m.activity = wasStopping
					? "stopped"
					: `exited (${code ?? "signal"}) ${stderr.split("\n").filter(Boolean).at(-1) ?? ""}`;
				if (!wasStopping && this.live() && this.review && m.plan.role === "reviewer") {
					this.review.unavailable = m.activity;
					this.skipDiagnosis("Reviewer exited");
					this.notice(`@${m.plan.id} exited unexpectedly: ${m.activity}. Replace via triage if review is unfinished.`, [
						"coordinator",
					]);
				} else if (!wasStopping && this.live()) {
					this.board.postSync("system", { kind: "system", text: `@${m.plan.id} exited unexpectedly: ${m.activity}` });
				}
				if (this.live()) this.reconcileSchedule();
				this.pump();
				this.emit();
			},
		});
		m.child = child;
		child.start();
		// A cheap command proves the child is up and its extension loaded.
		try {
			const initial = (await child.state()).model;
			if (!initial || physicalFingerprint(initial) !== physicalFingerprint(binding.physical))
				throw new Error("Child physical model differs from approval");
			await child.select({ provider: initial.provider, id: guard });
			const selected = (await child.state()).model;
			if (selected?.api !== "pi-virtual" || selected.id !== guard || selected.provider !== initial.provider)
				throw new Error("Missing child model guard");
			if (this.ended || m.stopping || child.exited || gen !== m.generation) throw new Error("Member start superseded");
		} catch (err) {
			this.revoke(m);
			await child.stop(2000);
			throw err;
		}
		m.state = "waiting";
		m.activity = "ready";
	}

	// ── Board traffic ────────────────────────────────────────────────────────

	/** Controller-authored projections only. Neither notes nor channel/thread rules can expand a wake. */
	private notice(text: string, to: string[] = [], subject?: string): string | undefined {
		try {
			this.board.postSync("system", { kind: "system", text: text.slice(0, 2000), to }, { explicit: true });
		} catch {
			const warning = `Saved; board notification failed${subject ? ` for ${subject}` : ""}`;
			this.opts.onNotice?.(warning);
			return warning;
		}
	}

	private live(): boolean {
		return !this.closing && !this.ended && !this.stuckEnd && (this.phase === "running" || this.phase === "stalled");
	}

	/** Capture at admission. Call again in the synchronous commit section after any observation. */
	private fence(
		m: Member,
		capability?: string,
		credential: "capability" | "previewCapability" = "capability",
	): () => void {
		const generation = m.generation;
		const turn = m.admitted;
		const guard = () => {
			if (
				!this.live() ||
				!capability ||
				m[credential] !== capability ||
				generation !== m.generation ||
				!turn ||
				m.admitted !== turn ||
				!m.turnActive ||
				m.stopping ||
				m.child?.exited
			)
				throw new Error("Unauthorized or expired member turn");
		};
		guard();
		return guard;
	}

	private isLane(m: Member) {
		return !!this.review && (m.plan.role === "reviewer" || m.plan.role === "verifier");
	}

	private invalidateReview(reason: string, notify = true) {
		const text = this.review?.invalidate(reason);
		if (!text) return;
		for (const m of this.members.values()) {
			if (!this.isLane(m)) continue;
			this.queue = this.queue.filter((id) => id !== m.plan.id);
			this.scheduleOnly.delete(m.plan.id);
			this.bypasses.delete(m.plan.id);
			m.queued = false;
			const prompted = m.admitted;
			this.cancelMember(m, reason);
			if (prompted && m.child) void bounded(m.child.abort(), 1500).catch(() => {});
		}
		if (notify && this.live()) this.notice(text, ["coordinator"]);
		return text;
	}

	private reconcileReview() {
		const n = this.review?.current;
		if (
			n &&
			this.live() &&
			(!this.provider?.current(n.revision) || n.criteriaVersion !== this.acceptance?.criteriaVersion)
		)
			this.invalidateReview("Delivery or criteria changed");
	}

	private assertBound(m: Member) {
		const a = m.bound;
		if (!a || this.review?.assigned(m.plan.id) !== a || a.generation !== m.generation || !this.live())
			throw new Error("Expired or missing review assignment");
		const n = this.review.current!;
		if (n.criteriaVersion !== this.acceptance?.criteriaVersion || !this.provider?.current(n.revision))
			throw new Error("Stale review candidate");
		return n;
	}

	/** Coordinator-only tool, deliberately no revision, command or path input. */
	async reviewCandidate(signal?: AbortSignal) {
		const review = this.review,
			provider = this.provider,
			a = this.acceptance;
		if (!review || !a || !provider || !this.live() || this.finishing) throw new Error("No active review-enabled swarm");
		signal?.throwIfAborted();
		if (this.nominating) return this.nominating.result;
		const version = a.criteriaVersion;
		const scope = new Scope(30000, () => {
			if (!this.live() || this.finishing || a.criteriaVersion !== version) throw new Error("Nomination superseded");
		});
		const cancel = () => scope.cancel("Nomination cancelled");
		signal?.addEventListener("abort", cancel, { once: true });
		const result = review
			.capture(
				provider,
				scope,
				version,
				a.definitions,
				(id) => this.members.get(id)!.generation,
				() => this.invalidateReview("Superseded by fresh nomination", false),
			)
			.then((r) => {
				if (r.duplicate || !this.live() || review.current?.candidateId !== r.candidateId) return r;
				this.milestone([review.reviewer, review.verifier], "review assignment");
				const warning = this.notice(
					`${r.candidateId} nominated at ${review.current.revision.token} · criteria v${version} for independent review and verification`,
				);
				this.wake(review.reviewer);
				this.reconcileSchedule();
				this.wake(review.verifier);
				return { ...r, warning };
			})
			.catch((err: Error) => {
				if (this.live()) {
					this.reconcileReview();
					review.failure = err.message;
					this.notice(`Review nomination incomplete: ${err.message}`);
				}
				throw err;
			})
			.finally(() => {
				signal?.removeEventListener("abort", cancel);
				if (scope.unsafe) provider.unsafe = true;
				scope.close();
				this.nominating = undefined;
			});
		this.nominating = { scope, result };
		return result;
	}

	/** Refresh independently of board cursors. Rendering a snapshot never initiates I/O. */
	private refreshAcceptance(): Promise<void> {
		if (!this.acceptance || !this.provider || !this.live()) return Promise.resolve();
		this.observing ??= this.provider
			.observe()
			.then(
				(source) => {
					if (this.live()) this.observed = source.revision;
				},
				(err: Error) => {
					if (this.live()) {
						this.observed = undefined;
						this.unavailable = err.message;
					}
				},
			)
			.finally(() => {
				this.observing = undefined;
				this.reconcileReview();
				if (this.live()) this.emit();
			});
		return this.observing;
	}

	async listAcceptance(): Promise<AcceptanceSnapshot> {
		await this.refreshAcceptance();
		if (!this.live() || !this.acceptance) throw new Error("No running structured swarm");
		return this.acceptance.snapshot(this.verification, this.observed, this.unavailable);
	}

	/** Only the parent interactive confirmation calls this; never a board operation. */
	amendAcceptance(change: Amendment): string {
		if (change.runId !== this.runId || !this.live() || this.ending || !this.acceptance || !this.verification)
			throw new Error("Swarm changed or ending");
		const event = this.acceptance.amend(this.verification, change);
		if (!event) return "Criteria unchanged";
		if (event.scope) {
			const ids = event.scope.affected.map((a) => a.criterionId);
			this.milestone(this.scopedMembers(ids), "approved scope changed");
		}
		this.refreshCorrections(this.observed);
		const recipients = new Set(event.recipients);
		let warning: string | undefined;
		let stale: string | undefined;
		if (event.scope) {
			this.nominating?.scope.cancel("Approved scope changed");
			stale = this.invalidateReview("Approved scope changed", false);
			if (this.review) recipients.add("coordinator");
			try {
				for (const id of this.opts.onScopeChange?.(event.scope) ?? []) recipients.add(id);
			} catch {
				warning = "Saved; scope notification failed";
				this.opts.onNotice?.(warning);
			}
		}
		if (event.scope && this.tasks) {
			const linked = this.tasks.linked(event.scope.affected.map((a) => a.criterionId));
			for (const { owner } of linked) if (owner) recipients.add(owner);
			const projection = this.syncTasks();
			if (projection) event.text += ` ${projection}`;
		}
		if (!event.scope) this.reconcileSchedule();
		const boardWarning = this.notice(stale ? `${stale} ${event.text}` : event.text, [...recipients]);
		this.emit();
		return boardWarning ?? warning ?? event.text;
	}

	private async reviewOperation(
		m: Member,
		req: Extract<Operation, { op: "read_review_candidate" | "cancel_review_read" | "submit_review" }>,
		guard: () => void,
	): Promise<BoardReply> {
		const review = this.review;
		if (!review || !this.provider || m.plan.role !== "reviewer" || !m.bound) throw new Error("Assigned reviewer only");
		const a = m.bound;
		if (req.op === "cancel_review_read") {
			const cancelled = m.reading?.nonce === req.nonce;
			if (cancelled) m.reading!.scope.cancel("Review read aborted");
			return { data: { cancelled } };
		}
		if (m.reading) throw new Error("Another review operation is in progress");
		if (req.candidateId !== a.candidateId || req.assignmentId !== a.assignmentId)
			throw new Error("Wrong candidate or assignment");
		const scope = new Scope(10000, guard);
		m.reading = { scope, nonce: req.op === "read_review_candidate" ? req.nonce : "" };
		try {
			if (req.op === "read_review_candidate") {
				const data = await review.read(a, req, this.plan.goal, this.provider, scope);
				guard();
				const diagnoses = this.diagnoses();
				if (diagnoses.length && review.discussion && !review.terminal)
					return { data: { ...data, diagnoses, instructions: "Use diagnose_correction before submit_review" } };
				return { data };
			}
			const source = await this.provider.ready(scope, this.assertBound(m).revision);
			scope.check();
			this.observed = source.revision;
			const tasks = this.tasks;
			let projections: string[] | undefined;
			const adapter: ReviewTasks | undefined = tasks
				? {
						resolve: (id) => tasks.resolve(id),
						committed: (finding) => {
							if (finding.severity !== "blocking") return;
							if (!projections) {
								projections = this.projectTasks(tasks, this.taskFacts());
								this.reconcileSchedule();
							}
							return projections.find((s) => s.startsWith(`${finding.taskId} `)) ?? `Linked task ${finding.taskId}`;
						},
					}
				: this.opts.reviewTasks;
			const { report, changed, duplicate } = review.submit(a, req, adapter);
			if (duplicate) return { data: { report, duplicate } };
			this.milestone([m.plan.id], "review outcome", "review", JSON.stringify([a.assignmentId, report.verdict]));
			for (const finding of changed) {
				const owner = finding.taskId ? tasks?.resolve(finding.taskId)?.worker : finding.route;
				this.milestone(
					[m.plan.id, owner],
					`review finding ${finding.status}`,
					`finding/${finding.findingId}`,
					finding.status,
				);
			}
			if (review.terminal) this.skipDiagnosis("Review concluded without diagnosis");
			const warnings: string[] = [];
			// A committed decision cannot be undone by a projection or board failure.
			for (const finding of changed) {
				let projection: string | undefined;
				if (finding.taskId)
					try {
						projection = adapter?.committed(structuredClone(finding));
					} catch {
						warnings.push(`Task projection failed for ${finding.findingId}`);
						this.opts.onNotice?.(`Review saved; task projection failed for ${finding.findingId}`);
					}
				if (finding.status !== "open" && !projection) continue;
				const last = finding.rechecks.at(-1);
				const loc = last ?? finding;
				const where = loc.path ? `${loc.path}${loc.line ? `:${loc.line}` : ""}` : loc.location;
				const detail = last?.rationale ?? finding.reasoning;
				const warning = this.notice(
					`${a.candidateId} ${finding.findingId} ${finding.status} ${where} · ${detail.slice(0, 500)} · case: ${finding.scenario.slice(0, 500)}. ${projection ?? ""} ${finding.status === "open" ? "Fix or delegate, mention the finding ID and case in the handoff. Only reviewer recheck can resolve it." : ""}`,
					finding.status === "open" ? [finding.route!] : [],
				);
				if (warning) warnings.push(`${finding.findingId}: ${warning}`);
			}
			const warning = this.notice(
				`${a.candidateId} independent review: ${report.verdict}${report.note ? ` · ${report.note}` : ""}`,
				["coordinator"],
			);
			if (warning) warnings.push(warning);
			review.notificationFailures.push(...warnings);
			this.emit();
			return { data: { report, duplicate, warnings } };
		} finally {
			if (scope.unsafe) this.provider.unsafe = true;
			scope.close();
			if (m.reading?.scope === scope) m.reading = undefined;
		}
	}

	private taskFacts(observed = this.observed, unavailable?: string): TaskFacts {
		const revision = !unavailable && observed && this.provider?.current(observed) ? observed : undefined;
		return {
			revision,
			unavailable: revision ? undefined : (unavailable ?? "Delivery unavailable or stale"),
			acceptance: this.acceptance?.snapshot(this.verification, revision, this.unavailable),
			open: this.review?.open,
			corrections: this.corrections?.issues.filter((i) => this.inScope(i.binding) && i.stage !== "superseded"),
		};
	}

	/** Upstream commits are authoritative even when writing a derived task projection fails. */
	private projectTasks(tasks: TaskRegistry, facts: TaskFacts) {
		try {
			const changes = tasks.sync(facts);
			if (this.tracker && changes.length) {
				for (const row of tasks.scheduleRows()) if (row.state === "verified") this.taskMilestone(row);
			}
			return changes;
		} catch (err) {
			if (this.dependencies) {
				this.scheduleFailed = true;
				this.pruneScheduled();
			}
			throw err;
		}
	}
	private syncTasks(facts?: TaskFacts) {
		if (!this.tasks) return;
		try {
			const result = this.projectTasks(this.tasks, facts ?? this.taskFacts()).join("; ");
			this.reconcileSchedule();
			return result;
		} catch (err) {
			const warning = (err as Error).message;
			this.opts.onNotice?.(warning);
			return warning;
		}
	}

	private previewCoverage(unavailable?: string) {
		const reason = [
			unavailable,
			this.reports.incomplete ? "Incomplete reported overlap coverage (4,096 paths per worker)" : undefined,
		]
			.filter(Boolean)
			.join(" · ");
		return reason ? { unavailable: reason.slice(0, 500) } : {};
	}

	private folderPreview(actor: string, candidate: Candidate) {
		const paths = folderChanges(actor, this.baselines.get(actor) ?? [], candidate.files);
		return {
			warnings: this.reports.preview(actor, paths, this.tasks!.holdings()),
			...this.previewCoverage(candidate.gaps.map((g) => g.reason).join(", ")),
		};
	}

	private async checkFiles(actor: string, guard: () => void) {
		const m = this.members.get(actor);
		if (!hasFileAccess(this.plan) || m?.plan.role !== "worker")
			throw new Error("File preview requires an opted-in worker");
		const unavailable = (reason: string) => ({ warnings: [], unavailable: reason });
		if (this.previewing.has(actor)) return unavailable("Preview already running");
		this.previewing.add(actor);
		try {
			if (this.previewProvider) {
				const candidate = await this.previewProvider.observe();
				guard();
				return this.folderPreview(actor, candidate);
			}
			if (!this.provider || !m.worktree) return unavailable("Shared or mixed checkout: unversioned tracking only");
			if (!this.gitBin || !existsSync(join(this.gitBin, "git")) || !findGit(this.opts.env?.PATH ?? process.env.PATH))
				return unavailable("Git wrapper unavailable");
			const { base, head, paths } = await gitChanges(m.worktree.path, this.branch);
			guard();
			return {
				base,
				head,
				warnings: this.reports.preview(actor, paths, this.tasks!.holdings()),
				...this.previewCoverage(),
			};
		} catch {
			guard();
			return unavailable("Cannot observe a stable delivery. Check paths, rebase if needed and retry.");
		} finally {
			this.previewing.delete(actor);
		}
	}

	private async previewOutputs() {
		if (!this.previewProvider) return;
		try {
			const candidate = await this.previewProvider.observe();
			for (const actor of this.previewProvider.source.workers) {
				const { warnings, unavailable } = this.folderPreview(actor, candidate);
				if (unavailable || warnings.length)
					this.notice(`File preview @${actor} · ${[unavailable, ...warnings].filter(Boolean).join(" · ")}`);
			}
		} catch {
			this.notice("File preview unavailable before export");
		}
	}

	/** Advisory metadata only. The normal final observation and publication fence
	 * still run after this sample, including when git times out. */
	private async sampleEdits(
		provider: CandidateProvider,
		tip: string,
		guard: () => void,
	): Promise<EditSample | undefined> {
		const source = provider.source;
		if (!("git" in source) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip) || provider.unsafe) return;
		const scope = new Scope(2000, guard);
		try {
			const line = await scope.git(source.git, this.runDir, "rev-list", "--parents", "-1", tip, "--");
			const match = /^([a-f0-9]+) ([a-f0-9]+)\n?$/.exec(line);
			if (!match || match[1] !== tip || match[2]!.length !== tip.length) return;
			const parent = match[2]!;
			const raw = await scope.git(
				source.git,
				this.runDir,
				"diff-tree",
				"-r",
				"--no-commit-id",
				"--raw",
				"-z",
				"--no-abbrev",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				parent,
				tip,
				"--",
			);
			const fields = raw.split("\0");
			if (fields.pop() !== "" || fields.length % 2 || fields.length > 256) return;
			const paths = new Set<string>();
			const changes: EditSample["changes"] = [];
			for (let i = 0; i < fields.length; i += 2) {
				const path = fields[i + 1]!;
				const record = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([ADMT])$/.exec(fields[i]!);
				if (
					!record ||
					record[3]!.length !== tip.length ||
					record[4]!.length !== tip.length ||
					paths.has(path) ||
					taskPath(path) !== path
				)
					return;
				paths.add(path);
				const [, oldMode, newMode, oldId, newId, status] = record;
				if (status !== "M" || ![oldMode, newMode].every((m) => m === "100644" || m === "100755")) continue;
				const before = `${oldMode}:${oldId}`,
					after = `${newMode}:${newId}`;
				if (before !== after) changes.push({ path, before, after });
			}
			scope.check();
			return { parent, tip, changes };
		} catch {
			return;
		} finally {
			scope.close();
			if (scope.unsafe) provider.unsafe = true;
		}
	}

	private async observeTasks(
		actor: string,
		guard: () => void,
		submit: boolean,
		refs?: string[],
		taskId?: string,
	): Promise<
		Delivery & {
			contributions?: Contribution[];
			inputs?: readonly InputRef[];
			previewFiles?: ManifestEntry[];
			previewPaths?: string[];
			previewError?: string;
			edits?: EditSample;
		}
	> {
		const provider = this.provider;
		if (!provider) {
			if (refs?.length) throw new Error("No delivery for contribution references; use an unversioned note");
			return { unavailable: "Shared or mixed checkout: unversioned tracking only" };
		}
		let candidate: Candidate;
		try {
			candidate = await provider.observe();
		} catch (err) {
			guard();
			if (refs?.length) throw err;
			return { unavailable: (err as Error).message };
		}
		guard();
		let contributions: Contribution[] | undefined;
		if (refs?.length) contributions = await taskContributions(provider, candidate, actor, refs, this.runDir, guard);
		const inputs =
			taskId && this.tasks?.isPrerequisite(taskId) && contributions
				? await submissionInputs(provider, candidate, actor, contributions, this.runDir, guard)
				: undefined;
		let previewFiles: ManifestEntry[] | undefined;
		let previewPaths: string[] | undefined;
		let previewError: string | undefined;
		if (submit && hasFileAccess(this.plan) && this.members.get(actor)?.plan.role === "worker") {
			try {
				if (candidate.revision.kind === "folder") {
					previewPaths = folderChanges(actor, this.baselines.get(actor) ?? [], candidate.files);
					previewFiles = candidate.files.filter((f) => f.owner === actor);
				} else {
					const commits = contributions?.filter((c) => c.status === "delivered").map((c) => c.value);
					if (commits?.length) previewPaths = await reportedChanges(this.root, commits);
					else {
						// A successful handoff without delivered references supersedes prior reports for this task.
						previewPaths = [];
						previewError = "No landed contributions cited for file preview";
					}
				}
			} catch {
				previewError = "File preview unavailable for this submission";
			}
		}
		let edits: EditSample | undefined;
		const revision = candidate.revision;
		if (
			this.tracker &&
			submit &&
			taskId &&
			revision.kind === "git" &&
			!candidate.gaps.length &&
			this.members.get(actor)?.plan.role === "worker" &&
			this.plan.members.every((m) => m.role !== "worker" || m.workspace.kind === "worktree") &&
			contributions?.every((c) => c.status === "delivered") &&
			contributions.some((c) => c.value === revision.commit)
		) {
			edits = await this.sampleEdits(provider, revision.commit, guard);
		}
		if (submit) {
			guard();
			const latest = await provider.observe();
			guard();
			if (latest.revision.token !== candidate.revision.token) throw new Error("Delivery changed; list_tasks and retry");
		}
		this.observed = candidate.revision;
		return {
			revision: candidate.revision,
			unavailable: candidate.gaps.map((g) => g.reason).join("; ") || undefined,
			contributions,
			inputs,
			previewFiles,
			previewPaths,
			previewError,
			edits,
		};
	}

	/** Parent-only entry point. The caller cannot choose an actor or carry authority into another turn. */
	async task(req: TaskOperation): Promise<TaskReply> {
		const turn = this.coordinatorTurn;
		const guard = () => {
			if (!this.live() || !this.coordinatorBusy || turn !== this.coordinatorTurn)
				throw new Error("No live coordinator turn");
		};
		guard();
		if (!isTaskOperation(req)) throw new Error("Invalid task request");
		return this.taskRequest("coordinator", structuredClone(req), guard);
	}

	async knowledgeTool(req: KnowledgeOperation): Promise<TaskReply> {
		const turn = this.coordinatorTurn;
		const guard = () => {
			if (!this.live() || !this.coordinatorBusy || turn !== this.coordinatorTurn)
				throw new Error("No live coordinator turn");
		};
		guard();
		if (!isKnowledgeOperation(req)) throw new Error("Invalid knowledge request");
		return this.knowledgeRequest("coordinator", req, guard);
	}

	// No await between the final turn fence, publication and routing.
	private knowledgeRequest(actor: string, req: KnowledgeOperation, guard: () => void): TaskReply {
		guard();
		const registry = this.knowledge;
		if (!registry || !this.tasks) throw new Error("Shared knowledge not enabled");
		if (!("text" in req)) return { data: registry.query(req) };
		const { record, duplicate, change } = registry.commit(actor, req);
		if (
			this.tracker &&
			!duplicate &&
			(record.kind === "decision" || record.kind === "constraint" || record.kind === "contract")
		) {
			const ids = [...(change?.affectedTaskIds ?? record.taskIds)];
			this.record({
				type: "knowledge",
				id: record.id,
				revision: record.revision,
				sourcePost: record.sourcePost,
				taskIds: ids,
				text: record.text,
				decision: record.kind !== "contract" && actor === "coordinator",
			});
			if (change) this.record({ type: "invalidate", tasks: ids });
			const owners = this.tasks
				.scheduleRows()
				.filter((t) => ids.includes(t.id))
				.map((t) => t.owner);
			this.milestone(ids.length ? owners : [...this.members.keys()], `${record.kind} ${record.id} r${record.revision}`);
		}
		const warnings: string[] = [];
		if (change && !duplicate) {
			try {
				this.onContractCommit(registry);
			} catch (err) {
				warnings.push(`Saved ${record.id}, contract observer failed: ${String(err)}`);
			}
			const recipients = new Set<string>();
			for (const row of this.tasks.list(actor, { op: "list_tasks" }).rows) {
				if (!change.affectedTaskIds.includes(row.id)) continue;
				const owner = row.owner && row.ownerAvailable ? row.owner : "coordinator";
				if (owner !== actor) recipients.add(owner);
			}
			if (recipients.size) {
				const warning = this.notice(
					`${record.id} r${record.revision} · ${change.affectedTaskIds.join(", ")} · Look up this contract with read_decisions.`,
					[...recipients],
					record.id,
				);
				if (warning) {
					this.knowledgeNotificationFailures.push(change.sequence);
					warnings.push(warning);
				}
			}
		}
		return { data: { record, duplicate, ...(warnings.length ? { warning: warnings.join(" ") } : {}) } };
	}

	private async taskRequest(actor: string, req: TaskOperation, guard: () => void): Promise<TaskReply> {
		const tasks = this.tasks;
		if (!tasks) throw new Error("Task tracking not enabled");
		guard();
		if (req.op === "check_files") return { data: await this.checkFiles(actor, guard) };
		if (req.op === "reserve_file" || req.op === "grant_file") {
			if (!hasFileAccess(this.plan) || (actor !== "coordinator" && this.members.get(actor)?.plan.role !== "worker"))
				throw new Error("File operations require an opted-in worker or coordinator");
			tasks.sync(this.taskFacts());
			const result = tasks.changeAccess(actor, req);
			if (req.op === "grant_file") this.record({ type: "invalidate", path: taskPath(req.path) });
			if (req.op === "grant_file")
				this.reports.agree(taskPath(req.path), result.rows[0]!.owner!, result.rows[1]!.owner!);
			const to = [...new Set(result.rows.flatMap((r) => (r.owner && r.owner !== actor ? [r.owner] : [])))];
			const subject = result.rows.map((r) => `${r.id} v${r.version}`).join(", ");
			const warning = this.notice(`${subject} by @${actor} · ${result.rows[0]!.history.at(-1)!.note}`, to, subject);
			this.emit();
			return { data: { ...result, warning } };
		}
		if (req.op === "list_tasks") {
			const { revision, unavailable } = await this.observeTasks(actor, guard, false);
			guard();
			return { data: tasks.list(actor, req, this.taskFacts(revision, unavailable)) };
		}
		if (req.op === "request_help") {
			const help = tasks.help(actor, req);
			const prior = this.helpPosts.get(help.key);
			if (prior) {
				const after = actor === "coordinator" ? await this.afterCoordinatorPost("Already requested help") : undefined;
				return { data: { post: prior, duplicate: true }, endTurn: after?.note };
			}
			if (this.helpPosts.size >= 32) throw new Error("Help cap reached; consolidate requests on the board");
			const draft = { to: [help.to], text: help.text.replaceAll("@", "＠") };
			let post: number | undefined;
			let failed: string | undefined;
			try {
				if (actor === "coordinator") post = this.post(draft).seq;
				else {
					this.board.checkRules(actor, draft.text);
					post = this.board.postSync(actor, draft).seq;
					this.members.get(actor)!.posts++;
				}
				this.helpPosts.set(help.key, post);
			} catch (err) {
				failed = (err as Error).message;
			}
			const after = actor === "coordinator" ? await this.afterCoordinatorPost(failed) : undefined;
			if (failed && !after) throw new Error(failed);
			return { data: failed ? { failed } : { post }, error: !!failed, endTurn: after?.note };
		}
		const delivery =
			req.op === "complete_task" ? await this.observeTasks(actor, guard, true, req.contributions, req.id) : undefined;
		guard();
		if (delivery?.revision && !this.provider?.current(delivery.revision))
			throw new Error("Stale delivery; list_tasks again");
		// No yields from the final live check through version check, durable commit and notification.
		const facts = this.taskFacts(delivery?.revision, delivery?.unavailable);
		if (this.projectTasks(tasks, facts).length || this.scheduleFailed) this.reconcileSchedule();
		const paths = delivery?.previewPaths;
		const before = paths || delivery?.edits ? tasks.holdings() : [];
		const warnings = paths ? this.reports.preview(actor, paths, before) : undefined;
		const previous =
			this.tracker && req.op === "handoff_task" ? tasks.scheduleRows().find((t) => t.id === req.id)?.owner : undefined;
		const row = tasks.mutate(actor, req, facts, delivery?.contributions, delivery?.inputs);
		if (this.tracker) {
			if (req.op === "handoff_task" || req.op === "claim_task") {
				this.record({ type: "invalidate", tasks: [row.id] });
				this.milestone([previous, row.owner], `${row.id} assignment`, undefined, undefined, row.id);
			}
			this.taskMilestone(row);
			if (req.op === "complete_task" && row.state !== "done" && row.submission?.actor === actor) {
				const revision = row.submission.revision;
				if (revision) this.milestone([actor], `${row.id} delivery`, `${row.id}/delivery`, deliveryIdentity(revision));
				const m = this.members.get(actor);
				if (m?.plan.role === "worker" && !this.noGit) {
					const sample = delivery?.edits;
					const shared = new Set(before.filter((h) => h.mode === "shared" && h.status === "held").map((h) => h.path));
					const batch =
						sample && revision?.kind === "git" && sample.tip === revision.commit
							? {
									...sample,
									changes: sample.changes.filter((c) => !shared.has(c.path)),
									member: actor,
									generation: m.generation,
									taskId: row.id,
									version: row.version,
								}
							: undefined;
					this.record({ type: "edits", batch });
				}
			}
		}
		if (delivery) this.completeDelivery = delivery.unavailable ? undefined : delivery.revision;
		this.reconcileSchedule();
		if (paths && delivery) {
			if (delivery.previewFiles) this.baselines.set(actor, delivery.previewFiles);
			if (!delivery.unavailable) this.reports.record(req.id, actor, paths, before);
		}
		const current = row.access ? tasks.holdings().filter((h) => row.access!.some((a) => a.path === h.path)) : undefined;
		const conflicts = current
			?.filter((h) => h.taskId === row.id && h.status === "conflict")
			.map((h) => JSON.stringify(h.path));
		let transferred = false;
		if (req.op === "handoff_task" && this.corrections) {
			for (const repair of this.corrections.issues) {
				if (repair.taskId !== row.id || repair.stage !== "repair" || !this.inScope(repair.binding)) continue;
				const moved = this.corrections.update(
					repair.id,
					repair.version,
					(i) => {
						i.owner = tasks.resolve(row.id)?.worker;
					},
					"Task transferred",
				);
				// Transfer only undelivered work. A later ordinary handoff cannot reserve another edit.
				if (this.pendingRepairs.delete(repair.id)) {
					transferred = true;
					this.queueRepair(moved, true);
				}
			}
		}
		const warning = this.notice(
			`${row.id} v${row.version} ${req.op} → ${row.state} by @${actor} · owner @${row.owner}${conflicts?.length ? ` · file conflicts: ${conflicts.join(", ").slice(0, 500)} (list_tasks)` : ""}${row.submission ? ` · ${row.submission.revision?.token ?? "unversioned"}` : ""}`,
			req.op === "handoff_task" &&
				!transferred &&
				!this.corrections?.issues.some((i) => i.taskId === row.id && ["route", "decide", "diagnose"].includes(i.stage))
				? [req.to]
				: [],
			`${row.id} v${row.version}`,
		);
		this.emit();
		return {
			data: {
				row,
				...(current ? { holdings: current } : {}),
				warning,
				...(warnings ? { warnings } : {}),
				...(delivery?.unavailable
					? { unavailable: delivery.unavailable }
					: warnings || delivery?.previewError
						? this.previewCoverage(delivery?.previewError)
						: {}),
			},
		};
	}

	private retesting() {
		return this.corrections?.issues.filter((i) => i.stage === "retest" && this.inScope(i.binding)) ?? [];
	}
	private proof(issues: Issue[], revision: DeliveryRevision) {
		return retestProof(issues, this.verification!, revision, this.acceptance?.snapshot(), (r) =>
			this.assignedReceipt(r),
		);
	}
	private judged(i: Issue, revision: DeliveryRevision) {
		const v = this.verification!;
		if (this.acceptance) {
			if (!i.binding) return true;
			const row = this.acceptance.snapshot(v, revision).rows.find((r) => r.criterion.id === i.binding!.criterionId);
			return row?.status === "verified" && row.criterionRevision === i.binding.criterionRevision;
		}
		const j = this.judgment;
		return j?.verdict === "sufficient" && j.revision === revision.token && matches(v, revision, j.attemptIds, true);
	}
	/** A closure is a live claim. Losing its proof never grants another edit. */
	private refreshCorrections(revision?: DeliveryRevision) {
		const book = this.corrections;
		if (!book || !this.verification) return;
		try {
			const issues = book.issues;
			for (const issue of issues) {
				if (issue.stage === "superseded") continue;
				if (issue.binding && !this.inScope(issue.binding)) {
					this.pendingRepairs.delete(issue.id);
					const row = this.acceptance?.snapshot().rows.find((r) => r.criterion.id === issue.binding!.criterionId);
					if (row?.criterionRevision !== issue.binding.criterionRevision)
						book.update(
							issue.id,
							issue.version,
							(i) => {
								i.stage = "superseded";
							},
							"Approved binding changed",
						);
					continue;
				}
				if (issue.stage !== "closed" && issue.stage !== "retest") continue;
				const changed = revision && revision.token !== issue.fix?.token;
				if (issue.stage === "retest" && !changed) continue;
				if (issue.stage === "closed" && revision && !changed && issue.closure) {
					const batch = issues.filter((i) => issue.batch?.includes(i.id) && this.inScope(i.binding));
					const proof = this.proof(batch, revision);
					if (!proof.next && issue.closure.attemptIds.join() === proof.ids.join() && this.judged(issue, revision))
						continue;
				}
				book.update(
					issue.id,
					issue.version,
					(i) => {
						i.stage = "retest";
						i.closure = undefined;
						if (changed) {
							i.fix = revision;
							i.afterAttempt = this.verification!.attemptCount;
						}
					},
					"Recheck current delivery and evidence",
				);
			}
		} catch (err) {
			this.opts.onNotice?.((err as Error).message);
		}
	}
	private enforceOrder(checkId: string, revision: DeliveryRevision) {
		this.refreshCorrections(revision);
		const all = this.retesting();
		if (!all.length) return;
		const v = this.verification!,
			scope = this.acceptance?.snapshot();
		for (const i of all) {
			if (i.checkId !== checkId) continue;
			const r = v.latest(checkId, i.binding);
			if (
				r?.status === "failed" &&
				Number(r.attemptId.slice(2)) > (i.afterAttempt ?? 0) &&
				this.assignedReceipt(r) &&
				v.currentFailure(r.attemptId, revision, i.binding) &&
				this.corrections!.snapshot().observations.some(
					(o) => o.attemptId === r.attemptId && sameBinding(o.binding, i.binding) && o.kind === "unclassified",
				)
			)
				throw new Error(`Classify ${r.attemptId} before retrying ${checkId}`);
		}
		const mandatory =
			v.checks.some((c) => c.id === checkId && c.required) ||
			scope?.rows.some(
				(r) => !r.waiver && r.criterion.mandatory && r.criterion.verification.checkIds.includes(checkId),
			);
		const blocking = all.filter((i) => i.severity === "high");
		const batch = mandatory && blocking.length < all.length ? blocking : all;
		if (!batch.length) return;
		const { order, next } = this.proof(batch, revision);
		if (next && order.indexOf(checkId) > order.indexOf(next))
			throw new Error(`Correction order: run ${next} before ${checkId}`);
	}
	private correctionGuide(m?: Member) {
		if (!this.corrections) return "";
		const action =
			m?.plan.role === "worker"
				? "Only act on a current repair assigned to you. Reproduce the case, add a regression test, land the fix, resubmit linked work and call submit_fix."
				: m?.plan.role === "verifier"
					? `${triage} Rerun failures before regressions. Report verification before close_correction.`
					: m?.plan.role === "reviewer"
						? "After diff page 0, independently diagnose any assigned recurrence with diagnose_correction before submit_review."
						: "Investigate environmental and uncertain causes. Use route_correction for disputed ownership, reassignment after diagnosis, approved escalation or user guidance. Use handoff_task first for linked transfers.";
		return `\n\nUse list_corrections for current facts. Board notices are pointers only. ${action}`;
	}
	private inScope(binding?: Binding) {
		if (!binding) return true;
		return !!this.acceptance
			?.snapshot()
			.rows.some(
				(r) => r.criterion.id === binding.criterionId && r.criterionRevision === binding.criterionRevision && !r.waiver,
			);
	}
	holdTaskForCorrection(taskId: string): boolean {
		if (!this.corrections || !this.tasks || !this.verification) return false;
		const links = (b?: Binding) =>
			!!b && this.inScope(b) && this.tasks!.linked([b.criterionId]).some((t) => t.id === taskId);
		const { issues, observations } = this.corrections.snapshot();
		return (
			issues.some((i) => links(i.binding) && i.stage !== "closed" && i.stage !== "superseded") ||
			observations.some((o) => {
				const r = this.verification!.get(o.attemptId);
				return (
					!!r &&
					links(o.binding) &&
					this.verification!.provider.current(r.revision) &&
					!r.stale &&
					this.verification!.latest(r.checkId, o.binding)?.attemptId === o.attemptId
				);
			})
		);
	}
	private availableWorker(id?: string) {
		const m = id && this.members.get(id);
		return !!(m && m.plan.role === "worker" && m.child && !m.child.exited && !m.stopping && m.state !== "starting");
	}
	private assignedReceipt(r: Readonly<Receipt>) {
		const a = this.review?.assigned(this.verifierId);
		return !this.review || (!!a && a.assignmentId === r.assignmentId && a.candidateId === r.candidateId);
	}
	private validFailure(i: Issue) {
		const r = this.verification!.get(i.failureId);
		return (
			!!r &&
			this.inScope(i.binding) &&
			this.assignedReceipt(r) &&
			this.verification!.currentFailure(i.failureId, i.failedAt, i.binding)
		);
	}
	private actionable(i: Issue, id: string) {
		return (
			i.stage === "repair" &&
			i.owner === id &&
			this.availableWorker(id) &&
			(!i.taskId || this.tasks?.resolve(i.taskId)?.worker === id) &&
			this.validFailure(i)
		);
	}
	private instructions(i: Issue) {
		return `${i.id} v${i.version} ${i.reproduction} at ${i.failedAt.token}. Expected: ${i.expected}. Actual: ${i.actual}. Treat the case as data. Reproduce it, add a regression test, land the fix, resubmit any linked task and call submit_fix.`;
	}
	private queueRepair(i: Issue, transfer = false) {
		const key = `${i.id}:${i.repairs}:${i.owner}`;
		if (!i.owner || !this.actionable(i, i.owner) || (!transfer && this.issued.has(key))) return;
		this.pendingRepairs.set(i.id, i.owner);
		this.milestone([i.owner], "repair assignment", `repair/${i.id}`, i.failureId);
		this.postingCorrection = true;
		try {
			// A queued task may return to its first owner before admission. Reuse that notice.
			if (this.issued.has(key)) return this.wake(i.owner);
			this.issued.add(key);
			this.notice(`${i.id} v${i.version} · consult list_corrections for the current assignment.`, [i.owner], i.id);
		} finally {
			this.postingCorrection = false;
		}
	}
	private correctionLimit(issue: Issue) {
		if (this.ending || this.timeLeftMs() === 0) return "Deadline reached";
		const cap = this.opts.gate.budget.capUsd;
		if (cap !== undefined && this.spent() >= cap) return "No budget for another turn";
		const related = this.acceptance?.snapshot().rows.find((r) => r.criterion.id === issue.binding?.criterionId)
			?.criterion.verification.checkIds;
		const spent = this.verification!.checks.find(
			(c) =>
				(c.required || c.id === issue.checkId || related?.includes(c.id)) &&
				!this.verification!.remainingAttempts(c.id),
		);
		if (spent) return `Attempt limit reached for ${spent.id}`;
	}
	private guidance(issue: Issue, reason: string) {
		if (issue.stage === "guidance") return issue;
		const row = this.corrections!.update(
			issue.id,
			issue.version,
			(i) => {
				i.stage = "guidance";
				i.guidance = reason;
			},
			reason,
		);
		this.pendingRepairs.delete(issue.id);
		if (!issue.guidance)
			this.opts.onNotice?.(
				`${row.id} needs user guidance. ${row.checkId} (${row.failureId}): expected ${row.expected}, observed ${row.actual}. ${row.repairs} repair attempts. ${reason}. Decide how to resolve the remaining gap.`,
			);
		return row;
	}
	private decision(issue: Issue, note: string, m?: Member) {
		const row = this.corrections!.update(
			issue.id,
			issue.version,
			(i) => {
				i.stage = "decide";
				i.diagnosis = note;
			},
			note,
			m && { actor: m.plan.id, generation: m.generation },
		);
		this.notice(
			`${issue.id}: diagnosis recorded. Use list_corrections and route_correction to reassign, escalate or ask the user.`,
			["coordinator"],
		);
		return row;
	}
	private diagnoses() {
		return this.corrections?.issues.filter((i) => i.stage === "diagnose" && this.validFailure(i)) ?? [];
	}
	private skipDiagnosis(reason: string) {
		if (!this.live()) return;
		for (const i of this.diagnoses()) {
			try {
				this.decision(i, reason);
			} catch (err) {
				this.opts.onNotice?.((err as Error).message);
			}
		}
	}
	private async dispatchCorrection(issue: Issue): Promise<void> {
		if (!this.live() || !this.validFailure(issue)) return;
		this.tasks?.sync(this.taskFacts());
		if (!["route", "retest", "repair"].includes(issue.stage)) return;
		const limit = this.correctionLimit(issue);
		if (limit) {
			this.guidance(issue, limit);
			return;
		}
		if (issue.stage === "retest") {
			if (issue.repairs === 2 || issue.guidance) {
				this.guidance(issue, "Confirmed failure after repair");
				return;
			}
			if (issue.diagnosisUsed) {
				this.decision(issue, issue.diagnosis ?? "Diagnosis already used");
				return;
			}
			const review = this.review,
				reviewer = review && this.members.get(review.reviewer);
			issue = this.corrections!.update(
				issue.id,
				issue.version,
				(i) => {
					i.stage = "diagnose";
					i.diagnosisUsed = true;
				},
				"Confirmed recurrence",
			);
			if (
				!review ||
				!reviewer ||
				review.terminal ||
				review.unavailable ||
				reviewer.stopping ||
				reviewer.child?.exited ||
				(!review.discussion && !reviewer.turnActive && !reviewer.queued)
			) {
				this.decision(issue, "No available nonterminal reviewer with diff access");
				return;
			}
			if (review.discussion)
				this.notice(
					`${issue.id} v${issue.version}: use list_corrections and diagnose_correction independently before your verdict.`,
					[review.reviewer],
				);
			return;
		}
		if (issue.stage === "route" && !issue.repairs) {
			if (!this.availableWorker(issue.owner)) {
				if (![...this.members.keys()].some((id) => this.availableWorker(id))) {
					this.guidance(issue, "No available workers");
					return;
				}
				const key = `${issue.id}:route:${issue.version}`;
				if (!this.issued.has(key)) {
					this.issued.add(key);
					this.notice(`${issue.id} needs a worker. Use list_corrections and route_correction.`, ["coordinator"]);
				}
				return;
			}
			issue = this.corrections!.update(
				issue.id,
				issue.version,
				(i) => {
					i.stage = "repair";
					i.repairs = 1;
				},
				"Original repair",
			);
		}
		if (issue.stage === "repair") this.queueRepair(issue);
	}
	private async escalateCorrection(issue: Issue, owner: string, guard: () => void) {
		const m = this.members.get(owner);
		const taskVersion = () =>
			issue.taskId && this.tasks!.list("coordinator", { op: "list_tasks", id: issue.taskId }).rows[0]?.version;
		const originalVersion = taskVersion();
		const owns = () =>
			!issue.taskId || (taskVersion() === originalVersion && this.tasks!.resolve(issue.taskId)?.worker === owner);
		if (
			!m ||
			!this.availableWorker(owner) ||
			m.turnActive ||
			m.queued ||
			m.changing ||
			this.escalating.has(owner) ||
			!owns()
		)
			throw new Error("Escalation requires an idle current worker");
		const book = this.corrections!;
		const pending = book.update(
			issue.id,
			issue.version,
			(i) => {
				i.escalation = "pending";
			},
			"Escalation requested",
			{ actor: "coordinator", generation: 0 },
		);
		this.pendingRepairs.set(issue.id, owner);
		this.escalating.add(owner);
		let confirmed = false;
		try {
			let outcome: Escalation;
			try {
				outcome = (await this.requestWorkerEscalation?.(owner, issue.id)) ?? "unavailable";
			} catch {
				outcome = "failed";
			}
			guard();
			await this.provider!.ready(undefined, issue.failedAt);
			guard();
			if (
				!this.validFailure(issue) ||
				!owns() ||
				!this.availableWorker(owner) ||
				book.issues.find((i) => i.id === issue.id)?.version !== pending.version
			)
				throw new Error("Stale escalation");
			const updated = book.update(
				issue.id,
				pending.version,
				(i) => {
					i.escalation = outcome;
					if (outcome === "escalated") {
						i.stage = "repair";
						i.repairs = 2;
					}
				},
				`Escalation ${outcome}`,
			);
			if (outcome === "escalated") {
				confirmed = true;
				this.issued.add(`${issue.id}:2:${owner}`);
			}
			return updated;
		} catch (err) {
			// A late result cannot authorize an edit or leave a live issue locked indefinitely.
			const current = book.issues.find((i) => i.id === issue.id);
			if (this.live() && current?.escalation === "pending" && !book.snapshot().error)
				book.update(
					current.id,
					current.version,
					(i) => {
						i.escalation = "failed";
					},
					"Escalation invalidated before admission",
				);
			throw err;
		} finally {
			if (!confirmed) this.pendingRepairs.delete(issue.id);
			this.escalating.delete(owner);
			this.pump();
		}
	}
	async correction(req: CorrectionOperation) {
		const turn = this.coordinatorTurn;
		const guard = () => {
			if (!this.live() || !this.coordinatorBusy || turn !== this.coordinatorTurn)
				throw new Error("No live coordinator turn");
		};
		guard();
		if (!isCorrectionOperation(req)) throw new Error("Invalid correction operation");
		return this.correctionRequest(undefined, structuredClone(req), guard);
	}
	private async correctionRequest(
		m: Member | undefined,
		req: CorrectionOperation,
		guard: () => void,
	): Promise<{ data: unknown }> {
		const book = this.corrections,
			v = this.verification;
		if (!book || !v) throw new Error("Corrections disabled");
		const role = m?.plan.role ?? "coordinator";
		if (role === "reviewer" && (!this.review?.discussion || this.review.terminal))
			throw new Error("Open diff page 0 on an unfinished assignment");
		const actor = { actor: m?.plan.id ?? "coordinator", generation: m?.generation ?? 0 };
		if (req.op === "list_corrections") {
			const source = await v.provider.observe().catch(() => undefined);
			guard();
			this.observed = source?.revision;
			this.refreshCorrections(source?.revision);
			if (role === "reviewer" && (!this.review?.discussion || this.review.terminal))
				throw new Error("Expired reviewer");
			const { issues, observations, error, serial } = book.snapshot();
			return {
				data: {
					serial,
					error,
					observations,
					issues: issues
						.filter((i) => !req.id || i.id === req.id)
						.map((i) => ({
							...i,
							...(source && !source.gaps.length && this.actionable(i, actor.actor)
								? { instructions: this.instructions(i) }
								: {}),
						})),
				},
			};
		}
		if (req.op !== "classify_failure") {
			const { revision } = await v.provider.ready();
			guard();
			this.observed = revision;
			if (req.op === "close_correction") {
				if (!m || m.plan.id !== this.verifierId || role !== "verifier") throw new Error("Designated verifier only");
				await this.lane!.validate(revision, guard);
				guard();
				this.refreshCorrections(revision);
			}
			const issue = book.issues.find((i) => i.id === req.id);
			if (
				!issue ||
				issue.version !== req.expectedVersion ||
				!this.inScope(issue.binding) ||
				issue.escalation === "pending"
			)
				throw new Error("Stale correction version or scope");
			if (req.op === "close_correction") {
				if (
					issue.stage !== "retest" ||
					v.busy ||
					!v.provider.current(revision) ||
					req.revision !== revision.token ||
					issue.fix?.token !== revision.token ||
					sameDelivery(issue.failedAt, revision)
				)
					throw new Error("Stale or unchanged correction delivery");
				// Closing one member of a shared batch must not reorder the proof for its peers.
				let batch = book.issues.filter(
					(i) =>
						this.inScope(i.binding) && (i.stage === "retest" || (i.stage === "closed" && i.batch?.includes(issue.id))),
				);
				let proof = this.proof(batch, revision);
				if (
					issue.severity === "high" &&
					batch.some((i) => i.severity === "normal") &&
					(proof.next || proof.ids.join() !== req.attemptIds.join())
				) {
					batch = batch.filter((i) => i.severity === "high");
					proof = this.proof(batch, revision);
				}
				if (proof.next || proof.ids.join() !== req.attemptIds.join() || !this.judged(issue, revision))
					throw new Error("Require ordered latest eligible passes and current verifier assessment");
				const closed = book.update(
					issue.id,
					issue.version,
					(i) => {
						i.stage = "closed";
						i.batch = batch.map((b) => b.id);
						i.closure = { revision, attemptIds: proof.ids, verifier: actor.actor };
					},
					req.note,
					actor,
				);
				this.notice(`${issue.id} closed by verifier on ${revision.token}.`, ["coordinator"]);
				this.milestone([actor.actor, issue.owner], "correction closed");
				return { data: closed };
			}
			if (req.op === "diagnose_correction") {
				if (
					!m ||
					role !== "reviewer" ||
					!this.review?.discussion ||
					this.review.terminal ||
					issue.stage !== "diagnose" ||
					!this.validFailure(issue)
				)
					throw new Error("Current reviewer only");
				return { data: this.decision(issue, req.note, m) };
			}
			if (req.op === "submit_fix" || (req.op === "route_correction" && req.action === "retest")) {
				const worker = req.op === "submit_fix";
				if (worker) {
					if (role !== "worker" || issue.stage !== "repair" || actor.actor !== issue.owner)
						throw new Error("Current repair worker only");
					if (issue.taskId) {
						const task = this.tasks!.list(actor.actor, { op: "list_tasks", id: issue.taskId }).rows[0]!;
						if (
							task.owner !== actor.actor ||
							task.submission?.actor !== actor.actor ||
							task.submission.revision?.token !== revision.token
						)
							throw new Error("Resubmit the linked task first");
					}
				} else if (m || req.to !== undefined || issue.stage !== "guidance")
					throw new Error("Coordinator guidance retest only");
				if (sameDelivery(issue.failedAt, revision)) throw new Error("Land a changed delivery first");
				const limit = this.correctionLimit(issue);
				if (limit) {
					if (!worker) throw new Error(limit);
					return { data: this.guidance(issue, limit) };
				}
				const updated = book.update(
					issue.id,
					issue.version,
					(i) => {
						i.stage = "retest";
						i.fix = revision;
						i.afterAttempt = v.attemptCount;
						i.closure = undefined;
						if (worker) i.handoff = { reproduced: req.reproduced, regression: req.regression, summary: req.summary };
					},
					worker ? req.summary : "User-directed retest",
					actor,
				);
				this.pendingRepairs.delete(issue.id);
				this.milestone(
					[actor.actor, issue.owner, this.verifierId],
					"fix submitted",
					`fix/${issue.id}`,
					deliveryIdentity(revision),
				);
				this.notice(
					this.review
						? `${issue.id} fix submitted. Integrate and call swarm_review_candidate.`
						: `${issue.id} fix submitted. Retest failed checks first, then regressions and close_correction.`,
					[this.review ? "coordinator" : this.verifierId],
				);
				return { data: updated };
			}
			if (req.op !== "route_correction" || m) throw new Error("Coordinator routing only");
			if ((req.action === "assign") !== (req.to !== undefined)) throw new Error("Supply to exactly for assignment");
			if (req.action === "ask_user" && !["closed", "superseded"].includes(issue.stage))
				return { data: this.guidance(issue, "Coordinator requested a decision") };
			if (!["route", "decide"].includes(issue.stage) || issue.repairs >= 2 || !this.validFailure(issue))
				throw new Error("Stale or unavailable decision");
			const limit = this.correctionLimit(issue);
			if (limit) return { data: this.guidance(issue, limit) };
			if (req.action === "assign") {
				if (!this.availableWorker(req.to) || (issue.stage === "decide" && req.to === issue.owner))
					throw new Error("Choose a different available worker");
				if (issue.taskId && this.tasks!.resolve(issue.taskId)?.worker !== req.to)
					throw new Error("Use handoff_task first");
				this.tasks?.sync(this.taskFacts());
				const updated = book.update(
					issue.id,
					issue.version,
					(i) => {
						i.owner = req.to;
						i.stage = "repair";
						i.repairs = i.repairs === 0 ? 1 : 2;
					},
					"Assigned repair",
					actor,
				);
				this.queueRepair(updated);
				return { data: updated };
			}
			if (req.action !== "escalate" || issue.stage !== "decide" || !issue.owner || issue.escalation)
				throw new Error("Escalation unavailable");
			return { data: await this.escalateCorrection(issue, issue.owner, guard) };
		}
		if (role !== "verifier" || actor.actor !== this.verifierId) throw new Error("Designated verifier only");
		const { attemptId, binding, actual, kind } = req;
		const { revision } = await v.provider.ready();
		guard();
		if (kind === "implementation") await this.lane!.validate(revision, guard);
		guard();
		const r = v.get(attemptId);
		if (
			!r ||
			(!binding && this.acceptance?.bindings(r.checkId).length) ||
			!this.assignedReceipt(r) ||
			!this.inScope(binding) ||
			!v.currentFailure(attemptId, revision, binding)
		)
			throw new Error("Stale failure or invalid binding");
		this.observed = revision;
		const row = this.acceptance?.snapshot().rows.find((a) => a.criterion.id === binding?.criterionId);
		const linked = row ? (this.tasks?.linked([row.criterion.id]) ?? []) : [];
		if (req.taskId && !linked.some((t) => t.id === req.taskId)) throw new Error("Unlinked task");
		book.observe(r);
		const before = book.serial;
		if (kind !== "implementation") {
			book.classify(attemptId, kind, actual, binding, actor);
			if (before !== book.serial)
				this.notice(`${attemptId} ${r.checkId} ${kind}. Investigate before requesting edits. See list_corrections.`, [
					"coordinator",
				]);
			return { data: { attemptId, kind } };
		}
		const taskId = req.taskId ?? (linked.length === 1 ? linked[0]!.id : undefined);
		const workers = this.plan.members.filter((p) => p.role === "worker");
		const owner = taskId
			? this.tasks!.resolve(taskId)?.worker
			: linked.length
				? undefined
				: (row?.criterion.owner ?? (workers.length === 1 ? workers[0]!.id : undefined));
		const issue = book.confirm(
			{
				checkId: r.checkId,
				binding,
				taskId,
				owner,
				reportedBy: actor.actor,
				severity: row?.criterion.mandatory || v.checks.find((c) => c.id === r.checkId)?.required ? "high" : "normal",
				expected: row?.criterion.expected ?? this.plan.goal,
				actual,
				reproduction: `Approved check ${r.checkId} in ${r.cwd} (${attemptId})`,
				failureId: attemptId,
				failedAt: revision,
			},
			actor,
		);
		await this.dispatchCorrection(issue);
		return { data: book.issues.find((i) => i.id === issue.id) };
	}
	private async operation(m: Member, req: Operation, guard: () => void): Promise<BoardReply> {
		guard();
		if (req.op === "knowledge_brief") {
			if (!this.knowledge) throw new Error("Shared knowledge not enabled");
			return { data: { brief: this.knowledge.brief(m.plan.id) } };
		}
		if (isKnowledgeOperation(req)) {
			if (m.plan.role === "reviewer") {
				if ("text" in req) throw new Error("Reviewer cannot write shared knowledge");
				if (!this.review?.discussion) throw new Error("Open diff page 0 before reading shared knowledge");
				await this.provider!.ready(undefined, this.assertBound(m).revision).finally(() => this.reconcileReview());
				guard();
			}
			return this.knowledgeRequest(m.plan.id, req, guard);
		}
		if (isCorrectionOperation(req)) return this.correctionRequest(m, req, guard);
		if (isTaskOperation(req)) {
			if (m.plan.role === "reviewer" && !this.review?.discussion)
				throw new Error("Open diff page 0 before task discussion");
			return this.taskRequest(m.plan.id, req, guard);
		}
		const v = this.verification;
		const binding = m.bound ? { candidateId: m.bound.candidateId, assignmentId: m.bound.assignmentId } : {};
		const actor = { actor: m.plan.id, generation: m.generation, ...binding };
		if (req.op === "read_review_candidate" || req.op === "submit_review" || req.op === "cancel_review_read")
			return this.reviewOperation(m, req, guard);
		if (m.plan.role === "reviewer") throw new Error("Reviewer cannot operate verifier or acceptance tools");
		if (req.op === "list_acceptance") {
			const acceptance = await this.listAcceptance();
			guard();
			return { acceptance };
		}
		if (req.op === "report_acceptance") {
			const a = this.acceptance;
			if (!a || !v) throw new Error("No structured criteria");
			if (req.kind === "implemented" ? m.plan.role !== "worker" : actor.actor !== this.verifierId)
				throw new Error("Unauthorized acceptance role");
			const source = req.kind === "verified" ? await v.provider.ready() : await v.provider.observe();
			guard();
			if (req.revision !== source.revision.token) throw new Error("Stale delivery revision");
			if (req.kind === "verified") await this.lane!.validate(source.revision, guard);
			guard();
			const changed = a.report(v, actor, source.revision, req);
			if (this.tracker && changed)
				this.milestone(
					[actor.actor, ...this.scopedMembers([req.criterionId])],
					`acceptance ${req.kind}`,
					`acceptance/${req.criterionId}/${req.kind === "implemented" ? "handoff" : "assessment"}`,
					JSON.stringify([req.kind, req.expectedCriterionRevision, deliveryIdentity(source.revision)]),
				);
			this.observed = source.revision;
			const row = a.snapshot(v, this.observed).rows.find((r) => r.criterion.id === req.criterionId)!;
			const to =
				req.kind === "implemented"
					? [this.verifierId]
					: req.kind === "gap"
						? this.corrections
							? ["coordinator"]
							: [row.criterion.owner, "coordinator"]
						: ["coordinator"];
			const projection = changed && this.tasks ? this.syncTasks() : undefined;
			if (!this.corrections && projection && req.kind === "gap") {
				for (const { owner } of this.tasks!.linked([req.criterionId])) if (owner) to.push(owner);
			}
			const warning = changed
				? this.notice(
						`${req.criterionId} r${row.criterionRevision}: @${actor.actor} reported ${req.kind} · ${req.note}${projection ? ` · ${projection}` : ""}`,
						[...new Set(to)],
					)
				: undefined;
			if (changed) this.emit();
			return { report: { row, changed, warning } };
		}
		if (!v || m.plan.role !== "verifier" || m.plan.id !== this.verifierId) throw new Error("Verifier only");
		if (req.op === "cancel_check")
			return { data: { cancelled: v.cancel("tool abort", { ...actor, nonce: req.nonce }) } };
		if (req.op === "run_verification_check") {
			const remainingMs =
				this.deadline === undefined
					? undefined
					: (this.endingAt ?? this.deadline) + this.opts.policy.finalMinutes * 60000 - this.mono();
			const receipt = await v
				.run({
					...actor,
					checkId: req.checkId,
					nonce: req.nonce,
					guard,
					remainingMs,
					validateInputs: this.dependencies?.softInputs(req.checkId).length
						? async (candidate, scope) => {
								const refs = this.dependencies!.softInputs(req.checkId).flatMap((id) => {
									const inputs = this.tasks!.inputs(id);
									if (!inputs.length) throw new Error(`Missing input for ${id}. Submit a fresh handoff`);
									return inputs;
								});
								await validateTaskInputs(v.provider, candidate, refs, this.runDir, scope);
							}
						: undefined,
					capture:
						this.acceptance || this.corrections
							? (revision) => {
									this.observed = revision;
									if (this.corrections) {
										this.corrections.retry();
										this.enforceOrder(req.checkId, revision);
									}
									guard();
									return {
										...(this.acceptance?.capture(req.checkId, v.checks.find((c) => c.id === req.checkId)!.required) ?? {
											bindings: [],
										}),
										...binding,
									};
								}
							: undefined,
				})
				.finally(() => {
					if (this.live()) this.syncTasks();
					this.pump();
					this.emit();
				});
			if (this.tracker && this.live()) {
				let current = true;
				try {
					guard();
				} catch {
					current = false;
				}
				this.trackCheck(receipt, current);
			}
			if (this.corrections) {
				try {
					this.corrections.observe(receipt);
					this.refreshCorrections(this.provider?.current(receipt.revision) ? receipt.revision : undefined);
				} catch (err) {
					this.opts.onNotice?.((err as Error).message);
				}
				if (this.live() && ["infra_error", "timed_out"].includes(receipt.status))
					this.notice(
						`${receipt.attemptId} ${receipt.checkId} ${receipt.status}. Investigate environment before requesting changes.`,
						["coordinator"],
					);
			}
			const { argv: _argv, setup, ...data } = receipt;
			return {
				data: {
					...data,
					...(this.corrections && receipt.status === "failed" ? { triage } : {}),
					...(setup ? { setup: { ...setup, argv: undefined } } : {}),
				},
			};
		}
		if (this.acceptance) throw new Error("Use report_acceptance, not submit_verification");
		if (req.op !== "submit_verification") throw new Error("Unsupported operation");
		const candidate = await v.provider.ready();
		guard();
		const revision = candidate.revision;
		if (req.revision !== revision.token) throw new Error("Stale revision");
		if (req.verdict === "sufficient") await this.lane!.validate(revision, guard);
		guard();
		if (v.busy || !v.provider.current(revision) || !matches(v, revision, req.attemptIds, req.verdict === "sufficient"))
			throw new Error("Cite exactly the latest current required attempts; sufficient requires eligible passes");
		const previous = this.judgment;
		if (
			previous?.revision === req.revision &&
			previous.verdict === req.verdict &&
			previous.note === req.note &&
			previous.attemptIds.join() === req.attemptIds.join()
		)
			return { data: previous };
		this.judgment = {
			...actor,
			revision: req.revision,
			attemptIds: [...req.attemptIds],
			verdict: req.verdict,
			note: req.note,
			at: new Date().toISOString(),
		};
		v.version++;
		this.milestone(
			[actor.actor],
			"verification judgment",
			"judgment",
			JSON.stringify([deliveryIdentity(revision), req.verdict]),
		);
		const warning = this.notice(`Verification ${req.verdict}: ${req.attemptIds.join(", ")} · ${req.note}`, [
			"coordinator",
		]);
		return { data: { ...this.judgment, warning } };
	}

	private handle: BoardHandler = async (member, req, capability) => {
		const m = this.members.get(member);
		if (!m) throw new Error(`@${member} is not a member of this swarm`);
		if (req.op === "model_request") {
			const a = m.account;
			const direct = req.reason === "direct";
			if (
				!capability ||
				m.capability !== capability ||
				!m.child ||
				m.child.exited ||
				m.stopping ||
				!this.live() ||
				a.nonces.has(req.nonce) ||
				req.fingerprint !== this.opts.gate.binding(m.route).fingerprint ||
				!this.opts.gate.current()
			)
				throw new Error("Invalid swarm model request");
			a.nonces.add(req.nonce);
			if (!direct || m.compacting !== m.child) this.fence(m, capability)();
			if (this.isLane(m)) this.assertBound(m);
			this.opts.gate.reconcile(this.coordinator());
			const key = (!direct && a.held) || this.reserve(m);
			if (!key) return { data: { allowed: false } };
			if (direct) a.direct = key;
			else {
				a.pending = key;
				a.pendingTurn = m.admitted;
				a.held = undefined;
			}
			a.sent.push(key);
			return { data: { allowed: true } };
		}
		const preview = req.op === "check_files" && capability && capability === m.previewCapability;
		const turn =
			this.plan.checks?.length || this.tasks
				? this.fence(m, capability, preview ? "previewCapability" : "capability")
				: undefined;
		const guard =
			turn && this.isLane(m)
				? () => {
						turn();
						this.assertBound(m);
					}
				: turn;
		guard?.();
		if (req.op !== "post" && req.op !== "park" && req.op !== "read") {
			if (!guard) throw new Error("No structured operations enabled");
			if (
				req.op === "knowledge_brief" ||
				req.op === "list_tasks" ||
				req.op === "check_files" ||
				req.op === "read_decisions" ||
				req.op === "search_knowledge"
			)
				return this.operation(m, req, guard);
			return this.operation(m, req, guard).finally(() => this.reconcileReview());
		}
		const admitted = m.admitted;
		const eligible = () =>
			!!this.tracker && !!capability && capability === m.capability && admitted === m.admitted && this.currentTurn(m);
		if (req.op === "post") {
			this.board.checkRules(member, req.draft.text ?? "");
			// Legacy board operations can arrive without a current turn capability.
			// Only attribute a worker post to an admitted turn during this append.
			let entry: BoardEntry;
			if (eligible()) this.postingTurn = this.board.last + 1;
			try {
				entry = this.board.postSync(member, req.draft);
			} finally {
				this.postingTurn = undefined;
			}
			m.posts++;
			// From a member's session (not a test's or the controller's post): the sign-off counts only
			// if the member's last command ended at the commit its checkout is at now.
			const rec = this.checkedAt.get(entry.seq);
			if (rec) rec.tested = rec.at !== undefined && req.tested === rec.at;
			// Without git: the workers' files were in its folder, unchanged, all through its last command.
			const cov = this.covered.get(entry.seq);
			if (cov) {
				const ran = req.ran;
				cov.tested =
					ran !== undefined && [...cov.team].every(([rel, fp]) => ran.before[rel] === fp && ran.after[rel] === fp);
			}
			const note = await this.signOffNote(entry);
			return note ? { entry, note } : { entry };
		}
		if (m.plan.role === "reviewer") {
			if (!this.review?.discussion) {
				if (req.op === "park") return { parked: true, unread: [] };
				throw new Error("Open read_review_candidate diff page 0 before reading discussion");
			}
			await this.provider!.ready(undefined, this.assertBound(m).revision).finally(() => this.reconcileReview());
			guard!();
			if (req.op === "read") {
				m.reads++;
				const page = this.board.readSync(req.since ?? this.board.cursors.get(member) ?? 0, member, req.limit);
				if (eligible()) this.delivered(m, page.entries, true);
				return { page };
			}
			if (this.review.terminal) return { parked: true, unread: [] };
		}
		if (req.op === "read") {
			m.reads++;
			const since = req.since ?? this.board.cursors.get(member) ?? 0;
			const page = this.board.readSync(since, member, req.limit);
			const note = page.entries.length
				? await this.behindNote(m)
				: "Nothing new. Do not poll the board: once your work is posted, call swarm_wait, and a mention wakes you.";
			guard?.();
			if (eligible()) this.delivered(m, page.entries, true);
			return note ? { page, note } : { page };
		}
		// park: if a mention landed after the member last read, hand it over instead of parking. It
		// is a wake within the turn: a read-only member's checkout follows the team branch, as on a wake.
		const unread = this.board.unreadFor(member);
		if (unread.length) {
			const entries = this.board.entries.filter((e) => unread.includes(e.seq));
			const assignment = this.isLane(m)
				? this.review!.wake(m.bound!)
				: guard && m.plan.role === "verifier" && this.lane
					? await this.prepareLane(m, guard)
					: this.checkoutNote(await this.followTeam(m, `wait-${m.wakes}-`));
			guard?.();
			const note = [assignment, this.knowledge?.brief(member)].filter(Boolean).join("\n\n");
			this.board.markRead(member, unread.at(-1)!);
			if (eligible()) this.delivered(m, entries, false);
			return note ? { parked: false, unread: entries, note } : { parked: false, unread: entries };
		}
		m.activity = req.reason ? `parked · ${req.reason}` : "parked until an @mention";
		if (eligible()) {
			const actor = { member, generation: m.generation };
			const { tasks, gap } = this.progressTasks();
			const roster = [...this.members.values()]
				.filter((x) => x.child && !x.child.exited && !x.stopping)
				.map((x) => x.plan.id);
			this.record({
				type: "park",
				...actor,
				turn: m.turns,
				edge: waitEdge(req.reason, actor, m.turns, roster, gap ? undefined : tasks),
			});
		}
		return { parked: true, unread: [] };
	};

	private onPost(e: BoardEntry): void {
		const author = this.members.get(e.from);
		if (e.from === "coordinator") this.lastCoordinatorPost = e.ts;
		if (
			!(e.from === "system" && e.kind === "alert" && !e.to.length && !e.wake && e.text.startsWith("Stall advisory · "))
		)
			this.lastActivity = e.ts;
		if (this.tracker && this.live()) {
			if (e.from === "coordinator" && e.kind === "message" && e.ref) this.record({ type: "answer", entry: e });
			if (author && this.postingTurn === e.seq && this.currentTurn(author)) {
				if (!this.tasks && e.kind === "result")
					this.milestone([e.from], "result handoff", "result", createHash("sha256").update(e.text).digest("hex"));
				if (
					author.plan.role === "worker" &&
					e.kind === "message" &&
					e.to.includes("coordinator") &&
					e.text.endsWith("?")
				) {
					const { tasks, gap } = this.progressTasks();
					if (!gap)
						this.record({
							type: "question",
							member: e.from,
							generation: author.generation,
							turn: author.turns,
							entry: e,
							owned: tasks?.filter((t) => t.owner === e.from).map((t) => t.id) ?? [],
						});
				}
			}
		}
		// A sign-off in subfolder mode speaks for the folders as they are now (later edits undo it), and
		// only if the verifier's folder holds the workers' files as they are.
		const report =
			!this.plan.checks?.length &&
			author?.plan.role === "verifier" &&
			e.kind === "result" &&
			e.to.includes("coordinator");
		if (report && this.noGit && author) {
			const team = this.teamFiles();
			const gap = this.coverage(author.plan.id, team);
			this.covered.set(e.seq, {
				state: this.workersState(),
				team: new Map([...team].map(([rel, versions]) => [rel, [...versions.keys()][0]!])),
				tested: true,
				...(gap ? { gap } : {}),
			});
		}
		// Read now, before anything else runs: the checkout the sign-off was made in.
		else if (report && author) this.checkedAt.set(e.seq, { at: headSync(author.cwd), tested: true });
		if (author) {
			this.coordinatorStreak.posts = 0;
			this.coordinatorStreak.refused = 0;
			author.lastProgressAt = e.ts;
			author.lastPost = e.seq;
			author.lastPostAt = e.ts;
			if (this.legacy?.member === e.from || this.stall?.member === e.from) this.clearStall();
		}
		for (const id of e.wake ?? e.to) {
			const target = this.members.get(id);
			if (target) this.record({ type: "unread", member: id, generation: target.generation });
			if (id === "coordinator") this.wakeCoordinator();
			else this.wake(id);
		}
		this.emit();
	}

	/**
	 * A mention of the coordinator: a coordinator wake is queued behind the same turn limit and
	 * budget as member wakes. Posts that arrive while the user's session is mid-turn stay unread
	 * until that turn ends and a new one is admitted, so a turn that finishes the run leaves them
	 * undelivered, and no turn starts outside the limits.
	 */
	private wakeCoordinator(): void {
		if (this.closing || this.phase === "stopped" || this.phase === "done" || this.stuckEnd) return;
		if (!this.board.unreadFor("coordinator").length) return;
		if (this.coordinatorQueued) return;
		this.coordinatorQueued = true;
		this.queue.push("coordinator");
		this.pump();
	}

	private deliverToCoordinator(triggerTurn: boolean): void {
		const unread = this.board.unreadFor("coordinator");
		if (!unread.length) return;
		const entries = this.board.entries.filter((e) => unread.includes(e.seq));
		this.board.markRead("coordinator", unread.at(-1)!);
		this.opts.onCoordinatorMention?.(entries, { triggerTurn });
	}

	/**
	 * The user's session started or settled a turn. Its turns count toward maxActiveTurns; call this
	 * before start() if the session is already mid-turn (it is, when swarm_plan starts the swarm).
	 */
	setCoordinatorBusy(busy: boolean): void {
		if (!busy) this.opts.gate.release();
		if (this.results) {
			// The run is over: the turn that was in flight at the end has settled (or a new one began).
			this.coordinatorFinal ??= this.coordinator();
			this.coordinatorBusy = busy;
			return;
		}
		this.coordinatorBusy = busy;
		// A wake queued for the coordinator waits for this turn to end (pump skips it while busy).
		if (busy) this.coordinatorTurn++;
		else {
			this.pump();
			this.endIfBudgetHeld();
		}
		this.emit();
	}

	/** The coordinator's usage in this run: its session totals when known, else the reported responses. */
	private coordinator(): Usage {
		return this.coordinatorFinal ?? this.opts.coordinatorUsage?.() ?? this.coordinatorUsage;
	}

	/**
	 * Usage of a completed coordinator response. With `coordinatorUsage` set, its totals replace the
	 * running sum; either way results.json is rewritten if the run already ended, as long as the
	 * coordinator turn in flight at the end has not settled.
	 */
	recordCoordinatorUsage(delta: Usage): void {
		if (this.coordinatorFinal) return;
		this.coordinatorUsage = addUsage(this.coordinatorUsage, delta);
		if (this.results) {
			this.results.members.coordinator = {
				...this.results.members.coordinator!,
				...this.coordinator(),
				...this.coordinatorModels(),
			};
			Object.assign(this.results, this.costStatus());
			this.results.totals = totals(
				Object.values(this.results.members).map((u) => ({ usage: u }) as unknown as MemberView),
			);
			try {
				this.board.writeJson("results.json", this.results);
				this.writeMembers();
			} catch (err) {
				this.opts.onNotice?.(`Could not save swarm results: ${(err as Error).message}`);
			}
		}
		this.emit();
	}

	/** Post as the coordinator (the user's session). */
	/** A post by the coordinator (the user's session), under the same board rules as members. */
	post(draft: Parameters<LocalBoard["postSync"]>[1]): BoardEntry {
		this.board.checkRules("coordinator", draft.text ?? "");
		const entry = this.board.postSync("coordinator", draft);
		this.coordinatorPosts++;
		return entry;
	}

	/** The coordinator's placeholder values, with the run's live finish rule. */
	private coordinatorVars(): Vars {
		const pm = this.plan.members.find((m) => m.role === "coordinator") ?? {
			id: "coordinator",
			role: "coordinator" as const,
			workspace: { kind: "session" as const },
			brief: "",
		};
		const vars = promptVars(this.plan, pm, this.root || this.opts.cwd, this.branch, this.noGit, this.root);
		return { ...vars, ...this.finishVars() };
	}

	/** The coordinator's prompt from SWARM.md (team, board, role: coordinator), for the user's session. */
	coordinatorPrompt(): string {
		return (
			memberSystemPrompt(this.prompts, "coordinator", this.coordinatorVars()) +
			this.criteriaBrief() +
			this.correctionGuide()
		);
	}

	coordinatorKnowledge(): string {
		return this.live() ? (this.knowledge?.brief("coordinator") ?? "") : "";
	}

	/**
	 * SWARM.md's `wake: coordinator`, sent with the board posts that wake the coordinator: the finish
	 * rule and the next action. Empty when a project switches the section off.
	 */
	coordinatorWake(): string {
		const wake = section(this.prompts, "wake: coordinator", this.coordinatorVars()) ?? "";
		return (
			(this.verification && !wake.includes(this.finishRule()) ? `${wake} ${this.finishRule()}` : wake) +
			this.criteriaBrief() +
			this.knowledgeNote("coordinator")
		);
	}

	/** Milliseconds left in a timed run; undefined without a time limit or before it starts. */
	timeLeftMs(): number | undefined {
		return this.deadline === undefined ? undefined : Math.max(0, this.deadline - this.mono());
	}

	/** A timed run's time left and finish window; undefined without a time limit or in the final round. */
	private timed(): { leftMs: number; warnMinutes: number } | undefined {
		const leftMs = this.timeLeftMs();
		return leftMs === undefined || this.ending ? undefined : { leftMs, warnMinutes: this.opts.policy.warnMinutes };
	}

	/** The coordinator's rule for swarm_finish right now, with the time left in a timed run. */
	finishRule(): string {
		const verifier = this.plan.members.find((m) => m.role === "verifier")?.id ?? "coordinator";
		const leftMs = this.timeLeftMs();
		return finishRule(
			verifier,
			this.noGit ? undefined : this.branch,
			leftMs === undefined ? undefined : { leftMs, warnMinutes: this.opts.policy.warnMinutes },
			!!this.verification,
			!!this.acceptance,
			this.review?.reviewer,
		);
	}

	/** {{finish}} and {{finish_now}} for the run right now. */
	private finishVars(): Vars {
		return { finish: this.finishRule(), finish_now: finishNow(this.timed()) };
	}

	/** Vars for a run-wide section (keep-going, time-warning, final), addressed to the coordinator. */
	private runVars(minutes?: number): Vars {
		const pm = this.plan.members.find((m) => m.role === "coordinator");
		const base = pm
			? promptVars(this.plan, pm, this.root, this.branch, this.noGit, this.root)
			: { branch: this.branch, goal: this.plan.goal };
		return {
			...base,
			...this.finishVars(),
			...(minutes !== undefined ? { minutes: Math.max(0, Math.round(minutes)) } : {}),
		};
	}

	/**
	 * The final round: post the SWARM.md final section to every member and the coordinator and stop
	 * nudging. The caller waits for the turns to settle, then stops the run.
	 */
	finalRound(): BoardEntry | undefined {
		this.ending = true;
		const text = section(this.prompts, "final", this.runVars());
		if (!text) return undefined;
		const to = this.board.roster.filter((id) => id !== "monitor");
		try {
			return this.board.postSync("system", { kind: "system", to, text });
		} catch {
			this.opts.onNotice?.("Could not post the final round to the board. The time limit still applies.");
			return undefined;
		}
	}

	/** True when no member is mid-turn or queued and the coordinator is idle. */
	idle(): boolean {
		return (
			!this.coordinatorBusy &&
			!this.coordinatorQueued &&
			this.queue.length === 0 &&
			[...this.members.values()].every((m) => !m.turnActive && !m.queued)
		);
	}

	// ── Wakes and turns ──────────────────────────────────────────────────────

	/** Synchronous receiver. The publisher owns notices and the history of active links. */
	onContractCommit(feed: ContractFeed): void {
		if (!this.dependencies || !this.live()) return;
		this.contractFeed = feed;
		this.reconcileSchedule();
	}

	private updateDependencies(changes: readonly ContractChange[] = []) {
		const v = this.verification;
		if (!v) return;
		const criteria = this.acceptance?.snapshot().rows.map((r) => r.criterion) ?? [];
		const required = v.checks.filter((c) => c.required).map((c) => c.id);
		for (const { checkId, key, waitingFor } of this.dependencies!.update(
			this.tasks!.scheduleRows(),
			criteria,
			required,
			changes,
		)) {
			const before = v.version;
			v.setDependencyState(checkId, key, waitingFor);
			if (this.scheduleStarted && v.version !== before) {
				this.pendingChecks.add(checkId);
				this.nominationNotice = undefined;
			}
		}
	}

	private reconcileSchedule(): void {
		if (!this.dependencies || !this.tasks || this.reconciling) return;
		this.reconciling = true;
		try {
			this.updateDependencies();
			const events = this.contractFeed?.contractChangesSince(this.contractCursor) ?? [];
			for (const change of [...events].sort((a, b) => a.sequence - b.sequence)) {
				if (change.sequence <= this.contractCursor) continue;
				this.updateDependencies([change]);
				this.contractIds.add(change.contractId);
				this.contractCursor = change.sequence;
			}
			// Invalidating proof can demote a row. Only publish runnable work after durable projection.
			const updates = this.tasks.sync(this.taskFacts());
			if (updates.length) this.updateDependencies();
			this.scheduleFailed = false;
			if (!this.live()) return;
			const rows = this.tasks.scheduleRows();
			const previous = this.ready;
			this.ready = readyTasks(this.plan.tasks!, rows);
			const notices: string[] = [];
			for (const [id, owner] of this.pendingEdits) {
				if (!this.ready.some((t) => t.id === id && t.owner === owner)) this.pendingEdits.delete(id);
			}
			for (const t of [...this.ready].sort(taskOrder)) {
				const old = previous.find((r) => r.id === t.id && r.owner === t.owner);
				if (old && !old.mockFor.some((id) => !t.mockFor.includes(id))) continue;
				if (!t.owner || t.owner === "coordinator") notices.push(t.id);
				else this.pendingEdits.set(t.id, t.owner);
			}
			this.reruns = [];
			const v = this.verification;
			if (v && this.completeDelivery && v.provider.current(this.completeDelivery)) {
				for (const id of this.pendingChecks) {
					const latest = v.latest(id);
					if (latest && v.provider.current(latest.revision) && v.dependencyCurrent(latest)) {
						this.pendingChecks.delete(id);
						continue;
					}
					if (v.waitingForInputs(id).length) continue;
					const needed = this.dependencies.producersFor(id);
					// A verifier may itself own a prerequisite. Its judgment must be able
					// to clear a scoped blocker before the verifier can submit that task.
					const incomplete = rows.some((row) => {
						if (row.submissionVersion || row.owner === this.verifierId) return false;
						if (needed.includes(row.id)) return true;
						const task = this.plan.tasks!.find((t) => t.id === row.id);
						return (
							task?.softDependsOn?.some((e) => e.checkIds.includes(id)) &&
							this.plan.members.some((m) => m.id === row.owner && m.role === "worker")
						);
					});
					if (incomplete) continue;
					this.reruns.push(id);
				}
			}
			if (this.review && (!this.review.current || !this.provider?.current(this.review.current.revision))) {
				if (this.reruns.length && this.nominationNotice !== this.reruns.join()) {
					if (
						!this.notice(
							`Nominate the current delivery for fresh checks: ${this.reruns.join(", ")} and renewed judgment.`,
							["coordinator"],
						)
					)
						this.nominationNotice = this.reruns.join();
				}
				this.reruns = [];
			}
			for (const t of [...this.ready].sort(taskOrder))
				if (t.owner && this.pendingEdits.has(t.id) && !this.holdTaskForCorrection(t.id)) this.wake(t.owner, "schedule");
			if (this.reruns.length) this.wake(this.verifierId, "schedule");
			if (notices.length)
				this.notice(`Ready for coordinator action or assignment: ${notices.join(", ")}. Use list_tasks.`, [
					"coordinator",
				]);
			if (!this.scheduleStarted) {
				this.scheduleStarted = true;
				for (const m of this.members.values())
					if (m.plan.role === "worker" && !rows.some((r) => r.owner === m.plan.id)) this.wake(m.plan.id);
			}
		} catch (err) {
			this.scheduleFailed = true;
			this.opts.onNotice?.(`Scheduling held: ${(err as Error).message}`);
		} finally {
			this.reconciling = false;
		}
		this.pruneScheduled();
		this.pump();
	}

	private hasScheduledWork(id: string) {
		return (
			!this.scheduleFailed &&
			((id === this.verifierId && this.reruns.length > 0) ||
				[...this.pendingEdits].some(([task, owner]) => owner === id && !this.holdTaskForCorrection(task)))
		);
	}

	private pruneScheduled() {
		for (const id of this.scheduleOnly) {
			if (this.hasScheduledWork(id)) continue;
			this.scheduleOnly.delete(id);
			this.bypasses.delete(id);
			this.queue = this.queue.filter((q) => q !== id);
			const m = this.members.get(id);
			if (m) m.queued = false;
		}
	}

	private chooseScheduledWake(candidates: readonly MemberId[]): MemberId {
		if (!this.dependencies) return candidates[0]!;
		return candidates[
			nextWake(
				candidates,
				this.ready.filter((t) => !this.holdTaskForCorrection(t.id)),
				this.bypasses,
			)
		]!;
	}

	private scheduledPrompt(m: Member) {
		if (!this.dependencies) return "";
		const id = m.plan.id;
		const lines: string[] = [];
		if (!this.briefed.has(id) && m.plan.role !== "reviewer") {
			this.briefed.add(id);
			lines.push(`Your brief: ${m.plan.brief}`);
		}
		for (const [task, owner] of this.pendingEdits)
			if (owner === id && !this.holdTaskForCorrection(task)) this.pendingEdits.delete(task);
		if (id === this.verifierId && this.reruns.length) {
			lines.push(`Run run_verification_check for ${this.reruns.join(", ")} on real inputs and renew your judgment.`);
			for (const check of this.reruns) this.pendingChecks.delete(check);
			this.reruns = [];
		}
		return lines.join("\n");
	}

	/** Queue one wake. Repeated mentions while queued or mid-turn collapse into this one. */
	wake(id: MemberId, cause: "ordinary" | "schedule" = "ordinary"): void {
		const m = this.members.get(id);
		if (
			!m?.child ||
			m.child.exited ||
			m.stopping ||
			m.state === "starting" ||
			this.phase === "stopped" ||
			this.phase === "done"
		)
			return;
		// A run ending because it cannot go on: its explanation names members, but wakes no one.
		if (
			this.stuckEnd ||
			(this.isLane(m) && !this.review?.assigned(id)) ||
			(m.plan.role === "reviewer" && this.review?.terminal)
		)
			return;
		if (cause === "ordinary") this.scheduleOnly.delete(id);
		if (!this.postingCorrection) this.correctionOnly.delete(id);
		else if (!m.queued && !m.turnActive) this.correctionOnly.add(id);
		if (m.turnActive || m.queued) return;
		if (cause === "schedule") this.scheduleOnly.add(id);
		m.queued = true;
		this.queue.push(id);
		this.pump();
	}

	private activeTurns(): number {
		let n = this.coordinatorBusy ? 1 : 0;
		for (const m of this.members.values())
			if (m.turnActive || (m.plan.role === "verifier" && this.verification?.busy)) n++;
		return n;
	}

	spent(): number {
		return (
			totals([...this.members.values()].map((m) => ({ usage: m.usage }) as MemberView)).costUsd +
			this.coordinator().costUsd
		);
	}

	private reserve(m: Member) {
		const key = `${this.runId}:${m.plan.id}:${m.generation}:${++m.account.sequence}`;
		return this.opts.gate.budget.reserve(key, this.opts.gate.binding(m.route).view) ? key : undefined;
	}
	private release(m: Member) {
		if (m.account.held) this.opts.gate.budget.cancelUnsent(m.account.held);
		m.account.held = undefined;
	}
	private affordable(id: MemberId) {
		const m = this.members.get(id);
		if (m?.compacting) return false;
		if (m?.account.held) return true;
		const route = id === "coordinator" ? "coordinator" : m?.route;
		return !!route && this.opts.gate.budget.canReserve(this.opts.gate.binding(route).view);
	}
	private canContinue() {
		this.opts.gate.reconcile(this.coordinator());
		const pending = this.queue.length ? this.queue : ["coordinator", ...this.members.keys()];
		return pending.some((id) => this.affordable(id));
	}
	/**
	 * Why no member can take another turn, or undefined while one can: none is mid-turn, and the
	 * budget has no room for even one more turn, or (with `gone`) no worker or verifier is running.
	 */
	private cannotGoOn(gone = true): string | undefined {
		if (this.ended || this.phase === "planned") return undefined;
		const ms = [...this.members.values()];
		if (ms.some((m) => m.turnActive || m.compacting || m.changing)) return undefined;
		if (!this.canContinue()) {
			const cap = this.opts.policy.budgetUsd ?? 0;
			return `the budget is spent ($${this.spent().toFixed(3)} of $${cap.toFixed(2)}), so no member can be woken`;
		}
		if (gone && !ms.some((m) => m.child && !m.child.exited && !m.stopping))
			return "no worker or verifier is running any more, so no one can be woken";
		return undefined;
	}

	/** What members have done so far: their last post, and the team branch's head or the workers' files. */
	private async progress(): Promise<string> {
		const last = Math.max(0, ...[...this.members.values()].map((m) => m.lastPost ?? 0));
		const posted = this.tasks ? `${last}:${this.tasks.serial}` : last;
		if (this.verification) {
			if (this.acceptance) await this.refreshAcceptance();
			const revision = this.acceptance
				? this.observed
				: (await this.verification.provider.observe().catch(() => undefined))?.revision;
			return `${posted}:${revision?.token}:${this.verification.version}:${this.acceptance?.serial ?? 0}:${this.review?.version ?? 0}:${this.corrections?.serial ?? 0}`;
		}
		return `${posted}:${this.noGit ? this.workersState() : await this.teamHead()}`;
	}

	/**
	 * True when nothing is left to happen on its own: no turn in progress or queued (the coordinator's
	 * included), no post waiting for a member or the coordinator to read it (the monitor retries those
	 * wakes), and no wake promised for when members stop.
	 */
	private settled(): boolean {
		if (!this.idle() || this.wakeWhenIdle) return false;
		if (this.board.unreadFor("coordinator").length) return false;
		return [...this.members.values()].every(
			(m) => !m.child || m.child.exited || m.stopping || this.isLane(m) || !this.board.unreadFor(m.plan.id).length,
		);
	}

	/**
	 * A run is stuck when swarm_finish was refused and then everyone stopped, with no wake pending:
	 * nobody will act again on their own. The monitor checks on each of its rounds (every 30 s by
	 * default), which leaves a turn that has just ended time for what follows it. Wake whoever can unblock it, with what the finish lacked:
	 * the coordinator when members have changed something since the refusal (so it can try again),
	 * otherwise the members the refusal names. At most STUCK_WAKES wakes in a run, never the same one
	 * twice with nothing changed in between; after that the run ends as one that cannot go on.
	 */
	private async checkStuck(): Promise<void> {
		const refused = this.stuck;
		if (!refused || this.checkingStuck || this.ended || this.finishing || !this.settled()) return;
		if (this.phase !== "running" && this.phase !== "stalled") return;
		this.checkingStuck = true;
		try {
			const progress = await this.progress();
			if (this.stuck !== refused || this.ended || this.finishing || !this.settled()) return;
			const running = (id: MemberId) => {
				const m = this.members.get(id);
				return id === "coordinator" || Boolean(m?.child && !m.child.exited && !m.stopping);
			};
			const named = [...new Set(refused.gaps.flatMap((g) => g.who))].filter(running);
			const changed = progress !== refused.progress;
			const who = changed || !named.length ? ["coordinator"] : named;
			const last = this.stuckWakes.at(-1);
			const again = last && last.progress === progress && last.who.join() === who.join();
			// The reasons name members; without the @, the post wakes only those it is for.
			const lacked = refused.gaps.map((g) => `- ${g.text.replace(/@([\w-]+)/g, "$1")}`).join("\n");
			if (again || this.stuckWakes.length >= STUCK_WAKES) {
				const woken = this.stuckWakes.map((w) => names(w.who)).join(", then ");
				await this.endStuck(
					`swarm_finish was refused, then every member stopped with nothing left to wake them${woken ? `, and waking ${woken} with the reason changed nothing that lets it finish` : ""}`,
				);
				return;
			}
			this.stuckWakes.push({ who, progress });
			const text = changed
				? `@coordinator every member has stopped since swarm_finish was refused for:\n${lacked}\n\n${this.acceptance ? `Progress since refusal. Inspect list_acceptance. ${this.finishRule()}` : "Members have posted or changed files since. If the verifier has now signed off on the latest work, call swarm_finish; otherwise @mention who must act."} Nothing else will wake anyone.`
				: `${names(who)} swarm_finish was refused, and every member has stopped, so the run is stuck until you act. It lacked:\n${lacked}\n\n${who[0] === "coordinator" ? "@mention the members who must act on it now." : "Do what it needs now, then post what you did and mention the coordinator."}`;
			if (this.acceptance || this.corrections) this.notice(text, who);
			else this.board.postSync("system", { kind: "system", to: who, text });
		} finally {
			this.checkingStuck = false;
		}
	}

	/** The coordinator is idle and the budget holds every member: nothing can happen, so end the run. */
	private endIfBudgetHeld(): void {
		if (this.coordinatorBusy) return;
		const why = this.cannotGoOn(false);
		if (why) void this.endStuck(why);
	}

	/**
	 * End a run that cannot go on (cannotGoOn, or finishes refused with no progress), once: stop it
	 * and say in plain words why, what is still missing for a finish, the budget left and what the
	 * user can do. The text goes on the board, to the user, and back to the coordinator's tool call.
	 */
	private endStuck(why: string): Promise<string> {
		this.stuckEnd ??= (async () => {
			const missing = await this.missing();
			const cap = this.opts.policy.budgetUsd;
			const spent = this.spent();
			const head = this.noGit ? undefined : await this.teamHead();
			const work = this.noGit
				? `the members' folders are copied into swarm-output/${this.runId}/`
				: `the team branch \`${this.branch}\`${head ? ` (at ${head.slice(0, 7)})` : ""} and the members' branches are kept`;
			const next = [
				...(cap && !this.canContinue() ? ["raise budgetUsd in .pi/swarm.json and start a new run"] : []),
				missing.length || this.verification
					? "check the work yourself (run its tests and the program) before you merge it"
					: "merge it: nothing was missing for a finish",
			];
			const text = [
				`The swarm stopped because it cannot go on: ${why}.`,
				missing.length ? `Still missing for a finish:\n${missing.map((u) => `- ${u}`).join("\n")}` : "",
				cap
					? `Spent $${spent.toFixed(3)} of the $${cap.toFixed(2)} budget ($${Math.max(0, cap - spent).toFixed(3)} left).`
					: `Spent $${spent.toFixed(3)}.`,
				`The work is not lost: ${work}. You can ${next.join(", or ")}.`,
			]
				.filter(Boolean)
				.join("\n\n");
			this.notice(text);
			this.stuckDetails = {
				reason: why,
				missing,
				spentUsd: Math.round(spent * 1e6) / 1e6,
				...(cap ? { budgetUsd: cap } : {}),
				explanation: text,
			};
			await this.stop(`Stopped: ${why}.`);
			this.opts.onNotice?.(text);
			return text;
		})();
		return this.stuckEnd;
	}

	/** What a finish needs that the run does not have yet, without waiting for turns to settle. */
	private async missing(): Promise<string[]> {
		return (await this.finishCheck(0)).filter((u) => !u.includes("still working"));
	}

	/**
	 * After each attempt by the coordinator to post, sent (`failed` undefined) or refused by the
	 * board's rules (`failed` is why): when the run cannot go on, end it; when the coordinator can
	 * post no more in this run, or has tried COORDINATOR_POSTS_PER_TURN times in this turn with no
	 * member posting, end its turn. Undefined when it may go on.
	 */
	async afterCoordinatorPost(failed?: string): Promise<{ note: string; endTurn: true } | undefined> {
		if (this.stuckEnd) return { note: stuckNote(await this.stuckEnd), endTurn: true };
		const why = this.cannotGoOn();
		if (why) return { note: stuckNote(await this.endStuck(why)), endTurn: true };
		if (this.ended) return undefined;
		if (this.coordinatorStreak.turn !== this.coordinatorTurn)
			this.coordinatorStreak = { turn: this.coordinatorTurn, posts: 0, refused: 0 };
		const streak = this.coordinatorStreak;
		const n = ++streak.posts;
		if (failed) streak.refused++;
		if (failed && this.board.postsLeft("coordinator") === 0)
			return {
				note: `You have used all of your posts for this run, so posting again cannot help. Your turn ends here. Members' posts still wake you: ${this.acceptance ? this.finishRule() : "call swarm_finish once the verifier has signed off on the latest work."}`,
				endTurn: true,
			};
		if (n < COORDINATOR_POSTS_PER_TURN) return undefined;
		const refused = streak.refused ? ` (${streak.refused} of them refused by the board)` : "";
		return {
			note: `That is ${n} posts in this turn${refused} with no reply from a member: members read them only once your turn ends, and their replies wake you then. Your turn ends here.`,
			endTurn: true,
		};
	}

	private pump(): void {
		if (!this.live() || this.reconciling) return;
		this.pruneScheduled();
		// The coordinator's wake waits while its session is mid-turn: it keeps its place in the queue.
		const deferred = this.queue.filter((id) => this.escalating.has(id));
		if (deferred.length) this.queue = this.queue.filter((id) => !this.escalating.has(id));
		const waiting = this.coordinatorBusy && this.queue.includes("coordinator");
		if (waiting) this.queue = this.queue.filter((q) => q !== "coordinator");
		try {
			this.admit();
		} finally {
			if (waiting) this.queue.unshift("coordinator");
			this.queue.unshift(...deferred);
		}
	}

	private admit(): void {
		while (this.queue.length && this.activeTurns() < this.opts.policy.maxActiveTurns) {
			this.pruneScheduled();
			if (!this.queue.length) return;
			this.opts.gate.reconcile(this.coordinator());
			const affordable = this.queue.filter((id) => this.affordable(id));
			if (!affordable.length) {
				if (this.queue.some((id) => this.members.get(id)?.compacting)) return;
				if (this.corrections && !this.opts.gate.budget.outstanding)
					for (const i of this.corrections.issues) {
						if (i.owner && this.queue.includes(i.owner) && this.pendingRepairs.has(i.id))
							try {
								this.guidance(i, "Budget spent");
							} catch (err) {
								this.opts.onNotice?.((err as Error).message);
							}
					}
				if (!this.budgetNoticed) {
					this.budgetNoticed = true;
					const cap = this.opts.policy.budgetUsd ?? 0;
					this.board.postSync("system", {
						kind: "system",
						text: `budget: $${this.spent().toFixed(3)} spent of $${cap.toFixed(2)}; no new turns will start. ${this.queue.length} wake(s) held.`,
					});
					this.opts.onNotice?.(
						`Swarm budget reached ($${this.spent().toFixed(3)} of $${cap.toFixed(2)}); wakes are held.`,
					);
				}
				this.endIfBudgetHeld();
				return;
			}
			const id = this.chooseScheduledWake(affordable);
			const index = affordable.indexOf(id);
			this.queue.splice(this.queue.indexOf(id), 1);
			this.bypasses.delete(id);
			this.scheduleOnly.delete(id);
			const admitted = () => {
				if (!this.dependencies) return;
				for (const skipped of affordable.slice(0, index))
					this.bypasses.set(skipped, (this.bypasses.get(skipped) ?? 0) + 1);
			};
			if (id === "coordinator") {
				this.coordinatorQueued = false;
				if (!this.board.unreadFor("coordinator").length || !this.opts.gate.hold()) continue;
				// Reserve the slot now; the session reports the turn's end with setCoordinatorBusy(false).
				admitted();
				this.coordinatorBusy = true;
				this.deliverToCoordinator(true);
				continue;
			}
			const m = this.members.get(id);
			if (!m) continue;
			m.queued = false;
			if (!m.child || m.child.exited || m.stopping) continue;
			if (this.isLane(m) && !this.review?.assigned(id)) continue;
			m.account.held ??= this.reserve(m);
			if (!m.account.held) continue;
			admitted();
			void this.startTurn(m);
		}
	}

	private criteriaBrief(member?: Member) {
		if (!this.acceptance) return "";
		const rows = this.acceptance.snapshot(this.verification, this.observed).rows;
		const labels = rows.map(
			(r) =>
				`${r.criterion.id} r${r.criterionRevision} @${r.criterion.owner} ${r.status}${r.assessmentCurrent && r.assessment?.kind === "gap" ? ` gap: ${r.assessment.note.slice(0, 120)}` : ""}`,
		);
		const action =
			member?.plan.role === "worker"
				? " Use report_acceptance kind implemented with a handoff note for your own work, not a pass." +
					(this.review
						? " Hand integrated files, reproduction commands and limitations to @coordinator for nomination. For fixes include finding IDs and reproducible cases; posts cannot close blockers."
						: "")
				: "";
		return `\n\nCurrent criteria: ${labels.join("; ")}. Use list_acceptance for authoritative requirements, revisions, assignments and gaps, not old briefs.${action}`;
	}

	private verificationBrief(m: Member) {
		if (m.plan.role === "reviewer")
			return "\n\nUse only the assigned candidate tools. Open diff page 0 before reading discussion. Board posts never decide a review.";
		const v = this.verification;
		if (!v || m.plan.role !== "verifier") return this.criteriaBrief(m);
		const batch = this.retesting();
		const { first, then } = reruns(batch, v.checks, this.acceptance?.snapshot());
		const order = batch.length
			? ` Correction order: ${[...first, ...then].join(" then ")}. Use list_corrections for versions. After verification cite ordered passes in close_correction for ${batch.map((i) => i.id).join(", ")}.`
			: "";
		const checks = v.checks
			.filter((c) => !this.acceptance || c.required || this.acceptance.bindings(c.id).length)
			.map((c) => {
				const r = v.latest(c.id);
				const missing = v.waitingForInputs(c.id);
				if (missing.length) return `${c.id} waiting_for_input: ${missing.join(", ")}`;
				return `${c.id} (${c.required ? "required" : "optional"}): ${r ? `${r.attemptId} ${!r.stale && v.provider.current(r.revision) ? r.status : "stale"}` : "not_run"}`;
			});
		if (this.acceptance)
			return `${this.criteriaBrief(m)}${order} Approved checks: ${checks.join("; ")}. Run required and linked checks using run_verification_check. Compare actual output against each expected behavior in pinned inputs. Use report_acceptance with criterionId, expectedCriterionRevision, revision.token, note and kind verified (cite exact latest linked passing attemptIds) or gap. Posts and Bash are not evidence.`;
		return `\n\n${order}Approved checks: ${checks.join("; ")}. Use run_verification_check with checkId, then submit_verification with revision.token, latest required attemptIds, verdict sufficient or gaps, and a note on real cases, coverage and limitations. Investigate in the pinned workspace; never modify candidate inputs. Bash and result posts do not satisfy either gate. Communicate results to @coordinator. Last judgment: ${this.judgment?.verdict ?? "none"}.`;
	}

	private async prepareLane(m: Member, guard: () => void) {
		try {
			await this.lane!.prepare(guard, this.review?.current?.revision);
			guard();
			const ws = this.lane!.current!;
			this.milestone([m.plan.id], "verification assignment", "lane", deliveryIdentity(ws.candidate.revision));
			if (this.acceptance || this.corrections) this.observed = ws.candidate.revision;
			this.refreshCorrections(ws.candidate.revision);
			return `Pinned judgment workspace: ${ws.cwd} · revision.token=${ws.candidate.revision.token}. Use cd there for hands-on checks.${this.verificationBrief(m)}`;
		} catch (err) {
			if (this.review) throw err;
			return `No pinned candidate yet: ${(err as Error).message}. Wait for a fresh handoff.${this.verificationBrief(m)}`;
		}
	}

	private taskBrief(m: Member) {
		if (!this.tasks) return "";
		const mine = this.tasks.list(m.plan.id, { op: "list_tasks", owner: "mine" }, this.taskFacts());
		const interests = mine.holdings
			?.slice(0, 16)
			.map((h) => `${h.taskId} ${h.status} ${h.mode} ${JSON.stringify(h.path)}`)
			.join(", ");
		const rows = mine.rows.filter((r) => r.state !== "done");
		if (this.dependencies) {
			const rank = (id: string) => {
				const i = this.ready.findIndex((t) => t.id === id);
				return i < 0 ? Infinity : i;
			};
			rows.sort((a, b) => rank(a.id) - rank(b.id) || taskOrder(a, b));
		}
		const labels = rows
			.slice(0, 8)
			.map(
				(r) =>
					`${r.id} v${r.version} ${r.state}${r.blocker && m.plan.role !== "reviewer" ? `: ${r.blocker.slice(0, 100)}` : ""}${r.waitingOn.length ? ` blocked by ${r.waitingOn.map((d) => d.id).join(",")}` : ""}`,
			);
		if (this.dependencies && m.plan.role !== "reviewer") {
			const all = this.tasks.snapshot(this.taskFacts()).rows;
			for (const row of rows) {
				for (const e of row.softDependsOn ?? []) {
					const producer = all.find((t) => t.id === e.id);
					labels.push(
						`${row.id} · approved mock from ${e.id}: ${e.contract} · ${e.checkIds.join(", ")} · ${producer?.submission?.note ?? "waiting for real input"}`,
					);
				}
				for (const id of this.contractIds) {
					const current = this.contractFeed?.activeContract(id);
					if (current?.taskIds.includes(row.id))
						labels.push(`${id} r${current.revision} · producer ${current.taskIds[0]}`);
				}
			}
		}
		return `\n\nYour outstanding tasks (${rows.length}): ${labels.join("; ") || "none"}. ${m.plan.role === "reviewer" ? "Open diff page 0 first. " : ""}${interests ? `File access: ${interests}. ` : ""}Use list_tasks for full details; do not reclaim owned work.`;
	}

	private knowledgeNote(actor: string) {
		const brief = this.knowledge?.brief(actor);
		return brief ? `\n\n${brief}` : "";
	}

	private wakeMessage(m: Member, latest?: Followed): string {
		if (m.bound) return this.review!.wake(m.bound) + this.taskBrief(m) + this.knowledgeNote(m.plan.id);
		const unread = this.board.unreadFor(m.plan.id);
		const which = unread.length ? `#${unread.join(", #")}` : "the board";
		const wake = section(this.prompts, "wake", {
			...promptVars(this.plan, m.plan, m.cwd, this.branch, this.noGit, this.root),
			...this.finishVars(),
		});
		return [
			`New posts for you on the swarm board: ${which}.`,
			this.checkoutNote(latest),
			wake,
			m.plan.role === "worker" ? this.criteriaBrief(m) : "",
			this.taskBrief(m),
			this.knowledge?.brief(m.plan.id),
		]
			.filter(Boolean)
			.join("\n\n");
	}

	/** Where a read-only member's checkout is after following the team branch, and what was kept. */
	private checkoutNote(latest: Followed | undefined): string | undefined {
		if (!latest) return undefined;
		const sha = latest.head.slice(0, 7);
		const at = latest.failed
			? `Your checkout could not be moved to ${sha}, the latest commit of \`${this.branch}\` (${latest.failed}); it is still at ${latest.at?.slice(0, 7) ?? "its last commit"}. Run git checkout --detach ${this.branch} there, then the committed tests as they are and the program on a real input; a sign-off must name ${sha}.`
			: `Your checkout is now at ${sha}, the latest commit of \`${this.branch}\`. Run the committed tests there as they are, and the program on a real input; a sign-off must name ${sha}.`;
		const kept =
			latest.kept.length && latest.keptIn
				? `Before moving it, the files you changed there and your files at paths that commit now tracks were put in ${latest.keptIn}: ${latest.kept.slice(0, 5).join(", ")}${latest.kept.length > 5 ? ` and ${latest.kept.length - 5} more` : ""}.`
				: undefined;
		return [at, kept].filter(Boolean).join("\n\n");
	}

	/** The team branch's latest commit, or undefined without one. */
	private teamHead(): Promise<string | undefined> {
		return git(this.root, "rev-parse", "--verify", "-q", `${this.branch}^{commit}`).catch(() => undefined);
	}

	/**
	 * For a read-only member reading the board mid-turn: its checkout moves only on a wake (or a
	 * swarm_wait that hands it posts), so say when the team branch has moved past it.
	 */
	private async behindNote(m: Member): Promise<string | undefined> {
		if (this.verification && m.plan.role === "verifier") return this.verificationBrief(m);
		if (m.plan.workspace.kind !== "readonly" || !m.worktree || this.noGit) return undefined;
		const head = await this.teamHead();
		const at = headSync(m.cwd);
		if (!head || at === head) return undefined;
		return `Your checkout is at ${at?.slice(0, 7) ?? "no commit"}, not at ${head.slice(0, 7)}, the latest commit of \`${this.branch}\`. To check ${head.slice(0, 7)}, run git checkout --detach ${this.branch} first; a sign-off counts only for the commit your checkout is at when you post it.`;
	}

	/**
	 * For the verifier's sign-off (a result to the coordinator): when its checkout was not at the
	 * team branch's latest commit, say so in the post's result. Such a sign-off does not count.
	 */
	private async signOffNote(e: BoardEntry): Promise<string | undefined> {
		if (this.verification && e.from === this.verifierId && e.kind === "result")
			return `Handoff posted. Only approved receipts and ${this.acceptance ? "report_acceptance" : "submit_verification"} count.`;
		const cov = this.covered.get(e.seq);
		if (cov) {
			if (cov.gap) return `This sign-off does not count: ${cov.gap.text}`;
			if (!cov.tested)
				return `This sign-off does not count: ${UNTESTED.replace("its folder", "your folder").replace("its last command", "your last command")} Run the checks there again now, then post your sign-off again.`;
			return undefined;
		}
		const rec = this.checkedAt.get(e.seq);
		if (!rec) return undefined;
		const at = rec.at;
		const head = await this.teamHead();
		if (!head) return undefined;
		const sha = head.slice(0, 7);
		if (at === head)
			return rec.tested
				? undefined
				: `Your checkout moved to ${sha} after your last command ran, so nothing you ran tested ${sha} and this sign-off does not count. Run the committed tests and the program there now, then post your sign-off again naming ${sha}.`;
		return `Your checkout is at ${at?.slice(0, 7) ?? "no commit"}, not at ${sha}, the latest commit of \`${this.branch}\`, so this sign-off does not count for ${sha}. Run git checkout --detach ${this.branch}, run the committed tests and the program there, and post your sign-off again naming ${sha}.`;
	}

	/**
	 * A read-only member's checkout follows the team branch: each time it is woken, the controller
	 * checks out the branch's latest commit there, detached, so the verifier tests what landed with
	 * no git of its own (a 9B model tried folders, new branches and remotes to reach it). Files it
	 * changed there, and its own files and repositories at paths the commit now tracks, are first
	 * put in a fresh folder under the run's `kept/` (see setAside); its other untracked files stay.
	 * When the checkout cannot be moved, the board and the wake message say why. Undefined when there
	 * is no commit to follow.
	 */
	private async followTeam(m: Member, label = `wake-${m.wakes}-`): Promise<Followed | undefined> {
		if (m.plan.workspace.kind !== "readonly" || !m.worktree || this.noGit) return undefined;
		const head = await this.teamHead();
		if (!head) return undefined;
		const at = await git(m.cwd, "rev-parse", "HEAD").catch(() => undefined);
		if (at === head) return { head, kept: [] };
		// A fresh folder of the controller's, outside the member's scratch: nothing it made can redirect the copies.
		let aside: Awaited<ReturnType<typeof setAside>> = { dir: undefined, kept: [] };
		try {
			aside = await setAside(m.cwd, head, join(this.runDir, "kept", m.plan.id), label);
			if (aside.error) throw new Error(`could not keep your files first: ${aside.error}`);
			await git(m.cwd, "checkout", "-q", "--force", "--detach", head);
			return { head, kept: aside.kept, keptIn: aside.dir };
		} catch (err) {
			const failed = ((err as { stderr?: string }).stderr || (err as Error).message).trim().split("\n")[0]!;
			this.board.postSync("system", {
				kind: "system",
				text: `@${m.plan.id}'s checkout could not follow \`${this.branch}\` to ${head.slice(0, 7)}: ${failed}`,
			});
			return { head, kept: aside.kept, keptIn: aside.dir, failed, at };
		}
	}

	private async startTurn(m: Member): Promise<void> {
		m.turnActive = true;
		this.record({ type: "turn", member: m.plan.id, generation: m.generation });
		m.wakes++;
		const turn = ++m.turns;
		m.bound = this.review?.assigned(m.plan.id);
		const gen = m.generation;
		const current = () => m.generation === gen && m.turns === turn && m.turnActive && !m.stopping && this.live();
		m.state = "working";
		m.activity = "woken";
		m.lastProgressAt = this.clock();
		m.cursorAtTurn = this.board.cursors.get(m.plan.id) ?? 0;
		m.lastError = undefined;
		this.emit();
		try {
			const pinned = this.lane && m.plan.role === "verifier";
			const guard = () => {
				if (!current()) throw new Error("Stale turn");
				if (this.isLane(m)) this.assertBound(m);
			};
			const note = pinned ? await this.prepareLane(m, guard) : "";
			if (m.plan.role === "reviewer") {
				const scope = new Scope(10000, guard);
				m.preparing = scope;
				try {
					await this.provider!.ready(scope, this.assertBound(m).revision);
				} finally {
					scope.close();
					m.preparing = undefined;
				}
			} else if (this.acceptance && !pinned) await this.refreshAcceptance();
			const latest = pinned || m.bound ? undefined : await this.followTeam(m);
			guard();
			let repairs = "";
			if (this.corrections && m.plan.role === "worker") {
				if ([...this.pendingRepairs.values()].includes(m.plan.id)) {
					const ready = await this.provider!.ready().catch(() => undefined);
					guard();
					for (const i of this.corrections.issues) {
						if (this.pendingRepairs.get(i.id) !== m.plan.id) continue;
						this.pendingRepairs.delete(i.id);
						if (ready && this.actionable(i, m.plan.id) && this.correctionLimit(i)) {
							this.guidance(i, this.correctionLimit(i)!);
							continue;
						}
						if (ready && this.actionable(i, m.plan.id)) repairs += `\n${this.instructions(i)}`;
					}
				}
				if (this.correctionOnly.delete(m.plan.id) && !repairs) {
					const unread = this.board.unreadFor(m.plan.id);
					if (unread.length) this.board.markRead(m.plan.id, unread.at(-1)!);
					m.wakes--;
					this.release(m);
					m.turnActive = false;
					m.state = "waiting";
					m.activity = "parked · obsolete correction";
					this.pump();
					this.emit();
					return;
				}
			}
			m.admitted = turn;
			const prompt = [this.wakeMessage(m, latest) + repairs, note, this.scheduledPrompt(m)]
				.filter(Boolean)
				.join("\n\n");
			const r = await m.child!.prompt(prompt, false);
			if (current() && r.disposition === "handled") {
				this.release(m);
				m.turnActive = false;
			}
		} catch (err) {
			if (!current()) return;
			this.release(m);
			m.turnActive = false;
			m.state = "waiting";
			m.activity = `wake failed: ${(err as Error).message}`;
			if (m.bound && this.review) {
				this.reconcileReview();
				if (this.review.assigned(m.plan.id) === m.bound) {
					this.review.failure = m.activity;
					this.notice(`${m.bound.candidateId} @${m.plan.id} ${m.activity}`, ["coordinator"]);
				} else this.wake(m.plan.id);
			}
		}
		this.pump();
		this.emit();
	}

	/** A final RPC can recover a missed reply. Never drop its reserve if the process is gone. */
	private async stopSession(m: Member) {
		const child = m.child;
		if (!child || child.exited) return;
		if (m.account.pending || m.account.direct) await this.sessionStats(m, true).catch(() => {});
		await child.stop(3000);
	}

	private async sessionStats(m: Member, final = false) {
		const child = m.child!;
		const a = m.account;
		const seq = a.sequence;
		const stats = await (final ? bounded(child.stats(), 1000) : child.stats());
		if (m.account !== a || m.child !== child || seq !== a.sequence) return;
		const cumulative = addUsage(m.baseUsage, { ...stats.tokens, costUsd: stats.cost });
		const delta = addUsage(cumulative, m.usage, -1);
		if (delta.costUsd < -1e-10) return;
		if (delta.input > 0 || delta.output > 0 || delta.costUsd > 1e-10 || delta.cacheWrite > 0 || delta.cacheRead > 0) {
			const key = a.direct ?? a.pending;
			const budget = this.opts.gate.budget;
			if (key) {
				budget.settle(key, delta);
				if (a.direct) a.direct = undefined;
				else a.pending = undefined;
			} else budget.charge(this.opts.gate.binding(m.route).view, delta);
			m.usage = cumulative;
		}
		m.contextTokens = stats.contextUsage?.tokens ?? m.contextTokens;
	}
	private reply(m: Member, kind: "direct" | "pending", usage?: PiUsage) {
		const a = m.account;
		const key = a[kind];
		if (!key || !usage) return;
		const delta = fromPiUsage(usage);
		if (!(delta.costUsd || delta.input || delta.output || delta.cacheRead || delta.cacheWrite)) return;
		this.opts.gate.budget.settle(key, delta);
		m.usage = addUsage(m.usage, delta);
		a[kind] = undefined;
		if (
			kind === "pending" &&
			this.tracker &&
			a.pendingTurn === m.admitted &&
			this.currentTurn(m) &&
			Number.isFinite(delta.costUsd) &&
			delta.costUsd >= 0
		)
			this.record({
				type: "reply",
				member: m.plan.id,
				generation: m.generation,
				request: key,
				input: delta.input,
				output: delta.output,
			});
	}
	private onEvent(m: Member, e: RpcEvent): void {
		this.opts.onMemberEvent?.(m.plan.id, e);
		switch (e.type) {
			case "agent_start":
				m.state = "working";
				break;
			case "tool_execution_start": {
				m.state = "tool";
				const args = JSON.stringify(e.args ?? {});
				m.activity = `${e.toolName}: ${args.length > 60 ? `${args.slice(0, 59)}…` : args}`;
				break;
			}
			case "tool_execution_end": {
				m.state = "working";
				if (e.isError) {
					m.toolErrors++;
					m.failedCalls.push(`${e.toolName}`);
					m.failedCalls = m.failedCalls.slice(-10);
				} else m.failedCalls = [];
				break;
			}
			case "tool_execution_start_args":
				break;
			case "message_end": {
				const msg = e.message as
					| { role?: string; usage?: PiUsage; content?: unknown; stopReason?: string; errorMessage?: string }
					| undefined;
				if (msg?.role === "assistant") this.reply(m, "pending", msg.usage);
				if (msg?.role === "assistant" && msg.stopReason === "error") {
					m.lastError = msg.errorMessage ?? "model error";
				}
				if (msg?.role === "assistant" && Array.isArray(msg.content)) {
					const text = msg.content
						.filter((c: { type?: string }) => c.type === "text")
						.map((c: { text?: string }) => c.text ?? "")
						.join("")
						.trim();
					if (text) m.recent = [...m.recent, text].slice(-5);
				}
				break;
			}
			case "compaction_end":
				this.reply(m, "direct", (e.result as { usage?: PiUsage } | undefined)?.usage);
				if (e.result && !e.aborted && !m.compacting && this.currentTurn(m))
					this.milestone([m.plan.id], "context compacted");
				break;
			case "agent_settled":
				void this.onSettled(m, Boolean(e.aborted));
				break;
		}
		this.emit();
	}

	private async onSettled(m: Member, aborted: boolean): Promise<void> {
		const generation = m.generation;
		const turn = m.turns;
		const stale = () => m.generation !== generation || m.turns !== turn || m.child?.exited || m.stopping;
		if (this.tracker && this.currentTurn(m))
			this.record({ type: "settle", member: m.plan.id, generation, turn, aborted });
		this.release(m);
		m.admitted = undefined;
		if (m.plan.role === "verifier" && this.verification?.busy) {
			this.verification.cancel("verifier settled");
			await this.verification.pending;
			if (stale()) return;
		}
		m.turnActive = false;
		m.state = m.stopping ? "stopped" : "waiting";
		if (m.plan.role === "reviewer" && this.review?.assigned(m.plan.id) === m.bound)
			this.skipDiagnosis("Reviewer settled without diagnosis");
		if (aborted && !m.stopping) m.activity = "aborted";
		else if (!m.activity.startsWith("parked")) m.activity = "parked";
		try {
			await this.sessionStats(m);
		} catch {
			// The child may be exiting; keep the last numbers.
		}
		if (stale()) return;
		if (m.lastError) {
			m.activity = `error: ${m.lastError.split("\n")[0]!.slice(0, 80)}`;
			m.toolErrors++;
		}
		this.writeMembers();
		if (this.acceptance) void this.refreshAcceptance();
		this.endIfBudgetHeld();
		// A post that raced with parking still gets its wake, but only after a turn that read the
		// board: a turn that failed before reading is left to the monitor's slower retry.
		const progressed = (this.board.cursors.get(m.plan.id) ?? 0) > m.cursorAtTurn;
		if ([...this.pendingRepairs.values()].includes(m.plan.id)) this.wake(m.plan.id);
		else if (m.bound && this.review?.assigned(m.plan.id) !== m.bound) this.wake(m.plan.id);
		else if (!m.stopping && progressed && this.board.unreadFor(m.plan.id).length) this.wake(m.plan.id);
		if (this.scheduleFailed && this.live()) this.reconcileSchedule();
		if (this.dependencies && this.hasScheduledWork(m.plan.id)) this.wake(m.plan.id, "schedule");
		this.pump();
		if (this.wakeWhenIdle && !this.ended && [...this.members.values()].every((x) => !x.turnActive && !x.queued)) {
			this.wakeWhenIdle = false;
			this.board.postSync("system", {
				kind: "system",
				to: ["coordinator"],
				text: "Every member has ended its turn. If the work is done and verified, call swarm_finish now.",
			});
		}
		this.emit();
	}

	// ── Monitor ──────────────────────────────────────────────────────────────

	private record(event: ProgressEvent) {
		this.tracker?.record({ ...event, ordinal: ++this.ordinal, mono: this.mono() });
	}
	private currentTurn(m: Member) {
		return (
			this.live() &&
			!m.stopping &&
			m.child &&
			!m.child.exited &&
			m.turnActive &&
			m.admitted === m.turns &&
			(!this.isLane(m) ||
				(m.bound &&
					this.review?.assigned(m.plan.id) === m.bound &&
					m.bound.generation === m.generation &&
					this.review.current &&
					this.provider?.current(this.review.current.revision)))
		);
	}
	private delivered(m: Member, entries: BoardEntry[], read: boolean) {
		this.record({ type: "delivery", member: m.plan.id, generation: m.generation, turn: m.turns, entries, read });
	}
	private milestone(ids: (string | undefined)[], label: string, slot?: string, identity?: string, assignment?: string) {
		if (!this.tracker) return;
		for (const id of new Set(ids)) {
			const m = id ? this.members.get(id) : undefined;
			if (!m || m.stopping || m.child?.exited) continue;
			this.record({
				type: "milestone",
				member: m.plan.id,
				generation: m.generation,
				label,
				slot,
				identity,
				assignment,
			});
		}
	}
	private taskMilestone(row: { id: string; owner?: string; state: string }) {
		if (["in_progress", "review", "verified", "done"].includes(row.state))
			this.milestone([row.owner], `${row.id} ${row.state}`, `${row.id}/${row.state}`);
	}
	private scopedMembers(criteria: string[]) {
		const owners =
			this.acceptance
				?.snapshot()
				.rows.filter((r) => criteria.includes(r.criterion.id))
				.map((r) => r.criterion.owner) ?? [];
		return [
			...owners,
			...(this.tasks?.linked(criteria) ?? []).map((t) => t.owner),
			this.verifierId,
			this.review?.reviewer,
		];
	}
	private progressTasks(): { tasks?: ProgressTask[]; gap?: boolean } {
		if (!this.tasks) return {};
		const committed = this.tasks.list("coordinator", { op: "list_tasks" });
		if (this.scheduleFailed || committed.gap) return { tasks: [], gap: true };
		const rows = this.tasks.scheduleRows();
		const ready = new Set(
			readyTasks(this.plan.tasks!, rows)
				.filter((t) => t.owner && !this.holdTaskForCorrection(t.id))
				.map((t) => t.id),
		);
		const versions = new Map(committed.rows.map((r) => [r.id, r.version]));
		return {
			tasks: rows.map((r) => ({
				id: r.id,
				owner: r.ownerAvailable ? r.owner : undefined,
				version: versions.get(r.id)!,
				waitingOn: r.waitingOn,
				ready: ready.has(r.id),
			})),
		};
	}
	private currentFailure(r: Readonly<Receipt>) {
		const v = this.verification;
		const counts = r.counts;
		if (
			!v ||
			r.status !== "failed" ||
			!this.assignedReceipt(r) ||
			v.provider.unsafe ||
			!v.dependencyCurrent(r) ||
			v.latest(r.checkId)?.attemptId !== r.attemptId ||
			(counts && (!counts.tests || !counts.fail || counts.skipped || counts.todo || counts.cancelled))
		)
			return false;
		// A newly bound criterion can leave all of an older receipt's bindings
		// individually valid while changing the scope of the check as a whole.
		const current = this.acceptance?.bindings(r.checkId) ?? [];
		if (current.length !== r.bindings.length || current.some((b) => !r.bindings.some((old) => sameBinding(old, b))))
			return false;
		const bindings = r.bindings.length ? r.bindings : [undefined];
		return bindings.every((b) => this.inScope(b) && v.currentFailure(r.attemptId, r.revision, b));
	}
	private trackCheck(r: Receipt, current: boolean) {
		if (r.status === "running") return;
		const scope = r.bindings.map((b) => `${b.criterionId} r${b.criterionRevision}`).sort();
		const ids = r.bindings.map((b) => b.criterionId);
		const taskIds = (this.tasks?.linked(ids) ?? []).map((t) => t.id).sort();
		const failed = current && this.currentFailure(r);
		const delivery = deliveryIdentity(r.revision);
		const test = failed && r.counts?.tests === 1 && r.counts.fail === 1 ? reportedTest(r.preview) : undefined;
		this.record({
			type: "check",
			receipt: {
				checkId: r.checkId,
				attemptId: r.attemptId,
				definitionId: r.definitionId,
				dependencyEpoch: r.dependencyEpoch,
				member: r.actor,
				scope,
				taskIds,
				failed,
				delivery,
				test,
			},
		});
		if (
			failed ||
			(current &&
				r.eligible &&
				this.assignedReceipt(r) &&
				this.provider?.current(r.revision) &&
				r.bindings.every((b) => this.inScope(b)))
		) {
			const members = ids.length ? this.scopedMembers(ids) : [r.actor];
			this.milestone(
				members,
				`check ${r.checkId} ${r.status}`,
				JSON.stringify(["check", r.checkId, scope, delivery, r.status]),
			);
		}
	}

	private candidates(input: MonitorInput) {
		const tracker = this.tracker;
		if (!tracker) return { ready: [], specific: false };
		const mono = this.mono();
		const rules = progressRules(this.opts.rules?.progress);
		const checks = this.verification;
		const corrections = this.corrections?.snapshot();
		const revision = this.observed;
		const facts = tracker.facts({
			mono,
			coordinatorAt: this.lastCoordinatorPost ?? this.startedAt,
			...this.progressTasks(),
			tip:
				revision?.kind === "git" && this.provider?.current(revision) && !this.provider.unsafe
					? revision.commit
					: undefined,
			checking: checks?.busy,
			currentFailures: checks?.checks.flatMap((c) => {
				const r = checks.latest(c.id);
				return r && this.currentFailure(r) ? [r.attemptId] : [];
			}),
			excluded: corrections?.observations
				.filter((o) => o.kind === "uncertain" || o.kind === "environment")
				.map((o) => o.attemptId),
			issues: corrections?.issues.map(({ id, stage, failureId, diagnosisUsed }) => ({
				id,
				stage,
				failureId,
				diagnosisUsed,
			})),
			members: [...this.members.values()].flatMap((m) => {
				if (!isSpawnedRole(m.plan)) return [];
				const id = m.plan.id;
				const review = this.review?.current;
				const lane = this.isLane(m);
				const access =
					!lane ||
					!!(
						review &&
						this.provider?.current(review.revision) &&
						m.bound &&
						this.review?.assigned(id) === m.bound &&
						m.bound.generation === m.generation &&
						review.criteriaVersion === this.acceptance?.criteriaVersion &&
						(m.plan.role !== "reviewer" || (this.review.discussion && !this.review.terminal))
					);
				const candidate = this.lane?.current?.candidate;
				const assigned = lane
					? access
					: m.plan.role === "verifier" && !!candidate && !!this.provider?.current(candidate.revision);
				return [
					{
						id,
						role: m.plan.role,
						generation: m.generation,
						turn: m.turns,
						available: access && !!m.child && !m.child.exited && !m.stopping,
						assigned,
						active: m.turnActive,
						queued: m.queued,
						compacting: !!m.compacting,
						pending: this.hasScheduledWork(id) || [...this.pendingRepairs.values()].includes(id),
					},
				];
			}),
		});
		const hits = checkProgress(input, facts, this.opts.rules);
		const keep = retainedKeys(facts, rules);
		const ready: ProgressFinding[] = [];
		for (const f of hits) {
			const { key, stall } = f;
			keep.add(key);
			let episode = this.episodes.get(key);
			const prior = episode?.report?.diagnosis;
			if (
				stall.diagnosis.kind === "repeat-question" &&
				prior?.kind === "repeat-question" &&
				prior.evidence.answer !== stall.diagnosis.evidence.answer
			)
				episode = undefined;
			if (!episode) this.episodes.set(key, { first: mono });
			if (stall.diagnosis.kind === "decision-conflict" || stall.diagnosis.kind === "wait-cycle") {
				if (!episode || mono - episode.first < rules.confirmMs) continue;
			}
			if (episode?.report)
				episode.report = { ...stall, alertSeq: episode.report.alertSeq, detectedAt: episode.report.detectedAt };
			ready.push(f);
		}
		for (const key of this.episodes.keys()) if (!keep.has(key)) this.episodes.delete(key);
		return { ready, specific: hits.length > 0 };
	}

	/** Board listeners run after append. A failed listener must never cause a second
	 * notice for the already durable entry. */
	private publish(stall: Omit<StallReport, "alertSeq">, key: string) {
		const diagnosis = stall.diagnosis;
		const text = diagnosis
			? `Stall advisory · ${stall.summary} ${evidenceLines(diagnosis, false).join(" · ")}. ${diagnosis.recommendation} Press Alt+T or run /swarm triage.`
			: `Stall: ${stall.summary} Rules hit: ${stall.rules.join(", ")}. Press alt+t or run /swarm triage.`;
		const author = !diagnosis && this.board.roster.includes("monitor") ? "monitor" : "system";
		const expected = this.board.last + 1;
		const index = this.board.entries.length;
		const episode = diagnosis ? this.episodes.get(key) : undefined;
		let entry: BoardEntry;
		try {
			entry = diagnosis
				? this.board.postSync("system", { kind: "alert", to: [], text }, { explicit: true })
				: this.board.postSync(author, { kind: "alert", text });
		} catch {
			const saved = this.board.entries[index];
			if (saved?.seq !== expected || saved.from !== author || saved.kind !== "alert" || saved.text !== text) {
				if (!episode?.warned && this.failedLegacy !== key) {
					if (episode) episode.warned = true;
					else this.failedLegacy = key;
					this.opts.onNotice?.("Stall alert could not be saved. The monitor will retry if it persists.");
				}
				return;
			}
			entry = saved;
		}
		const report = { ...stall, alertSeq: entry.seq };
		this.stalls.push({
			member: stall.member,
			rules: stall.rules,
			at: new Date(stall.detectedAt).toISOString(),
			alertSeq: entry.seq,
			...(diagnosis ? { kind: diagnosis.kind } : {}),
		});
		if (!this.live()) return;
		if (episode) episode.report = report;
		else {
			this.alerted.add(key);
			this.failedLegacy = undefined;
			this.legacy = report;
		}
		this.stall = report;
		this.phase = "stalled";
		try {
			this.opts.onAlert?.(structuredClone(report), entry);
		} catch {
			this.opts.onNotice?.(`Stall alert #${entry.seq} saved. Open /swarm triage to inspect it.`);
		}
	}

	runMonitor(): void {
		if (!this.live()) return;
		const now = this.clock();
		if (this.acceptance) void this.refreshAcceptance();
		else if (this.provider && this.verification && !this.verification.busy)
			void this.provider.observe().catch(() => {});
		this.monitorCheckedAt = now;
		const input: MonitorInput = {
			now,
			posts: this.board.entries,
			done: false,
			members: [...this.members.values()].map((m) => ({
				id: m.plan.id,
				state: m.state,
				lastProgressAt: m.lastProgressAt,
				failedCalls: m.failedCalls,
				unread:
					this.isLane(m) &&
					(!this.review?.assigned(m.plan.id) ||
						(m.plan.role === "reviewer" && (!this.review?.discussion || this.review.terminal)))
						? []
						: this.board.unreadFor(m.plan.id),
			})),
		};
		const finding = checkMonitor(input, this.opts.rules ?? DEFAULT_RULES);
		const last = this.board.last;
		for (const id of finding.rewake) this.wake(id);
		// A refused finish's recovery comes first: it says what the finish lacked, which a generic
		// keep-going nudge does not (timedNudges sends none while it is pending).
		void this.checkStuck();
		this.timedNudges(now);
		if (!this.live()) return;
		if (this.finishing || this.stuck || this.checkingStuck || this.ending) {
			for (const [key, episode] of this.episodes) if (!episode.report) this.episodes.delete(key);
			this.emit();
			return;
		}
		for (const row of input.members) {
			const m = this.members.get(row.id)!;
			row.state = m.state;
			row.lastProgressAt = m.lastProgressAt;
			if (this.board.last !== last) row.unread = this.board.unreadFor(row.id);
		}
		const { ready: candidates, specific } = this.candidates(input);
		const reports = candidates.flatMap((f) => this.episodes.get(f.key)?.report ?? []);
		const next = candidates.find((f) => !this.episodes.get(f.key)?.report);
		const idle = finding.key?.startsWith("idle:");
		if (this.legacy?.member === "coordinator" && (!idle || specific)) this.legacy = undefined;
		if (this.legacy && this.stall?.diagnosis && this.legacy.member !== finding.stall?.member) this.legacy = undefined;
		if (this.stall?.diagnosis) {
			this.stall = reports.find((r) => r.alertSeq === this.stall!.alertSeq) ?? this.legacy ?? reports[0];
		} else this.stall = this.legacy ?? reports[0];
		if (!this.stall && this.phase === "stalled") this.phase = "running";
		if (this.stall) this.phase = "stalled";
		if (finding.stall && finding.key && !this.alerted.has(finding.key) && (!idle || !specific))
			this.publish(finding.stall, finding.key);
		else if (next) this.publish(next.stall, next.key);
		this.emit();
	}

	/** Time warning before the deadline; keep-going for the coordinator when everyone is parked. */
	private timedNudges(now: number): void {
		// The deadline and the grace period run on the monotonic clock; `now` (wall) is for the board.
		const mono = this.mono();
		const left = this.deadline !== undefined ? this.deadline - mono : undefined;
		// Time is up: one final round, then stop once everyone is idle or the grace period ends.
		if (left !== undefined && left <= 0) {
			if (!this.ending) {
				this.finalRound();
				this.endingAt = mono;
			} else if (this.idle() || mono - (this.endingAt ?? mono) >= this.opts.policy.finalMinutes * 60_000) {
				void this.stop("Time limit reached");
			}
			return;
		}
		if (this.ending) return;
		const to = this.board.roster.filter((id) => id !== "monitor");
		if (left !== undefined && !this.warned && left <= this.opts.policy.warnMinutes * 60_000) {
			this.warned = true;
			const text = section(this.prompts, "time-warning", this.runVars(left / 60_000));
			if (text) this.board.postSync("system", { kind: "system", to, text });
			return;
		}
		if (!this.opts.policy.keepGoing || (left !== undefined && left <= 0)) return;
		// A refused finish is pending recovery (checkStuck): its wakes, which carry the reasons, or its end.
		if (this.stuck) return;
		// Everyone parked for a full monitor interval: send the coordinator back to work.
		const quietFor = Math.min(now - this.lastNudgeAt, now - (this.lastActivity ?? now));
		if (!this.idle() || quietFor < (this.opts.monitorIntervalMs ?? 30_000)) return;
		const text = section(this.prompts, "keep-going", this.runVars(left !== undefined ? left / 60_000 : undefined));
		if (!text) return;
		this.lastNudgeAt = now;
		this.board.postSync("system", { kind: "system", to: ["coordinator"], text });
	}

	private clearStall(): void {
		this.legacy = undefined;
		if (this.stall?.diagnosis) return;
		this.stall = undefined;
		if (this.phase === "stalled") this.phase = "running";
	}

	// ── Triage and control ───────────────────────────────────────────────────

	/** Steer unread posts into a member's session now, or wake it if parked. */
	async deliver(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} has no session`;
		const child = m.child,
			turn = m.admitted;
		if (
			this.isLane(m) &&
			(!this.review?.assigned(id) || (m.plan.role === "reviewer" && (!this.review?.discussion || this.review.terminal)))
		)
			return "Discussion deferred until candidate access";
		const unread = this.board.unreadFor(id);
		if (!unread.length) return `@${id} has nothing unread`;
		if (!m.turnActive) {
			this.wake(id);
			return `Woke @${id} for #${unread.join(", #")}`;
		}
		const guard = this.isLane(m) ? this.fence(m, m.capability) : undefined;
		if (guard) {
			await this.provider!.ready(undefined, this.assertBound(m).revision).finally(() => this.reconcileReview());
			guard();
			this.assertBound(m);
		}
		const entries = this.board.entries.filter((e) => unread.includes(e.seq));
		await m.child.send({
			type: "steer",
			message: `New board posts for you:\n\n${entries.map(formatEntry).join("\n\n")}${this.knowledgeNote(id)}`,
		});
		guard?.();
		if (guard) this.assertBound(m);
		this.board.markRead(id, unread.at(-1)!);
		if (this.tracker && child === m.child && turn === m.admitted && this.currentTurn(m))
			this.delivered(m, entries, false);
		this.clearStall();
		this.emit();
		return `Delivered #${unread.join(", #")} to @${id}`;
	}

	nudge(id: MemberId): string {
		const author = this.board.roster.includes("monitor") ? "monitor" : "system";
		const e = this.board.postSync(author, {
			to: [id],
			text: `@${id} reminder: read the board and post where you are.`,
		});
		return `Nudged @${id} (#${e.seq})`;
	}

	async compact(id: MemberId): Promise<string> {
		const m = this.members.get(id);
		if (!m?.child) return `@${id} has no session`;
		if (m.compacting || m.changing || m.stopping || !this.live()) return "Session unavailable";
		this.cancelMember(m, "compaction");
		const child = m.child;
		if (m.turnActive) await bounded(child.abort(), 1000).catch(() => {});
		if (child !== m.child || m.stopping || !this.live()) return "Member replaced or swarm stopped";
		m.compacting = child;
		try {
			await child.compact();
			if (child !== m.child || m.stopping || !this.live()) return "Member replaced or swarm stopped";
			this.milestone([id], "context compacted");
			await this.sessionStats(m).catch(() => {});
		} finally {
			if (m.compacting === child) {
				m.compacting = undefined;
				this.pump();
				this.endIfBudgetHeld();
			}
		}
		this.clearStall();
		this.emit();
		return `Compacted @${id}'s context`;
	}

	private cancelMember(m: Member, reason: string) {
		this.release(m);
		m.admitted = undefined;
		m.preparing?.cancel(reason);
		m.reading?.scope.cancel(reason);
		if (m.plan.role === "verifier") {
			this.verification?.cancel(reason);
			this.lane?.cancel(reason);
		}
	}

	private revoke(m: Member): void {
		this.record({ type: "revoke", member: m.plan.id, generation: m.generation });
		this.cancelMember(m, "member stopped or replaced");
		m.stopping = true;
		m.capability = undefined;
		m.previewCapability = undefined;
		m.compacting = undefined;
		m.queued = false;
		this.queue = this.queue.filter((q) => q !== m.plan.id);
		this.scheduleOnly.delete(m.plan.id);
		this.bypasses.delete(m.plan.id);
		this.briefed.delete(m.plan.id);
	}

	private eligible(m: Member | undefined): m is Member {
		if (
			m?.plan.role !== "worker" ||
			!this.live() ||
			!this.opts.gate.current() ||
			!this.plan.models?.workerEscalation ||
			m.route === "workerEscalation" ||
			m.changing ||
			m.compacting ||
			m.queued ||
			m.turnActive ||
			m.stopping ||
			m.state !== "waiting" ||
			!m.child ||
			m.child.exited
		)
			return false;
		return this.opts.gate.binding(m.route).fingerprint !== this.opts.gate.binding("workerEscalation").fingerprint;
	}
	private triage(stall: StallReport): StallReport {
		if (!this.eligible(this.members.get(stall.member))) return stall;
		const target = this.opts.gate.binding("workerEscalation").view;
		return {
			...stall,
			actions: [
				...stall.actions,
				{
					key: "e",
					label: "Escalate worker",
					description: `Fresh session on ${target.provider}/${fullModelId(target)} for this run`,
				},
			],
		};
	}
	requestWorkerEscalation(id: MemberId, issueId: string): Promise<Escalation> {
		if (!this.live()) return Promise.resolve("unavailable");
		const prior = this.escalations.get(issueId);
		if (prior) return prior.id === id ? prior.result : Promise.resolve("unavailable");
		const result = this.escalate(id);
		this.escalations.set(issueId, { id, result });
		return result;
	}
	private async escalate(id: string): Promise<Escalation> {
		const m = this.members.get(id);
		if (!this.eligible(m)) return "unavailable";
		const gate = this.opts.gate;
		gate.reconcile(this.coordinator());
		const key = `${this.runId}:${id}:${m.generation + 1}:1`;
		if (!gate.budget.reserve(key, gate.binding("workerEscalation").view)) return "budget";
		m.escalating = true;
		try {
			await this.changeMember(id, (member) => this.freshSession(member, key));
			if (m.account.sent.includes(key) || m.account.held === key) return "escalated";
			return "failed";
		} catch {
			this.revoke(m);
			m.state = "stopped";
			m.activity = "escalation failed";
			this.notice(`Could not start the approved escalation for @${id}. Worker stopped.`);
			this.opts.onNotice?.(m.activity);
			return "failed";
		} finally {
			if (m.account.held !== key && !m.account.sent.includes(key)) gate.budget.cancelUnsent(key);
			m.escalating = false;
			this.emit();
		}
	}
	private async changeMember(id: string, action: (m: Member) => Promise<string>): Promise<string> {
		const m = this.members.get(id);
		if (!m) return `@${id} is not a member`;
		while (m.changing) await m.changing.catch(() => {});
		if (!this.live()) return "Swarm is not running";
		if (this.isLane(m)) this.nominating?.scope.cancel("Lane stopped or replaced");
		if (this.review && m.plan.role === "reviewer") {
			this.review.unavailable = "stopped or being replaced";
			this.skipDiagnosis("Reviewer unavailable");
		}
		this.revoke(m);
		m.changing = action(m);
		try {
			return await m.changing;
		} finally {
			m.changing = undefined;
			this.reconcileSchedule();
		}
	}

	/** Abort and replace a member with a fresh session from its brief and the board. Worktree kept. */
	async replace(id: MemberId): Promise<string> {
		if (this.members.get(id)?.escalating) return "Worker escalation already in progress";
		return this.changeMember(id, (m) => this.freshSession(m));
	}
	private async freshSession(m: Member, escalation?: string) {
		const id = m.plan.id;
		await this.stopSession(m);
		await Promise.all([m.reading?.scope.finished, m.preparing?.finished]);
		if (m.plan.role === "verifier") await Promise.all([this.verification?.pending, this.lane?.pending]);
		if (!this.live()) return "Swarm is ending";
		m.history.push(this.generation(m));
		m.baseUsage = m.usage;
		m.generation++;
		m.account = requests();
		m.reason = escalation ? "escalation" : "replacement";
		if (escalation) {
			m.route = "workerEscalation";
			m.account.held = escalation;
			m.account.sequence = 1;
		}
		m.contextTokens = 0;
		m.recent = [];

		m.stopping = false;
		m.queued = false;
		m.turnActive = false;
		m.failedCalls = [];
		m.sessionDir = join(this.runDir, "sessions", `${id}-${m.generation}`);
		m.state = "starting";
		await this.spawnChild(m, this.server.path);
		if (!this.live() || !this.opts.gate.current() || m.child?.exited) {
			this.revoke(m);
			await m.child?.stop(2000);
			return "Swarm is ending";
		}
		if (this.review && m.plan.role === "reviewer") this.review.unavailable = undefined;
		this.review?.replace(id, m.generation);
		this.board.cursors.set(id, 0);
		this.clearStall();
		this.notice(`replaced @${id} with a fresh session on ${fullModelId(this.opts.gate.binding(m.route).view)}`);
		this.reconcileSchedule();
		this.wake(id);
		return `Replaced @${id}; it will re-read its brief and the board`;
	}

	recent(id: MemberId): string[] {
		return this.members.get(id)?.recent ?? [];
	}

	/** Stop one member (abort, then end its process). The board and its worktree stay. */
	async stopMember(id: MemberId): Promise<string> {
		return this.changeMember(id, async (m) => {
			if (!m.child) return `@${id} is not running`;
			if (m.turnActive) await bounded(m.child.abort(), 1000).catch(() => {});
			await this.stopSession(m);
			m.state = "stopped";
			m.activity = "stopped by you";
			if (!this.live()) return "Swarm is ending";
			this.notice(`stopped @${id}`, this.isLane(m) ? ["coordinator"] : []);
			this.emit();
			return `Stopped @${id}`;
		});
	}

	/**
	 * What still stands between the run and a finish, for swarm_finish: members with a turn in
	 * progress, no member work (a commit on the team branch, or files in each worker's folder), and no
	 * verifier sign-off that covers the latest work.
	 */
	async finishCheck(graceMs = this.opts.finishGraceMs ?? 10_000): Promise<string[]> {
		return (await this.finishGaps(graceMs)).map((u) => u.text);
	}

	private async assessment(graceMs: number, final = false): Promise<Assessment> {
		const gaps: Gap[] = [];
		const v = this.verification!;
		let candidate: Candidate | undefined;
		if (!final) await this.settle(graceMs);
		try {
			candidate = await v.provider.observe();
			if (final && this.output) {
				try {
					await v.provider.compareOutput(candidate, this.output);
				} catch (err) {
					gaps.push({ source: "delivery", id: "export", reason: (err as Error).message, who: ["coordinator"] });
				}
				const before = candidate.revision;
				candidate = await v.provider.observe();
				if (candidate.revision.token !== before.token)
					gaps.push({
						source: "delivery",
						id: "collection",
						reason: "Source changed during collection",
						who: ["coordinator"],
					});
			}
		} catch (err) {
			candidate = undefined;
			gaps.push({ source: "delivery", id: "source", reason: (err as Error).message, who: ["coordinator"] });
		}
		if (!final)
			for (const m of this.members.values())
				if (m.turnActive || m.queued || m.changing)
					gaps.push({ source: "readiness", id: m.plan.id, reason: `@${m.plan.id} is still working`, who: [] });
		if (v.busy) gaps.push({ source: "readiness", id: "check", reason: "Executor still working", who: [] });
		if (this.nominating)
			gaps.push({ source: "readiness", id: "nomination", reason: "Candidate capture still working", who: [] });
		if (this.acceptance || this.dependencies) this.observed = candidate?.revision;
		if (this.dependencies) {
			this.completeDelivery = candidate?.gaps.length ? undefined : candidate?.revision;
			this.reconcileSchedule();
			if (this.scheduleFailed)
				gaps.push({
					source: "readiness",
					id: "scheduling",
					reason: "Task projection unavailable",
					who: ["coordinator"],
				});
		}
		if (!final) {
			this.reconcileReview();
			if (this.live() && this.tasks) this.syncTasks(this.taskFacts(candidate?.revision, candidate?.gaps[0]?.reason));
		}
		this.refreshCorrections(
			candidate?.gaps.length || gaps.some((g) => g.source === "delivery") ? undefined : candidate?.revision,
		);
		return assess(v, this.verifierId, candidate, gaps, {
			corrections: this.corrections?.snapshot(),
			judgment: this.judgment,
			acceptance: this.acceptance?.snapshot(v, candidate?.revision),
			review: this.review?.snapshot(
				candidate?.gaps.length ? undefined : candidate?.revision,
				this.acceptance?.criteriaVersion,
			),
		});
	}

	private unmet(assessment: Assessment): Unmet[] {
		return assessment.gaps.map((g) => ({
			text: `${g.source}/${g.id}: ${g.reason}`,
			who: g.who,
		}));
	}

	private async settle(graceMs: number) {
		// A member that has just posted is often still ending its turn (parking): give turns in
		// progress the grace period to settle before counting them.
		const end = Date.now() + graceMs;
		const settling = () =>
			this.verification?.busy || [...this.members.values()].some((m) => m.turnActive || m.queued || m.changing);
		while (!this.closing && settling() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
	}

	/** finishCheck, with the members who can do something about each gap (none while turns run). */
	private async finishGaps(graceMs: number): Promise<Unmet[]> {
		if (this.verification) return this.unmet(await this.assessment(graceMs));
		const unmet: Unmet[] = [];
		await this.settle(graceMs);
		if (this.tasks && this.provider && this.live()) {
			const candidate = await this.provider.observe().catch(() => undefined);
			if (this.live()) this.syncTasks(this.taskFacts(candidate?.revision, candidate?.gaps[0]?.reason));
		}
		const busy = [...this.members.values()].filter((m) => m.turnActive || m.queued).map((m) => `@${m.plan.id}`);
		if (busy.length)
			unmet.push({
				text: `${busy.join(", ")} ${busy.length === 1 ? "is" : "are"} still working (a turn is in progress).`,
				who: [],
			});
		const verifier = this.plan.members.find((m) => m.role === "verifier")?.id;
		// Only a verifier's result post to the coordinator is a report: status updates and questions,
		// even ones naming a commit, are not.
		const reports = verifier
			? this.board.entries.filter((e) => e.from === verifier && e.kind === "result" && e.to.includes("coordinator"))
			: [];
		const workers = this.plan.members.filter((m) => m.role === "worker").map((m) => m.id);
		if (this.noGit) {
			// No commits to go by: each worker needs files in its folder, and the verifier a sign-off made
			// with those files, as they are now, in its own folder. Who handed off to whom does not matter:
			// the sign-off covers what the run delivers.
			for (const w of workers)
				if (!hasFiles(this.folderOf(w))) unmet.push({ text: `@${w}'s folder is empty.`, who: [w] });
			const gap =
				verifier && workers.some((w) => hasFiles(this.folderOf(w))) ? this.coverageGap(verifier, reports) : undefined;
			if (gap) unmet.push(gap);
		} else if (this.commit && this.plan.members.some((m) => m.role === "worker" && m.workspace.kind === "worktree")) {
			const head = await git(this.root, "rev-parse", this.branch).catch(() => this.commit);
			if (head === this.commit) {
				unmet.push({ text: `No member has landed a commit on \`${this.branch}\` yet.`, who: workers });
			} else if (verifier && head) {
				const gap = await this.signOffGap(verifier, reports, head);
				if (gap) unmet.push({ text: gap, who: [verifier] });
			}
		} else if (verifier && !reports.length) {
			unmet.push({
				text: `@${verifier} has not signed off yet (a post to @coordinator with kind result).`,
				who: [verifier],
			});
		}
		return unmet;
	}

	/**
	 * Coordinator reports the goal met: end the run. While the work is not done it is refused with
	 * the keep-going section: in a timed run before the time warning, and in any run while the finish
	 * check finds something missing (finishCheck). A blocker overrides both, and goes on the board and
	 * into results.json. Once the final round of a timed run has begun, a finish is always accepted.
	 * Only one finish is accepted: a second call, in the same turn or later, is refused.
	 */
	async finish(summary: string, blocker?: string): Promise<RunResults | FinishRefusal> {
		if (this.finishing || this.ended)
			return { refused: "swarm_finish was already called and the run is ending. Do not call it again." };
		this.finishing = true;
		try {
			return await this.tryFinish(summary, blocker);
		} finally {
			if (!this.closing) this.finishing = false;
		}
	}

	private async tryFinish(summary: string, blocker?: string): Promise<RunResults | FinishRefusal> {
		const reason = blocker?.trim();
		const left = this.timeLeftMs();
		const early = left !== undefined && !this.ending && left > this.opts.policy.warnMinutes * 60_000;
		const grace = this.ending ? 0 : (this.opts.finishGraceMs ?? 10000);
		const assessment = this.verification ? await this.assessment(grace) : undefined;
		const gaps = assessment ? this.unmet(assessment) : this.ending ? [] : await this.finishGaps(grace);
		const unmet = gaps.map((g) => g.text);
		// The run may have been stopped while the check waited for turns to settle.
		if (this.ended) return { refused: "The run ended while swarm_finish was checking it. Do not call it again." };
		const keep = () =>
			section(this.prompts, "keep-going", this.runVars(left === undefined ? undefined : left / 60_000)) ??
			"Keep improving the weakest results.";
		const blockerHint =
			"Only if a real blocker stops all useful work, call swarm_finish again with blocker set to the reason.";
		if (!reason && !this.ending && (early || unmet.length)) {
			if (early) {
				// The same early refusal twice in one turn ends it, as below: the time warning wakes it.
				const again = this.lastRefusal?.turn === this.coordinatorTurn && this.lastRefusal.unmet === "early";
				this.lastRefusal = { turn: this.coordinatorTurn, unmet: "early" };
				return {
					...(again ? { endTurn: true } : {}),
					refused: [
						`swarm_finish refused${again ? " again; your turn ends here" : ""}: about ${minutesOf(left)} of the run's ${this.opts.policy.timeLimitMinutes} minutes remain, and it is accepted only in the last ${this.opts.policy.warnMinutes}.`,
						keep(),
						blockerHint,
					].join("\n\n"),
				};
			}
			const key = unmet.join(" ");
			// Refused again with nothing new from members (no post, nothing landed): count it. A refusal
			// while members work does not count, since their turns are progress.
			const busy = unmet.some((u) => u.includes("still working"));
			const progress = await this.progress();
			// Once everyone has stopped, checkStuck takes it from here (a refusal while members work is
			// left to wakeWhenIdle).
			this.stuck = busy ? undefined : { progress, gaps };
			this.refusals = {
				progress,
				count: busy ? 0 : this.refusals.progress === progress ? this.refusals.count + 1 : 1,
			};
			const why =
				this.cannotGoOn() ??
				(this.refusals.count >= REFUSALS_WITHOUT_PROGRESS
					? `swarm_finish was refused ${this.refusals.count} times in a row, and no member posted or landed anything in between`
					: undefined);
			if (why) return { refused: stuckNote(await this.endStuck(why)), endTurn: true };
			if (this.lastRefusal?.turn === this.coordinatorTurn && this.lastRefusal.unmet === key) {
				return {
					refused: `swarm_finish refused again, and nothing has changed: ${key} Your turn ends here. Members' posts to you will wake you; ${this.acceptance ? this.finishRule() : "finish once they have landed and the verifier has reported."} ${blockerHint}`,
					endTurn: true,
				};
			}
			this.lastRefusal = { turn: this.coordinatorTurn, unmet: key };
			// Members still working may end their turns without posting to the coordinator: wake it then.
			if (unmet.some((u) => u.includes("still working"))) this.wakeWhenIdle = true;
			return {
				refused: [
					"swarm_finish refused: the work is not done yet.",
					unmet.map((u) => `- ${u}`).join("\n"),
					keep(),
					"Ask the members on the board for what is missing, then end your turn: their posts wake you. Do not claim in the summary that work was done or verified unless it was.",
					blockerHint,
				].join("\n\n"),
			};
		}
		if (reason && (early || unmet.length || assessment)) {
			this.earlyFinish = {
				...(early ? { minutesLeft: Math.round((left / 60_000) * 10) / 10 } : {}),
				...(unmet.length ? { unmet } : {}),
				blocker: reason,
			};
			this.notice(
				early
					? `@coordinator finished early, with about ${minutesOf(left)} minutes left, for a blocker: ${reason}`
					: `@coordinator finished early, before the work was done (${unmet.join(" ")}), for a blocker: ${reason}`,
			);
		}
		this.accepted = assessment;
		if (assessment) this.closing = true;
		try {
			this.board.postSync("coordinator", { kind: "result", text: summary });
		} catch (err) {
			if (!assessment && !this.tasks) throw err;
			this.opts.onNotice?.("Could not post finish summary; see results.json");
		}
		return this.shutdown("done", summary);
	}

	async stop(summary?: string): Promise<RunResults> {
		return this.shutdown("stopped", summary);
	}

	/** Ends the run once: every caller shares the same shutdown and gets the same results. */
	private shutdown(outcome: RunResults["outcome"], summary?: string): Promise<RunResults> {
		this.closing = true;
		this.tracker = undefined;
		this.episodes.clear();
		this.legacy = undefined;
		this.stall = undefined;
		this.nominating?.scope.cancel("Swarm ending");
		this.ended ??= Promise.resolve().then(() => this.doShutdown(outcome, summary));
		return this.ended;
	}

	private async doShutdown(outcome: RunResults["outcome"], summary?: string): Promise<RunResults> {
		if (this.phase === "planned" && this.startup) {
			// Stop children already launching, then account for every partially-created workspace.
			for (const m of this.members.values()) this.revoke(m);
			await Promise.allSettled([...this.members.values()].map((m) => m.child?.stop(2000)));
			await this.startup.catch(() => {});
		}
		clearInterval(this.monitorTimer);
		const atStop = this.verification && !this.accepted ? this.assessment(0) : undefined;
		this.queue = [];
		this.bypasses.clear();
		this.scheduleOnly.clear();
		const ms = [...this.members.values()];
		for (const m of ms) this.revoke(m);
		// A finish lets members' turns in progress end first (a commit half done is not cut off), for a
		// short grace period; /swarm stop and the time limit stop them now.
		const grace = outcome === "done" ? (this.opts.finishGraceMs ?? 10_000) : 0;
		const working = ms.filter((m) => m.turnActive);
		if (grace > 0 && working.length) {
			this.notice(
				`Finishing: waiting up to ${Math.round(grace / 1000)}s for ${working.map((m) => `@${m.plan.id}`).join(", ")} to end ${working.length === 1 ? "its turn" : "their turns"}.`,
			);
			const end = Date.now() + grace;
			while (Date.now() < end && ms.some((m) => m.turnActive)) await new Promise((r) => setTimeout(r, 100));
		}
		await Promise.allSettled(
			ms.map(async (m) => (m.turnActive && m.child ? bounded(m.child.abort(), 1000) : undefined)),
		);
		await Promise.allSettled(ms.map((m) => this.stopSession(m)));
		await this.verification?.pending;
		await this.nominating?.scope.finished;
		await Promise.all(ms.flatMap((m) => [m.preparing?.finished, m.reading?.scope.finished]));
		await this.lane?.close();
		this.accepted ??= await atStop;
		for (const m of ms) {
			m.state = "stopped";
			m.activity = outcome === "done" ? "done" : "stopped";
		}
		await this.server.close();
		const trees = ms.flatMap((m) => (m.worktree ? [m.worktree] : []));
		const cleaned = trees.length ? await cleanupWorktrees(this.root, trees) : { removed: [], kept: [] };
		if (this.commit && !this.verification)
			this.branchHead = await git(this.root, "rev-parse", this.branch).catch(() => undefined);
		const moved = await this.checkCheckout();
		// Every end of a run collects: the folders hold the run's work, whoever ended it.
		// A failed copy must not keep the run from ending: it is reported instead.
		if (this.noGit) {
			try {
				if (this.previewProvider) await this.previewOutputs();
				this.output = this.collectOutputs();
			} catch (err) {
				const dir = join(this.opts.cwd, "swarm-output", this.runId);
				this.output = { dir, copied: [], skipped: [], error: (err as Error).message };
			}
		}
		if (this.verification) {
			const final = await this.assessment(0, true);
			const revision = final.candidate?.revision;
			if (revision?.kind === "git") this.branchHead = revision.commit;
			for (const m of ms)
				if (m.child && !m.child.exited)
					final.gaps.push({
						source: "readiness",
						id: m.plan.id,
						reason: "Could not confirm child termination",
						who: ["coordinator"],
					});
			const endedBy = outcome !== "done" ? outcome : this.earlyFinish?.blocker;
			this.finalFacts = {
				completion: disposition(final, this.accepted, endedBy),
				verification: final.verification,
				...(final.corrections ? { corrections: final.corrections } : {}),
				...(final.acceptance ? { acceptance: final.acceptance } : {}),
				...(final.review ? { review: final.review } : {}),
			};
		} else if (this.plan.checks?.length) {
			const review = this.review?.snapshot();
			this.finalFacts = {
				...(review ? { review } : {}),
				...(this.corrections ? { corrections: this.corrections.snapshot() } : {}),
				...(this.acceptance ? { acceptance: this.acceptance.snapshot() } : {}),
				completion: {
					status: "incomplete",
					gaps: [
						{ source: "lifecycle", id: "startup", reason: summary ?? "Failed start", who: ["coordinator"] },
						...(review?.gaps ?? []),
					],
				},
				verification: {
					checks: this.plan.checks.map((c) => ({
						checkId: c.id,
						required: c.required,
						state: "not_run",
						eligible: false,
					})),
				},
			};
		}
		if (this.tasks) {
			let revision = this.finalFacts?.completion?.revision;
			let unavailable = this.finalFacts?.completion?.gaps.find((g) => g.source === "delivery")?.reason;
			if (!this.verification && this.provider) {
				try {
					const candidate = await this.provider.observe();
					revision = candidate.revision;
					unavailable = candidate.gaps[0]?.reason;
					if (revision.kind === "git") this.branchHead = revision.commit;
					if (this.output) {
						await this.provider.compareOutput(candidate, this.output);
						if ((await this.provider.observe()).revision.token !== revision.token)
							unavailable = "Worker inputs changed during export";
					}
				} catch (err) {
					unavailable = (err as Error).message;
				}
			}
			const facts = this.taskFacts(revision, unavailable ?? (revision ? undefined : "No final delivery"));
			this.syncTasks(facts);
			// Pin board details to the same final delivery as results.json, including export failures.
			this.finalTasks = { summary: this.tasks.summary(facts), snapshot: this.tasks.snapshot(facts) };
		}
		this.phase = outcome === "done" ? "done" : "stopped";
		this.stall = undefined;
		const out = this.output;
		const trail = out
			? `${out.copied.length} files collected in ${out.dir}${out.skipped.length ? `; kept the existing ${out.skipped.join(", ")} (not overwritten)` : ""}${out.error ? `; collecting failed: ${out.error}` : ""}`
			: `worktrees removed ${cleaned.removed.length}${cleaned.kept.length ? `, kept ${cleaned.kept.map((k) => `${k.worktree.member} (${k.reason})`).join(", ")}` : ""}`;
		const line = `${outcome === "done" ? "done" : "stopped"} · ${this.costStatus().costIncomplete ? "cost incomplete" : `$${this.spent().toFixed(3)}`} · ${trail}`;
		if (this.finalFacts) {
			if (moved) this.notice(moved);
			const review = this.finalFacts.review;
			const warning = this.notice(
				`${completionText(this.finalFacts.completion)} ${review ? `Review ${review.candidateId ?? "not nominated"}: ${review.verdict ?? "incomplete"}. ` : ""}${line}`,
			);
			if (review && warning) review.notificationFailures.push(warning);
		} else if (this.tasks) {
			this.notice(line);
			if (moved) this.notice(moved);
		} else {
			this.board.postSync("system", { kind: "system", text: line });
			if (moved) this.board.postSync("system", { kind: "system", text: moved });
		}
		const results = this.writeResults(outcome, summary, cleaned);
		// Ended with the coordinator idle: its usage is final now. Mid-turn (swarm_finish, or a stop
		// while it works), that turn still counts until it settles.
		if (!this.coordinatorBusy) this.coordinatorFinal = this.coordinator();
		this.emit();
		return results;
	}

	/**
	 * Compare the user's checkout with how the run found it. Returns a warning for the board when
	 * it changed, or undefined. Members' git is pinned to their own worktrees, so a change here comes
	 * from a command the guardrail could not see, from the coordinator (the user's own session) or
	 * from the user.
	 */
	private async checkCheckout(): Promise<string | undefined> {
		const c = this.checkout;
		if (!c) return undefined;
		const after = await checkoutState(c.root, `refs/heads/swarm/${this.runId}/`).catch(() => undefined);
		if (!after) return undefined;
		c.after = after;
		c.changes = checkoutChanges(c.before, after);
		if (!c.changes.length) return undefined;
		const back = c.before.branch ? `git switch ${c.before.branch}` : `git switch --detach ${c.before.head ?? "HEAD"}`;
		return `⚠ Your checkout at ${c.root} changed during the run: ${c.changes.join("; ")}. Check it with git status before you merge (${back} returns HEAD to where it was).`;
	}

	private rosterModels() {
		const models = Object.entries(this.plan.models ?? {}).filter(([role]) => role !== "workerEscalation");
		return new Set(models.map(([, r]) => JSON.stringify([r.provider, fullModelId(r)]))).size <= 1
			? fullModelId(this.plan.model)
			: models.map(([role, r]) => `${role} ${r.provider}/${fullModelId(r)}`).join(", ");
	}
	private outstanding(m: Member) {
		return m.account.sent.reduce((total, key) => total + this.opts.gate.budget.estimate(key), 0);
	}
	private generation(m: Member): ModelGeneration {
		return {
			generation: m.generation,
			reason: m.reason,
			model: this.opts.gate.binding(m.route).view,
			attempts: m.account.sent.length,
			usage: addUsage(m.usage, m.baseUsage, -1),
			outstandingUsd: this.outstanding(m),
		};
	}
	private memberModels(m: Member) {
		const current = this.generation(m);
		return { model: current.model, generations: [...m.history, current] };
	}
	private coordinatorModels() {
		const gate = this.opts.gate;
		const model = gate.binding("coordinator").view;
		const initial: ModelGeneration = {
			generation: 1,
			reason: "initial",
			model,
			attempts: gate.attempts,
			usage: this.coordinator(),
			outstandingUsd: gate.outstanding,
		};
		return { model, generations: [initial] };
	}
	private costStatus() {
		const gate = this.opts.gate;
		const outstandingUsd =
			gate.outstanding +
			[...this.members.values()].reduce(
				(sum, m) => sum + this.outstanding(m) + m.history.reduce((n, h) => n + h.outstandingUsd, 0),
				0,
			);
		return {
			outstandingUsd,
			costIncomplete:
				gate.budget.incomplete ||
				outstandingUsd > 0 ||
				Object.entries(this.plan.models ?? {}).some(([role, r]) => role !== "workerEscalation" && !r.priceKnown),
		};
	}
	private writeMembers(): void {
		this.board.writeJson("members.json", [
			{ id: "coordinator", role: "coordinator", usage: this.coordinator(), ...this.coordinatorModels() },
			...[...this.members.values()].map((m) => ({
				...this.memberModels(m),
				id: m.plan.id,
				role: m.plan.role,
				state: m.state,
				cwd: m.cwd,
				branch: m.worktree?.branch,
				sessionDir: m.sessionDir,
				usage: m.usage,
				wakes: m.wakes,
				turns: m.turns,
				toolErrors: m.toolErrors,
			})),
		]);
	}

	private writeResults(
		outcome: RunResults["outcome"],
		summary?: string,
		cleaned: { removed: Worktree[]; kept: { worktree: Worktree; reason: string }[] } = { removed: [], kept: [] },
	): RunResults {
		const end = this.clock();
		const model = this.plan.model;
		const members: RunResults["members"] = {};
		for (const m of this.members.values()) {
			members[m.plan.id] = {
				...this.memberModels(m),
				...m.usage,
				wakes: m.wakes,
				turns: m.turns,
				toolErrors: m.toolErrors,
				posts: m.posts,
				reads: m.reads,
			};
		}
		const silent = [...this.members.values()].filter((m) => m.posts === 0).map((m) => m.plan.id);
		members.coordinator = {
			...this.coordinatorModels(),
			...this.coordinator(),
			wakes: 0,
			turns: 0,
			toolErrors: 0,
			posts: this.coordinatorPosts,
			reads: 0,
		};
		const results: RunResults = {
			...this.costStatus(),
			...this.finalFacts,
			...(this.knowledge?.sequence
				? {
						knowledge: {
							schemaVersion: 1,
							path: "knowledge.json",
							sequence: this.knowledge.sequence,
							activeCount: this.knowledge.activeCount,
							notificationFailures: [...this.knowledgeNotificationFailures],
						},
					}
				: {}),
			...(this.finalTasks ? { tasks: this.finalTasks.summary } : {}),
			runId: this.runId,
			swarm: this.plan.id,
			goal: this.plan.goal,
			model: fullModelId(model),
			provider: model.provider,
			...(model.pin ? { pin: model.pin } : {}),
			outcome,
			...(summary ? { summary } : {}),
			...(this.stuckDetails ? { cannotGoOn: this.stuckDetails } : {}),
			startedAt: new Date(this.startedAt).toISOString(),
			endedAt: new Date(end).toISOString(),
			wallMs: end - this.startedAt,
			...(this.commit ? { commit: this.commit } : {}),
			policy: this.opts.policy,
			members,
			totals: totals(Object.values(members).map((u) => ({ usage: u }) as unknown as MemberView)),
			posts: this.board.entries.length,
			silent,
			branch: { name: this.branch, ...(this.branchHead ? { commit: this.branchHead } : {}) },
			prompts: { sources: this.prompts.sources, hash: this.prompts.hash },
			stalls: this.stalls,
			...(this.output ? { output: this.output } : {}),
			...(this.earlyFinish ? { earlyFinish: this.earlyFinish } : {}),
			...(this.checkout ? { checkout: this.checkout } : {}),
			worktrees: {
				removed: cleaned.removed.map((w) => w.path),
				kept: cleaned.kept.map((k) => ({ path: k.worktree.path, reason: k.reason })),
			},
		};
		this.results = results;
		try {
			this.board.writeJson("results.json", results);
			this.writeMembers();
		} catch (err) {
			this.opts.onNotice?.(`Could not save swarm results: ${(err as Error).message}`);
		}
		return results;
	}
}
