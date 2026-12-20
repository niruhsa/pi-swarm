import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { publicBundle } from "../../lib/arms.mjs";
import { collect } from "../../lib/collect.mjs";
import { buildBase, ref } from "../../lib/fixtures.mjs";
import { gateway } from "../../lib/gateway.mjs";
import { runTrial } from "../../lib/run.mjs";
import { container, models, piArgs, policy } from "../../lib/sandbox.mjs";
import { example, profile, suite, temporary } from "./trusted.mjs";

export async function scripted(t, arm, id = "range", images) {
	const { task, files, pack } = example(t, id);
	const dir = temporary(t),
		cwd = join(dir, "repo"),
		agent = join(dir, "home/.pi/agent");
	const base = buildBase(cwd, files),
		limits = { ...suite.limits, maxActiveTurns: 1, wallMs: 25000 };
	const calls = [],
		events = [];
	const canary = "PRIVATE_BENCHMARK_CANARY";
	pack.hidden = canary;
	writeFileSync(join(dir, "previous-run"), canary);
	const old = process.env.BENCH_HOST_CANARY;
	process.env.BENCH_HOST_CANARY = canary;
	t.after(() => {
		if (old === undefined) delete process.env.BENCH_HOST_CANARY;
		else process.env.BENCH_HOST_CANARY = old;
	});
	const cell = { id: "scripted", seed: 42, arm };
	const meter = gateway(
		profile,
		cell,
		limits,
		{ usd: 0 },
		(row) => events.push(row),
		async (payload) => {
			calls.push(payload);
			const canFinish = payload.tools.some((tool) => tool.function.name === "swarm_finish");
			const tool = canFinish && !payload.messages.some((m) => m.role === "tool");
			const delta = tool
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "call_1",
								type: "function",
								function: {
									name: "swarm_finish",
									arguments: JSON.stringify({
										summary: "Incomplete",
										blocker: "Fixture does not implement the request",
									}),
								},
							},
						],
					}
				: { role: "assistant", content: "BLOCKED" };
			if (canFinish && !tool) await new Promise((r) => setTimeout(r, 250));
			const chunks = [
				{ choices: [{ index: 0, delta, finish_reason: null }] },
				{ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
				{ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } },
			];
			const data = `${chunks.map((c) => `data: ${JSON.stringify({ id: "offline", object: "chat.completion.chunk", created: 1, model: payload.model, ...c })}\n\n`).join("")}data: [DONE]\n\n`;
			return new Response(data, {
				headers: {
					"content-type": "text/event-stream",
					"x-model-revision": profile.revision,
					"x-serving-build": profile.build,
				},
			});
		},
	);
	if (images) {
		const runtime = container(images, limits, join(dir, "frozen"));
		const bundle = {
			...publicBundle(task, arm),
			profile,
			base,
			task,
			files,
			arm,
			limits,
			runtime,
			journal: (r) => events.push(r),
		};
		try {
			const trial = await runTrial(cell, bundle, meter);
			const facts = collect(trial, runtime.freeze(), bundle);
			return { trial, facts, calls, canary };
		} finally {
			runtime.dispose();
		}
	}
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		try {
			const data = await meter.request({ authorization: req.headers.authorization, body });
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(data);
		} catch (e) {
			events.push({ error: e.message });
			res.writeHead(403);
			res.end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const url = `http://127.0.0.1:${server.address().port}`;
	mkdirSync(agent, { recursive: true });
	mkdirSync(join(cwd, ".pi"));
	const planPath = join(dir, "public-plan.json"),
		bundle = publicBundle(task, arm);
	writeFileSync(join(agent, "models.json"), JSON.stringify(models(profile, meter.capability, url)));
	writeFileSync(join(cwd, ".pi/swarm.json"), JSON.stringify(policy(limits)));
	if (bundle.plan) writeFileSync(planPath, JSON.stringify(bundle.plan));
	const swarms = join(cwd, ".pi/swarms");
	let child;
	const runtime = {
		launch() {
			child = spawn(process.execPath, piArgs(profile, !!bundle.plan, resolve(".")), {
				cwd,
				detached: true,
				env: {
					PATH: process.env.PATH,
					HOME: join(dir, "home"),
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					PI_SKIP_VERSION_CHECK: "1",
					PI_CODING_AGENT_DIR: agent,
					TZ: "UTC",
					TMPDIR: resolve("node_modules"),
				},
			});
			return child;
		},
		inspect() {
			if (!existsSync(swarms) || !readdirSync(swarms).length) return {};
			const folder = join(
				swarms,
				readdirSync(swarms).find((s) => s.startsWith(`${task.id}-`)),
			);
			return Object.fromEntries(
				["plan.json", "results.json"]
					.filter((f) => existsSync(join(folder, f)))
					.map((f) => [f, JSON.parse(readFileSync(join(folder, f), "utf8"))]),
			);
		},
		head: () => ref(cwd, "HEAD"),
		stop() {
			if (child?.exitCode === null) process.kill(-child.pid, "SIGKILL");
		},
	};
	const trial = await runTrial(
		cell,
		{ ...bundle, profile, url, planPath, base, task, limits, runtime, journal: (r) => events.push(r) },
		meter,
	);
	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
	return { trial, calls, events, artifacts: runtime.inspect(), canary };
}
