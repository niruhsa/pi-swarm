import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { BoardClient } from "../src/board/socket.ts";
import { type ControllerOptions, SwarmController } from "../src/controller/controller.ts";
import { DEFAULT_RULES } from "../src/controller/monitor.ts";
import { ModelGate } from "../src/model-gate.ts";
import { DEFAULT_POLICY, type SwarmPolicy, type WakeOn } from "../src/policy.ts";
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
		finishing: SwarmController["finishing"];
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
	noGit: true,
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
		{ id: "api", role: "worker", workspace: { kind: "folder" }, brief: "prepare input" },
		{ id: "tests", role: "worker", workspace: { kind: "folder" }, brief: "prepare tests" },
		{ id: "monitor", role: "monitor", workspace: { kind: "none" }, brief: "monitor" },
	],
});
const idle = (c: SwarmController) => vi.waitFor(() => expect(c.idle()).toBe(true), { timeout: 20000, interval: 25 });

async function start(
	p: SwarmPlan,
	run: Script,
	options: Partial<ControllerOptions> = {},
	policy: SwarmPolicy = DEFAULT_POLICY,
) {
	script = run;
	cwd = mkdtempSync(join(tmpdir(), "stall-case-"));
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
const metrics = (c: SwarmController) => ({
	cursors: [...c.board.cursors],
	requests: stub.requests.length,
	spent: c.spent(),
	members: c.snapshot().members.map((m) => [m.id, m.wakes, m.usage, m.model]),
});
const cycle: Script = (r) =>
	!r.step
		? { tool: "read_board" }
		: {
				tool: "swarm_wait",
				args: { reason: r.turn ? "finished" : r.member === "api" ? "waiting for @tests" : "blocked on @api" },
			};

for (const wake of [["mention"], ["thread"], ["channel"], ["thread", "channel", "mention"]] as WakeOn[][]) {
	it(`offline two-worker cycle under ${wake.join("+")} is passive and clears on a new turn`, async () => {
		const { c, clock, alerts } = await start(plan(), cycle, {}, { ...DEFAULT_POLICY, board: { wake } });
		await idle(c);
		const before = metrics(c);
		c.runMonitor();
		clock.mono = 29999;
		c.runMonitor();
		expect(alerts).toEqual([]);
		clock.wall -= 120000;
		clock.mono++;
		c.runMonitor();
		c.runMonitor();
		expect(alerts).toHaveLength(1);
		const { report, entry } = alerts[0]!;
		expect(report).toMatchObject({
			member: "coordinator",
			actions: [],
			alertSeq: entry.seq,
			silentForMs: 0,
			diagnosis: { kind: "wait-cycle" },
		});
		expect(entry).toMatchObject({ from: "system", to: [], kind: "alert" });
		expect(entry.wake).toBeUndefined();
		expect(entry.text).toContain("api → tests → api");
		expect(entry.text).toContain("Alt+T");
		expect(c.snapshot().stall).toEqual(report);
		expect(metrics(c)).toEqual(before);
		c.post({ text: "@api proceed with an approved mock" });
		c.runMonitor();
		expect(c.snapshot().stall).toBeUndefined();
		await idle(c);
		const results = await c.stop();
		c.runMonitor();
		expect(results.stalls).toEqual([
			{
				kind: "wait-cycle",
				alertSeq: entry.seq,
				member: "coordinator",
				rules: report.rules,
				at: new Date(clock.wall).toISOString(),
			},
		]);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).stalls).toEqual(results.stalls);
		expect(alerts).toHaveLength(1);
	}, 45000);
}

