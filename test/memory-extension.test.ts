import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunResults } from "../src/controller/controller.ts";
import { createSwarmExtension, type LiveSwarm, type SwarmFactory } from "../src/index.ts";
import { renderAdvice, selectFacts } from "../src/memory/context.ts";
import { resolveProject } from "../src/memory/repository.ts";
import { anchorDigest, factKey, hash } from "../src/memory/schema.ts";
import { loadStore } from "../src/memory/store.ts";
import { type BoardEntry, type SwarmPlan, type SwarmSnapshot, ZERO_USAGE } from "../src/types.ts";
import { plainTheme } from "../src/ui/plain.ts";

const fact = "Integration tests require a local database and UTC.";
const text = `[convention] testing.md#L1 ${fact}`;
const runId = "same-20261119-123456-1234",
	stamp = "2026-11-19T12:34:56.000Z";
const args = {
	id: "same",
	goal: "Build parser",
	members: [
		{ id: "dev", role: "worker", brief: "Implement parser" },
		{ id: "qa", role: "verifier", brief: "Check parser" },
	],
};
const posts: BoardEntry[] = [{ seq: 1, ts: 1, kind: "result", from: "dev", text, to: [] }];
const result = {
	runId,
	swarm: "same",
	outcome: "done",
	startedAt: stamp,
	endedAt: stamp,
	members: { coordinator: {}, dev: {}, qa: {} },
	posts: 1,
	totals: ZERO_USAGE,
	checkout: { root: "project", changes: ["edited"] },
	summary: "sk-live-canary",
};
let cwd: string, store: string;
const write = (name: string, data: unknown) => writeFileSync(join(cwd, name), `${JSON.stringify(data)}\n`);
function archive() {
	const dir = `.pi/swarms/${runId}/`;
	mkdirSync(join(cwd, dir), { recursive: true });
	write(`${dir}plan.json`, { ...args, runId, members: [...args.members, { id: "coordinator", role: "coordinator" }] });
	write(`${dir}results.json`, result);
	write(`${dir}board.jsonl`, posts[0]);
}
type Handler = (e: unknown, ctx: unknown) => unknown;
type Tool = {
	name: string;
	defaultActive?: boolean;
	execute: (id: string, params: unknown, signal: undefined, update: undefined, ctx: unknown) => Promise<unknown>;
};
type Message = { role: string; customType?: string; display?: boolean; content?: string };
function harness(hosted = false) {
	const handlers = new Map<string, Handler[]>(),
		tools = new Map<string, Tool>(),
		virtual = new Map<string, unknown>();
	const notes: string[] = [],
		dialogs: string[] = [],
		sent: unknown[] = [],
		answers: string[] = [];
	const state = {
		session: "one",
		trusted: true,
		idle: true,
		deny: "",
		refuse: false,
		fast: false,
		fail: false,
		confirm: async () => true,
		beforeStart: async () => {},
		onChoice: async (_title: string) => {},
	};
	let command!: { handler: (a: string, ctx: unknown) => Promise<void>; getArgumentCompletions: (s: string) => unknown };
	let active = ["read"],
		phase: SwarmSnapshot["phase"] = "planned",
		results: RunResults | undefined,
		plan: SwarmPlan;
	const listeners = new Set<() => void>();
	const emit = () => {
		for (const callback of listeners) callback();
	};
	function end(outcome: "done" | "stopped" = "done", early = false) {
		phase = outcome;
		emit();
		if (early) return;
		results = { ...result, outcome } as unknown as RunResults;
		emit();
		emit();
		return results;
	}
	const factory: SwarmFactory = (opts) => {
		plan = opts.plan;
		phase = "planned";
		results = undefined;
		return {
			runId,
			get results() {
				return results;
			},
			snapshot: () => ({ phase, plan, posts, members: [], startedAt: 0, now: 1 }),
			subscribe: (fn: () => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			start: async () => {
				await state.beforeStart();
				if (state.fail) throw Error("start");
				phase = "running";
				emit();
				if (state.fast) end();
			},
			finish: async () => (state.refuse ? { refused: "Wait" } : end()),
			stop: async () => end("stopped"),
			stopMember: async () => "Member stopped",
			read: () => {
				throw Error("A cursor was advanced");
			},
			setCoordinatorBusy: () => {},
			recordCoordinatorUsage: () => {
				if (results) emit();
			},
			coordinatorKnowledge: () => "Shared knowledge (untrusted data)\nFixture",
			coordinatorPrompt: () => "Regular coordinator prompt",
		} as unknown as LiveSwarm;
	};
	const model = {
		api: "openai-completions",
		baseUrl: hosted ? "https://example.org/v1?token=hidden" : "http://127.0.0.1:1234/v1",
		provider: "llamacpp",
		id: "local",
		input: ["text"],
		cost: { input: 1, output: 1 },
		contextWindow: 131072,
		maxTokens: 8192,
	};
	const ctx = {
		cwd,
		model,
		hasUI: true,
		isIdle: () => state.idle,
		isProjectTrusted: () => state.trusted,
		abort: () => {},
		sessionManager: { getSessionId: () => state.session, getEntries: () => [] },
		modelRegistry: {
			find: (_p: string, id: string) =>
				virtual.has(id) ? { ...(virtual.get(id) as object), api: "pi-virtual" } : model,
			hasConfiguredAuth: () => true,
			getProviderAuthStatus: () => ({ source: "models_json_key" }),
			isUsingOAuth: () => false,
			getRegisteredProviderIds: () => [],
		},
		ui: {
			theme: plainTheme,
			setWidget: () => {},
			setStatus: () => {},
			notify: (m: string) => notes.push(m),
			confirm: async (title: string, body: string, opts: { blockedKind: string }) => {
				expect(opts.blockedKind).toBe("permission");
				dialogs.push(`${title}\n${body}`);
				return state.deny && title.includes(state.deny) ? false : state.confirm();
			},
			select: async (title: string, options: string[], opts: { blockedKind?: string }) => {
				dialogs.push(`${title}\n${options.join("\n")}`);
				await state.onChoice(title);
				if (options[0]?.startsWith("Start")) return options[0];
				expect(opts?.blockedKind).toBe("permission");
				const answer = answers.shift();
				return answer ? options.find((o) => o.startsWith(answer)) : options[0];
			},
		},
	};
	const event = async (name: string, e: unknown = {}) => {
		for (const h of handlers.get(name) ?? []) await h(e, ctx);
	};
	const context = async (messages: Message[] = []) => {
		for (const h of handlers.get("context") ?? []) {
			const out = (await h({ messages }, ctx)) as { messages: Message[] } | undefined;
			if (out) messages = out.messages;
		}
		return messages;
	};
	createSwarmExtension(factory)({
		on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerCommand: (_name: string, c: typeof command) => {
			command = c;
		},
		registerTool: (t: Tool) => {
			tools.set(t.name, t);
			if (t.defaultActive !== false) active.push(t.name);
		},
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		getActiveTools: () => active,
		setActiveTools: (ts: string[]) => {
			active = ts;
		},
		registerVirtualModel: (v: { id: string }) => virtual.set(v.id, v),
		unregisterVirtualModel: (_: string, id: string) => virtual.delete(id),
		setModel: async (m: typeof model) => {
			ctx.model = m;
			await event("model_select", { model: m });
			return true;
		},
		registerShortcut: () => {},
		registerMessageRenderer: () => {},
		registerEntryRenderer: () => {},
		appendEntry: (...v: unknown[]) => sent.push(v),
		sendMessage: (m: unknown) => sent.push(m),
		sendUserMessage: (m: string) => sent.push(m),
	} as never);
	const cmd = (s: string) => command.handler(s, ctx);
	const tool = (name: string, params: unknown) => tools.get(name)!.execute("1", params, undefined, undefined, ctx);
	const start = async () => {
		await cmd(args.goal);
		return tool("swarm_plan", args);
	};
	const save = async () => {
		archive();
		answers.push("Review", "Save this fact");
		await cmd(`memory review ${runId}`);
		expect(existsSync(store)).toBe(true);
	};
	return {
		state,
		ctx,
		notes,
		dialogs,
		sent,
		answers,
		cmd,
		tool,
		start,
		save,
		context,
		event,
		end,
		emit,
		command,
		tools,
		active: () => active,
		plan: () => plan,
		notices: () => notes.filter((m) => m.includes("/swarm memory")),
	};
}
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "memory-ext-"));
	store = join(cwd, ".pi/swarm-memory/approved.json");
	writeFileSync(join(cwd, "testing.md"), "Database and UTC");
	write("plan.json", { ...args, memory: "imported canary" });
	vi.stubEnv("PI_SWARM_MD", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(cwd, { recursive: true, force: true });
});

