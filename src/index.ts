// Pi /swarm extension: the coordinator side, loaded into the user's own Pi session.
// `/swarm <goal>` asks the session's model to propose a plan through swarm_plan; on Start the
// controller spawns the members. `/swarm demo <scene>` drives the same screens from fixtures.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Box, type Component, Markdown, Text, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AcceptanceSnapshot, Amendment } from "./controller/acceptance.ts";
import { type Completion, completionText } from "./controller/completion.ts";
import { type ControllerOptions, type RunResults, SwarmController } from "./controller/controller.ts";
import { hasCommit, repoRoot } from "./controller/git.ts";
import { coordinatorCorrections, registerCorrectionTools } from "./correction-tools.ts";
import { SCENES, type Scene } from "./fixtures/gguf-peek.ts";
import { parseBash } from "./guard.ts";
import { knowledgeGuide, knowledgeTools, registerKnowledgeTools } from "./knowledge-tools.ts";
import { formatEntry, formatPage, knowledgeRefresh, postedText } from "./member.ts";
import { chooseAdvice, memoryContext } from "./memory/context.ts";
import { MemoryReview } from "./memory/review.ts";
import { ModelGate } from "./model-gate.ts";
import {
	buildPlan,
	hasFileAccess,
	hostedModelFrom,
	MAX_WORKERS,
	type PlanInput,
	planningPrompt,
	preflight,
	relativeBriefs,
	type SessionModel,
	savedPlanInput,
} from "./plan.ts";
import { DEFAULT_POLICY, loadPolicy, type SwarmPolicy } from "./policy.ts";
import { buildLivePlan } from "./sizing.ts";
import { FixtureSource, type SwarmSource } from "./source.ts";
import { enabledTaskTools, fileAccessGuide, registerTaskTools, taskGuideFor, taskTools } from "./task-tools.ts";
import {
	addUsage,
	type BoardEntry,
	fromPiUsage,
	isSpawnedRole,
	type MemberId,
	type PiUsage,
	type StallReport,
	type SwarmPlan,
	type SwarmSnapshot,
	type Usage,
	ZERO_USAGE,
} from "./types.ts";
import { acceptanceLines, manageCriteria } from "./ui/acceptance.ts";
import { BoardView } from "./ui/board.ts";
import { clip, defaultClock, type RenderKit } from "./ui/format.ts";
import { plainKit } from "./ui/plain.ts";
import {
	checkLines,
	criterionLines,
	modelRows,
	planLines,
	startChoices,
	taskLines,
	toggleWorkspaces,
} from "./ui/plan.ts";
import { statusText, trayLines } from "./ui/tray.ts";
import { TriageView } from "./ui/triage.ts";

const WIDGET = "swarm-tray";
const STATUS = "swarm";
const COORDINATOR_TOOLS = ["post_message", "read_board", "swarm_finish"];

export const SUBCOMMANDS: readonly { name: string; description: string }[] = [
	{ name: "board", description: "Open the swarm board (alt+s)" },
	{ name: "status", description: "Show members, tokens and cost" },
	{ name: "criteria", description: "Inspect or amend approved acceptance criteria" },
	{ name: "memory", description: "Review project memory or recover a run with memory review <run-id>" },
	{ name: "triage", description: "Open stall triage (alt+t)" },
	{ name: "stop", description: "Stop the swarm, or one member: /swarm stop @worker-1" },
	{ name: "plan", description: "Start a saved plan for approval: /swarm plan <file.json>" },
	{ name: "demo", description: `Load a fixture scene: ${SCENES.join(", ")}` },
];

export function kitFor(theme: Theme): RenderKit {
	return {
		theme,
		markdown: (text, width, indent) => [...new Markdown(text, indent, 0, getMarkdownTheme()).render(width)],
		clock: defaultClock,
	};
}

interface PlanDetails {
	plan: SwarmPlan;
	/** Identifies this card. Plan ids repeat across runs, so started state is keyed by card. */
	cardId: string;
	/** Set on swarm_plan's final result: the plan was started, or the user cancelled it. */
	outcome?: "started" | "cancelled";
}

/** How a run ended. `checkout` says whether the user's checkout changed while it ran. */
interface Ended {
	costIncomplete?: boolean;
	completion?: Completion;
	totals: Usage;
	outcome: string;
	checkout?: { root: string; changes: string[] };
}

/** A warning for the user when their checkout changed during the run, or "". */
export const checkoutWarning = (r: Ended): string =>
	r.checkout?.changes.length
		? `Your checkout at ${r.checkout.root} changed during the run: ${r.checkout.changes.join("; ")}. Check it with git status before you merge.`
		: "";

/** What the extension needs from a running swarm. SwarmController implements it; tests fake it. */
export interface LiveSwarm extends SwarmSource {
	readonly runId: string;
	readonly results?: Readonly<RunResults>;
	correction?: SwarmController["correction"];
	task?: SwarmController["task"];
	knowledgeTool?: SwarmController["knowledgeTool"];
	coordinatorKnowledge?: SwarmController["coordinatorKnowledge"];
	reviewCandidate?(signal?: AbortSignal): Promise<{ candidateId: string; duplicate: boolean; warning?: string }>;
	listAcceptance?(): Promise<AcceptanceSnapshot>;
	amendAcceptance?(change: Amendment): string;
	snapshot(): SwarmSnapshot;
	start(): Promise<void>;
	stop(): Promise<Ended>;
	/** Ends the run, or refuses (a timed run before its time warning, with no blocker given). */
	finish(summary: string, blocker?: string): Promise<Ended | { refused: string; endTurn?: boolean }>;
	/** Milliseconds left in a timed run; undefined without a time limit. */
	timeLeftMs?(): number | undefined;
	/** The coordinator's swarm_finish rule, with the time left in a timed run. */
	finishRule?(): string;
	stopMember(id: MemberId): Promise<string>;
	post(draft: { to?: string[]; text: string; kind?: "message" | "result"; ref?: number }): BoardEntry;
	/**
	 * After a coordinator post, or an attempt the board refused (`failed`): a note for the coordinator
	 * and whether its turn ends (it has posted many times this turn with no reply, has no posts left,
	 * or the run cannot go on and has ended). Undefined to go on.
	 */
	afterCoordinatorPost?(failed?: string): Promise<{ note: string; endTurn: boolean } | undefined>;
	read(since: number | undefined, limit?: number): { entries: BoardEntry[]; last: number };
	postAsUser(text: string): BoardEntry;
	deliver(id: MemberId): Promise<string>;
	nudge(id: MemberId): string;
	compact(id: MemberId): Promise<string>;
	requestWorkerEscalation: SwarmController["requestWorkerEscalation"];
	replace(id: MemberId): Promise<string>;
	recent(id: MemberId): string[];
	setCoordinatorBusy(busy: boolean): void;
	recordCoordinatorUsage(delta: Usage): void;
	/** The coordinator's SWARM.md prompt (team, board, role: coordinator). */
	coordinatorPrompt?(): string;
	/** SWARM.md's `wake: coordinator` (the finish rule and the next action), sent with its board posts. */
	coordinatorWake?(): string;
}

export type SwarmFactory = (
	opts: Pick<
		ControllerOptions,
		"gate" | "cwd" | "plan" | "policy" | "onCoordinatorMention" | "onAlert" | "onNotice" | "coordinatorUsage"
	>,
) => LiveSwarm;

export type PiLaunch = { command: string; args: string[] };

const JS_SCRIPT = /\.(c|m)?js$/;

