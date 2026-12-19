// End-to-end tests of the controller with real Pi children and a scripted stub model.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BoardClient } from "../src/board/socket.ts";
import { CandidateProvider } from "../src/controller/candidate.ts";
import {
	COORDINATOR_POSTS_PER_TURN,
	type FinishRefusal,
	type RunResults,
	STUCK_WAKES,
	SwarmController,
} from "../src/controller/controller.ts";
import { Scope } from "../src/controller/executor.ts";
import * as folders from "../src/controller/folders.ts";
import { taskContributions, validateTaskInputs } from "../src/controller/task-delivery.ts";
import type { Verification } from "../src/controller/verification.ts";
import { ModelGate } from "../src/model-gate.ts";

import { buildPlan, savedPlanInput } from "../src/plan.ts";
import { DEFAULT_POLICY, type SwarmPolicy } from "../src/policy.ts";
import { loadPrompts } from "../src/prompts.ts";
import { type BoardEntry, type HostedModel, type SwarmPlan, type Usage, ZERO_USAGE } from "../src/types.ts";
import { BoardView } from "../src/ui/board.ts";
import { plainKit } from "../src/ui/plain.ts";
import { type Call, type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const MEMBER_EXT = resolve("src/member.ts");
const MODEL: HostedModel = {
	provider: "huggingface",
	model: "Qwen/Qwen3.8-27B",
	pin: "wafer",
	route: "HF router",
	contextWindow: 262144,
	maxOutputTokens: 32768,
	price: { input: 0.06, output: 1.96 },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000, what = "condition"): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(50);
	}
}

// A test can take over the script for some requests.
let hook: ((r: Parameters<Script>[0]) => ReturnType<Script> | undefined) | undefined;

// Each member: read the board, post its handoff, then park.
const script: Script = (r) => {
	const h = hook?.(r);
	if (h) return h;
	if (r.member === "worker-1") {
		if (r.step === 0) return { tool: "read_board" };
		if (r.step === 1 && r.turn === 0)
			return {
				tool: "post_message",
				args: { text: "Reader done on swarm/worker-1, @verifier please check", kind: "result" },
			};
		return { tool: "swarm_wait", args: { reason: "verifier" } };
	}
	if (r.member === "verifier") {
		if (r.step === 0) return { tool: "read_board" };
		if (r.step === 1 && r.turn === 0)
			return { tool: "post_message", args: { text: "Tests pass. @coordinator signed off." } };
		return { tool: "swarm_wait" };
	}
	return { text: "?" };
};

let stub: StubModel;
let home: string;
let second: StubModel;
let registry: ModelRegistry;
const alternate = { provider: "secondary", id: "review-v2" };
function approvedController(opts: Omit<ConstructorParameters<typeof SwarmController>[0], "gate">) {
	const original = registry.find("huggingface", "Qwen/Qwen3.8-27B:wafer")!;
	const ctx = {
		model: original,
		modelRegistry: registry,
		hasUI: true,
		sessionManager: { getSessionId: () => "fixture", getEntries: () => [] },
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
	const gate = new ModelGate(pi, original, opts.policy);
	const preview = gate.preview(opts.plan, ctx);
	const c = new SwarmController({ ...opts, gate, plan: preview });
	const start = c.start.bind(c);
	c.start = async () => {
		expect(await gate.approveRun(preview, ctx)).toBe(true);
		await start();
	};
	return c;
}

function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "swarm-repo-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	writeFileSync(join(dir, "README.md"), "hi\n");
	g("add", ".");
	g("commit", "-qm", "init");
	return dir;
}

/**
 * What a worker and the verifier do before a finish: land a commit on the team branch, then the
 * verifier reports on it (unless `report` is false).
 */
function land(c: SwarmController, cwd: string, report = true): string {
	const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
	const head = g("rev-parse", c.branch);
	const commit = g("commit-tree", `${head}^{tree}`, "-p", head, "-m", "landed");
	g("update-ref", `refs/heads/${c.branch}`, commit);
	if (report) signOff(c, commit);
	return commit;
}

/** The verifier's checkout moves to `commit` (as a wake does), then it reports `text` from there. */
function signOff(
	c: SwarmController,
	commit: string,
	text = `Verified ${commit.slice(0, 7)}. @coordinator signed off.`,
) {
	const vwt = join(c.runDir, "worktrees", "verifier");
	execFileSync("git", ["checkout", "-q", "--force", "--detach", commit], { cwd: vwt, stdio: "pipe" });
	return c.board.postSync("verifier", { text, kind: "result" });
}

/** Land a commit adding `path` on `branch`, built in a private index (no checkout holds the branch). */
function landFile(cwd: string, branch: string, path: string, content: string): string {
	const index = join(mkdtempSync(join(tmpdir(), "swarm-index-")), "index");
	const g = (...a: string[]) =>
		execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
	const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: content, encoding: "utf8" }).trim();
	g("read-tree", branch);
	g("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
	const commit = g("commit-tree", g("write-tree"), "-p", branch, "-m", `add ${path}`);
	g("update-ref", `refs/heads/${branch}`, commit);
	return commit;
}

/**
 * Whether the controller has parked `id` and its turn has settled. A post that lands before then
 * (while its swarm_wait is still on the way) is handed over in the same turn, not as a new wake.
 */
function parked(c: SwarmController, id: string): boolean {
	const m = c.snapshot().members.find((x) => x.id === id);
	return m?.state === "waiting" && m.activity.startsWith("parked") && m.wakes > 0;
}

function plan(): SwarmPlan {
	return {
		id: "t",
		goal: "test goal",
		model: MODEL,
		boardPath: ".pi/swarms/t/",
		members: [
			{ id: "coordinator", role: "coordinator", workspace: { kind: "session" }, brief: "coordinate" },
			{
				id: "worker-1",
				role: "worker",
				workspace: { kind: "worktree", branch: "swarm/worker-1" },
				brief: "Build reader.py",
			},
			{ id: "verifier", role: "verifier", workspace: { kind: "readonly" }, brief: "Verify worker-1" },
			{ id: "monitor", role: "monitor", workspace: { kind: "none" }, brief: "rules" },
		],
	};
}

function controller(
	cwd: string,
	policy: Partial<SwarmPolicy> = {},
	mentions: BoardEntry[] = [],
	onMention?: (e: BoardEntry[], o: { triggerTurn: boolean }) => void,
	coordinatorUsage?: () => Usage,
	extra: Partial<ConstructorParameters<typeof SwarmController>[0]> = {},
) {
	const c: SwarmController = track(
		approvedController({
			...extra,
			cwd,
			plan: extra.plan ?? plan(),
			policy: { ...DEFAULT_POLICY, ...policy },
			pi: { command: process.execPath, args: [CLI] },
			memberExtension: MEMBER_EXT,
			env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
			monitorIntervalMs: 60_000,
			coordinatorUsage,
			onCoordinatorMention: (e, o) => {
				mentions.push(...e);
				if (onMention) onMention(e, o);
				// No session here: without a custom handler, an admitted coordinator turn settles at once.
				else if (o.triggerTurn) setTimeout(() => c.setCoordinatorBusy(false), 0);
			},
		}),
	);
	return c;
}

// Every controller a test creates is stopped afterwards, even when an assertion fails first.
const live: SwarmController[] = [];
function track(c: SwarmController): SwarmController {
	live.push(c);
	return c;
}
afterEach(async () => {
	await Promise.allSettled(live.splice(0).map((c) => c.stop()));
});

beforeAll(async () => {
	stub = new StubModel(script);
	const url = await stub.start();
	home = mkdtempSync(join(tmpdir(), "swarm-home-"));
	second = new StubModel(script);
	const env = stubAgentEnv(home, url, await second.start());
	registry = new ModelRegistry(
		await ModelRuntime.create({
			modelsPath: join(env.PI_CODING_AGENT_DIR!, "models.json"),
			authPath: join(home, "auth.json"),
			modelsStorePath: join(home, "models-store.json"),
			allowModelNetwork: false,
		}),
	);
});
afterAll(async () => {
	await stub?.stop();
	await second?.stop();
});