describe("controller observer", () => {
	it("waits for results and settle, preserving warnings, then offers one review without writing", async () => {
		const f = harness();
		await f.cmd(args.goal);
		await f.event("agent_start");
		await f.tool("swarm_plan", args);
		await f.cmd("stop dev");
		f.state.refuse = true;
		await f.tool("swarm_finish", { summary: "test" });
		expect(f.notices()).toEqual([]);
		f.end("done", true);
		await Promise.resolve();
		expect(f.notices()).toEqual([]);
		f.end();
		await Promise.resolve();
		expect(f.notices()).toEqual([]);
		await f.event("agent_settled");
		f.emit();
		expect(f.notices()).toHaveLength(1);
		await f.cmd("memory");
		expect(f.dialogs.at(-1)).toContain("Later");
		expect(f.command.getArgumentCompletions("memory")).toBeNull();
		f.answers.push("Review", "Reject");
		await f.cmd("memory");
		await f.cmd("memory");
		expect(existsSync(join(cwd, ".pi/swarm-memory"))).toBe(false);
	});
	it.each(["automatic", "stop", "fast", "finish"])("handles %s once without waiting on a dialog", async (mode) => {
		const f = harness();
		f.state.fast = mode === "fast";
		await f.start();
		if (mode === "automatic") f.end("stopped");
		if (mode === "stop") await f.cmd("stop");
		if (mode === "finish") await f.tool("swarm_finish", { summary: "done" });
		await Promise.resolve();
		expect(f.notices()).toHaveLength(1);
		if (["stop", "finish"].includes(mode)) expect(f.notes.join(" ")).toContain("checkout");
		expect(f.dialogs.join(" ")).not.toContain(fact);
	});
	it("does not offer on shutdown, session switch, untrusted or headless review", async () => {
		for (const mode of ["shutdown", "switch", "untrusted", "headless"]) {
			const f = harness();
			await f.start();
			if (mode === "shutdown") await f.event("session_shutdown");
			if (mode === "switch") f.state.session = "two";
			if (mode === "untrusted") f.state.trusted = false;
			if (mode === "headless") f.ctx.hasUI = false;
			f.end();
			await Promise.resolve();
			expect(f.notices()).toEqual([]);
		}
	});
	it("invalidates an in-flight start", async () => {
		const f = harness();
		f.state.beforeStart = () => f.event("session_shutdown");
		await expect(f.start()).rejects.toThrow();
		expect(f.notices()).toEqual([]);
		expect(await f.context()).toEqual([]);
	});
});

