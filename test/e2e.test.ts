// The whole loop in real Pi: the user's session (RPC mode, extension loaded) plans with
// swarm_plan, the user approves over the extension UI protocol, members hand off on the board,
// the verifier's mention wakes the coordinator, and swarm_finish writes results.json.
// Every model call goes to a scripted stub on localhost.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { COORDINATOR_POSTS_PER_TURN } from "../src/controller/controller.ts";
import { COORDINATOR_WAITS_PER_TURN } from "../src/index.ts";
import { type Script, StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

const CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

/** `npm i -g` layout: <prefix>/bin/pi -> ../lib/node_modules/<pkg>/dist/bundle/cli.js, run by its shebang. */
function globalPi(): string {
	const prefix = mkdtempSync(join(tmpdir(), "swarm-e2e-prefix-"));
	const pkg = join(prefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(dirname(pkg), { recursive: true });
	symlinkSync(resolve("node_modules/@earendil-works/pi-coding-agent"), pkg);
	mkdirSync(join(prefix, "bin"));
	const bin = join(prefix, "bin", "pi");
	symlinkSync("../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", bin);
	return bin;
}

// Pi is launched both as `node cli.js` and as a globally installed `pi`, whose argv[1] is the
// bin/pi symlink; the members it spawns must start either way.
const LAUNCHES: [string, () => { command: string; args: string[] }][] = [
	["node cli.js", () => ({ command: process.execPath, args: [CLI] })],
	["global bin/pi symlink", () => ({ command: globalPi(), args: [] })],
];

const script: Script = (r) => {
	if (r.member === "coordinator") {
		if (r.lastUser.includes("Plan a swarm")) {
			if (r.step === 0)
				return {
					tool: "swarm_plan",
					args: {
						id: "e2e",
						goal: "Add reader.py with tests",
						members: [
							{ id: "worker-1", role: "worker", outputs: ["reader.py"], brief: "Write reader.py; @verifier when done" },
							{ id: "defaults", role: "worker", outputs: ["reader.py"], brief: "Set x to 1 in reader.py" },
							{ id: "verifier", role: "verifier", brief: "Run the tests; sign off to @coordinator" },
						],
					},
				};
			return { text: "The swarm is running." };
		}
		if (r.lastUser.includes("Board posts for you")) {
			if (r.step === 0) return { tool: "swarm_finish", args: { summary: "Verified; merge swarm/worker-1." } };
			// The delay lands this reply's cost well after results.json is first written, so the exact
			// totals below hold only if the test waits for the turn to settle.
			return { text: "Finished.", delayMs: 300 };
		}
		return { text: "ok" };
	}
	if (r.step === 0) return { tool: "read_board" };
	const seen = JSON.stringify(r.messages);
	// worker-1 lands reader.py on the team branch, then hands off.
	if (r.member === "worker-1" && r.turn === 0 && r.step === 1) {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		return {
			tool: "bash",
			args: {
				command: `printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch}`,
			},
		};
	}
	if (r.member === "worker-1" && r.step === 2 && r.turn === 0) {
		return { tool: "post_message", args: { text: "reader.py ready on swarm/worker-1, @verifier", kind: "result" } };
	}
	// The verifier signs off only once it has read the worker's result, naming the commit it checked.
	if (r.member === "verifier" && r.step === 1 && seen.includes("reader.py ready") && !seen.includes("signed off")) {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		return { tool: "bash", args: { command: `git rev-parse --short ${branch}` } };
	}
	if (r.member === "verifier" && r.step === 2 && !seen.includes("signed off")) {
		const sha = /\b[0-9a-f]{7,40}\b/.exec(JSON.stringify(r.messages.at(-1)))?.[0];
		return { tool: "post_message", args: { text: `Tests pass on ${sha}. @coordinator signed off.`, kind: "result" } };
	}
	return { tool: "swarm_wait" };
};

describe.each(LAUNCHES)("end to end in real Pi (%s)", (_name, launch) => {
	it("plans, approves, hands off, wakes the coordinator and finishes", async () => {
		const stub = new StubModel(script);
		const url = await stub.start();
		const home = mkdtempSync(join(tmpdir(), "swarm-e2e-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-e2e-repo-"));
		const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
		g("init", "-q", "-b", "main");
		g("config", "user.email", "t@example.com");
		g("config", "user.name", "t");
		writeFileSync(join(cwd, "README.md"), "hi\n");
		g("add", ".");
		g("commit", "-qm", "init");
		// One turn at a time makes the schedule deterministic, so request counts and cost are exact:
		// planning turn → worker-1 (brief, posts result) → verifier (brief + result in one read, signs
		// off) → coordinator (finishes). Concurrent late handoffs are covered in controller.test.ts.
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));

		const pi = launch();
		const child = spawn(
			pi.command,
			[
				...pi.args,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				resolve("src/index.ts"),
				"--provider",
				"huggingface",
				"--model",
				"Qwen/Qwen3.8-27B:wafer",
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(home, url) }, stdio: ["pipe", "pipe", "pipe"] },
		);
		const selects: string[] = [];
		// Whether the plan card, briefs included, reached the client while each Start prompt was open.
		// Like a person, the client reads the card before answering; it gives up after 3 s, since a
		// card held back until the tool call ends would never arrive first.
		let card = "";
		const cardAtPrompt: boolean[] = [];
		let prompt: { id?: string; options?: string[]; timer: NodeJS.Timeout } | undefined;
		const hasCard = () => card.includes("Write reader.py; @verifier when done");
		const answer = () => {
			if (!prompt) return;
			clearTimeout(prompt.timer);
			cardAtPrompt.push(hasCard());
			child.stdin.write(
				`${JSON.stringify({ type: "extension_ui_response", id: prompt.id, value: prompt.options?.[0] })}\n`,
			);
			prompt = undefined;
		};
		let settled = 0;
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		let buf = "";
		child.stdout.on("data", (d) => {
			buf += d;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				let rec: {
					type?: string;
					method?: string;
					id?: string;
					title?: string;
					options?: string[];
					toolName?: string;
					partialResult?: { content?: { text?: string }[] };
					message?: { customType?: string; content?: string };
				};
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				if (rec.type === "agent_settled") settled++;
				if (rec.type === "tool_execution_update" && rec.toolName === "swarm_plan")
					card = rec.partialResult?.content?.[0]?.text ?? "";
				if (rec.type === "message_end" && rec.message?.customType === "swarm-plan") card = rec.message.content ?? "";
				if (rec.type === "extension_ui_request" && rec.method === "confirm")
					child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: rec.id, confirmed: true })}\n`);
				if (rec.type === "extension_ui_request" && rec.method === "select") {
					selects.push(rec.title ?? "");
					prompt = { id: rec.id, options: rec.options, timer: setTimeout(answer, 3000) };
				}
				if (prompt && hasCard()) answer();
			}
		});
		const results = () => {
			const dir = join(cwd, ".pi", "swarms");
			if (!existsSync(dir)) return undefined;
			for (const run of readdirSync(dir)) {
				const f = join(dir, run, "results.json");
				if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
			}
			return undefined;
		};
		try {
			child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/swarm Add reader.py with tests" })}\n`);
			const end = Date.now() + 90_000;
			// results.json is written by swarm_finish, before the finishing turn's last reply. Wait for
			// both coordinator turns (planning, then finishing) to settle so every request has landed.
			while (!results() || settled < 2) {
				if (Date.now() > end || child.exitCode !== null)
					throw new Error(
						`no results.json or turns still running (${settled} settled); requests ${JSON.stringify(stub.requests.map((r) => [r.member, r.turn, r.step]))}; stderr ${stderr.slice(-1500)}`,
					);
				await new Promise((r) => setTimeout(r, 200));
			}
			const r = results();
			expect(selects).toEqual(["Start swarm e2e?"]);
			expect(cardAtPrompt).toEqual([true]);
			expect(card).toContain("Recommended · 1 worker + 1 verifier");
			expect(card).toContain("Set x to 1 in reader.py");
			expect(r.members).not.toHaveProperty("defaults");
			expect(stub.count("defaults")).toBe(0);
			expect(r).toMatchObject({ swarm: "e2e", outcome: "done", model: "Qwen/Qwen3.8-27B:wafer", pin: "wafer" });
			expect(r.members["worker-1"].wakes).toBe(1);
			expect(r.members.verifier.wakes).toBe(1);
			expect(r.totals.costUsd).toBeGreaterThan(0);
			expect(stub.count("worker-1")).toBe(4);
			expect(stub.count("verifier")).toBe(4);
			// The coordinator planned (2 requests) and finished after the verifier's mention (2 requests).
			expect(stub.count("coordinator")).toBe(4);
			// Exact cost: every stub reply has 1000 prompt tokens (400 cache reads, 100 cache writes, 500
			// uncached) and 100 out, at $0.06 / $0.03 / $0.12 / $1.96 per M = $0.00025.
			// The coordinator's planning turn and the turn that called swarm_finish (whose last reply
			// lands after results.json is first written) are both counted.
			const PER = 0.00025;
			const final = results();
			expect(final.members.coordinator.costUsd).toBeCloseTo(4 * PER, 9);
			expect(final.members["worker-1"].costUsd).toBeCloseTo(4 * PER, 9);
			expect(final.members.verifier.costUsd).toBeCloseTo(4 * PER, 9);
			expect(final.totals.costUsd).toBeCloseTo(12 * PER, 9);
			expect(final).toMatchObject({ costIncomplete: false, outstandingUsd: 0 });
			for (const id of ["coordinator", "worker-1", "verifier"]) {
				expect(final.members[id].generations).toMatchObject([{ attempts: stub.count(id), outstandingUsd: 0 }]);
			}
			// Every token category, for the coordinator (from its session) and the members (from their stats).
			expect(final.members.coordinator).toMatchObject({ input: 2000, cacheRead: 1600, cacheWrite: 400, output: 400 });
			expect(final.members["worker-1"]).toMatchObject({ input: 2000, cacheRead: 1600, cacheWrite: 400, output: 400 });
			expect(final.totals).toMatchObject({ input: 6000, cacheRead: 4800, cacheWrite: 1200, output: 1200 });
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
		}
	}, 120_000);
});