describe("SwarmController with real Pi children", () => {
	it("refuses changed member, check and task definitions before workspaces", async () => {
		for (const edit of ["member", "check", "files", "dependsOn"]) {
			const c = controller(repo(), {}, [], undefined, undefined, {
				plan: {
					...plan(),
					tasks: [
						{ id: "T-1", description: "one" },
						{ id: "T-2", description: "two", files: ["a"], dependsOn: ["T-1"] },
					],
				},
			});
			if (edit === "member") c.plan.members[1]!.brief = "different";
			else if (edit === "check")
				c.plan.checks = [
					{ id: "extra", required: true, argv: ["true"], timeoutMs: 500, cwd: ".", result: "exit-code" },
				];
			else c.plan.tasks = [c.plan.tasks![0]!, { ...c.plan.tasks![1]!, [edit]: [] }];
			await expect(c.start()).rejects.toThrow(/approval/);
			expect(existsSync(join(c.runDir, "worktrees"))).toBe(false);
		}
	}, 30000);
	it("refuses a drifted physical destination and a missing member guard before HTTP", async () => {
		const before = stub.requests.length + second.requests.length;
		for (const missing of [false, true]) {
			const cwd = repo();
			const c = track(
				approvedController({
					cwd,
					plan: plan(),
					policy: DEFAULT_POLICY,
					pi: { command: process.execPath, args: [CLI] },
					memberExtension: missing ? join(cwd, "absent.ts") : MEMBER_EXT,
					env: stubAgentEnv(mkdtempSync(join(tmpdir(), "swarm-drift-")), missing ? stub.url : second.url),
				}),
			);
			await expect(c.start()).rejects.toThrow(/Could not start/);
		}
		expect(stub.requests.length + second.requests.length).toBe(before);
	}, 60000);
	it("admits a free wake behind a held worker and leaves the expensive post unread", async () => {
		const c = controller(repo(), {
			maxActiveTurns: 1,
			budgetUsd: 0.001,
			roleModels: { worker: alternate, verifier: { provider: "secondary", id: "free" } },
		});
		const n = second.requests.length;
		await c.start();
		await until(() => second.requests.length > n, 10000, "free verifier");
		expect(second.requests[n]).toMatchObject({ member: "verifier", model: "free" });
		expect(c.board.unreadFor("worker-1").length).toBeGreaterThan(0);
		expect(c.snapshot().members.find((m) => m.id === "worker-1")?.wakes).toBe(0);
	}, 30000);
	it("denies continuations once a physical request uses the remaining headroom", async () => {
		const before = stub.requests.length;
		const c = controller(repo(), { maxActiveTurns: 1, budgetUsd: 0.0052 });
		await c.start();
		await until(() => !!c.results, 15000, "budget stop");
		expect(stub.requests.length - before).toBe(1);
		expect(c.results?.totals.costUsd).toBeCloseTo(0.00025, 9);
	}, 30000);
	it("briefs, hands off on mentions, parks with no requests, and cleans up", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions);
		await c.start();
		try {
			expect(c.snapshot()).not.toHaveProperty("review");
			// worker-1 reads its brief and hands off to the verifier, which signs off to the coordinator.
			await until(() => mentions.length > 0, 20_000, "coordinator mention").catch((e) => {
				console.log(
					"DEBUG",
					JSON.stringify(
						{
							posts: c.board.entries,
							members: c.snapshot().members.map((m) => [m.id, m.state, m.activity, m.wakes]),
							reqs: stub.requests.map((r) => [r.member, r.turn, r.step]),
						},
						null,
						1,
					),
				);
				throw e;
			});
			expect(mentions[0]).toMatchObject({ from: "verifier", to: ["coordinator"] });
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 20_000, "park");
			const texts = c.board.entries.map((e) => `${e.from}:${e.kind}`);
			expect(texts).toEqual(
				expect.arrayContaining(["coordinator:brief", "worker-1:result", "verifier:message", "system:system"]),
			);

			// Parked members make no requests.
			const parked = stub.requests.length;
			await sleep(1500);
			expect(stub.requests.length).toBe(parked);

			// Unknown names and mentions inside code wake nobody.
			c.post({ text: "@ghost should not wake, nor `@worker-1` in code" });
			await sleep(1000);
			expect(stub.requests.length).toBe(parked);

			// A repeated mention gives one wake.
			const wakes = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.post({ text: "@worker-1 one more thing" });
			c.post({ text: "@worker-1 and another" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes > wakes, 20_000, "wake");
			await until(
				() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"),
				20_000,
				"park 2",
			);
			await sleep(500);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(wakes + 1);

			const w1 = c.snapshot().members.find((m) => m.id === "worker-1")!;
			expect(w1.usage.input).toBeGreaterThan(0);
			expect(w1.usage.costUsd).toBeGreaterThan(0);
		} finally {
			// Leave an edit in the worktree: cleanup must keep it.
			const wt = join(c.runDir, "worktrees", "worker-1");
			if (existsSync(wt)) writeFileSync(join(wt, "draft.py"), "x = 1\n");
			land(c, cwd);
			const results = (await c.finish("All done")) as RunResults;
			expect(results.outcome).toBe("done");
			expect(results?.worktrees.kept[0]?.reason).toMatch(/uncommitted/);
			expect(readFileSync(join(wt, "draft.py"), "utf8")).toBe("x = 1\n");
		}
		const saved = JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8"));
		expect(saved).toMatchObject({ outcome: "done", model: "Qwen/Qwen3.8-27B:wafer", pin: "wafer" });
		expect(saved.members["worker-1"].wakes).toBeGreaterThanOrEqual(2);
		expect(existsSync(join(c.runDir, "board.jsonl"))).toBe(true);
		expect(existsSync(join(c.runDir, "plan.json"))).toBe(true);
		expect(existsSync(join(c.runDir, "members.json"))).toBe(true);
		expect(
			c
				.snapshot()
				.members.filter((m) => m.role === "worker")
				.every((m) => m.state === "stopped"),
		).toBe(true);
	}, 120_000);

	it("a mention that races with parking is handed over instead of parked", async () => {
		const cwd = repo();
		const c = controller(cwd);
		let raced = false;
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) {
				// The coordinator posts after worker-1 read the board, just before it parks.
				c.post({ text: "@worker-1 late note: use little-endian" });
				raced = true;
				return { tool: "swarm_wait" };
			}
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => raced, 30_000, "race");
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 2), 20_000, "second park");
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 20_000, "park");
			await sleep(500);
			const handed = mine().find((r) => r.member === "worker-1" && r.step === 2)!;
			const toolText = JSON.stringify(handed.messages.at(-1));
			expect(toolText).toContain("not parked");
			expect(toolText).toContain("late note");
			// Handled inside the same turn: no second wake, nothing left unread.
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
			expect(c.board.unreadFor("worker-1")).toEqual([]);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a mention between read_board and post_message is not lost when the member parks", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "read_board" };
			if (r.step === 1) {
				// The verifier mentions worker-1 after its read; worker-1 posts its result without reading.
				c.board.postSync("verifier", { text: "@worker-1 also handle u64" });
				return { tool: "post_message", args: { text: "Reader done, @verifier" } };
			}
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 30_000, "second park");
			const handed = mine().find((r) => r.member === "worker-1" && r.step === 3)!;
			expect(JSON.stringify(handed.messages.at(-1))).toContain("also handle u64");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a read-only verifier cannot write files or change the user's checkout", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		let results: Awaited<ReturnType<typeof c.stop>> | undefined;
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.step === 0) return { tool: "write", args: { path: join(cwd, "hacked.txt"), content: "x" } };
			if (r.step === 1) return { tool: "bash", args: { command: "echo x > scratch.txt" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 2), 30_000, "verifier done");
			const after = mine().find((r) => r.member === "verifier" && r.step === 1)!;
			const writeResult = JSON.stringify(after.messages.at(-1));
			expect(writeResult).toMatch(/write/i);
			expect(writeResult).not.toMatch(/Successfully/);
			expect(existsSync(join(cwd, "hacked.txt"))).toBe(false);
			// bash runs in the scratch checkout, not the user's.
			expect(existsSync(join(cwd, "scratch.txt"))).toBe(false);
			expect(existsSync(join(c.runDir, "worktrees", "verifier", "scratch.txt"))).toBe(true);
			expect(execFileSync("git", ["status", "--porcelain"], { cwd }).toString()).toBe("");
		} finally {
			hook = undefined;
			// Shut down even when an assertion above fails, so no Pi child or socket outlives the test.
			results = await c.stop();
		}
		// The verifier's untracked file makes its scratch checkout dirty: teardown keeps it.
		expect(results?.worktrees.kept.map((k) => k.path)).toContain(join(c.runDir, "worktrees", "verifier"));
		expect(readFileSync(join(c.runDir, "worktrees", "verifier", "scratch.txt"), "utf8")).toBe("x\n");
	}, 90_000);

	// What Qwen3.5-9B members did in two recorded runs of the README example: a worker cd'd into
	// the user's checkout and switched it to a branch of its own, wrote temporary files in /tmp, and
	// the verifier checked out the team branch, which then refused the workers' pushes.
	it("members cannot move the user's checkout, write outside their folders or check out the team branch", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const outside = join(tmpdir(), `swarm-escape-${process.pid}-${Date.now()}.txt`);
		// A git command the guardrail cannot see (run by another program) still acts on the worker's own checkout.
		const hidden = `'${process.execPath}' -e 'process.chdir(process.argv[1]); require("child_process").execFileSync("git", ["checkout", "-q", "-b", "hidden-branch"])' '${cwd}'`;
		const worker = [
			`cd ${cwd} && git checkout -q -b temp-main`,
			`echo x > ${outside}`,
			hidden,
			`printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${c.branch}`,
		];
		hook = (r) => {
			if (r.member === "verifier")
				return r.turn === 0 && r.step === 0
					? { tool: "bash", args: { command: `git checkout ${c.branch}` } }
					: { tool: "swarm_wait" };
			if (r.member !== "worker-1") return undefined;
			const cmd = r.turn === 0 ? worker[r.step] : undefined;
			return cmd ? { tool: "bash", args: { command: cmd } } : { tool: "swarm_wait" };
		};
		const resultOf = (member: string, step: number) =>
			JSON.stringify(
				mine()
					.find((r) => r.member === member && r.turn === 0 && r.step === step + 1)
					?.messages.at(-1),
			);
		let results: RunResults | undefined;
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === worker.length), 60_000, "worker done");
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 1), 30_000, "verifier done");
			expect(resultOf("worker-1", 0)).toMatch(/Refused: cd .* leaves your workspace/);
			expect(resultOf("worker-1", 1)).toMatch(/Refused: writing to .* is outside/);
			expect(existsSync(outside)).toBe(false);
			expect(resultOf("verifier", 0)).toMatch(/Refused: git checkout .*Never check out/);
			// The worker's landing push went through: no checkout holds the team branch.
			expect(resultOf("worker-1", 3)).not.toMatch(/error|refused/i);
			const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
			expect(g(cwd, "show", `${c.branch}:reader.py`)).toBe("x = 1");
			// The hidden git command switched the worker's own checkout, not the user's.
			expect(g(join(c.runDir, "worktrees", "worker-1"), "symbolic-ref", "--short", "HEAD")).toBe("hidden-branch");
			expect(() => g(join(c.runDir, "worktrees", "verifier"), "symbolic-ref", "-q", "HEAD")).toThrow();
			expect(g(cwd, "symbolic-ref", "--short", "HEAD")).toBe("main");
			expect(g(cwd, "status", "--porcelain")).toBe("");
		} finally {
			hook = undefined;
			results = await c.stop();
		}
		// The user's checkout did not move. The hidden command's branch is in the repository the
		// worktrees share, outside the run's namespace, so the end-of-run check names it.
		expect(results?.checkout?.changes).toEqual(["branches, tags or the stash changed: hidden-branch (new)"]);
	}, 120_000);

	// A real Qwen3.5-9B run: the verifier tried the team branch as a folder, new branches and a
	// remote to reach the landed work, never signed off on it, and swarm_finish was refused.
	it("moves the verifier's detached checkout to the team branch's latest commit each time it is woken", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const wakeOf = (turn: number) =>
			JSON.stringify(mine().find((r) => r.member === "verifier" && r.turn === turn && r.step === 0)?.messages);
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			const base = g(cwd, "rev-parse", c.branch);
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 0), 30_000, "verifier's first turn");
			expect(wakeOf(0)).toContain(`Your checkout is now at ${base.slice(0, 7)}, the latest commit of`);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			// A worker lands test_case.py; the verifier changed a tracked file and left files of its own,
			// one of them at the path the landed commit now tracks.
			const landed = landFile(cwd, c.branch, "test_case.py", "landed test\n");
			writeFileSync(join(vwt, "README.md"), "verifier's edit\n");
			writeFileSync(join(vwt, "my_case.py"), "x\n");
			writeFileSync(join(vwt, "test_case.py"), "verifier's case\n");
			c.board.postSync("worker-1", { text: `Landed ${landed.slice(0, 7)}, @verifier please check` });
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 1), 30_000, "verifier woken");
			expect(wakeOf(1)).toContain(
				`Your checkout is now at ${landed.slice(0, 7)}, the latest commit of \`${c.branch}\`. Run the committed tests there as they are, and the program on a real input; a sign-off must name ${landed.slice(0, 7)}.`,
			);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(landed);
			expect(() => g(vwt, "symbolic-ref", "-q", "HEAD")).toThrow();
			expect(readFileSync(join(vwt, "README.md"), "utf8")).toBe("hi\n");
			expect(readFileSync(join(vwt, "my_case.py"), "utf8")).toBe("x\n");
			expect(readFileSync(join(vwt, "test_case.py"), "utf8")).toBe("landed test\n");
			// What the forced checkout would have destroyed is in the verifier's scratch folder, and the
			// wake message says where.
			// In a fresh folder of the controller's, under the run's kept/, not in the verifier's scratch.
			const [name, ...more] = readdirSync(join(c.runDir, "kept", "verifier"));
			expect(more).toEqual([]);
			expect(name).toMatch(/^wake-2-/);
			const kept = join(c.runDir, "kept", "verifier", name!);
			expect(readFileSync(join(kept, "README.md"), "utf8")).toBe("verifier's edit\n");
			expect(readFileSync(join(kept, "test_case.py"), "utf8")).toBe("verifier's case\n");
			expect(existsSync(join(kept, "my_case.py"))).toBe(false);
			expect(wakeOf(1)).toContain(`were put in ${kept}: test_case.py, README.md.`);
			// Workers' wakes say nothing of it.
			expect(
				JSON.stringify(
					mine()
						.filter((r) => r.member === "worker-1" && r.step === 0)
						.map((r) => r.messages),
				),
			).not.toContain("Your checkout is now at");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("tells the verifier and the board when its checkout could not follow the team branch", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const wakeOf = (turn: number) =>
			JSON.stringify(mine().find((r) => r.member === "verifier" && r.turn === turn && r.step === 0)?.messages);
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			const base = g(vwt, "rev-parse", "HEAD");
			const landed = landFile(cwd, c.branch, "test_case.py", "landed test\n");
			// Something holds the verifier's index: git cannot check out there.
			writeFileSync(join(g(vwt, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
			c.board.postSync("worker-1", { text: `Landed ${landed.slice(0, 7)}, @verifier please check` });
			await until(() => mine().some((r) => r.member === "verifier" && r.turn === 1), 30_000, "verifier woken");
			expect(g(vwt, "rev-parse", "HEAD")).toBe(base);
			expect(wakeOf(1)).toContain(
				`Your checkout could not be moved to ${landed.slice(0, 7)}, the latest commit of \`${c.branch}\``,
			);
			expect(wakeOf(1)).toContain(`it is still at ${base.slice(0, 7)}. Run git checkout --detach ${c.branch} there`);
			const last = mine()
				.find((r) => r.member === "verifier" && r.turn === 1 && r.step === 0)!
				.messages.at(-1);
			expect(JSON.stringify(last)).not.toContain("Your checkout is now at");
			expect(
				c.board.entries.some(
					(e) =>
						e.kind === "system" &&
						e.text.startsWith(`@verifier's checkout could not follow \`${c.branch}\` to ${landed.slice(0, 7)}: `),
				),
			).toBe(true);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a handoff the verifier gets through swarm_wait mid-turn moves its checkout; a sign-off counts for the commit it was made at", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const resultAt = (step: number) =>
			JSON.stringify(
				mine()
					.find((r) => r.member === "verifier" && r.turn === 0 && r.step === step)
					?.messages.at(-1),
			);
		let b = "";
		let d = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier" || r.turn !== 0) return undefined;
			switch (r.step) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// worker-1 lands B and hands it off while the verifier is still in its first turn.
					b = landFile(cwd, c.branch, "b.py", "b\n");
					c.board.postSync("worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
					return { tool: "swarm_wait" };
				case 2:
					// It runs something at B, then signs off on B.
					return { tool: "bash", args: { command: "cat b.py" } };
				case 3:
					return {
						tool: "post_message",
						args: { text: `Checked ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				case 4:
					// D lands; the verifier reads about it but its checkout stays at B.
					d = landFile(cwd, c.branch, "d.py", "d\n");
					c.board.postSync("worker-1", { text: `@coordinator landed ${d.slice(0, 7)} too` });
					return { tool: "read_board" };
				case 5:
					return {
						tool: "post_message",
						args: { text: `Checked ${d.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => mine().some((r) => r.member === "verifier" && r.step === 6), 30_000, "verifier's last step");
			// The same-turn handoff moved the checkout to B and said so.
			expect(resultAt(2)).toContain("not parked");
			expect(resultAt(2)).toContain(`Your checkout is now at ${b.slice(0, 7)}, the latest commit of`);
			expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(1);
			// Its sign-off was made at the team head, after a command ran there: nothing to add.
			expect(resultAt(4)).not.toContain("does not count");
			// Reading about D mid-turn says the checkout is behind; a sign-off naming D from B does not count.
			expect(resultAt(5)).toContain(`Your checkout is at ${b.slice(0, 7)}, not at ${d.slice(0, 7)}`);
			expect(resultAt(6)).toContain(`so this sign-off does not count for ${d.slice(0, 7)}`);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(b);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain(
				`was posted with its checkout at ${b.slice(0, 7)}, so it covers that commit, not ${d.slice(0, 7)}`,
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("a refresh never runs during the verifier's other calls, and a sign-off is credited only to a commit it tested", async () => {
		// From review: with Pi running a batch's calls together, swarm_wait moved the checkout to B
		// while a bash in the same batch was testing A, the bash then read B's HEAD, and a sign-off on B
		// passed although B's test fails.
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		const vwt = join(c.runDir, "worktrees", "verifier");
		const g = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
		const test = "sh test.sh && echo TEST-PASSED || echo TEST-FAILED; sleep 1; echo HEAD=$(git rev-parse HEAD)";
		let a = "";
		let b = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.turn === 0) return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.turn !== 1) return { tool: "swarm_wait" };
			switch (r.round) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// B, whose test fails, lands and is handed off; in one batch the verifier tests A and waits.
					b = landFile(cwd, c.branch, "test.sh", "exit 1\n");
					c.board.postSync("worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
					return { batch: [{ tool: "bash", args: { command: test } }, { tool: "swarm_wait" }] };
				case 2:
					return {
						tool: "post_message",
						args: { text: `Tests pass on ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			// A, whose test passes, lands; the verifier is woken at A.
			a = landFile(cwd, c.branch, "test.sh", "exit 0\n");
			c.board.postSync("worker-1", { text: `Landed ${a.slice(0, 7)}, @verifier please check` });
			const verifier = (round: number) =>
				mine().find((r) => r.member === "verifier" && r.turn === 1 && r.round === round);
			await until(() => verifier(3) !== undefined, 30_000, "the verifier's sign-off");
			const batch = JSON.stringify(verifier(2)?.messages.slice(-2));
			// The bash ran to its end at A: its test passed there and it read A's HEAD, not B's.
			expect(batch).toContain("TEST-PASSED");
			expect(batch).toContain(`HEAD=${a}`);
			expect(batch).not.toContain(`HEAD=${b}`);
			// Then swarm_wait moved the checkout to B, and said so.
			expect(batch).toContain(`Your checkout is now at ${b.slice(0, 7)}`);
			expect(g(vwt, "rev-parse", "HEAD")).toBe(b);
			// Signing off on B without running anything there is not credited, and the verifier is told.
			expect(JSON.stringify(verifier(3)?.messages.at(-1))).toContain(
				`Your checkout moved to ${b.slice(0, 7)} after your last command ran`,
			);
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain(
				`none of its commands ran there after its checkout moved to it, so ${b.slice(0, 7)} was not tested`,
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("legacy baseline: failed test then git status and confident sign-off still finishes done", async () => {
		const cwd = repo();
		const c = controller(cwd);
		let head = "";
		const transcript: string[] = [];
		hook = (r) => {
			if (r.step === 0) return { tool: "read_board" };
			if (r.member !== "verifier" || !head) return { tool: "swarm_wait" };
			transcript.push(JSON.stringify(r.messages.at(-1)));
			if (r.step === 1) return { tool: "bash", args: { command: "sh test.sh" } };
			if (r.step === 2) return { tool: "bash", args: { command: "git status" } };
			if (r.step === 3)
				return { tool: "post_message", args: { kind: "result", text: `@coordinator tests passed on ${head}` } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"));
			head = landFile(cwd, c.branch, "test.sh", "echo DELIBERATE_FAILURE; exit 1\n");
			c.board.postSync("worker-1", { text: "@verifier please check" });
			await until(() => transcript.length >= 4 && parked(c, "verifier"));
			expect(transcript[1]).toContain("DELIBERATE_FAILURE");
			expect(transcript[2]).toContain("working tree clean");
			expect(await c.finish("Confident sign-off")).toMatchObject({ outcome: "done" });
		} finally {
			hook = undefined;
		}
	}, 90_000);

	it("a verifier with a worktree of its own signs off on the head it tested there, and the run finishes", async () => {
		const cwd = repo();
		const p = plan();
		p.members = p.members.map((m) =>
			m.id === "verifier" ? { ...m, workspace: { kind: "worktree", branch: "swarm/verifier" } } : m,
		);
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: p });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		let b = "";
		hook = (r) => {
			if (r.member === "worker-1") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			if (r.member !== "verifier") return undefined;
			if (r.turn !== 1) return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			switch (r.round) {
				case 0:
					return { tool: "read_board" };
				case 1:
					// Bring its own branch up to the team head, and run the test there.
					return {
						tool: "bash",
						args: {
							command:
								'git merge -q --ff-only "$PI_SWARM_TEAM_BRANCH" && sh test.sh && echo B_TEST_PASS; echo HEAD=$(git rev-parse HEAD)',
						},
					};
				case 2:
					return {
						tool: "post_message",
						args: { text: `Tests pass on ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" },
					};
				default:
					return { tool: "swarm_wait" };
			}
		};
		try {
			await c.start();
			await until(() => parked(c, "verifier"), 30_000, "verifier parked");
			b = landFile(cwd, c.branch, "test.sh", "exit 0\n");
			c.board.postSync("worker-1", { text: `Landed ${b.slice(0, 7)}, @verifier please check` });
			const verifier = (round: number) =>
				mine().find((r) => r.member === "verifier" && r.turn === 1 && r.round === round);
			await until(() => verifier(3) !== undefined, 30_000, "the verifier's sign-off");
			const ran = JSON.stringify(verifier(2)?.messages.at(-1));
			expect(ran).toContain("B_TEST_PASS");
			expect(ran).toContain(`HEAD=${b}`);
			expect(JSON.stringify(verifier(3)?.messages.at(-1))).not.toContain("does not count");
			await until(() => parked(c, "verifier"), 30_000, "verifier parked again");
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("warns at the end of a run when the user's checkout changed", async () => {
		const cwd = repo();
		const c = controller(cwd);
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		const head = g("rev-parse", "HEAD");
		await c.start();
		// Whatever moved it (a command the guardrail could not see, the coordinator or the user), it is reported.
		g("checkout", "-q", "-b", "temp-main");
		writeFileSync(join(cwd, "test_wordcount.py"), "x\n");
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual([
			"HEAD moved from branch main to branch temp-main",
			"new or changed: test_wordcount.py",
		]);
		expect(results.checkout?.before).toMatchObject({ branch: "main", head, status: "", files: {} });
		const warning = c.board.entries.at(-1)!;
		expect(warning.kind).toBe("system");
		expect(warning.text).toMatch(
			/^⚠ Your checkout at .* changed during the run: HEAD moved from branch main to branch temp-main; new or changed: test_wordcount.py\. .*git switch main/,
		);
	}, 90_000);

	it("sees further edits to files that were already uncommitted, staging, and config and branch changes", async () => {
		const cwd = repo();
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		// The user starts the run with work in progress: an edited file, a staged one and an untracked one.
		const tracked = g("ls-files").split("\n")[0]!;
		writeFileSync(join(cwd, tracked), "user's edit\n");
		writeFileSync(join(cwd, "notes.txt"), "user's notes\n");
		writeFileSync(join(cwd, "staged.txt"), "one\n");
		g("add", "staged.txt");
		g("branch", "side");
		const c = controller(cwd);
		await c.start();
		writeFileSync(join(cwd, tracked), "overwritten\n");
		writeFileSync(join(cwd, "notes.txt"), "overwritten\n");
		g("remote", "add", "main", "../elsewhere.git");
		g("update-ref", "refs/heads/side", g("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "on side"));
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual([
			`changed again (it was already uncommitted): ${[tracked, "notes.txt"].sort().join(", ")}`,
			"the repository's config (.git/config) changed: check it with git config --list --local",
			expect.stringMatching(/^branches, tags or the stash changed: side \(\w{7} to \w{7}\)$/),
		]);
		// The run's own branches are not the user's: they are not reported.
		expect(results.checkout?.changes.join(" ")).not.toContain("swarm/");
	}, 90_000);

	it("sees a staged file staged again with new contents", async () => {
		const cwd = repo();
		const g = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
		writeFileSync(join(cwd, "staged.txt"), "one\n");
		g("add", "staged.txt");
		const c = controller(cwd);
		await c.start();
		writeFileSync(join(cwd, "staged.txt"), "two\n");
		g("add", "staged.txt");
		const results = await c.stop();
		expect(results.checkout?.changes).toEqual(["changed again (it was already uncommitted): staged.txt"]);
	}, 90_000);

	describe("scheduled dispatch", () => {
		afterEach(() => {
			hook = undefined;
			vi.restoreAllMocks();
		});
		function scheduled(owners: string[], deps: number[][] = []): SwarmPlan {
			const p = plan();
			p.scheduling = true;
			p.noGit = true;
			p.members = p.members.filter((m) => m.role !== "worker");
			p.members.find((m) => m.role === "verifier")!.workspace = { kind: "folder" };
			for (const id of [...new Set(owners)].reverse())
				if (!p.members.some((m) => m.id === id))
					p.members.push({ id, role: "worker", brief: `Build ${id} with @verifier`, workspace: { kind: "folder" } });
			p.tasks = owners.map((owner, i) => ({
				id: `T-${i + 1}`,
				description: owner,
				owner,
				dependsOn: deps[i]?.map((j) => `T-${j}`),
			}));
			return p;
		}
		const root = () => mkdtempSync(join(tmpdir(), "scheduler-"));
		const starts = () => {
			const from = stub.requests.length;
			return () =>
				stub.requests
					.slice(from)
					.filter((r) => !r.step)
					.map((r) => r.member);
		};
		const actions = (id: string, contributions?: string[]) => [
			{ tool: "claim_task", args: { id, expectedVersion: 1 } },
			{ tool: "update_task", args: { id, action: "start", expectedVersion: 2 } },
			{ tool: "complete_task", args: { id, note: "ready", expectedVersion: 3, contributions } },
		];
		it("scheduled release mid-turn survives parking without a read and a replacement", async () => {
			const p = scheduled(["api", "web", "web", "verifier"], [[], [], [1], [3]]);
			const c = controller(root(), { maxActiveTurns: 3 }, [], undefined, undefined, { plan: p });
			let release!: () => void;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			const seen = starts();
			hook = (r) =>
				r.member === "api"
					? { ...(actions("T-1")[r.step] ?? { tool: "swarm_wait" }), waitFor: barrier }
					: { tool: "swarm_wait", delayMs: r.member === "web" && !r.turn ? 500 : 0 };
			try {
				await c.start();
				await until(() => seen().includes("web"));
				release();
				await until(() => seen().filter((x) => x === "web").length === 2 && parked(c, "web"));
				expect(stub.requests.at(-1)?.lastUser).toContain("T-3");
				await c.stopMember("web");
				expect(c.snapshot().tasks?.rows[1]?.ownerAvailable).toBe(false);
				await c.replace("web");
				await until(() => seen().filter((x) => x === "web").length === 3 && parked(c, "web"));
				expect(seen().filter((x) => x === "web")).toHaveLength(3);
			} finally {
				release();
			}
		}, 60000);
		it("scheduled withdrawal prunes a queued release and failed saves never dispatch", async () => {
			const p = scheduled(["coordinator", "web", "verifier"], [[], [1], [2]]);
			const c = controller(root(), { maxActiveTurns: 1 }, [], undefined, undefined, { plan: p });
			hook = () => ({ tool: "swarm_wait" });
			const seen = starts();
			c.setCoordinatorBusy(true);
			await c.start();
			const id = "T-1";
			await c.task({ op: "claim_task", id, expectedVersion: 1 });
			await c.task({ op: "update_task", id, action: "start", expectedVersion: 2 });
			const req = { op: "complete_task", id, note: "design", expectedVersion: 3 } as const;
			const file = join(c.runDir, "tasks.json");
			renameSync(file, `${file}.save`);
			mkdirSync(file);
			await expect(c.task(req)).rejects.toThrow();
			expect(c.snapshot().tasks?.rows[1]?.waitingOn).toHaveLength(1);
			rmSync(file, { recursive: true });
			renameSync(`${file}.save`, file);
			vi.spyOn(c.board, "postSync").mockImplementationOnce(() => {
				throw new Error("offline");
			});
			expect((await c.task(req)).data).toMatchObject({ warning: expect.stringMatching(/notification failed/) });
			expect(c.snapshot().tasks?.rows[1]?.waitingOn).toEqual([]);
			await c.task({ op: "update_task", id, action: "reopen", expectedVersion: 4, note: "revise" });
			c.setCoordinatorBusy(false);
			await sleep(350);
			expect(seen()).toEqual([]);
		}, 60000);
		it("scheduled folder and Git rechecks use local inputs and invalidate one live attempt per feed event", async () => {
			const p = scheduled(["api", "web", "verifier"], [[], [1], [2]]);
			const edge = { id: "T-1", contract: "sum returns five", checkIds: ["probe"] };
			p.tasks = p.tasks!.map((t) => (t.id === "T-3" ? { ...t, softDependsOn: [edge] } : t));
			p.checks = [
				{
					id: "probe",
					required: true,
					result: "exit-code",
					argv: ["node", "-e", "setTimeout(()=>{},500)"],
					cwd: ".",
					timeoutMs: 10000,
				},
			];
			const c = controller(root(), { maxActiveTurns: 1 }, [], undefined, undefined, { plan: p });
			const seen = starts();
			const internal = c as unknown as { provider: CandidateProvider; verification: Verification };
			let release!: () => void;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			const from = stub.requests.length;
			hook = (r) => {
				if (r.member === "verifier") {
					if (!r.step) return { tool: "run_verification_check", args: { checkId: "probe" } };
					if (r.turn === 1 && r.step === 1) {
						const receipt = JSON.parse(String(r.messages.at(-1)?.content));
						return {
							tool: "submit_verification",
							args: {
								revision: receipt.revision.token,
								attemptIds: [receipt.attemptId],
								verdict: "sufficient",
								note: "sum matched",
							},
						};
					}
					return { tool: "swarm_wait" };
				}
				if (r.member === "api") {
					if (!r.step) writeFileSync(join(c.runDir, "folders", "api", "a"), "api");
					return actions("T-1", ["a"])[r.step] ?? { tool: "swarm_wait" };
				}
				if (!r.step) return { tool: "list_tasks", waitFor: barrier };
				if (r.step === 1) writeFileSync(join(c.runDir, "folders", "web", "b"), "tests");
				return actions("T-2", ["b"])[r.step - 1] ?? { tool: "swarm_wait" };
			};
			try {
				await c.start();
				await until(() => seen().includes("web"));
				expect(c.snapshot().tasks?.rows[0]?.submission?.contributions?.[0]?.status).toBe("draft");
				await expect(internal.provider.ready()).rejects.toThrow(/empty/);
				release();
				const v = internal.verification;
				await until(() => v.latest("probe")?.stage === "check");
				const feed = {
					contractChangesSince: (seq: number) =>
						seq ? [] : [{ sequence: 1, revision: 2, contractId: "K-1", affectedTaskIds: ["T-1", "T-3"] }],
					activeContract: () => ({ revision: 2, taskIds: ["T-1", "T-3"] }),
				};
				const version = v.version;
				c.onContractCommit(feed);
				c.onContractCommit(feed);
				expect(v.version).toBe(version + 1);
				await until(() => v.get("E-2")?.eligible === true && parked(c, "verifier"));
				expect(v.get("E-1")).toMatchObject({ status: "passed", eligible: false, stale: true });
				expect(seen()).toEqual(["api", "web", "verifier", "verifier"]);
				const prompts = stub.requests.slice(from).filter((r) => r.member === "verifier" && !r.step);
				expect(prompts[0]?.lastUser).toMatch(/T-1.*sum returns five.*ready/);
				expect(prompts[1]?.lastUser).toContain("K-1 r2");
				const result = await c.stop();
				expect(result.verification?.judgment?.current).toBe(true);
				expect(result.completion?.gaps.filter((g) => g.source === "verification")).toEqual([]);
			} finally {
				release();
			}
		}, 60000);
		it("scheduled worker gets the real handoff and projection retries never wait on verifier closure", async () => {
			const p = scheduled(["tests", "api", "verifier", "api"], [[], [], [1, 2], [3]]);
			const edge = { id: "T-2", contract: "use sample 5", checkIds: ["probe"] };
			p.tasks = p.tasks!.map((t) => (t.id === "T-1" ? { ...t, softDependsOn: [edge], criteria: ["AC-1"] } : t));
			p.checks = [
				{
					id: "probe",
					required: true,
					result: "exit-code",
					argv: ["node", "-e", "console.log(5)"],
					cwd: ".",
					timeoutMs: 10000,
				},
			];
			p.criteria = [
				{
					id: "AC-1",
					owner: "tests",
					expected: "five",
					mandatory: true,
					verification: { procedure: "output", checkIds: ["probe"] },
				},
			];
			const c = controller(root(), { maxActiveTurns: 1 }, [], undefined, undefined, { plan: p, finishGraceMs: 0 });
			const seen = starts(),
				from = stub.requests.length;
			const internal = c as unknown as { verification: Verification };
			hook = (r) => {
				if (r.member === "verifier") {
					if (!r.step) return { tool: "run_verification_check", args: { checkId: "probe" } };
					if (r.step === 1) {
						const receipt = JSON.parse(String(r.messages.at(-1)?.content));
						return {
							tool: "report_acceptance",
							args: {
								criterionId: "AC-1",
								expectedCriterionRevision: 1,
								kind: "verified",
								revision: receipt.revision.token,
								attemptIds: [receipt.attemptId],
								note: "observed five",
							},
						};
					}
					return { tool: "swarm_wait" };
				}
				if (r.member === "tests" && !r.turn)
					return r.step ? { tool: "swarm_wait" } : { tool: "list_tasks", args: { owner: "mine" } };
				if (!r.step) writeFileSync(join(c.runDir, "folders", r.member, r.member), "5");
				return actions(r.member === "tests" ? "T-1" : "T-2", [r.member])[r.step] ?? { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => parked(c, "verifier") && c.snapshot().tasks?.rows[0]?.state === "verified");
			expect(seen()).toEqual(["tests", "api", "tests", "verifier"]);
			const requests = stub.requests.slice(from);
			expect(requests[0]?.lastUser).toMatch(/T-2.*use sample 5.*waiting for real input/);
			expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain("use sample 5");
			expect(requests.find((r) => r.member === "tests" && r.turn === 1)?.lastUser).toMatch(/T-2.*use sample 5.*ready/);
			const feed = {
				contractChangesSince: (seq: number) =>
					seq ? [] : [{ sequence: 1, revision: 1, contractId: "K-2", affectedTaskIds: ["T-2", "T-1"] }],
				activeContract: () => ({ revision: 1, taskIds: ["T-2", "T-1"] }),
			};
			const v = internal.verification;
			const before = v.version;
			const path = join(c.runDir, "tasks.json");
			renameSync(path, `${path}.saved`);
			mkdirSync(path);
			try {
				c.onContractCommit(feed);
				expect(c.snapshot().tasks?.gap).toBe(true);
				expect(v.latest("probe")?.stale).toBe(true);
				expect(seen()).toHaveLength(4);
			} finally {
				rmSync(path, { recursive: true });
				renameSync(`${path}.saved`, path);
			}
			c.onContractCommit(feed);
			expect(v.version).toBe(before + 1);
			expect(c.snapshot().tasks?.gap).toBe(false);
			await until(() => parked(c, "verifier") && v.latest("probe")?.attemptId === "E-2");
			expect(seen()).toEqual(["tests", "api", "tests", "verifier", "verifier"]);
			expect(c.snapshot().tasks?.rows[0]?.state).toBe("verified");
		}, 60000);
		it("scheduled diamond wakes the right workers once", async () => {
			const p = scheduled(["api", "web", "cli", "verifier"], [[], [1], [1], [2, 3]]);
			const c = controller(root(), { maxActiveTurns: 1, board: { wake: ["channel"] } }, [], undefined, undefined, {
				plan: p,
			});
			const seen = starts();
			let release!: () => void;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			hook = (r) => {
				const id = p.tasks!.find((t) => t.owner === r.member)!.id;
				return {
					...(actions(id)[r.step] ?? { tool: "swarm_wait" }),
					waitFor: r.member === "api" && !r.step ? barrier : undefined,
				};
			};
			try {
				await c.start();
				await until(() => seen().length > 0);
				expect(seen()).toEqual(["api"]);
				release();
				await until(() => parked(c, "verifier"));
				expect(seen()).toEqual(["api", "web", "cli", "verifier"]);
				c.setCoordinatorBusy(true);
				const rows = c.snapshot().tasks;
				for (let i = 0; i < 3; i++) {
					await c.task({ op: "list_tasks" });
					expect(c.snapshot().tasks).toEqual(rows);
				}
				expect(seen()).toEqual(["api", "web", "cli", "verifier"]);
			} finally {
				release();
			}
		}, 60000);
		it("scheduled priority applies to real admissions", async () => {
			const p = scheduled(
				["unrelated", "a", "b", "c", "verifier", "verifier", "verifier"],
				[[], [], [], [], [2], [3], [4]],
			);
			let spend = 0;
			const c = controller(
				root(),
				{ maxActiveTurns: 1, budgetUsd: 1 },
				[],
				undefined,
				() => ({ ...ZERO_USAGE, costUsd: spend }),
				{ plan: p },
			);
			const seen = starts();
			hook = () => {
				if (seen().length === 3) spend = 2;
				return { tool: "swarm_wait" };
			};
			c.setCoordinatorBusy(true);
			await c.start();
			const scheduler = c as unknown as {
				queue: string[];
				chooseScheduledWake(ids: string[]): string;
				bypasses: Map<string, number>;
			};
			const queued = scheduler.queue.slice();
			expect(scheduler.chooseScheduledWake(["unrelated", "b"])).toBe("b");
			expect(scheduler.queue).toEqual(queued);
			expect(scheduler.bypasses.size).toBe(0);
			c.setCoordinatorBusy(false);
			await until(() => seen().length === 3);
			expect(seen()).toEqual(["a", "b", "unrelated"]);
			c.runMonitor();
			await c.stop();
			expect(seen()).toHaveLength(3);
		}, 60000);
		it("scheduled release survives parking and handoff", async () => {
			const p = scheduled(["old", "new", "new", "verifier"], [[], [1], [], [2]]);
			const c = controller(root(), { maxActiveTurns: 1 }, [], undefined, undefined, { plan: p });
			const seen = starts();
			const held = new Set<string>();
			const hold = vi.spyOn(c, "holdTaskForCorrection");
			hold.mockImplementation((id) => held.has(id));
			hook = () => ({ tool: "swarm_wait" });
			try {
				c.setCoordinatorBusy(true);
				await c.start();
				held.add("T-1");
				await c.task({ op: "handoff_task", id: "T-1", expectedVersion: 1, to: "new", note: "take over" });
				c.setCoordinatorBusy(false);
				await until(() => parked(c, "new"));
				expect(seen()).toEqual(["new"]);
				expect(stub.requests.at(-1)?.lastUser).toMatch(/T-3/);
				c.post({ text: "@old can you advise?" });
				await until(() => parked(c, "old"));
				expect(seen()).toEqual(["new", "old"]);
			} finally {
				hold.mockRestore();
			}
		}, 60000);
		it("scheduled holds are rechecked before admission without suppressing ordinary mentions", async () => {
			const p = scheduled(["api", "web", "verifier"], [[], [1], [2]]);
			const c = controller(root(), { maxActiveTurns: 1 }, [], undefined, undefined, { plan: p });
			const seen = starts();
			const hold = vi.spyOn(c, "holdTaskForCorrection");
			hook = (r) => (r.member === "web" ? (actions("T-2")[r.step] ?? { tool: "swarm_wait" }) : { tool: "swarm_wait" });
			try {
				c.setCoordinatorBusy(true);
				await c.start();
				hold.mockImplementation((id) => id === "T-1");
				c.post({ text: "@web question" });
				c.setCoordinatorBusy(false);
				await until(() => parked(c, "web"));
				expect(seen()).toEqual(["web"]);
				expect(c.snapshot().tasks?.rows[1]?.state).toBe("claimed");
				expect(JSON.stringify(stub.requests.at(-1)?.messages)).toContain("Blocked by T-1");
			} finally {
				hold.mockRestore();
			}
		}, 60000);
	});
	it("a coordinator already mid-turn holds its slot before members start", async () => {
		const cwd = repo();
		const c = controller(cwd, { maxActiveTurns: 1 });
		const from = stub.requests.length;
		c.setCoordinatorBusy(true);
		try {
			await c.start();
			await sleep(1500);
			expect(stub.requests.length).toBe(from);
			expect(c.snapshot().members.every((m) => m.wakes === 0)).toBe(true);
			c.setCoordinatorBusy(false);
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes === 1, 20_000, "wake");
		} finally {
			await c.stop();
		}
	}, 60_000);

	it("coordinator wakes wait for a free turn and respect the budget", async () => {
		// Budget: a mention of the coordinator is held like any other wake.
		const held: BoardEntry[] = [];
		const b = controller(repo(), { budgetUsd: 0.000001 }, held);
		await b.start();
		b.board.postSync("worker-1", { text: "@coordinator a question" });
		await sleep(300);
		expect(held).toEqual([]);
		expect(b.board.entries.some((e) => e.text.startsWith("budget:"))).toBe(true);
		// Nor do posts that arrive while the coordinator is mid-turn, once that turn ends.
		b.setCoordinatorBusy(true);
		b.board.postSync("verifier", { text: "@coordinator another" });
		b.setCoordinatorBusy(false);
		await sleep(300);
		expect(held).toEqual([]);
		await b.stop();

		// Turn limit: with one turn allowed, the coordinator is woken only when no member runs,
		// and its reserved slot holds member wakes until its turn settles.
		const seen: { trigger: boolean; busyChildren: number }[] = [];
		let c: SwarmController | undefined;
		c = controller(repo(), { maxActiveTurns: 1 }, [], (_e, o) => {
			const busy = c!
				.snapshot()
				.members.filter((m) => m.role !== "coordinator" && (m.state === "working" || m.state === "tool"));
			seen.push({ trigger: o.triggerTurn, busyChildren: busy.length });
		});
		hook = (r) => {
			if (r.member === "worker-1" && r.step === 0 && r.turn === 0) return { tool: "read_board", delayMs: 1500 };
			return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(
				() => c!.snapshot().members.find((m) => m.id === "worker-1")!.state === "working",
				20_000,
				"w1 working",
			);
			c.board.postSync("worker-1", { text: "@coordinator quick question" });
			await sleep(300);
			expect(seen).toEqual([]);
			await until(() => seen.length > 0, 30_000, "coordinator wake");
			expect(seen[0]).toEqual({ trigger: true, busyChildren: 0 });
			const wakes = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.board.postSync("verifier", { text: "@worker-1 one more" });
			await sleep(1000);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(wakes);
			c.setCoordinatorBusy(false);
			await until(() => c!.snapshot().members.find((m) => m.id === "worker-1")!.wakes === wakes + 1, 20_000, "rewake");
			// Posts that arrive while the coordinator is mid-turn wait for the turn to end, then are
			// admitted like any wake: with one slot, a member queued behind them waits too.
			await until(
				() => c!.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"),
				20_000,
				"idle",
			);
			const n = seen.length;
			c.setCoordinatorBusy(true);
			c.board.postSync("verifier", { text: "@coordinator fyi" });
			c.board.postSync("verifier", { text: "@worker-1 and another" });
			await sleep(1000);
			expect(seen.length).toBe(n);
			const before = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
			c.setCoordinatorBusy(false);
			expect(seen.slice(n)).toEqual([{ trigger: true, busyChildren: 0 }]);
			await sleep(1000);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(before);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 120_000);

	describe("the coordinator's usage after the run ends", () => {
		const session = { costUsd: 0 };
		const usage = (): Usage => ({ ...ZERO_USAGE, costUsd: session.costUsd });
		const recorded = (c: SwarmController) =>
			JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8")).members.coordinator.costUsd;

		it("ended with the coordinator idle: later chat changes nothing", async () => {
			session.costUsd = 0.25;
			const c = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, usage);
			await c.start();
			await c.stop("Time limit reached");
			expect(recorded(c)).toBe(0.25);
			// An unrelated turn afterwards grows the session and reports its responses.
			c.setCoordinatorBusy(true);
			session.costUsd = 1.15;
			c.recordCoordinatorUsage({ ...ZERO_USAGE, input: 900, costUsd: 0.9 });
			c.setCoordinatorBusy(false);
			expect(recorded(c)).toBe(0.25);
			expect(c.results!.members.coordinator!.costUsd).toBe(0.25);
			expect(c.spent()).toBe(0.25);
		}, 60_000);

		it("ended mid-turn: that turn counts until it settles, nothing after", async () => {
			session.costUsd = 0.25;
			const c = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, usage);
			await c.start();
			c.setCoordinatorBusy(true);
			await c.stop("Time limit reached");
			session.costUsd = 0.5;
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 0.25 });
			expect(recorded(c)).toBe(0.5);
			c.setCoordinatorBusy(false);
			session.costUsd = 1.4;
			c.setCoordinatorBusy(true);
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 0.9 });
			expect(recorded(c)).toBe(0.5);
		}, 60_000);
	});

	it("removes clean worktrees on stop and keeps the branch", async () => {
		const cwd = repo();
		const c = controller(cwd, { budgetUsd: 0.000001 });
		await c.start();
		// The budget is too small for any turn: wakes are held and a notice is posted.
		await until(() => c.board.entries.some((e) => e.text.startsWith("budget:")), 10_000, "budget notice");
		expect(c.snapshot().members.every((m) => m.wakes === 0)).toBe(true);
		const results = await c.stop();
		expect(results.outcome).toBe("stopped");
		// worker-1's clean worktree and the verifier's scratch checkout.
		expect(results.worktrees.removed).toHaveLength(2);
		const branch = c.plan.members.find((m) => m.id === "worker-1")!.workspace.branch!;
		expect(branch).toBe(`swarm/${c.runId}/worker-1`);
		expect(execFileSync("git", ["branch", "--list", branch], { cwd }).toString()).toContain(branch);
	}, 60_000);

	it("a second run branches from the current main, even after a dirty teardown", async () => {
		const cwd = repo();
		const a = controller(cwd, { budgetUsd: 0.000001 });
		await a.start();
		writeFileSync(join(a.runDir, "worktrees", "worker-1", "draft.py"), "x = 1\n");
		expect((await a.stop()).worktrees.kept).toHaveLength(1);
		// main moves on after run A.
		writeFileSync(join(cwd, "later.txt"), "later\n");
		execFileSync("git", ["add", "."], { cwd });
		execFileSync("git", ["commit", "-qm", "later"], { cwd });
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
		const b = controller(cwd, { budgetUsd: 0.000001 });
		await b.start();
		try {
			expect(b.runId).not.toBe(a.runId);
			const wt = join(b.runDir, "worktrees", "worker-1");
			expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt }).toString().trim()).toBe(head);
			// Run A's dirty edit is untouched.
			expect(readFileSync(join(a.runDir, "worktrees", "worker-1", "draft.py"), "utf8")).toBe("x = 1\n");
		} finally {
			await b.stop();
		}
	}, 60_000);

	it("an invalid executable fails start promptly instead of hanging", async () => {
		const cwd = repo();
		const c = track(
			approvedController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: join(cwd, "no-such-pi"), args: [] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
			}),
		);
		const t0 = Date.now();
		await expect(c.start()).rejects.toThrow(/Could not start/);
		expect(Date.now() - t0).toBeLessThan(10_000);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 30_000);

	it("a partial start failure stops the healthy sibling and cleans up", async () => {
		const cwd = repo();
		const c = track(
			approvedController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: (m) =>
					m.id === "verifier"
						? { command: join(cwd, "no-such-pi"), args: [] }
						: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
			}),
		);
		await expect(c.start()).rejects.toThrow(/@verifier/);
		const w1 = c.snapshot().members.find((m) => m.id === "worker-1")!;
		expect(["stopped", "killed"]).toContain(w1.state);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 60_000);

	it("tears down on a failed spawn and records the failure", async () => {
		const cwd = repo();
		const c = track(
			approvedController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: process.execPath, args: [join(cwd, "missing-cli.js")] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
			}),
		);
		await expect(c.start()).rejects.toThrow(/Could not start/);
		expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(false);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).outcome).toBe("failed");
	}, 30_000);

	it("members get the SWARM.md prompt, tool texts and a shared branch; results count posts and silence", async () => {
		const cwd = repo();
		writeFileSync(join(cwd, "SWARM.md"), "## tool: read_board\n\nCatch up on the board (project text).\n");
		const c = controller(cwd, { board: { maxLen: 30, wake: ["mention"] } });
		const from = stub.requests.length;
		const mine = () => stub.requests.slice(from);
		hook = (r) => {
			if (r.member === "worker-1") {
				if (r.step === 0) return { tool: "read_board" };
				if (r.step === 1) return { tool: "post_message", args: { text: "x".repeat(40) } };
				if (r.step === 2) return { tool: "post_message", args: { text: "landed abc @verifier" } };
				return { tool: "swarm_wait" };
			}
			if (r.member === "verifier") return r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" };
			return undefined;
		};
		let results: Awaited<ReturnType<typeof c.stop>> | undefined;
		try {
			await c.start();
			expect(execFileSync("git", ["branch", "--list", c.branch], { cwd }).toString()).toContain(c.branch);
			await until(() => mine().some((r) => r.member === "worker-1" && r.step === 3), 30_000, "worker parks");
			// The mention reaches the verifier as a wake after it parks, or handed over in the turn it was
			// still finishing: either way a later request of its carries the post.
			await until(
				() => mine().some((r) => r.member === "verifier" && JSON.stringify(r.messages).includes("landed abc")),
				30_000,
				"the verifier to get the post",
			);
			const first = mine().find((r) => r.member === "worker-1")!;
			expect(first.system).toContain(`git push . HEAD:${c.branch}`);
			expect(first.system).toContain("Your brief: Build reader.py");
			expect(first.tools.find((t) => t.name === "read_board")?.description).toBe(
				"Catch up on the board (project text).",
			);
			expect(first.lastUser).toContain("New posts for you on the swarm board");
			expect(first.lastUser).toContain("claim your piece");
			// The over-long post comes back as a tool error naming the limit.
			const afterLong = mine().find((r) => r.member === "worker-1" && r.step === 2)!;
			expect(JSON.stringify(afterLong.messages.at(-1))).toContain("the board allows 30");
		} finally {
			hook = undefined;
			results = await c.stop();
		}
		expect(results.members["worker-1"]).toMatchObject({ posts: 1, reads: 1 });
		expect(results.members.verifier?.posts).toBe(0);
		expect(results.silent).toEqual(["verifier"]);
		expect(results.branch.name).toBe(c.branch);
		expect(results.prompts.sources.at(-1)).toBe(join(cwd, "SWARM.md"));
		expect(results.members["worker-1"]?.toolErrors).toBe(1);
	}, 90_000);

	it("a timed run refuses swarm_finish before the time warning, unless a blocker is named", async () => {
		const cwd = repo();
		// `now` is the monotonic clock the time limit runs on; `wall` is wall time, which can step.
		let now = 1_000;
		let wall = Date.now();
		// A task's own keep-going section that states the finish rule: it must get the timed rule.
		const prompts = loadPrompts(cwd);
		prompts.sections["keep-going"] = "There is still time left, so do not stop yet. {{finish}}";
		const make = () =>
			track(
				approvedController({
					cwd,
					plan: plan(),
					policy: { ...DEFAULT_POLICY, timeLimitMinutes: 20, warnMinutes: 5 },
					pi: { command: process.execPath, args: [CLI] },
					memberExtension: MEMBER_EXT,
					env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
					monitorIntervalMs: 300,
					clock: () => wall,
					monotonic: () => now,
					prompts,
				}),
			);
		hook = () => ({ tool: "swarm_wait" });
		const c: SwarmController = make();
		try {
			await c.start();
			// The coordinator is told the time left, and one finish rule: the old sign-off rule is gone.
			const prompt = c.coordinatorPrompt();
			expect(prompt).toContain("This run has a time budget: about 20 minutes remain.");
			expect(prompt).toContain("Call swarm_finish only in the last 5 minutes");
			expect(prompt).not.toContain("Call swarm_finish when");
			// So do the board posts that wake it.
			expect(c.coordinatorWake()).toContain("This run has a time budget: about 20 minutes remain.");
			// Before the finish window, a sign-off is not a reason to finish yet.
			expect(c.coordinatorWake()).toContain(
				"sign-off on the latest commit of `" +
					c.branch +
					"`, do not call swarm_finish yet: hand out the next improvement or end your turn, and finish in the last 5 minutes.",
			);
			expect(c.coordinatorWake()).not.toContain("call swarm_finish now");
			expect(c.timeLeftMs()).toBe(20 * 60_000);
			// A wall-clock step (NTP, suspend, a manual change) moves neither the deadline nor the window.
			wall += 60 * 60_000;
			expect(c.timeLeftMs()).toBe(20 * 60_000);
			wall -= 2 * 60 * 60_000;
			expect(c.timeLeftMs()).toBe(20 * 60_000);

			// Verifier signed off at minute 8 (kernels-pilot-3 stopped at 7.7): refused, with keep-going.
			now += 8 * 60_000;
			const refused = await c.finish("All 10 kernels landed and verified");
			expect(refused).toEqual({
				refused: expect.stringContaining("swarm_finish refused: about 12 of the run's 20 minutes remain"),
			});
			const keep = (refused as { refused: string }).refused;
			expect(keep).toContain("There is still time left, so do not stop yet.");
			// {{finish}} in keep-going is the timed rule, with the time left, not the untimed sign-off rule.
			expect(keep).toContain("This run has a time budget: about 12 minutes remain.");
			expect(keep).not.toContain("Call swarm_finish when");
			expect(c.results).toBeUndefined();
			expect(c.snapshot().members.every((m) => m.state !== "stopped")).toBe(true);
			// The same early refusal twice in one turn ends the turn.
			expect(await c.finish("All 10 kernels landed and verified")).toEqual({
				refused: expect.stringContaining("swarm_finish refused again; your turn ends here: about 12 of"),
				endTurn: true,
			});

			// In the last 5 minutes it is accepted, with no blocker, and the wake says to finish.
			now += 8 * 60_000;
			expect(c.coordinatorWake()).toContain(`sign-off on the latest commit of \`${c.branch}\`, call swarm_finish now.`);
			land(c, cwd);
			const done = (await c.finish("Verified at abc123")) as RunResults;
			expect(done.outcome).toBe("done");
			expect(done.earlyFinish).toBeUndefined();
		} finally {
			hook = undefined;
			await c.stop();
		}

		// A stated blocker ends a run early, and the board and results.json say why.
		now = 1_000;
		hook = () => ({ tool: "swarm_wait" });
		const d: SwarmController = make();
		try {
			await d.start();
			now += 3 * 60_000;
			const early = (await d.finish("Stopped", "the provider returns 503 for every request")) as RunResults;
			expect(early.outcome).toBe("done");
			expect(early.earlyFinish).toEqual({
				minutesLeft: 17,
				unmet: [`No member has landed a commit on \`${d.branch}\` yet.`],
				blocker: "the provider returns 503 for every request",
			});
			const note = d.board.entries.find((e) => e.from === "system" && e.text.includes("finished early"));
			expect(note?.text).toBe(
				"@coordinator finished early, with about 17 minutes left, for a blocker: the provider returns 503 for every request",
			);
			expect(JSON.parse(readFileSync(join(d.runDir, "results.json"), "utf8")).earlyFinish.blocker).toMatch(/503/);
		} finally {
			hook = undefined;
			await d.stop();
		}
	}, 90_000);

	it("without a time limit, swarm_finish works as before: once the verifier signs off", async () => {
		const cwd = repo();
		hook = () => ({ tool: "swarm_wait" });
		const c: SwarmController = track(
			approvedController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY },
				pi: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				monitorIntervalMs: 300,
			}),
		);
		try {
			await c.start();
			expect(c.timeLeftMs()).toBeUndefined();
			// In kernels-pilot-3 the coordinator checked the shared branch out, and members' pushes to it were refused.
			expect(c.coordinatorPrompt()).toContain("never check it out where members push");
			expect(c.coordinatorPrompt()).toContain(
				`Call swarm_finish when @verifier has signed off on a commit of \`${c.branch}\`, saying which commit.`,
			);
			// The posts that wake the coordinator carry the same rule and the next action.
			const wake = c.coordinatorWake();
			expect(wake).toContain(
				`Call swarm_finish when @verifier has signed off on a commit of \`${c.branch}\`, saying which commit.`,
			);
			expect(wake).toContain(
				`If a post above is @verifier's sign-off on the latest commit of \`${c.branch}\`, call swarm_finish now. If it lists failures, @mention their owner with them.`,
			);
			land(c, cwd);
			expect(((await c.finish("done")) as RunResults).outcome).toBe("done");
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 60_000);

	it("a timed run sends the time warning, keep-going and final round, then stops itself", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const events: string[] = [];
		const c: SwarmController = track(
			approvedController({
				cwd,
				plan: plan(),
				policy: { ...DEFAULT_POLICY, timeLimitMinutes: 0.08, warnMinutes: 0.03, keepGoing: true },
				pi: { command: process.execPath, args: [CLI] },
				memberExtension: MEMBER_EXT,
				env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				monitorIntervalMs: 300,
				onMemberEvent: (id, e) => events.push(`${id}:${e.type}`),
				onCoordinatorMention: (e, o) => {
					mentions.push(...e);
					if (o.triggerTurn) setTimeout(() => c.setCoordinatorBusy(false), 0);
				},
			}),
		);
		hook = (r) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		try {
			await c.start();
			await until(() => c.results !== undefined, 30_000, "the run to stop itself");
		} finally {
			hook = undefined;
			await c.stop();
		}
		const system = c.board.entries.filter((e) => e.from === "system").map((e) => e.text);
		expect(system.some((t) => t.startsWith("There is still time left"))).toBe(true);
		expect(system.some((t) => /^About \d+ minutes remain/.test(t))).toBe(true);
		expect(system.some((t) => t.startsWith("The run is ending"))).toBe(true);
		expect(mentions.some((e) => e.text.startsWith("There is still time left"))).toBe(true);
		expect(c.results).toMatchObject({ outcome: "stopped", summary: "Time limit reached" });
		// onMemberEvent sees every member's RPC events.
		expect(events).toContain("worker-1:agent_settled");
		expect(events).toContain("verifier:tool_execution_end");
	}, 60_000);

	it("swarm_finish is refused until a commit lands and the verifier reports on it; a repeat in one turn ends the turn", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			const first = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(first.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
			expect(first.refused).toContain(`No member has landed a commit on \`${c.branch}\` yet.`);
			expect(first.endTurn).toBeUndefined();
			// The same call again in the same coordinator turn: nothing can have changed, so the turn ends.
			const again = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(again.refused).toMatch(/refused again, and nothing has changed/);
			expect(again.endTurn).toBe(true);
			// A commit without a report since.
			const a = land(c, cwd, false);
			const unverified = (await c.finish("All landed and verified")) as FinishRefusal;
			expect(unverified.refused).toContain(
				`@verifier has not signed off on the last commit of \`${c.branch}\` (${a.slice(0, 7)}): a sign-off is a post to @coordinator with kind result that names ${a.slice(0, 7)}, made while its checkout is at ${a.slice(0, 7)}`,
			);
			// A report on commit A does not cover commit B, landed after it; nor do posts that are not reports.
			signOff(c, a, `Checked ${a.slice(0, 7)}. @coordinator signed off.`);
			const b = land(c, cwd, false);
			c.board.postSync("verifier", { text: `@worker-1 is ${b.slice(0, 7)} ready for me?` });
			c.board.postSync("verifier", { text: "@coordinator still checking, all good so far" });
			// A status or question to the coordinator naming the latest commit is not a sign-off either.
			c.board.postSync("verifier", { text: `@coordinator should I test ${b.slice(0, 7)} on big files too?` });
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain(b.slice(0, 7));
			// A sign-off that names B, made from a checkout still at A, covers A (as in a real run, where
			// the verifier signed off on a commit it had checked out itself).
			c.board.postSync("verifier", { text: `Checked ${b.slice(0, 7)}. @coordinator signed off.`, kind: "result" });
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toMatch(
				new RegExp(
					`its last sign-off \\(#\\d+\\) was posted with its checkout at ${a.slice(0, 7)}, so it covers that commit, not ${b.slice(0, 7)}`,
				),
			);
			// Made at B but naming no commit: refused too.
			signOff(c, b, "@coordinator all checked, signed off.");
			expect(((await c.finish("Verified")) as FinishRefusal).refused).toContain("was made at");
			signOff(c, b, `Checked ${b.slice(0, 7)}. @coordinator signed off.`);
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("swarm_finish is refused while a member's turn is in progress, and the coordinator is told when all have ended", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		const c = controller(cwd, {}, mentions, undefined, undefined, { finishGraceMs: 300 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.turn === 1 && r.step === 0) return { tool: "bash", args: { command: "sleep 2" } };
			return undefined;
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			land(c, cwd);
			c.post({ text: "@worker-1 one more case" });
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 20_000, "bash");
			const r = (await c.finish("Verified")) as FinishRefusal;
			expect(r.refused).toContain("@worker-1 is still working (a turn is in progress).");
			await until(
				() => mentions.some((e) => e.from === "system" && e.text.startsWith("Every member has ended its turn")),
				20_000,
				"idle wake",
			);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	it("only one swarm_finish is accepted, even two at once", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			land(c, cwd);
			const both = await Promise.all([c.finish("first"), c.finish("second")]);
			expect(both.filter((r) => "outcome" in r)).toHaveLength(1);
			expect((both.find((r) => "refused" in r) as FinishRefusal).refused).toMatch(/already called/);
			expect((await c.finish("third")) as FinishRefusal).toMatchObject({
				refused: expect.stringMatching(/already called/),
			});
			expect(c.board.entries.filter((e) => e.from === "coordinator" && e.kind === "result").map((e) => e.text)).toEqual(
				["first"],
			);
			expect(c.board.entries.filter((e) => e.from === "system" && /^done · /.test(e.text))).toHaveLength(1);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("a finish lets a member's turn in progress end instead of aborting it mid-command", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 8_000 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "bash", args: { command: "sleep 1.5 && echo late > late.txt" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 30_000, "bash");
			const r = (await c.finish("Stopped", "the provider is down")) as RunResults;
			expect(r.outcome).toBe("done");
			expect(existsSync(join(c.runDir, "worktrees", "worker-1", "late.txt"))).toBe(true);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);

	const folderPlan = (): SwarmPlan => {
		const p = plan();
		return {
			...p,
			noGit: true,
			members: p.members.map((m) =>
				m.role === "worker" || m.role === "verifier" ? { ...m, workspace: { kind: "folder" as const } } : m,
			),
		};
	};

	describe("task registry", () => {
		afterEach(() => {
			hook = undefined;
			vi.restoreAllMocks();
		});
		const tasks = [
			{ id: "T-1", description: "parse" },
			{ id: "T-2", owner: "verifier", dependsOn: ["T-1"], description: "test" },
		];
		const handoff = {
			op: "handoff_task",
			id: "T-1",
			expectedVersion: 1,
			to: "worker-1",
			note: "parser in src; finish tests with @verifier",
		} as const;
		const snapshot = (c: SwarmController) => JSON.parse(readFileSync(join(c.runDir, "tasks.json"), "utf8"));
		async function accessTeam(mode: "git" | "folder" | "shared") {
			const p = mode === "folder" ? folderPlan() : plan();
			if (mode === "shared") p.members[1]!.workspace = { kind: "shared" };
			p.members.splice(2, 0, { ...p.members[1]!, id: "worker-2" });
			p.tasks = ["worker-1", "worker-2"].map((owner, i) => ({
				id: `T-${i + 1}`,
				owner,
				description: "edit",
				fileAccess: [
					{ path: "package.json", mode: "shared" },
					...(i ? [] : [{ path: "protected", mode: "exclusive" as const }]),
				],
			}));
			const cwd = mode === "folder" ? mkdtempSync(join(tmpdir(), "swarm-access-")) : repo();
			const c = controller(cwd, { maxActiveTurns: 3 }, [], undefined, undefined, { plan: p });
			let release!: () => void;
			const waiting = new Promise<void>((resolve) => {
				release = resolve;
			});
			const active = new Set<string>();
			hook = (r) => {
				if (!r.step && r.member !== "verifier") {
					active.add(r.member);
					return { tool: "read_board", waitFor: waiting };
				}
				return { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => active.size === 2);
			const state = c as unknown as {
				server: { path: string };
				members: Map<string, { capability: string; previewCapability?: string }>;
			};
			const client = (id: string) => new BoardClient(state.server.path, id, state.members.get(id)!.capability);
			const a = client("worker-1"),
				b = client("worker-2");
			for (const [i, worker] of [a, b].entries()) {
				const id = `T-${i + 1}`;
				await worker.request({ op: "claim_task", id, expectedVersion: 1 });
				await worker.request({ op: "update_task", action: "start", id, expectedVersion: 2 });
			}
			const file = (worker: number, path: string) =>
				join(c.runDir, mode === "folder" ? "folders" : "worktrees", `worker-${worker}`, path);
			return {
				c,
				cwd,
				a,
				b,
				file,
				state,
				close: () => {
					release();
					a.close();
					b.close();
				},
			};
		}
		it("checks worker manifests without advancing the baseline on failure or hiding shared collisions", async () => {
			const { c, a, b, file, close } = await accessTeam("folder");
			try {
				const check = { op: "check_files" } as const;
				expect(stub.requests.findLast((r) => r.member === "worker-1")?.system).toContain("check_files");
				const submit = { op: "complete_task", id: "T-2", expectedVersion: 3, note: "output" } as const;
				writeFileSync(file(1, "package.json"), "{}");
				writeFileSync(file(2, "package.json"), "{}");
				writeFileSync(file(2, "protected"), "edit");
				const before = c.board.entries.length;
				await expect(b.request({ ...check, paths: ["bad"] } as typeof check)).rejects.toThrow(/Invalid/);
				await expect(b.request(check)).resolves.toEqual({ data: { warnings: [expect.stringContaining("protected")] } });
				expect(c.board.entries.length).toBe(before);
				expect(snapshot(c).serial).toBe(4);
				await expect(b.request({ ...submit, expectedVersion: 1 })).rejects.toThrow();
				const store = join(c.runDir, "tasks.json");
				renameSync(store, `${store}.old`);
				mkdirSync(store);
				try {
					await expect(b.request(submit)).rejects.toThrow();
				} finally {
					rmSync(store, { recursive: true });
					renameSync(`${store}.old`, store);
				}
				expect(snapshot(c).serial).toBe(4);
				await expect(b.request(submit)).resolves.toMatchObject({
					data: { warnings: [expect.stringContaining("protected")], row: { state: "review" } },
				});
				await expect(b.request(check)).resolves.toEqual({ data: { warnings: [] } });
				renameSync(file(1, "."), `${file(1, ".")}.old`);
				try {
					await expect(b.request(check)).resolves.toMatchObject({ data: { unavailable: expect.any(String) } });
				} finally {
					renameSync(`${file(1, ".")}.old`, file(1, "."));
				}
				writeFileSync(file(1, "package.json"), "different");
				await expect(a.request(check)).resolves.toMatchObject({
					data: { unavailable: expect.stringContaining("Conflicting") },
				});
				writeFileSync(file(2, "protected"), "unsent");
			} finally {
				close();
			}
			const result = await c.stop();
			expect(result.output?.copied).toContain(join("worker-2", "protected"));
			expect(
				c.board.entries.some((e) => e.text.includes("protected") && e.text.includes("Conflicting") && !e.to.length),
			).toBe(true);
		}, 60000);
		it("warns on sequential reported Git overlap after release, excluding shared files and drafts", async () => {
			const { c, cwd, a, b, file, close } = await accessTeam("git");
			try {
				const commit = landFile(cwd, c.branch, "reported", "first");
				const shared = landFile(cwd, c.branch, "package.json", "first");
				const git = (i: number, ...args: string[]) =>
					execFileSync("git", args, { cwd: file(i, "."), encoding: "utf8" }).trim();
				writeFileSync(file(1, "draft"), "draft");
				git(1, "add", "draft");
				git(1, "commit", "-qm", "draft");
				await a.request({
					op: "complete_task",
					id: "T-1",
					expectedVersion: 3,
					note: "landed",
					contributions: [commit, shared, git(1, "rev-parse", "HEAD")],
				});
				git(2, "rebase", "-q", c.branch);
				for (const path of ["reported", "draft", "package.json"]) writeFileSync(file(2, path), "next");
				git(2, "add", ".");
				git(2, "commit", "-qm", "new");
				await expect(b.request({ op: "check_files" })).resolves.toMatchObject({
					data: { base: shared, head: git(2, "rev-parse", "HEAD"), warnings: [expect.stringContaining("reported")] },
				});
				c.setCoordinatorBusy(true);
				await c.task({ op: "update_task", id: "T-1", action: "reopen", expectedVersion: 4, note: "recheck" });
				await a.request({ op: "update_task", id: "T-1", action: "resume", expectedVersion: 5 });
				await a.request({ op: "complete_task", id: "T-1", expectedVersion: 6, note: "revised handoff, no references" });
				await expect(b.request({ op: "check_files" })).resolves.toMatchObject({ data: { warnings: [] } });
				const wrapper = join(c.runDir, "bin", "git");
				renameSync(wrapper, `${wrapper}.old`);
				await expect(b.request({ op: "check_files" })).resolves.toMatchObject({
					data: { unavailable: expect.stringContaining("wrapper") },
				});
				await expect(
					b.request({ op: "complete_task", id: "T-2", expectedVersion: 3, note: "no hints" }),
				).resolves.toMatchObject({
					data: { row: { state: "review" }, unavailable: expect.stringContaining("No landed") },
				});
			} finally {
				close();
			}
		}, 60000);
		it("limits the wrapper credential to live previews and rotates it on replacement", async () => {
			const { c, state, close } = await accessTeam("git");
			const m = state.members.get("worker-1")!;
			const token = m.previewCapability;
			const client = new BoardClient(state.server.path, "worker-1", token);
			try {
				expect(token).toMatch(/^[0-9a-f]{64}$/);
				expect(token).not.toBe(m.capability);
				expect(state.members.get("verifier")?.previewCapability).toBeUndefined();
				await expect(client.request({ op: "check_files" })).resolves.toMatchObject({
					data: { warnings: [], base: expect.any(String), head: expect.any(String) },
				});
				await expect(client.request({ op: "read" })).rejects.toThrow(/expired/);
				await expect(client.request({ op: "post", draft: { text: "forged" } })).rejects.toThrow(/expired/);
				await expect(
					client.request({ op: "reserve_file", id: "T-1", path: "x", minutes: 5, note: "forged", expectedVersion: 3 }),
				).rejects.toThrow(/expired/);
				const replacing = c.replace("worker-1");
				await expect(client.request({ op: "check_files" })).rejects.toThrow(/expired/);
				await replacing;
				expect(m.previewCapability).toMatch(/^[0-9a-f]{64}$/);
				expect(m.previewCapability).not.toBe(token);
				await expect(client.request({ op: "check_files" })).rejects.toThrow(/expired/);
				expect(snapshot(c).serial).toBe(4);
			} finally {
				client.close();
				close();
			}
		}, 60000);
		it("grants atomically, keeps both owners, and refuses a replacement in progress", async () => {
			const { c, a, b, file, close } = await accessTeam("folder");
			try {
				const req = {
					op: "grant_file",
					id: "T-1",
					expectedVersion: 3,
					path: "protected",
					toTask: "T-2",
					expectedTargetVersion: 3,
					action: "share",
					note: "joint edit",
				} as const;
				const count = c.board.entries.length;
				await expect(a.request(req)).resolves.toMatchObject({
					data: {
						rows: [
							{ version: 4, owner: "worker-1" },
							{ version: 4, owner: "worker-2" },
						],
					},
				});
				expect(c.board.entries).toHaveLength(count + 1);
				expect(c.board.entries.at(-1)?.to).toEqual(["worker-2"]);
				writeFileSync(file(1, "protected"), "joint");
				writeFileSync(file(2, "protected"), "joint");
				await expect(b.request({ op: "check_files" })).resolves.toEqual({ data: { warnings: [] } });
				const replacing = c.replace("worker-2");
				await expect(
					a.request({ ...req, action: "transfer", expectedVersion: 4, expectedTargetVersion: 4 }),
				).rejects.toThrow(/available/);
				await replacing;
				expect(snapshot(c).serial).toBe(5);
			} finally {
				close();
			}
		}, 60000);
		it("reports unavailable observations for shared workspaces", async () => {
			const { b, close } = await accessTeam("shared");
			try {
				await expect(b.request({ op: "check_files" })).resolves.toMatchObject({
					data: { unavailable: expect.stringContaining("unversioned") },
				});
			} finally {
				close();
			}
		}, 60000);
		it("reserves only for opted-in workers and rejects forged IPC", async () => {
			const c = controller(repo(), { maxActiveTurns: 2 }, [], undefined, undefined, {
				plan: { ...plan(), tasks: [{ ...tasks[0]!, fileAccess: [{ path: "a", mode: "shared" }] }] },
			});
			let release!: () => void;
			const waiting = new Promise<void>((resolve) => {
				release = resolve;
			});
			const waitingMembers = new Set<string>();
			hook = (r) => {
				if (!r.step) {
					waitingMembers.add(r.member);
					return { tool: "read_board", waitFor: waiting };
				}
				return { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => waitingMembers.size === 2);
			const state = c as unknown as { server: { path: string }; members: Map<string, { capability: string }> };
			const client = (id: string) => new BoardClient(state.server.path, id, state.members.get(id)!.capability);
			const worker = client("worker-1"),
				verifier = client("verifier");
			try {
				await worker.request({ op: "claim_task", id: "T-1", expectedVersion: 1 });
				const req = {
					op: "reserve_file",
					id: "T-1",
					expectedVersion: 2,
					path: "b",
					minutes: 1,
					note: "update",
				} as const;
				await expect(verifier.request(req)).rejects.toThrow(/worker/);
				await expect(worker.request({ ...req, actor: "worker-1" } as typeof req)).rejects.toThrow(/Invalid/);
				const before = c.board.entries.length;
				for (const id of ["verifier", "worker-1"]) {
					const offered = stub.requests.findLast((r) => r.member === id)!.tools.map((t) => t.name);
					for (const tool of ["reserve_file", "grant_file"]) expect(offered.includes(tool)).toBe(id === "worker-1");
				}
				const file = join(c.runDir, "tasks.json");
				renameSync(c.runDir, `${c.runDir}.old`);
				try {
					await expect(worker.request(req)).rejects.toThrow();
				} finally {
					renameSync(`${c.runDir}.old`, c.runDir);
				}
				expect(JSON.parse(readFileSync(file, "utf8")).serial).toBe(1);
				expect(c.board.entries).toHaveLength(before);
				await expect(worker.request(req)).resolves.toMatchObject({ data: { rows: [{ version: 3 }] } });
				expect(c.board.entries).toHaveLength(before + 1);
				expect(snapshot(c).serial).toBe(2);
				vi.spyOn(c.board, "postSync").mockImplementationOnce(() => {
					throw new Error("no notice");
				});
				const cancel = { ...req, minutes: 0, expectedVersion: 3 };
				await expect(worker.request(cancel)).resolves.toMatchObject({
					data: { warning: expect.stringContaining("notification failed") },
				});
				await expect(worker.request(cancel)).rejects.toThrow();
				expect(snapshot(c).serial).toBe(3);
			} finally {
				release();
				worker.close();
				verifier.close();
			}
		}, 60000);

		describe("shared knowledge", () => {
			const start = async (tracked = true) => {
				const c = controller(
					mkdtempSync(join(tmpdir(), "swarm-knowledge-")),
					{ maxActiveTurns: 1, board: { wake: ["channel", "thread"] } },
					[],
					undefined,
					undefined,
					{ plan: { ...folderPlan(), tasks: tracked ? [tasks[0]!, { ...tasks[1]!, owner: "worker-1" }] : undefined } },
				);
				hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board" });
				await c.start();
				await until(() => parked(c, "worker-1") && parked(c, "verifier") && c.idle());
				return c;
			};
			const contract = (sourcePost: number) => ({
				op: "publish_contract" as const,
				text: "private @verifier detail",
				taskIds: ["T-1", "T-2"],
				sourcePost,
			});
			it("starts with fresh knowledge from a saved task plan in the same folder after stop", async () => {
				const cwd = mkdtempSync(join(tmpdir(), "swarm-knowledge-rerun-"));
				let plan: SwarmPlan = { ...folderPlan(), tasks };
				hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board" });
				for (const text of ["old", "fresh"]) {
					const c = controller(cwd, {}, [], undefined, undefined, { plan });
					await c.start();
					await until(() => parked(c, "worker-1") && parked(c, "verifier"));
					c.setCoordinatorBusy(true);
					expect(c.coordinatorKnowledge()).toBe("");
					expect(await c.knowledgeTool({ op: "search_knowledge", history: true })).toEqual({ data: { rows: [] } });
					expect(existsSync(join(c.runDir, "knowledge.json"))).toBe(false);
					const sourcePost = c.board.postSync("coordinator", { text }).seq;
					expect(
						await c.knowledgeTool({ op: "record_decision", kind: "decision", sourcePost, taskIds: [], text }),
					).toMatchObject({ data: { record: { id: "K-1", text } } });
					await c.stop();
					expect(JSON.parse(readFileSync(join(c.runDir, "knowledge.json"), "utf8")).records).toMatchObject([{ text }]);
					const saved = JSON.parse(readFileSync(join(c.runDir, "plan.json"), "utf8"));
					expect(saved).not.toHaveProperty("knowledge");
					plan = buildPlan(savedPlanInput(saved), plan.model, { git: false });
				}
			}, 60000);
			it("requires live approval and an active coordinator turn", async () => {
				for (const tracked of [false, true]) {
					const c = await start(tracked);
					const req = contract(c.board.postSync("coordinator", { text: "source" }).seq);
					const before = c.board.last;
					await expect(c.knowledgeTool(req)).rejects.toThrow(/turn/);
					c.setCoordinatorBusy(true);
					if (!tracked) await expect(c.knowledgeTool(req)).rejects.toThrow(/enabled/);
					await expect(c.knowledgeTool({ ...req, author: "worker-1" } as never)).rejects.toThrow(/Invalid/);
					expect(c.board.last).toBe(before);
					expect(existsSync(join(c.runDir, "knowledge.json"))).toBe(false);
					expect((await c.stop()).knowledge).toBeUndefined();
					await expect(c.knowledgeTool(req)).rejects.toThrow(/turn/);
				}
			}, 60000);
			it("fences socket capabilities and worker role, then falls back to coordinator for missing owners", async () => {
				const c = await start();
				c.setCoordinatorBusy(true);
				await c.task(handoff);
				await c.task({ ...handoff, id: "T-2", to: "verifier" });
				await c.stopMember("verifier");
				const sourcePost = c.board.postSync("worker-1", { text: "source" }).seq;
				const state = c as unknown as {
					server: { path: string };
					members: Map<string, { capability: string; admitted?: number }>;
				};
				const member = state.members.get("worker-1")!;
				const connect = (token = member.capability) => new BoardClient(state.server.path, "worker-1", token);
				const old = connect(),
					forged = connect("a".repeat(64));
				hook = () => ({ tool: "swarm_wait", delayMs: 2000 });
				await c.replace("worker-1");
				c.setCoordinatorBusy(false);
				await until(() => !!member.admitted);
				const current = connect();
				try {
					const before = c.board.last;
					for (const client of [old, forged])
						await expect(client.request(contract(sourcePost))).rejects.toThrow(/expired/);
					await expect(
						current.request({ ...contract(sourcePost), op: "record_decision", kind: "decision" }),
					).rejects.toThrow(/coordinator/);
					expect(existsSync(join(c.runDir, "knowledge.json"))).toBe(false);
					expect(c.board.last).toBe(before);
					await current.request(contract(sourcePost));
					expect(c.board.entries.at(-1)?.to).toEqual(["coordinator"]);
				} finally {
					for (const client of [old, forged, current]) client.close();
				}
			}, 60000);
			it("refreshes current knowledge on handoff, active delivery, late park and replacement without unread posts", async () => {
				const c = await start();
				const from = stub.requests.length;
				c.setCoordinatorBusy(true);
				const sourcePost = c.board.postSync("coordinator", { text: "source" }).seq;
				const decision = {
					op: "record_decision",
					kind: "decision",
					sourcePost,
					taskIds: ["T-1"],
					text: "old marker",
				} as const;
				const seed = { ...decision, taskIds: ["T-1"] };
				await c.knowledgeTool(seed);
				await c.knowledgeTool({ ...seed, text: "current marker", supersede: { id: "K-1", expectedRevision: 1 } });
				await c.knowledgeTool({ ...seed, kind: "constraint", text: "global marker", taskIds: [] });
				await c.knowledgeTool({ ...seed, text: "unrelated marker", taskIds: ["T-2"] });
				await c.task({ ...handoff, id: "T-2", to: "verifier" });
				await c.task(handoff);
				expect(c.coordinatorWake()).toContain("unrelated marker");
				const state = c as unknown as {
					server: { path: string };
					members: Map<string, { capability: string; child: { send(req: { message: string }): Promise<void> } }>;
				};
				const member = state.members.get("worker-1")!;
				let release!: () => void;
				const barrier = new Promise<void>((resolve) => {
					release = resolve;
				});
				hook = (r) =>
					r.member === "worker-1"
						? { tool: "swarm_wait", waitFor: barrier }
						: { tool: r.step ? "swarm_wait" : "read_board" };
				c.setCoordinatorBusy(false);
				const requests = () => stub.requests.slice(from).filter((r) => r.member === "worker-1");
				const client = new BoardClient(state.server.path, "worker-1", member.capability);
				try {
					await until(() => requests().length > 0);
					const first = requests()[0]!;
					expect(first.lastUser).toContain("K-1 r2");
					expect(first.lastUser).toContain("global marker");
					expect(first.lastUser).not.toMatch(/old marker|unrelated marker/);
					expect(first.system).not.toContain("current marker");
					const before = snapshot(c);
					const cursor = c.board.cursors.get("worker-1");
					const wakes = c.snapshot().members.map((m) => m.wakes);
					expect(await client.request({ op: "knowledge_brief" })).toMatchObject({
						data: { brief: expect.stringContaining("current marker") },
					});
					expect(snapshot(c)).toEqual(before);
					expect(c.board.cursors.get("worker-1")).toBe(cursor);
					expect(c.snapshot().members.map((m) => m.wakes)).toEqual(wakes);
					expect(await client.request({ op: "park" })).toMatchObject({
						parked: false,
						note: expect.stringContaining("current marker"),
					});
					c.board.postSync("coordinator", { text: "@worker-1 late" });
					const sent = vi.spyOn(member.child, "send");
					expect(await c.deliver("worker-1")).toContain("Delivered");
					expect(sent.mock.calls.at(-1)?.[0].message).toContain("current marker");
				} finally {
					release();
					client.close();
				}
				await until(() => parked(c, "worker-1") && c.idle());
				expect(c.board.unreadFor("worker-1")).toEqual([]);
				const count = requests().length;
				await c.replace("worker-1");
				await until(() => requests().length > count);
				expect(requests().at(-1)?.lastUser).toContain("K-1 r2");
			}, 60000);
			it("routes once after commit using live owners, even on removal and observer failure", async () => {
				const c = await start();
				c.setCoordinatorBusy(true);
				await c.task(handoff);
				const req = contract(c.board.postSync("coordinator", { text: "source" }).seq);
				const before = c.board.last;
				const wakes = c.snapshot().members.map((m) => m.wakes);
				const observations: unknown[] = [];
				const observer = vi.spyOn(c, "onContractCommit").mockImplementation(function (this: SwarmController, feed) {
					observations.push([
						this === c,
						feed.activeContract("K-1")?.revision,
						feed.contractChangesSince(0).length,
						c.board.last - before,
					]);
					if (observations.length === 2) throw new Error("listener offline");
				});
				try {
					renameSync(c.runDir, `${c.runDir}-moved`);
					try {
						await expect(c.knowledgeTool(req)).rejects.toThrow();
					} finally {
						renameSync(`${c.runDir}-moved`, c.runDir);
					}
					expect(observations).toEqual([]);
					const first = await c.knowledgeTool(req);
					expect(first.data).not.toHaveProperty("change");
					expect(c.board.last).toBe(before + 1);
					const entry = c.board.entries.at(-1)!;
					expect(entry.to).toEqual(["worker-1"]);
					expect(entry.wake).toBeUndefined();
					expect(entry.text).not.toContain("@verifier");
					expect(entry.kind).toBe("system");
					await c.knowledgeTool(req);
					await c.knowledgeTool({ ...req, op: "record_decision", kind: "decision" });
					await c.knowledgeTool({ ...req, op: "share_discovery", kind: "discovery" });
					expect(c.board.last).toBe(before + 1);
					await c.task({ ...handoff, id: "T-2", to: "verifier" });
					const edit = { ...req, taskIds: ["T-1"], supersede: { id: "K-1", expectedRevision: 1 } };
					expect(await c.knowledgeTool(edit)).toMatchObject({
						data: { warning: expect.stringMatching(/listener offline/) },
					});
					expect(c.board.entries.at(-1)?.to.sort()).toEqual(["verifier", "worker-1"]);
					expect(observations).toEqual([
						[true, 1, 1, 0],
						[true, 2, 2, 2],
					]);
					expect(c.snapshot().members.map((m) => m.wakes)).toEqual(wakes);
					c.setCoordinatorBusy(false);
					await until(() => parked(c, "worker-1") && parked(c, "verifier") && c.idle());
				} finally {
					observer.mockRestore();
				}
			}, 60000);
			it.each(["stopped", "failed", "done"])(
				"retains a failed notice and durable history on %s",
				async (outcome) => {
					const c = await start();
					c.setCoordinatorBusy(true);
					const req = contract(c.board.postSync("coordinator", { text: "source" }).seq);
					vi.spyOn(c.board, "postSync").mockImplementationOnce(() => {
						throw new Error("offline");
					});
					expect(await c.knowledgeTool(req)).toMatchObject({
						data: { warning: expect.stringContaining("notification failed") },
					});
					expect(await c.knowledgeTool(req)).toMatchObject({ data: { duplicate: true } });
					expect(await c.knowledgeTool({ op: "read_decisions" })).toMatchObject({ data: { rows: [{ id: "K-1" }] } });
					if (outcome === "failed")
						await (c as unknown as { shutdown(outcome: string): Promise<RunResults> }).shutdown("failed");
					else if (outcome === "done") await c.finish("partial", "manual intervention");
					else await c.stop();
					expect(c.results).toMatchObject({
						outcome,
						knowledge: {
							schemaVersion: 1,
							path: "knowledge.json",
							sequence: 1,
							activeCount: 1,
							notificationFailures: [1],
						},
					});
					expect(JSON.parse(readFileSync(join(c.runDir, "knowledge.json"), "utf8")).records).toHaveLength(1);
				},
				60000,
			);
		});
		it("two real child claims compete once; reads leave board cursors untouched and result posts cannot change rows", async () => {
			const c = controller(repo(), { maxActiveTurns: 2 }, [], undefined, undefined, { plan: { ...plan(), tasks } });
			let release!: () => void;
			const waiting = new Promise<void>((resolve) => {
				release = resolve;
			});
			const claimants = new Set<string>();
			const replies: string[] = [];
			hook = (r) => {
				if (!r.step) {
					claimants.add(r.member);
					if (claimants.size === 2) release();
					return { tool: "claim_task", args: { id: "T-1", expectedVersion: 1 }, waitFor: waiting };
				}
				if (r.step === 1) {
					replies.push(JSON.stringify(r.messages.at(-1)));
					return { tool: "list_tasks", args: { owner: "mine" } };
				}
				if (r.step === 2) {
					replies.push(`cursor:${c.board.cursors.get(r.member)}`);
					return { tool: "read_board" };
				}
				return { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			expect(replies.filter((v) => v === "cursor:0")).toHaveLength(2);
			expect(replies.join()).toContain("now v2");
			expect(snapshot(c).serial).toBe(1);
			c.board.postSync("worker-1", { text: "T-1 verified", kind: "result" });
			c.board.postSync("verifier", { text: "T-1 done" });
			expect(snapshot(c).rows[0].state).toBe("claimed");
			expect(c.board.entries.filter((e) => e.text.includes("claim_task"))).toHaveLength(1);
			expect(JSON.parse(readFileSync(join(c.runDir, "plan.json"), "utf8")).tasks).toEqual(tasks);
		}, 60000);

		it.each([false, true])(
			"keeps logical owner and workspace across stop, stale IPC and replacement (folder=%s)",
			async (folder) => {
				const cwd = folder ? mkdtempSync(join(tmpdir(), "swarm-task-")) : repo();
				const c = controller(
					cwd,
					{ maxActiveTurns: 1, board: { wake: ["channel", "thread"] } },
					[],
					undefined,
					undefined,
					{
						plan: {
							...(folder ? folderPlan() : plan()),
							tasks: [{ ...tasks[0]!, fileAccess: [{ path: "partial.txt", mode: "exclusive" }] }],
						},
					},
				);
				hook = (r) => (!r.step ? { tool: "read_board" } : { tool: "swarm_wait" });
				await c.start();
				await until(() => parked(c, "worker-1") && parked(c, "verifier") && c.idle());
				c.setCoordinatorBusy(true);
				const state = c as unknown as { server: { path: string }; members: Map<string, { capability: string }> };
				const client = new BoardClient(state.server.path, "worker-1", state.members.get("worker-1")!.capability);
				const work = join(c.runDir, folder ? "folders" : "worktrees", "worker-1", "partial.txt");
				writeFileSync(work, "unfinished");
				const before = c.snapshot().members.find((m) => m.id === "worker-1")!.wakes;
				await c.task(handoff);
				expect(c.board.entries.at(-1)).toMatchObject({ to: ["worker-1"] });
				expect(c.board.entries.at(-1)?.wake).toBeUndefined();
				expect(c.board.entries.at(-1)?.text).not.toContain("@verifier");
				expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(before);
				await c.stopMember("worker-1");
				expect(await c.task({ op: "list_tasks", id: "T-1" })).toMatchObject({
					data: { rows: [{ owner: "worker-1", ownerAvailable: false }] },
				});
				await c.replace("worker-1");
				c.setCoordinatorBusy(false);
				await until(() => parked(c, "worker-1") && c.idle());
				expect(stub.requests.findLast((r) => r.member === "worker-1")?.lastUser).toContain("T-1 v2 claimed");
				expect(stub.requests.findLast((r) => r.member === "worker-1")?.lastUser).toContain("partial.txt");
				try {
					await expect(
						client.request({ op: "update_task", action: "start", id: "T-1", expectedVersion: 2 }),
					).rejects.toThrow(/expired/);
				} finally {
					client.close();
				}
				expect(readFileSync(work, "utf8")).toBe("unfinished");
				expect(snapshot(c).serial).toBe(1);
				const result = await c.stop();
				expect(readFileSync(folder ? join(result.output!.dir, "worker-1", "partial.txt") : work, "utf8")).toBe(
					"unfinished",
				);
			},
			90000,
		);

		it("failed respawn and stop racing replacement leave ownership intact and unavailable until explicit transfer", async () => {
			let fail = false;
			const c = track(
				approvedController({
					cwd: repo(),
					plan: { ...plan(), tasks },
					policy: DEFAULT_POLICY,
					pi: () => (fail ? { command: "missing-task-child", args: [] } : { command: process.execPath, args: [CLI] }),
					memberExtension: MEMBER_EXT,
					env: { HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), HF_TOKEN: "stub-token", PI_OFFLINE: "1" },
				}),
			);
			hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board" });
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			c.setCoordinatorBusy(true);
			await c.task(handoff);
			fail = true;
			await expect(c.replace("worker-1")).rejects.toThrow();
			const list = () => c.task({ op: "list_tasks", id: "T-1" });
			expect(await list()).toMatchObject({
				data: { rows: [{ state: "claimed", owner: "worker-1", ownerAvailable: false, version: 2 }] },
			});
			fail = false;
			await Promise.all([c.replace("worker-1"), c.stopMember("worker-1")]);
			expect(await list()).toMatchObject({
				data: { rows: [{ owner: "worker-1", ownerAvailable: false, version: 2 }] },
			});
			await c.task({ ...handoff, to: "coordinator", expectedVersion: 2 });
			expect(snapshot(c).rows[0]).toMatchObject({ owner: "coordinator", state: "claimed", version: 3 });
		}, 60000);

		it("shared tasks remain unversioned and non-gating; coordinator help cannot bypass board policy", async () => {
			const p = plan();
			p.members[1]!.workspace = { kind: "shared" };
			const c = controller(repo(), { board: { wake: ["mention"], maxLen: 40 } }, [], undefined, undefined, {
				plan: { ...p, tasks },
			});
			hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board" });
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			c.setCoordinatorBusy(true);
			const initial = c.snapshot().tasks!;
			expect(initial.rows[1]?.waitingOn).toEqual([{ id: "T-1", state: "todo" }]);
			const updates: string[] = [];
			const unsubscribe = c.subscribe(() => updates.push(c.snapshot().tasks!.rows[0]!.state));
			await c.task({ op: "claim_task", id: "T-1", expectedVersion: 1 });
			await c.task({ op: "update_task", id: "T-1", expectedVersion: 2, action: "start" });
			await expect(c.task({ op: "request_help", id: "T-1", to: "worker-1", reason: "x".repeat(41) })).rejects.toThrow(
				/board allows/,
			);
			expect(await c.task({ op: "complete_task", id: "T-1", expectedVersion: 3, note: "discussion" })).toMatchObject({
				data: { row: { state: "review", trackingOnly: true }, unavailable: expect.stringContaining("unversioned") },
			});
			unsubscribe();
			expect(updates).toEqual(expect.arrayContaining(["claimed", "in_progress", "review"]));
			expect(initial.rows[0]?.state).toBe("todo");
			const live = c.snapshot().tasks!;
			expect(live).toMatchObject({
				serial: 3,
				rows: [{ state: "review", owner: "coordinator", submission: { note: "discussion" } }, { waitingOn: [] }],
			});
			live.rows[0]!.submission!.note = "tampered";
			expect(c.snapshot().tasks?.rows[0]?.submission?.note).toBe("discussion");
			expect(await c.task({ op: "list_tasks", id: "T-2" })).toMatchObject({ data: { rows: [{ waitingOn: [] }] } });
			c.board.postSync("verifier", { kind: "result", text: "@coordinator report" });
			const result = (await c.finish("legacy finish")) as RunResults;
			expect(result.outcome).toBe("done");
			expect(result.completion).toBeUndefined();
			expect(result.tasks).toMatchObject({ counts: { unfinished: 2 }, rows: [{ state: "review" }, { state: "todo" }] });
			expect(result.tasks?.revision).toBeUndefined();
		}, 60000);

		it("resolves output contributions only in the originating worker manifest, not generated or foreign files", async () => {
			const c = controller(mkdtempSync(join(tmpdir(), "task-paths-")), {}, [], undefined, undefined, {
				plan: { ...folderPlan(), tasks },
			});
			hook = (r) => {
				if (!r.step) return { tool: "read_board" };
				if (r.member !== "worker-1") return { tool: "swarm_wait" };
				const id = "T-1";
				if (r.step === 1) {
					const cwd = join(c.runDir, "folders", r.member);
					writeFileSync(join(cwd, "parser"), "work");
					writeFileSync(join(cwd, "cache.pyc"), "cache");
					writeFileSync(join(c.runDir, "folders", "verifier", "foreign"), "copy");
					return { tool: "claim_task", args: { id, expectedVersion: 1 } };
				}
				if (r.step === 2) return { tool: "update_task", args: { id, expectedVersion: 2, action: "start" } };
				if (r.step <= 5)
					return {
						tool: "complete_task",
						args: {
							id,
							expectedVersion: 3,
							note: "output ready",
							contributions: [["cache.pyc", "foreign", "./parser"][r.step - 3]],
						},
					};
				return { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			expect(snapshot(c).rows[0]).toMatchObject({
				state: "review",
				version: 4,
				submission: {
					actor: "worker-1",
					revision: { kind: "folder" },
					contributions: [{ value: "parser", status: "delivered" }],
				},
			});
			expect(await c.finish("blocked", "manual intervention")).toMatchObject({
				outcome: "done",
				tasks: { counts: { unfinished: 2 } },
			});
		}, 60000);

		it("saves tracking-only results despite board failure during a blocked finish", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "swarm-task-"));
			const c = controller(cwd, {}, [], undefined, undefined, { plan: { ...folderPlan(), tasks } });
			hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board" });
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			renameSync(c.board.file, `${c.board.file}.old`);
			mkdirSync(c.board.file);
			await c.finish("blocked", "cannot complete");
			expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8"))).toMatchObject({
				outcome: "done",
				earlyFinish: { blocker: "cannot complete" },
				tasks: { counts: { unfinished: 2 } },
			});
		}, 60000);

		it("delivers a late handoff in park, deduplicates help and never rolls back a failed projection", async () => {
			const notices: string[] = [];
			const c = controller(repo(), { maxActiveTurns: 3 }, [], undefined, undefined, {
				plan: { ...plan(), tasks },
				onNotice: (s) => notices.push(s),
			});
			let late = "";
			let sent: Promise<unknown> | undefined;
			hook = (r) => {
				if (!r.step) return { tool: "read_board" };
				if (r.member === "worker-1" && !r.turn) {
					if (r.step === 1) sent = c.task(handoff);
					if (r.step === 2) late = JSON.stringify(r.messages.at(-1));
				}
				return { tool: "swarm_wait" };
			};
			c.setCoordinatorBusy(true);
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			await sent;
			expect(late).toMatch(/not parked.*T-1 v2/);
			const help = { op: "request_help", id: "T-1", to: "verifier", reason: "need examples" } as const;
			const first = await c.task(help);
			expect(await c.task(help)).toMatchObject({ data: { ...(first.data as object), duplicate: true } });
			expect(c.board.entries.filter((e) => e.text.includes("need examples"))).toHaveLength(1);
			vi.spyOn(c.board, "postSync").mockImplementationOnce(() => {
				throw new Error("board offline");
			});
			const result = await c.task({ ...handoff, expectedVersion: 2, to: "coordinator" });
			expect(result.data).toMatchObject({
				warning: expect.stringContaining("notification failed"),
				row: { version: 3 },
			});
			expect(notices.at(-1)).toMatch(/notification failed/);
			expect(snapshot(c).rows[0].owner).toBe("coordinator");
			await expect(c.task({ ...handoff, expectedVersion: 2 })).rejects.toThrow(/v3/);
		}, 60000);
	});

	describe.skipIf(process.platform === "win32")("checked delivery", () => {
		afterEach(() => {
			hook = undefined;
			vi.restoreAllMocks();
		});
		const check = {
			id: "probe",
			required: true,
			argv: ["node", "probe.cjs"],
			result: "exit-code" as const,
			cwd: ".",
			timeoutMs: 15000,
		};
		const runCheck = { tool: "run_verification_check", args: { checkId: "probe" } };
		const verdict = (id: string, verdict = "sufficient") => ({
			tool: "submit_verification",
			args: { attemptIds: [id], verdict, note: "Exercised normal and empty inputs" },
		});
		const criterion = {
			id: "AC-1",
			owner: "worker-1",
			expected: "returns five",
			mandatory: true,
			verification: { procedure: "check output", checkIds: ["probe"] },
		};
		function reviewed(folder = false) {
			const p = folder ? folderPlan() : plan();
			p.members.push({
				id: "inspect",
				role: "reviewer",
				workspace: { kind: folder ? "folder" : "readonly" },
				brief: "Inspect edge cases",
			});
			p.checks = [check];
			p.criteria = [criterion];
			return p;
		}

		it("scheduled Git inputs reject drafts and keep review discussion behind nomination and diff page zero", async () => {
			const cwd = repo(),
				p = reviewed();
			p.scheduling = true;
			p.tasks = [
				{ id: "T-1", owner: "worker-1", description: "build", criteria: ["AC-1"] },
				{
					id: "T-2",
					owner: "verifier",
					description: "check",
					softDependsOn: [{ id: "T-1", contract: "private mock", checkIds: ["probe"] }],
				},
			];
			const c = controller(cwd, { maxActiveTurns: 1 }, [], undefined, undefined, { plan: p });
			const from = stub.requests.length;
			let sha = "",
				draft = "",
				base = "";
			hook = (r) => {
				if (r.member === "worker-1") {
					if (!r.step) {
						base = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
						draft = landFile(cwd, `swarm/${c.runId}/worker-1`, "other", "draft");
						sha = landFile(cwd, c.branch, "probe.cjs", "console.log(5)");
						return { tool: "claim_task", args: { id: "T-1", expectedVersion: 1 } };
					}
					if (r.step === 1) return { tool: "update_task", args: { id: "T-1", expectedVersion: 2, action: "start" } };
					if (r.step <= 4)
						return {
							tool: "complete_task",
							args: {
								id: "T-1",
								expectedVersion: 3,
								contributions: [[base, draft, sha][r.step - 2]],
								note: "private note",
							},
						};
				}
				if (r.member === "inspect") {
					if (!r.step) return { tool: "list_tasks" };
					if (r.step === 1) return { tool: "read_review_candidate", args: reviewIds(r.lastUser) };
				}
				if (r.member === "verifier" && !r.step) return runCheck;
				return { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => parked(c, "worker-1"));
			expect(c.snapshot().tasks?.rows[0]?.submission?.contributions).toEqual([{ value: sha, status: "delivered" }]);
			expect(stub.requests.slice(from).every((r) => r.member === "worker-1")).toBe(true);
			expect(c.board.entries.some((e) => e.to.includes("coordinator") && e.text.includes("Nominate"))).toBe(true);
			const before = c.snapshot();
			const view = new BoardView(before, { ...DEFAULT_POLICY });
			for (const pane of ["tasks", "review"] as const) {
				view.pane = pane;
				view.render(plainKit, 100, 30);
				view.update(c.snapshot());
			}
			expect(c.snapshot().tasks).toEqual(before.tasks);
			expect(c.snapshot().members.map((m) => m.wakes)).toEqual(before.members.map((m) => m.wakes));
			await c.reviewCandidate();
			await until(() => parked(c, "inspect") && parked(c, "verifier"));
			const requests = stub.requests.slice(from).filter((r) => r.member === "inspect");
			expect(requests[0]?.lastUser).not.toMatch(/private note|private mock/);
			expect(JSON.stringify(requests[1]?.messages.at(-1))).toMatch(/diff page 0/);
			expect(stub.requests.slice(from).filter((r) => r.member === "verifier" && !r.step)).toHaveLength(1);
			expect((await c.stop()).verification?.checks[0]?.latest?.eligible).toBe(true);
		}, 60000);

		it("only the independent reviewer uses the second physical model across replacement", async () => {
			const cwd = repo();
			const c = controller(cwd, { roleModels: { reviewer: alternate } }, [], undefined, undefined, {
				plan: reviewed(),
			});
			const n = second.requests.length;
			hook = (r) => ({ tool: r.member === "inspect" || r.step ? "swarm_wait" : "read_board" });
			await c.start();
			await until(() => parked(c, "worker-1"));
			landFile(cwd, c.branch, "probe.cjs", "console.log(5)");
			await c.reviewCandidate();
			await until(() => parked(c, "inspect"));
			await c.replace("inspect");
			await until(() => second.requests.length >= n + 2 && parked(c, "inspect"));
			const history = (await c.stop()).members.inspect!.generations;
			expect(history.map((g) => g.model.model)).toEqual(["review-v2", "review-v2"]);
			expect(history.reduce((sum, g) => sum + g.attempts, 0)).toBe(second.requests.length - n);
			expect(new Set(second.requests.slice(n).map((r) => r.member))).toEqual(new Set(["inspect"]));
			expect(second.requests.slice(n).every((r) => r.model === "review-v2")).toBe(true);
			expect(stub.count("monitor") + second.count("monitor")).toBe(0);
		}, 45000);
		it.each([1, 2])(
			"binds both lanes before first RPC, honoring %i available turns and repeated nomination",
			async (maxActiveTurns) => {
				const cwd = repo();
				const c = controller(cwd, { maxActiveTurns }, [], undefined, undefined, { plan: reviewed() });
				const starts: string[] = [];
				let release!: () => void;
				const barrier = new Promise<void>((resolve) => {
					release = resolve;
				});
				hook = (r) => {
					if (r.member === "worker-1") return { tool: r.step ? "swarm_wait" : "read_board" };
					if (!r.step) {
						starts.push(`${r.member} ${r.lastUser}`);
						return { tool: r.member === "inspect" ? "swarm_wait" : "read_board", waitFor: barrier };
					}
					return r.step === 1 && r.member === "verifier" ? runCheck : { tool: "swarm_wait" };
				};
				try {
					await c.start();
					await until(() => parked(c, "worker-1"));
					c.post({ text: "@inspect @verifier discussion only" });
					expect(c.snapshot().review).toMatchObject({ reviewer: "inspect", current: false, nominations: [] });
					await expect(c.reviewCandidate()).rejects.toThrow(/landed/);
					expect(c.snapshot().review?.failure).toMatch(/landed/);
					expect(starts).toEqual([]);
					const head = landFile(cwd, c.branch, "probe.cjs", "console.log(5)");
					const [first, again] = await Promise.all([c.reviewCandidate(), c.reviewCandidate()]);
					expect(first).toEqual(again);
					expect(c.snapshot().review).toMatchObject({ current: true, candidateId: "C-1", revision: { commit: head } });
					expect(await c.reviewCandidate()).toMatchObject({ duplicate: true, candidateId: first.candidateId });
					await until(() => starts.length === maxActiveTurns);
					expect(starts[0]).toContain("inspect candidateId=C-1");
					release();
					await until(() => parked(c, "inspect") && parked(c, "verifier"));
					expect(starts).toHaveLength(2);
					expect(starts[1]).toContain("verifier candidateId=C-1");
					expect(starts[1]).toContain(head);
					const receipt = JSON.parse(readFileSync(join(c.runDir, "evidence.jsonl"), "utf8").trim().split("\n").at(-1)!);
					expect(receipt).toMatchObject({
						candidateId: "C-1",
						assignmentId: "L-2",
						status: "passed",
						revision: { commit: head },
					});
				} finally {
					release();
				}
			},
			60000,
		);

		it("drops queued stale assignments when HEAD advances between admissions and on scope edits", async () => {
			const cwd = repo();
			const c = controller(cwd, { maxActiveTurns: 1 }, [], undefined, undefined, { plan: reviewed() });
			let release!: () => void;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			const starts: string[] = [];
			hook = (r) => {
				if (r.member === "worker-1") return { tool: r.step ? "swarm_wait" : "read_board" };
				if (!r.step) starts.push(r.lastUser);
				return { tool: "swarm_wait", waitFor: barrier };
			};
			try {
				await c.start();
				await until(() => parked(c, "worker-1"));
				landFile(cwd, c.branch, "probe.cjs", "one");
				await c.reviewCandidate();
				await until(() => starts.length === 1);
				landFile(cwd, c.branch, "probe.cjs", "two");
				release();
				await until(() => c.board.entries.some((e) => e.text.includes("C-1 stale")));
				expect(starts).toHaveLength(1);
				c.setCoordinatorBusy(true);
				expect(await c.reviewCandidate()).toMatchObject({ candidateId: "C-2" });
				const view = await c.listAcceptance();
				c.amendAcceptance({
					runId: c.runId,
					serial: view.serial,
					criteriaVersion: 1,
					criterionId: "AC-1",
					criterionRevision: 1,
					action: "edit",
					criterion: { ...criterion, expected: "two" },
				});
				expect(c.board.entries.filter((e) => e.text.includes("C-2 stale"))).toHaveLength(1);
				expect(c.snapshot().review).toMatchObject({ current: false, candidateId: "C-2", gaps: [{ id: "stale" }] });
				expect(await c.reviewCandidate()).toMatchObject({ candidateId: "C-3" });
			} finally {
				release();
			}
		}, 60000);

		it("keeps swarm_wait on the original unborn-base nomination and invalidates it when the team moves", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "review-unborn-"));
			for (const args of [
				["init", "-q"],
				["config", "user.name", "t"],
				["config", "user.email", "t@example.org"],
			])
				execFileSync("git", args, { cwd });
			writeFileSync(join(cwd, "seed"), "base");
			const c = controller(cwd, {}, [], undefined, undefined, { plan: { ...reviewed(), snapshot: true } });
			let next = "",
				reply = "";
			hook = (r) => {
				if (r.member === "inspect") return { tool: "swarm_wait" };
				if (!r.step) return { tool: "read_board" };
				if (r.member === "verifier" && r.step === 1) {
					next = landFile(cwd, c.branch, "probe.cjs", "two");
					c.post({ text: "@verifier new handoff" });
				}
				if (r.member === "verifier" && r.step === 2) reply = JSON.stringify(r.messages.at(-1));
				return { tool: "swarm_wait" };
			};
			await c.start();
			await until(() => parked(c, "worker-1"));
			landFile(cwd, c.branch, "probe.cjs", "one");
			await c.reviewCandidate();
			await until(() => !!reply);
			expect(reply).toContain("C-1");
			expect(reply).not.toContain(next);
			c.runMonitor();
			await until(() => c.board.entries.some((e) => e.text.includes("C-1 stale")));
			expect(readFileSync(join(cwd, "seed"), "utf8")).toBe("base");
		}, 60000);

		const issue = {
			severity: "blocking",
			path: "probe.cjs",
			line: 1,
			reasoning: "drops empty input @verifier",
			scenario: "empty input returns no row",
			criterionId: "AC-1",
		};
		const reviewIds = (wake: string) => ({
			candidateId: /candidateId=(C-\d+)/.exec(wake)?.[1],
			assignmentId: /assignmentId=(L-\d+)/.exec(wake)?.[1],
		});
		const verifyCandidate: Script = (r) => {
			if (!r.step) return { tool: "read_board" };
			if (r.member === "verifier") {
				if (r.step === 1) return runCheck;
				if (r.step === 2)
					return {
						tool: "report_acceptance",
						args: {
							...verified(r.lastUser.includes("C-2") ? "E-2" : "E-1").args,
							revision: /revision.token=(\d+:[a-f0-9]+)/.exec(r.lastUser)?.[1],
						},
					};
			}
			return { tool: "swarm_wait" };
		};
		it.each(["git", "folder", "ambiguous"])(
			"locks discussion until the diff, routes one blocker and rechecks on new %s delivery",
			async (mode) => {
				const folder = mode !== "git";
				const cwd = folder ? mkdtempSync(join(tmpdir(), "review-folders-")) : repo();
				const p = reviewed(folder);
				if (mode === "ambiguous") p.members.push({ ...p.members[1]!, id: "second" });
				const c = controller(cwd, {}, [], undefined, undefined, { plan: p });
				const land = (bytes: string) => {
					if (!folder) return landFile(cwd, c.branch, "probe.cjs", bytes);
					for (const worker of p.members.filter((m) => m.role === "worker"))
						writeFileSync(join(c.runDir, "folders", worker.id, "probe.cjs"), bytes);
				};
				const requests: Parameters<Script>[0][] = [];
				hook = (r) => {
					if (r.member !== "inspect") return verifyCandidate(r);
					requests.push(r);
					const ids = reviewIds(r.lastUser);
					if (!r.step) return { tool: "read_board" };
					if (r.step === 1) return { tool: "read_review_candidate", args: ids };
					if (r.step === 2) return { tool: "read_board" };
					const fix = ids.candidateId === "C-2";
					if (r.step <= 4)
						return {
							tool: "submit_review",
							args: {
								...ids,
								verdict: fix ? "approved" : "changes_requested",
								findings: fix ? [{ ...issue, severity: "suggestion" }] : [issue],
								rechecks: fix
									? [
											{
												findingId: "F-1",
												path: "probe.cjs",
												line: 1,
												disposition: "resolved",
												rationale: "empty now handled",
											},
										]
									: [],
							},
						};
					return { tool: "swarm_wait" };
				};
				await c.start();
				await until(() => parked(c, "worker-1"));
				land("console.log(5)");
				c.board.postSync("worker-1", { text: "@inspect rationale-marker" });
				expect(await c.deliver("inspect")).toContain("deferred");
				c.board.postSync("inspect", { kind: "result", text: "approved" });
				await c.reviewCandidate();
				await until(() => requests.length >= 6 && parked(c, "inspect") && parked(c, "verifier"));
				const tools = requests[0]!.tools.map((t) => t.name);
				expect(tools.sort()).toEqual([
					"post_message",
					"read_board",
					"read_review_candidate",
					"submit_review",
					"swarm_wait",
				]);
				expect(JSON.stringify(requests[1]?.messages)).toContain("diff page 0");
				expect(JSON.stringify(requests[2]?.messages)).not.toContain("rationale-marker");
				expect(JSON.stringify(requests[2]?.messages.at(-1))).toMatch(/returns five.*console.log/);
				expect(JSON.stringify(requests[3]?.messages.at(-1))).toContain("rationale-marker");
				expect(JSON.stringify(requests[5]?.messages.at(-1))).toMatch(/duplicate.*true/);
				const blockers = c.board.entries.filter((e) => e.from === "system" && e.text.includes("F-1 open"));
				expect(blockers).toHaveLength(1);
				expect(blockers[0]?.to).toEqual([mode === "folder" ? "worker-1" : "coordinator"]);
				const liveReview = c.snapshot().review!;
				expect(liveReview).toMatchObject({
					current: true,
					verdict: "changes_requested",
					findings: [{ status: "open" }],
				});
				expect(JSON.stringify(liveReview)).not.toContain("console.log(5)");
				liveReview.findings[0]!.status = "resolved";
				expect(c.snapshot().review?.findings[0]?.status).toBe("open");
				expect(c.snapshot().acceptance?.counts.verified).toBe(1);
				expect((await c.finishCheck()).join()).toContain("review/F-1");
				waive(c);
				expect((await c.finishCheck()).join()).toContain("review/F-1");
				const waiver = c.snapshot().acceptance!;
				c.amendAcceptance({
					action: "revoke",
					runId: c.runId,
					serial: waiver.serial,
					criteriaVersion: 1,
					criterionId: "AC-1",
					criterionRevision: 1,
				});
				await until(() => parked(c, "worker-1") && parked(c, "verifier"));
				land("console.log(5) // fixed");
				await c.reviewCandidate();
				await until(() => requests.length >= 12 && parked(c, "inspect") && parked(c, "verifier"));
				expect(JSON.stringify(requests[8]?.messages.at(-1))).toContain("F-1");
				expect(c.board.entries.filter((e) => e.text.includes("independent review: approved"))).toHaveLength(1);
				expect(c.snapshot().acceptance?.rows[0]?.assessment).toMatchObject({ candidateId: "C-2", attemptIds: ["E-2"] });
				const result = (await c.finish("reviewed")) as RunResults;
				expect(result.completion).toMatchObject({ status: "complete" });
				expect(result.review).toMatchObject({
					current: true,
					candidateId: "C-2",
					verdict: "approved",
					findings: [
						{ findingId: "F-1", status: "resolved" },
						{ findingId: "F-2", status: "suggestion" },
					],
				});
				expect(result.review?.reports).toHaveLength(2);
				const finalReview = c.snapshot().review!;
				expect(finalReview).toEqual(result.review);
				finalReview.findings[0]!.rechecks.length = 0;
				expect(c.snapshot().review?.findings[0]?.rechecks[0]?.rationale).toBe("empty now handled");
				expect(result.checkout?.changes ?? []).toEqual([]);
				expect(existsSync(join(c.runDir, "review-C-2.diff"))).toBe(true);
				if (result.output) expect(existsSync(join(result.output.dir, "inspect"))).toBe(false);
			},
			60000,
		);

		const approveReview: Script = (r) => {
			if (r.member !== "inspect") return verifyCandidate(r);
			const ids = reviewIds(r.lastUser);
			if (!r.step) return { tool: "read_review_candidate", args: ids };
			if (r.step === 1)
				return { tool: "submit_review", args: { ...ids, verdict: "approved", findings: [], rechecks: [] } };
			return { tool: "swarm_wait" };
		};
		async function forReview(
			folder = false,
			code = "console.log(5)",
			script = approveReview,
			tasks?: SwarmPlan["tasks"],
		) {
			const cwd = folder ? mkdtempSync(join(tmpdir(), "review-lifecycle-")) : repo();
			const c = controller(cwd, {}, [], undefined, undefined, {
				plan: { ...reviewed(folder), tasks },
				finishGraceMs: 1000,
			});
			hook = script;
			await c.start();
			await until(() => parked(c, "worker-1"));
			const path = join(c.runDir, "folders", "worker-1", "probe.cjs");
			if (folder) writeFileSync(path, code);
			else landFile(cwd, c.branch, "probe.cjs", code);
			const state = c as unknown as {
				provider: CandidateProvider;
				server: { path: string };
				members: Map<string, { admitted?: number; capability: string; child: { stop(ms: number): Promise<void> } }>;
			};
			const nominate = async () => {
				await c.reviewCandidate();
				await until(() => parked(c, "inspect") && parked(c, "verifier"));
			};
			return { cwd, c, state, path, nominate };
		}
		it("requires renewed review after a scope edit but preserves unrelated assessment and receipt provenance", async () => {
			const { c, nominate } = await forReview();
			await nominate();
			expect(await c.finishCheck()).toEqual([]);
			const view = await c.listAcceptance();
			c.amendAcceptance({
				runId: c.runId,
				serial: view.serial,
				criteriaVersion: 1,
				criterionId: "AC-2",
				criterionRevision: 0,
				action: "add",
				criterion: { ...criterion, id: "AC-2", mandatory: false, expected: "extra case" },
			});
			expect((await c.finishCheck()).join()).toContain("review/stale");
			hook = (r) => (r.member === "verifier" ? { tool: r.step ? "swarm_wait" : "read_board" } : approveReview(r));
			await nominate();
			const result = (await c.finish("done")) as RunResults;
			expect(result).toMatchObject({
				completion: { status: "complete" },
				review: { candidateId: "C-2", criteriaVersion: 2, verdict: "approved" },
				verification: { checks: [{ latest: { candidateId: "C-1", attemptId: "E-1" } }] },
			});
			expect(result.acceptance?.rows[0]?.assessment?.candidateId).toBe("C-1");
			expect(result.acceptance?.rows[1]?.status).toBe("pending");
		}, 60000);
		it("keeps failed evidence outstanding despite approval, including after a notification failure", async () => {
			const { c, nominate } = await forReview(false, "process.exit(2)");
			const post = c.board.postSync.bind(c.board);
			vi.spyOn(c.board, "postSync").mockImplementation((author, draft, options) => {
				if (draft.text.includes("independent review: approved")) throw new Error("notice failure");
				return post(author, draft, options);
			});
			await nominate();
			const gaps = (await c.finishCheck()).join();
			expect(gaps).toContain("probe: failed");
			expect(gaps).not.toContain("review/");
			expect(await c.finish("blocked", "probe fails")).toMatchObject({
				outcome: "done",
				completion: { status: "incomplete" },
				review: { verdict: "approved", notificationFailures: ["Saved; board notification failed"] },
			});
		}, 60000);
		it("preserves review on cleanup and ignores verifier-output skips but not identical worker skips or errors", async () => {
			for (const mode of ["verifier", "identical", "error"]) {
				const { c, cwd, path, nominate } = await forReview(true);
				await nominate();
				const dir = join(cwd, "swarm-output", c.runId);
				const worker = join(dir, "worker-1");
				mkdirSync(worker, { recursive: true });
				if (mode === "identical") cpSync(path, join(worker, "probe.cjs"));
				mkdirSync(join(dir, "verifier"));
				writeFileSync(join(dir, "verifier", "note"), "existing");
				writeFileSync(join(c.runDir, "folders", "verifier", "note"), "extra");
				writeFileSync(join(c.runDir, "scratch", "inspect", "review-only"), "never export");
				if (mode === "error")
					vi.spyOn(folders, "collectFolder").mockImplementationOnce(() => {
						throw new Error("disk full");
					});
				const result = (await c.finish("ok")) as RunResults;
				expect(result.review?.verdict).toBe("approved");
				expect(result.completion?.status).toBe(mode === "verifier" ? "complete" : "incomplete");
				expect(result.completion?.gaps.some((g) => g.id === "export")).toBe(mode !== "verifier");
				expect(result.output?.skipped).toContain("verifier/note");
				if (mode === "error") expect(result.output?.error).toContain("disk full");
				expect(existsSync(join(dir, "inspect"))).toBe(false);
			}
		}, 90000);
		it("marks both historical on delivery drift after accepted finish and freezes results across usage rewrites", async () => {
			const { c, cwd, nominate, state } = await forReview();
			await nominate();
			const observe = vi.spyOn(state.provider, "observe");
			expect(c.snapshot().review?.verdict).toBe("approved");
			expect(observe).not.toHaveBeenCalled();
			c.board.subscribe((e) => {
				if (e.kind === "result" && e.from === "coordinator") landFile(cwd, c.branch, "late", "late");
			});
			c.setCoordinatorBusy(true);
			const result = (await c.finish("ok")) as RunResults;
			expect(result).toMatchObject({
				completion: { status: "incomplete" },
				review: { current: false, reports: [{ verdict: "approved" }] },
				verification: { checks: [{ state: "stale" }] },
			});
			expect(result.review?.verdict).toBeUndefined();
			expect(result.review?.gaps[0]?.id).toBe("stale");
			const current = vi.spyOn(state.provider, "current");
			expect(c.snapshot().review).toEqual(result.review);
			expect(current).not.toHaveBeenCalled();
			const before = JSON.stringify(result.review);
			c.recordCoordinatorUsage({ ...ZERO_USAGE, input: 123 });
			expect(JSON.stringify(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).review)).toBe(before);
		}, 60000);
		it("cancels nomination on stop, never publishes partial assignments or late approvals", async () => {
			const { c, state } = await forReview(true);
			const spy = vi
				.spyOn(state.provider, "reviewView")
				.mockImplementationOnce((_c, _p, scope) => scope.wait(new Promise<never>(() => {})));
			const denied = expect(c.reviewCandidate()).rejects.toThrow(/ending|revoked/);
			await until(() => spy.mock.calls.length === 1);
			const result = await c.stop();
			await denied;
			expect(result).toMatchObject({
				completion: { status: "incomplete" },
				review: { nominations: [], reports: [], gaps: [{ id: "nomination" }] },
			});
			expect(result.members.inspect?.wakes).toBe(0);
		}, 60000);
		it("shared knowledge locks reviewer reads again after replacement", async () => {
			const { c, state } = await forReview(
				true,
				undefined,
				(r) => (r.member === "inspect" ? { tool: "swarm_wait", delayMs: 3000 } : verifyCandidate(r)),
				[{ id: "T-1", description: "parse", owner: "worker-1" }],
			);
			c.setCoordinatorBusy(true);
			await c.knowledgeTool({
				op: "record_decision",
				kind: "decision",
				text: "secret marker",
				taskIds: [],
				sourcePost: c.board.postSync("coordinator", { text: "source" }).seq,
			});
			c.setCoordinatorBusy(false);
			const from = stub.requests.length;
			await c.reviewCandidate();
			const member = state.members.get("inspect")!;
			for (const generation of [1, 2]) {
				await until(() => !!member.admitted);
				const client = new BoardClient(state.server.path, "inspect", member.capability);
				try {
					await expect(client.request({ op: "search_knowledge" })).rejects.toThrow(/page 0/);
					expect(await client.request({ op: "knowledge_brief" })).toEqual({ data: { brief: "" } });
					await until(() => stub.requests.slice(from).filter((r) => r.member === "inspect").length >= generation);
					const first = stub.requests.findLast((r) => r.member === "inspect")!;
					expect(first.lastUser + first.system).not.toContain("secret marker");
					if (generation === 2) {
						await until(() => stub.requests.slice(from).some((r) => r.member === "verifier"));
						expect(stub.requests.findLast((r) => r.member === "verifier")?.lastUser).toContain("secret marker");
					}
					if (generation === 2) break;
					await client.request({
						op: "read_review_candidate",
						candidateId: "C-1",
						assignmentId: "L-1",
						nonce: "a".repeat(32),
					});
					expect(await client.request({ op: "read_decisions" })).toMatchObject({
						data: { rows: [{ text: "secret marker" }] },
					});
					await c.stopMember("inspect");
					await c.replace("inspect");
				} finally {
					client.close();
				}
			}
		}, 60000);
		it("requires fresh diff access on replacement, refuses old capability and leaves unexpected exit actionable", async () => {
			const { c, state } = await forReview(true, undefined, (r) =>
				r.member === "inspect" ? { tool: "swarm_wait", delayMs: 3000 } : verifyCandidate(r),
			);
			c.post({ text: "@inspect do not inject" });
			await c.reviewCandidate();
			const member = state.members.get("inspect")!;
			await until(() => !!member.admitted);
			const client = new BoardClient(state.server.path, "inspect", member.capability);
			const ids = { candidateId: "C-1", assignmentId: "L-1" };
			try {
				expect(await c.deliver("inspect")).toMatch(/deferred/);
				await expect(client.request({ op: "read" })).rejects.toThrow(/diff page 0/);
				expect(await client.request({ op: "park" })).toMatchObject({ parked: true, unread: [] });
				expect(c.board.cursors.get("inspect")).toBe(0);
				await expect(
					client.request({ op: "run_verification_check", nonce: "a".repeat(32), checkId: "probe" }),
				).rejects.toThrow(/Reviewer/);
				await client.request({ op: "read_review_candidate", ...ids, nonce: "a".repeat(32) });
				await member.child.stop(500);
				expect((await c.finishCheck()).join()).toContain("review/unavailable");
				hook = (r) =>
					r.member === "inspect" && !r.step
						? { tool: "read_board", delayMs: 400 }
						: r.member === "inspect" && r.step === 1
							? { tool: "read_review_candidate", args: reviewIds(r.lastUser) }
							: r.member === "inspect" && r.step === 2
								? {
										tool: "submit_review",
										args: { ...reviewIds(r.lastUser), verdict: "approved", findings: [], rechecks: [] },
									}
								: { tool: "swarm_wait" };
				await c.replace("inspect");
				await until(() => !!member.admitted);
				await expect(
					client.request({ op: "submit_review", ...ids, verdict: "approved", findings: [], rechecks: [] }),
				).rejects.toThrow(/expired|Unauthorized/);
				await until(() => parked(c, "inspect"));
				expect(
					stub.requests.findLast((r) => r.member === "inspect" && r.step === 1)?.messages.at(-1)?.content,
				).toContain("diff page 0");
				expect(await c.finish("recovered")).toMatchObject({
					completion: { status: "complete" },
					review: { reports: [{ generation: 2, assignmentId: "L-3" }] },
				});
			} finally {
				client.close();
			}
		}, 60000);
		it("never substitutes a parked or stopped reviewer, including in final round or stop racing finish", async () => {
			const park: Script = (r) => (r.member === "inspect" ? { tool: "swarm_wait" } : verifyCandidate(r));
			const { c, nominate } = await forReview(true, undefined, park);
			await nominate();
			expect((await c.finishCheck()).join()).toContain("review/incomplete");
			await c.stopMember("inspect");
			c.finalRound();
			const result = (await c.finish("time up")) as RunResults;
			expect(result.completion?.status).toBe("incomplete");
			expect(result.review?.reports).toEqual([]);
			expect(result.review?.gaps.map((g) => g.id)).toEqual(["incomplete", "unavailable"]);
			const other = await forReview(true, undefined, (r) =>
				r.member === "inspect" ? { tool: "swarm_wait", delayMs: 3000 } : verifyCandidate(r),
			);
			await other.c.reviewCandidate();
			await until(() => !!other.state.members.get("inspect")?.admitted);
			const finishing = other.c.finish("wait");
			expect(await other.c.stop()).toMatchObject({
				outcome: "stopped",
				review: { reports: [] },
				completion: { status: "incomplete" },
			});
			expect(await finishing).toHaveProperty("refused");
		}, 90000);
		it("records missing review on early blocker, held budget and failed start", async () => {
			const { c } = await forReview(true);
			expect(await c.finish("blocked", "unavailable")).toMatchObject({
				outcome: "done",
				completion: { status: "incomplete" },
				review: { gaps: [{ id: "nomination" }] },
			});
			const held = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, undefined, {
				plan: { ...reviewed(), tasks: tracked },
			});
			await held.start();
			await until(() => !!held.results);
			expect(held.results?.tasks?.counts.unfinished).toBe(1);
			expect(held.snapshot()).toMatchObject({
				tasks: { rows: [{ id: "T-1", state: "todo" }] },
				review: { reviewer: "inspect", current: false, reports: [] },
				acceptance: { rows: [{ criterion: { id: "AC-1" } }] },
			});
			expect(held.results?.cannotGoOn?.missing.join()).toContain("review/nomination");
			const failed = track(
				approvedController({
					cwd: repo(),
					plan: { ...reviewed(), tasks: tracked },
					policy: DEFAULT_POLICY,
					pi: { command: "missing-review-bin", args: [] },
					memberExtension: MEMBER_EXT,
				}),
			);
			await expect(failed.start()).rejects.toThrow(/Could not start/);
			expect(failed.results).toMatchObject({
				outcome: "failed",
				tasks: { counts: { unfinished: 1 } },
				completion: { status: "incomplete" },
				review: { reports: [] },
			});
		}, 90000);

		async function checked(
			kind: "git" | "folder" | "unborn" = "git",
			code = "console.log('ok')",
			overrides: Partial<SwarmPlan> = {},
			policy: Partial<SwarmPolicy> = {},
			onScopeChange?: ConstructorParameters<typeof SwarmController>[0]["onScopeChange"],
		) {
			const cwd = kind === "git" ? repo() : mkdtempSync(join(tmpdir(), "swarm-checked-"));
			if (kind === "unborn") {
				for (const args of [
					["init", "-q"],
					["config", "user.name", "t"],
					["config", "user.email", "t@example.org"],
				])
					execFileSync("git", args, { cwd });
				writeFileSync(join(cwd, "seed"), "seed");
			}
			const planChecked = { ...(kind === "folder" ? folderPlan() : plan()), checks: [check], ...overrides };
			const c = controller(cwd, policy, [], undefined, undefined, {
				plan: planChecked,
				finishGraceMs: 500,
				onScopeChange,
			});
			let calls: Call[] = [];
			const replies: string[] = [];
			hook = (r) => {
				if (!r.step) return { tool: "read_board" };
				if (r.member !== "verifier") return { tool: "swarm_wait" };
				replies.push(JSON.stringify(r.messages.at(-1)));
				const next = calls[r.step - 1];
				if (!next) return { tool: "swarm_wait" };
				if (
					next.tool === "submit_verification" ||
					next.tool === "report_acceptance" ||
					next.tool === "close_correction"
				)
					return {
						...next,
						args: { ...next.args, revision: /revision.token=(\d+:[a-f0-9]+)/.exec(r.lastUser)?.[1] ?? "missing" },
					};
				return next;
			};
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			const worker = join(c.runDir, "folders", "worker-1");
			const file = join(worker, "probe.cjs");
			const head = kind === "folder" ? undefined : landFile(cwd, c.branch, "probe.cjs", code);
			if (!head) writeFileSync(file, code);
			const wake = async (...actions: Call[]) => {
				calls = actions;
				replies.length = 0;
				c.board.postSync("worker-1", { text: "@verifier ready" });
				await until(() => replies.length > actions.length && parked(c, "verifier"), 30000, "checked handoff");
				calls = [];
				return replies.join("\n");
			};
			return { c, cwd, head, worker, file, wake };
		}
		const binding = { criterionId: "AC-1", criterionRevision: 1 };
		const failure = {
			tool: "classify_failure",
			args: { attemptId: "E-1", kind: "implementation", actual: "returns four @channel", binding },
		};
		const bugs = (c: SwarmController) =>
			JSON.parse(
				readFileSync(join(c.runDir, "corrections.json"), "utf8"),
			) as import("../src/controller/corrections.ts").CorrectionSnapshot;
		it.each(["unclassified", "environment", "uncertain", "implementation"])(
			"corrections distinguish a missing service from a defect (%s)",
			async (kind) => {
				const { c, wake } = await checked(
					"git",
					kind === "environment"
						? "console.error('service unavailable');process.exit(1)"
						: "console.log(4);process.exit(1)",
					{ criteria: [criterion], corrections: true, tasks: [{ ...tracked[0]!, owner: "worker-1" }] },
				);
				const classify = { ...failure, args: { ...failure.args, kind } };
				const gap = {
					tool: "report_acceptance",
					args: { criterionId: "AC-1", expectedCriterionRevision: 1, kind: "gap", note: "service unavailable" },
				};
				const log = await wake(runCheck, ...(kind === "unclassified" ? [] : [classify, classify]), gap);
				expect(log).toContain("classify_failure");
				expect(bugs(c).observations).toMatchObject([{ kind }]);
				expect(c.holdTaskForCorrection("T-1")).toBe(true);
				expect(c.holdTaskForCorrection("T-2")).toBe(false);
				const alerts = c.board.entries.filter((e) => e.text.includes("BUG-1") && e.to.includes("worker-1"));
				expect(alerts.map((e) => e.to)).toEqual(kind === "implementation" ? [["worker-1"]] : []);
				if (kind !== "implementation") {
					expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
					c.board.postSync("coordinator", { text: "@worker-1 ordinary question" });
					await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.wakes === 2);
				}
				waive(c);
				expect(c.holdTaskForCorrection("T-1")).toBe(false);
			},
			60000,
		);
		it("corrections reject invented, unlinked, superseded and unbound reports", async () => {
			const { c, wake } = await checked("folder", "process.exit(1)", { criteria: [criterion], corrections: true });
			const log = await wake(
				runCheck,
				...[{ attemptId: "E-99" }, { taskId: "T-9" }, { binding: undefined }].map((p) => ({
					...failure,
					args: { ...failure.args, ...p },
				})),
				runCheck,
				failure,
			);
			expect(log).toContain("Stale");
			expect(bugs(c).issues).toEqual([]);
			c.setCoordinatorBusy(true);
			await expect(
				c.correction({ op: "classify_failure", kind: "implementation", attemptId: "E-2", actual: "fake", binding }),
			).rejects.toThrow(/verifier/i);
		}, 60000);
		it("corrections route ambiguous standalone checks to the coordinator", async () => {
			const base = plan();
			const { c, wake } = await checked("git", "process.exit(1)", {
				members: [...base.members, { ...base.members[1]!, id: "other" }],
				corrections: true,
			});
			await wake(runCheck, { ...failure, args: { ...failure.args, binding: undefined } });
			expect(bugs(c).issues).toMatchObject([{ stage: "route", repairs: 0 }]);
			expect(c.board.entries.find((e) => e.text.includes("BUG-1"))?.to).toEqual(["coordinator"]);
		}, 60000);
		const handoff = { reproduced: "four instead of five", regression: "added probe", summary: "landed fix" };
		it.each([
			"assign",
			"escalated",
			"budget",
			"unavailable",
			"failed",
			"late",
			"moved",
			"terminal",
			"unread",
			"exit",
			"reviewer-owner",
		])(
			"corrections cap edits across replacement and misleading repeats (%s)",
			async (outcome) => {
				const cwd = repo(),
					p = reviewed(),
					notices: string[] = [],
					repairWakes: string[] = [];
				p.corrections = true;
				p.members.push({ ...p.members[1]!, id: "other" });
				if (outcome === "assign" || outcome === "moved") p.tasks = [{ ...tracked[0]!, owner: "worker-1" }];
				if (outcome === "reviewer-owner") p.tasks = [{ ...tracked[0]!, owner: "inspect" }];
				const c = controller(cwd, { maxActiveTurns: 1 }, [], undefined, undefined, {
					plan: p,
					onNotice: (n) => notices.push(n),
				});
				const current = () => (existsSync(join(c.runDir, "corrections.json")) ? bugs(c).issues[0] : undefined);
				const stage = (s: string) => current()?.stage === s;
				const park = { tool: "swarm_wait" };
				let attempt = 0;
				hook = (r) => {
					const i = current();
					if (r.member === "inspect") {
						if (outcome === "unread") return park;
						if (outcome === "terminal" && r.step === 1)
							return {
								tool: "submit_review",
								args: { ...reviewIds(r.lastUser), verdict: "approved", findings: [], rechecks: [] },
							};
						if (!r.step) return { tool: "read_review_candidate", args: reviewIds(r.lastUser) };
						if (r.step === 1 && i?.stage === "diagnose")
							return {
								tool: "diagnose_correction",
								args: { id: i.id, expectedVersion: i.version, note: "wrong fallback branch" },
							};
						return park;
					}
					if (!r.step) return { tool: "read_board" };
					if (r.member === "verifier") {
						if (r.step === 1) {
							attempt++;
							return runCheck;
						}
						if (r.step === 2 || r.step === 3)
							return {
								...failure,
								args: { ...failure.args, attemptId: `E-${attempt}`, actual: `case ${r.step} returned four` },
							};
						return park;
					}
					if (i?.stage !== "repair" || !r.lastUser.includes("BUG-1")) return park;
					if (r.step === 1) {
						repairWakes.push(r.member);
						landFile(cwd, c.branch, "probe.cjs", `// fix ${i.repairs}\nprocess.exit(1)`);
					}
					if (p.tasks) {
						const t = c.snapshot().tasks!.rows[0]!;
						const ref = { id: t.id, expectedVersion: t.version };
						if (t.state === "todo") return { tool: "claim_task", args: ref };
						if (["claimed", "changes_requested"].includes(t.state))
							return { tool: "update_task", args: { ...ref, action: t.state === "claimed" ? "start" : "resume" } };
						if (t.state === "in_progress") return { tool: "complete_task", args: { ...ref, note: "landed" } };
					}
					if (r.step < 6) return { tool: "submit_fix", args: { ...handoff, id: i.id, expectedVersion: i.version } };
					return park;
				};
				const escalate = vi.fn(async (id: string) => {
					if (outcome === "escalated") await c.replace(id);
					if (outcome === "moved") {
						await c.task({
							op: "handoff_task",
							id: "T-1",
							expectedVersion: c.snapshot().tasks!.rows[0]!.version,
							to: "other",
							note: "transfer during escalation",
						});
						return "escalated";
					}
					if (outcome === "late") await c.stop();
					return outcome === "late" ? "escalated" : outcome;
				});
				Object.defineProperty(c, "requestWorkerEscalation", {
					configurable: true,
					value: outcome === "assign" ? undefined : escalate,
				});
				try {
					await c.start();
					await until(() => parked(c, "worker-1") && parked(c, "other"));
					landFile(cwd, c.branch, "probe.cjs", "process.exit(1)");
					await c.reviewCandidate();
					if (outcome === "reviewer-owner") {
						await until(() => stage("route") && c.idle(), 15000, "coordinator routing");
						expect(current()?.repairs).toBe(0);
						expect(c.board.entries.find((e) => e.text.includes("BUG-1"))?.to).toEqual(["coordinator"]);
						expect(repairWakes).toEqual([]);
						return;
					}
					await until(() => stage("retest") && parked(c, "worker-1") && c.idle(), 15000, "first repair");
					if (outcome === "exit") await c.stopMember("inspect");
					await c.reviewCandidate();
					await until(
						() => stage("decide") && (outcome === "exit" || parked(c, "inspect")) && c.idle(),
						15000,
						"diagnosis",
					);
					if (["terminal", "unread", "exit"].includes(outcome)) {
						expect(current()?.diagnosis).toMatch(/reviewer/i);
						expect(c.snapshot().review?.reports).toHaveLength(outcome === "terminal" ? 2 : 0);
						expect(c.snapshot().members.find((m) => m.id === "inspect")?.wakes).toBe(outcome === "exit" ? 1 : 2);
						return;
					}
					expect(current()).toMatchObject({ repairs: 1, diagnosisUsed: true, diagnosis: "wrong fallback branch" });
					expect(c.snapshot().review?.reports).toHaveLength(0);
					c.setCoordinatorBusy(true);
					const ref = { id: "BUG-1", expectedVersion: current()!.version };
					if (outcome === "assign") {
						await expect(
							c.correction({ op: "route_correction", ...ref, action: "assign", to: "other" }),
						).rejects.toThrow(/handoff_task/);
						await c.task({
							op: "handoff_task",
							id: "T-1",
							to: "other",
							expectedVersion: c.snapshot().tasks!.rows[0]!.version,
							note: "fix recurrence",
						});
						await c.correction({ op: "route_correction", ...ref, action: "assign", to: "other" });
					} else {
						const decision = c.correction({ op: "route_correction", ...ref, action: "escalate" });
						if (outcome === "moved") {
							await expect(decision).rejects.toThrow(/Stale escalation/);
							expect(current()).toMatchObject({ repairs: 1, stage: "decide", escalation: "failed" });
							await c.correction({
								op: "route_correction",
								...ref,
								expectedVersion: current()!.version,
								action: "ask_user",
							});
							expect(repairWakes).toHaveLength(1);
							return;
						}
						if (outcome === "late") {
							await expect(decision).rejects.toThrow();
							expect(repairWakes).toHaveLength(1);
							return;
						}
						await decision;
						expect(escalate).toHaveBeenCalledExactlyOnceWith("worker-1", "BUG-1");
						if (outcome !== "escalated") {
							expect(current()).toMatchObject({ stage: "decide", repairs: 1 });
							expect(repairWakes).toHaveLength(1);
							return;
						}
					}
					c.setCoordinatorBusy(false);
					await until(() => stage("retest") && current()?.repairs === 2, 15000, "second repair");
					await c.reviewCandidate();
					await until(() => stage("guidance") && parked(c, "verifier"), 15000, "guidance");
					expect(repairWakes).toEqual(["worker-1", outcome === "assign" ? "other" : "worker-1"]);
					expect(notices.filter((n) => n.includes("BUG-1"))).toHaveLength(1);
					const stages = bugs(c)
						.history.map((t) => t.issue?.stage)
						.filter((s) => s && s !== "route");
					expect(stages.filter((s, n) => s !== stages[n - 1])).toEqual([
						"repair",
						"retest",
						"diagnose",
						"decide",
						"repair",
						"retest",
						"guidance",
					]);
					if (outcome === "assign") {
						await until(() => c.idle());
						c.setCoordinatorBusy(true);
						const retest = {
							op: "route_correction",
							id: "BUG-1",
							expectedVersion: current()!.version,
							action: "retest",
						} as const;
						await expect(c.correction(retest)).rejects.toThrow(/changed delivery/);
						landFile(cwd, c.branch, "probe.cjs", "// user fix\nprocess.exit(1)");
						await c.correction(retest);
						c.setCoordinatorBusy(false);
						await c.reviewCandidate();
						await until(() => stage("guidance") && parked(c, "verifier"), 15000, "user retest");
						expect(current()?.repairs).toBe(2);
						expect(repairWakes).toHaveLength(2);
						expect(notices.filter((n) => n.includes("BUG-1"))).toHaveLength(1);
					}
					expect(await c.stop()).toMatchObject({
						completion: {
							status: "incomplete",
							gaps: expect.arrayContaining([expect.objectContaining({ source: "correction", id: "BUG-1" })]),
						},
						corrections: { issues: [{ stage: "guidance", repairs: 2 }] },
					});
				} finally {
					Reflect.deleteProperty(c, "requestWorkerEscalation");
				}
			},
			90000,
		);
		it.each(["deadline", "budget"])(
			"corrections hold edits at the %s limit",
			async (limit) => {
				const { c, wake } = await checked(
					"folder",
					"process.exit(1)",
					{ corrections: true, criteria: [criterion] },
					{ budgetUsd: 10 },
				);
				const fallback = hook!;
				let restore: (() => void) | undefined;
				hook = (r) => {
					if (r.member === "verifier" && r.step === 2) {
						const spy =
							limit === "deadline"
								? vi.spyOn(c, "timeLeftMs").mockReturnValue(0)
								: vi.spyOn(c, "spent").mockReturnValue(10);
						restore = () => spy.mockRestore();
					}
					if (r.step === 3) restore?.();
					return fallback(r);
				};
				await wake(runCheck, failure);
				expect(bugs(c).issues).toMatchObject([
					{ stage: "guidance", repairs: 0, guidance: expect.stringMatching(new RegExp(limit, "i")) },
				]);
				expect(c.snapshot().members.find((m) => m.id === "worker-1")?.wakes).toBe(1);
			},
			60000,
		);
		it("corrections stop dispatch at attempt eight", async () => {
			const { c, wake } = await checked("folder", "process.exit(1)", { corrections: true });
			await wake(...Array(8).fill(runCheck), {
				...failure,
				args: { ...failure.args, binding: undefined, attemptId: "E-8" },
			});
			expect(bugs(c).issues).toMatchObject([{ stage: "guidance", repairs: 0 }]);
			expect(c.snapshot().members.find((m) => m.id === "worker-1")?.wakes).toBe(1);
		}, 60000);
		const checkCall = (checkId: string) => ({ tool: "run_verification_check", args: { checkId } });
		async function corrected(kind: "git" | "unborn" | "folder", standalone = false) {
			const checks = ["empty", "compat", "build"].map((id) => ({
				...check,
				id,
				required: standalone || id === "build",
			}));
			const criteria = standalone
				? undefined
				: [{ ...criterion, verification: { ...criterion.verification, checkIds: ["empty", "compat"] } }];
			const { c, wake, file, cwd } = await checked(
				kind,
				"process.exit(1)",
				{ corrections: true, checks, criteria },
				{ maxActiveTurns: 1 },
			);
			const fallback = hook!;
			const logs: string[] = [];
			hook = (r) => {
				if (r.member !== "worker-1" || !r.lastUser.includes("BUG-1") || !r.step) return fallback(r);
				logs.push(String(r.messages.at(-1)?.content));
				if (r.step === 2) {
					if (kind === "folder") writeFileSync(file, "console.log(5)");
					else landFile(cwd, c.branch, "probe.cjs", "console.log(5)");
				}
				if (r.step <= 2)
					return { tool: "submit_fix", args: { ...handoff, id: "BUG-1", expectedVersion: bugs(c).issues[0]!.version } };
				return { tool: "swarm_wait" };
			};
			await wake(checkCall("empty"), {
				...failure,
				args: { ...failure.args, binding: standalone ? undefined : binding },
			});
			await until(() => c.idle() && bugs(c).issues[0]?.stage === "retest", 15000, "landed handoff");
			expect(logs.join()).toContain("changed delivery");
			const ids = ["E-2", "E-3", "E-4"];
			const close = (attemptIds = ids) => ({
				tool: "close_correction",
				args: { id: "BUG-1", expectedVersion: bugs(c).issues[0]!.version, attemptIds, note: "observed five" },
			});
			const proof = standalone
				? { ...verdict("E-2"), args: { ...verdict("E-2").args, attemptIds: ids } }
				: { ...verified(), args: { ...verified().args, attemptIds: ids.slice(0, 2) } };
			const log = await wake(
				checkCall("build"),
				checkCall("empty"),
				checkCall("compat"),
				checkCall("build"),
				close(),
				proof,
				close([...ids].reverse()),
			);
			expect(log).toMatch(/order/i);
			expect(bugs(c).issues[0]?.stage).toBe("retest");
			expect((await c.finishCheck()).join()).toContain("correction/BUG-1");
			await until(() => c.idle());
			c.setCoordinatorBusy(true);
			await expect(
				c.correction({ op: "close_correction", ...close().args, revision: bugs(c).issues[0]!.fix!.token }),
			).rejects.toThrow(/verifier/);
			c.setCoordinatorBusy(false);
			await wake(close());
			expect(bugs(c).issues[0]).toMatchObject({
				stage: "closed",
				repairs: 1,
				closure: { attemptIds: ids, verifier: "verifier" },
			});
			return { c, wake, cwd, file, close };
		}
		it.each(["git", "unborn", "folder"] as const)(
			"corrections close only with ordered live evidence (%s)",
			async (kind) => {
				const { c } = await corrected(kind, kind === "unborn");
				const terminal = readFileSync(join(c.runDir, "evidence.jsonl"), "utf8")
					.trim()
					.split("\n")
					.map((row) => JSON.parse(row))
					.filter((r) => r.event === "terminal");
				expect(terminal.map((r) => r.checkId)).toEqual(["empty", "empty", "compat", "build"]);
				const result = (await c.finish("verified")) as RunResults;
				expect(result.completion?.status).toBe("complete");
				expect(result.corrections?.issues[0]).toMatchObject({
					stage: "closed",
					closure: { revision: result.completion?.revision, verifier: "verifier", attemptIds: ["E-2", "E-3", "E-4"] },
				});
			},
			60000,
		);
		it("corrections preserve unrelated closure through an approved scope edit and withdraw proof on lost export", async () => {
			const { c } = await corrected("folder");
			const view = await c.listAcceptance();
			c.amendAcceptance({
				action: "add",
				runId: c.runId,
				serial: view.serial,
				criteriaVersion: view.criteriaVersion,
				criterionId: "AC-2",
				criterionRevision: 0,
				criterion: {
					...criterion,
					id: "AC-2",
					mandatory: false,
					verification: { ...criterion.verification, checkIds: ["empty"] },
				},
			});
			expect(bugs(c).issues[0]?.stage).toBe("closed");
			await until(() => c.idle());
			const cwd = resolve(c.runDir, "../../..");
			const dir = join(cwd, "swarm-output", c.runId, "worker-1");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "probe.cjs"), "user copy");
			const result = (await c.finish("verified")) as RunResults;
			expect(result.completion?.status).toBe("incomplete");
			expect(result.completion?.gaps).toContainEqual(expect.objectContaining({ source: "correction", id: "BUG-1" }));
		}, 60000);
		it("corrections keep optional failures from blocking mandatory closure", async () => {
			const checks = [
				{ ...check, id: "optional", required: false },
				{ ...check, id: "mandatory" },
			];
			const { c, wake, file } = await checked(
				"folder",
				"process.exit(1)",
				{
					corrections: true,
					checks,
					criteria: [
						{ ...criterion, mandatory: false, verification: { ...criterion.verification, checkIds: ["optional"] } },
						{ ...criterion, id: "AC-2", verification: { ...criterion.verification, checkIds: ["mandatory"] } },
					],
				},
				{ maxActiveTurns: 1 },
			);
			const fallback = hook!;
			hook = (r) => {
				if (r.member !== "worker-1" || !r.step) return fallback(r);
				if (r.step === 1) writeFileSync(file, "console.log(5)");
				if (r.step <= 2) {
					const issue = bugs(c).issues[r.step - 1]!;
					return { tool: "submit_fix", args: { ...handoff, id: issue.id, expectedVersion: issue.version } };
				}
				return { tool: "swarm_wait" };
			};
			await wake(checkCall("optional"), failure, checkCall("mandatory"), {
				...failure,
				args: { ...failure.args, attemptId: "E-2", binding: { ...binding, criterionId: "AC-2" } },
			});
			await until(() => c.idle() && bugs(c).issues.filter((i) => i.stage === "retest").length === 2);
			await wake(checkCall("mandatory"), verified("E-3", "AC-2"), {
				tool: "close_correction",
				args: { id: "BUG-2", expectedVersion: bugs(c).issues[1]!.version, attemptIds: ["E-3"], note: "observed five" },
			});
			expect(await c.finishCheck()).toEqual([]);
			expect(bugs(c).issues.map((i) => i.stage)).toEqual(["retest", "closed"]);
		}, 60000);
		it("corrections withdraw stale same-token proof, require a new closure after drift and never charge another repair", async () => {
			const { c, wake, file, close } = await corrected("folder");
			const v = (c as unknown as { verification: import("../src/controller/verification.ts").Verification })
				.verification;
			const latest = v.latest.bind(v);
			const spy = vi
				.spyOn(v, "latest")
				.mockImplementation((id, b) => (id === "empty" ? { ...latest(id, b)!, stale: true } : latest(id, b)));
			const eligible = vi.spyOn(v, "eligible").mockReturnValue(false);
			expect((await c.finishCheck()).join()).toContain("correction/BUG-1");
			spy.mockRestore();
			eligible.mockRestore();
			writeFileSync(file, "console.log(5) // unrelated");
			expect((await c.finishCheck()).join()).toContain("correction/BUG-1");
			const ids = ["E-5", "E-6", "E-7"];
			await wake(
				checkCall("empty"),
				checkCall("compat"),
				checkCall("build"),
				{ ...verified(), args: { ...verified().args, attemptIds: ids.slice(0, 2) } },
				close(ids),
			);
			expect(bugs(c).issues[0]).toMatchObject({ stage: "closed", repairs: 1 });
			writeFileSync(file, "process.exit(1)");
			await wake(checkCall("empty"));
			expect((await c.finishCheck()).join()).toContain("correction/BUG-1");
			expect(bugs(c).issues[0]?.repairs).toBe(1);
		}, 60000);
		it.each(["tasks.json", "corrections.json"])(
			"corrections hold dispatch until %s is durable",
			async (name) => {
				const { c, wake } = await checked("folder", "process.exit(1)", {
					corrections: true,
					criteria: [criterion],
					tasks: [{ ...tracked[0]!, owner: "worker-1" }],
				});
				await wake(runCheck);
				const path = join(c.runDir, name);
				const alerts = () => c.board.entries.filter((e) => e.text.includes("BUG-1") && e.to.includes("worker-1"));
				renameSync(path, `${path}.old`);
				mkdirSync(path);
				try {
					expect(await wake(failure)).toMatch(/not saved|save failed/);
					expect(alerts()).toHaveLength(0);
					if (name === "corrections.json") expect((await c.finishCheck()).join()).toContain("correction/ledger");
				} finally {
					rmSync(path, { recursive: true });
					renameSync(`${path}.old`, path);
				}
				await wake(failure, failure);
				expect(alerts()).toHaveLength(1);
				expect(bugs(c).issues).toMatchObject([{ id: "BUG-1", stage: "repair", repairs: 1 }]);
			},
			60000,
		);
		it("corrections without a reviewer or escalation host leave a coordinator decision", async () => {
			const { c, wake, file } = await checked(
				"folder",
				"process.exit(1)",
				{ corrections: true, criteria: [criterion] },
				{ maxActiveTurns: 1 },
			);
			const fallback = hook!;
			hook = (r) => {
				if (r.member === "worker-1" && r.step === 1 && r.lastUser.includes("BUG-1")) {
					writeFileSync(file, "// attempted fix\nprocess.exit(1)");
					return { tool: "submit_fix", args: { ...handoff, id: "BUG-1", expectedVersion: bugs(c).issues[0]!.version } };
				}
				return fallback(r);
			};
			await wake(runCheck, failure);
			await until(() => c.idle() && bugs(c).issues[0]?.stage === "retest", 15000);
			const log = await wake(runCheck, runCheck, { ...failure, args: { ...failure.args, attemptId: "E-2" } });
			expect(log).toContain("Classify E-2");
			await until(() => c.idle());
			const current = () => bugs(c).issues[0]!;
			expect(current()).toMatchObject({
				stage: "decide",
				diagnosisUsed: true,
				diagnosis: expect.stringMatching(/reviewer/),
			});
			c.setCoordinatorBusy(true);
			Object.defineProperty(c, "requestWorkerEscalation", { configurable: true, value: undefined });
			try {
				await c.correction({
					op: "route_correction",
					id: "BUG-1",
					expectedVersion: current().version,
					action: "escalate",
				});
				expect(current()).toMatchObject({ stage: "decide", repairs: 1, escalation: "unavailable" });
				await c.correction({
					op: "route_correction",
					id: "BUG-1",
					expectedVersion: current().version,
					action: "ask_user",
				});
				expect(current().stage).toBe("guidance");
			} finally {
				Reflect.deleteProperty(c, "requestWorkerEscalation");
				c.setCoordinatorBusy(false);
			}
		}, 60000);
		it.each(["transfer", "return", "stale", "waiver", "mention"])(
			"corrections follow the current task owner (%s)",
			async (action) => {
				const base = plan();
				const { c, wake } = await checked(
					"git",
					"process.exit(1)",
					{
						criteria: [criterion],
						corrections: true,
						tasks: [{ ...tracked[0]!, owner: "worker-1" }],
						members: [...base.members, { ...base.members[1]!, id: "other" }],
					},
					{ maxActiveTurns: 1 },
				);
				await until(() => parked(c, "other"));
				const fallback = hook!;
				const prompts: string[] = [];
				let release!: () => void;
				const barrier = new Promise<void>((done) => {
					release = done;
				});
				hook = (r) => {
					if (r.member === "verifier" && r.step === 3) return { ...fallback(r)!, waitFor: barrier };
					if (!r.step && r.member !== "verifier" && r.lastUser.includes("submit_fix")) prompts.push(r.member);
					return fallback(r);
				};
				const run = wake(runCheck, failure);
				try {
					await until(() => existsSync(join(c.runDir, "corrections.json")) && bugs(c).issues[0]?.stage === "repair");
					c.setCoordinatorBusy(true);
					if (action === "transfer" || action === "return") {
						for (const to of action === "return" ? ["other", "worker-1"] : ["other"])
							await c.task({
								op: "handoff_task",
								id: "T-1",
								expectedVersion: c.snapshot().tasks!.rows[0]!.version,
								to,
								note: "fix empty input",
							});
					} else if (action === "waiver") waive(c);
					else {
						const v = (c as unknown as { verification: import("../src/controller/verification.ts").Verification })
							.verification;
						const r = v.get("E-1")!;
						vi.spyOn(v, "latest").mockReturnValue({ ...r, stale: true });
						if (action === "mention") c.board.postSync("coordinator", { text: "@worker-1 ordinary question" });
					}
				} finally {
					release();
					c.setCoordinatorBusy(false);
				}
				await run;
				await until(() => c.idle());
				expect(prompts).toEqual(action === "transfer" ? ["other"] : action === "return" ? ["worker-1"] : []);
				expect(c.snapshot().members.find((m) => m.id === "worker-1")?.wakes).toBe(
					action === "mention" || action === "return" ? 2 : 1,
				);
				expect(c.snapshot().members.find((m) => m.id === "other")?.wakes).toBe(action === "transfer" ? 2 : 1);
			},
			60000,
		);
		it("corrections stay off in default checked runs", async () => {
			const from = stub.requests.length;
			const { c, wake } = await checked("folder", "process.exit(1)");
			await wake(runCheck);
			expect(c.holdTaskForCorrection("T-1")).toBe(false);
			expect(stub.requests.slice(from).flatMap((r) => r.tools.map((t) => t.name))).not.toContain("list_corrections");
			expect(await c.stop()).not.toHaveProperty("corrections");
			expect(existsSync(join(c.runDir, "corrections.json"))).toBe(false);
		}, 60000);
		it("routes approved edits only to affected members, rebriefs replacements and fences old reports", async () => {
			const extra = { ...plan().members[1]!, id: "other" };
			const scopeChanged = vi.fn(() => ["worker-1"]);
			const { c } = await checked(
				"git",
				undefined,
				{ criteria: [criterion], members: [...plan().members, extra] },
				{ board: { wake: ["channel", "thread"] } },
				scopeChanged,
			);
			await until(() => parked(c, "other"));
			const view = await c.listAcceptance();
			expect(c.coordinatorWake()).toMatch(/report_acceptance.*AC-1.*list_acceptance/s);
			expect(c.finishRule()).not.toContain("submit_verification");
			const baseline = JSON.parse(readFileSync(join(c.runDir, "plan.json"), "utf8"));
			const other = () => c.snapshot().members.find((m) => m.id === "other")!.wakes;
			const before = other();
			c.amendAcceptance({
				runId: c.runId,
				serial: view.serial,
				criteriaVersion: 1,
				criterionId: "AC-1",
				criterionRevision: 1,
				action: "edit",
				criterion: { ...criterion, expected: "five not six @other" },
			});
			expect(scopeChanged).toHaveBeenCalledExactlyOnceWith({
				criteriaVersion: 2,
				affected: [{ criterionId: "AC-1", criterionRevision: 2, oldOwner: "worker-1", owner: "worker-1" }],
			});
			expect(c.board.entries.at(-1)?.to).toEqual(["worker-1", "verifier"]);
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			expect(other()).toBe(before);
			expect(JSON.parse(readFileSync(join(c.runDir, "plan.json"), "utf8"))).toEqual(baseline);
			const state = c as unknown as {
				provider: CandidateProvider;
				server: { path: string };
				members: Map<string, { capability: string; admitted?: number }>;
			};
			hook = (r) => (!r.step ? { tool: "read_board", delayMs: 1500 } : { tool: "swarm_wait" });
			const member = state.members.get("worker-1")!;
			const client = new BoardClient(state.server.path, "worker-1", member.capability);
			try {
				c.wake("worker-1");
				await until(() => !!member.admitted);
				const req = {
					op: "report_acceptance" as const,
					kind: "implemented" as const,
					criterionId: "AC-1",
					expectedCriterionRevision: 2,
					revision: view.revision!.token,
					note: "ready",
				};
				await expect(client.request({ ...req, kind: "gap" })).rejects.toThrow(/Unauthorized/);
				let release!: () => void;
				const barrier = new Promise<void>((resolve) => {
					release = resolve;
				});
				const observe = state.provider.observe.bind(state.provider);
				const spy = vi.spyOn(state.provider, "observe").mockImplementationOnce(async () => {
					await barrier;
					return observe();
				});
				const late = expect(client.request(req)).rejects.toThrow(/expired|closed/);
				await until(() => spy.mock.calls.length > 0);
				const replacing = c.replace("worker-1");
				await until(() => !member.admitted);
				release();
				await late;
				await replacing;
				await until(() => parked(c, "worker-1"));
				expect(stub.requests.findLast((r) => r.member === "worker-1")?.system).toContain("AC-1 r2 @worker-1 pending");
				expect(c.snapshot().acceptance?.serial).toBe(1);
			} finally {
				client.close();
			}
		}, 60000);

		const verified = (id = "E-1", criterionId = "AC-1", expectedCriterionRevision = 1) => ({
			tool: "report_acceptance",
			args: { criterionId, expectedCriterionRevision, kind: "verified", note: "observed five", attemptIds: [id] },
		});
		const waive = (c: SwarmController, criterionId = "AC-1") => {
			const view = c.snapshot().acceptance!;
			return c.amendAcceptance({
				action: "waive",
				runId: c.runId,
				serial: view.serial,
				criteriaVersion: view.criteriaVersion,
				criterionId,
				criterionRevision: 1,
				reason: "explicitly deferred",
			});
		};
		const tracked = [{ id: "T-1", description: "integrate", owner: "coordinator", criteria: ["AC-1"] }];
		const submitTask = (c: SwarmController, expectedVersion: number, contributions?: string[]) =>
			c.task({
				op: "complete_task",
				id: "T-1",
				expectedVersion,
				note: "Integrated probe",
				...(contributions ? { contributions } : {}),
			});
		async function beginTask(c: SwarmController) {
			c.setCoordinatorBusy(true);
			await c.task({ op: "claim_task", id: "T-1", expectedVersion: 1 });
			await c.task({ op: "update_task", id: "T-1", expectedVersion: 2, action: "start" });
		}
		it("task closure requires landed current scoped proof, not drafts, waiver or prose; reruns and drift retain history", async () => {
			const { c, cwd, head, wake } = await checked("git", "console.log(5)", { criteria: [criterion], tasks: tracked });
			await beginTask(c);
			const own = c.snapshot().plan.members.find((m) => m.id === "worker-1")!.workspace.branch!;
			const draft = landFile(cwd, own, "unlanded", "draft");
			await expect(submitTask(c, 3, [draft.slice(0, 10)])).rejects.toThrow(/full commit/);
			expect(await submitTask(c, 3, [draft])).toMatchObject({
				data: { row: { state: "review", submission: { contributions: [{ status: "draft" }] }, trackingOnly: true } },
			});
			c.board.postSync("verifier", { kind: "result", text: "T-1 AC-1 verified, signed off" });
			waive(c);
			const list = () => c.task({ op: "list_tasks" });
			expect(await list()).toMatchObject({ data: { rows: [{ state: "review", version: 4 }] } });
			await wake(runCheck, verified());
			expect(await list()).toMatchObject({ data: { rows: [{ state: "review", version: 4 }] } });
			await expect(submitTask(c, 4)).rejects.toThrow(/not allowed/);
			const landed = landFile(cwd, c.branch, "next", "new");
			expect(await submitTask(c, 4, [head!, landed])).toMatchObject({
				data: {
					row: {
						state: "review",
						submission: {
							revision: { commit: landed },
							contributions: [{ status: "delivered" }, { status: "delivered" }],
						},
					},
				},
			});
			await wake(runCheck, verified("E-2"));
			expect(await list()).toMatchObject({
				data: { rows: [{ state: "verified", version: 6, verdict: { assessments: [{ attemptIds: ["E-2"] }] } }] },
			});
			expect(await submitTask(c, 6)).toMatchObject({ data: { row: { state: "done" } } });
			await wake(runCheck);
			expect(await list()).toMatchObject({
				data: {
					rows: [
						{
							state: "review",
							stale: true,
							version: 8,
							history: expect.arrayContaining([
								expect.objectContaining({
									verdict: expect.objectContaining({ revision: expect.objectContaining({ commit: landed }) }),
								}),
							]),
						},
					],
				},
			});
			await wake(verified("E-3"));
			const next = landFile(cwd, c.branch, "third", "new");
			const file = join(c.runDir, "tasks.json");
			const before = readFileSync(file, "utf8");
			expect(await list()).toMatchObject({ data: { rows: [{ state: "review", stale: true, version: 10 }] } });
			expect(c.snapshot().tasks?.rows[0]).toMatchObject({ state: "review", stale: true, version: 10 });
			expect(readFileSync(file, "utf8")).toBe(before);
			await expect(submitTask(c, 9)).rejects.toThrow(/v10/);
			await wake(runCheck, verified("E-4"));
			expect(await list()).toMatchObject({ data: { rows: [{ state: "review", stale: true }] } });
			expect(await submitTask(c, 10, [next])).toMatchObject({ data: { row: { state: "verified", version: 12 } } });
			await submitTask(c, 12);
			c.board.subscribe((e) => {
				if (e.from === "coordinator" && e.kind === "result") landFile(cwd, c.branch, "late", "changed");
			});
			const result = (await c.finish("ready")) as RunResults;
			expect(result.tasks).toMatchObject({
				counts: { unfinished: 1, stale: 1 },
				rows: [{ state: "review", owner: "coordinator" }],
			});
			expect(result.completion?.status).toBe("incomplete");
			const final = c.snapshot().tasks!;
			expect(final.rows[0]).toMatchObject({ state: "review", stale: true, submission: { note: "Integrated probe" } });
			final.rows[0]!.submission!.note = "tampered";
			expect(c.snapshot().tasks?.rows[0]?.submission?.note).toBe("Integrated probe");
			const frozen = JSON.stringify(result.tasks);
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 1 });
			expect(JSON.stringify(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).tasks)).toBe(frozen);
		}, 90000);

		it("keeps a task closed when the verifier clarifies a note for the same passing attempt", async () => {
			const { c, wake } = await checked("folder", "console.log(5)", { criteria: [criterion], tasks: tracked });
			await beginTask(c);
			await submitTask(c, 3);
			await wake(runCheck, verified());
			expect(await submitTask(c, 5)).toMatchObject({ data: { row: { state: "done" } } });
			const report = verified();
			await wake({ ...report, args: { ...report.args, note: "observed five on stdout" } });
			expect(((await c.finish("ready")) as RunResults).tasks).toMatchObject({
				counts: { unfinished: 0 },
				rows: [{ state: "done", verdict: { assessments: [{ assessmentId: "A-2", attemptIds: ["E-1"] }] } }],
			});
		}, 60000);

		it("fails closed on task projection I/O errors without reverting the accepted assessment or subsequent gap", async () => {
			const { c, wake } = await checked("git", "console.log(5)", { criteria: [criterion], tasks: tracked });
			await beginTask(c);
			await submitTask(c, 3);
			const path = join(c.runDir, "tasks.json");
			renameSync(path, `${path}.old`);
			mkdirSync(path);
			try {
				await wake(runCheck, verified());
				expect(c.snapshot().acceptance?.counts.verified).toBe(1);
				expect(c.snapshot().tasks).toMatchObject({ gap: true, rows: [{ state: "review", stale: true }] });
				expect(await c.task({ op: "list_tasks" })).toMatchObject({
					data: { gap: expect.stringContaining("not saved"), rows: [{ state: "review" }] },
				});
				await expect(submitTask(c, 5)).rejects.toThrow(/not saved/);
				await wake({
					tool: "report_acceptance",
					args: { kind: "gap", criterionId: "AC-1", expectedCriterionRevision: 1, note: "case missing" },
				});
				expect(await c.task({ op: "list_tasks" })).toMatchObject({ data: { rows: [{ state: "changes_requested" }] } });
			} finally {
				rmSync(path, { recursive: true, force: true });
				renameSync(`${path}.old`, path);
			}
			expect(await c.stop()).toMatchObject({ tasks: { rows: [{ state: "changes_requested", gapIds: ["A-2"] }] } });
			expect(c.snapshot().tasks).toMatchObject({ gap: false, rows: [{ state: "changes_requested", gapIds: ["A-2"] }] });
			expect(JSON.parse(readFileSync(path, "utf8")).rows[0].state).toBe("changes_requested");
		}, 60000);

		it("rechecks authority, task version and source after awaited observations", async () => {
			const { c, cwd } = await checked("git", "console.log(5)", { criteria: [criterion], tasks: tracked });
			await beginTask(c);
			const provider = (c as unknown as { provider: CandidateProvider }).provider;
			const original = provider.observe.bind(provider);
			const observe = vi.spyOn(provider, "observe");
			expect(c.snapshot().tasks?.rows[0]?.state).toBe("in_progress");
			expect(observe).not.toHaveBeenCalled();
			observe.mockImplementationOnce(async () => {
				const before = await original();
				landFile(cwd, c.branch, "late", "late");
				return before;
			});
			await expect(submitTask(c, 3)).rejects.toThrow(/Delivery changed/);
			const stale = submitTask(c, 3);
			c.setCoordinatorBusy(false);
			c.setCoordinatorBusy(true);
			await expect(stale).rejects.toThrow(/turn/);
			const racing = submitTask(c, 3);
			await c.task({
				op: "handoff_task",
				id: "T-1",
				to: "worker-1",
				expectedVersion: 3,
				note: "integrated probe, finish in probe.cjs",
			});
			await expect(racing).rejects.toThrow(/v4/);
			expect(await c.task({ op: "list_tasks" })).toMatchObject({
				data: { rows: [{ state: "in_progress", owner: "worker-1" }] },
			});
		}, 60000);

		it("reopens only scoped tasks on explicit gaps and amendments, never changes criterion owner or duplicates wakes", async () => {
			const { c, wake } = await checked("unborn", "console.log(5)", {
				criteria: [criterion, { ...criterion, id: "AC-2" }],
				tasks: [
					...tracked,
					{ id: "T-2", description: "related", criteria: ["AC-1"], owner: "worker-1" },
					{ id: "T-3", description: "unrelated", criteria: ["AC-2"] },
				],
			});
			await beginTask(c);
			await submitTask(c, 3);
			await c.task({ op: "claim_task", id: "T-3", expectedVersion: 1 });
			await wake({
				tool: "report_acceptance",
				args: { kind: "gap", criterionId: "AC-1", expectedCriterionRevision: 1, note: "five missing" },
			});
			expect(await c.task({ op: "list_tasks", id: "T-1" })).toMatchObject({
				data: { rows: [{ state: "changes_requested", gapIds: ["A-1"] }] },
			});
			await c.task({ op: "update_task", id: "T-1", action: "resume", expectedVersion: 5 });
			await submitTask(c, 6);
			await wake(runCheck, verified());
			const before = c.board.last;
			c.amendAcceptance({
				action: "edit",
				serial: c.snapshot().acceptance!.serial,
				runId: c.runId,
				criteriaVersion: 1,
				criterionId: "AC-1",
				criterionRevision: 1,
				criterion: { ...criterion, expected: "returns six" },
			});
			const posts = c.board.entries.filter((e) => e.seq > before && e.text.includes("Criteria v2"));
			expect(posts).toHaveLength(1);
			expect(posts[0]?.to.sort()).toEqual(["coordinator", "verifier", "worker-1"]);
			expect(c.snapshot().acceptance?.rows[0]?.criterion.owner).toBe("worker-1");
			expect(await c.task({ op: "list_tasks" })).toMatchObject({
				data: {
					rows: [
						{ state: "changes_requested", scope: { "AC-1": 2 } },
						{ state: "todo", owner: "worker-1", scope: { "AC-1": 2 } },
						{ state: "claimed", version: 2 },
					],
				},
			});
		}, 60000);

		it("task freshness tracks folder modes, conflicting worker files and skipped exports", async () => {
			const extra = { ...folderPlan().members[1]!, id: "extra" };
			const { c, wake, file, cwd } = await checked("folder", "console.log(5)", {
				criteria: [criterion],
				tasks: tracked,
				members: [...folderPlan().members, extra],
			});
			await beginTask(c);
			expect(await submitTask(c, 3)).toMatchObject({
				data: { row: { state: "review", trackingOnly: true }, unavailable: expect.stringMatching(/empty/) },
			});
			const second = join(c.runDir, "folders", "extra", "probe.cjs");
			writeFileSync(second, "different");
			expect(await c.task({ op: "list_tasks" })).toMatchObject({
				data: { unavailable: expect.stringMatching(/Conflicting/) },
			});
			cpSync(file, second);
			await expect(submitTask(c, 4, ["probe.cjs"])).rejects.toThrow(/worker folder/);
			await submitTask(c, 4);
			await wake(runCheck, verified());
			await submitTask(c, 6);
			for (const f of [file, second]) chmodSync(f, 0o755);
			expect(await c.task({ op: "list_tasks" })).toMatchObject({
				data: { rows: [{ state: "review", stale: true, version: 8 }] },
			});
			await submitTask(c, 8);
			await wake(runCheck, verified("E-2"));
			await submitTask(c, 10);
			const out = join(cwd, "swarm-output", c.runId, "worker-1");
			mkdirSync(out, { recursive: true });
			cpSync(file, join(out, "probe.cjs"));
			expect(await c.finish("checked")).toMatchObject({
				tasks: {
					unavailable: expect.stringContaining("not copied"),
					counts: { stale: 1 },
					rows: [{ state: "review" }],
				},
				completion: { status: "incomplete" },
			});
		}, 90000);

		it("does not replace failed required evidence with a board post, successful Bash, or a criterion waiver", async () => {
			const { c, wake } = await checked("git", "process.exit(3)", { criteria: [criterion] });
			const reply = await wake(
				runCheck,
				{ tool: "bash", args: { command: "cd judgment-*/workspace && git status" } },
				{ tool: "post_message", args: { kind: "result", text: "Verified AC-1! @coordinator" } },
				verified(),
			);
			expect(reply).toContain("working tree clean");
			expect(reply).toContain("eligible passes");
			expect((await c.finishCheck()).join()).toContain("acceptance/AC-1");
			waive(c);
			const refusal = (await c.finish("ok")) as FinishRefusal;
			expect(refusal.refused).toContain("probe: failed");
			expect(refusal.refused).not.toContain("acceptance/AC-1");
			expect(await c.finish("blocked", "cannot repair now")).toMatchObject({
				outcome: "done",
				completion: { status: "incomplete" },
				acceptance: {
					counts: { verified: 0, waived: 1 },
					rows: [{ status: "waived", waiver: { actor: "user", reason: "explicitly deferred" } }],
				},
			});
		}, 60000);
		it("requires judgment after each admission, leaves optional misses visible and preserves final facts", async () => {
			const marker = join(mkdtempSync(join(tmpdir(), "probe-")), "fail");
			const { c, wake } = await checked(
				"git",
				`if(require('fs').existsSync(${JSON.stringify(marker)})) process.exit(1);console.log(5)`,
				{ criteria: [criterion, { ...criterion, id: "AC-2", mandatory: false }] },
			);
			expect(await wake({ tool: "list_acceptance" }, runCheck)).toContain("criterionRevision");
			expect((await c.finishCheck()).join()).toMatch(/acceptance\/AC-1.*assessment needed/);
			expect(await wake(verified())).toContain("observed five");
			expect(await c.finishCheck()).toEqual([]);
			writeFileSync(marker, "fail");
			await wake(runCheck);
			expect((await c.finishCheck()).join()).toMatch(/failed.*AC-1.*recheck needed/);
			rmSync(marker);
			expect(await wake(runCheck, verified())).toContain("eligible passes");
			expect((await c.finishCheck()).join()).toContain("AC-1");
			await wake(verified("E-3"));
			await c.replace("verifier");
			await until(() => parked(c, "verifier"));
			c.setCoordinatorBusy(true);
			const first = c.finish("verified");
			expect(await c.finish("duplicate")).toHaveProperty("refused");
			const result = (await first) as RunResults;
			expect(result).toMatchObject({
				completion: { status: "complete", gaps: [] },
				acceptance: {
					criteriaVersion: 1,
					counts: { verified: 1, waived: 0, outstanding: 1 },
					rows: [
						{ status: "verified", assessment: { attemptIds: ["E-3"] } },
						{ status: "pending", reason: "verifier assessment needed" },
					],
				},
			});
			expect(result.verification).not.toHaveProperty("judgment");
			expect(() => waive(c)).toThrow(/ending/);
			const original = JSON.stringify(result.acceptance);
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 2 });
			expect(JSON.stringify(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).acceptance)).toBe(
				original,
			);
		}, 90000);
		it("allows a waived binding without running its non-global check; a failed board notification cannot undo it", async () => {
			const { c } = await checked("git", undefined, { criteria: [criterion], checks: [{ ...check, required: false }] });
			expect((await c.finishCheck()).join()).toMatch(/AC-1.*not_run/);
			vi.spyOn(c.board, "postSync").mockImplementationOnce(() => {
				throw new Error("notification failed");
			});
			expect(waive(c)).toContain("Saved; board notification failed");
			expect(await c.finish("deferred")).toMatchObject({
				completion: { status: "complete-with-waivers", gaps: [] },
				verification: { checks: [{ state: "not_run" }] },
				acceptance: { counts: { verified: 0, waived: 1, outstanding: 0 } },
			});
		}, 60000);
		it("keeps adjacent evidence usable on same-source scope changes but never transfers a pass to another delivery", async () => {
			const { c, wake, cwd } = await checked("unborn", "console.log(5)", {
				criteria: [criterion, { ...criterion, id: "AC-2" }],
			});
			await wake(runCheck, verified(), verified("E-1", "AC-2"));
			expect(await c.finishCheck()).toEqual([]);
			c.amendAcceptance({
				action: "edit",
				runId: c.runId,
				criteriaVersion: 1,
				serial: 2,
				criterionId: "AC-1",
				criterionRevision: 1,
				criterion: { ...criterion, verification: { procedure: "read result", checkIds: ["fresh"] } },
				check: { ...check, id: "fresh", required: false },
			});
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			expect(await c.finishCheck()).toEqual([expect.stringMatching(/AC-1.*fresh: not_run/)]);
			await wake({ tool: "run_verification_check", args: { checkId: "fresh" } }, verified("E-2", "AC-1", 2));
			expect(await c.finishCheck()).toEqual([]);
			c.board.subscribe((e) => {
				if (e.from === "coordinator" && e.kind === "result") landFile(cwd, c.branch, "late", "drift");
			});
			const result = (await c.finish("all done")) as RunResults;
			expect(result).toMatchObject({
				completion: { status: "incomplete" },
				acceptance: { criteriaVersion: 2, counts: { verified: 0, outstanding: 2 } },
			});
			expect(result.completion?.gaps.filter((g) => g.source === "acceptance").map((g) => g.id)).toEqual([
				"AC-1",
				"AC-2",
			]);
		}, 60000);
		it("stales folder verdicts on coverage, conflicts, permissions and content; identical skipped exports remain incomplete", async () => {
			const extra = { ...folderPlan().members[1]!, id: "extra" };
			const { c, wake, cwd, file } = await checked("folder", "console.log(5)", {
				criteria: [criterion],
				members: [...folderPlan().members, extra],
			});
			const second = join(c.runDir, "folders", "extra", "probe.cjs");
			cpSync(file, second);
			await wake(runCheck, verified());
			expect(await c.finishCheck()).toEqual([]);
			rmSync(second);
			expect((await c.finishCheck()).join()).toMatch(/empty.*AC-1.*stale/);
			writeFileSync(second, "different");
			expect((await c.finishCheck()).join()).toMatch(/Conflicting.*AC-1/);
			cpSync(file, second);
			await wake(runCheck, verified("E-2"));
			expect(await c.finishCheck()).toEqual([]);
			for (const path of [file, second]) chmodSync(path, 0o755);
			c.runMonitor();
			await until(() => c.snapshot().acceptance?.counts.verified === 0);
			for (const path of [file, second]) writeFileSync(path, "console.log(5);\n");
			await wake(runCheck, verified("E-3"));
			expect(await c.finishCheck()).toEqual([]);
			const out = join(cwd, "swarm-output", c.runId, "worker-1");
			mkdirSync(out, { recursive: true });
			cpSync(file, join(out, "probe.cjs"));
			const result = (await c.finish("checked")) as RunResults;
			expect(result.completion).toMatchObject({
				status: "incomplete",
				gaps: expect.arrayContaining([expect.objectContaining({ id: "export" })]),
			});
			expect(result.output?.skipped).toContain("worker-1/probe.cjs");
		}, 90000);
		it("retains unmet criteria through timed final and user stop during an in-flight check and finish", async () => {
			const { c } = await checked("git", undefined, { criteria: [criterion], tasks: tracked });
			c.finalRound();
			expect(() => waive(c)).toThrow(/ending/);
			expect(await c.finish("deadline")).toMatchObject({
				outcome: "done",
				tasks: { counts: { unfinished: 1 } },
				completion: { status: "incomplete" },
				acceptance: { counts: { outstanding: 1 } },
			});
			const { c: other } = await checked("git", "setTimeout(()=>{},10000)", { criteria: [criterion], tasks: tracked });
			hook = (r) => (!r.step ? runCheck : { tool: "swarm_wait" });
			other.wake("verifier");
			await until(() => existsSync(join(other.runDir, "evidence.jsonl")));
			const pending = other.finish("not ready");
			expect(await other.stop()).toMatchObject({
				outcome: "stopped",
				tasks: { counts: { unfinished: 1 } },
				completion: { status: "incomplete" },
				acceptance: { counts: { outstanding: 1 } },
				verification: { checks: [{ eligible: false }] },
			});
			expect(await pending).toHaveProperty("refused");
		}, 90000);

		it.each(["deadline", "final announcement", "blocker", "stuck"])(
			"finishes cleanup and saves incomplete results despite board failure during %s shutdown",
			async (reason) => {
				const { c } = await checked("folder");
				if (reason === "deadline") {
					let active = false;
					hook = () => {
						active = true;
						return { tool: "swarm_wait", delayMs: 2000 };
					};
					c.finalRound();
					await until(() => active);
				}
				renameSync(c.board.file, `${c.board.file}.old`);
				mkdirSync(c.board.file);
				if (reason === "final announcement") c.finalRound();
				if (reason === "stuck") {
					for (let i = 0; i < 3; i++) {
						c.setCoordinatorBusy(true);
						await c.finish("missing evidence");
					}
				} else {
					await c.finish("incomplete", reason === "blocker" ? "cannot run checks" : undefined);
				}
				const saved = JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8"));
				expect(saved).toMatchObject({
					outcome: reason === "stuck" ? "stopped" : "done",
					completion: { status: "incomplete" },
					output: { copied: ["worker-1/probe.cjs"] },
				});
				expect(await c.stop()).toMatchObject({ outcome: saved.outcome });
			},
			60000,
		);

		it("refuses failed approved command despite git status, result post and confident verdict", async () => {
			const { c, wake, head } = await checked("git", "process.exit(4)");
			const reply = await wake(
				runCheck,
				{ tool: "bash", args: { command: "cd judgment-*/workspace && git status" } },
				{ tool: "post_message", args: { text: `@coordinator tests pass ${head}`, kind: "result" } },
				verdict("E-1"),
			);
			expect(reply).toContain("working tree clean");
			expect(reply).toContain("eligible passes");
			expect(((await c.finish("ok")) as FinishRefusal).refused).toContain("probe: failed");
			const result = (await c.finish("done", "dependency unavailable")) as RunResults;
			expect(result).toMatchObject({
				outcome: "done",
				completion: { status: "incomplete" },
				verification: { checks: [{ eligible: false, latest: { exitCode: 4 } }] },
			});
		}, 60000);
		it("requires coverage after a pass; supersedes with gaps, rejects dirty inputs and completes on clean renewal", async () => {
			const { c, cwd, head, wake } = await checked();
			writeFileSync(join(cwd, "README.md"), "dirty user");
			writeFileSync(join(c.runDir, "worktrees", "worker-1", "draft"), "unlanded");
			const log = await wake(runCheck);
			expect(log).toContain("passed");
			expect(((await c.finish("ok")) as FinishRefusal).refused).toContain("judgment");
			expect(await wake(verdict("E-99"))).toContain("Cite exactly");
			expect(await wake(verdict("E-1"), verdict("E-1", "gaps"))).toContain("gaps");
			expect((await c.finishCheck()).join()).toContain("gaps");
			const dirty = await wake(
				{ tool: "bash", args: { command: "echo dirty >> judgment-*/workspace/probe.cjs" } },
				verdict("E-1"),
			);
			expect(dirty).toContain("Candidate input changed");
			await wake(verdict("E-1"));
			c.setCoordinatorBusy(true);
			const r = (await c.finish("summary")) as RunResults;
			expect(r).toMatchObject({
				completion: { status: "complete", revision: { commit: head }, gaps: [] },
				verification: { judgment: { current: true, attemptIds: ["E-1"] } },
			});
			expect(r.worktrees.kept.length).toBeGreaterThan(0);
			const before = JSON.stringify(r.verification);
			c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 1 });
			const saved = JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8"));
			expect(JSON.stringify(saved.verification)).toBe(before);
			expect(existsSync(join(c.runDir, saved.verification.checks[0].latest.stdout))).toBe(true);
		}, 90000);
		it("reopens on a failed same-source rerun and cannot revive old judgments after ref loss", async () => {
			const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "fail");
			const { c, cwd, head, wake } = await checked(
				"git",
				`if(require('fs').existsSync(${JSON.stringify(marker)}))process.exit(1)`,
			);
			await wake(runCheck, verdict("E-1"));
			expect(await c.finishCheck()).toEqual([]);
			writeFileSync(marker, "fail");
			await wake(runCheck);
			expect((await c.finishCheck()).join()).toMatch(/failed.*judgment/);
			rmSync(marker);
			await wake(runCheck, verdict("E-3"));
			expect(await c.finishCheck()).toEqual([]);
			const ref = `refs/heads/${c.branch}`;
			execFileSync("git", ["update-ref", "-d", ref], { cwd });
			expect((await c.finishCheck()).join()).toContain("delivery/source");
			execFileSync("git", ["update-ref", ref, head!], { cwd });
			expect((await c.finishCheck()).join()).toContain("stale");
			c.finalRound();
			expect(await c.finish("done")).toMatchObject({ outcome: "done", completion: { status: "incomplete" } });
		}, 90000);
		it("checks unborn Git, then rechecks after acceptance when delivery changes during shutdown", async () => {
			const { c, cwd, wake } = await checked("unborn");
			await wake(runCheck, verdict("E-1"));
			expect(await c.finishCheck()).toEqual([]);
			let newHead = "";
			c.board.subscribe((e) => {
				if (e.from === "coordinator" && e.kind === "result") newHead = landFile(cwd, c.branch, "late", "late");
			});
			const result = (await c.finish("verified")) as RunResults;
			expect(result).toMatchObject({
				branch: { commit: newHead },
				completion: { status: "incomplete" },
				verification: { checks: [{ state: "stale" }] },
			});
		}, 60000);
		it.each([true, false])(
			"reconciles worker copies, ignoring only nonmanifest skips: skip worker=%s",
			async (skip) => {
				const { c, cwd, worker, file, wake } = await checked("folder");
				await wake(runCheck, verdict("E-1"));
				expect(await c.finishCheck()).toEqual([]);
				chmodSync(file, 0o755);
				expect((await c.finishCheck()).join()).toContain("stale");
				writeFileSync(file, "console.log('new')");
				await wake(runCheck, verdict("E-2"));
				writeFileSync(join(worker, "generated.pyc"), "cache");
				const output = join(cwd, "swarm-output", c.runId, "worker-1");
				mkdirSync(output, { recursive: true });
				cpSync(join(worker, "generated.pyc"), join(output, "generated.pyc"));
				if (skip) cpSync(file, join(output, "probe.cjs"));
				const r = (await c.finish("ok")) as RunResults;
				expect(r.completion?.status).toBe(skip ? "incomplete" : "complete");
				expect(r.output?.skipped).toContain("worker-1/generated.pyc");
				expect(r.completion?.gaps.some((g) => g.id === "export")).toBe(skip);
			},
			60000,
		);
		it("preserves criteria on budget or failed startup and rejects checked shared/mixed layouts before branch creation", async () => {
			for (const mixed of [false, true]) {
				const cwd = repo();
				const invalid = { ...plan(), criteria: [criterion], checks: [check] };
				if (mixed) invalid.members.push({ ...invalid.members[1]!, id: "other" });
				invalid.members[1]!.workspace.kind = "shared";
				const blocked = controller(cwd, {}, [], undefined, undefined, { plan: invalid });
				await expect(blocked.start()).rejects.toThrow(/shared/);
				expect(execFileSync("git", ["branch", "--list", blocked.branch], { cwd, encoding: "utf8" })).toBe("");
			}
			const approved = { ...plan(), criteria: [criterion], checks: [check] };
			const failed = track(
				approvedController({
					cwd: repo(),
					plan: approved,
					policy: DEFAULT_POLICY,
					pi: { command: "missing-swarm-bin", args: [] },
					memberExtension: MEMBER_EXT,
				}),
			);
			await expect(failed.start()).rejects.toThrow(/Could not start/);
			expect(failed.results).toMatchObject({
				outcome: "failed",
				completion: { status: "incomplete" },
				acceptance: { criteriaVersion: 1, counts: { outstanding: 1 } },
			});
			const held = controller(repo(), { budgetUsd: 0.000001 }, [], undefined, undefined, { plan: approved });
			await held.start();
			await until(() => !!held.results);
			expect(held.results?.cannotGoOn?.missing.join()).toContain("acceptance/AC-1");
			expect(held.results).toMatchObject({
				outcome: "stopped",
				completion: { status: "incomplete" },
				acceptance: { counts: { outstanding: 1 } },
			});
		}, 60000);
		it("fails closed on shared layout, startup failure and budget exhaustion", async () => {
			const cwd = repo();
			const invalid = plan();
			invalid.checks = [check];
			invalid.members[1]!.workspace.kind = "shared";
			const blocked = controller(cwd, {}, [], undefined, undefined, { plan: invalid });
			await expect(blocked.start()).rejects.toThrow(/shared/);
			expect(execFileSync("git", ["branch", "--list", blocked.branch], { cwd, encoding: "utf8" })).toBe("");
			const checkedPlan = { ...plan(), checks: [check] };
			const failed = track(
				approvedController({
					cwd,
					plan: checkedPlan,
					policy: DEFAULT_POLICY,
					pi: { command: "missing-swarm-bin", args: [] },
					memberExtension: MEMBER_EXT,
				}),
			);
			await expect(failed.start()).rejects.toThrow(/Could not start/);
			expect(failed.results).toMatchObject({
				outcome: "failed",
				completion: { status: "incomplete" },
				verification: { checks: [{ state: "not_run" }] },
			});
			const held = controller(cwd, { budgetUsd: 0.000001 }, [], undefined, undefined, { plan: checkedPlan });
			await held.start();
			await until(() => !!held.results);
			expect(held.results).toMatchObject({ outcome: "stopped", completion: { status: "incomplete" } });
			expect(held.results?.cannotGoOn?.missing.join()).toContain("probe");
		}, 60000);
		it("keeps a current verdict across replacement, then refuses stale evidence on a new commit", async () => {
			const { c, cwd, wake } = await checked();
			await wake(runCheck, verdict("E-1"));
			await c.replace("verifier");
			await until(() => parked(c, "verifier"));
			expect(await c.finishCheck()).toEqual([]);
			landFile(cwd, c.branch, "later", "updated");
			expect((await c.finishCheck()).join()).toContain("stale");
			await c.finish("try");
			await c.finish("try");
			await c.finish("try");
			expect(c.results).toMatchObject({ outcome: "stopped", completion: { status: "incomplete" } });
		}, 60000);
		it("fences role, generation, expired and spoofed IPC, and cancels an in-flight attempt on replacement", async () => {
			const { c } = await checked("git", "setTimeout(()=>{},10000)");
			const state = c as unknown as {
				server: { path: string };
				members: Map<string, { capability: string; admitted?: number }>;
			};
			const client = (name: string, token?: string) => new BoardClient(state.server.path, name, token);
			const token = state.members.get("verifier")!.capability;
			const old = client("verifier", token);
			const spoofed = client("verifier", state.members.get("worker-1")!.capability);
			const worker = client("worker-1", state.members.get("worker-1")!.capability);
			try {
				await expect(old.request({ op: "read" })).rejects.toThrow(/expired/);
				hook = (r) => (r.step === 0 ? { tool: "read_board", delayMs: 2000 } : { tool: "swarm_wait" });
				c.wake("verifier");
				c.wake("worker-1");
				await until(() => !!state.members.get("verifier")!.admitted && !!state.members.get("worker-1")!.admitted);
				const request = { op: "run_verification_check" as const, nonce: "a".repeat(32), checkId: "probe" };
				await expect(spoofed.request({ op: "park" })).rejects.toThrow(/Unauthorized/);
				await expect(worker.request(request)).rejects.toThrow(/Verifier only/);
				await expect(old.request({ ...request, checkId: "unknown" })).rejects.toThrow(/Unknown/);
				const job = old.request(request);
				await until(() => existsSync(join(c.runDir, "evidence.jsonl")));
				await c.replace("verifier");
				expect(await job).toMatchObject({ data: { status: "cancelled", eligible: false } });
				await expect(old.request(request)).rejects.toThrow(/expired/);
				expect(await c.stop()).toMatchObject({ completion: { status: "incomplete" } });
			} finally {
				old.close();
				worker.close();
				spoofed.close();
			}
		}, 60000);
	});

	it("outside a repository, members work in their own folders, and the run collects them without overwriting", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderPlan() });
		const from = stub.requests.length;
		try {
			await c.start();
			await until(() => c.snapshot().members.every((m) => m.state !== "working" && m.state !== "tool"), 30_000, "park");
			expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
				"no git repo: members work in their own subfolders",
			);
			const folder = (id: string) => join(c.runDir, "folders", id);
			expect(existsSync(folder("worker-1")) && existsSync(folder("verifier"))).toBe(true);
			const prompt = stub.requests.slice(from).find((r) => r.member === "worker-1")!.system;
			expect(prompt).toContain(`your own folder at ${folder("worker-1")}`);
			expect(prompt).not.toMatch(/git push|git rebase/);
			// The coordinator's wake has the folder rule: no branch, no commit.
			const wake = c.coordinatorWake();
			expect(wake).toContain("Call swarm_finish when @verifier has signed off on the workers' files as they are now.");
			expect(wake).toContain(
				"If a post above is @verifier's sign-off after the workers' last changes, call swarm_finish now.",
			);
			expect(wake).not.toMatch(/commit|swarm\//);
			// A handoff with nothing in the folder is not done.
			const empty = (await c.finish("Done")) as FinishRefusal;
			expect(empty.refused).toContain("@worker-1's folder is empty.");
			mkdirSync(join(folder("worker-1"), "notes"), { recursive: true });
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 1\n");
			writeFileSync(join(folder("worker-1"), "notes", "a.txt"), "a\n");
			c.board.postSync("worker-1", { text: "reader.py saved, @verifier please check", kind: "result" });
			// A post that is not a sign-off (no kind result) does not count.
			c.board.postSync("verifier", { text: "@coordinator checking reader.py now" });
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("@verifier has not signed off");
			// A sign-off without the workers' files in the verifier's folder covers nothing.
			c.board.postSync("verifier", { text: "reader.py checked. @coordinator signed off.", kind: "result" });
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain(
				"@verifier did not check the workers' files as they are: notes/a.txt (@worker-1's), reader.py (@worker-1's) are not in its folder.",
			);
			cpSync(folder("worker-1"), folder("verifier"), { recursive: true });
			c.board.postSync("verifier", { text: "reader.py checked. @coordinator signed off.", kind: "result" });
			// An edit after the sign-off undoes it.
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 2\n");
			expect(((await c.finish("Done")) as FinishRefusal).refused).toContain("changed after @verifier's sign-off");
			writeFileSync(join(folder("worker-1"), "reader.py"), "x = 1\n");
			// A file already in the output folder stays as it is.
			const out = join(cwd, "swarm-output", c.runId, "worker-1");
			mkdirSync(out, { recursive: true });
			writeFileSync(join(out, "reader.py"), "mine\n");
			const r = (await c.finish("Done")) as RunResults;
			expect(r.outcome).toBe("done");
			expect(r.output).toEqual({
				dir: join(cwd, "swarm-output", c.runId),
				copied: [join("worker-1", "notes", "a.txt"), join("verifier", "notes", "a.txt"), join("verifier", "reader.py")],
				skipped: [join("worker-1", "reader.py")],
			});
			expect(readFileSync(join(out, "reader.py"), "utf8")).toBe("mine\n");
			expect(readFileSync(join(out, "notes", "a.txt"), "utf8")).toBe("a\n");
			expect(c.board.entries.at(-1)?.text).toMatch(
				/3 files collected in .*kept the existing worker-1\/reader.py \(not overwritten\)/,
			);
		} finally {
			await c.stop();
		}
	}, 90_000);

	describe("without git, a sign-off covers the files the run delivers", () => {
		/** Two workers and a verifier, each in a folder of its own. */
		const folderTeam = (): SwarmPlan => {
			const p = folderPlan();
			const worker2 = {
				id: "worker-2",
				role: "worker" as const,
				workspace: { kind: "folder" as const },
				brief: "Tests",
			};
			return { ...p, members: [...p.members.slice(0, 2), worker2, ...p.members.slice(2)] };
		};
		const idle = (r: Parameters<Script>[0]) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const everyoneParked = (c: SwarmController) => ["worker-1", "worker-2", "verifier"].every((id) => parked(c, id));

		it("a worker that hands off to another worker, as its brief says, does not hold up the finish", async () => {
			// nogit trial 1: worker-1's brief said "then @mention @worker-2", so it never posted to the
			// verifier, and the finish was refused for want of its handoff although the verifier had signed
			// off on exactly the files the run delivered.
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 5000, plan: folderTeam() });
			hook = (r) => {
				const seen = JSON.stringify(r.messages);
				// Each does its next step by what it has done so far, not by step number: swarm_wait can hand a
				// member new posts mid-turn, and the turn then goes on from there.
				const did = (marker: string) => seen.includes(marker);
				if (r.member === "worker-1" && r.step > 0 && !did("W1-DONE"))
					return did("> count.py")
						? { tool: "post_message", args: { text: "W1-DONE count.py is in my folder, @worker-2" } }
						: { tool: "bash", args: { command: "printf 'def count(t):\\n    return len(t)\\n' > count.py" } };
				if (r.member === "worker-2" && r.step > 0 && did("W1-DONE") && !did("W2-DONE"))
					return did("> test_count.py")
						? { tool: "post_message", args: { text: "W2-DONE test_count.py saved, @verifier" } }
						: { tool: "bash", args: { command: "printf 'import count\\n' > test_count.py" } };
				if (r.member === "verifier" && r.step > 0 && did("W2-DONE") && !did("V-SIGNED")) {
					// Copy first, then check in a command of its own: a check credits only files already there.
					if (!did("cp -r ../worker-1"))
						return { tool: "bash", args: { command: "cp -r ../worker-1/. . && cp -r ../worker-2/. ." } };
					if (!did("import count; print"))
						return { tool: "bash", args: { command: "python3 -c 'import count; print(1)'" } };
					return {
						tool: "post_message",
						args: { text: "V-SIGNED count.py and test_count.py pass. @coordinator signed off.", kind: "result" },
					};
				}
				return r.member === "coordinator" ? undefined : idle(r);
			};
			try {
				await c.start();
				await until(
					() => c.board.entries.some((e) => e.text.startsWith("V-SIGNED")) && everyoneParked(c),
					60_000,
					"the verifier's sign-off",
				);
				// worker-1 posted only to worker-2.
				expect(c.board.entries.filter((e) => e.from === "worker-1").map((e) => e.to)).toEqual([["worker-2"]]);
				const r = await c.finish("Done");
				expect((r as FinishRefusal).refused).toBeUndefined();
				expect((r as RunResults).outcome).toBe("done");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		it("counts only for the workers' files as they are, tested by the verifier's last command", async () => {
			// nogit trial 2: worker-2 saved a stub count.py next to its tests; the verifier copied that,
			// "fixed" it and signed off, while worker-1's real count.py failed the tests.
			const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300, plan: folderTeam() });
			const folder = (id: string) => join(c.runDir, "folders", id);
			const from = stub.requests.length;
			let job: Call[] = [];
			let jobs = 0;
			hook = (r) => {
				if (r.member === "verifier" && r.turn > 0)
					return r.step === 0 ? { tool: "read_board" } : (job[r.step - 1] ?? { tool: "swarm_wait" });
				return r.member === "coordinator" ? undefined : idle(r);
			};
			const sign: Call = { tool: "post_message", args: { text: "Checked. @coordinator signed off.", kind: "result" } };
			/** Wake the verifier to run `calls`, then wait until it parks; returns its sign-off's result. */
			const verify = async (calls: Call[]) => {
				job = [...calls, sign];
				jobs++;
				const turn = jobs;
				c.board.postSync("worker-2", { text: "please check", to: ["verifier"] });
				await until(
					() =>
						stub.requests
							.slice(from)
							.some((r) => r.member === "verifier" && r.turn === turn && r.step === job.length + 1),
					30_000,
					"sign-off",
				);
				await until(() => parked(c, "verifier"), 30_000, "verifier parked");
				const req = stub.requests
					.slice(from)
					.find((r) => r.member === "verifier" && r.turn === turn && r.step === job.length + 1);
				return JSON.stringify(req?.messages.at(-1));
			};
			const refusal = async () => ((await c.finish("Done")) as FinishRefusal).refused;
			try {
				await c.start();
				await until(() => everyoneParked(c), 30_000, "park");
				writeFileSync(join(folder("worker-1"), "count.py"), "real\n");
				writeFileSync(join(folder("worker-2"), "test_count.py"), "tests\n");
				writeFileSync(join(folder("worker-2"), "count.py"), "stub\n");
				// Caches written by running the code are not the workers' files.
				mkdirSync(join(folder("worker-1"), "__pycache__"));
				writeFileSync(join(folder("worker-1"), "__pycache__", "count.cpython-312.pyc"), "x");
				const stale = await verify([
					{ tool: "bash", args: { command: "cp -r ../worker-2/. . && echo fixed >> count.py" } },
				]);
				expect(stale).toContain(
					"This sign-off does not count: @worker-1 and @worker-2 have different versions of count.py, so the run would deliver more than one.",
				);
				expect(await refusal()).toContain("@worker-1 and @worker-2 have different versions of count.py");
				// worker-2 deletes its stub: the sign-off was for other files.
				rmSync(join(folder("worker-2"), "count.py"));
				expect(await refusal()).toContain("Files in the workers' folders changed after @verifier's sign-off");
				// A sign-off on its "fixed" copy is not one on worker-1's file.
				c.board.postSync("verifier", { text: "Checked again. @coordinator signed off.", kind: "result" });
				expect(await refusal()).toContain(
					"@verifier did not check the workers' files as they are: count.py (@worker-1's) is not the same in its folder.",
				);
				// Review of #26: it runs the checks, then copies the workers' files in, in one command. They were
				// not there when the checks ran, so the sign-off does not count, though its folder now matches.
				const copiedAfter = await verify([
					{
						tool: "bash",
						args: { command: "rm -f count.py; cat count.py; cp -r ../worker-1/. . && cp -r ../worker-2/. ." },
					},
				]);
				expect(copiedAfter).toContain(
					"This sign-off does not count: the workers' files were not all in your folder, unchanged, both before your last command started and after it ended",
				);
				expect(await refusal()).toContain(
					"were not all in its folder, unchanged, both before its last command started",
				);
				// Its last command ran on the workers' files as they are: the sign-off counts, and notes it writes
				// afterwards in its own folder do not change that.
				const ok = await verify([
					{ tool: "bash", args: { command: "cat count.py test_count.py" } },
					{ tool: "write", args: { path: "notes.txt", content: "all good\n" } },
				]);
				expect(ok).not.toContain("does not count");
				expect(await c.finishCheck(0)).toEqual([]);
				// Making a file executable changes it: a script that runs or not is not the same file.
				chmodSync(join(folder("worker-1"), "count.py"), 0o755);
				expect(await refusal()).toContain("Files in the workers' folders changed after @verifier's sign-off");
				// A copy over its own keeps its own mode (0644): not worker-1's file.
				const mode = await verify([{ tool: "bash", args: { command: "cp ../worker-1/count.py . && cat count.py" } }]);
				expect(mode).toContain("count.py (@worker-1's) is not the same in its folder");
				const exec = await verify([
					{ tool: "bash", args: { command: "chmod +x count.py" } },
					{ tool: "bash", args: { command: "./count.py; cat test_count.py" } },
				]);
				expect(exec).not.toContain("does not count");
				expect(await c.finishCheck(0)).toEqual([]);
				// Taking only the owner's execute bit away (0655: the owner gets EACCES) changes the file too.
				chmodSync(join(folder("worker-1"), "count.py"), 0o655);
				expect((await c.finishCheck(0)).join("\n")).toContain(
					"Files in the workers' folders changed after @verifier's sign-off",
				);
				chmodSync(join(folder("worker-1"), "count.py"), 0o755);
				// Running the code again writes caches in the workers' folders: that changes nothing.
				writeFileSync(join(folder("worker-1"), "__pycache__", "count.cpython-312.pyc"), "y");
				expect(((await c.finish("Done")) as RunResults).outcome).toBe("done");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 120_000);

		describe("a run where everyone stopped after a refused swarm_finish", () => {
			const results = (c: SwarmController) => JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8"));
			/** nogit trials 1 and 4: the finish was refused, then every member was parked. */
			async function stuckRun(
				verifierOnWake: (r: Parameters<Script>[0]) => ReturnType<Script> | undefined,
				policy: Partial<SwarmPolicy> = {},
				clock?: () => number,
			) {
				const cwd = mkdtempSync(join(tmpdir(), "swarm-norepo-"));
				const notices: string[] = [];
				const mentions: BoardEntry[] = [];
				const c = controller(cwd, policy, mentions, undefined, undefined, {
					finishGraceMs: 300,
					plan: folderTeam(),
					onNotice: (m) => notices.push(m),
					...(clock ? { clock } : {}),
				});
				hook = (r) => {
					if (r.member === "verifier" && JSON.stringify(r.messages).includes("the run is stuck until you act")) {
						const h = verifierOnWake(r);
						if (h) return h;
					}
					return r.member === "coordinator" ? undefined : idle(r);
				};
				await c.start();
				await until(() => everyoneParked(c), 30_000, "park");
				const folder = (id: string) => join(c.runDir, "folders", id);
				writeFileSync(join(folder("worker-1"), "count.py"), "real\n");
				writeFileSync(join(folder("worker-2"), "test_count.py"), "tests\n");
				// The verifier signs off on copies it never made.
				c.board.postSync("verifier", { text: "All pass. @coordinator signed off.", kind: "result" });
				c.setCoordinatorBusy(true);
				const first = (await c.finish("Done")) as FinishRefusal;
				expect(first.refused).toContain("@verifier did not check the workers' files as they are");
				expect(((await c.finish("Done")) as FinishRefusal).endTurn).toBe(true);
				const wakes = c.snapshot().members.find((m) => m.id === "verifier")!.wakes;
				// The coordinator's turn ends, and nothing else is pending.
				c.setCoordinatorBusy(false);
				return { c, notices, mentions, wakes };
			}
			/** Wait for `cond`, running the monitor's round (as its timer does every 30 s) meanwhile. */
			async function monitored(c: SwarmController, cond: () => boolean, what: string) {
				await until(
					() => {
						c.runMonitor();
						return cond();
					},
					30_000,
					what,
				);
			}

			it("wakes the member who can unblock it with the refusal's reason, then stops when that changes nothing", async () => {
				const { c, notices, wakes } = await stuckRun(() => undefined);
				try {
					await monitored(c, () => c.snapshot().phase === "stopped", "the run to stop");
					const wake = c.board.entries.find((e) => e.from === "system" && e.to.includes("verifier"));
					expect(wake?.text).toMatch(
						/^@verifier swarm_finish was refused, and every member has stopped, so the run is stuck until you act\. It lacked:\n- verifier's sign-off \(#\d+\) does not count: verifier did not check the workers' files as they are: count\.py \(worker-1's\), test_count\.py \(worker-2's\) are not in its folder\./,
					);
					// It wakes the verifier alone, once; the explanation at the end, which names it, wakes no one.
					expect(wake?.to).toEqual(["verifier"]);
					expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes + 1);
					expect(c.snapshot().members.find((m) => m.id === "worker-1")!.wakes).toBe(1);
					const why =
						"swarm_finish was refused, then every member stopped with nothing left to wake them, and waking @verifier with the reason changed nothing that lets it finish";
					expect(notices.at(-1)).toContain(`The swarm stopped because it cannot go on: ${why}.`);
					expect(notices.at(-1)).toContain("Still missing for a finish:\n- @verifier's sign-off");
					expect(results(c).cannotGoOn.reason).toBe(why);
					expect(results(c).outcome).toBe("stopped");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it("with keepGoing, recovers the refusal rather than nudging the coordinator to keep going", async () => {
				// Review of #26: the keep-going nudge ran first each round and kept the coordinator busy, so
				// recovery never ran. Each monitor round here is a minute later, long enough for a nudge.
				let skew = 0;
				const { c, notices } = await stuckRun(
					() => undefined,
					{ keepGoing: true },
					() => Date.now() + skew,
				);
				try {
					await monitored(
						c,
						() => {
							skew += 61_000;
							return c.snapshot().phase === "stopped";
						},
						"the run to stop",
					);
					const nudges = c.board.entries.filter(
						(e) => e.from === "system" && e.to.includes("coordinator") && e.text.startsWith("There is still time left"),
					);
					expect(nudges).toEqual([]);
					expect(c.board.entries.some((e) => e.from === "system" && e.to.includes("verifier"))).toBe(true);
					expect(notices.at(-1)).toContain("waking @verifier with the reason changed nothing");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);

			it(`wakes the coordinator once members have acted, and stops after ${STUCK_WAKES} wakes`, async () => {
				// The verifier copies the files and tells a worker, but not the coordinator.
				const { c, notices, mentions } = await stuckRun((r) => {
					if (r.step === 1)
						return { tool: "bash", args: { command: "cp -r ../worker-1/. . && cp -r ../worker-2/. ." } };
					if (r.step === 2 && !JSON.stringify(r.messages).includes("copied your files"))
						return { tool: "post_message", args: { text: "@worker-1 copied your files" } };
					return undefined;
				});
				try {
					await monitored(
						c,
						() =>
							mentions.some((e) => e.from === "system" && e.text.startsWith("@coordinator every member has stopped")),
						"the coordinator's wake",
					);
					expect(mentions.find((e) => e.from === "system")?.text).toContain(
						"Members have posted or changed files since. If the verifier has now signed off on the latest work, call swarm_finish",
					);
					// Its turn ends with no finish: nothing is left to wake anyone, so the run stops.
					await monitored(c, () => c.snapshot().phase === "stopped", "the run to stop");
					expect(notices.at(-1)).toContain("waking @verifier, then @coordinator with the reason changed nothing");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}, 90_000);
		});
	});

	it("a folder plan in a repository with no commits makes no branch", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
		execFileSync("git", ["init", "-q"], { cwd });
		const c = controller(cwd, {}, [], undefined, undefined, { plan: folderPlan() });
		try {
			await c.start();
			expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
				"no git repo: members work in their own subfolders",
			);
			expect(existsSync(join(c.runDir, "folders", "worker-1"))).toBe(true);
			expect(() => execFileSync("git", ["rev-parse", "--verify", "-q", c.branch], { cwd, stdio: "pipe" })).toThrow();
		} finally {
			await c.stop();
		}
	}, 90_000);

	describe("in a repository with no commits", () => {
		const git = (cwd: string, ...a: string[]) =>
			execFileSync("git", a, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
		const fresh = (files: Record<string, string> = {}) => {
			const cwd = mkdtempSync(join(tmpdir(), "swarm-unborn-"));
			git(cwd, "init", "-q");
			for (const [path, text] of Object.entries(files)) {
				mkdirSync(join(cwd, path, ".."), { recursive: true });
				writeFileSync(join(cwd, path), text);
			}
			return cwd;
		};
		const refs = (cwd: string) => git(cwd, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);

		it("members get worktrees of the files, without ignored ones, and HEAD and the index stay as they were", async () => {
			const cwd = fresh({
				".gitignore": "secret.env\n",
				"secret.env": "x\n",
				"staged.txt": "s\n",
				"src/loose.txt": "l\n",
			});
			git(cwd, "add", "staged.txt");
			const index = readFileSync(join(cwd, ".git", "index"));
			const c = controller(cwd);
			try {
				await c.start();
				expect(c.board.entries.find((e) => e.text.startsWith("started"))?.text).toContain(
					`worktrees swarm/${c.runId}/worker-1`,
				);
				for (const m of ["worker-1", "verifier"]) {
					const wt = join(c.runDir, "worktrees", m);
					expect(readFileSync(join(wt, "staged.txt"), "utf8")).toBe("s\n");
					expect(readFileSync(join(wt, "src", "loose.txt"), "utf8")).toBe("l\n");
					expect(existsSync(join(wt, ".gitignore"))).toBe(true);
					expect(existsSync(join(wt, "secret.env"))).toBe(false);
					expect(existsSync(join(wt, ".pi"))).toBe(false);
				}
				expect(git(join(c.runDir, "worktrees", "worker-1"), "rev-parse", "HEAD")).toBe(git(cwd, "rev-parse", c.branch));
				expect(() => git(cwd, "rev-parse", "--verify", "-q", "HEAD")).toThrow();
				expect(git(cwd, "symbolic-ref", "HEAD")).toMatch(/^refs\/heads\/(main|master)$/);
				expect(readFileSync(join(cwd, ".git", "index")).equals(index)).toBe(true);
				expect(refs(cwd).every((r) => r.startsWith(`refs/heads/swarm/${c.runId}/`))).toBe(true);
				expect(refs(cwd)).toContain(`refs/heads/${c.branch}`);
			} finally {
				await c.stop();
			}
		}, 90_000);

		it("with no files, the base is an empty commit and the user's repository gets no index", async () => {
			const cwd = fresh();
			const c = controller(cwd);
			try {
				await c.start();
				expect(git(cwd, "rev-parse", `${c.branch}^{tree}`)).toBe(git(cwd, "hash-object", "-t", "tree", "/dev/null"));
				expect(existsSync(join(c.runDir, "worktrees", "worker-1"))).toBe(true);
				expect(existsSync(join(cwd, ".git", "index"))).toBe(false);
				expect(() => git(cwd, "rev-parse", "--verify", "-q", "HEAD")).toThrow();
			} finally {
				await c.stop();
			}
		}, 90_000);

		/**
		 * Run with no global or system git config, and no identity from the environment. The global
		 * config only sets user.useConfigOnly, so git never guesses an identity from the host name.
		 */
		const noIdentity = async (body: () => Promise<void>) => {
			const saved = { ...process.env };
			const global = join(mkdtempSync(join(tmpdir(), "swarm-gitconfig-")), "config");
			writeFileSync(global, "[user]\n\tuseConfigOnly = true\n");
			Object.assign(process.env, { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" });
			for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"])
				delete process.env[k];
			try {
				await body();
			} finally {
				process.env = saved;
			}
		};
		const idents = (cwd: string, ref: string) => git(cwd, "log", "-1", "--format=%an <%ae> / %cn <%ce>", ref);

		it("with no identity git can resolve, the base commit is by pi-swarm", async () => {
			await noIdentity(async () => {
				const cwd = fresh({ "a.txt": "a\n" });
				const c = controller(cwd);
				try {
					expect(() => git(cwd, "var", "GIT_AUTHOR_IDENT")).toThrow();
					await c.start();
					expect(idents(cwd, c.branch)).toBe("pi-swarm <pi-swarm@localhost> / pi-swarm <pi-swarm@localhost>");
					expect(existsSync(join(c.runDir, "worktrees", "worker-1", "a.txt"))).toBe(true);
					expect(() => git(cwd, "config", "user.name")).toThrow();
				} finally {
					await c.stop();
				}
			});
		}, 90_000);

		it("author and committer come from author.* and committer.* when only those are set", async () => {
			await noIdentity(async () => {
				const cwd = fresh({ "a.txt": "a\n" });
				git(cwd, "config", "author.name", "Ann");
				git(cwd, "config", "author.email", "ann@example.com");
				const c = controller(cwd);
				try {
					await c.start();
					// The committer is not configured, so only that role falls back.
					expect(idents(cwd, c.branch)).toBe("Ann <ann@example.com> / pi-swarm <pi-swarm@localhost>");
				} finally {
					await c.stop();
				}
				git(cwd, "config", "committer.name", "Cy");
				git(cwd, "config", "committer.email", "cy@example.com");
				const config = readFileSync(join(cwd, ".git", "config"));
				const d = controller(cwd);
				try {
					await d.start();
					expect(idents(cwd, d.branch)).toBe("Ann <ann@example.com> / Cy <cy@example.com>");
					expect(readFileSync(join(cwd, ".git", "config")).equals(config)).toBe(true);
				} finally {
					await d.stop();
				}
			});
		}, 90_000);

		it("a plan with a shared checkout is refused before anything is made", async () => {
			const cwd = fresh({ "a.txt": "a\n" });
			const p = plan();
			const shared = {
				...p,
				members: p.members.map((m) => (m.role === "worker" ? { ...m, workspace: { kind: "shared" as const } } : m)),
			};
			const c = controller(cwd, {}, [], undefined, undefined, { plan: shared });
			try {
				await expect(c.start()).rejects.toThrow(/A shared checkout needs a commit/);
				expect(refs(cwd)).toEqual([]);
			} finally {
				await c.stop();
			}
		}, 90_000);
	});

	describe("a run that cannot go on ends instead of looping", () => {
		// What a parked member does when woken: read the board and park again, without signing off.
		const idle = (r: Parameters<Script>[0]) => (r.step === 0 ? { tool: "read_board" } : { tool: "swarm_wait" });
		const allParked = (c: SwarmController) => parked(c, "worker-1") && parked(c, "verifier");
		const results = (c: SwarmController) => JSON.parse(readFileSync(join(c.board.dir, "results.json"), "utf8"));

		it("the budget holds the verifier: the coordinator's next post ends the run and says why", async () => {
			// The real run: a commit landed with no sign-off on it, the budget then held the verifier's
			// wakes, and the coordinator, mid-turn, kept posting to it.
			const cwd = repo();
			const session = { costUsd: 0 };
			const notices: string[] = [];
			const c = controller(cwd, { budgetUsd: 1 }, [], undefined, () => ({ ...ZERO_USAGE, costUsd: session.costUsd }), {
				finishGraceMs: 300,
				onNotice: (m) => notices.push(m),
			});
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				const head = land(c, cwd, false);
				c.setCoordinatorBusy(true);
				const first = (await c.finish("Verified")) as FinishRefusal;
				expect(first.refused).toMatch(/^swarm_finish refused: the work is not done yet/);
				expect(c.snapshot().phase).toBe("running");
				// The coordinator's turn has used up the budget.
				session.costUsd = 0.999;
				const wakes = c.snapshot().members.find((m) => m.id === "verifier")!.wakes;
				c.post({ text: `@verifier please sign off on ${head.slice(0, 7)}` });
				const after = await c.afterCoordinatorPost();
				expect(after?.endTurn).toBe(true);
				const note = after!.note;
				expect(note).toContain("The swarm stopped because it cannot go on: the budget is spent ($");
				expect(note).toContain(
					`- @verifier has not signed off on the last commit of \`${c.branch}\` (${head.slice(0, 7)})`,
				);
				expect(note).toMatch(/Spent \$\d+\.\d{3} of the \$1\.00 budget \(\$\d+\.\d{3} left\)\./);
				expect(note).toContain(`the team branch \`${c.branch}\` (at ${head.slice(0, 7)})`);
				expect(note).toContain("raise budgetUsd in .pi/swarm.json and start a new run");
				expect(note).toContain("Tell the user this in plain words, then end your turn.");
				expect(c.snapshot().phase).toBe("stopped");
				expect(results(c)).toMatchObject({ outcome: "stopped" });
				expect(results(c).summary).toMatch(/^Stopped: the budget is spent/);
				// results.json keeps the whole explanation, and what was missing, for later.
				expect(results(c).cannotGoOn).toEqual({
					reason: expect.stringMatching(/^the budget is spent/),
					missing: [expect.stringContaining(`@verifier has not signed off on the last commit of \`${c.branch}\``)],
					spentUsd: expect.any(Number),
					budgetUsd: 1,
					explanation: note.split("\n\nTell the user")[0],
				});
				// The user is told directly, and the board says the same.
				expect(notices.at(-1)).toBe(note.split("\n\nTell the user")[0]);
				expect(c.board.entries.some((e) => e.from === "system" && e.text.startsWith("The swarm stopped"))).toBe(true);
				// Nobody was woken, and a further post or finish gets the same answer.
				expect(c.snapshot().members.find((m) => m.id === "verifier")!.wakes).toBe(wakes);
				expect((await c.afterCoordinatorPost())?.note).toBe(note);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it("a refused swarm_finish ends the run when no member can be woken, and so does the coordinator's turn ending", async () => {
			for (const how of ["finish", "turn end"] as const) {
				const cwd = repo();
				const session = { costUsd: 0 };
				const notices: string[] = [];
				const c = controller(
					cwd,
					{ budgetUsd: 1 },
					[],
					undefined,
					() => ({ ...ZERO_USAGE, costUsd: session.costUsd }),
					{
						finishGraceMs: 300,
						onNotice: (m) => notices.push(m),
					},
				);
				hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
				try {
					await c.start();
					await until(() => allParked(c), 30_000, "members parked");
					land(c, cwd, false);
					c.setCoordinatorBusy(true);
					session.costUsd = 0.999;
					if (how === "finish") {
						const r = (await c.finish("Verified")) as FinishRefusal;
						expect(r.endTurn).toBe(true);
						expect(r.refused).toContain("The swarm stopped because it cannot go on: the budget is spent");
					} else {
						c.setCoordinatorBusy(false);
						await until(() => c.snapshot().phase === "stopped", 10_000, "stopped");
					}
					expect(notices.at(-1)).toContain("Still missing for a finish:");
				} finally {
					hook = undefined;
					await c.stop();
				}
			}
		}, 120_000);

		it("swarm_finish refused three times with nothing new from members ends the run", async () => {
			const cwd = repo();
			const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 300 });
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				land(c, cwd, false);
				// One refusal per coordinator turn, as when keep-going nudges wake it. Each turn begins before
				// the last one is reported over, so the run is never idle and no stuck wake is sent.
				const refuse = async () => {
					c.setCoordinatorBusy(true);
					return (await c.finish("Verified")) as FinishRefusal;
				};
				expect((await refuse()).endTurn).toBeUndefined();
				expect((await refuse()).endTurn).toBeUndefined();
				// A member's post is progress: the count starts again.
				c.board.postSync("verifier", { text: "@coordinator still checking" });
				expect((await refuse()).endTurn).toBeUndefined();
				expect((await refuse()).endTurn).toBeUndefined();
				expect(c.snapshot().phase).toBe("running");
				const last = await refuse();
				expect(last.endTurn).toBe(true);
				expect(last.refused).toContain(
					"The swarm stopped because it cannot go on: swarm_finish was refused 3 times in a row, and no member posted or landed anything in between.",
				);
				expect(last.refused).toContain("check the work yourself (run its tests and the program) before you merge it");
				expect(last.refused).not.toContain("budget");
				expect(c.snapshot().phase).toBe("stopped");
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);

		it(`the coordinator's ${COORDINATOR_POSTS_PER_TURN}th post in a turn with no reply ends its turn`, async () => {
			const cwd = repo();
			const c = controller(cwd, { maxActiveTurns: 1 });
			hook = (r) => (r.member === "coordinator" ? undefined : idle(r));
			try {
				await c.start();
				await until(() => allParked(c), 30_000, "members parked");
				c.setCoordinatorBusy(true);
				const post = async (text: string) => {
					c.post({ text });
					return c.afterCoordinatorPost();
				};
				for (let i = 1; i < COORDINATOR_POSTS_PER_TURN; i++) expect(await post(`Waiting... ${i}`)).toBeUndefined();
				// A member's post starts the count again.
				c.board.postSync("worker-1", { text: "@coordinator on it" });
				for (let i = 1; i < COORDINATOR_POSTS_PER_TURN; i++)
					expect(await post(`@verifier sign off ${i}`)).toBeUndefined();
				const last = await post("@verifier please sign off now");
				expect(last).toEqual({
					note: `That is ${COORDINATOR_POSTS_PER_TURN} posts in this turn with no reply from a member: members read them only once your turn ends, and their replies wake you then. Your turn ends here.`,
					endTurn: true,
				});
				// The run goes on; a new turn starts a new count.
				expect(c.snapshot().phase).toBe("running");
				c.setCoordinatorBusy(false);
				c.setCoordinatorBusy(true);
				expect(await post("one more")).toBeUndefined();
				// Posts the board refused count too, and the note says so.
				for (let i = 2; i < COORDINATOR_POSTS_PER_TURN; i++)
					expect(await c.afterCoordinatorPost("Post not sent: wait 3s")).toBeUndefined();
				expect((await c.afterCoordinatorPost("Post not sent: wait 3s"))?.note).toContain(
					`That is ${COORDINATOR_POSTS_PER_TURN} posts in this turn (${COORDINATOR_POSTS_PER_TURN - 1} of them refused by the board)`,
				);
			} finally {
				hook = undefined;
				await c.stop();
			}
		}, 90_000);
	});

	it("posts for the coordinator that arrive in the turn that finishes the run are never delivered", async () => {
		const cwd = repo();
		const mentions: BoardEntry[] = [];
		// The coordinator's admitted turn stays open: it is the turn that calls swarm_finish.
		const c = controller(cwd, {}, mentions, () => {}, undefined, { finishGraceMs: 300 });
		try {
			await c.start();
			await until(
				() =>
					c
						.snapshot()
						.members.filter((m) => m.id !== "coordinator")
						.every((m) => m.state !== "working" && m.state !== "tool"),
				30_000,
				"park",
			);
			land(c, cwd);
			const n = mentions.length;
			c.setCoordinatorBusy(true);
			c.board.postSync("worker-1", { text: "@coordinator one more thing" });
			expect(((await c.finish("Verified")) as RunResults).outcome).toBe("done");
			c.setCoordinatorBusy(false);
			await sleep(300);
			expect(mentions.slice(n).map((e) => e.text)).toEqual([]);
		} finally {
			await c.stop();
		}
	}, 90_000);

	it("a stop while swarm_finish waits for turns to settle wins, and the finish posts nothing", async () => {
		const cwd = repo();
		const c = controller(cwd, {}, [], undefined, undefined, { finishGraceMs: 5_000 });
		hook = (r) => {
			if (r.member !== "worker-1") return undefined;
			if (r.step === 0) return { tool: "bash", args: { command: "sleep 3" } };
			return { tool: "swarm_wait" };
		};
		try {
			await c.start();
			await until(() => c.snapshot().members.find((m) => m.id === "worker-1")!.state === "tool", 30_000, "bash");
			const finishing = c.finish("All done");
			await sleep(300);
			const stopped = await c.stop("user stop");
			const r = (await finishing) as FinishRefusal;
			expect(stopped.outcome).toBe("stopped");
			expect(r.refused).toMatch(/The run ended while swarm_finish was checking it/);
			expect(c.board.entries.some((e) => e.from === "coordinator" && e.kind === "result")).toBe(false);
		} finally {
			hook = undefined;
			await c.stop();
		}
	}, 90_000);
});

it("scheduled folder references reject foreign paths, conflicts and replaced bytes", async () => {
	const root = mkdtempSync(join(tmpdir(), "schedule-input-"));
	const provider = new CandidateProvider({ folders: root, workers: ["api", "web"] }, root);
	const scope = new Scope(10000);
	try {
		for (const owner of ["api", "web"]) mkdirSync(join(root, owner));
		writeFileSync(join(root, "api", "data"), "a");
		const first = await provider.observe();
		const refs = first.files;
		await expect(taskContributions(provider, first, "web", ["data"], root, () => {})).rejects.toThrow(/manifest/);
		writeFileSync(join(root, "web", "data"), "b");
		await expect(validateTaskInputs(provider, await provider.observe(), refs, root, scope)).rejects.toThrow(
			/conflicting/,
		);
		rmSync(join(root, "web", "data"));
		writeFileSync(join(root, "api", "data"), "c");
		await expect(validateTaskInputs(provider, await provider.observe(), refs, root, scope)).rejects.toThrow(
			/fresh handoff/,
		);
	} finally {
		scope.close();
		rmSync(root, { recursive: true, force: true });
	}
});

it("binds internal admissions to a live capability, rejects replay, and preserves usage if stats fail", async () => {
	const c = controller(repo(), { maxActiveTurns: 1 });
	const from = stub.requests.length;
	let release!: () => void;
	const waitFor = new Promise<void>((resolve) => {
		release = resolve;
	});
	hook = (r) => ({ tool: "swarm_wait", waitFor: r.member === "worker-1" ? waitFor : undefined });
	const state = c as unknown as {
		opts: { gate: ModelGate };
		server: { path: string };
		members: Map<
			string,
			{ capability: string; account: { nonces: Set<string> }; child: { stats: () => Promise<unknown> } }
		>;
	};
	try {
		await c.start();
		const m = state.members.get("worker-1")!;
		expect(() => state.opts.gate.claim(c.plan)).toThrow(/already used/);
		await until(() => m.account.nonces.size > 0);
		const frame = {
			op: "model_request" as const,
			reason: "retry" as const,
			nonce: [...m.account.nonces][0]!,
			fingerprint: state.opts.gate.binding("worker").fingerprint,
		};
		const client = new BoardClient(state.server.path, "worker-1", m.capability);
		const spoof = new BoardClient(state.server.path, "worker-1");
		try {
			await expect(client.request(frame)).rejects.toThrow();
			await expect(spoof.request({ ...frame, nonce: "a".repeat(32) })).rejects.toThrow();
			await expect(client.request({ ...frame, nonce: "b".repeat(32), fingerprint: "c".repeat(64) })).rejects.toThrow();
			vi.spyOn(m.child, "stats").mockRejectedValue(new Error("interrupted"));
			release();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			await expect(client.request({ ...frame, nonce: "e".repeat(32), reason: "direct" })).rejects.toThrow();
			expect(stub.requests.slice(from).map((r) => r.step)).toEqual([0, 1, 0, 1]);
			expect(c.spent()).toBeCloseTo(0.001, 9);
			expect(state.opts.gate.budget.spent).toBeCloseTo(0.001, 9);
		} finally {
			client.close();
			spoof.close();
		}
	} finally {
		release();
		hook = undefined;
	}
}, 30000);

it("recovers a missed last message from final stats after interrupted turn stats", async () => {
	let replies = 0;
	let release!: () => void;
	const waitFor = new Promise<void>((resolve) => {
		release = resolve;
	});
	hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board", waitFor });
	const c = controller(repo(), {}, [], undefined, undefined, {
		onMemberEvent: (id, event) => {
			if (id === "worker-1" && event.type === "message_end") {
				const msg = event.message as { role: string; usage?: unknown };
				if (msg.role === "assistant" && ++replies === 2) delete msg.usage;
			}
		},
	});
	try {
		await c.start();
		const { members } = c as unknown as { members: Map<string, { child: { stats: () => Promise<unknown> } }> };
		const stats = vi.spyOn(members.get("worker-1")!.child, "stats").mockRejectedValueOnce(new Error("interrupted"));
		release();
		await until(() => stats.mock.calls.length === 1 && parked(c, "worker-1") && parked(c, "verifier"));
		const result = await c.stop();
		expect(replies).toBe(2);
		expect(result.members["worker-1"]!.costUsd).toBeCloseTo(0.0005, 9);
		expect(result.outstandingUsd).toBe(0);
	} finally {
		release();
		hook = undefined;
	}
}, 30000);

describe("approved worker escalation", () => {
	afterEach(() => {
		hook = undefined;
	});
	const idle = () => {
		hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board" });
	};
	it("deduplicates one escalation, renews the capability and preserves original spend through replacement", async () => {
		idle();
		const c = controller(repo(), { roleModels: { workerEscalation: alternate } });
		const n = second.count("worker-1");
		await c.start();
		await until(() => parked(c, "worker-1") && parked(c, "verifier"));
		const state = c as unknown as { members: Map<string, { capability: string }> };
		const m = state.members.get("worker-1")!;
		const old = m.capability;
		const escalate = () => c.requestWorkerEscalation("worker-1", "stall-12-worker-1");
		expect(await Promise.all([escalate(), escalate()])).toEqual(["escalated", "escalated"]);
		expect(m.capability).not.toBe(old);
		await until(() => parked(c, "worker-1"));
		expect(second.count("worker-1") - n).toBe(2);
		expect(await c.requestWorkerEscalation("verifier", "stall-12-worker-1")).toBe("unavailable");
		expect(await c.requestWorkerEscalation("worker-1", "next")).toBe("unavailable");
		await c.replace("worker-1");
		await until(() => parked(c, "worker-1"));
		expect(second.count("worker-1") - n).toBe(4);
		expect(c.snapshot().members.find((x) => x.id === "worker-1")?.model?.model).toBe("review-v2");
		c.setCoordinatorBusy(true);
		const result = await c.stop();
		c.recordCoordinatorUsage({ ...ZERO_USAGE, costUsd: 0.25 });
		expect(result.members["worker-1"]!.costUsd).toBeCloseTo(0.0005 + 4 * 0.0007, 9);
		const history = result.members["worker-1"]!.generations;
		expect(history).toMatchObject([
			{ generation: 1, reason: "initial", attempts: 2 },
			{ generation: 2, reason: "escalation", attempts: 2 },
			{ generation: 3, reason: "replacement", attempts: 2 },
		]);
		const members = readFileSync(join(c.runDir, "members.json"), "utf8");
		expect(JSON.parse(members).find((x: { id: string }) => x.id === "worker-1").generations).toEqual(history);
		expect(JSON.stringify(result) + members).not.toMatch(
			/stub-token|capability|fingerprint|apiKey|PI_SWARM_MODEL_GUARD/,
		);
		expect(JSON.parse(readFileSync(join(c.runDir, "results.json"), "utf8")).members["worker-1"].generations).toEqual(
			history,
		);
	}, 60000);
	it("leaves the worker alone on missing, identical or unaffordable targets", async () => {
		idle();
		for (const ref of [undefined, { provider: "huggingface", id: "Qwen/Qwen3.8-27B:wafer" }, alternate]) {
			const c = controller(repo(), { budgetUsd: 0.02, roleModels: { workerEscalation: ref } });
			await c.start();
			await until(() => parked(c, "worker-1") && parked(c, "verifier"));
			expect(await c.requestWorkerEscalation("worker-1", "repair")).toBe(ref === alternate ? "budget" : "unavailable");
			expect(await c.requestWorkerEscalation("verifier", "v")).toBe("unavailable");
			expect(await c.requestWorkerEscalation("inspect", "r")).toBe("unavailable");
			expect((await c.stop()).members["worker-1"]?.wakes).toBe(1);
		}
	}, 60000);
	it("refuses busy workers and a racing replacement, and releases a failed spawn without a fallback wake", async () => {
		let release!: () => void;
		const waitFor = new Promise<void>((resolve) => {
			release = resolve;
		});
		hook = (r) => ({ tool: r.step ? "swarm_wait" : "read_board", waitFor });
		const c = controller(repo(), { roleModels: { workerEscalation: alternate } });
		await c.start();
		try {
			await until(() => c.snapshot().members.some((m) => m.id === "worker-1" && m.state === "working"));
			expect(await c.requestWorkerEscalation("worker-1", "busy")).toBe("unavailable");
		} finally {
			release();
		}
		await until(() => parked(c, "worker-1") && parked(c, "verifier"));
		const replacing = c.replace("worker-1");
		expect(await c.requestWorkerEscalation("worker-1", "race")).toBe("unavailable");
		await replacing;
		await until(() => parked(c, "worker-1"));
		const state = c as unknown as { opts: { pi: { command: string }; gate: ModelGate } };
		state.opts.pi.command = join(c.runDir, "no-such-pi");
		expect(await c.requestWorkerEscalation("worker-1", "fail")).toBe("failed");
		expect(state.opts.gate.budget.outstanding).toBe(0);
		expect((await c.stop()).members["worker-1"]?.wakes).toBe(2);
	}, 60000);
});