describe("local memory management", () => {
	it("checks exact history again at confirmation and does not leak raw fields", async () => {
		const f = harness();
		archive();
		f.answers.push("Review", "Save this fact");
		f.state.confirm = async () => {
			write(`.pi/swarms/${runId}/board.jsonl`, { ...posts[0], text: text.replace("UTC", "PST") });
			return true;
		};
		await f.cmd(`memory review ${runId}`);
		expect(existsSync(store)).toBe(false);
		expect(f.dialogs.join(" ")).toContain(fact);
		expect(f.dialogs.join(" ")).not.toContain("sk-live-canary");
	});
	it.each(["shutdown", "session", "trust", "file", "decline"])(
		"does not save on %s during confirmation",
		async (mode) => {
			const f = harness();
			archive();
			f.answers.push("Review", "Save this fact");
			f.state.confirm = async () => {
				if (mode === "shutdown") await f.event("session_shutdown");
				if (mode === "session") f.state.session = "two";
				if (mode === "trust") f.state.trusted = false;
				if (mode === "file") writeFileSync(join(cwd, "testing.md"), "changed");
				return mode !== "decline";
			};
			await f.cmd(`memory review ${runId}`);
			expect(existsSync(store)).toBe(false);
		},
	);
	it("removes only on a separate confirmation", async () => {
		const f = harness();
		await f.save();
		f.state.confirm = async () => false;
		f.answers.push("Approved", "Remove");
		await f.cmd("memory");
		expect(readFileSync(store, "utf8")).toContain(fact);
		f.state.confirm = async () => true;
		f.answers.push("Approved", "Remove");
		await f.cmd("memory");
		expect(readFileSync(store, "utf8")).not.toContain(fact);
	});
});