const tasks = [{ id: "T-1", description: "produce output", owner: "api" }];
async function decision(c: SwarmController, value: string, revision?: number) {
	c.setCoordinatorBusy(true);
	try {
		const source = c.post({ text: "Record a format decision" });
		await c.knowledgeTool({
			op: "record_decision",
			kind: "decision",
			sourcePost: source.seq,
			taskIds: ["T-1"],
			text: `wire.format = ${value}`,
			...(revision ? { supersede: { id: "K-2", expectedRevision: revision } } : {}),
		});
	} finally {
		c.setCoordinatorBusy(false);
	}
}
it("confirms competing witnesses, retries an append, retains a listener-saved entry and restores the older report", async () => {
	const { c, clock, alerts, notices } = await start({ ...plan(), tasks }, cycle);
	await idle(c);
	await decision(c, "json");
	await decision(c, "csv");
	c.runMonitor();
	clock.mono = 30000;
	const post = vi.spyOn(c.board, "postSync");
	const fail = () => {
		throw new Error("disk full");
	};
	post.mockImplementationOnce(fail).mockImplementationOnce(fail);
	c.runMonitor();
	c.runMonitor();
	expect(notices.filter((n) => n.includes("retry"))).toHaveLength(1);
	expect(alerts).toEqual([]);
	const off = c.board.subscribe((e) => {
		if (e.kind === "alert") throw new Error("paint");
	});
	c.runMonitor();
	off();
	const original = c.snapshot().stall!;
	expect(original.diagnosis?.kind).toBe("wait-cycle");
	c.runMonitor();
	c.runMonitor();
	expect(alerts.map((a) => a.report.diagnosis?.kind)).toEqual(["wait-cycle", "decision-conflict"]);
	expect(alerts[1]!.entry.text).toContain("K-2 r1");
	expect(alerts[1]!.entry.text).not.toContain("csv");
	await decision(c, "json", 1);
	c.runMonitor();
	expect(c.snapshot().stall).toEqual(original);
	await decision(c, "csv", 2);
	c.runMonitor();
	clock.mono += 30000;
	c.runMonitor();
	expect(alerts).toHaveLength(3);
	expect(c.board.entries.filter((e) => e.kind === "alert")).toHaveLength(3);
	expect(c.snapshot().stall?.alertSeq).toBe(alerts[2]!.entry.seq);
}, 45000);

it("counts settled uncached replies on a scheduled task, even when a legacy hit wins first", async () => {
	const { c, alerts } = await start(
		{ ...plan(), tasks, scheduling: true },
		(r) => (r.member === "api" && r.step < 5 ? { tool: "read_board" } : { tool: "swarm_wait" }),
		{ rules: { ...DEFAULT_RULES, progress: { minTokens: 3000 } } },
	);
	await idle(c);
	const member = internal(c).members.get("api")!;
	const client = new BoardClient(internal(c).server.path, "api", member.capability);
	try {
		member.failedCalls = ["bash", "bash", "bash"];
		// The legacy alert keeps its mention wake. Let that turn settle before
		// measuring the passive notice for the independent usage window.
		c.runMonitor();
		await idle(c);
		const before = metrics(c);
		c.runMonitor();
		c.runMonitor();
		expect(alerts.map((a) => a.report.diagnosis?.kind)).toEqual([undefined, "no-progress"]);
		const report = c.snapshot().stall!;
		expect(report.diagnosis).toMatchObject({
			kind: "no-progress",
			taskIds: ["T-1"],
			evidence: { generation: 1, replies: 12, input: member.usage.input, output: member.usage.output },
		});
		expect(report.actions.map((a) => a.key)).toEqual(["o", "d", "n", "c", "k"]);
		expect(metrics(c)).toEqual(before);
		await c.replace("api");
		await idle(c);
		await expect(client.request({ op: "read" })).rejects.toThrow();
		c.runMonitor();
		expect(c.snapshot().stall?.alertSeq).not.toBe(report.alertSeq);
		expect(c.snapshot().stall?.diagnosis?.evidence).toMatchObject({ generation: 2 });
		const current = internal(c).members.get("api")!;
		vi.spyOn(current.child!, "compact").mockResolvedValueOnce({});
		await c.compact("api");
		c.runMonitor();
		expect(c.snapshot().stall).toBeUndefined();
	} finally {
		client.close();
	}
}, 45000);