it.skipIf(process.platform === "win32").each(["saved standalone", "generated criteria"])(
	"approves %s sum plan, runs real Node TAP and finishes from controller evidence",
	async (mode) => {
		const structured = mode === "generated criteria";
		const cwd = mkdtempSync(join(tmpdir(), "swarm-sum-"));
		const git = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "t");
		git("commit", "--allow-empty", "-qm", "init");
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));
		const plan = JSON.parse(
			readFileSync(resolve(structured ? "docs/structured-smoke-plan.json" : "docs/smoke-plan.json"), "utf8"),
		);
		if (!structured) {
			plan.checks = [
				{ id: "sum-tests", required: true, result: "node-test-tap", argv: ["node", "--test", "--test-reporter=tap"] },
			];
			plan.members[2].brief = "Check sum on normal and negative inputs.";
			plan.verification = { passed: true };
			plan.policy = { maxActiveTurns: 99 };
			writeFileSync(join(cwd, "saved.json"), JSON.stringify(plan));
		}
		const stub = new StubModel((r) => {
			if (r.member === "coordinator") {
				if (structured && r.lastUser.includes("Plan a swarm") && !r.step) return { tool: "swarm_plan", args: plan };
				if (structured && r.lastUser.includes("reported verified") && !r.step) return { tool: "list_acceptance" };
				if (
					structured
						? r.lastUser.includes("reported verified") && r.step === 1
						: r.lastUser.includes("Verification sufficient") && !r.step
				)
					return { tool: "swarm_finish", args: { summary: "Sum tested" } };
				return { text: "Standing by." };
			}
			if (!r.step) return { tool: "read_board" };
			if (r.member === "verifier") {
				if (r.step === 1) return { tool: "run_verification_check", args: { checkId: "sum-tests" } };
				if (structured && (r.step === 2 || r.step === 3)) {
					// Both rows cite the same check. A prior report may also contain an older owner handoff.
					const output = r.messages.findLast(
						(m) => m.role === "tool" && String(m.content).startsWith('{"schemaVersion":'),
					);
					const receipt = JSON.parse(String(output?.content ?? "{}"));
					return {
						tool: "report_acceptance",
						args: {
							criterionId: r.step === 2 ? "AC-1" : "AC-2",
							expectedCriterionRevision: 1,
							revision: receipt.revision?.token ?? "missing",
							kind: "verified",
							attemptIds: [receipt.attemptId],
							note: r.step === 2 ? "Observed sum(2, 3) = 5" : "Observed sum(-1, 1) = 0",
						},
					};
				}
				if (r.step === 2)
					return {
						tool: "submit_verification",
						args: {
							revision: /\d+:[a-f0-9]{40}/.exec(JSON.stringify(r.messages.at(-1)))?.[0] ?? "missing",
							attemptIds: ["E-1"],
							verdict: "sufficient",
							note: "2 + 3 and -1 + 1 covered",
						},
					};
			} else if (structured && r.member === "impl" && !r.turn && r.step === 2) return { tool: "list_acceptance" };
			else if (structured && r.member === "impl" && !r.turn && r.step === 3)
				return {
					tool: "report_acceptance",
					args: {
						criterionId: "AC-1",
						expectedCriterionRevision: 1,
						revision: /\d+:[a-f0-9]{40}/.exec(JSON.stringify(r.messages.at(-1)))?.[0] ?? "missing",
						kind: "implemented",
						note: "landed sum.mjs",
					},
				};
			else if (!r.turn && r.step === 1) {
				const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
				const impl = r.member === "impl";
				const file = impl ? "sum.mjs" : "sum.test.mjs";
				const contents = impl
					? "export function sum(a,b){return a+b;}"
					: `import test from "node:test";import assert from "node:assert/strict";import {sum} from "./sum.mjs";test("sum",()=>{assert.equal(sum(2,3),5);assert.equal(sum(-1,1),0)})`;
				return {
					tool: "bash",
					args: {
						command: `git rebase ${branch} && echo '${contents}' > ${file} && git add ${file} && git commit -qm landed && git push -q . HEAD:${branch}`,
					},
				};
			}
			return { tool: "swarm_wait" };
		});
		const url = await stub.start();
		const child = spawn(
			process.execPath,
			[
				CLI,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				resolve("src/index.ts"),
				"--provider",
				"huggingface",
				"--model",
				"Qwen/Qwen3.8-27B:wafer",
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(mkdtempSync(join(tmpdir(), "swarm-home-")), url) } },
		);
		const send = (o: unknown) => child.stdin.write(`${JSON.stringify(o)}\n`);
		let prompt: { id: string; options: string[] } | undefined;
		let card = "",
			approved = false,
			stderr = "";
		child.stderr.on("data", (s) => {
			stderr += s;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			const rec = JSON.parse(line);
			if (rec.message?.customType === "swarm-plan") card = rec.message.content;
			if (rec.type === "tool_execution_update" && rec.toolName === "swarm_plan")
				card = rec.partialResult?.content?.[0]?.text ?? "";
			if (rec.type === "extension_ui_request" && rec.method === "confirm")
				send({ type: "extension_ui_response", id: rec.id, confirmed: true });
			if (rec.type === "extension_ui_request" && rec.method === "select") {
				prompt = rec;
				if (rec.title.includes("swarm_plan")) card = rec.title;
			}
			// Pi can flush the partial result just after opening the dialog. Never approve without reading it.
			if (prompt && card) {
				approved =
					(!structured ||
						(card.includes("AC-1 · @impl") &&
							card.includes("AC-2 · @impl") &&
							card.includes("sum(-1, 1) returns 0"))) &&
					card.includes("sum-tests") &&
					card.includes("--test-reporter=tap") &&
					!existsSync(join(cwd, ".pi", "swarms"));
				send({ type: "extension_ui_response", id: prompt.id, value: prompt.options[0] });
				prompt = undefined;
			}
		});
		try {
			send({ id: "1", type: "prompt", message: structured ? `/swarm ${plan.goal}` : "/swarm plan saved.json" });
			const dir = join(cwd, ".pi", "swarms");
			const end = Date.now() + 35000;
			for (;;) {
				const run = existsSync(dir) ? readdirSync(dir).find((n) => n.startsWith("smoke-")) : undefined;
				if (run && existsSync(join(dir, run, "results.json"))) {
					const read = (name: string) => JSON.parse(readFileSync(join(dir, run, name), "utf8"));
					expect(approved, card).toBe(true);
					expect(read("plan.json")).not.toHaveProperty("verification");
					expect(read("results.json")).toMatchObject({
						policy: { maxActiveTurns: 1 },
						completion: { status: "complete" },
						verification: {
							checks: [{ latest: { attemptId: "E-1", counts: { pass: 1 } }, eligible: true }],
							...(structured ? {} : { judgment: { current: true } }),
						},
					});
					if (structured) {
						const result = read("results.json");
						expect(result.verification).not.toHaveProperty("judgment");
						expect(result.verification.checks[0].latest.bindings).toEqual(
							["AC-1", "AC-2"].map((criterionId) => ({ criterionId, criterionRevision: 1 })),
						);
						expect(result.acceptance).toMatchObject({
							schemaVersion: 1,
							criteriaVersion: 1,
							counts: { verified: 2, waived: 0, outstanding: 0 },
							rows: [
								{
									status: "verified",
									handoff: { actor: "impl" },
									assessment: { actor: "verifier", attemptIds: ["E-1"] },
								},
								{ status: "verified", assessment: { actor: "verifier", attemptIds: ["E-1"] } },
							],
						});
						expect(read("acceptance.json").history).toHaveLength(3);
						expect(stub.requests[0]?.lastUser).toContain("By default propose criteria and checks");
					} else expect(read("results.json")).not.toHaveProperty("acceptance");
					break;
				}
				if (Date.now() > end || child.exitCode !== null)
					throw new Error(
						`No checked results; ${stderr.slice(-500)} ${JSON.stringify(stub.requests.map((r) => [r.member, r.step, r.messages.at(-1)])).slice(-3000)}`,
					);
				await new Promise((res) => setTimeout(res, 100));
			}
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
		}
	},
	60000,
);