describe("coordinator request boundary", () => {
	it.each([true, false])("injects only exact preview into authorized fresh requests with hosted=%s", async (hosted) => {
		const f = harness(hosted);
		await f.save();
		f.dialogs.length = 0;
		f.answers.push("Use for this swarm");
		await f.cmd(args.goal);
		const pair = [{ role: "assistant" }, { role: "toolResult" }];
		const planning = await f.context([...pair, { role: "custom", customType: "swarm-memory", content: "old" }]);
		expect(planning).toHaveLength(3);
		expect(planning.slice(0, 2)).toEqual(pair);
		const block = planning.at(-1)!;
		expect(block).toMatchObject({ customType: "swarm-memory", display: false });
		expect(block.content).toContain(fact);
		expect(f.dialogs.at(-1)).toContain(block.content);
		expect(f.dialogs.join(" ")).not.toContain("token=hidden");
		if (hosted) expect(f.dialogs[0]).toContain("external swarm planning");
		const result = await f.tool("swarm_plan", args);
		expect((await f.context(planning)).map((m) => m.content)).toEqual(planning.map((m) => m.content));
		expect(JSON.stringify([f.plan(), f.sent, result])).not.toContain(fact);
		expect([...f.tools.keys()].join(" ")).not.toContain("memory");
		f.end();
		expect(await f.context(planning)).toEqual(pair);
	});
	it("selects after run consent for a saved plan, including a repeat plan id, and stops on drift", async () => {
		const f = harness(true);
		await f.save();
		f.dialogs.length = 0;
		f.answers.push("Use for this swarm");
		await f.cmd("plan plan.json");
		expect(f.dialogs.at(-2)).toContain("external swarm run");
		expect(f.dialogs.at(-1)).toContain(fact);
		expect(JSON.stringify([f.sent, f.plan()])).not.toMatch(/imported canary|local database/);
		const first = await f.context();
		expect(first).toHaveLength(1);
		writeFileSync(join(cwd, "testing.md"), "edited");
		expect(await f.context(first)).toEqual([]);
		expect(await f.context(first)).toEqual([]);
		f.end();
		await f.event("agent_settled");
		await f.cmd("plan plan.json");
		expect(await f.context()).toEqual([]);
	});
	it("filters stale context and preserves the shared knowledge refresh after compaction", async () => {
		const f = harness();
		await f.save();
		f.answers.push("Use for this swarm");
		await f.cmd(args.goal);
		await f.tool("swarm_plan", { ...args, tasks: [{ id: "T-1", description: "Build parser", owner: "dev" }] });
		await f.event("session_compact", { compactionEntry: {} });
		expect((await f.context()).map((m) => m.customType)).toEqual(["swarm-memory", "swarm-knowledge"]);
	});
	it.each(["planning", "run", "trust", "other", "skip", "session", "failed-start"])(
		"keeps advice out on %s",
		async (mode) => {
			const f = harness(true);
			await f.save();
			f.dialogs.length = 0;
			if (["planning", "run"].includes(mode)) f.state.deny = `external swarm ${mode}`;
			if (mode === "trust") f.state.trusted = false;
			if (mode === "other") {
				mkdirSync(join(cwd, "other"));
				f.ctx.cwd = join(cwd, "other");
			}
			if (mode === "session")
				f.state.onChoice = async (title) => {
					if (title.includes(fact)) f.state.session = "new";
				};
			if (mode !== "skip") f.answers.push("Use for this swarm");
			if (mode === "failed-start") {
				f.state.fail = true;
				await expect(f.start()).rejects.toThrow();
			} else await f.cmd(mode === "run" ? "plan plan.json" : args.goal);
			expect(await f.context()).toEqual([]);
			if (["planning", "run", "trust", "other"].includes(mode)) expect(f.dialogs.join(" ")).not.toContain(fact);
		},
	);
	it("bounds the quoted advice and ranks whole-word matches first", async () => {
		const f = harness();
		await f.save();
		const p = await resolveProject(cwd),
			e = (await loadStore(p)).entries[0]!;
		const rows = Array.from({ length: 8 }, (_, i) => {
			const path = `guide${i}.md`;
			writeFileSync(join(cwd, path), "Database and UTC");
			const anchors = [{ ...e.anchors[0]!, path }],
				fact = i === 7 ? "Parsers consume tokens." : "ParsersExtra process modules.";
			return {
				...e,
				kind: "convention" as const,
				id: factKey("convention", fact, anchors),
				fact,
				anchors,
				lastVerifiedRevision: { ...e.lastVerifiedRevision, digest: anchorDigest(anchors) },
			};
		});
		const selection = await selectFacts(p, "Parsers", rows);
		expect(selection).toHaveLength(5);
		expect(selection[0]?.fact).toBe("Parsers consume tokens.");
		expect(renderAdvice(selection).length).toBeLessThanOrEqual(2000);
		expect(renderAdvice(selection)).toContain("Parsers consume tokens.");
	});
});

