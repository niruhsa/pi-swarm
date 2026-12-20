import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { publicBundle } from "../lib/arms.mjs";
import { buildBase, git, loadFixture } from "../lib/fixtures.mjs";
import { fingerprints, gateway, ledger } from "../lib/gateway.mjs";
import { inspect, isolated, models, piArgs, restrictions } from "../lib/sandbox.mjs";
import { scripted } from "./data/scripted.mjs";
import { profile, suite, temporary } from "./data/trusted.mjs";

test("public allowlist excludes previous trials, judge and host canaries", (t) => {
	const dir = temporary(t),
		repo = join(dir, "repo"),
		marker = "PRIVATE_CANARY";
	const f = loadFixture("range");
	f.pack.hidden = marker;
	writeFileSync(join(dir, "previous"), marker);
	buildBase(repo, f.files);
	const command = piArgs(profile, false);
	assert.ok(!command.includes("-e"));
	assert.ok(piArgs(profile, true).includes("-e"));
	const payload = JSON.stringify([
		models(profile, "trial"),
		publicBundle(f.task, "combined"),
		git(repo, "log", "-p", "--all").toString(),
		restrictions(suite.limits),
	]);
	assert.ok(!payload.includes(marker) && !payload.includes(dir) && !payload.includes("docker.sock"));
	assert.ok(restrictions(suite.limits).includes("--network=none"));
});
test("atomic holds across requests and campaigns, no refunds for unconfirmed spend", () => {
	const campaign = { usd: 0 };
	const l = ledger(profile, { ...suite.limits, tokens: profile.context + profile.output }, campaign);
	const a = l.reserve(1, {});
	assert.throws(() => l.reserve(1, {}), /budget/);
	assert.ok(l.snapshot().incomplete && campaign.usd > 0);
	assert.throws(() => l.settle(a, {}));
	l.settle(a, {
		prompt_tokens: 100,
		completion_tokens: 10,
		total_tokens: 110,
		prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 15 },
	});
	assert.deepEqual(l.snapshot().usage, { input: 65, output: 10, cacheRead: 20, cacheWrite: 15 });
	assert.throws(() => l.settle(a, {}));
	assert.throws(() => ledger(profile, { ...suite.limits, campaignUsd: 0.01 }, campaign).reserve(1, {}));
});
test("gateway rejects fallback, unbounded output, bad capabilities and provider drift", async () => {
	for (const violation of ["fallback", "unbounded", "auth", "revision"]) {
		let calls = 0;
		const g = gateway(
			profile,
			{ seed: 1 },
			suite.limits,
			{ usd: 0 },
			() => {},
			async () => {
				calls++;
				return new Response(
					'data: {"model":"fallback","usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		);
		g.authorize();
		const body = JSON.stringify({
			model: violation === "fallback" ? "other" : profile.id,
			stream: true,
			messages: [{ role: "user", content: "test" }],
			max_tokens: violation === "unbounded" ? undefined : 1,
		});
		await assert.rejects(g.request({ authorization: violation === "auth" ? "wrong" : `Bearer ${g.capability}`, body }));
		assert.equal(calls, Number(violation === "revision"));
		assert.equal(g.reason, "error");
	}
	const f = fingerprints({ messages: [{ role: "user", content: "/ephemeral/run" }] }, ["/ephemeral"]);
	assert.notEqual(f.user.raw, f.user.normalized);
	assert.equal(f.tools.raw, f.tools.normalized);
});
test("container boundary denies egress, host files, runaway child and excessive output", {
	skip: process.env.BENCH_TEST_IMAGES !== "1",
}, async (t) => {
	const runtime = inspect(suite.limits),
		run = isolated(runtime, { ...suite.limits, evalMs: 3000 });
	const runCode = (code) => run({ files: {}, args: ["-e", code] });
	const denied = runCode(
		'if(require("node:fs").existsSync("/product")||process.env.BENCH_API_KEY)process.exit(1);require("node:net").connect(443,"192.0.2.1").once("error",()=>console.log("denied"))',
	);
	assert.equal(denied.stdout, "denied\n");
	assert.equal(
		runCode('require("node:child_process").spawn(process.execPath,["-e","while(true){}"])').error,
		"ETIMEDOUT",
	);
	assert.equal(runCode('console.log("x".repeat(500000))').error, "ENOBUFS");
	assert.equal(runCode('console.log("fresh")').stdout, "fresh\n");
	const { trial, facts, calls, canary } = await scripted(t, "combined", "range", runtime);
	assert.equal(trial.reason, "blocked");
	assert.ok(facts.results?.runId);
	assert.ok(calls.length && !JSON.stringify(calls).includes(canary));
});