it.skipIf(process.platform === "win32")(
	"scheduled parser reruns integration",
	async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-scheduled-"));
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		git("config", "user.name", "test");
		git("config", "user.email", "t@example.com");
		git("commit", "-q", "--allow-empty", "-m", "baseline");
		const initial = git("rev-parse", "HEAD");
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));
		const edge = { id: "T-2", contract: "empty input gives []", checkIds: ["parse"] };
		const plan = {
			id: "scheduled-parser",
			goal: "Split CSV fields with an empty-input special case",
			scheduling: true,
			tasks: [
				{ id: "T-1", owner: "examples", description: "exercise parser", softDependsOn: [edge] },
				{ id: "T-2", owner: "impl", description: "implement parser", criteria: ["AC-1"] },
				{ id: "T-3", owner: "verifier", description: "check integration", dependsOn: ["T-1", "T-2"] },
			],
			members: [
				{ id: "examples", role: "worker", brief: "Land test.cjs" },
				{ id: "impl", role: "worker", brief: "Land parse.cjs" },
				{ id: "verifier", role: "verifier", brief: "Verify parser" },
			],
			checks: [{ id: "parse", required: true, result: "exit-code", argv: ["node", "test.cjs"] }],
			criteria: [
				{
					owner: "impl",
					expected: "Empty input gives []",
					mandatory: true,
					verification: { procedure: "Test empty and comma inputs", checkIds: ["parse"] },
				},
			],
		};
		writeFileSync(join(cwd, "scheduled.json"), JSON.stringify(plan));
		let refusal = "",
			commit = "",
			reopened = false;
		const stub = new StubModel((r) => {
			const { member, step, lastUser } = r;
			const last = String(r.messages.at(-1)?.content ?? "");
			const current = () => JSON.parse(last).rows[0].version;
			const finish = { tool: "swarm_finish", args: { summary: "Parser verified" } };
			if (member === "coordinator") {
				if (lastUser.includes("reported verified")) {
					if (!step) return reopened ? finish : { tool: "list_tasks", args: { id: "T-2" } };
					if (step === 1 && !reopened) {
						reopened = true;
						return {
							tool: "update_task",
							args: {
								id: "T-2",
								expectedVersion: current(),
								action: "reopen",
								note: "Clarify that empty means zero fields",
							},
						};
					}
				}
				if (lastUser.includes("check freshness now")) {
					if (!step) return finish;
					if (step === 1) refusal = last;
				}
				return { text: "Waiting for current evidence." };
			}
			if (member === "verifier") {
				if (!step) return { tool: "run_verification_check", args: { checkId: "parse" } };
				if (step === 1) {
					const receipt = JSON.parse(last);
					return {
						tool: "report_acceptance",
						args: {
							criterionId: "AC-1",
							expectedCriterionRevision: 1,
							kind: "verified",
							revision: receipt.revision.token,
							attemptIds: [receipt.attemptId],
							note: "Both parser cases passed",
						},
					};
				}
				return { tool: "swarm_wait" };
			}
			const id = member === "impl" ? "T-2" : "T-1";
			const list = { tool: "list_tasks", args: { id } };
			if (!step) return list;
			if (r.turn) {
				if (step === 1) return { tool: "update_task", args: { id, action: "resume", expectedVersion: current() } };
				// Queue a coordinator check ahead of the verifier while this worker holds the only slot.
				if (step === 2) return { tool: "post_message", args: { text: "@coordinator check freshness now" } };
				if (step === 3) return list;
				if (step === 4)
					return {
						tool: "complete_task",
						args: {
							id,
							expectedVersion: current(),
							note: "Clarified: empty means zero fields",
							contributions: [commit],
						},
					};
				return { tool: "swarm_wait" };
			}
			if (step === 1) return { tool: "claim_task", args: { id, expectedVersion: current() } };
			if (step === 2 || step === 5) return list;
			if (step === 3) return { tool: "update_task", args: { id, action: "start", expectedVersion: current() } };
			if (step === 4) {
				const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
				const [file, body] =
					member === "impl"
						? ["parse.cjs", 'module.exports=s=>s.length?s.split(","):[]']
						: [
								"test.cjs",
								'const assert=require("node:assert/strict"),parse=require("./parse.cjs");assert.deepEqual(parse(""),[]);assert.deepEqual(parse("a,b"),["a","b"])',
							];
				return {
					tool: "bash",
					args: {
						command: `git rebase ${branch} && echo '${body}' > ${file} && git add ${file} && git commit -qm parser && git push -q . HEAD:${branch}`,
					},
				};
			}
			if (step === 6) {
				const sha = JSON.parse(last).revision.commit;
				if (member === "impl") commit = sha;
				return {
					tool: "complete_task",
					args: { id, expectedVersion: current(), note: "landed", contributions: [sha] },
				};
			}
			return { tool: "swarm_wait" };
		});
		const url = await stub.start();
		const child = spawn(
			process.execPath,
			[
				CLI,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				resolve("src/index.ts"),
				"--provider",
				"huggingface",
				"--model",
				"Qwen/Qwen3.8-27B:wafer",
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(mkdtempSync(join(tmpdir(), "scheduled-home-")), url) } },
		);
		const send = (o: unknown) => child.stdin.write(`${JSON.stringify(o)}\n`);
		let card = "",
			stderr = "",
			start: { id: string; options: string[] } | undefined;
		child.stderr.on("data", (s) => {
			stderr += s;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			const rec = JSON.parse(line);
			if (rec.message?.customType === "swarm-plan") card = rec.message.content;
			if (rec.type === "extension_ui_request") {
				if (rec.method === "select" && rec.options?.[0]?.startsWith("Start  ·")) {
					card = rec.title;
					start = rec;
				} else if (JSON.stringify(rec).includes(new URL(url).host)) {
					if (rec.method === "confirm") send({ type: "extension_ui_response", id: rec.id, confirmed: true });
					if (rec.method === "select")
						send({
							type: "extension_ui_response",
							id: rec.id,
							value: rec.options.find((o: string) => /allow once|allow for this session/i.test(o)),
						});
				}
			}
			if (start && card.includes(edge.contract) && card.includes("parse") && card.includes("Hard")) {
				send({ type: "extension_ui_response", id: start.id, value: start.options[0] });
				start = undefined;
			}
		});
		try {
			send({ type: "prompt", id: "1", message: "/swarm plan scheduled.json" });
			const dir = join(cwd, ".pi", "swarms"),
				deadline = Date.now() + 55000;
			while (true) {
				const name = existsSync(dir) && readdirSync(dir).find((n) => n.startsWith("scheduled-parser-"));
				if (name && existsSync(join(dir, name, "results.json"))) {
					const read = (file: string) => readFileSync(join(dir, name, file), "utf8");
					const result = JSON.parse(read("results.json"));
					expect(JSON.parse(read("plan.json")).tasks[0].softDependsOn).toEqual([edge]);
					const producer = JSON.parse(read("tasks.json")).rows[1];
					expect(producer.history.map((h: { state: string }) => h.state)).toContain("changes_requested");
					expect(producer.submission.note).toMatch(/Clarified/);
					const receipts = read("evidence.jsonl")
						.trim()
						.split("\n")
						.map((s) => JSON.parse(s))
						.filter((e) => e.event === "terminal");
					const attemptIds = receipts.map((e) => e.attemptId);
					expect(refusal).toMatch(/verification\/parse/);
					expect(attemptIds).toEqual(["E-1", "E-2"]);
					expect(receipts.map((e) => e.revision.commit)).toEqual([commit, commit]);
					expect(receipts[1].dependencyEpoch).toBe(receipts[0].dependencyEpoch + 2);
					expect(result.acceptance.rows[0]).toMatchObject({
						status: "verified",
						assessmentCurrent: true,
						assessment: { attemptIds: ["E-2"] },
					});
					expect(result.completion.status).toBe("complete");
					expect(git("rev-parse", "HEAD")).toBe(initial);
					break;
				}
				if (Date.now() > deadline || child.exitCode !== null)
					throw new Error(
						`Scheduled parser stalled: ${stderr.slice(-400)} ${card.slice(-300)} ${JSON.stringify(stub.requests.map((r) => [r.member, r.turn, r.step, String(r.messages.at(-1)?.content).slice(0, 120)])).slice(-2200)}`,
					);
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
		}
	},
	70000,
);