/** True when `file` starts with a shebang that runs Node (`#!/usr/bin/env node`, `#!/opt/bin/node`). */
function hasNodeShebang(file: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const head = Buffer.alloc(256);
		const n = readSync(fd, head, 0, head.length, 0);
		const line = head.subarray(0, n).toString("utf8").split("\n", 1)[0] ?? "";
		return /^#!.*\bnode(\s|$)/.test(line);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * How to run the Pi script at `path` with this runtime. Symlinks are resolved first: a global npm
 * install runs Pi through `bin/pi -> .../dist/bundle/cli.js`, so the path Pi sees in argv[1] has no
 * `.js`. A Node script (by extension or shebang) runs under `execPath`; any other existing file is
 * executed directly (a wrapper script); undefined when `path` does not exist.
 */
export function scriptLaunch(path: string, execPath = process.execPath): PiLaunch | undefined {
	let real: string;
	try {
		real = realpathSync(path);
		if (!statSync(real).isFile()) return undefined;
	} catch {
		return undefined;
	}
	if (JS_SCRIPT.test(real) || hasNodeShebang(real)) return { command: execPath, args: [real] };
	return { command: path, args: [] };
}

/** True when the runtime is Node itself, so Pi must be a script it runs (not a compiled `pi` binary). */
function isNodeRuntime(execPath: string): boolean {
	return /^node(js)?\d*(\.exe)?$/i.test(basename(execPath));
}

/**
 * How to launch Pi for members: `PI_SWARM_PI` when set, else the running Pi's own CLI script
 * (`argv[1]`) under its own runtime, else the runtime itself when it is a compiled Pi binary.
 * A bare `PI_SWARM_PI` name (`pi`) is left for spawn to find on PATH, never in the cwd. Throws,
 * before any member is spawned, when the script cannot be found.
 */
export function piCommand(
	env: NodeJS.ProcessEnv = process.env,
	argv: readonly string[] = process.argv,
	execPath = process.execPath,
): PiLaunch {
	const fix = "Set PI_SWARM_PI to Pi's cli.js or to a pi command on PATH, or reinstall Pi.";
	const override = env.PI_SWARM_PI;
	if (override) {
		const isPath = JS_SCRIPT.test(override) || override.includes("/") || override.includes(sep);
		if (!isPath) return { command: override, args: [] };
		const launch = scriptLaunch(resolve(override), execPath);
		if (!launch) throw new Error(`PI_SWARM_PI=${override} is not a file. ${fix}`);
		return launch;
	}
	const argv1 = argv[1];
	const launch = argv1 ? scriptLaunch(argv1, execPath) : undefined;
	if (launch) return launch;
	if (!isNodeRuntime(execPath)) return { command: execPath, args: [] };
	throw new Error(
		`Cannot find the Pi CLI to launch members: ${argv1 ? `${argv1} is not a file` : "Pi's script path is unknown"}. ${fix}`,
	);
}

export const defaultFactory: SwarmFactory = (opts) => {
	const c = new SwarmController({
		...opts,
		pi: piCommand(),
		memberExtension: fileURLToPath(new URL("./member.ts", import.meta.url)),
	});
	return Object.assign(c, {
		read: (since: number | undefined, limit?: number) =>
			c.board.readSync(since ?? c.board.cursors.get("coordinator") ?? 0, "coordinator", limit),
		postAsUser: (text: string) => c.board.postSync("user", { text }),
	});
};

const text = (t: string) => [{ type: "text" as const, text: t }];

/** How a tool call refused after a swarm tool ended the coordinator's turn begins. */
const TURN_OVER = "Not run: your turn is over.";

/**
 * Waits for members' posts the coordinator may make in one turn, while a swarm runs: read_board
 * calls that find nothing new, and bash commands that sleep. Members' posts reach it only once its
 * turn ends, so the last of these ends its turn.
 */
export const COORDINATOR_WAITS_PER_TURN = 3;

/** Words before a command that leave it the command bash runs: keywords, wrappers, assignments. */
const BEFORE_COMMAND = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"]);

/**
 * Commands that run the command after them, and their options that take a value (`env -u NAME`,
 * `exec -a NAME`, `time -o FILE`): skipped, with their options, to find the command run.
 */
const WRAPPERS: Record<string, Set<string>> = {
	command: new Set(),
	exec: new Set(["-a"]),
	nohup: new Set(),
	time: new Set(["-f", "-o", "--format", "--output"]),
	env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
};

/**
 * Whether a bash command runs `sleep` (`sleep 30`, `/bin/sleep "$DELAY"`, a loop with a sleep in it),
 * by the commands bash would run, not the text: `printf 'sleep 30'` does not sleep.
 */
export function isSleep(command: string): boolean {
	let commands: ReturnType<typeof parseBash>;
	try {
		commands = parseBash(command);
	} catch {
		return false;
	}
	return commands.some(({ words }) => {
		let wrapper: string | undefined;
		for (let i = 0; i < words.length; i++) {
			const w = words[i]!.text;
			if (BEFORE_COMMAND.has(w) || /^[A-Za-z_]\w*=/.test(w)) continue;
			if (wrapper && w.startsWith("-")) {
				// `command -v sleep`, `command -pV sleep`: only look the command up, never run it.
				if (wrapper === "command" && /^-[A-Za-z]*[vV]/.test(w)) return false;
				// An option of the wrapper; `--` ends them. One that takes a value skips that too.
				if (w === "--") wrapper = undefined;
				else if (WRAPPERS[wrapper]!.has(w)) i++;
				continue;
			}
			const name = basename(w);
			if (WRAPPERS[name]) {
				wrapper = name;
				continue;
			}
			return name === "sleep";
		}
		return false;
	});
}

export function createSwarmExtension(factory: SwarmFactory = defaultFactory) {
	return function swarmExtension(pi: ExtensionAPI): void {
		let policy: SwarmPolicy = { ...DEFAULT_POLICY };
		const fixture = new FixtureSource();
		let live: LiveSwarm | undefined;
		let detach: (() => void) | undefined;
		let approvalEpoch = 0;
		let gate: ModelGate | undefined;
		let restoring: Promise<void> | undefined;
		const disarm = () => pi.setActiveTools(pi.getActiveTools().filter((t) => t !== "swarm_plan"));
		const cleanup = async (owner = gate) => {
			if (restoring) return restoring;
			if (!owner || owner !== gate) return;
			advice.clear();
			planning = undefined;
			disarm();
			restoring = owner.dispose();
			try {
				await restoring;
			} catch (e) {
				uiCtx?.ui.notify((e as Error).message, "error");
			} finally {
				if (gate === owner) gate = undefined;
				restoring = undefined;
			}
		};
		pi.on("cache_warming_decision", () => (gate ? { action: "stop" } : undefined));
		pi.on("model_select", async (event, ctx) => {
			if (!gate || gate.selection(event.model, ctx)) return;
			advice.clear();
			memory.cancel();
			approvalEpoch++;
			gate.invalidate();
			disarm();
			planning = undefined;
			ctx.abort();
			if (running() || live?.snapshot().phase === "planned") await live?.stop();
			if (!coordinatorActive) await cleanup();
		});

		const startedCards = new Set<string>();
		let trayHidden = false;
		let trayTui: TUI | undefined;
		let uiCtx: ExtensionContext | undefined;
		// The user's session is the coordinator. Its activity is tracked whether or not a swarm runs,
		// because swarm_plan starts the swarm in the middle of a coordinator turn.
		let coordinatorActive = false;
		let turnUsage: Usage = ZERO_USAGE;

		// The swarm charged with the coordinator's usage: the running one, or one that ended during the
		// current turn (swarm_finish), so the finishing turn's cost still lands in its results.json.
		let usageTarget: LiveSwarm | undefined;
		// A planning turn started by /swarm <goal>: whether the model called swarm_plan, and whether it
		// has been reminded once.
		let planning: { goal: string; called: boolean; nudged: boolean } | undefined;
		// Set when a swarm tool has ended the coordinator's current turn: why, for the calls refused after
		// it; and how many of the turn's model replies have ended since.
		let turnEnd: string | undefined;
		let repliesSinceTurnEnd = 0;
		// Waits for members' posts in the coordinator's current turn (see COORDINATOR_WAITS_PER_TURN).
		let waits = 0;
		let lastAcceptance: string | undefined;
		// The pages read_board returned in this turn, by position asked for (after, limit), with the last
		// post each held: the same position again with no newer post is a poll, not progress.
		const pagesThisTurn = new Map<string, number>();
		const knowledgePages = new Map<string, string>();
		const taskPages = new Map<string, string>();
		let registeredTasks = false;
		let registeredCorrections = false;
		/**
		 * Count one wait in the coordinator's turn. At the limit, its turn ends here (the same latch as
		 * the post limit's) and the note says why; below it, the note says to end the turn instead.
		 */
		const waited = (what: string): { note: string; endTurn: boolean } => {
			waits++;
			if (waits < COORDINATOR_WAITS_PER_TURN)
				return {
					note: `${what} Do not poll the board or sleep to wait: members' posts to you wake you, but only once your turn ends. End your turn now.`,
					endTurn: false,
				};
			const note = `${what} That is ${waits} waits in this turn with nothing new: members' posts reach you only once your turn ends, so waiting cannot bring them sooner. Your turn ends here.`;
			turnEnd ??= note;
			return { note, endTurn: true };
		};

		const source = (): SwarmSource => live ?? fixture;
		const snapshot = (): SwarmSnapshot | undefined => source().snapshot();
		const active = (): SwarmSnapshot | undefined => {
			const s = snapshot();
			return s && s.phase !== "planned" ? s : undefined;
		};
		const running = (): LiveSwarm | undefined => {
			const p = live?.snapshot().phase;
			return p === "running" || p === "stalled" ? live : undefined;
		};

		const memory = new MemoryReview(() => !coordinatorActive);
		const advice = memoryContext(pi, () => {
			const run = running();
			const snap = run?.snapshot();
			const priority = snap
				? [
						snap.plan.goal,
						...snap.posts
							.filter((p) => p.from === "user" || (p.from === "coordinator" && p.kind === "message"))
							.map((p) => p.text),
						run?.coordinatorKnowledge?.(),
					].join("\n")
				: (planning?.goal ?? "");
			return { owner: gate, target: run ?? (planning?.called ? undefined : planning), priority };
		});

		const knowledge = knowledgeRefresh(
			pi,
			() => {
				const run = running();
				return run?.snapshot().plan.tasks ? run : undefined;
			},
			(run) => run.coordinatorKnowledge?.() ?? "",
		);

		// Keep the tray and footer status in step with whichever source is showing.
		const refresh = () => {
			const snap = active();
			if (live && (snap?.phase === "done" || snap?.phase === "stopped")) {
				if (!coordinatorActive && gate && !planning && !restoring) void cleanup();
				const scoped = [
					"list_acceptance",
					"swarm_review_candidate",
					...(snap.plan.tasks ? [...taskTools, ...knowledgeTools] : []),
					...(snap.plan.corrections ? coordinatorCorrections : []),
				];
				const activeTools = pi.getActiveTools();
				if (activeTools.some((t) => scoped.includes(t)))
					pi.setActiveTools(activeTools.filter((t) => !scoped.includes(t)));
			}
			const ctx = uiCtx;
			if (!ctx?.hasUI) return;
			if (!snap || snap.phase === "stopped" || snap.phase === "done") {
				ctx.ui.setWidget(WIDGET, undefined);
				ctx.ui.setStatus(STATUS, snap ? statusText(ctx.ui.theme, snap) : undefined);
				return;
			}
			ctx.ui.setStatus(STATUS, statusText(ctx.ui.theme, snap));
			trayTui?.requestRender();
		};
		fixture.subscribe(refresh);
		const subscribeAll = (fn: () => void) => {
			const a = fixture.subscribe(fn);
			const b = live?.subscribe(fn);
			return () => {
				a();
				b?.();
			};
		};

		const showTray = (ctx: ExtensionContext) => {
			const phase = snapshot()?.phase;
			if (trayHidden || phase === "stopped" || phase === "done") {
				ctx.ui.setWidget(WIDGET, undefined);
				return;
			}
			ctx.ui.setWidget(WIDGET, (tui, theme) => {
				trayTui = tui;
				return {
					render: (width: number) => {
						const snap = active();
						return snap ? trayLines(kitFor(theme), snap, policy, width) : [];
					},
					invalidate() {},
				};
			});
		};

		const requireSwarm = (ctx: ExtensionContext): SwarmSnapshot | undefined => {
			const snap = active();
			if (!snap)
				ctx.ui.notify(
					"No swarm is running. Start one with /swarm <goal>, or load a fixture with /swarm demo running.",
					"info",
				);
			return snap;
		};

		// A swarm tool ended the coordinator's turn (its post limit, a repeated refusal, a run that cannot
		// go on). Pi ends a turn only when every result of a tool batch asks to, so from then on every
		// tool call in this turn is refused and asks too. The swarm tools run one at a time, which makes
		// their whole batch sequential: the calls after the one that ended the turn are refused at once.
		// While a swarm runs, a bash command that sleeps is a wait for members' posts: it is refused, and
		// counts toward the turn's waits.
		pi.on("tool_call", (event) => {
			if (turnEnd) return { block: true, reason: `${TURN_OVER} ${turnEnd}`, terminate: true };
			const command = event.toolName === "bash" ? (event.input as { command?: unknown }).command : undefined;
			if (typeof command !== "string" || !isSleep(command) || !running()) return undefined;
			const w = waited("Not run: sleeping does not bring members' posts sooner.");
			return { block: true, reason: w.note, ...(w.endTurn ? { terminate: true } : {}) };
		});
		// Pi refuses a call with malformed arguments before tool_call sees it, and that result never
		// asks to end the turn. So once a reply after the one that ended the turn still has calls that
		// were not refused here, the turn is aborted: it ends either way.
		pi.on("turn_end", (event, ctx) => {
			if (!turnEnd) return;
			repliesSinceTurnEnd++;
			const results = event.toolResults;
			const refused = results.every((r) => r.content.some((c) => c.type === "text" && c.text.startsWith(TURN_OVER)));
			if (repliesSinceTurnEnd >= 2 && results.length && !refused) abortKeepingQueue(ctx);
		});

		// Input the user queued while the coordinator worked, which an abort took out of Pi's queue:
		// sent again once the aborted turn has settled.
		let requeue: { text: string; owner: ModelGate; epoch: number } | undefined;
		const restoreQueue = (ctx: ExtensionContext) => {
			if (!requeue) return;
			const pending = requeue.text;
			requeue = undefined;
			const typed = ctx.ui.getEditorText();
			ctx.ui.setEditorText(typed ? `${pending}\n\n${typed}` : pending);
			ctx.ui.notify("Swarm approval ended. Your queued message is back in the editor.", "warning");
		};
		/**
		 * Abort the coordinator's turn without losing what the user queued meanwhile. In Pi's terminal UI,
		 * an extension's abort moves queued steering and follow-up messages back into the editor, ahead
		 * of anything typed there (joined by blank lines), and they are no longer sent by themselves. So
		 * take them back out, leave the editor as the user had it, and send them once the turn settles.
		 * When they cannot be told apart from the typed text, they stay in the editor and the user is told.
		 */
		const abortKeepingQueue = (ctx: ExtensionContext) => {
			const queued = ctx.mode === "tui" && ctx.hasPendingMessages();
			const typed = queued ? ctx.ui.getEditorText() : "";
			ctx.abort();
			if (!queued) return;
			const now = ctx.ui.getEditorText();
			if (now === typed) return;
			const restored = !typed.trim() ? now : now.endsWith(`\n\n${typed}`) ? now.slice(0, -typed.length - 2) : undefined;
			if (restored === undefined) {
				ctx.ui.notify(
					"pi-swarm ended the coordinator's turn, and your queued message was moved back to the editor: press Enter to send it.",
					"warning",
				);
				return;
			}
			if (!gate?.current(ctx)) return;
			ctx.ui.setEditorText(typed);
			requeue = {
				text: requeue ? `${requeue.text}\n\n${restored}` : restored,
				owner: gate,
				epoch: approvalEpoch,
			};
		};

		pi.on("session_start", (_event, ctx) => {
			memory.reset();
			advice.clear();
			uiCtx = ctx;
			disarm();
			policy = loadPolicy(ctx.cwd, (m) => ctx.hasUI && ctx.ui.notify(`swarm policy: ${m}`, "warning"));
		});
		pi.on("session_shutdown", async (_event, ctx) => {
			knowledge.clear();
			approvalEpoch++;
			memory.reset();
			advice.clear();
			detach?.();
			detach = undefined;
			restoreQueue(ctx);
			trayTui = undefined;
			uiCtx = undefined;
			if (running() || live?.snapshot().phase === "planned") await live?.stop();
			await cleanup();
		});

		// The coordinator's own turns count toward the swarm's turn limit, and its cost toward the budget.
		pi.on("agent_start", (_event, _ctx) => {
			memory.cancel();
			coordinatorActive = true;
			turnEnd = undefined;
			repliesSinceTurnEnd = 0;
			waits = 0;
			pagesThisTurn.clear();
			taskPages.clear();
			knowledgePages.clear();
			lastAcceptance = undefined;
			turnUsage = ZERO_USAGE;

			// A run that ended while the coordinator was idle (its time limit, say) takes nothing from
			// this turn: only a turn in flight when a run ends still counts toward it.
			if (!running()) usageTarget = undefined;
			usageTarget?.setCoordinatorBusy(true);
		});
		pi.on("message_end", (event) => {
			const msg = (event as { message?: { role?: string; usage?: PiUsage } }).message;
			if (msg?.role !== "assistant") return;
			gate?.record(msg.usage ? fromPiUsage(msg.usage) : undefined);
			if (!msg.usage) return;
			const delta = fromPiUsage(msg.usage);
			turnUsage = addUsage(turnUsage, delta);
			usageTarget?.recordCoordinatorUsage(delta);
		});
		// Compaction is charged too (its usage is in the session, which results.json reads).
		pi.on("session_compact", (event) => {
			knowledge.compact();
			const delta = fromPiUsage((event.compactionEntry as { usage?: PiUsage }).usage);
			gate?.record((event.compactionEntry as { usage?: PiUsage }).usage ? delta : undefined, true);
			turnUsage = addUsage(turnUsage, delta);
			usageTarget?.recordCoordinatorUsage(delta);
		});
		pi.on("agent_settled", (event, ctx) => {
			coordinatorActive = false;
			turnEnd = undefined;
			repliesSinceTurnEnd = 0;
			gate?.reconcile();
			if (planning) {
				const p = planning;
				if (p.called || ctx?.signal?.aborted || (event as { aborted?: boolean }).aborted) planning = undefined;
				else if (!p.nudged && gate?.current(ctx) && gate.budget.canReserve(gate.binding("coordinator").view)) {
					p.nudged = true;
					pi.sendUserMessage(
						"You have not called swarm_plan, so no swarm exists yet and nothing is running. Do not describe a plan in text: call the swarm_plan tool now, once, with the id, goal, every member, checks and criteria. Cover explicit requirements and regressions with one observable expected result, worker owner, mandatory flag and specific linked check procedure per criterion.",
					);
				} else {
					planning = undefined;
					(ctx as ExtensionContext | undefined)?.ui?.notify(
						`The model did not propose a plan (no swarm_plan call), so no swarm was started. Run /swarm ${p.goal} again, or try a stronger model.`,
						"warning",
					);
				}
			}
			gate?.release();
			if (!planning && !running() && gate && !restoring) void cleanup();
			// The turn's entries are all in the session now: refresh a finished run's results.
			usageTarget?.recordCoordinatorUsage(ZERO_USAGE);
			usageTarget?.setCoordinatorBusy(false);
			if (!running()) usageTarget = undefined;
			// The user's queued input that pi-swarm's abort took back: it starts the next turn.
			if (requeue) {
				if (gate !== requeue.owner || requeue.epoch !== approvalEpoch || !gate.current(ctx) || ctx.signal?.aborted) {
					restoreQueue(ctx);
					return memory.notify(ctx ?? uiCtx);
				}
				const t = requeue.text;
				requeue = undefined;
				(ctx as ExtensionContext | undefined)?.ui?.notify(
					"pi-swarm ended the coordinator's turn; your queued message is sent now.",
					"info",
				);
				pi.sendUserMessage(t);
			}
			memory.notify(ctx ?? uiCtx);
		});

		// 7a: plan card, drawn as a tool-style box. Collapses to one line once started.
		pi.registerMessageRenderer<PlanDetails>("swarm-plan", (message, options, theme) => {
			const plan = message.details?.plan;
			if (!plan) return undefined;
			const cardId = message.details?.cardId ?? "";
			const started = startedCards.has(cardId);
			const box = new Box(1, 1, (s: string) => theme.bg(started ? "toolSuccessBg" : "toolPendingBg", s));
			box.addChild({
				render: (width: number) =>
					planLines(
						kitFor(theme),
						plan,
						policy,
						{ expanded: options.expanded, started: startedCards.has(cardId) },
						width,
					),
				invalidate() {},
			});
			return box;
		});

		/** The plan card as plain text, for the message or tool result the card is drawn from. */
		const cardText = (plan: SwarmPlan) =>
			planLines(plainKit, plan, policy, { expanded: true, started: false }, 200).join("\n");

		/**
		 * A command (/swarm demo plan, /swarm plan <file>) shows the card as a message. Pi appends a
		 * message at once outside an agent turn, but holds it back until a running tool call ends, so
		 * swarm_plan draws the card in its own tool row instead (see its renderResult).
		 */
		const previewOnly = () => {};
		const sendCard = (plan: SwarmPlan, cardId: string) =>
			pi.sendMessage<PlanDetails>({
				customType: "swarm-plan",
				content: cardText(plan),
				display: true,
				details: { plan, cardId },
			});

		/**
		 * Show the plan card with `show` and loop on Start / edit / toggle / cancel. Returns the
		 * approved plan.
		 */
		const confirmPlan = async (
			initial: SwarmPlan,
			ctx: ExtensionContext,
			show: (plan: SwarmPlan, cardId: string) => void = sendCard,
			signal?: AbortSignal,
			epoch = ++approvalEpoch,
		): Promise<{ plan: SwarmPlan; cardId: string } | undefined> => {
			const stale = () =>
				signal?.aborted ||
				ctx.signal?.aborted ||
				epoch !== approvalEpoch ||
				(initial.models && !gate?.current(ctx)) ||
				running() ||
				live?.snapshot().phase === "planned";
			let plan = initial;
			for (;;) {
				if (stale()) return;
				plan = preflight(plan);
				const cardId = `${plan.id}-${randomUUID().slice(0, 8)}`;
				show(structuredClone(plan), cardId);
				const choices = startChoices(plan);
				const choice = await ctx.ui.select(
					show === previewOnly ? `${cardText(plan)}\nStart swarm ${plan.id}?` : `Start swarm ${plan.id}?`,
					choices,
					{ blockedKind: "permission" },
				);
				if (stale() || !choice || !choices.includes(choice)) return;
				if (choice.startsWith("Start  ·")) return { plan: preflight(plan), cardId };
				if (choice === "Edit a criterion" && plan.criteria) {
					const id = await ctx.ui.select(
						"Edit which criterion?",
						plan.criteria.map((c) => c.id),
					);
					const current = plan.criteria.find((c) => c.id === id);
					if (!current || stale()) continue;
					const value = await ctx.ui.editor(`Edit ${id} (JSON; keep ID)`, JSON.stringify(current, null, 2));
					if (!value?.trim() || stale()) continue;
					try {
						const edited = JSON.parse(value);
						if (edited?.id !== id) throw new Error(`Keep the criterion ID ${id}`);
						plan = preflight({ ...plan, criteria: plan.criteria.map((c) => (c.id === id ? edited : c)) }, false);
					} catch (err) {
						ctx.ui.notify(`Criterion unchanged: ${(err as Error).message}`, "error");
					}
					continue;
				}
				if (choice === "Inspect models" || choice === "Inspect approved commands" || choice === "Inspect tasks") {
					const rows =
						choice === "Inspect models"
							? modelRows(plan, 32)
							: choice === "Inspect tasks"
								? taskLines(plan, 32)
								: [...criterionLines(plan, 32), ...checkLines(plan, 32)];
					let at = 0;
					while (!stale()) {
						const action = await ctx.ui.select(rows.slice(at, at + 6).join("\n"), [
							...(at + 6 < rows.length ? ["Next page"] : []),
							...(at ? ["Previous page"] : []),
							"Back to plan",
						]);
						if (action === "Next page") at += 6;
						else if (action === "Previous page") at -= 6;
						else break;
					}
					continue;
				}
				if (choice === "Edit a brief") {
					const editable = plan.members.filter(isSpawnedRole);
					const who = await ctx.ui.select(
						"Edit whose brief?",
						editable.map((m) => `@${m.id}`),
					);
					const target = editable.find((m) => `@${m.id}` === who);
					if (!target) continue;
					const brief = await ctx.ui.editor(`Brief for @${target.id}`, target.brief);
					if (brief?.trim()) {
						plan = {
							...plan,
							members: plan.members.map((m) => (m.id === target.id ? { ...m, brief: brief.trim() } : m)),
						};
					}
					continue;
				}
				if (
					choice === "Use a git worktree per editing worker" ||
					choice === "Use one shared checkout instead of worktrees"
				) {
					plan = toggleWorkspaces(plan);
					continue;
				}
				ctx.ui.notify(`Swarm ${plan.id} cancelled`, "info");
				return undefined;
			}
		};

		// Fixture flow for /swarm demo plan.
		const runFixturePlan = async (ctx: ExtensionContext) => {
			const approved = await confirmPlan(fixture.setScene("plan").plan, ctx);
			if (!approved) {
				fixture.clear();
				return;
			}
			startedCards.add(approved.cardId);
			fixture.setScene("running", { plan: approved.plan });
			trayHidden = false;
			showTray(ctx);
			pi.sendMessage({
				customType: "swarm",
				content: `**Started ${approved.plan.id}** (fixture). Open the board with alt+s.`,
				display: true,
			});
		};

		// The controller decides whether a mention may start a coordinator turn (turn limit and budget);
		// otherwise the posts join the session's current turn as follow-ups.
		const sendPosts = (entries: BoardEntry[], triggerTurn: boolean) => {
			if (!gate?.current()) return;
			const left = live?.timeLeftMs?.();
			const clock = left === undefined ? "" : ` · about ${Math.round(left / 60_000)} minutes remain`;
			const wake = live?.coordinatorWake ? live.coordinatorWake() : (live?.finishRule?.() ?? "");
			pi.sendMessage(
				{
					customType: "swarm",
					content: [
						`Board posts for you (@coordinator)${clock}:`,
						entries.map(formatEntry).join("\n\n"),
						...(wake ? [wake] : []),
					].join("\n\n"),
					display: true,
				},
				triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : { deliverAs: "followUp" },
			);
		};
		// The controller hands posts over only between coordinator turns, once a turn is admitted.
		const onMention = (entries: BoardEntry[], opts: { triggerTurn: boolean }) => sendPosts(entries, opts.triggerTurn);
		const onAlert = (stall: StallReport, entry: BoardEntry) => {
			pi.sendMessage({
				customType: "swarm",
				content: `**@${entry.from} → you · #${entry.seq} · ${defaultClock(entry.ts)}** ${entry.text}`,
				display: true,
			});
			if (policy.stallTriage === "auto-open" && uiCtx?.hasUI) void openTriage(uiCtx);
			void stall;
		};

		/** The plan with absolute paths into the repository rewritten as repo-relative ones. */
		const repoRelative = async (plan: SwarmPlan, ctx: ExtensionContext): Promise<SwarmPlan> => {
			const r = relativeBriefs(plan, (await repoRoot(ctx.cwd)) ?? ctx.cwd);
			if (r.changed.length)
				ctx.ui.notify(
					`Rewrote absolute paths as repo-relative ones in the briefs of @${r.changed.join(", @")}: each member works in its own checkout.`,
					"info",
				);
			return r.plan;
		};

		/**
		 * Whether members can work in git worktrees here (the folder is in a git repository; elsewhere
		 * each member works in a subfolder of its own), and whether the repository has no commits yet,
		 * so worktrees branch from a snapshot of the working tree.
		 */
		const gitState = async (cwd: string): Promise<{ git: boolean; snapshot: boolean }> => {
			const root = await repoRoot(cwd);
			return { git: root !== undefined, snapshot: root !== undefined && !(await hasCommit(root)) };
		};

		/** Start a confirmed plan. Returns the message for the coordinator's tool result. */
		const startLive = async (
			plan: SwarmPlan,
			cardId: string,
			ctx: ExtensionContext,
			savedAdvice?: Awaited<ReturnType<typeof chooseAdvice>>,
		): Promise<string> => {
			approvalEpoch++;
			plan = preflight(plan);
			const owner = gate!;
			owner.assertApproved(plan);

			const swarm = factory({
				gate: owner,
				cwd: ctx.cwd,
				plan,
				policy,
				onCoordinatorMention: (entries, opts) => {
					if (gate === owner && owner.current() && !ctx.signal?.aborted) onMention(entries, opts);
				},
				onAlert,
				onNotice: (m) => uiCtx?.hasUI && uiCtx.ui.notify(m, "warning"),
				coordinatorUsage: () => owner.usage(),
			});
			fixture.clear();
			detach?.();
			memory.reset();
			live = swarm;
			const session = ctx.sessionManager.getSessionId();
			const cwd = ctx.cwd,
				runId = swarm.runId;
			let armed = false,
				handled = false;
			const observe = () => {
				if (live !== swarm || (gate && gate !== owner)) return;
				try {
					const snapshot = swarm.snapshot();
					if (snapshot?.phase === "done" || snapshot?.phase === "stopped") {
						if (!armed) return;
						if (gate === owner && !handled) advice.clear();
						const results = swarm.results;
						if (!handled && results?.runId === runId && results.outcome === snapshot.phase) {
							handled = true;
							memory.observe(ctx, session, cwd, runId, { plan: snapshot.plan, posts: snapshot.posts, results });
						}
					}
					refresh();
				} catch {
					// A failed UI refresh or memory projection cannot interrupt shutdown.
				}
			};
			detach = swarm.subscribe(observe);
			// Reserve the coordinator's slot before members start, and charge the planning turn so far.
			usageTarget = swarm;
			swarm.setCoordinatorBusy(coordinatorActive);
			swarm.recordCoordinatorUsage(turnUsage);
			try {
				await swarm.start();
				if (
					!owner.current() ||
					gate !== owner ||
					live !== swarm ||
					ctx.sessionManager.getSessionId() !== session ||
					ctx.cwd !== cwd
				) {
					await swarm.stop();
					throw new Error("Swarm selection changed");
				}
			} catch (error) {
				detach?.();
				advice.clear();
				throw error;
			}
			if (planning) advice.transfer(planning, swarm);
			else advice.bind(swarm, savedAdvice);
			planning = undefined;
			armed = true;
			observe();
			startedCards.add(cardId);
			if (plan.corrections && running() && !registeredCorrections) {
				registerCorrectionTools(pi, "coordinator", async (req) => {
					const current = needLive();
					if (!current.correction || !current.snapshot().plan.corrections) throw new Error("No correction registry");
					const result = await current.correction(req);
					if (req.op === "list_corrections") {
						const key = `corrections/${req.id ?? ""}`;
						const page = createHash("sha256").update(JSON.stringify(result.data)).digest("hex");
						if (taskPages.get(key) === page) {
							const w = waited("Corrections unchanged.");
							return { data: { corrections: result.data, note: w.note }, endTurn: w.endTurn ? w.note : undefined };
						}
						taskPages.set(key, page);
					}
					return result;
				});
				registeredCorrections = true;
			}
			if (plan.tasks && running() && !registeredTasks) {
				registerTaskTools(pi, true, async (req) => {
					const current = needLive();
					if (!current.task || !current.snapshot().plan.tasks) throw new Error("No task registry");
					const result = await current.task(req);
					if (result.endTurn) turnEnd ??= result.endTurn;
					if (req.op === "list_tasks") {
						const key = JSON.stringify([req.id, req.state, req.owner]);
						const page = createHash("sha256").update(JSON.stringify(result.data)).digest("hex");
						if (taskPages.get(key) === page) {
							const w = waited("Tasks unchanged.");
							return { data: { tasks: result.data, note: w.note }, endTurn: w.endTurn ? w.note : undefined };
						}
						taskPages.set(key, page);
					}
					return result;
				});
				registerKnowledgeTools(pi, "coordinator", async (req) => {
					const current = needLive();
					if (!current.knowledgeTool || !current.snapshot().plan.tasks) throw new Error("No shared knowledge registry");
					const result = await current.knowledgeTool(req);
					if (!("text" in req)) {
						const key = JSON.stringify(req, Object.keys(req).sort());
						const page = createHash("sha256").update(JSON.stringify(result.data)).digest("hex");
						if (knowledgePages.get(key) === page) {
							const w = waited("Shared knowledge unchanged.");
							return { data: { ...(result.data as object), note: w.note }, endTurn: w.endTurn ? w.note : undefined };
						}
						knowledgePages.set(key, page);
					}
					return result;
				});
				registeredTasks = true;
			}
			pi.setActiveTools([
				...new Set([
					...pi.getActiveTools(),
					...COORDINATOR_TOOLS,
					...(plan.criteria && running() ? ["list_acceptance"] : []),
					...(plan.tasks && running() ? [...enabledTaskTools(hasFileAccess(plan)), ...knowledgeTools] : []),
					...(plan.corrections && running() ? coordinatorCorrections : []),
					...(plan.members.some((m) => m.role === "reviewer") && running() ? ["swarm_review_candidate"] : []),
				]),
			]);
			trayHidden = false;
			if (ctx.hasUI) showTray(ctx);
			refresh();
			const snap = swarm.snapshot();
			const briefs = snap.posts.filter((p) => p.kind === "brief").map((p) => p.seq);
			const prompt = swarm.coordinatorPrompt?.() ?? "";
			// One finish rule, from the controller: SWARM.md's {{finish}}, or stated here when a custom
			// coordinator section leaves it out.
			const rule = swarm.finishRule?.() ?? "Call swarm_finish once @verifier has signed off.";
			return [
				...(prompt ? [prompt, "\n\n"] : []),
				...(plan.tasks ? [taskGuideFor(plan), knowledgeGuide("coordinator")] : []),
				...(hasFileAccess(plan) ? [fileAccessGuide(true, !!plan.noGit)] : []),
				`Started swarm ${plan.id} (${swarm.runId}). Briefs are posted as #${briefs[0]}–#${briefs.at(-1)}; the board is ${snap.plan.boardPath}.`,
				...(plan.members.some((m) => m.role === "reviewer")
					? [
							"Workers implement and hand off to you. Reviewer and verifier wait for swarm_review_candidate; nominate only after integration. Clarify requirements with the user and route disputed findings to workers. No approval or verification yet.",
						]
					: []),
				"Members are starting now. Nothing has landed or been verified yet, so the run is not done. Reply in one line and end your turn; members' posts will wake you.",
				"Members will @mention you on the board, and their posts arrive here as messages. Use post_message to relay the user's instructions (mention the member) and read_board to catch up.",
				...(prompt.includes(rule) ? [] : [rule]),
				plan.checks?.length
					? `Describe handoff and gaps in swarm_finish. Only controller completion determines readiness. Do not recommend merging incomplete work or edit members' files. Merge policy: ${policy.merge}.`
					: `Propose the merge${policy.merge === "user" ? " for the user to run" : ""} in swarm_finish's summary. Do not edit the members' files yourself.`,
			].join(" ");
		};

		// ── Coordinator tools ─────────────────────────────────────────────────

		pi.registerTool({
			name: "swarm_plan",
			label: "Swarm plan",
			description:
				"Propose a swarm for the goal the user gave with /swarm. The user reviews the plan and starts it; members then work in parallel and hand off on a shared board.",
			promptSnippet: "Propose a swarm plan for the user to approve",
			promptGuidelines: [
				"Use swarm_plan only after the user runs /swarm <goal>. Propose the smallest useful set of worker briefs with distinct outputs, one verifier, checks and criteria. Explain the split in sizingReason.",
			],
			defaultActive: false,
			parameters: Type.Object({
				id: Type.String({ description: "Short kebab-case name, e.g. gguf-peek" }),
				goal: Type.String({ description: "The goal, in one or two sentences" }),
				sizingReason: Type.Optional(
					Type.String({
						minLength: 1,
						maxLength: 240,
						description: "One line explaining which work can run independently or needs one owner.",
					}),
				),
				requestedWorkers: Type.Optional(
					Type.Integer({
						minimum: 1,
						maximum: MAX_WORKERS,
						description:
							"Only for an explicit worker count or assignment in the user's goal. Must match the worker entries. Excludes verifier and reviewer.",
					}),
				),
				scheduling: Type.Optional(Type.Boolean()),
				tasks: Type.Optional(
					Type.Array(
						Type.Object(
							{
								id: Type.String({ pattern: "^T-[1-9][0-9]{0,11}$" }),
								description: Type.String({ minLength: 1, maxLength: 500 }),
								owner: Type.Optional(
									Type.String({
										minLength: 1,
										maxLength: 32,
										description: "Canonical roster ID; reserves first claim",
									}),
								),
								dependsOn: Type.Optional(Type.Array(Type.String({ maxLength: 14 }), { maxItems: 32 })),
								softDependsOn: Type.Optional(
									Type.Array(
										Type.Object(
											{
												id: Type.String({ pattern: "^T-[1-9][0-9]{0,11}$" }),
												contract: Type.String({ minLength: 1, maxLength: 500 }),
												checkIds: Type.Array(Type.String({ maxLength: 48 }), {
													minItems: 1,
													maxItems: 16,
													uniqueItems: true,
												}),
											},
											{ additionalProperties: false },
										),
										{ maxItems: 32 },
									),
								),
								files: Type.Optional(Type.Array(Type.String({ maxLength: 256 }), { maxItems: 32 })),
								fileAccess: Type.Optional(
									Type.Array(
										Type.Object(
											{
												path: Type.String({ minLength: 1, maxLength: 256 }),
												mode: Type.Union([
													Type.Literal("exclusive"),
													Type.Literal("shared"),
													Type.Literal("read-only"),
												]),
											},
											{ additionalProperties: false },
										),
										{ minItems: 1, maxItems: 32 },
									),
								),
								criteria: Type.Optional(Type.Array(Type.String({ maxLength: 15 }), { maxItems: 32 })),
							},
							{ additionalProperties: false },
						),
						{ minItems: 1, maxItems: 64 },
					),
				),
				criteria: Type.Optional(
					Type.Array(
						Type.Object(
							{
								id: Type.Optional(Type.String({ pattern: "^AC-[1-9][0-9]{0,11}$" })),
								owner: Type.String({ minLength: 1, maxLength: 32, description: "Canonical worker ID" }),
								expected: Type.String({ minLength: 1, maxLength: 1000 }),
								mandatory: Type.Boolean(),
								verification: Type.Object(
									{
										procedure: Type.String({ minLength: 1, maxLength: 1000 }),
										checkIds: Type.Array(Type.String({ maxLength: 48 }), {
											minItems: 1,
											maxItems: 16,
											uniqueItems: true,
										}),
									},
									{ additionalProperties: false },
								),
							},
							{ additionalProperties: false },
						),
						{ minItems: 1, maxItems: 32 },
					),
				),
				corrections: Type.Optional(Type.Boolean()),
				checks: Type.Optional(
					Type.Array(
						Type.Object(
							{
								id: Type.String(),
								required: Type.Boolean(),
								argv: Type.Array(Type.String()),
								setupArgv: Type.Optional(Type.Array(Type.String())),
								cwd: Type.Optional(Type.String()),
								result: Type.Union([Type.Literal("exit-code"), Type.Literal("node-test-tap")]),
								timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 600000 })),
							},
							{ additionalProperties: false },
						),
						{ maxItems: 16 },
					),
				),
				members: Type.Array(
					Type.Object({
						id: Type.String({ description: "e.g. worker-1, verifier" }),
						role: Type.Union([Type.Literal("worker"), Type.Literal("verifier"), Type.Literal("reviewer")]),
						outputs: Type.Optional(
							Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
								minItems: 1,
								maxItems: 32,
								description: "Worker only. Relative paths this workstream writes, used to group overlapping work.",
							}),
						),
						brief: Type.String({
							description:
								"Owner, files (by path relative to the repository root, never absolute), success criteria, who to @mention when done",
						}),
						workspace: Type.Optional(
							Type.Union([Type.Literal("worktree"), Type.Literal("shared"), Type.Literal("readonly")], {
								description:
									"worktree (default for workers) or readonly (default for verifier and optional independent reviewer)",
							}),
						),
					}),
				),
			}),
			async execute(_id, params, _signal, onUpdate, ctx) {
				if (running()) throw new Error("A swarm is already running. Stop it with /swarm stop first.");
				if (!ctx.hasUI) throw new Error("swarm_plan needs the interactive UI so the user can approve the plan");
				const owner = gate;
				if (!planning || planning.called || !owner?.current(ctx) || _signal?.aborted)
					throw new Error("swarm_plan is not armed. Run /swarm <goal> first.");
				planning.called = true;
				disarm();
				const epoch = ++approvalEpoch;
				const plan = owner.preview(
					await repoRelative(
						buildLivePlan(params as PlanInput, owner.binding("coordinator").view, {
							...(await gitState(ctx.cwd)),
							maxActiveTurns: policy.maxActiveTurns,
						}),
						ctx,
					),
					ctx,
				);
				// The card goes out as a partial result, which Pi draws in this tool's row right away, while
				// the Start prompt waits for the user.
				let shown: PlanDetails | undefined;
				const approved = await confirmPlan(
					plan,
					ctx,
					(p, cardId) => {
						shown = { plan: p, cardId };
						onUpdate?.({ content: text(cardText(p)), details: shown });
					},
					_signal,
					epoch,
				);
				if (
					!approved ||
					_signal?.aborted ||
					epoch !== approvalEpoch ||
					!(await owner.approveRun(approved.plan, ctx)) ||
					_signal?.aborted ||
					epoch !== approvalEpoch ||
					!owner.current(ctx)
				) {
					advice.clear();
					return {
						content: text("The user cancelled the swarm plan. Ask what to change."),
						details: shown && { ...shown, outcome: "cancelled" },
						terminate: true,
					};
				}
				try {
					const started = await startLive(approved.plan, approved.cardId, ctx);
					return { content: text(started), details: { ...approved, outcome: "started" } };
				} catch (err) {
					live = undefined;
					usageTarget = undefined;
					refresh();
					throw new Error(`The swarm did not start: ${(err as Error).message}`);
				}
			},
			// Until the plan card arrives (or after an error), the row is the tool name and the plan id.
			renderCall: (args, theme, context) => ({
				render: (width: number) =>
					context.state.card
						? []
						: [clip(theme.fg("toolTitle", theme.bold("swarm_plan ")) + theme.fg("accent", args.id ?? ""), width)],
				invalidate() {},
			}),
			// The plan card: expanded while the user decides, one line once started (ctrl+o expands it).
			renderResult: (result, options, theme, context): Component => {
				const d = result.details as PlanDetails | undefined;
				context.state.card = d?.plan !== undefined;
				if (!d?.plan) {
					const out = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
					return new Text(theme.fg(context.isError ? "error" : "toolOutput", out), 0, 0);
				}
				const started = d.outcome === "started";
				return {
					render: (width: number) => [
						...planLines(kitFor(theme), d.plan, policy, { expanded: options.expanded || !started, started }, width),
						...(d.outcome === "cancelled" ? ["", theme.fg("muted", "Cancelled")] : []),
					],
					invalidate() {},
				};
			},
		});

		const needLive = (): LiveSwarm => {
			const s = running();
			if (!s) throw new Error("No swarm is running");
			return s;
		};

		pi.registerTool({
			name: "swarm_review_candidate",
			label: "Nominate integrated delivery",
			defaultActive: false,
			description:
				"Nominate the current integrated delivery for independent review and verification. After fixes or scope edits nominate again. End your turn to free a slot.",
			parameters: Type.Object({}, { additionalProperties: false }),
			executionMode: "sequential",
			async execute(_id, params, signal) {
				const swarm = needLive();
				if (
					!swarm.reviewCandidate ||
					turnEnd ||
					Object.keys(params).length ||
					!swarm.snapshot().plan.members.some((m) => m.role === "reviewer")
				)
					throw new Error("No active review nomination available");
				try {
					const result = await swarm.reviewCandidate(signal);
					if (!result.duplicate)
						return {
							content: text(`Nominated ${result.candidateId} for both lanes. End your turn. ${result.warning ?? ""}`),
							details: result,
						};
					const w = waited(`${result.candidateId} already nominated.`);
					return { content: text(w.note), details: result, terminate: w.endTurn };
				} catch (err) {
					const w = waited(`Nomination refused: ${(err as Error).message}`);
					return { content: text(w.note), details: {}, terminate: w.endTurn };
				}
			},
		});

		pi.registerTool({
			name: "list_acceptance",
			label: "List acceptance criteria",
			defaultActive: false,
			description:
				"Read current acceptance criteria, ownership, check references, waivers and gaps. Does not advance the board cursor. Do not poll.",
			parameters: Type.Object({}, { additionalProperties: false }),
			executionMode: "sequential",
			async execute() {
				const swarm = needLive();
				if (!swarm.listAcceptance || !swarm.snapshot().acceptance) throw new Error("No structured criteria");
				const summary = JSON.stringify(await swarm.listAcceptance());
				const repeat = lastAcceptance === summary;
				lastAcceptance = summary;
				if (!repeat) return { content: text(summary), details: {} };
				const w = waited("Acceptance criteria and receipts unchanged.");
				return { content: text(`${summary}\n${w.note}`), details: {}, ...(w.endTurn ? { terminate: true } : {}) };
			},
		});

		pi.registerTool({
			name: "post_message",
			label: "Post to board",
			description: "Post to the swarm board as @coordinator. @mention the members who should act on it.",
			promptGuidelines: ["Use post_message to relay the user's swarm instructions to members, @mentioning them."],
			defaultActive: false,
			parameters: Type.Object({
				text: Type.String(),
				to: Type.Optional(Type.Array(Type.String())),
				kind: Type.Optional(Type.Union([Type.Literal("message"), Type.Literal("result")])),
				ref: Type.Optional(Type.Number()),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				const swarm = needLive();
				let said: string;
				let failed: string | undefined;
				try {
					said = postedText(swarm.post(params));
				} catch (err) {
					failed = (err as Error).message;
					said = failed;
				}
				// A refused post counts too: retrying cannot go on past the post limit or the budget.
				const after = await swarm.afterCoordinatorPost?.(failed);
				if (!after) {
					if (failed) throw new Error(failed);
					return { content: text(said), details: {} };
				}
				refresh();
				if (after.endTurn) turnEnd ??= after.note.split("\n")[0];
				return {
					content: text(`${said}\n\n${after.note}`),
					details: {},
					...(failed ? { isError: true } : {}),
					...(after.endTurn ? { terminate: true } : {}),
				};
			},
		});

		pi.registerTool({
			name: "read_board",
			label: "Read board",
			description: "Read swarm board posts after a post number (default: after your last read).",
			defaultActive: false,
			parameters: Type.Object({ after: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
			executionMode: "sequential",
			async execute(_id, params) {
				const page = needLive().read(params.after, params.limit);
				// Every page is returned whole. It is a wait when it is empty, or when this turn already read
				// the same position and nothing newer has been posted since: polling. Paging through
				// history, read before or not, moves forward and is not. The last wait in a turn ends it.
				const at = `${params.after ?? "next"}:${params.limit ?? ""}`;
				const last = page.entries.at(-1)?.seq ?? 0;
				const polled = pagesThisTurn.has(at) && pagesThisTurn.get(at)! >= last;
				pagesThisTurn.set(at, last);
				if (page.entries.length && !polled) return { content: text(formatPage(page)), details: {} };
				const w = waited(
					page.entries.length
						? `${formatPage(page)}\n\nYou read this same page earlier in this turn, and nothing has been posted since.`
						: formatPage(page),
				);
				return { content: text(w.note), details: {}, ...(w.endTurn ? { terminate: true } : {}) };
			},
		});

		pi.registerTool({
			name: "swarm_finish",
			label: "Finish swarm",
			description:
				"End the swarm once members have landed their work and the verifier has signed off: stops members, removes clean worktrees (branches stay) and writes results.json. It is refused while that is not so (and in a timed run until the time warning), unless blocker names what stops all useful work. Call it once.",
			defaultActive: false,
			parameters: Type.Object({
				summary: Type.String({ description: "What was done and which branches to merge" }),
				blocker: Type.Optional(
					Type.String({
						description:
							"Only to finish before the work is done (or before a timed run's warning): the blocker that stops all useful work",
					}),
				),
			}),
			executionMode: "sequential",
			async execute(_id, params) {
				const r = await needLive().finish(params.summary, params.blocker);
				if ("refused" in r) {
					refresh();
					if (r.endTurn) turnEnd ??= r.refused.split("\n")[0];
					return { content: text(r.refused), details: {}, ...(r.endTurn ? { terminate: true } : {}) };
				}
				refresh();
				const moved = checkoutWarning(r);
				if (moved) uiCtx?.ui.notify(moved, "warning");
				return {
					content: text(
						`Swarm finished (${r.outcome}). Cost ${r.costIncomplete ? "incomplete" : `$${r.totals.costUsd.toFixed(3)}`}. ${r.completion ? completionText(r.completion) : "Branches are kept for the merge."}${moved ? ` ${moved}` : ""}`,
					),
					details: {},
				};
			},
		});

		// ── Screens ───────────────────────────────────────────────────────────

		const openMember = (id: MemberId) => {
			const lines = live?.recent(id) ?? [];
			pi.appendEntry("swarm-open", { member: id, texts: lines });
		};
		pi.registerEntryRenderer<{ member: string; texts: string[] }>("swarm-open", (entry, _o, theme) => ({
			render: (width: number) => {
				const d = entry.data;
				if (!d) return [];
				const body = d.texts.length ? d.texts.join("\n\n---\n\n") : "_No assistant text yet._";
				return [
					theme.fg("accent", theme.bold(`@${d.member} · recent turns`)),
					...kitFor(theme).markdown(body, width, 1),
				];
			},
			invalidate() {},
		}));

		const openBoard = async (ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			const view = new BoardView(snap, policy);
			const action = await ctx.ui.custom<ReturnType<BoardView["handleInput"]>>(
				(tui, theme, _kb, done) => {
					const unsubscribe = subscribeAll(() => {
						const s = active();
						if (s) view.update(s);
						tui.requestRender();
					});
					return {
						render: (width: number) => view.render(kitFor(theme), width, tui.terminal.rows),
						handleInput: (data: string) => {
							const result = view.handleInput(data, tui.terminal.columns, tui.terminal.rows);
							if (result) {
								unsubscribe();
								done(result);
							}
							tui.requestRender();
						},
						invalidate() {},
					};
				},
				{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
			);
			if (!action || action.type === "close") return;
			const swarm = running();
			if (action.type === "post") {
				const msg = await ctx.ui.input("Post to the board as you", "@worker-1 …");
				if (!msg?.trim()) return;
				if (swarm) ctx.ui.notify(`Posted #${swarm.postAsUser(msg).seq}`, "info");
				else ctx.ui.notify("Fixture mode: nothing is posted.", "info");
				return;
			}
			if (!swarm) {
				ctx.ui.notify(`Fixture mode: would ${action.type} @${action.member}.`, "info");
				return;
			}
			if (action.type === "open") openMember(action.member);
			else ctx.ui.notify(swarm.nudge(action.member), "info");
		};

		const openTriage = async (ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			if (!snap.stall) {
				ctx.ui.notify("No stall right now. The monitor will alert you if one appears.", "info");
				return;
			}
			const view = new TriageView(snap);
			const result = await ctx.ui.custom<ReturnType<TriageView["handleInput"]>>((tui, theme, _kb, done) => ({
				render: (width: number) => view.render(kitFor(theme), width),
				handleInput: (data: string) => {
					const r = view.handleInput(data);
					if (r) done(r);
					tui.requestRender();
				},
				invalidate() {},
			}));
			if (!result || result.type === "later") return;
			if (result.type === "board") return openBoard(ctx);
			const swarm = running();
			const member = snap.stall.member;
			if (!swarm) {
				ctx.ui.notify(`Fixture mode: would run "${result.action.label}" (${result.action.description}).`, "info");
				return;
			}
			try {
				const key = result.action.key;
				if (key === "e") {
					if (swarm.snapshot().stall?.alertSeq !== snap.stall.alertSeq) return;
					const outcome = await swarm.requestWorkerEscalation(member, `stall-${snap.stall.alertSeq}-${member}`);
					ctx.ui.notify(`@${member} escalation: ${outcome}`, outcome === "escalated" ? "info" : "warning");
					return;
				}
				if (key === "o") return openMember(member);
				const msg =
					key === "d"
						? await swarm.deliver(member)
						: key === "n"
							? swarm.nudge(member)
							: key === "c"
								? await swarm.compact(member)
								: key === "k"
									? await swarm.replace(member)
									: `Unknown action ${key}`;
				ctx.ui.notify(msg, "info");
			} catch (err) {
				ctx.ui.notify(`${result.action.label} failed: ${(err as Error).message}`, "error");
			}
		};

		const showStatus = async (ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			if (snap.acceptance)
				await running()
					?.listAcceptance?.()
					.catch(() => undefined);
			pi.appendEntry("swarm-status", { at: snap.now });
		};
		pi.registerEntryRenderer("swarm-status", (_entry, _options, theme) => ({
			render: (width: number) => {
				const snap = active();
				return snap
					? [
							...trayLines(kitFor(theme), snap, policy, width),
							...(snap.acceptance ? acceptanceLines(snap.acceptance, width) : []),
						]
					: [theme.fg("muted", "no swarm running")];
			},
			invalidate() {},
		}));

		const loadScene = async (scene: Scene, ctx: ExtensionContext) => {
			if (running()) {
				ctx.ui.notify("A swarm is running; stop it before loading a demo scene.", "warning");
				return;
			}
			detach?.();
			advice.clear();
			memory.cancel();
			live = undefined;
			if (scene === "plan") return runFixturePlan(ctx);
			const snap = fixture.setScene(scene);
			trayHidden = false;
			showTray(ctx);
			if (scene === "board") return openBoard(ctx);
			if (scene === "stall" && snap.stall) {
				const stall = snap.stall;
				pi.sendMessage({
					customType: "swarm",
					content: `**@monitor → you · #${stall.alertSeq} · ${defaultClock(stall.detectedAt)}** ${snap.posts.find((p) => p.seq === stall.alertSeq)?.text ?? ""} Rules hit: ${stall.rules.join(", ")}. Press alt+t or run /swarm triage.`,
					display: true,
				});
				if (policy.stallTriage === "auto-open") await openTriage(ctx);
			}
		};

		const stop = async (arg: string, ctx: ExtensionContext) => {
			const snap = requireSwarm(ctx);
			if (!snap) return;
			const member = arg.replace(/^@/, "").trim();
			const swarm = running();
			if (!swarm) {
				if (member) {
					if (!fixture.stop(member)) ctx.ui.notify(`No stoppable member @${member}`, "warning");
					else ctx.ui.notify(`Stopped @${member} (fixture)`, "info");
					return;
				}
				fixture.stop();
				ctx.ui.setWidget(WIDGET, undefined);
				ctx.ui.notify(`Stopped ${snap.plan.id} (fixture). The board and worktrees are kept.`, "info");
				return;
			}
			if (member) {
				ctx.ui.notify(await swarm.stopMember(member), "info");
				return;
			}
			const r = await swarm.stop();
			if (!coordinatorActive) usageTarget = undefined;
			ctx.ui.setWidget(WIDGET, undefined);
			refresh();
			ctx.ui.notify(
				`Stopped ${snap.plan.id} · ${r.costIncomplete ? "incomplete" : `$${r.totals.costUsd.toFixed(3)}`}. The board, branches and any dirty worktrees are kept.${r.completion ? ` ${completionText(r.completion)}` : ""}`,
				"info",
			);
			const moved = checkoutWarning(r);
			if (moved) ctx.ui.notify(moved, "warning");
		};

		const plan = async (goal: string, ctx: ExtensionContext) => {
			if (running()) {
				ctx.ui.notify("A swarm is already running. Open it with /swarm board, or stop it with /swarm stop.", "warning");
				return;
			}
			if (!ctx.model) {
				ctx.ui.notify("Pick a model first (for example --provider llamacpp --model qwen3.5-9b).", "warning");
				return;
			}
			if (!ctx.hasUI) return;
			if (restoring) await restoring;
			if (gate) return;
			memory.cancel();
			policy = loadPolicy(ctx.cwd, (m) => ctx.ui.notify(`swarm policy: ${m}`, "warning"));
			const epoch = ++approvalEpoch;
			try {
				const owner = new ModelGate(pi, ctx.model, policy);
				gate = owner;
				owner.capture(ctx);
				const { git } = await gitState(ctx.cwd);
				if (
					epoch !== approvalEpoch ||
					!owner.current(ctx) ||
					!(await owner.approvePlanning(ctx)) ||
					epoch !== approvalEpoch ||
					!owner.current() ||
					ctx.signal?.aborted
				)
					return cleanup(owner);
				const current = () => gate === owner && approvalEpoch === epoch && owner.current() && !ctx.signal?.aborted;
				const selected = await chooseAdvice(ctx, goal, owner, current, advice.signal);
				if (!current()) return cleanup(owner);
				pi.setActiveTools([...new Set([...pi.getActiveTools(), "swarm_plan"])]);
				planning = { goal, called: false, nudged: false };
				advice.bind(planning, selected);
				pi.sendUserMessage(
					planningPrompt(goal, { git, maxActiveTurns: policy.maxActiveTurns, budgetUsd: policy.budgetUsd }),
				);
			} catch (err) {
				await cleanup();
				ctx.ui.notify((err as Error).message, "warning");
			}
		};

		/**
		 * Rebind a saved plan to today's policy and catalogue. Keep preview out of session history
		 * until approval. The coordinator then gets its prompt and the start notice.
		 */
		const planFromFile = async (file: string, ctx: ExtensionContext) => {
			if (running()) {
				ctx.ui.notify("A swarm is already running. Stop it with /swarm stop first.", "warning");
				return;
			}
			if (!ctx.model) {
				ctx.ui.notify("Pick a model first (for example --provider llamacpp --model qwen3.5-9b).", "warning");
				return;
			}
			if (!ctx.hasUI) return;
			if (restoring) await restoring;
			if (gate) return;
			memory.cancel();
			policy = loadPolicy(ctx.cwd, (m) => ctx.ui.notify(`swarm policy: ${m}`, "warning"));
			const epoch = ++approvalEpoch;
			let selected: Awaited<ReturnType<typeof chooseAdvice>>;
			let approved: Awaited<ReturnType<typeof confirmPlan>>;
			try {
				const input = savedPlanInput(JSON.parse(readFileSync(resolve(ctx.cwd, file), "utf8")));
				const owner = new ModelGate(pi, ctx.model, policy);
				gate = owner;
				owner.capture(ctx);
				const plan = buildPlan(input, hostedModelFrom(ctx.model as unknown as SessionModel), await gitState(ctx.cwd));
				approved = await confirmPlan(
					owner.preview(await repoRelative(plan, ctx), ctx),
					ctx,
					previewOnly,
					undefined,
					epoch,
				);
				if (
					!approved ||
					epoch !== approvalEpoch ||
					!(await owner.approveRun(approved.plan, ctx)) ||
					epoch !== approvalEpoch ||
					!owner.current() ||
					ctx.signal?.aborted
				)
					return cleanup(owner);
				const current = () => gate === owner && approvalEpoch === epoch && owner.current() && !ctx.signal?.aborted;
				selected = await chooseAdvice(ctx, approved.plan.goal, owner, current, advice.signal);
				if (!current()) return cleanup(owner);
				sendCard(approved.plan, approved.cardId);
			} catch (err) {
				await cleanup();
				ctx.ui.notify(`Could not read plan ${file}: ${(err as Error).message}`, "warning");
				return;
			}
			if (!approved || epoch !== approvalEpoch) return;
			try {
				const started = await startLive(approved.plan, approved.cardId, ctx, selected);
				if (!ctx.signal?.aborted && gate?.current() && running()) pi.sendUserMessage(started);
			} catch (err) {
				live = undefined;
				usageTarget = undefined;
				refresh();
				await cleanup();
				ctx.ui.notify(`The swarm did not start: ${(err as Error).message}`, "warning");
			}
		};

		pi.registerCommand("swarm", {
			description:
				"Plan and start a swarm: /swarm <goal> · board · status · criteria · memory [review <run-id>] · triage · stop [@member] · demo <scene>",
			getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
				const [sub, rest] = prefix.split(/\s+/, 2);
				if (sub === "demo" && rest !== undefined) {
					return SCENES.filter((s) => s.startsWith(rest)).map((s) => ({ value: `demo ${s}`, label: s }));
				}
				// A subcommand typed in full gets no menu: Pi's Enter applies an argument completion instead of
				// submitting, so an open menu would make `/swarm board` take two Enters.
				if (SUBCOMMANDS.some((c) => c.name === prefix)) return null;
				const items = SUBCOMMANDS.filter((c) => c.name.startsWith(prefix)).map((c) => ({
					value: c.name,
					label: c.name,
					description: c.description,
				}));
				return items.length ? items : null;
			},
			handler: async (args, ctx) => {
				uiCtx = ctx;
				const [sub = "", ...restParts] = args.trim().split(/\s+/);
				const rest = restParts.join(" ");
				switch (sub) {
					case "":
						if (active()) return showStatus(ctx);
						ctx.ui.notify(
							"Usage: /swarm <goal> · board · status · criteria · memory [review <run-id>] · triage · stop [@member] · demo <scene>",
							"info",
						);
						return;
					case "board":
						return openBoard(ctx);
					case "status":
						return showStatus(ctx);
					case "memory":
						if (restoring) await restoring;
						return memory.manage(
							ctx,
							rest,
							() =>
								!coordinatorActive &&
								!planning &&
								!gate &&
								!restoring &&
								!running() &&
								live?.snapshot()?.phase !== "planned",
						);
					case "criteria": {
						const swarm = running();
						if (!ctx.hasUI || !swarm?.snapshot().acceptance)
							return ctx.ui.notify("No interactive structured swarm running.", "info");
						try {
							await manageCriteria(ctx, swarm, running);
						} catch (err) {
							ctx.ui.notify(`Criteria unchanged: ${(err as Error).message}`, "error");
						}
						return;
					}
					case "triage":
						return openTriage(ctx);
					case "stop":
						return stop(rest, ctx);
					case "plan":
						if (!rest) {
							ctx.ui.notify(
								"Usage: /swarm plan <file> starts a saved plan, such as an earlier run's plan.json. To plan a new swarm, run /swarm <goal>.",
								"info",
							);
							return;
						}
						return planFromFile(rest, ctx);
					case "demo": {
						const scene = (rest || "running") as Scene;
						if (!SCENES.includes(scene)) {
							ctx.ui.notify(`Unknown scene "${rest}". Pick one of: ${SCENES.join(", ")}`, "warning");
							return;
						}
						return loadScene(scene, ctx);
					}
					default:
						return plan(args.trim(), ctx);
				}
			},
		});

		pi.registerShortcut("alt+s", { description: "Open the swarm board", handler: async (ctx) => openBoard(ctx) });
		pi.registerShortcut("alt+t", { description: "Open swarm stall triage", handler: async (ctx) => openTriage(ctx) });
		pi.registerShortcut("alt+w", {
			description: "Hide or show the swarm tray",
			handler: async (ctx) => {
				if (!active()) return;
				trayHidden = !trayHidden;
				showTray(ctx);
			},
		});
	};
}

export default createSwarmExtension();