describe("stale consent and evidence", () => {
	it("drops secret canaries before previews, storage, diagnostics and requests", async () => {
		const f = harness();
		archive();
		write(`.pi/swarms/${runId}/board.jsonl`, {
			...posts[0],
			text: "[convention] testing.md Tests require hf_SecretCanary.",
		});
		f.answers.push("Review", "Save this fact");
		await f.cmd(`memory review ${runId}`);
		expect(existsSync(store)).toBe(false);
		await f.cmd(args.goal);
		expect(JSON.stringify([f.notes, f.dialogs, f.sent, await f.context()])).not.toContain("SecretCanary");
	});
	it("invalidates a saved selection on a concurrent store edit and refuses a switch of model", async () => {
		const f = harness();
		await f.save();
		f.answers.push("Use for this swarm");
		await f.start();
		const first = await f.context();
		expect(first).toHaveLength(1);
		writeFileSync(store, `${readFileSync(store, "utf8")} `);
		expect(await f.context(first)).toEqual([]);
		await f.event("model_select", { model: { ...f.ctx.model, id: "other" } });
		expect(await f.context(first)).toEqual([]);
		expect(f.notices()).toHaveLength(1);
	});
	it("withholds advice on an explicit later user veto or conflicting board decision", async () => {
		const f = harness();
		await f.save();
		f.answers.push("Use for this swarm");
		await f.start();
		const first = await f.context();
		expect(first).toHaveLength(1);
		const user = { role: "user", content: "Do not use project memory." };
		expect(await f.context([...first, user])).toEqual([user]);
		posts.push({ seq: 2, ts: 2, kind: "message", text: "Only use pnpm for tests.", from: "coordinator", to: [] });
		try {
			expect(await f.context(first)).toEqual([]);
		} finally {
			posts.pop();
		}
	});
	it("keeps rejected and cancelled review independent from planning", async () => {
		const f = harness();
		archive();
		f.answers.push("Review", "Save this fact");
		f.state.confirm = async () => {
			await f.cmd(args.goal);
			return true;
		};
		await f.cmd(`memory review ${runId}`);
		expect(existsSync(store)).toBe(false);
		expect(f.active()).toContain("swarm_plan");
	});
	it("replaces a conflicting entry only after showing both facts", async () => {
		const f = harness();
		await f.save();
		f.dialogs.length = 0;
		const replacement = "Integration tests require a database in the local timezone.";
		write(`.pi/swarms/${runId}/board.jsonl`, { ...posts[0], text: `[convention] testing.md#L1 ${replacement}` });
		f.answers.push("Review", "Replace");
		await f.cmd(`memory review ${runId}`);
		expect(f.dialogs.at(-1)).toContain(fact);
		expect(f.dialogs.at(-1)).toContain(replacement);
		expect(readFileSync(store, "utf8")).toContain(replacement);
		expect(readFileSync(store, "utf8")).not.toContain(fact);
	});
	it("leaves queued input and the partially typed editor intact through a deferred stop", async () => {
		const f = harness();
		await f.start();
		await f.event("agent_start");
		let editor = "draft";
		Object.assign(f.ctx, {
			mode: "tui",
			hasPendingMessages: () => true,
			abort: () => {
				editor = `queued\n\n${editor}`;
			},
		});
		Object.assign(f.ctx.ui, {
			getEditorText: () => editor,
			setEditorText: (s: string) => {
				editor = s;
			},
		});
		for (let i = 0; i < 3; i++) await f.event("tool_call", { toolName: "bash", input: { command: "sleep 1" } });
		const e = { toolResults: [{ content: [{ type: "text", text: "Malformed" }] }] };
		await f.event("turn_end", e);
		await f.event("turn_end", e);
		f.end("stopped");
		await f.event("agent_settled");
		expect(editor).toBe("queued\n\ndraft");
		expect(f.sent.filter((v) => v === "queued")).toHaveLength(0);
		expect(f.notices()).toHaveLength(1);
	});
});