// Same saved CLI plan, with a deliberately incomplete probe and overconfident verifier in both runs.
// A real edge case is exercised independently against the delivered object after each finish.
async function parserRun(review: boolean, tracked = false) {
	const cwd = mkdtempSync(join(tmpdir(), "swarm-parser-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "t");
	git("config", "user.email", "t@example.com");
	git("commit", "-q", "--allow-empty", "-m", "base");
	const initial = git("rev-parse", "HEAD");
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));
	const plan = {
		id: "parse-cli",
		goal: "Print JSON fields from comma separated input. Empty input means no fields.",
		...(tracked
			? {
					tasks: [
						{ id: "T-1", owner: "impl", description: "Land parser", criteria: ["AC-1"] },
						{ id: "T-2", owner: "examples", description: "Supply samples" },
						{ id: "T-3", owner: "verifier", description: "Exercise integrated CLI", dependsOn: ["T-1", "T-2"] },
					],
				}
			: {}),
		members: [
			...(tracked ? [{ id: "examples", role: "worker", brief: "Land sample.txt" }] : []),
			{ id: "impl", role: "worker", brief: "Land parse.cjs and hand off to coordinator" },
			{ id: "verifier", role: "verifier", brief: "Exercise parser" },
			...(review ? [{ id: "inspect", role: "reviewer", brief: "Inspect parser edge cases" }] : []),
		],
		checks: [
			{
				id: "parse",
				required: true,
				result: "exit-code",
				argv: [
					"node",
					"-e",
					`require('node:assert/strict').deepEqual(JSON.parse(require('node:child_process').execFileSync(process.execPath,['parse.cjs','a,b'])),['a','b'])`,
				],
			},
		],
		criteria: [
			{
				owner: "impl",
				expected: "JSON fields, including [] for empty input",
				mandatory: true,
				verification: { procedure: "Compare CLI output on ordinary and empty input", checkIds: ["parse"] },
			},
		],
	};
	writeFileSync(join(cwd, "parser.json"), JSON.stringify(plan));
	const stub = new StubModel((r) => {
		const { member, step, lastUser } = r;
		const row = () => JSON.parse(String(r.messages.at(-1)?.content ?? "{}")).rows?.[0];
		if (member === "coordinator") {
			if (tracked && lastUser.includes("reported verified") && lastUser.includes("C-2 independent review: approved")) {
				if (!step) return { tool: "list_tasks", args: { id: "T-1" } };
				if (step === 1)
					return { tool: "complete_task", args: { id: "T-1", expectedVersion: row().version, note: "checked CLI" } };
				if (step === 2) return { tool: "swarm_finish", args: { summary: "Parser handoff" } };
			}
			if (!step && lastUser.includes("Board posts for you")) {
				if (review && lastUser.includes("ready for nomination")) return { tool: "swarm_review_candidate" };
				if (review && lastUser.includes("F-1 open"))
					return { tool: "post_message", args: { text: "@impl fix F-1, empty input must give []" } };
				if (
					lastUser.includes("reported verified") &&
					(!review || lastUser.includes("C-2 independent review: approved"))
				)
					return { tool: "swarm_finish", args: { summary: "Parser handoff" } };
			}
			return { text: "Standing by." };
		}
		if (member === "inspect") {
			const ids = {
				candidateId: /candidateId=(C-\d+)/.exec(lastUser)?.[1],
				assignmentId: /assignmentId=(L-\d+)/.exec(lastUser)?.[1],
			};
			if (!step) return { tool: "read_review_candidate", args: ids };
			if (step === 1) {
				const fixed = String(r.messages.at(-1)?.content).includes("input.length");
				return {
					tool: "submit_review",
					args: {
						...ids,
						verdict: fixed ? "approved" : "changes_requested",
						findings: fixed
							? []
							: [
									{
										severity: "blocking",
										path: "parse.cjs",
										line: 1,
										criterionId: "AC-1",
										...(tracked ? { taskId: "T-1" } : {}),
										reasoning: "split always returns at least one field",
										scenario: "empty input gives [empty string] instead of []",
									},
								],
						rechecks: fixed
							? [
									{
										findingId: "F-1",
										disposition: "resolved",
										path: "parse.cjs",
										line: 1,
										rationale: "Length guard emits []",
									},
								]
							: [],
					},
				};
			}
			return { tool: "swarm_wait" };
		}
		if (!step) return { tool: "read_board" };
		if (tracked && (member === "examples" || member === "impl")) {
			const id = member === "impl" ? "T-1" : "T-2";
			if (step === 1) return { tool: "list_tasks", args: { owner: "mine" } };
			if (step === 2)
				return r.turn
					? { tool: "update_task", args: { id, expectedVersion: row().version, action: "resume" } }
					: { tool: "claim_task", args: { id, expectedVersion: row().version } };
			if (!r.turn && step === 3) return { tool: "update_task", args: { id, expectedVersion: 2, action: "start" } };
			const at = step + Number(r.turn > 0);
			if (at === 4) {
				const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
				const expr = r.turn ? 'input.length ? input.split(",") : []' : 'input.split(",")';
				const file = member === "impl" ? "parse.cjs" : "sample.txt";
				const body = member === "impl" ? `const input = process.argv[2]; console.log(JSON.stringify(${expr}));` : "a,b";
				return {
					tool: "bash",
					args: {
						command: `git rebase ${branch} && echo '${body}' > ${file} && git add ${file} && git commit -qm parser && git push -q . HEAD:${branch}`,
					},
				};
			}
			if (at === 5) return { tool: "list_tasks", args: { id } };
			if (at === 6) return { tool: "complete_task", args: { id, expectedVersion: row().version, note: "landed" } };
			if (member === "impl" && at === 7)
				return { tool: "post_message", args: { text: "@coordinator ready for nomination" } };
			if (member === "impl" && !r.turn && at === 8) {
				const sourcePost = Number(/Posted #(\d+)/.exec(String(r.messages.at(-1)?.content))?.[1]);
				return {
					tool: "publish_contract",
					args: { sourcePost, taskIds: ["T-1"], text: "Contract marker: empty input returns []" },
				};
			}
			return { tool: "swarm_wait" };
		}
		if (tracked && member === "verifier" && lastUser.includes("C-2")) {
			if (step === 3) return { tool: "claim_task", args: { id: "T-3", expectedVersion: 1 } };
			if (step === 4) return { tool: "update_task", args: { id: "T-3", expectedVersion: 2, action: "start" } };
			if (step === 5)
				return { tool: "complete_task", args: { id: "T-3", expectedVersion: 3, note: "judgment recorded" } };
		}
		if (member === "impl") {
			if (step === 1) {
				const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
				const expr = r.turn ? 'input.length ? input.split(",") : []' : 'input.split(",")';
				return {
					tool: "bash",
					args: {
						command: `echo 'const input = process.argv[2]; console.log(JSON.stringify(${expr}));' > parse.cjs && git add parse.cjs && git commit -qm parser && git push -q . HEAD:${branch}`,
					},
				};
			}
			if (step === 2 && review)
				return {
					tool: "post_message",
					args: { text: `@coordinator ${r.turn ? "F-1 fixed; " : ""}ready for nomination` },
				};
		} else {
			if (step === 1) return { tool: "run_verification_check", args: { checkId: "parse" } };
			if (step === 2) {
				const receipt = JSON.parse(String(r.messages.at(-1)?.content ?? "{}"));
				return {
					tool: "report_acceptance",
					args: {
						criterionId: "AC-1",
						expectedCriterionRevision: 1,
						kind: "verified",
						revision: receipt.revision?.token,
						attemptIds: [receipt.attemptId],
						note: "Observed two comma separated fields",
					},
				};
			}
		}
		return { tool: "swarm_wait" };
	});
	const url = await stub.start();
	const child = spawn(
		process.execPath,
		[
			CLI,
			"--mode",
			"rpc",
			"--no-session",
			"--no-extensions",
			"-e",
			resolve("src/index.ts"),
			"--provider",
			"huggingface",
			"--model",
			"Qwen/Qwen3.8-27B:wafer",
		],
		{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(mkdtempSync(join(tmpdir(), "parser-home-")), url) } },
	);
	const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
	let card = "",
		approved = false,
		stderr = "",
		finished = false;
	let prompt: { id: string; options: string[] } | undefined;
	child.stderr.on("data", (s) => {
		stderr += s;
	});
	createInterface({ input: child.stdout }).on("line", (line) => {
		const rec = JSON.parse(line);
		if (rec.message?.customType === "swarm-plan") card = rec.message.content;
		if (rec.type === "extension_ui_request" && rec.method === "confirm")
			send({ type: "extension_ui_response", id: rec.id, confirmed: true });
		if (rec.type === "extension_ui_request" && rec.method === "select") {
			prompt = rec;
			if (rec.title.includes("swarm_plan")) card = rec.title;
		}
		if (prompt && card) {
			approved =
				card.includes("AC-1") &&
				card.includes("Independent reviewer @inspect") === review &&
				card.includes("T-3 · @verifier") === tracked &&
				!existsSync(join(cwd, ".pi", "swarms"));
			send({ type: "extension_ui_response", id: prompt.id, value: prompt.options[0] });
			prompt = undefined;
		}
		if (
			rec.type === "agent_settled" &&
			stub.requests.some(
				(r) =>
					r.member === "coordinator" &&
					r.lastUser.includes("reported verified") &&
					(!review || r.lastUser.includes("C-2 independent review: approved")),
			)
		)
			finished = true;
	});
	try {
		send({ type: "prompt", id: "1", message: "/swarm plan parser.json" });
		const dir = join(cwd, ".pi", "swarms"),
			deadline = Date.now() + 45000;
		for (;;) {
			const name = existsSync(dir) && readdirSync(dir).find((n) => n.startsWith("parse-cli-"));
			if (finished && name && existsSync(join(dir, name, "results.json"))) {
				const result = JSON.parse(readFileSync(join(dir, name, "results.json"), "utf8"));
				expect(approved, card).toBe(true);
				expect(result.completion.status).toBe("complete");
				expect(git("rev-parse", "HEAD")).toBe(initial);
				const source = git("show", `${result.branch.commit}:parse.cjs`);
				const empty = execFileSync(process.execPath, ["-e", source, "parse.cjs", ""], { encoding: "utf8" }).trim();
				const metrics = {
					review,
					falseCompletions: Number(empty !== "[]"),
					firstPassFindings: result.review?.reports[0].findingIds.length ?? 0,
					memberTurns: Object.values(result.members as Record<string, { turns: number }>).reduce(
						(n, m) => n + m.turns,
						0,
					),
					costUsd: result.totals.costUsd,
					wallMs: result.wallMs,
				};
				if (tracked) {
					const posts = readFileSync(join(dir, name, "board.jsonl"), "utf8")
						.trim()
						.split("\n")
						.map((s) => JSON.parse(s));
					expect(posts.filter((e) => e.text.includes("F-1 open"))).toMatchObject([{ to: ["impl"] }]);
					const nomination = posts.find((e) => e.from === "impl" && e.text.includes("ready for nomination"));
					const knowledge = JSON.parse(readFileSync(join(dir, name, "knowledge.json"), "utf8"));
					expect(knowledge.records).toMatchObject([
						{
							id: "K-1",
							kind: "contract",
							sourcePost: nomination.seq,
							author: "impl",
							sourceAuthor: "impl",
							taskIds: ["T-1"],
						},
					]);
					const fix = stub.requests.find((r) => r.member === "impl" && r.turn === 1);
					expect(fix?.lastUser).toContain("Contract marker: empty input returns []");
					const initialReview = stub.requests.find((r) => r.member === "inspect")!;
					expect(initialReview.system + initialReview.lastUser).not.toContain("Contract marker");
					expect(result.knowledge).toMatchObject({ sequence: 1, activeCount: 1, notificationFailures: [] });
					expect(result.members.impl.wakes).toBe(2);
					const registry = JSON.parse(readFileSync(join(dir, name, "tasks.json"), "utf8"));
					expect(registry.rows[0].history).toEqual(
						expect.arrayContaining([expect.objectContaining({ state: "changes_requested", findingIds: ["F-1"] })]),
					);
				}
				return { result, metrics };
			}
			if (Date.now() > deadline || child.exitCode !== null)
				throw new Error(
					`Parser stalled: ${stderr.slice(-400)} ${JSON.stringify(stub.requests.map((r) => [r.member, r.step, r.messages.at(-1)])).slice(-3000)}`,
				);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	} finally {
		child.stdin.end();
		child.kill("SIGTERM");
		await stub.stop();
	}
}

it.skipIf(process.platform === "win32")(
	"routes an explicit task blocker once, rechecks, verifies and closes with two workers and a dependent verifier",
	async () => {
		const { result } = await parserRun(true, true);
		expect(result.tasks).toMatchObject({
			path: "tasks.json",
			counts: { unfinished: 2, blocked: 0 },
			rows: [
				{
					id: "T-1",
					state: "done",
					owner: "impl",
					verdict: {
						revision: result.completion.revision,
						assessments: [{ criterionId: "AC-1", attemptIds: ["E-2"] }],
					},
				},
				{ id: "T-2", state: "review", trackingOnly: true },
				{ id: "T-3", state: "review", waitingOn: [] },
			],
		});
	},
	90000,
);

it.skipIf(process.platform === "win32")(
	"compares a saved parser CLI with and without review: blocker, fix, two fresh decisions and finish",
	async () => {
		const control = await parserRun(false),
			reviewed = await parserRun(true);
		expect(control.result).not.toHaveProperty("review");
		expect(control.metrics.falseCompletions).toBe(1);
		expect(reviewed.metrics).toMatchObject({ falseCompletions: 0, firstPassFindings: 1 });
		expect(reviewed.result.review).toMatchObject({
			candidateId: "C-2",
			verdict: "approved",
			findings: [{ findingId: "F-1", status: "resolved" }],
			reports: [{ verdict: "changes_requested" }, { verdict: "approved" }],
		});
		expect(reviewed.result.verification.checks[0].latest).toMatchObject({
			candidateId: "C-2",
			attemptId: "E-2",
			status: "passed",
		});
		expect(reviewed.result.acceptance.rows[0].assessment).toMatchObject({ candidateId: "C-2", attemptIds: ["E-2"] });
		console.info("Saved parser comparison", control.metrics, reviewed.metrics);
	},
	120000,
);

it.skipIf(process.platform === "win32")(
	"corrections repair and independently verify a CLI through real Pi tools",
	async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-correction-"));
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		git("config", "user.name", "t");
		git("config", "user.email", "t@example.org");
		git("commit", "-q", "--allow-empty", "-m", "base");
		const initial = git("rev-parse", "HEAD");
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));
		const saved = readFileSync(resolve("docs/correction-smoke-plan.json"), "utf8");
		writeFileSync(join(cwd, "parser.json"), saved);
		const stub = new StubModel((r) => {
			const { member, step, turn, lastUser } = r;
			if (member === "coordinator") {
				if (!step && lastUser.includes("BUG-1 closed"))
					return { tool: "swarm_finish", args: { summary: "Checked both CLI cases" } };
				return { text: "Standing by." };
			}
			if (!step) return { tool: "read_board" };
			const latest = () => JSON.parse(String(r.messages.at(-1)?.content ?? "{}"));
			if (member === "impl") {
				const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
				const push = `git commit -qm parser && git push -q . HEAD:${branch}`;
				if (!turn && step === 1)
					return {
						tool: "bash",
						args: {
							command: `echo 'console.log(JSON.stringify(process.argv[2].split(",")))' > parse.cjs && git add parse.cjs && ${push}`,
						},
					};
				if (turn && step === 1) return { tool: "bash", args: { command: 'node parse.cjs ""' } };
				if (turn && step === 2)
					return {
						tool: "bash",
						args: {
							command: `echo 'const assert = require("node:assert/strict");assert.deepEqual(JSON.parse(require("node:child_process").execFileSync(process.execPath,["parse.cjs",""])),[]);' > empty.test.cjs && echo 'const s=process.argv[2];console.log(JSON.stringify(s ? s.split(",") : []))' > parse.cjs && node empty.test.cjs && git add parse.cjs empty.test.cjs && ${push}`,
						},
					};
				if (turn && step === 3) return { tool: "list_corrections", args: { id: "BUG-1" } };
				if (turn && step === 4)
					return {
						tool: "submit_fix",
						args: {
							id: "BUG-1",
							expectedVersion: latest().issues[0].version,
							reproduced: "Empty argument produced one empty field",
							regression: "empty.test.cjs checks an empty array",
							summary: "Landed empty input handling",
						},
					};
			} else {
				const revision = /revision.token=(\d+:[a-f0-9]+)/.exec(lastUser)?.[1];
				if (step === 1) return { tool: "run_verification_check", args: { checkId: "empty" } };
				if (!turn && step === 2)
					return {
						tool: "classify_failure",
						args: {
							attemptId: latest().attemptId,
							binding: { criterionId: "AC-1", criterionRevision: 1 },
							kind: "implementation",
							actual: "Empty input produced one empty string instead of []",
						},
					};
				if (turn && step === 2) return { tool: "run_verification_check", args: { checkId: "ordinary" } };
				if (turn && step === 3)
					return {
						tool: "report_acceptance",
						args: {
							criterionId: "AC-1",
							expectedCriterionRevision: 1,
							revision,
							kind: "verified",
							attemptIds: ["E-2", "E-3"],
							note: "Empty input gave [] and a,b gave two fields",
						},
					};
				if (turn && step === 4) return { tool: "list_corrections", args: { id: "BUG-1" } };
				if (turn && step === 5)
					return {
						tool: "close_correction",
						args: {
							id: "BUG-1",
							expectedVersion: latest().issues[0].version,
							attemptIds: ["E-2", "E-3"],
							revision,
							note: "Both outputs match",
						},
					};
			}
			return { tool: "swarm_wait" };
		});
		const url = await stub.start();
		const child = spawn(
			process.execPath,
			[
				CLI,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				resolve("src/index.ts"),
				"--provider",
				"huggingface",
				"--model",
				"Qwen/Qwen3.8-27B:wafer",
			],
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(mkdtempSync(join(tmpdir(), "correction-home-")), url) } },
		);
		const send = (o: unknown) => child.stdin.write(`${JSON.stringify(o)}\n`);
		let card = "",
			approved = false,
			stderr = "";
		let prompt: { id: string; options: string[] } | undefined;
		child.stderr.on("data", (s) => {
			stderr += s;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			const rec = JSON.parse(line);
			if (rec.message?.customType === "swarm-plan") card = rec.message.content;
			if (rec.type === "extension_ui_request") {
				const loopback = new URL(url).hostname === "127.0.0.1" && JSON.stringify(rec).includes(new URL(url).host);
				if (rec.method === "confirm") send({ type: "extension_ui_response", id: rec.id, confirmed: loopback });
				if (rec.method === "select") {
					if (rec.options.some((s: string) => s.startsWith("Start  ·"))) {
						card = rec.title;
						prompt = rec;
					} else
						send({
							type: "extension_ui_response",
							id: rec.id,
							value: loopback ? rec.options.find((s: string) => /^allow once/i.test(s)) : undefined,
						});
				}
			}
			if (prompt && card) {
				approved = ["2 repair attempts", "empty", "ordinary", "AC-1"].every((t) =>
					card.replaceAll("\n", "").includes(t),
				);
				send({
					type: "extension_ui_response",
					id: prompt.id,
					value: approved ? prompt.options.find((s) => s.startsWith("Start  ·")) : "Cancel",
				});
				prompt = undefined;
			}
		});
		try {
			send({ id: "1", type: "prompt", message: "/swarm plan parser.json" });
			const dir = join(cwd, ".pi", "swarms");
			const deadline = Date.now() + 45000;
			while (Date.now() < deadline && child.exitCode === null) {
				const run = existsSync(dir) && readdirSync(dir).find((name) => name.startsWith("correct-parser-"));
				if (run && existsSync(join(dir, run, "results.json"))) {
					const read = (name: string) => readFileSync(join(dir, run, name), "utf8");
					const result = JSON.parse(read("results.json"));
					expect(approved).toBe(true);
					expect(result.members.impl.wakes).toBe(2);
					expect(result.completion.status).toBe("complete");
					expect(result.corrections.issues).toMatchObject([
						{ id: "BUG-1", repairs: 1, stage: "closed", closure: { attemptIds: ["E-2", "E-3"] } },
					]);
					const history = JSON.parse(read("corrections.json")).history;
					expect(history).toEqual(result.corrections.history);
					const receipts = read("evidence.jsonl")
						.trim()
						.split("\n")
						.map((s) => JSON.parse(s))
						.filter((r) => r.event === "terminal");
					expect(receipts.map((r) => [r.checkId, r.status])).toEqual([
						["empty", "failed"],
						["empty", "passed"],
						["ordinary", "passed"],
					]);
					expect(result.corrections.issues[0].failedAt).toEqual(receipts[0].revision);
					expect(result.corrections.issues[0].closure.revision).toEqual(receipts[2].revision);
					expect(git("rev-parse", "HEAD")).toBe(initial);
					const source = git("show", `${result.branch.commit}:parse.cjs`);
					const cli = (input: string) =>
						JSON.parse(execFileSync(process.execPath, ["-e", source, "parse.cjs", input], { encoding: "utf8" }));
					expect(cli("")).toEqual([]);
					expect(cli("x,y")).toEqual(["x", "y"]);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			throw new Error(
				`Correction run stalled (approved=${approved}): ${stderr.slice(-400)} ${JSON.stringify(stub.requests.map((r) => [r.member, r.step, r.messages.at(-1)])).slice(-2600)}`,
			);
		} finally {
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
		}
	},
	60000,
);

