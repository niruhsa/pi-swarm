import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { BoardClient } from "../src/board/socket.ts";
import { type ControllerOptions, SwarmController } from "../src/controller/controller.ts";
import { Scope } from "../src/controller/executor.ts";
import { ModelGate } from "../src/model-gate.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import type { BoardEntry, StallReport, SwarmPlan } from "../src/types.ts";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const home = mkdtempSync(join(tmpdir(), "stall-home-"));
const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
let script: Script;
const stub = new StubModel((req) => script(req));
let registry: ModelRegistry;
let env: Record<string, string>;
const internal = (c: SwarmController) =>
	c as unknown as {
		members: SwarmController["members"];
		server: SwarmController["server"];
		tracker: SwarmController["tracker"];
		provider: SwarmController["provider"];
		tasks: SwarmController["tasks"];
	};
let live: SwarmController | undefined;
let cwd: string;
beforeAll(async () => {
	env = stubAgentEnv(home, await stub.start());
	registry = new ModelRegistry(
		await ModelRuntime.create({
			modelsPath: join(env.PI_CODING_AGENT_DIR!, "models.json"),
			authPath: join(home, "auth.json"),
			modelsStorePath: join(home, "models-store.json"),
			allowModelNetwork: false,
		}),
	);
});
afterEach(async () => {
	vi.restoreAllMocks();
	await live?.stop();
	live = undefined;
	if (cwd) rmSync(cwd, { recursive: true, force: true });
});
afterAll(async () => {
	await stub.stop();
	rmSync(home, { recursive: true, force: true });
});

const plan = (): SwarmPlan => ({
	id: "stall",
	goal: "Exercise the run monitor",
	noGit: false,
	boardPath: ".pi/swarms/stall/",
	model: {
		provider: "huggingface",
		model: "Qwen/Qwen3.8-27B",
		pin: "wafer",
		route: "HF router",
		contextWindow: 262144,
		maxOutputTokens: 32768,
		price: { input: 0.06, output: 1.96 },
	},
	members: [
		{ id: "coordinator", role: "coordinator", workspace: { kind: "session" }, brief: "coordinate" },
		{ id: "api", role: "worker", workspace: { kind: "worktree" }, brief: "prepare input" },
		{ id: "tests", role: "worker", workspace: { kind: "worktree" }, brief: "prepare tests" },
		{ id: "monitor", role: "monitor", workspace: { kind: "none" }, brief: "monitor" },
	],
});

async function start(
	p: SwarmPlan,
	run: Script,
	options: Partial<ControllerOptions> = {},
	policy: SwarmPolicy = DEFAULT_POLICY,
) {
	script = run;
	cwd = mkdtempSync(join(tmpdir(), "stall-git-"));
	git("init", "-qb", "main");
	git("config", "user.email", "fixture@example.com");
	git("config", "user.name", "fixture");
	writeFileSync(join(cwd, "wire.txt"), "X");
	git("add", "wire.txt");
	git("commit", "-qm", "fixture");
	const original = registry.find("huggingface", "Qwen/Qwen3.8-27B:wafer")!;
	const ctx = {
		model: original,
		modelRegistry: registry,
		hasUI: true,
		sessionManager: { getSessionId: () => "stall", getEntries: () => [] },
		ui: { confirm: async () => true },
	} as unknown as ExtensionContext;
	const pi = {
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		registerVirtualModel: registry.registerVirtualModel.bind(registry),
		unregisterVirtualModel: registry.unregisterVirtualModel.bind(registry),
		setModel: async (model: typeof original) => {
			Object.assign(ctx, { model });
			return true;
		},
	} as unknown as ExtensionAPI;
	const gate = new ModelGate(pi, original, policy);
	const preview = gate.preview(p, ctx);
	const clock = { wall: 1800000000000, mono: 0 };
	const alerts: { report: StallReport; entry: BoardEntry }[] = [];
	const notices: string[] = [];
	const c: SwarmController = new SwarmController({
		gate,
		cwd,
		plan: preview,
		policy,
		env,
		pi: { command: process.execPath, args: [cli] },
		memberExtension: resolve("src/member.ts"),
		clock: () => clock.wall,
		monotonic: () => clock.mono,
		monitorIntervalMs: 3600000,
		onCoordinatorMention: (_, o) => {
			if (o.triggerTurn) setTimeout(() => c.setCoordinatorBusy(false), 0);
		},
		onAlert: (report, entry) => alerts.push({ report, entry }),
		onNotice: (text) => notices.push(text),
		...options,
	});
	live = c;
	expect(await gate.approveRun(preview, ctx)).toBe(true);
	await c.start();
	return { c, clock, alerts, notices, gate };
}

