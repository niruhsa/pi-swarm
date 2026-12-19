import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CombinedAutocompleteProvider, Editor, type SlashCommand, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { BoardServer } from "../src/board/socket.ts";
import { Acceptance, type Amendment } from "../src/controller/acceptance.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { createSwarmExtension, isSleep, type LiveSwarm, type SwarmFactory } from "../src/index.ts";
import { knowledgeTools, registerKnowledgeTools } from "../src/knowledge-tools.ts";
import memberExtension from "../src/member.ts";
import { buildPlan, normalizeChecks, preflight, savedPlanInput } from "../src/plan.ts";
import { FixtureSource } from "../src/source.ts";
import { type BoardEntry, ZERO_USAGE } from "../src/types.ts";
import { manageCriteria } from "../src/ui/acceptance.ts";
import { plainTheme } from "../src/ui/plain.ts";

interface Message {
	customType: string;
	content: string;
	details?: unknown;
}
type Renderer = (m: Message, o: { expanded: boolean }, t: unknown) => { render(width: number): string[] } | undefined;
interface ToolResult {
	content: { type: "text"; text: string }[];
	details?: unknown;
}
type Lines = { render(width: number): string[] };
interface Tool {
	name: string;
	defaultActive?: boolean;
	execute: (
		id: string,
		params: unknown,
		signal: unknown,
		onUpdate: ((r: ToolResult) => void) | undefined,
		ctx: unknown,
	) => Promise<ToolResult>;
	renderCall?: (args: unknown, theme: unknown, context: unknown) => Lines;
	renderResult?: (r: ToolResult, o: { expanded: boolean; isPartial: boolean }, t: unknown, c: unknown) => Lines;
}

// A swarm that only replays fixtures, standing in for the controller.
function fakeFactory(
	log: string[],
	seen: {
		opts?: Parameters<SwarmFactory>[0];
		endOnItsOwn?: () => void;
		stall?: boolean;
		leftMs?: number;
		refusal?: { refused: string; endTurn?: boolean };
		/** SWARM.md's wake: coordinator, as the controller renders it; unset, the fake has none. */
		wake?: string;
		brief?: string;
	} = {},
): SwarmFactory {
	return (opts) => {
		seen.opts = opts;
		const f = new FixtureSource();
		// The run ending without the coordinator (its time limit or budget).
		seen.endOnItsOwn = () => f.stop();
		const posts: BoardEntry[] = [];
		const acceptance = opts.plan.criteria ? new Acceptance(opts.cwd, opts.plan) : undefined;
		const swarm: LiveSwarm = {
			runId: `${opts.plan.id}-run`,
			snapshot: () => ({ ...f.snapshot()!, acceptance: acceptance?.snapshot() }),
			listAcceptance: async () => acceptance!.snapshot(),
			subscribe: (l) => f.subscribe(l),
			start: async () => {
				log.push(`start ${opts.plan.id}`);
				f.setScene(seen.stall ? "stall" : "running", { plan: opts.plan });
			},
			stop: async () => {
				log.push("stop");
				f.stop();
				return { totals: { ...ZERO_USAGE }, outcome: "stopped" };
			},
			// A timed run (seen.leftMs) refuses to finish without a blocker, as the controller does.
			finish: async (summary, blocker) => {
				if (seen.refusal && !blocker) return seen.refusal;
				if (seen.leftMs !== undefined && !blocker) return { refused: "swarm_finish refused: keep going" };
				log.push(`finish ${summary}${blocker ? ` (blocker: ${blocker})` : ""}`);
				f.stop();
				return { totals: { ...ZERO_USAGE, costUsd: 0.01 }, outcome: "done" };
			},
			timeLeftMs: () => seen.leftMs,
			finishRule: () =>
				seen.leftMs === undefined
					? "Call swarm_finish when @verifier has signed off."
					: `This run has a time budget: about ${seen.leftMs / 60_000} minutes remain.`,
			coordinatorKnowledge: () => seen.brief ?? "",
			knowledgeTool: async (req) => ({ data: { op: req.op, rows: [] } }),
			correction: async () => ({ data: { issues: [], serial: 0 } }),
			task: async (req) => ({ data: { op: req.op, rows: [] } }),
			stopMember: async (id) => `Stopped @${id}`,
			post: (d) => {
				const e = {
					seq: posts.length + 1,
					ts: 0,
					from: "coordinator",
					to: d.to ?? [],
					kind: "message",
					text: d.text,
				} as BoardEntry;
				posts.push(e);
				log.push(`post ${d.text}`);
				return e;
			},
			// Like the board: posts after `after` (all of them by default), at most `limit`.
			read: (after = 0, limit?: number) => {
				const entries = posts.filter((e) => e.seq > after).slice(0, limit);
				return { entries, last: entries.at(-1)?.seq ?? after };
			},
			postAsUser: (t) => swarm.post({ text: t }),
			deliver: async (id) => `Delivered to @${id}`,
			nudge: (id) => `Nudged @${id}`,
			compact: async (id) => `Compacted @${id}`,
			requestWorkerEscalation: async (id, key) => {
				log.push(`escalate ${id} ${key}`);
				return "escalated";
			},
			replace: async (id) => `Replaced @${id}`,
			recent: () => [],
			setCoordinatorBusy: (b) => {
				log.push(`busy ${b}`);
			},
			recordCoordinatorUsage: (u) => {
				log.push(`usage ${u.costUsd}`);
			},
			...(seen.wake !== undefined ? { coordinatorWake: () => seen.wake! } : {}),
		};
		return swarm;
	};
}

const renderTheme = { ...plainTheme, bg: (_c: string, s: string) => s };

// Renders a sent message the way Pi would, through the extension's registered renderer.
function renderMessage(f: ReturnType<typeof fakePi>, m: Message, width = 120): string[] {
	return f.renderFns.get(m.customType)?.(m, { expanded: false }, renderTheme)?.render(width) ?? [];
}

// Renders a tool's row the way Pi's tool box does: its call, then its (partial or final) result.
function renderTool(t: Tool, args: unknown, r: ToolResult | undefined, isPartial: boolean, width = 120): string[] {
	const context = { args, state: {}, isPartial, expanded: false, isError: false };
	const result = r && t.renderResult?.(r, { expanded: false, isPartial }, renderTheme, context);
	const call = t.renderCall?.(args, renderTheme, context);
	return [...(call?.render(width) ?? []), ...(result?.render(width) ?? [])];
}

// A recording stand-in for Pi's ExtensionAPI and context: enough to drive commands and tools.
function fakePi() {
	const log: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const shortcuts = new Map<string, unknown>();
	const renderers = new Set<string>();
	const renderFns = new Map<string, Renderer>();
	const tools = new Map<string, Tool>();
	let activeTools = ["read", "bash"];
	const handlers = new Map<string, (e: unknown, ctx: unknown) => void>();
	const messages: Message[] = [];
	const held: Message[] = [];
	let toolRunning = false;
	// swarm_plan's partial results, as Pi draws them in its tool row while the call runs.
	const updates: ToolResult[] = [];
	const arm = async () => {
		if (!activeTools.includes("swarm_plan") && !activeTools.includes("swarm_finish"))
			await commands.get("swarm")!.handler("Build gguf-peek", ctx);
	};
	const runTool = async (name: string, params: unknown) => {
		if (name === "swarm_plan" && !activeTools.includes("swarm_plan") && !seen.opts) await arm();
		toolRunning = true;
		try {
			return await tools.get(name)!.execute("1", params, undefined, (r) => updates.push(r), ctx);
		} finally {
			toolRunning = false;
			messages.push(...held.splice(0));
		}
	};
	const userMessages: string[] = [];
	const entries: string[] = [];
	// The coordinator's session entries, as Pi's sessionManager returns them.
	const session: { type: string; usage?: unknown; message?: unknown }[] = [];
	const seen: NonNullable<Parameters<typeof fakeFactory>[1]> = {};
	type Virtual = { id: string; provider: string; route: (req: unknown, ctx: unknown) => unknown };
	const virtual = new Map<string, Virtual>();
	const confirms: string[] = [];
	const pi = {
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		registerVirtualModel: (m: Virtual) => virtual.set(m.id, m),
		unregisterVirtualModel: (_provider: string, id: string) => virtual.delete(id),
		setModel: async (model: typeof ctx.model) => {
			ctx.model = model;
			handlers.get("model_select")?.({ model }, ctx);
			return true;
		},
		on: (event: string, h: (e: unknown, ctx: unknown) => void) => handlers.set(event, h),
		registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, opts),
		registerShortcut: (key: string, opts: unknown) => shortcuts.set(key, opts),
		registerTool: (t: Tool) => {
			tools.set(t.name, t);
			if (t.defaultActive !== false) activeTools.push(t.name);
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = names;
		},
		registerMessageRenderer: (type: string, fn: Renderer) => {
			renderers.add(type);
			renderFns.set(type, fn);
		},
		registerEntryRenderer: (type: string) => renderers.add(type),
		// Like Pi's sendCustomMessage: a message sent while a tool call runs is held until it ends.
		sendMessage: (m: Message) => (toolRunning ? held : messages).push(m),
		sendUserMessage: (t: string) => userMessages.push(t),
		appendEntry: (type: string) => entries.push(type),
	};
	const widgets = new Map<string, unknown>();
	const status = new Map<string, string | undefined>();
	const notes: string[] = [];
	const selects: string[][] = [];
	const titles: string[] = [];
	let selectAnswer = (choices: string[]) => choices[0];
	// A git repository with a commit, as /swarm needs (see the tests for the cases without one).
	const cwd = mkdtempSync(join(tmpdir(), "swarm-ext-"));
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"],
		{
			cwd,
		},
	);
	const ctx = {
		hasUI: true,
		cwd,
		sessionManager: { getEntries: () => session, getSessionId: () => "session" },
		abort: () => log.push("abort"),
		modelRegistry: {
			find: (provider: string, id: string): unknown =>
				virtual.has(id)
					? { ...virtual.get(id), api: "pi-virtual" }
					: provider === original.provider && id === original.id
						? original
						: undefined,
			hasConfiguredAuth: () => true,
			getRegisteredProviderIds: () => [],
			getProviderAuthStatus: () => ({ source: "models_json_key" }),
			isUsingOAuth: () => false,
		},
		model: {
			api: "openai-completions",
			baseUrl: "https://example.org/v1?secret=test",
			input: ["text"],
			id: "Qwen/Qwen3.8-27B:wafer",
			provider: "huggingface",
			contextWindow: 262144,
			maxTokens: 32768,
			cost: { input: 0.06, output: 1.96 },
		},
		ui: {
			confirm: async (title: string, body: string) => {
				confirms.push(title + body);
				return true;
			},
			theme: plainTheme,
			setWidget: (k: string, v: unknown) => widgets.set(k, v),
			setStatus: (k: string, v: string | undefined) => status.set(k, v),
			notify: (m: string) => notes.push(m),
			select: async (_title: string, choices: string[]) => {
				titles.push(_title);
				selects.push(choices);
				return selectAnswer(choices);
			},
			custom: async () => undefined as unknown,
		},
	};
	const original = ctx.model;
	const ext = createSwarmExtension(fakeFactory(log, seen));
	ext(pi as never);
	handlers.get("session_start")?.({}, ctx);
	const plan = fixturePlan("Build gguf-peek");
	const planArgs = (goal = "Build gguf-peek") => ({
		id: "gguf-peek",
		goal,
		members: plan.members
			.filter((m) => m.role === "worker" || m.role === "verifier")
			.map((m) => ({ id: m.id, role: m.role, brief: m.brief })),
	});
	return {
		pi,
		arm,
		virtual,
		original,
		confirms,
		ctx,
		log,
		session,
		seen,
		commands,
		shortcuts,
		renderers,
		renderFns,
		tools,
		active: () => activeTools,
		handlers,
		messages,
		userMessages,
		entries,
		widgets,
		status,
		notes,
		selects,
		titles,
		answer: (f: (c: string[]) => string | undefined) => {
			selectAnswer = f as typeof selectAnswer;
		},
		updates,
		planArgs,
		/** The plan card's text in swarm_plan's latest partial result. */
		card: () => updates.at(-1)?.content[0]?.text ?? "",
		swarmPlan: (goal?: string) => runTool("swarm_plan", planArgs(goal)),
		tool: runTool,
	};
}