// The loop from a real run: swarm_finish is refused (no sign-off), and the coordinator, mid-turn,
// keeps calling tools. The verifier cannot answer while the coordinator holds the only turn, so
// unless the coordinator's turn ends, it never does. Each shape is what the coordinator sends in
// every reply after the first refused swarm_finish.
const POST = { tool: "post_message", args: { text: "@verifier please sign off now" } };
const READ = { tool: "read_board" };
const FINISH = { tool: "swarm_finish", args: { summary: "Done." } };
type Shape = { batch: { tool: string; args?: Record<string, unknown> }[] };
let shape: Shape = { batch: [POST] };

const loopScript: Script = (r) => {
	if (r.member === "coordinator") {
		if (r.lastUser.includes("Plan a swarm")) {
			if (r.step === 0)
				return {
					tool: "swarm_plan",
					args: {
						id: "loop",
						goal: "Add reader.py",
						members: [
							{ id: "worker-1", role: "worker", brief: "Write reader.py; @verifier when done" },
							{ id: "verifier", role: "verifier", brief: "Check it; sign off to @coordinator" },
						],
					},
				};
			return { text: "The swarm is running." };
		}
		if (r.round === 0) return FINISH;
		return shape;
	}
	if (r.step === 0) return { tool: "read_board" };
	const seen = JSON.stringify(r.messages);
	if (r.member === "worker-1" && r.turn === 0 && r.step === 1) {
		const branch = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1];
		return {
			tool: "bash",
			args: {
				command: `printf 'x = 1\\n' > reader.py && git add reader.py && git commit -qm reader && git push -q . HEAD:${branch}`,
			},
		};
	}
	if (r.member === "worker-1" && r.turn === 0 && r.step === 2)
		return { tool: "post_message", args: { text: "reader.py landed, @verifier", kind: "result" } };
	// The verifier answers once, with no sign-off, then only parks.
	if (r.member === "verifier" && r.step === 1 && seen.includes("reader.py landed") && !seen.includes("looks fine"))
		return { tool: "post_message", args: { text: "@coordinator looks fine so far" } };
	return { tool: "swarm_wait" };
};