function git(...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

async function team(shared = false) {
	let release!: () => void;
	const waitFor = new Promise<void>((r) => {
		release = r;
	});
	const p = plan();
	p.tasks = ["api", "tests"].map((owner, i) => ({
		id: `T-${i + 1}`,
		owner,
		description: "edit wire",
		...(shared ? { fileAccess: [{ path: "wire.txt", mode: "shared" as const }] } : {}),
	}));
	const { c, alerts } = await start(p, () => ({ tool: "swarm_wait", waitFor }));
	const clients = ["api", "tests"].map(
		(id) => new BoardClient(internal(c).server.path, id, internal(c).members.get(id)!.capability),
	);
	const close = () => {
		release();
		for (const client of clients) client.close();
	};
	try {
		await vi.waitFor(() => expect([...internal(c).members.values()].every((m) => m.admitted)).toBe(true), {
			timeout: 15000,
		});
		for (const [i, client] of clients.entries()) {
			const id = `T-${i + 1}`;
			await client.request({ op: "claim_task", id, expectedVersion: 1 });
			await client.request({ op: "update_task", id, action: "start", expectedVersion: 2 });
		}
	} catch (err) {
		close();
		throw err;
	}
	// All objects and refs are confined to this disposable fixture repository.
	const head = () => git("rev-parse", c.branch);
	const tip = (text: string, options: { draft?: boolean; merge?: boolean; path?: string } = {}) => {
		writeFileSync(join(cwd, options.path ?? "wire.txt"), text);
		git("add", "--", options.path ?? "wire.txt");
		const commit = git(
			"commit-tree",
			git("write-tree"),
			"-p",
			head(),
			...(options.merge ? ["-p", "main"] : []),
			"-m",
			"fixture",
		);
		if (!options.draft) git("update-ref", `refs/heads/${c.branch}`, commit);
		return commit;
	};
	const submit = (n: number, expectedVersion: number, commit?: string) =>
		clients[n - 1]!.request({
			op: "complete_task",
			id: `T-${n}`,
			note: "review",
			expectedVersion,
			...(commit ? { contributions: [commit] } : {}),
		});
	return { c, alerts, close, tip, submit, head };
}

it("records only durable parent-linked A/B/A submissions, refreshes once and retires on observed drift", async () => {
	const { c, alerts, close, tip, submit } = await team();
	try {
		const one = tip("Y");
		await expect(submit(1, 1, one)).rejects.toThrow();
		expect(internal(c).tracker!.facts({ members: [], mono: 0, coordinatorAt: 0 }).batches).toEqual([]);
		await submit(1, 3, one);
		const two = tip("X");
		await submit(2, 3, two);
		c.runMonitor();
		expect(alerts).toEqual([]);
		const three = tip("Y");
		await submit(1, 4, three);
		const spy = vi.spyOn(Scope.prototype, "git");
		c.runMonitor();
		c.runMonitor();
		expect(spy).not.toHaveBeenCalled();
		expect(alerts).toHaveLength(1);
		const diagnosis = c.snapshot().stall?.diagnosis;
		expect(diagnosis).toMatchObject({
			kind: "edit-reversal",
			evidence: {
				paths: ["wire.txt"],
				omitted: 0,
				contributions: [
					{ taskId: "T-1", member: "api", version: 4, commit: one.slice(0, 12) },
					{ taskId: "T-2", member: "tests", version: 4, commit: two.slice(0, 12) },
					{ taskId: "T-1", member: "api", version: 5, commit: three.slice(0, 12) },
				],
			},
		});
		expect(JSON.stringify(diagnosis)).not.toContain(cwd);
		const four = tip("X");
		await internal(c).provider!.observe();
		c.runMonitor();
		expect(c.snapshot().stall).toBeUndefined();
		await submit(2, 4, four);
		c.runMonitor();
		expect(alerts).toHaveLength(1);
		expect(c.snapshot().stall?.alertSeq).toBe(alerts[0]!.entry.seq);
	} finally {
		close();
	}
}, 45000);

it("discards duplicate attribution, drafts, absent references, merges, one reporter and forward edits", async () => {
	const { c, alerts, close, tip, submit, head } = await team();
	try {
		const a = tip("Y");
		await submit(1, 3, a);
		await submit(2, 3, a);
		const batches = () => internal(c).tracker!.facts({ members: [], mono: 0, coordinatorAt: 0 }).batches;
		expect(batches()).toHaveLength(0);
		await submit(1, 4, tip("1"));
		await submit(2, 4, tip("2"));
		await submit(1, 5, tip("3"));
		c.runMonitor();
		expect(alerts).toEqual([]);
		await submit(1, 6, tip("2"));
		await submit(1, 7, tip("3"));
		c.runMonitor();
		expect(alerts).toEqual([]);
		await submit(1, 8, tip("merge", { merge: true }));
		expect(batches()).toEqual([]);
		const old = head();
		tip("next");
		await submit(1, 9, old);
		expect(batches()).toEqual([]);
		tip("uncited");
		await submit(1, 10);
		expect(batches()).toEqual([]);
		tip("landed");
		await submit(1, 11, tip("draft", { draft: true }));
		expect(batches()).toEqual([]);
		c.runMonitor();
		expect(alerts).toEqual([]);
	} finally {
		close();
	}
}, 45000);

it("captures approved shared holdings before submissions release them", async () => {
	const { c, alerts, close, tip, submit } = await team(true);
	try {
		await submit(1, 3, tip("Y"));
		await submit(2, 3, tip("X"));
		await submit(1, 4, tip("Y"));
		c.runMonitor();
		expect(alerts).toEqual([]);
		expect(internal(c).tasks!.holdings()).toEqual([]);
	} finally {
		close();
	}
}, 45000);

it("loses coverage on unsupported paths or metadata timeout and rejects delivery drift at the original guard", async () => {
	const { c, alerts, close, tip, submit } = await team();
	try {
		const batches = () => internal(c).tracker!.facts({ members: [], mono: 0, coordinatorAt: 0 }).batches;
		await submit(1, 3, tip("Y"));
		await submit(2, 3, tip("bad", { path: "back\\slash" }));
		expect(batches()).toEqual([]);
		const original = Scope.prototype.git;
		let drift = false;
		vi.spyOn(Scope.prototype, "git").mockImplementation(async function (this: Scope, dir, run, ...args) {
			if (args[0] === "diff-tree") {
				if (!drift) throw new Error("timed out");
				tip("changed during metadata");
			}
			return original.call(this, dir, run, ...args);
		});
		await submit(1, 4, tip("X"));
		expect(batches()).toEqual([]);
		drift = true;
		await expect(submit(2, 4, tip("Y"))).rejects.toThrow(/Delivery changed/);
		expect(batches()).toEqual([]);
		c.runMonitor();
		expect(alerts).toEqual([]);
	} finally {
		close();
	}
}, 45000);