it("tracks post references only after the worker receives the answer on a read page", async () => {
	const p = plan();
	p.members.splice(2, 1);
	const { c, alerts } = await start(p, (r) => {
		if (!r.step) return { tool: "read_board" };
		if (r.step === 1 && r.turn !== 1) return { tool: "post_message", args: { text: "@coordinator Which port 12?" } };
		return { tool: "swarm_wait" };
	});
	await idle(c);
	const questions = () => c.board.entries.filter((e) => e.from === "api" && e.kind === "message").map((e) => e.seq);
	const answer = c.post({ text: "@api Use 12 for this example.", ref: questions()[0] });
	await idle(c);
	for (let i = 0; i < 2; i++) {
		c.runMonitor();
		expect(alerts).toEqual([]);
		c.post({ text: "@api continue" });
		await idle(c);
	}
	c.runMonitor();
	c.runMonitor();
	expect(alerts).toHaveLength(1);
	expect(alerts[0]!.report.diagnosis).toMatchObject({
		kind: "repeat-question",
		evidence: { question: questions()[0], answer: answer.seq, repeats: questions().slice(1) },
	});
	expect(alerts[0]!.entry.text).not.toContain("Which port");
	expect(c.snapshot().stall?.actions[0]?.key).toBe("o");
	c.post({ text: "@api Choose 13 instead.", ref: questions()[0] });
	await idle(c);
	c.runMonitor();
	expect(c.snapshot().stall).toBeUndefined();
}, 45000);

it("uses all terminal TAP receipts between rounds, hides old proof on drift and excludes environment classifications", async () => {
	const p = plan();
	p.members[2]!.role = "verifier";
	p.checks = [
		{
			id: "probe",
			required: true,
			cwd: ".",
			timeoutMs: 10000,
			result: "node-test-tap",
			argv: ["node", "--test", "--test-reporter=tap", "probe.cjs"],
		},
		{
			id: "other",
			required: true,
			cwd: ".",
			timeoutMs: 10000,
			result: "exit-code",
			argv: ["node", "-e", "process.exit(0)"],
		},
	];
	p.corrections = true;
	let release!: () => void;
	const barrier = new Promise<void>((r) => {
		release = r;
	});
	const { c, alerts } = await start(p, (r) =>
		r.member === "tests" ? { tool: "swarm_wait", waitFor: barrier } : { tool: "swarm_wait" },
	);
	const member = internal(c).members.get("tests")!;
	const client = new BoardClient(internal(c).server.path, "tests", member.capability);
	try {
		await vi.waitFor(() => expect(member.admitted).toBeTruthy(), { timeout: 10000 });
		const root = join(c.runDir, "folders", "api");
		writeFileSync(join(root, "probe.cjs"), "require('node:test')('private case',()=>{throw Error('private error')})");
		let seq = 0;
		const check = (checkId: string) =>
			client.request({ op: "run_verification_check", checkId, nonce: String(++seq).padStart(32, "0") });
		for (let n = 1; n <= 3; n++) {
			writeFileSync(join(root, "revision"), String(n));
			expect(await check("probe")).toMatchObject({ data: { status: "failed", counts: { tests: 1, fail: 1 } } });
			if (n < 3) await check("other");
		}
		const before = metrics(c);
		c.runMonitor();
		c.runMonitor();
		expect(metrics(c)).toEqual(before);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]!.report.diagnosis).toMatchObject({
			kind: "repeat-check",
			evidence: { sameTest: true, attempts: [{ attemptId: "E-1" }, { attemptId: "E-3" }, { attemptId: "E-5" }] },
		});
		expect(JSON.stringify(alerts)).not.toContain("private case");
		await client.request({ op: "classify_failure", kind: "environment", attemptId: "E-5", actual: "wrong runtime" });
		c.runMonitor();
		expect(c.snapshot().stall).toBeUndefined();
		writeFileSync(join(root, "revision"), "new");
		await internal(c).provider!.observe();
		c.runMonitor();
		expect(alerts).toHaveLength(1);
	} finally {
		client.close();
		release();
	}
}, 60000);