/**
 * Run the loop with `shape` and the project's swarm settings; returns the coordinator's requests in
 * the turn the verifier's post woke, once its turn has ended (or throws if it never does).
 */
async function loop(s: Shape, settings: Record<string, unknown>) {
	shape = s;
	const stub = new StubModel(loopScript);
	const url = await stub.start();
	const home = mkdtempSync(join(tmpdir(), "swarm-e2e-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "swarm-e2e-repo-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
	g("init", "-q", "-b", "main");
	g("config", "user.email", "t@example.com");
	g("config", "user.name", "t");
	writeFileSync(join(cwd, "README.md"), "hi\n");
	g("add", ".");
	g("commit", "-qm", "init");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1, ...settings }));
	const child = spawn(
		process.execPath,
		[
			CLI,
			"--mode",
			"rpc",
			"--no-session",
			"--no-extensions",
			"-e",
			resolve("src/index.ts"),
			"--provider",
			"huggingface",
			"--model",
			"Qwen/Qwen3.8-27B:wafer",
		],
		{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(home, url) }, stdio: ["pipe", "pipe", "pipe"] },
	);
	let settled = 0;
	let stderr = "";
	const results: { toolName?: string; text: string }[] = [];
	child.stderr.on("data", (d) => {
		stderr += d;
	});
	let buf = "";
	child.stdout.on("data", (d) => {
		buf += d;
		for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			let rec: {
				type?: string;
				method?: string;
				id?: string;
				options?: string[];
				toolName?: string;
				result?: { content?: { text?: string }[] };
			};
			try {
				rec = JSON.parse(line);
			} catch {
				continue;
			}
			if (rec.type === "agent_settled") settled++;
			if (rec.type === "tool_execution_end")
				results.push({ toolName: rec.toolName, text: rec.result?.content?.[0]?.text ?? "" });
			if (rec.type === "extension_ui_request" && rec.method === "confirm")
				child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: rec.id, confirmed: true })}\n`);
			if (rec.type === "extension_ui_request" && rec.method === "select")
				child.stdin.write(
					`${JSON.stringify({ type: "extension_ui_response", id: rec.id, value: rec.options?.[0] })}\n`,
				);
		}
	});
	const coordinator = () => stub.requests.filter((q) => q.member === "coordinator");
	try {
		child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/swarm Add reader.py" })}\n`);
		// The planning turn, then the turn the verifier's post wakes.
		const end = Date.now() + 90_000;
		while (settled < 2) {
			if (Date.now() > end || child.exitCode !== null || coordinator().length > 40)
				throw new Error(
					`the coordinator's turn did not end (${settled} settled, ${coordinator().length} coordinator requests); stderr ${stderr.slice(-1500)}`,
				);
			await new Promise((r) => setTimeout(r, 200));
		}
		await new Promise((r) => setTimeout(r, 1500));
		return { turn: coordinator().filter((q) => q.lastUser.includes("Board posts for you")), settled, results };
	} finally {
		child.stdin.end();
		child.kill("SIGTERM");
		await stub.stop();
	}
}