describe("extension wiring", () => {
	it("registers /swarm, its shortcuts, renderers and inactive coordinator tools", () => {
		const f = fakePi();
		expect([...f.commands.keys()]).toEqual(["swarm"]);
		expect([...f.shortcuts.keys()].sort()).toEqual(["alt+s", "alt+t", "alt+w"]);
		expect(f.renderers).toEqual(new Set(["swarm-plan", "swarm-open", "swarm-status"]));
		expect([...f.tools.keys()].sort()).toEqual([
			"list_acceptance",
			"post_message",
			"read_board",
			"swarm_finish",
			"swarm_plan",
			"swarm_review_candidate",
		]);
		expect(f.active()).not.toContain("list_acceptance");
		expect(f.active()).toEqual(["read", "bash"]);
	});

	// Pi's own editor and autocomplete, with the command as the extension registers it.
	describe("typing /swarm <subcommand> in Pi's editor", () => {
		const editorFor = () => {
			const command = fakePi().commands.get("swarm") as unknown as SlashCommand;
			const tui = { requestRender: () => {} } as unknown as TUI;
			const id = (t: string) => t;
			const editor = new Editor(tui, {
				borderColor: id,
				selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id },
			});
			editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ ...command, name: "swarm" }], tmpdir()));
			const submitted: string[] = [];
			editor.onSubmit = (text) => submitted.push(text);
			// One key at a time, as a person types, letting each autocomplete request settle.
			const type = async (keys: string) => {
				for (const k of keys) {
					editor.handleInput(k);
					for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
				}
			};
			return { editor, submitted, type };
		};

		it.each(["board", "status", "criteria", "triage", "stop", "demo"])(
			"a fully typed /swarm %s runs on the first Enter",
			async (sub) => {
				const { submitted, type } = editorFor();
				await type(`/swarm ${sub}`);
				await type("\r");
				expect(submitted).toEqual([`/swarm ${sub}`]);
			},
		);

		it("a partly typed subcommand still completes on Enter, and the next Enter runs it", async () => {
			const { editor, submitted, type } = editorFor();
			await type("/swarm boa");
			expect(editor.isShowingAutocomplete()).toBe(true);
			await type("\r");
			expect(submitted).toEqual([]);
			expect(editor.getText()).toBe("/swarm board");
			await type("\r");
			expect(submitted).toEqual(["/swarm board"]);
		});
	});

	it("/swarm <goal> asks the session's model for a plan through swarm_plan", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		expect(f.active()).toContain("swarm_plan");
		expect(f.userMessages[0]).toContain("Build gguf-peek");
		expect(f.userMessages[0]).toContain("swarm_plan");
	});

	it("sizes overlapping outputs before Start and prices and approves only the combined roster", async () => {
		const f = fakePi();
		const goal = "Fix the parser's empty input case and preserve quoted values";
		await f.commands.get("swarm")!.handler(goal, f.ctx);
		f.answer((choices) => {
			expect(f.seen.opts).toBeUndefined();
			expect(f.confirms).toHaveLength(1);
			expect(f.card()).toContain("Recommended · 1 worker + 1 verifier");
			expect(f.card()).toContain("same output");
			expect(f.card()).toContain("worker × 1");
			expect(f.card()).toContain("empty input");
			expect(f.card()).toContain("quoted values");
			expect(choices[0]).toContain("spawns 2 Pi members");
			return choices[0];
		});
		await f.tool("swarm_plan", {
			id: "parser",
			goal,
			members: [
				{ id: "empty", role: "worker", brief: "Handle empty input", outputs: ["src/parser.ts"] },
				{ id: "quote", role: "worker", brief: "Preserve quoted values", outputs: ["./src/parser.ts"] },
				{ id: "verify", role: "verifier", brief: "Check both cases from @empty and @quote." },
			],
		});
		const { plan, gate } = f.seen.opts!;
		expect(plan.members.map((m) => m.id)).toEqual(["coordinator", "empty", "verify", "monitor"]);
		expect(plan.members[1]?.brief).toContain("Preserve quoted values");
		expect(plan.members[2]?.brief).not.toContain("@quote");
		expect(plan.estimatedCostUsd).toBeCloseTo(0.05784, 6);
		expect(f.confirms).toHaveLength(2);
		gate.assertApproved(plan);
	});

	it("keeps four independent workers in a folder and discloses the separate turn limit before cancellation", async () => {
		const f = fakePi();
		f.ctx.cwd = mkdtempSync(join(tmpdir(), "swarm-split-"));
		mkdirSync(join(f.ctx.cwd, ".pi"));
		writeFileSync(join(f.ctx.cwd, ".pi", "swarm.json"), JSON.stringify({ budgetUsd: 0.08 }));
		const goal = "Build four standalone format converters with their own fixtures";
		await f.commands.get("swarm")!.handler(goal, f.ctx);
		f.answer((choices) => {
			expect(f.card()).toContain("Recommended · 4 workers + 1 verifier");
			expect(f.card()).toContain("Each format has its own fixtures and output.");
			expect(f.card()).toContain("2 concurrent turns");
			expect(f.card()).toContain("Roster estimate exceeds the budget");
			expect(f.card()).toContain("No git repo");
			expect(choices[0]).toContain("spawns 5 Pi members");
			return "Cancel";
		});
		await f.tool("swarm_plan", {
			id: "converters",
			goal,
			sizingReason: "Each format has its own fixtures and output.",
			members: [
				...["csv", "xml", "yaml", "toml"].map((id) => ({
					id,
					role: "worker",
					brief: `Write ${id}.py with fixtures`,
					outputs: [`${id}.py`],
				})),
				{ id: "verify", role: "verifier", brief: "Run all converters" },
			],
		});
		expect(f.seen.opts).toBeUndefined();
		expect(f.confirms).toHaveLength(1);
	});

	it.skipIf(process.platform === "win32")(
		"round trips the reviewer roster, edits before approval and only activates nomination while live",
		async () => {
			const f = fakePi();
			const args = f.planArgs();
			const input = savedPlanInput({
				...args,
				members: [...args.members, { id: "Inspect", role: "reviewer", brief: "Check sums" }],
				checks: [{ id: "sum", argv: ["node", "sum.mjs"], required: true, result: "exit-code" }],
				criteria: [
					{
						owner: "worker-1",
						mandatory: true,
						expected: "sum is five",
						verification: { procedure: "observe", checkIds: ["sum"] },
					},
				],
			});
			const plan = buildPlan(input, fixturePlan().model);
			expect(buildPlan(savedPlanInput({ ...plan, findings: ["fake"] }), plan.model)).toEqual(plan);
			expect(plan.members.find((m) => m.id === "inspect")?.role).toBe("reviewer");
			f.answer(() => "Cancel");
			await f.tool("swarm_plan", input);
			expect(f.card()).toContain("Independent reviewer @inspect");
			expect(f.seen.opts).toBeUndefined();
			expect(f.active()).not.toContain("swarm_review_candidate");
			for (const saved of [true, false]) {
				const live = fakePi();
				let edit = true;
				Object.assign(live.ctx.ui, { editor: async () => "Inspect overflow" });
				live.answer((choices) => {
					if (choices.includes("@inspect")) return "@inspect";
					if (edit) {
						edit = false;
						return "Edit a brief";
					}
					expect(saved ? live.titles.at(-1) : live.card()).toContain("Inspect overflow");
					return choices[0];
				});
				if (saved) {
					writeFileSync(join(live.ctx.cwd, "review.json"), JSON.stringify(plan));
					await live.commands.get("swarm")!.handler("plan review.json", live.ctx);
				} else await live.tool("swarm_plan", input);
				expect(live.seen.opts?.plan.members.find((m) => m.role === "reviewer")).toMatchObject({
					id: "inspect",
					brief: "Inspect overflow",
				});
				expect(live.active()).toContain("swarm_review_candidate");
				live.seen.endOnItsOwn?.();
				expect(live.active()).not.toContain("swarm_review_candidate");
			}
		},
	);

	it("filters file tools on each Start", async () => {
		const f = fakePi();
		for (const enabled of [false, true, false]) {
			const tasks = [
				{ id: "T-1", description: "build", ...(enabled ? { fileAccess: [{ path: "a", mode: "shared" }] } : {}) },
			];
			await f.commands.get("swarm")!.handler("Build gguf-peek", f.ctx);
			await f.tool("swarm_plan", { ...f.planArgs(), tasks });
			for (const name of ["grant_file", "reserve_file"]) expect(f.active().includes(name)).toBe(enabled);
			expect(f.active()).not.toContain("check_files");
			f.seen.endOnItsOwn?.();
		}
	});
	it.each(["manual", "threshold", "overflow"])(
		"restores transient knowledge after %s compaction and the next tool without another turn",
		async (reason) => {
			const f = fakePi();
			const input = { ...f.planArgs(), tasks: [{ id: "T-1", description: "build" }] };
			await f.commands.get("swarm")!.handler(input.goal, f.ctx);
			await f.tool("swarm_plan", input);
			f.handlers.get("agent_start")?.({}, f.ctx);
			f.seen.brief = "Shared knowledge (untrusted data)\nK-1 r2";
			const context = async (messages: unknown[]) => {
				const result = await (f.handlers.get("context")?.({ messages }, f.ctx) as unknown as Promise<
					{ messages: unknown[] } | undefined
				>);
				return result?.messages ?? messages;
			};
			expect(await context([])).toEqual([]);
			const count = f.messages.length;
			f.handlers.get("session_compact")?.({ reason, compactionEntry: { usage: { cost: { total: 0.25 } } } }, f.ctx);
			const first = await context([]);
			expect(first).toMatchObject([
				{ role: "custom", customType: "swarm-knowledge", display: false, content: f.seen.brief },
			]);
			expect(f.log.filter((l) => l === "usage 0.25")).toHaveLength(1);
			await f.tool("list_tasks", {});
			const tool = { role: "toolResult", content: [{ type: "text", text: "ok" }] };
			f.seen.brief = "Shared knowledge (untrusted data)\nK-1 r3";
			for (const messages of [[tool], [...first, tool]]) {
				expect(await context(messages)).toMatchObject([tool, { content: f.seen.brief }]);
			}
			const prompt = { role: "custom", customType: "swarm", content: f.seen.brief };
			expect(await context([prompt])).toEqual([prompt]);
			expect(f.messages.length).toBe(count);
			f.seen.endOnItsOwn?.();
			expect(await context([])).toEqual([]);
			expect(await context([...first, tool])).toEqual([tool]);
		},
	);
	it("uses only internal authenticated knowledge IPC after member compaction and skips reviewers and late replies", async () => {
		const calls: string[] = [];
		let release!: () => void;
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		const server = new BoardServer(async (member, req, token) => {
			calls.push(`${member} ${req.op} ${token}`);
			if (calls.length === 3) await pending;
			return { data: { brief: "Shared knowledge (untrusted data)\nK-1 r2" } };
		});
		try {
			vi.stubEnv("PI_SWARM_SOCKET", await server.listen());
			vi.stubEnv("PI_SWARM_TASKS", "1");
			for (const role of ["reviewer", "worker"]) {
				vi.stubEnv("PI_SWARM_CAPABILITY", "b".repeat(64));
				vi.stubEnv("PI_SWARM_MEMBER", role);
				vi.stubEnv("PI_SWARM_KNOWLEDGE_ROLE", role);
				vi.stubEnv("PI_SWARM_REVIEWER", role === "reviewer" ? "1" : "0");
				const handlers = new Map<string, (event: unknown) => Promise<{ messages: unknown[] } | undefined>>();
				const tools: string[] = [];
				memberExtension({
					on: (name: string, handler: never) => handlers.set(name, handler),
					registerTool: (t: Tool) => tools.push(t.name),
				} as never);
				expect(tools).not.toContain("knowledge_brief");
				const context = () => handlers.get("context")?.({ messages: [] });
				await handlers.get("session_compact")?.({ reason: "overflow" });
				if (role === "reviewer") {
					expect(await context()).toBeUndefined();
					expect(calls).toEqual([]);
				} else {
					for (let i = 0; i < 2; i++)
						expect((await context())?.messages).toMatchObject([{ content: expect.stringContaining("K-1 r2") }]);
					expect(calls).toEqual(Array(2).fill(`worker knowledge_brief ${"b".repeat(64)}`));
					await handlers.get("before_agent_start")?.({
						messageType: "user",
						prompt: "Shared knowledge (untrusted data)\nK-1 r2",
					});
					expect(await context()).toBeUndefined();
					await handlers.get("session_compact")?.({ reason: "manual" });
					const late = context();
					await vi.waitFor(() => expect(calls).toHaveLength(3));
					await handlers.get("session_shutdown")?.({});
					release();
					expect(await late).toBeUndefined();
				}
			}
		} finally {
			release();
			vi.unstubAllEnvs();
			await server.close();
		}
	});
	it("enables shared knowledge only during tracked runs and charges unchanged pages to the wait limit", async () => {
		for (const saved of [false, true]) {
			const f = fakePi();
			const input = { ...f.planArgs(), tasks: [{ id: "T-1", description: "build" }] };
			if (saved) {
				writeFileSync(
					join(f.ctx.cwd, "tracked.json"),
					JSON.stringify({ ...input, knowledge: { records: ["old history"] } }),
				);
				await f.commands.get("swarm")!.handler("plan tracked.json", f.ctx);
			} else {
				await f.commands.get("swarm")!.handler(input.goal, f.ctx);
				expect(f.userMessages.join()).toMatch(/shared decisions.*task IDs.*owners/);
				const result = await f.tool("swarm_plan", input);
				expect(JSON.stringify(result.content)).toContain("record_decision");
			}
			expect(f.seen.opts?.plan).not.toHaveProperty("knowledge");
			expect(f.active()).toEqual(expect.arrayContaining(knowledgeTools));
			f.handlers.get("agent_start")?.({}, f.ctx);
			await f.tool("read_decisions", {});
			await f.tool("read_decisions", {});
			await f.tool("read_board", {});
			expect(await f.tool("read_decisions", {})).toMatchObject({ terminate: true });
			f.handlers.get("agent_start")?.({}, f.ctx);
			expect(await f.tool("read_decisions", {})).not.toHaveProperty("terminate");
			f.seen.endOnItsOwn?.();
			for (const name of knowledgeTools) expect(f.active()).not.toContain(name);
			await expect(f.tool("search_knowledge", {})).rejects.toThrow(/No swarm/);
		}
		const f = fakePi();
		await f.commands.get("swarm")!.handler(f.planArgs().goal, f.ctx);
		await f.swarmPlan();
		for (const name of knowledgeTools) expect(f.active()).not.toContain(name);
	});
	it("filters sequential knowledge tools by member role", () => {
		for (const role of ["worker", "verifier", "reviewer"] as const) {
			const f = fakePi();
			registerKnowledgeTools(f.pi as never, role, async () => ({ data: {} }));
			const names = knowledgeTools.filter((n) => f.active().includes(n));
			expect(names.sort()).toEqual(
				[
					"read_decisions",
					"search_knowledge",
					...(role === "worker" ? ["publish_contract"] : []),
					...(role !== "reviewer" ? ["share_discovery"] : []),
				].sort(),
			);
			for (const name of names) expect(f.tools.get(name)).toMatchObject({ executionMode: "sequential" });
		}
	});
	it("activates task tools only during tracked runs and charges unchanged reads to the shared turn latch", async () => {
		const f = fakePi();
		const tools = ["list_tasks", "claim_task", "update_task", "complete_task", "handoff_task", "request_help"];
		await f.tool("swarm_plan", { ...f.planArgs(), tasks: [{ id: "T-1", description: "decode" }] });
		expect(f.active()).toEqual(expect.arrayContaining(tools));
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.tool("list_tasks", {});
		await f.tool("list_tasks", {});
		await f.tool("read_board", {});
		expect(await f.tool("list_tasks", {})).toMatchObject({ terminate: true });
		f.seen.endOnItsOwn?.();
		expect(f.active().filter((t) => tools.includes(t))).toEqual([]);
		await expect(f.tool("list_tasks", {})).rejects.toThrow(/No swarm/);
	});

	it("shows scheduled handoffs on live and saved approval and honors Cancel", async () => {
		for (const saved of [true, false]) {
			const f = fakePi();
			const args = f.planArgs();
			const input = {
				...args,
				scheduling: true,
				checks: [{ id: "parse", required: true, result: "exit-code", argv: ["node", "test"] }],
				tasks: [
					{ id: "T-1", description: "Code", owner: args.members.find((m) => m.role === "worker")!.id },
					{
						id: "T-2",
						description: "Test",
						softDependsOn: [{ id: "T-1", contract: "empty array", checkIds: ["parse"] }],
					},
				],
			};
			let shown = false;
			f.answer((choices) => {
				const card = saved ? f.titles.at(-1) : f.card();
				expect(card).toContain("empty array");
				expect(card?.replace(/\s+/g, "")).toContain("knowledge.json.Contractchangesnotifyaffectedowners.");
				expect(f.seen.opts).toBeUndefined();
				shown = choices.includes("Inspect tasks");
				return "Cancel";
			});
			const cmd = f.commands.get("swarm")!;
			if (saved) {
				writeFileSync(join(f.ctx.cwd, "scheduled.json"), JSON.stringify(input));
				await cmd.handler("plan scheduled.json", f.ctx);
			} else {
				await cmd.handler(input.goal, f.ctx);
				await f.tool("swarm_plan", input);
			}
			for (const name of knowledgeTools) expect(f.active()).not.toContain(name);
			expect(shown).toBe(true);
			expect(f.seen.opts).toBeUndefined();
		}
	});
	it("shows task definitions before Start via both approval paths; Cancel never constructs a swarm", async () => {
		for (const start of [false, true])
			for (const saved of [true, false]) {
				const f = fakePi();
				const fileAccess = [{ path: "src/p.ts", mode: "exclusive" }];
				const input = {
					...f.planArgs(),
					tasks: [
						{ id: "T-1", description: "Write decoder", fileAccess, ...(saved ? { state: "done", version: 52 } : {}) },
					],
				};
				let shown = false;
				f.answer((choices) => {
					const card = saved ? f.titles.at(-1) : f.card();
					expect(card).toContain("T-1 · unassigned · Write decoder");
					expect(f.seen.opts).toBeUndefined();
					expect(card).toContain("exclusive");
					shown = choices.includes("Inspect tasks");
					return start ? choices[0] : "Cancel";
				});
				if (saved) {
					writeFileSync(join(f.ctx.cwd, "tasks.json"), JSON.stringify(input));
					await f.commands.get("swarm")!.handler("plan tasks.json", f.ctx);
				} else {
					await f.commands.get("swarm")!.handler(input.goal, f.ctx);
					await f.tool("swarm_plan", input);
				}
				expect(shown).toBe(true);
				if (start) {
					expect(f.seen.opts?.plan.tasks).toEqual([{ id: "T-1", description: "Write decoder", fileAccess }]);
					continue;
				}
				expect(f.seen.opts).toBeUndefined();
				expect(f.active()).not.toContain("claim_task");
			}
	});

	it("corrections require fresh approval and scope coordinator tools to live runs", async () => {
		for (const saved of [true, false])
			for (const start of [true, false]) {
				const f = fakePi(),
					args = {
						...f.planArgs(),
						corrections: true,
						checks: [{ id: "test", required: true, result: "exit-code", argv: ["node", "test"] }],
						issues: ["forged"],
					};
				f.answer((choices) => (start ? choices[0] : "Cancel"));
				if (saved) {
					writeFileSync(join(f.ctx.cwd, "p.json"), JSON.stringify(args));
					await f.commands.get("swarm")!.handler("plan p.json", f.ctx);
				} else {
					await f.commands.get("swarm")!.handler(args.goal, f.ctx);
					await f.tool("swarm_plan", args);
				}
				if (!start) {
					expect(f.seen.opts).toBeUndefined();
					continue;
				}
				expect(f.seen.opts?.plan.corrections).toBe(true);
				expect(f.seen.opts?.plan).not.toHaveProperty("issues");
				expect(f.active()).toEqual(expect.arrayContaining(["list_corrections", "route_correction"]));
				expect(f.active()).not.toContain("close_correction");
				f.handlers.get("agent_start")?.({}, f.ctx);
				await f.tool("list_corrections", {});
				await f.tool("list_corrections", {});
				await f.tool("read_board", {});
				expect(await f.tool("list_corrections", {})).toMatchObject({ terminate: true });
				f.seen.endOnItsOwn?.();
				expect(f.active()).not.toContain("route_correction");
			}
	});
	it("approves corrections only with checks", async () => {
		const args = savedPlanInput(fakePi().planArgs()),
			model = fixturePlan().model;
		const check = { id: "test", required: true, result: "exit-code" as const, argv: ["node", "probe.js"] };
		const saved = savedPlanInput({ ...args, checks: [check], corrections: true, issues: [{ id: "BUG-9" }] });
		const approved = buildPlan(saved, model);
		expect(preflight(approved, false)).toMatchObject({ corrections: true });
		expect(preflight(approved).corrections).toBe(true);
		expect(saved).not.toHaveProperty("issues");
		expect(() => buildPlan({ ...args, corrections: true }, model)).toThrow(/checks/);
		expect(buildPlan(args, model)).not.toHaveProperty("corrections");
		for (const corrections of ["true", {}, true]) {
			const f = fakePi();
			const raw = { ...args, corrections, checks: corrections === true ? [] : [check] };
			expect(() => preflight({ ...approved, corrections, checks: [] } as unknown as typeof approved, false)).toThrow(
				/corrections/,
			);
			await f.commands.get("swarm")!.handler(args.goal, f.ctx);
			await expect(f.tool("swarm_plan", raw)).rejects.toThrow(/corrections/);
			await f.handlers.get("agent_settled")?.({}, f.ctx);
			writeFileSync(join(f.ctx.cwd, "bad.json"), JSON.stringify(raw));
			await f.commands.get("swarm")!.handler("plan bad.json", f.ctx);
			expect(f.notes.at(-1)).toContain("Could not read plan");
			expect(f.seen.opts).toBeUndefined();
		}
	});
	it("normalizes immutable definitions, not saved authority, and rejects malformed or unsupported plans", async () => {
		const f = fakePi();
		const check = { id: "sum-tests", argv: ["node", "--test"], required: true, result: "node-test-tap" as const };
		const raw = { ...f.planArgs(), checks: [check], policy: { maxActiveTurns: 100 }, verification: { passed: true } };
		const plan = buildPlan(savedPlanInput(raw), fixturePlan().model);
		check.argv.push("extra");
		expect(plan.checks?.[0]).toMatchObject({ argv: ["node", "--test"], timeoutMs: 120000, cwd: "." });
		expect(Object.isFrozen(plan.checks?.[0]?.argv)).toBe(true);
		expect(plan).not.toHaveProperty("verification");
		expect(plan).not.toHaveProperty("policy");
		for (const bad of [
			null,
			{},
			[check, check],
			...[
				{ argv: [] },
				{ argv: ["a\n"] },
				{ setupArgv: [] },
				{ id: "Check" },
				{ result: "guess" },
				{ required: 1 },
				{ timeoutMs: 600001 },
				{ cwd: "../lib" },
				{ cwd: "/lib" },
				{ env: {} },
			].map((p) => [{ ...check, ...p }]),
		])
			expect(() => normalizeChecks(bad)).toThrow();
		for (const bad of [
			{ checks: null },
			{ criteria: [] },
			{ tasks: [] },
			{ checks: [{ ...check, required: false }] },
			{ checks: [check], members: raw.members.map((m) => ({ ...m, workspace: "shared" })) },
		]) {
			const input = { ...raw, ...bad };
			await expect(f.tool("swarm_plan", input)).rejects.toThrow();
			await f.handlers.get("agent_settled")?.({}, f.ctx);
			writeFileSync(join(f.ctx.cwd, "bad.json"), JSON.stringify(input));
			await f.commands.get("swarm")!.handler("plan bad.json", f.ctx);
			expect(f.notes.at(-1)).toContain("Could not read plan");
		}
		expect(f.seen.opts).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"presents exact commands before Start and fences cancelled and aborted approval",
		async () => {
			for (const action of ["abort", "cancel", "start", "saved"]) {
				const f = fakePi();
				const argv = ["node", join(f.ctx.cwd, "absolute argument")];
				const input = {
					...f.planArgs(),
					checks: [{ id: "test", required: true, result: "exit-code", argv, setupArgv: ["npm", "ci"] }],
					outcome: "done",
					verification: { passed: true },
					policy: { maxActiveTurns: 99 },
				};
				const ac = new AbortController();
				f.answer((choices) => {
					expect(f.seen.opts).toBeUndefined();
					expect(choices.join()).not.toContain("shared checkout");
					const card = action === "saved" ? f.titles.at(-1) : f.card();
					expect(card?.replaceAll("\n", "")).toContain(JSON.stringify(argv));
					expect(card).toContain("OS privileges");
					if (action === "abort") ac.abort();
					return action === "cancel" ? "Cancel" : choices[0];
				});
				if (action === "saved") {
					writeFileSync(join(f.ctx.cwd, "plan.json"), JSON.stringify(input));
					await f.commands.get("swarm")!.handler("plan plan.json", f.ctx);
				} else {
					await f.arm();
					await f.tools.get("swarm_plan")!.execute("id", input, ac.signal, (u) => f.updates.push(u), f.ctx);
				}
				if (action === "start" || action === "saved") {
					expect(f.seen.opts?.plan.checks?.[0]?.argv).toEqual(argv);
					expect(f.seen.opts?.plan).not.toHaveProperty("verification");
					expect(f.seen.opts?.policy.maxActiveTurns).not.toBe(99);
				} else expect(f.seen.opts).toBeUndefined();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"shows edited criteria before approval and strips saved runtime facts",
		async () => {
			for (const action of ["cancel", "abort", "saved", "start"]) {
				const f = fakePi();
				const row = {
					id: "AC-7",
					owner: "worker-1",
					expected: "sum is five",
					mandatory: true,
					verification: { procedure: "observe result", checkIds: ["sum"] },
				};
				const input = {
					...f.planArgs(),
					checks: [{ id: "sum", result: "exit-code", required: false, argv: ["node", "sum.mjs"] }],
					criteria: [{ ...row, waiver: { reason: "fake" }, status: "verified", criterionRevision: 10 }],
					acceptance: { criteriaVersion: 9 },
				};
				expect(savedPlanInput(input).criteria).toEqual([row]);
				Object.assign(f.ctx.ui, {
					editor: async (_title: string, value: string) =>
						JSON.stringify({ ...JSON.parse(value), expected: "five returned" }),
				});
				const abort = new AbortController();
				let edit = true;
				f.answer((choices) => {
					expect(f.seen.opts).toBeUndefined();
					if (choices.includes("AC-7")) return "AC-7";
					expect(choices.join()).not.toContain("shared checkout");
					const card = action === "saved" ? f.titles.at(-1) : f.card();
					expect(card).toContain("AC-7 · @worker-1 · required");
					expect(card).toContain(edit ? "sum is five" : "five returned");
					expect(card).not.toContain("fake");
					if (edit) {
						edit = false;
						return "Edit a criterion";
					}
					if (action === "abort") abort.abort();
					return action === "cancel" ? "Cancel" : choices[0];
				});
				if (action === "saved") {
					writeFileSync(join(f.ctx.cwd, "criteria.json"), JSON.stringify(input));
					await f.commands.get("swarm")!.handler("plan criteria.json", f.ctx);
				} else {
					await f.arm();
					const result = f.tools.get("swarm_plan")!.execute("1", input, abort.signal, (r) => f.updates.push(r), f.ctx);
					await result;
				}
				expect(f.selects).toHaveLength(3);
				if (action === "start" || action === "saved") {
					expect(f.seen.opts?.plan.criteria).toEqual([{ ...row, expected: "five returned" }]);
					expect(f.seen.opts?.plan).not.toHaveProperty("acceptance");
					expect(f.active()).toContain("list_acceptance");
					expect(f.active()).not.toContain("report_acceptance");
					for (let i = 0; i < 3; i++)
						expect((await f.tool("list_acceptance", {})).content[0]?.text).not.toContain("Your turn ends here");
					expect(await f.tool("list_acceptance", {})).toMatchObject({ terminate: true });
					f.seen.endOnItsOwn?.();
					expect(f.active()).not.toContain("list_acceptance");
				} else expect(f.seen.opts).toBeUndefined();
			}
		},
	);

	it("requires explicit parent approval, rejects stale dialogs and displays the full new binding", async () => {
		const f = fakePi();
		const criterion = {
			id: "AC-1",
			owner: "worker-1",
			mandatory: true,
			expected: "five",
			verification: { checkIds: ["sum"], procedure: "run" },
		};
		const check = { id: "sum", required: false, result: "exit-code" as const, argv: ["node", "sum.mjs"] };
		const plan = buildPlan(
			savedPlanInput({ ...f.planArgs(), criteria: [criterion], checks: [check] }),
			fixturePlan().model,
		);
		const view = new Acceptance(f.ctx.cwd, plan).snapshot();
		const changes: Amendment[] = [];
		const swarm = {
			runId: "run",
			snapshot: () => ({ plan, acceptance: view }),
			listAcceptance: async () => structuredClone(view),
			amendAcceptance: (c: Amendment) => {
				changes.push(c);
				return "saved";
			},
		} as unknown as LiveSwarm;
		const run = () => manageCriteria(f.ctx as never, swarm, () => swarm);
		let action = "Waive";
		const titles: string[] = [];
		Object.assign(f.ctx.ui, {
			select: async (title: string, choices: string[]) => {
				titles.push(title);
				return choices.includes(action) ? action : choices[0];
			},
			input: async () => "defer",
			confirm: async () => false,
		});
		await run();
		Object.assign(f.ctx.ui, {
			confirm: async () => {
				view.serial++;
				return true;
			},
		});
		await expect(run()).rejects.toThrow(/changed/);
		expect(changes).toEqual([]);
		Object.assign(f.ctx.ui, {
			confirm: async () => true,
			editor: async () =>
				JSON.stringify({
					criterion: { ...criterion, verification: { procedure: "new probe", checkIds: ["new"] } },
					check: { ...check, id: "new", argv: ["node", "new.mjs"] },
				}),
		});
		await run();
		expect(changes[0]).toMatchObject({
			runId: "run",
			criterionId: "AC-1",
			criterionRevision: 1,
			action: "waive",
			reason: "defer",
		});
		action = "Edit";
		await run();
		expect(changes[1]).toMatchObject({ action: "edit", check: { id: "new", required: false } });
		for (const value of ["Before:", "After:", "Affected: AC-1", "OS privileges", "new.mjs"])
			expect(titles.join(" ")).toContain(value);
	});

	it("swarm_plan shows the plan, and Start launches the swarm, tray and coordinator tools", async () => {
		const f = fakePi();
		const r = await f.swarmPlan();
		expect(f.card()).toContain("Build gguf-peek");
		expect(f.card()).toContain("Qwen/Qwen3.8-27B:wafer");
		expect(f.selects[0]?.[0]).toMatch(/^Start/);
		expect(f.log).toContain("start gguf-peek");
		expect(r.content[0]?.text).toMatch(/Started swarm gguf-peek/);
		// The coordinator is told the run is not done yet, so it ends its turn instead of finishing.
		expect(r.content[0]?.text).toContain(
			"Members are starting now. Nothing has landed or been verified yet, so the run is not done. Reply in one line and end your turn",
		);
		expect(f.widgets.get("swarm-tray")).toBeTypeOf("function");
		expect(f.status.get("swarm")).toContain("gguf-peek");
		expect(f.active()).toEqual(expect.arrayContaining(["post_message", "read_board", "swarm_finish"]));
		await f.tool("post_message", { text: "@worker-2 sizes in GiB" });
		expect(f.log).toContain("post @worker-2 sizes in GiB");
		await expect(f.swarmPlan()).rejects.toThrow(/already running/);
		const done = await f.tool("swarm_finish", { summary: "merged" });
		expect(done.content[0]?.text).toContain("finished (done)");
	});

	it("a timed swarm tells the coordinator the time left, and swarm_finish needs a blocker to end it early", async () => {
		const f = fakePi();
		f.seen.leftMs = 12 * 60_000;
		const r = await f.swarmPlan();
		const started = r.content[0]?.text ?? "";
		// One finish rule, the controller's: no sign-off-only rule beside it.
		expect(started).toContain("This run has a time budget: about 12 minutes remain.");
		expect(started).not.toMatch(/swarm_finish once @verifier has signed off/);
		// Its wakes carry the clock.
		f.seen.opts!.onCoordinatorMention!(
			[{ seq: 9, ts: 0, from: "verifier", to: ["coordinator"], kind: "message", text: "@coordinator signed off" }],
			{ triggerTurn: false },
		);
		expect(f.messages.at(-1)?.content).toMatch(/^Board posts for you \(@coordinator\) · about 12 minutes remain:/);
		// Too early: refused, the swarm keeps running.
		const refused = await f.tool("swarm_finish", { summary: "all landed" });
		expect(refused.content[0]?.text).toBe("swarm_finish refused: keep going");
		expect(f.log.some((l) => l.startsWith("finish"))).toBe(false);
		// A stated blocker ends it.
		const done = await f.tool("swarm_finish", { summary: "stopped", blocker: "provider down" });
		expect(done.content[0]?.text).toContain("finished (done)");
		expect(f.log).toContain("finish stopped (blocker: provider down)");
	});

	it("an untimed swarm keeps the sign-off rule and plain wakes", async () => {
		const f = fakePi();
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toContain("Call swarm_finish when @verifier has signed off.");
		f.seen.opts!.onCoordinatorMention!(
			[{ seq: 9, ts: 0, from: "verifier", to: ["coordinator"], kind: "message", text: "@coordinator signed off" }],
			{ triggerTurn: false },
		);
		expect(f.messages.at(-1)?.content).toMatch(/^Board posts for you \(@coordinator\):/);
		// Without a wake: coordinator section from the swarm, the posts still carry the finish rule.
		expect(f.messages.at(-1)?.content).toMatch(/signed off\n\nCall swarm_finish when @verifier has signed off\.$/);
	});

	it("board posts that wake the coordinator end with SWARM.md's wake: coordinator", async () => {
		const f = fakePi();
		f.seen.wake =
			"Call swarm_finish when @verifier has signed off. If a post above is @verifier's sign-off, call swarm_finish now.";
		await f.swarmPlan();
		f.seen.opts!.onCoordinatorMention!(
			[
				{
					seq: 9,
					ts: 0,
					from: "verifier",
					to: ["coordinator"],
					kind: "result",
					text: "@coordinator signed off on abc1234",
				},
			],
			{ triggerTurn: true },
		);
		const content = f.messages.at(-1)?.content ?? "";
		expect(content).toMatch(/^Board posts for you \(@coordinator\):\n\n/);
		expect(content).toContain("signed off on abc1234");
		expect(content.endsWith(`\n\n${f.seen.wake}`)).toBe(true);
		// A project that switches the section off gets the posts alone.
		f.seen.wake = "";
		f.seen.opts!.onCoordinatorMention!(
			[{ seq: 10, ts: 0, from: "worker-1", to: ["coordinator"], kind: "message", text: "@coordinator question" }],
			{ triggerTurn: true },
		);
		expect(f.messages.at(-1)?.content).toMatch(/question$/);
	});

	it("coordinator turns are reported to the running swarm", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).toEqual(expect.arrayContaining(["busy true", "busy false"]));
	});

	it("the planning turn holds its slot and is charged before members start", async () => {
		const f = fakePi();
		// swarm_plan runs inside a coordinator turn that began before any swarm existed.
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.(
			{ message: { role: "assistant", usage: { input: 1000, output: 100, cost: { total: 0.25 } } } },
			f.ctx,
		);
		await f.swarmPlan();
		const start = f.log.indexOf("start gguf-peek");
		expect(f.log.indexOf("busy true")).toBeGreaterThanOrEqual(0);
		expect(f.log.indexOf("busy true")).toBeLessThan(start);
		expect(f.log.indexOf("usage 0.25")).toBeLessThan(start);
	});

	it("the run's coordinator usage is its session's since the turn that started it, cache and compaction included", async () => {
		const f = fakePi();
		const msg = (usage: object) => ({ type: "message", message: { role: "assistant", usage } });
		const u = (input: number, cacheRead: number, cacheWrite: number, output: number, total: number) => ({
			input,
			cacheRead,
			cacheWrite,
			output,
			cost: { total },
		});
		// Earlier chat in the session is not the run's.
		f.session.push(msg(u(5000, 0, 0, 500, 1)));
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.arm(); // The planning turn, which started the run, is.
		f.session.push(msg(u(100, 800, 50, 20, 0.1)));
		await f.swarmPlan();
		f.session.push(msg(u(200, 1600, 0, 40, 0.2)));
		f.session.push({ type: "compaction", usage: u(3000, 0, 0, 300, 0.3) });
		f.session.push({ type: "message", message: { role: "user" } });
		const usage = f.seen.opts!.coordinatorUsage!();
		expect(usage).toMatchObject({ input: 3300, cacheRead: 2400, cacheWrite: 50, output: 360 });
		expect(usage.costUsd).toBeCloseTo(0.6, 9);
		// Compaction is charged to the running swarm as it happens.
		f.handlers.get("session_compact")?.({ compactionEntry: { usage: u(10, 0, 0, 1, 0.05) } }, f.ctx);
		expect(f.log).toContain("usage 0.05");
	});

	it("usage from the turn that finishes the swarm still reaches it", async () => {
		const f = fakePi();
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.swarmPlan();
		await f.tool("swarm_finish", { summary: "done" });
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.5 } } } }, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).toContain("usage 0.5");
		// After that turn settles, later chat is not charged to the finished swarm.
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.75 } } } }, f.ctx);
		expect(f.log).not.toContain("usage 0.75");
	});

	it("a run that ends on its own while the coordinator is idle takes nothing from later chat", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.endOnItsOwn!();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.9 } } } }, f.ctx);
		f.handlers.get("session_compact")?.({ compactionEntry: { usage: { cost: { total: 0.4 } } } }, f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.log).not.toContain("usage 0.9");
		expect(f.log).not.toContain("usage 0.4");
		expect(f.log.filter((l) => l === "busy true")).toEqual([]);
	});

	it("the plan card, briefs included, is on screen while the Start prompt is open", async () => {
		const f = fakePi();
		const tool = f.tools.get("swarm_plan")!;
		let atPrompt = "";
		f.answer((c) => {
			// What the transcript holds as the user decides: the messages Pi has drawn so far, and
			// this call's tool row with its latest partial result.
			atPrompt = [
				...f.messages.flatMap((m) => renderMessage(f, m)),
				...renderTool(tool, f.planArgs(), f.updates.at(-1), true),
			].join("\n");
			return c[0];
		});
		const r = await f.swarmPlan();
		for (const m of f.planArgs().members) {
			expect(atPrompt).toContain(`@${m.id}`);
			expect(atPrompt).toContain(m.brief.replace(/`/g, "").slice(0, 24));
		}
		// Once started, the row's final result is the card on one line, and no message repeats it.
		expect(f.messages.filter((m) => m.customType === "swarm-plan")).toEqual([]);
		const row = renderTool(tool, f.planArgs(), r, false).filter((l) => l.trim());
		expect(row).toHaveLength(1);
		expect(row[0]).toContain("swarm_plan gguf-peek");
		expect(row[0]).toContain("ctrl+o to expand");
	});

	it("only demo appends a card to history before Start", async () => {
		const f = fakePi();
		const cards: number[] = [];
		f.answer((c) => {
			cards.push(f.messages.filter((m) => m.customType === "swarm-plan").length);
			return c.at(-1);
		});
		await f.commands.get("swarm")?.handler("demo plan", f.ctx);
		writeFileSync(join(f.ctx.cwd, "plan.json"), JSON.stringify(f.planArgs()));
		await f.commands.get("swarm")?.handler("plan plan.json", f.ctx);
		expect(cards).toEqual([1, 1]);
		expect(f.updates).toEqual([]);
	});

	it("a second plan opens pending and expanded; the first card stays started", async () => {
		const f = fakePi();
		await f.swarmPlan("First goal");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		const first = f.updates.at(-1)!;
		const tool = f.tools.get("swarm_plan")!;
		let secondCard: string[] = [];
		f.answer((c) => {
			// Render the new card while its confirmation is still open.
			secondCard = renderTool(tool, f.planArgs("Second goal"), f.updates.at(-1), true);
			return c.at(-1);
		});
		await f.commands.get("swarm")!.handler("Second goal", f.ctx);
		await f.swarmPlan("Second goal");
		expect(secondCard.join("\n")).toContain("Second goal");
		expect(secondCard.join("\n")).not.toContain("ctrl+o to expand");
		// The first card is the first call's final result, which records that it started.
		const started = renderTool(
			tool,
			f.planArgs("First goal"),
			{ ...first, details: { ...(first.details as object), outcome: "started" } },
			false,
		).filter((l) => l.trim());
		expect(started).toHaveLength(1);
		expect(started[0]).toContain("ctrl+o to expand");
	});

	it("Cancel starts nothing and tells the coordinator", async () => {
		const f = fakePi();
		f.answer((c) => c.at(-1));
		const r = await f.swarmPlan();
		expect(r.content[0]?.text).toMatch(/cancelled/);
		expect(renderTool(f.tools.get("swarm_plan")!, f.planArgs(), r, false).at(-1)).toBe("Cancelled");
		expect(f.log).not.toContain("start gguf-peek");
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		await f.commands.get("swarm")?.handler("board", f.ctx);
		expect(f.notes.at(-1)).toMatch(/No swarm is running/);
	});

	it("a stall posts an alert and leaves triage closed by default", async () => {
		const f = fakePi();
		let opened = 0;
		f.ctx.ui.custom = async () => {
			opened++;
			return undefined;
		};
		await f.commands.get("swarm")?.handler("demo stall", f.ctx);
		expect(f.messages.at(-1)?.content).toContain("Press alt+t or run /swarm triage");
		expect(opened).toBe(0);
		expect(f.status.get("swarm")).toContain("stall");
	});

	it("triage actions go to the running swarm", async () => {
		const f = fakePi();
		await f.swarmPlan();
		// The fake swarm's snapshot has no stall; triage says so instead of opening.
		await f.commands.get("swarm")?.handler("triage", f.ctx);
		expect(f.notes.at(-1)).toMatch(/No stall right now/);
	});

	it("/swarm stop stops the swarm, clears the tray and keeps the board", async () => {
		const f = fakePi();
		await f.swarmPlan();
		await f.commands.get("swarm")?.handler("stop @worker-1", f.ctx);
		expect(f.notes.at(-1)).toBe("Stopped @worker-1");
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		expect(f.log).toContain("stop");
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		expect(f.notes.at(-1)).toContain("board, branches and any dirty worktrees are kept");
	});

	it("/swarm stop on a fixture keeps the board", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("demo running", f.ctx);
		await f.commands.get("swarm")?.handler("stop", f.ctx);
		expect(f.widgets.get("swarm-tray")).toBeUndefined();
		expect(f.status.get("swarm")).toContain("stopped");
		expect(f.notes.at(-1)).toContain("board and worktrees are kept");
	});
});

// Load the extension in the real Pi CLI (RPC mode) and check /swarm is registered. No model calls.
describe("loads in real Pi", () => {
	it("pi --mode rpc -e src/index.ts lists the swarm command", async () => {
		const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
		const home = mkdtempSync(join(tmpdir(), "swarm-pi-home-"));
		const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "-e", resolve("src/index.ts")], {
			cwd: home,
			env: { PATH: process.env.PATH, HOME: home, PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let buf = "";
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		const names = await new Promise<string[]>((res, rej) => {
			const timer = setTimeout(() => rej(new Error(`timeout; stderr: ${stderr}`)), 30_000);
			child.stdout.on("data", (d) => {
				buf += d;
				let i = buf.indexOf("\n");
				while (i >= 0) {
					const line = buf.slice(0, i);
					buf = buf.slice(i + 1);
					i = buf.indexOf("\n");
					try {
						const rec = JSON.parse(line);
						if (rec.type === "response" && rec.command === "get_commands") {
							clearTimeout(timer);
							res(rec.data.commands.map((c: { name: string }) => c.name));
						}
					} catch {}
				}
			});
			child.on("exit", (code) => rej(new Error(`pi exited ${code}; stderr: ${stderr}`)));
			child.stdin.write(`${JSON.stringify({ id: "1", type: "get_commands" })}\n`);
		});
		child.stdin.end();
		child.kill("SIGTERM");
		expect(names).toContain("swarm");
	}, 40_000);
});

describe("a coordinator waiting for members", () => {
	type Result = { content: { text: string }[]; terminate?: boolean };
	type Blocked = { block: boolean; reason: string; terminate?: boolean } | undefined;

	it("is told to end its turn when read_board finds nothing new, and the third wait (reads or sleeps) ends it", async () => {
		// The real run: read_board, bash sleep, read_board… hundreds of times in one turn.
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		const call = (command: string) =>
			f.handlers.get("tool_call")?.({ toolName: "bash", input: { command } }, f.ctx) as unknown as Blocked;
		const first = (await f.tool("read_board", {})) as Result;
		expect(first.content[0]?.text).toMatch(/^No posts after #0\. Do not poll the board or sleep to wait/);
		expect(first.content[0]?.text).toContain("End your turn now.");
		expect(first.terminate).toBeUndefined();
		// Other commands run; a sleep is refused and counts as a wait.
		expect(call("git log --oneline")).toBeUndefined();
		const slept = call("sleep 30 && git log");
		expect(slept).toMatchObject({ block: true });
		expect(slept?.reason).toMatch(/^Not run: sleeping does not bring members' posts sooner\./);
		expect(slept?.terminate).toBeUndefined();
		const third = (await f.tool("read_board", {})) as Result;
		expect(third.terminate).toBe(true);
		expect(third.content[0]?.text).toContain("That is 3 waits in this turn with nothing new");
		expect(third.content[0]?.text).toContain("Your turn ends here.");
		// Every later call in the turn is refused, and asks to end it.
		const after = f.handlers.get("tool_call")?.({ toolName: "read", input: {} }, f.ctx) as unknown as Blocked;
		expect(after).toMatchObject({ block: true, terminate: true });
		expect(after?.reason).toMatch(/^Not run: your turn is over\./);
		// A new turn starts a new count, and a read that finds posts is not a wait.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		f.handlers.get("agent_start")?.({}, f.ctx);
		await f.tool("post_message", { text: "@worker-1 status?" });
		const fresh = (await f.tool("read_board", {})) as Result;
		expect(fresh.terminate).toBeUndefined();
		expect(fresh.content[0]?.text).not.toContain("Do not poll");
		// The third sleep ends the turn too.
		expect(call("sleep 5")?.terminate).toBeUndefined();
		expect(call("while true; do sleep 2; done")?.terminate).toBeUndefined();
		expect(call("sleep 0.5")).toMatchObject({ block: true, terminate: true });
	});

	it("tells sleeps from other commands by the commands bash runs, not the text", () => {
		for (const c of [
			"sleep 30",
			"sleep 0.5",
			"cd x && sleep 2",
			"while :; do sleep 5; done",
			"(sleep 1)",
			// An absolute path, a variable or a quoted duration, a wrapper, a substitution, a pipe.
			"/bin/sleep 30",
			"/usr/bin/sleep 1",
			'sleep "$DELAY"',
			"sleep $((N * 2))",
			"D=3 sleep $D",
			"timeout=5; command sleep 2",
			"echo $(sleep 2)",
			"git log | sleep 1",
			"if true; then sleep 1; fi",
			// Wrappers, with their options skipped.
			"command -- sleep 30",
			"command -p sleep 30",
			"command -v sleep; sleep 30",
			"command -- -v 2>/dev/null; command -p sleep 1",
			"env -i sleep 30",
			"env -u HOME A=1 sleep 30",
			"/usr/bin/env -- sleep 30",
			"time -p sleep 30",
			"exec -a waiter sleep 30",
			"nohup -- sleep 30",
		])
			expect(isSleep(c), c).toBe(true);
		for (const c of [
			"sleepy 3",
			"git log",
			"echo asleep 3",
			"python3 sleep.py",
			// The word sleep as data: quoted, an argument, a comment, a here-document.
			"printf 'example: sleep 30\\n'",
			"rg ' sleep 30' src",
			'grep -rn "sleep 5" .',
			"echo sleep 30",
			"git log # then sleep 30",
			"cat <<EOF\nsleep 30\nEOF",
			// A wrapper's option value is not the command.
			"exec -a sleep true",
			"env -u sleep true",
			// command -v / -V only looks the command up, alone or with other flags.
			"command -v sleep",
			"command -V sleep",
			"command -pv sleep",
			"command -p -v sleep",
			"command -v sleep && echo found",
		])
			expect(isSleep(c), c).toBe(false);
	});

	it("returns every page whole, and counts reading the same position again with nothing newer as a wait", async () => {
		// Review of #26: read_board({after: 0}) returned the same page every time, and never counted.
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const t of ["one", "two", "three"]) await f.tool("post_message", { text: t });
		const page = async (params: { after?: number; limit?: number }) => {
			const r = (await f.tool("read_board", params)) as Result;
			return { text: r.content[0]?.text ?? "", terminate: r.terminate };
		};
		// Paging through history, one post at a time, moves forward: not a wait.
		for (const [after, post] of [
			[0, "one"],
			[1, "two"],
			[2, "three"],
		] as const) {
			const r = await page({ after, limit: 1 });
			expect(r.text, `after ${after}`).toContain(post);
			expect(r.text).not.toContain("Do not poll");
		}
		// The whole board, then the same page again with nothing newer: the posts, and a wait.
		expect((await page({ after: 0 })).text).not.toContain("Do not poll");
		const again = await page({ after: 0 });
		expect(again.text).toContain("three");
		expect(again.text).toContain("You read this same page earlier in this turn, and nothing has been posted since.");
		expect(again.text).toContain("Do not poll");
		expect(again.terminate).toBeUndefined();
		// A new post moves that position forward: not a wait.
		await f.tool("post_message", { text: "four" });
		expect((await page({ after: 0 })).text).not.toContain("Do not poll");
		// Two more polls: the third wait ends the turn, still with the page's posts.
		expect((await page({ after: 0 })).terminate).toBeUndefined();
		const third = await page({ after: 0 });
		expect(third.terminate).toBe(true);
		expect(third.text).toContain("four");
		expect(third.text).toContain("That is 3 waits in this turn with nothing new");
	});

	it("pages through history it has read before, in a later turn, with each page's posts", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const t of ["one", "two", "three"]) await f.tool("post_message", { text: t });
		for (const after of [0, 1, 2]) await f.tool("read_board", { after, limit: 1 });
		f.handlers.get("agent_settled")?.({}, f.ctx);
		// A later turn reads the same history again, page by page: each comes back whole, none is a wait.
		f.handlers.get("agent_start")?.({}, f.ctx);
		for (const [after, post] of [
			[0, "one"],
			[1, "two"],
			[2, "three"],
		] as const) {
			const r = (await f.tool("read_board", { after, limit: 1 })) as Result;
			expect(r.content[0]?.text, `after ${after}`).toContain(post);
			expect(r.content[0]?.text).not.toContain("Do not poll");
			expect(r.terminate).toBeUndefined();
		}
	});

	it("leaves bash sleeps alone when no swarm runs", async () => {
		const f = fakePi();
		f.handlers.get("agent_start")?.({}, f.ctx);
		expect(f.handlers.get("tool_call")?.({ toolName: "bash", input: { command: "sleep 1" } }, f.ctx)).toBeUndefined();
	});
});

describe("the turn-end abort and the user's queued input", () => {
	// Pi's terminal UI on an extension's abort: queued messages leave the queue and go back into the
	// editor, ahead of what is typed there (interactive-mode restoreQueuedMessagesToEditor).
	function tui(f: ReturnType<typeof fakePi>, editor: string, queue: string[]) {
		const state = { editor, queue, aborts: 0 };
		Object.assign(f.ctx, {
			mode: "tui",
			hasPendingMessages: () => state.queue.length > 0,
			abort: () => {
				state.aborts++;
				const queued = state.queue.splice(0).join("\n\n");
				state.editor = [queued, state.editor].filter((t) => t.trim()).join("\n\n");
			},
		});
		Object.assign(f.ctx.ui, {
			getEditorText: () => state.editor,
			setEditorText: (t: string) => {
				state.editor = t;
			},
		});
		return state;
	}

	/** A turn that a swarm tool ended, then two replies with calls Pi ran anyway: the fallback aborts. */
	async function abortedTurn(f: ReturnType<typeof fakePi>) {
		await f.swarmPlan();
		f.handlers.get("agent_start")?.({}, f.ctx);
		f.seen.refusal = { refused: "swarm_finish refused again", endTurn: true };
		await f.tool("swarm_finish", { summary: "done" });
		const malformed = { toolResults: [{ content: [{ type: "text", text: "Validation failed for tool read_board" }] }] };
		f.handlers.get("turn_end")?.(malformed, f.ctx);
		f.handlers.get("turn_end")?.(malformed, f.ctx);
	}

	it("sends the user's queued messages once the aborted turn settles, and leaves the editor as it was", async () => {
		const f = fakePi();
		const state = tui(f, "half-typed", ["@worker-1 also add a README", "and a LICENSE"]);
		await f.arm();
		const before = f.userMessages.length;
		await abortedTurn(f);
		expect(state.aborts).toBe(1);
		expect(state.editor).toBe("half-typed");
		expect(f.userMessages).toHaveLength(before);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages.slice(before)).toEqual(["@worker-1 also add a README\n\nand a LICENSE"]);
		expect(f.notes.at(-1)).toBe("pi-swarm ended the coordinator's turn; your queued message is sent now.");
		// Only once.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before + 1);
	});

	it("keeps queued input in the editor when the approved selection changes before settlement", async () => {
		const f = fakePi();
		const state = tui(f, "draft", ["private follow-up"]);
		await abortedTurn(f);
		const before = f.userMessages.length;
		f.ctx.model = { ...f.original, id: "unapproved" };
		await f.handlers.get("model_select")?.({ model: f.ctx.model }, f.ctx);
		await f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before);
		expect(state.editor).toBe("private follow-up\n\ndraft");
	});

	it("with an empty editor, sends the queued messages and leaves it empty", async () => {
		const f = fakePi();
		const state = tui(f, "", ["@verifier run it again"]);
		await f.arm();
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(state.editor).toBe("");
		expect(f.userMessages.slice(before)).toEqual(["@verifier run it again"]);
	});

	it("tells the user when the queued messages cannot be told apart from the editor's text", async () => {
		const f = fakePi();
		const state = tui(f, "typed", ["queued"]);
		// The editor changes some other way as the abort restores the queue.
		const abort = (f.ctx as unknown as { abort: () => void }).abort;
		(f.ctx as unknown as { abort: () => void }).abort = () => {
			abort();
			state.editor = `${state.editor} and more`;
		};
		await f.arm();
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(before);
		expect(state.editor).toBe("queued\n\ntyped and more");
		expect(f.notes.at(-1)).toMatch(/your queued message was moved back to the editor: press Enter to send it/);
	});

	it("with nothing queued, only aborts", async () => {
		const f = fakePi();
		const state = tui(f, "typed", []);
		await f.arm();
		const before = f.userMessages.length;
		await abortedTurn(f);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(state.aborts).toBe(1);
		expect(state.editor).toBe("typed");
		expect(f.userMessages).toHaveLength(before);
	});
});

describe("finishing and planning", () => {
	it("a refusal that cannot change within the turn ends it", async () => {
		const f = fakePi();
		await f.swarmPlan();
		f.seen.refusal = { refused: "swarm_finish refused again", endTurn: true };
		const r = (await f.tool("swarm_finish", { summary: "done" })) as { terminate?: boolean };
		expect(r.terminate).toBe(true);
	});

	it("a planning turn without swarm_plan is nudged once, then the user is told", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(2);
		expect(f.userMessages[1]).toMatch(/call the swarm_plan tool now.*checks and criteria/);
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(2);
		expect(f.notes.at(-1)).toMatch(/did not propose a plan \(no swarm_plan call\).*\/swarm Build gguf-peek again/);
		// Later turns are left alone.
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.notes.filter((n) => n.includes("did not propose a plan"))).toHaveLength(1);
	});

	it("a planning turn that calls swarm_plan is not nudged", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
		await f.swarmPlan();
		f.handlers.get("agent_settled")?.({}, f.ctx);
		expect(f.userMessages).toHaveLength(1);
		expect(f.notes.some((n) => n.includes("did not propose a plan"))).toBe(false);
	});

	it("/swarm plan without a file shows its usage", async () => {
		const f = fakePi();
		await f.commands.get("swarm")?.handler("plan", f.ctx);
		await f.commands.get("swarm")?.handler("plan   ", f.ctx);
		expect(f.notes).toHaveLength(2);
		expect(f.notes[0]).toMatch(/^Usage: \/swarm plan <file>/);
	});

	it("absolute paths into the repository in briefs become repo-relative", async () => {
		const f = fakePi();
		const root = realpathSync(f.ctx.cwd);
		await f.tool("swarm_plan", {
			id: "hello",
			goal: "hello",
			members: [
				{ id: "worker-1", role: "worker", brief: `Create ${root}/hello.txt with one line` },
				{ id: "verifier", role: "verifier", brief: "Check hello.txt" },
			],
		});
		const started = f.seen.opts!.plan.members.find((m) => m.id === "worker-1")!;
		expect(started.brief).toBe("Create hello.txt with one line");
		expect(f.notes.some((n) => n.includes("Rewrote absolute paths") && n.includes("@worker-1"))).toBe(true);
	});
});

describe("swarm workspaces with and without git", () => {
	const notRepo = () => mkdtempSync(join(tmpdir(), "swarm-norepo-"));
	const unborn = () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
		execFileSync("git", ["init", "-q"], { cwd: dir });
		return dir;
	};

	it("in a folder outside any repository, members get subfolders and the card says so", async () => {
		const f = fakePi();
		f.ctx.cwd = notRepo();
		await f.commands.get("swarm")?.handler("Write a haiku", f.ctx);
		expect(f.userMessages[0]).toMatch(/not a git repository: each member will work in a subfolder/);
		await f.swarmPlan();
		const plan = f.seen.opts!.plan;
		expect(plan.noGit).toBe(true);
		expect(
			new Set(
				plan.members.filter((m) => m.role !== "coordinator" && m.role !== "monitor").map((m) => m.workspace.kind),
			),
		).toEqual(new Set(["folder"]));
		expect(f.card()).toContain("No git repo: members work in their own subfolders");
		expect(f.selects[0]?.some((c) => /worktree|shared checkout/.test(c))).toBe(false);
	});

	for (const [name, make] of [
		["a repository with a commit", undefined],
		["a repository with no commits", unborn],
	] as const) {
		it(`in ${name}, members get worktrees`, async () => {
			const f = fakePi();
			if (make) f.ctx.cwd = make();
			await f.commands.get("swarm")?.handler("Build gguf-peek", f.ctx);
			expect(f.userMessages[0]).not.toMatch(/not a git repository/);
			await f.swarmPlan();
			const plan = f.seen.opts!.plan;
			expect(plan.noGit).toBeUndefined();
			expect(plan.snapshot).toBe(make ? true : undefined);
			expect(plan.members.filter((m) => m.role === "worker").every((m) => m.workspace.kind === "worktree")).toBe(true);
			expect(f.card()).not.toContain("No git repo");
			expect(f.card().includes("No commits yet: worktrees branch from a snapshot")).toBe(!!make);
			expect(f.selects[0]?.includes("Use one shared checkout instead of worktrees")).toBe(!make);
		});
	}
});
it("declining external planning discloses nothing and rejects unarmed tools", async () => {
	const f = fakePi();
	f.ctx.ui.confirm = async () => false;
	await f.arm();
	expect(f.userMessages).toEqual([]);
	expect(f.active()).not.toContain("swarm_plan");
	expect(f.seen.opts).toBeUndefined();
	await expect(f.tools.get("swarm_plan")!.execute("1", f.planArgs(), undefined, undefined, f.ctx)).rejects.toThrow(
		/armed/,
	);
	expect(f.updates).toHaveLength(0);
});
it("refuses missing UI and delayed permission after shutdown", async () => {
	const f = fakePi();
	f.ctx.hasUI = false;
	await f.arm();
	expect(f.userMessages).toEqual([]);
	f.ctx.hasUI = true;
	f.ctx.ui.confirm = async () => {
		await f.handlers.get("session_shutdown")?.({}, f.ctx);
		return true;
	};
	await f.arm();
	expect(f.userMessages).toEqual([]);
	expect(f.virtual.size).toBe(0);
});
it("guards every request, checks drift and restores the original after a declined run", async () => {
	const f = fakePi();
	await f.arm();
	expect(f.confirms.join()).toContain("history");
	expect(f.confirms.join()).not.toContain("secret");
	const guard = f.virtual.get(f.ctx.model.id)!;
	for (const reason of ["user", "continuation", "retry", "direct"])
		expect(await guard.route({ model: f.ctx.model, reason, thinkingLevel: "low" }, f.ctx)).toMatchObject({
			model: f.original,
			thinkingLevel: "low",
		});
	f.original.baseUrl = "https://elsewhere.example";
	await expect(async () => guard.route({ model: f.ctx.model, reason: "user" }, f.ctx)).rejects.toThrow();
	f.original.baseUrl = "https://example.org/v1?secret=test";
	f.ctx.ui.confirm = async () => false;
	await f.swarmPlan();
	await f.handlers.get("agent_settled")?.({}, f.ctx);
	expect(f.seen.opts).toBeUndefined();
	expect(f.ctx.model).toBe(f.original);
	expect(f.virtual.size).toBe(0);
});
it("stops a run on unexpected model selection without restoring over it", async () => {
	const f = fakePi();
	await f.swarmPlan();
	expect(f.confirms).toHaveLength(2);
	f.ctx.model = { ...f.original, id: "new" };
	await f.handlers.get("model_select")?.({ model: f.ctx.model }, f.ctx);
	expect(f.log).toContain("stop");
	expect(f.ctx.model.id).toBe("new");
});
it("accounts for planning, a failed attempt, a retry and nested compaction without spending the same reserve twice", async () => {
	const f = fakePi();
	await f.swarmPlan();
	const gate = f.seen.opts!.gate;
	const guard = f.virtual.get(f.ctx.model.id)!;
	const route = (reason: string) => guard.route({ model: f.ctx.model, reason, thinkingLevel: "off" }, f.ctx);
	await route("user");
	await route("direct");
	f.handlers.get("session_compact")?.({ compactionEntry: { usage: { cost: { total: 0.001 } } } }, f.ctx);
	expect(gate.budget.outstanding).toBeCloseTo(0.00512, 9);
	f.handlers.get("message_end")?.(
		{ message: { role: "assistant", stopReason: "error", usage: { cost: { total: 0.002 } } } },
		f.ctx,
	);
	await route("retry");
	f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.003 } } } }, f.ctx);
	expect(gate.budget.outstanding).toBe(0);
	expect(gate.budget.spent).toBeCloseTo(0.006, 9);
	expect(JSON.stringify(f.seen.opts)).not.toContain("secret");
});
it("refuses the planning reminder after the first request leaves too little budget", async () => {
	const f = fakePi();
	mkdirSync(join(f.ctx.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.ctx.cwd, ".pi", "swarm.json"), JSON.stringify({ budgetUsd: 0.0052 }));
	f.handlers.get("session_start")?.({}, f.ctx);
	await f.arm();
	const guard = f.virtual.get(f.ctx.model.id)!;
	await guard.route({ model: f.ctx.model, reason: "user" }, f.ctx);
	f.handlers.get("message_end")?.({ message: { role: "assistant", usage: { cost: { total: 0.00025 } } } }, f.ctx);
	await f.handlers.get("agent_settled")?.({}, f.ctx);
	expect(f.userMessages).toHaveLength(1);
	expect(f.virtual.size).toBe(0);
});
it("keeps an estimate on a failed zero-usage reply and rejects cross-session calls", async () => {
	const f = fakePi();
	await f.swarmPlan();
	const guard = f.virtual.get(f.ctx.model.id)!;
	const route = () => guard.route({ model: f.ctx.model, reason: "user" }, f.ctx);
	await route();
	f.handlers.get("message_end")?.(
		{ message: { role: "assistant", stopReason: "error", usage: { input: 0, output: 0, cost: { total: 0 } } } },
		f.ctx,
	);
	expect(f.seen.opts!.gate.budget.outstanding).toBeCloseTo(0.00512, 9);
	f.ctx.sessionManager.getSessionId = () => "another";
	await expect(async () => route()).rejects.toThrow();
});
it("rebinds saved models before consent and declines without appending history", async () => {
	const f = fakePi();
	writeFileSync(
		join(f.ctx.cwd, "saved.json"),
		JSON.stringify({ ...f.planArgs(), models: { worker: { provider: "forged" } }, approved: true }),
	);
	f.ctx.ui.confirm = async () => false;
	await f.commands.get("swarm")!.handler("plan saved.json", f.ctx);
	expect(f.titles[0]).toContain("Qwen/Qwen3.8-27B:wafer");
	expect(f.titles[0]).not.toContain("forged");
	expect(f.messages).toEqual([]);
	expect(f.userMessages).toEqual([]);
	expect(f.seen.opts).toBeUndefined();
});
it("forwards a user triage escalation once with a stall-specific key", async () => {
	const f = fakePi();
	f.seen.stall = true;
	await f.swarmPlan();
	f.ctx.ui.custom = async () => ({ type: "action", action: { key: "e" } });
	await f.commands.get("swarm")!.handler("triage", f.ctx);
	expect(f.log.filter((s) => s.startsWith("escalate "))).toEqual([
		expect.stringMatching(/^escalate (\S+) stall-\d+-\1$/),
	]);
	expect(f.active()).not.toContain("requestWorkerEscalation");
});

it("inherits the original across a coordinator override and a second run with a new guard", async () => {
	const f = fakePi();
	const alternate = { ...f.original, provider: "local", id: "planner", baseUrl: "http://127.0.0.1:8080/v1" };
	const { find } = f.ctx.modelRegistry;
	f.ctx.modelRegistry.find = (p, id) => (p === "local" && id === "planner" ? alternate : find(p, id));
	mkdirSync(join(f.ctx.cwd, ".pi"), { recursive: true });
	const file = join(f.ctx.cwd, ".pi", "swarm.json");
	writeFileSync(file, JSON.stringify({ roleModels: { coordinator: { provider: "local", id: "planner" } } }));
	await f.swarmPlan();
	const first = f.ctx.model.id;
	expect(f.seen.opts!.plan.models).toMatchObject({
		coordinator: { provider: "local", model: "planner" },
		worker: { provider: f.original.provider, pin: "wafer" },
	});
	expect(f.confirms).toHaveLength(1);
	f.seen.endOnItsOwn!();
	await f.handlers.get("agent_settled")?.({}, f.ctx);
	writeFileSync(file, "{}");
	await f.commands.get("swarm")!.handler("Second goal", f.ctx);
	expect(f.virtual.has(first)).toBe(false);
	expect(f.virtual.size).toBe(1);
	expect(f.ctx.model.id).not.toBe(first);
	await f.swarmPlan();
	expect(f.seen.opts!.plan.models!.coordinator).toMatchObject({ provider: f.original.provider, pin: "wafer" });
});
it("disarms instead of sending the reminder after cancellation", async () => {
	const f = fakePi();
	await f.arm();
	Object.assign(f.ctx, { signal: AbortSignal.abort() });
	await f.handlers.get("agent_settled")?.({}, f.ctx);
	expect(f.userMessages).toHaveLength(1);
	expect(f.active()).not.toContain("swarm_plan");
});