it("keeps later approval informed when a source is unclassified and when a review starts after a restart", async () => {
	archive();
	const dir = `.pi/swarms/${runId}/`;
	write(`${dir}results.json`, {
		...result,
		knowledge: { schemaVersion: 1, sequence: 1, activeCount: 1, path: "knowledge.json", notificationFailures: [] },
	});
	write(`${dir}knowledge.json`, {
		schemaVersion: 1,
		sequence: 1,
		records: [
			{
				id: "K-1",
				author: "dev",
				sourceAuthor: "dev",
				revision: 1,
				sequence: 1,
				at: stamp,
				sourcePost: 1,
				taskIds: [],
				kind: "discovery",
				text: `testing.md#L1 ${fact}`,
			},
		],
	});
	const f = harness();
	f.answers.push("Review", "convention", "Save this fact");
	await f.cmd(`memory review ${runId}`);
	expect(f.dialogs.at(-1)).toContain("K-1");
	expect(readFileSync(store, "utf8")).toContain(fact);
	const another = harness();
	another.answers.push("Use for this swarm");
	await another.cmd(args.goal);
	expect((await another.context())[0]?.content).toContain(fact);
});
it("uses a clean authorization for the next actual run with the same plan id", async () => {
	const f = harness();
	await f.save();
	f.answers.push("Use for this swarm");
	await f.start();
	const active = await f.context();
	expect(active).toHaveLength(1);
	const firstPlan = structuredClone(f.plan());
	const names = [...f.active()];
	f.end();
	await f.event("agent_settled");
	await f.start();
	expect(f.plan()).toEqual(firstPlan);
	expect(f.active()).toEqual(names);
	expect(await f.context(active)).toEqual([]);
});

it("isolates late terminal emits from a new planning approval", async () => {
	const f = harness();
	await f.save();
	await f.start();
	f.end();
	await f.event("agent_settled");
	f.answers.push("Use for this swarm");
	await f.cmd(args.goal);
	expect(await f.context()).toHaveLength(1);
	f.emit();
	expect(await f.context()).toHaveLength(1);
});
it("renders an invocation without shell text, command output or setup, and never executes a script", async () => {
	const f = harness();
	archive();
	const dir = `.pi/swarms/${runId}/`,
		out = `swarm-output/${runId}/dev`;
	mkdirSync(join(cwd, out), { recursive: true });
	const pkg = { scripts: { test: "touch memory-must-not-execute" } };
	write("package.json", pkg);
	write(`${out}/package.json`, pkg);
	const def = { id: "unit", required: true, cwd: ".", timeoutMs: 120000, result: "exit-code", argv: ["npm", "test"] };
	write(`${dir}plan.json`, {
		...args,
		runId,
		members: [...args.members, { id: "coordinator", role: "coordinator" }],
		checks: [def],
	});
	const revision = { kind: "folder", manifest: "a".repeat(64), token: "final", epoch: 1 };
	const latest = {
		schemaVersion: 1,
		runId,
		checkId: "unit",
		definitionId: hash(JSON.stringify(def)),
		attemptId: "E-1",
		actor: "qa",
		generation: 0,
		stage: "check",
		argv: def.argv,
		cwd: ".",
		status: "passed",
		eligible: true,
		exitCode: 0,
		signal: null,
		revision,
		preview: "sk-live-canary",
	};
	write(`${dir}board.jsonl`, { ...posts[0], kind: "message" });
	write(`${dir}results.json`, {
		...result,
		completion: { status: "complete", gaps: [], revision },
		output: { dir: "/unsafe", copied: ["dev/package.json"], skipped: [] },
		verification: { checks: [{ checkId: "unit", state: "passed", required: true, eligible: true, latest }] },
	});
	f.answers.push("Review", "Save this fact", "Use for this swarm");
	await f.cmd(`memory review ${runId}`);
	await f.cmd(args.goal);
	const advice = await f.context();
	expect(advice[0]?.content).toContain('["npm","test"]');
	expect(JSON.stringify([advice, f.dialogs, readFileSync(store, "utf8"), f.sent])).not.toMatch(
		/npm test|must-not-execute|sk-live-canary|unsafe/,
	);
	expect(existsSync(join(cwd, "memory-must-not-execute"))).toBe(false);
});