it("disables progress collection without changing normal turns", async () => {
	const { c, clock, alerts } = await start(plan(), cycle, { rules: { ...DEFAULT_RULES, progress: false } });
	await idle(c);
	expect(internal(c).tracker).toBeUndefined();
	c.runMonitor();
	clock.mono += 60000;
	c.runMonitor();
	expect(alerts).toEqual([]);
}, 45000);

it("does not start confirmation during a finish and cannot publish at the deadline", async () => {
	const { c, clock, alerts } = await start(plan(), cycle, {}, { ...DEFAULT_POLICY, timeLimitMinutes: 30 });
	await idle(c);
	internal(c).finishing = true;
	c.runMonitor();
	clock.mono = 30000;
	internal(c).finishing = false;
	c.runMonitor();
	expect(alerts).toEqual([]);
	clock.mono = 1800000;
	c.runMonitor();
	expect(alerts).toEqual([]);
	await c.stop();
	c.runMonitor();
	expect(c.snapshot().stall).toBeUndefined();
}, 45000);

it("withholds a deferred reviewer until diff access and hides a stale assignment", async () => {
	const p = plan();
	p.members[2]!.role = "verifier";
	p.members.push({ id: "inspect", role: "reviewer", workspace: { kind: "folder" }, brief: "Inspect edge cases" });
	p.checks = [
		{
			id: "probe",
			required: true,
			cwd: ".",
			timeoutMs: 10000,
			result: "exit-code",
			argv: ["node", "-e", "process.exit(0)"],
		},
	];
	p.criteria = [
		{
			id: "AC-1",
			owner: "api",
			expected: "returns five",
			mandatory: true,
			verification: { procedure: "check output", checkIds: ["probe"] },
		},
	];
	let open = false;
	const { c, alerts } = await start(
		p,
		(r) => {
			if (r.member === "inspect" && r.step < 2)
				return open && r.step === 0
					? { tool: "read_review_candidate", args: { candidateId: "C-1", assignmentId: "L-1" } }
					: { tool: "read_board" };
			return { tool: "swarm_wait" };
		},
		{ rules: { ...DEFAULT_RULES, progress: { minTokens: 1, minReplies: 3 } } },
	);
	await idle(c);
	const file = join(c.runDir, "folders", "api", "index.js");
	writeFileSync(file, "return 5");
	await c.reviewCandidate();
	await idle(c);
	c.runMonitor();
	expect(alerts).toEqual([]);
	open = true;
	c.wake("inspect");
	await idle(c);
	c.runMonitor();
	expect(c.snapshot().stall).toMatchObject({ member: "inspect", diagnosis: { kind: "no-progress" } });
	writeFileSync(file, "return 6");
	await c.listAcceptance();
	c.runMonitor();
	expect(c.snapshot().stall).toBeUndefined();
}, 60000);

it("holds confirmation across separate ticks and restarts after a raced wake, with no duplicate after UI failure", async () => {
	let called = 0;
	const { c, clock, notices } = await start(plan(), (r) => cycle({ ...r, turn: 0 }), {
		onAlert: () => {
			called++;
			throw new Error("no panel");
		},
	});
	await idle(c);
	c.runMonitor();
	clock.mono = 30000;
	c.post({ text: "@api new input" });
	c.runMonitor();
	await idle(c);
	c.runMonitor();
	expect(called).toBe(0);
	clock.mono += 30000;
	c.runMonitor();
	c.runMonitor();
	expect(called).toBe(1);
	expect(notices.at(-1)).toContain("saved");
	expect(c.board.entries.filter((e) => e.kind === "alert")).toHaveLength(1);
	expect((await c.stop()).stalls).toHaveLength(1);
}, 45000);