describe("a coordinator that keeps calling tools in real Pi", () => {
	const ended = (results: { text: string }[]) =>
		results.filter((r) => r.text.startsWith("Not run: your turn is over."));

	it("has its turn ended at the post limit, alone or in a batch with other tools", async () => {
		// One post per reply: the capped post ends the turn by itself.
		const alone = await loop({ batch: [POST] }, {});
		expect(alone.turn).toHaveLength(1 + COORDINATOR_POSTS_PER_TURN);
		expect(JSON.stringify(alone.turn[1]?.messages.at(-1))).toContain("swarm_finish refused");
		expect(alone.settled).toBe(2);
		// Post, then read: the read after the capped post is refused in the same batch.
		const postRead = await loop({ batch: [POST, READ] }, {});
		expect(postRead.turn).toHaveLength(1 + COORDINATOR_POSTS_PER_TURN);
		expect(ended(postRead.results)).toHaveLength(1);
		expect(postRead.settled).toBe(2);
		// Read, then post: the read ran before the capped post, so one more reply is refused whole.
		const readPost = await loop({ batch: [READ, POST] }, {});
		expect(readPost.turn).toHaveLength(2 + COORDINATOR_POSTS_PER_TURN);
		expect(ended(readPost.results)).toHaveLength(2);
		expect(readPost.settled).toBe(2);
		// A call Pi refuses itself (malformed arguments) never reaches the latch: the turn is aborted
		// after the next reply instead.
		const malformed = await loop({ batch: [POST, { tool: "read_board", args: { after: "invalid" } }] }, {});
		expect(malformed.turn.length).toBeLessThanOrEqual(2 + COORDINATOR_POSTS_PER_TURN);
		expect(malformed.settled).toBe(2);
	}, 360_000);

	it("has its turn ended by read_board polls and bash sleeps that find nothing new", async () => {
		// git trial 4: after a refused finish, 525 read_board calls in one turn, often with a bash
		// sleep in between, while the members it waited for could not answer until its turn ended.
		const waitsEnded = (results: { text: string }[]) =>
			// (calls refused after the wait that ended the turn repeat its note)
			results.filter(
				(x) =>
					!x.text.startsWith("Not run: your turn is over.") &&
					x.text.includes(`That is ${COORDINATOR_WAITS_PER_TURN} waits in this turn with nothing new`),
			);
		const reads = await loop({ batch: [READ] }, {});
		expect(reads.turn).toHaveLength(1 + COORDINATOR_WAITS_PER_TURN);
		expect(reads.results.some((x) => x.text.includes("Do not poll the board or sleep to wait"))).toBe(true);
		expect(waitsEnded(reads.results)).toHaveLength(1);
		expect(reads.settled).toBe(2);
		const SLEEP = { tool: "bash", args: { command: "sleep 30" } };
		const sleeps = await loop({ batch: [SLEEP, READ] }, {});
		// The sleep and the read of the first reply, then the sleep of the second ends the turn and the
		// read after it is refused.
		expect(sleeps.turn).toHaveLength(3);
		expect(
			sleeps.results.some((x) => x.text.startsWith("Not run: sleeping does not bring members' posts sooner.")),
		).toBe(true);
		expect(waitsEnded(sleeps.results)).toHaveLength(1);
		expect(ended(sleeps.results)).toHaveLength(1);
		expect(sleeps.settled).toBe(2);
	}, 240_000);

	it("has its turn ended by a repeated refused swarm_finish in a batch", async () => {
		const r = await loop({ batch: [FINISH, READ] }, {});
		// The first refusal, then the same refusal again: its turn ends, and the read with it.
		expect(r.turn).toHaveLength(2);
		expect(r.results.some((x) => x.text.includes("refused again, and nothing has changed"))).toBe(true);
		expect(ended(r.results)).toHaveLength(1);
		expect(r.settled).toBe(2);
	}, 120_000);

	it("has its turn ended once the board refuses its posts for good (board.maxPosts)", async () => {
		const r = await loop({ batch: [POST, READ] }, { board: { maxPosts: 3 } });
		// Three posts are sent; the fourth is refused, and with no posts left the turn ends.
		expect(r.turn).toHaveLength(1 + 4);
		const refused = r.results.filter((x) => x.text.startsWith("Post not sent: you have used all 3"));
		expect(refused).toHaveLength(1);
		expect(refused[0]?.text).toContain("You have used all of your posts for this run");
		expect(r.settled).toBe(2);
	}, 120_000);
});

it("declines hosted planning before any HTTP request", async () => {
	const stub = new StubModel(script);
	const cwd = mkdtempSync(join(tmpdir(), "swarm-decline-"));
	const child = spawn(
		process.execPath,
		[
			CLI,
			"--mode",
			"rpc",
			"--no-session",
			"--no-extensions",
			"-e",
			resolve("src/index.ts"),
			"--provider",
			"huggingface",
			"--model",
			"Qwen/Qwen3.8-27B:wafer",
		],
		{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(cwd, await stub.start()) } },
	);
	try {
		let declined = false;
		const send = (o: unknown) => child.stdin.write(`${JSON.stringify(o)}\n`);
		send({ id: "1", type: "prompt", message: "/swarm private goal" });
		for await (const line of createInterface({ input: child.stdout })) {
			const rec = JSON.parse(line);
			if (rec.method === "confirm") {
				declined = true;
				send({ type: "extension_ui_response", id: rec.id, confirmed: false });
			}
			if (rec.type === "response" && rec.id === "1") break;
		}
		expect(declined).toBe(true);
		expect(stub.requests).toHaveLength(0);
	} finally {
		child.stdin.end();
		child.kill();
		await stub.stop();
	}
}, 20000);
