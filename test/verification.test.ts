import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { CandidateProvider } from "../src/controller/candidate.ts";
import { matches } from "../src/controller/completion.ts";
import { nodeSummary, Verification } from "../src/controller/verification.ts";
import type { CheckInput } from "../src/plan.ts";

const dirs: string[] = [];
function temp() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-check-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const node = (code: string) => ["node", "-e", code.replace(/[\n\t]/g, " ")];
const actor = { actor: "v", generation: 1, checkId: "test", nonce: "one", guard: () => {} };
function setup(overrides: Partial<CheckInput> = {}, git = false) {
	const dir = temp();
	const worker = join(dir, "w");
	mkdirSync(worker);
	writeFileSync(join(worker, "a"), "A");
	const g = (...args: string[]) => execFileSync("git", args, { cwd: worker, encoding: "utf8" }).trim();
	if (git) {
		g("init", "-q", "-b", "team");
		g("add", "a");
		g("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "a");
	}
	const provider = new CandidateProvider(
		git ? { git: worker, branch: "team", base: "0", workers: ["w"] } : { folders: dir, workers: ["w"] },
		dir,
	);
	const checks = [
		{ id: "test", required: true, result: "exit-code" as const, argv: node("console.log(123)"), ...overrides },
	];
	const warnings: string[] = [];
	const v = new Verification(dir, "run", provider, checks, (m) => warnings.push(m));
	return { dir, worker, g, provider, v, warnings, run: () => v.run(actor) };
}

describe.skipIf(process.platform === "win32")("approved executions", () => {
	it.each([false, true])(
		"corrections require a fresh failed attempt (git %s)",
		async (git) => {
			const { v, run, provider, worker, g } = setup({ argv: node("process.exit(1)") }, git);
			const failed = await run();
			expect(failed.eligible).toBe(false);
			expect(v.currentFailure(failed.attemptId, failed.revision)).toBe(true);
			await run();
			expect(v.currentFailure(failed.attemptId, failed.revision)).toBe(false);
			expect(v.remainingAttempts("test")).toBe(6);
			const binding = { criterionId: "AC-2", criterionRevision: 2 };
			const r = await v.run({ ...actor, capture: () => ({ bindings: [binding] }) });
			expect(v.attemptCount).toBe(3);
			expect(v.currentFailure(r.attemptId, r.revision)).toBe(false);
			expect(v.currentFailure(r.attemptId, r.revision, { ...binding, criterionRevision: 1 })).toBe(false);
			expect(v.currentFailure(r.attemptId, r.revision, binding)).toBe(true);
			const latest = v.latest.bind(v);
			v.latest = () => ({ ...r, stale: true });
			expect(v.currentFailure(r.attemptId, r.revision, binding)).toBe(false);
			v.latest = latest;
			writeFileSync(join(worker, "a"), "changed");
			if (git) g("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qam", "changed");
			await provider.ready();
			expect(v.currentFailure(r.attemptId, r.revision, binding)).toBe(false);
		},
		30000,
	);
	it("corrections reject malformed TAP even with nonzero exit and timed out checks", async () => {
		for (const overrides of [
			{ result: "node-test-tap" as const, argv: node("process.exit(1)") },
			{ timeoutMs: 300, argv: node("setInterval(()=>{},1000)") },
		]) {
			const { v, run } = setup(overrides);
			const r = await run();
			expect(v.currentFailure(r.attemptId, r.revision)).toBe(false);
		}
	});
	it("isolates the landed full commit, config, environment, home and temp; ignores dirty user bytes", async () => {
		const { g, dir, worker, run } = setup(
			{
				argv: node(`const fs=require('fs'), e=process.env;
		if(fs.readFileSync('a','utf8')!=='A'||e.PI_SWARM_SOCKET||e.PI_SWARM_CAPABILITY||e.HF_TOKEN||e.GIT_DIR||e.NODE_OPTIONS||e.HOME===e.TMPDIR||fs.existsSync('.git/objects/info/alternates'))process.exit(1);
		console.log(require('child_process').execFileSync('git',['rev-parse','HEAD']).toString());fs.writeFileSync('artifact','ok')`),
			},
			true,
		);
		const head = g("rev-parse", "HEAD");
		writeFileSync(join(worker, "a"), "dirty");
		const status = g("status", "--porcelain");
		const r = await run();
		expect(r, r.reason).toMatchObject({
			status: "passed",
			eligible: true,
			preview: head,
			revision: { kind: "git", commit: head },
		});
		expect(existsSync(r.effectiveCwd!)).toBe(false);
		expect(g("status", "--porcelain")).toBe(status);
		expect(g("worktree", "list", "--porcelain").split("worktree ")).toHaveLength(2);
		expect(readFileSync(join(dir, r.stdout!), "utf8")).toContain(head);
		expect(
			readFileSync(join(dir, "evidence.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((s) => JSON.parse(s).event),
		).toEqual(["start", "terminal"]);
	});
	it.each([
		["0700", "passed"],
		["0600", "infra_error"],
	])("compares Git's executable flag under mode %s", async (mode, status) => {
		const { g, run } = setup({ argv: ["chmod", mode, "a"] }, true);
		g("update-index", "--chmod=+x", "a");
		g("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qm", "executable");
		expect(await run()).toMatchObject({ exitCode: 0, status });
	});
	it("records a successful setup separately, rejects a moved detached HEAD and invalidates a passing check mid-run", async () => {
		const { v, run, worker, g } = setup(
			{ setupArgv: node("console.log('setup')"), argv: node("setTimeout(()=>{},500)") },
			true,
		);
		const pending = run();
		while (v.get("E-1")?.stage !== "check" && v.busy) await sleep(5);
		writeFileSync(join(worker, "a"), "B");
		g("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-qam", "update");
		expect(await pending).toMatchObject({
			status: "passed",
			stale: true,
			eligible: false,
			setup: { exitCode: 0, preview: "setup" },
		});
		const moved = await setup(
			{
				argv: [
					"git",
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.org",
					"commit",
					"--allow-empty",
					"-qm",
					"changed",
				],
			},
			true,
		).run();
		expect(moved).toMatchObject({ status: "infra_error", exitCode: 0, reason: "Candidate HEAD moved" });
	});
	it("invalidates on source changes, failure to read, and a return to the original commit", async () => {
		const { provider, g, v, run } = setup({}, true);
		const r = await run();
		expect(r.status).toBe("passed");
		const sha = g("rev-parse", "HEAD");
		g("update-ref", "-d", "refs/heads/team");
		await expect(provider.ready()).rejects.toThrow();
		g("update-ref", "refs/heads/team", sha);
		const again = await provider.ready();
		expect(again.revision.token).not.toBe(r.revision.token);
		expect(v.eligible(r.attemptId, "test", again.revision)).toBe(false);
	});
	it.each([
		["process.exit(1)", "failed"],
		["process.kill(process.pid,'SIGTERM')", "infra_error"],
		["require('fs').writeFileSync('a','changed')", "infra_error"],
		["console.log(1)", "passed"],
	])("exit contract: %s", async (code, status) => {
		const r = await setup({ argv: node(code) }).run();
		expect(r.status).toBe(status);
		expect(r.counts).toBeUndefined();
	});
	it("does not launch after failed setup, changed inputs, missing cwd, symlink escape or missing executable", async () => {
		for (const overrides of [
			{ setupArgv: node("process.exit(7)") },
			{ setupArgv: node("require('fs').unlinkSync('a')") },
			{ cwd: "missing" },
			{ argv: ["no-such-swarm-bin"] },
		]) {
			const r = await setup(overrides).run();
			expect(r.status).toBe("infra_error");
			expect(r.exitCode).toBeNull();
		}
		const f = setup({
			cwd: "sub",
			setupArgv: node(
				"const fs=require('fs');process.chdir('..');fs.renameSync('sub','old');fs.symlinkSync('/','sub')",
			),
		});
		mkdirSync(join(f.worker, "sub"));
		writeFileSync(join(f.worker, "sub", "x"), "X");
		expect((await f.run()).status).toBe("infra_error");
	});
	it("requires complete Node TAP counters independent of truncated logs", async () => {
		for (const [code, status] of [
			["test('ok',()=>console.log('x'.repeat(200000)))", "passed"],
			["test.skip('s',()=>{})", "skipped"],
			["test('parent',async t=>{await t.test('child',()=>{})})", "passed"],
			["test('a',()=>{});test.todo('b')", "skipped"],
			["test('fail',()=>{throw Error('!')})", "failed"],
		]) {
			const { dir, worker, run } = setup({
				result: "node-test-tap",
				argv: ["node", "--test", "--test-reporter=tap"],
			});
			writeFileSync(join(worker, "a.test.cjs"), `const test=require('node:test');${code}`);
			const r = await run();
			expect(r, r.reason).toMatchObject({ status });
			expect(r.counts?.tests).toBeGreaterThan(0);
			if (code?.includes("200000")) {
				const log = readFileSync(join(dir, r.stdout!), "utf8");
				expect(log).toContain("[truncated]");
				expect(log.length).toBeLessThan(66000);
			}
		}
	});
	it("recognizes zero, failed and inconsistent fixture summaries, never guesses from ok lines", async () => {
		const zero =
			"TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.234\n";
		const fail = zero.replace("..0", "..1").replace("tests 0", "tests 1").replace("fail 0", "fail 1");
		expect(nodeSummary(fail)?.fail).toBe(1);
		for (const [report, status] of [
			[zero, "no_tests"],
			[fail, "failed"],
			[fail.replace("fail 1", "fail 0"), "infra_error"],
			[fail.replace("fail 1", "fail 0").replace("cancelled 0", "cancelled 1"), "infra_error"],
			["ok 1\n", "infra_error"],
			[fail + zero, "infra_error"],
		]) {
			const r = await setup({
				result: "node-test-tap",
				argv: node(`process.stdout.write(${JSON.stringify(report)})`),
			}).run();
			expect(r.status).toBe(status);
		}
	});
	it("times out and reaps children holding pipes, including after leader exit", async () => {
		const spawn = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});console.log(c.pid);`;
		for (const linger of [true, false]) {
			const r = await setup({
				argv: node(spawn + (linger ? "setInterval(()=>{},1000)" : "process.exit(0)")),
				timeoutMs: 1000,
			}).run();
			expect(r.status).toBe(linger ? "timed_out" : "passed");
			expect(Number(r.preview)).toBeGreaterThan(1);
			expect(() => process.kill(Number(r.preview), 0)).toThrow();
		}
	}, 10000);
	it("scopes cancellation to the authenticated nonce; rejects overlapping calls and cannot publish after revocation", async () => {
		const { run, v } = setup({ argv: node("setInterval(()=>{},9999)") });
		const running = run();
		await expect(run()).rejects.toThrow(/progress/);
		while (v.get("E-1")?.stage !== "check") await sleep(5);
		expect(v.cancel("wrong", { ...actor, nonce: "two" })).toBe(false);
		expect(v.cancel("old", { ...actor, generation: 2 })).toBe(false);
		expect(v.cancel("stop", actor)).toBe(true);
		expect(await running).toMatchObject({ status: "cancelled", reason: "stop", eligible: false });
		expect(v.currentFailure("E-1", (await running).revision)).toBe(false);
		expect(v.busy).toBe(false);
	});
	it("revokes during preparation and preserves an observed exit as stale on concurrent delivery change", async () => {
		const { v, provider, worker, run } = setup({ argv: node("setTimeout(()=>{},200)") });
		const prepare = provider.materialize.bind(provider);
		provider.materialize = async (...args) => {
			v.cancel("shutdown");
			return prepare(...args);
		};
		expect(await run()).toMatchObject({ status: "cancelled", exitCode: null, eligible: false });
		provider.materialize = prepare;
		const running = run();
		while (v.get("E-2")?.stage !== "check") await sleep(5);
		writeFileSync(join(worker, "a"), "B");
		expect(await running).toMatchObject({ status: "passed", stale: true, eligible: false });
	});
	it("keeps binding-specific latest attempts and caps launches", async () => {
		const { v, run } = setup();
		const binding = { criterionId: "AC-1", criterionRevision: 1 };
		const first = await v.run({ ...actor, capture: () => ({ bindings: [binding] }) });
		const next = await run();
		expect(v.eligible(first.attemptId, "test", next.revision, binding)).toBe(true);
		expect(v.eligible(first.attemptId, "test", next.revision)).toBe(false);
		for (let i = 0; i < 6; i++) await run();
		await expect(run()).rejects.toThrow(/limit/);
	});
	it("fails closed on log and event I/O failure", async () => {
		for (const file of ["evidence", "evidence.jsonl"]) {
			const { dir, run, warnings } = setup();
			if (file === "evidence") writeFileSync(join(dir, file), "not a directory");
			else mkdirSync(join(dir, file));
			expect(await run()).toMatchObject({ status: "infra_error", eligible: false });
			if (file.endsWith("jsonl")) expect(warnings.length).toBe(1);
		}
	});
	it("deduplicates equal paths without losing owners; rejects conflicts, links, prefix and case collisions", async () => {
		const { dir, worker } = setup();
		const other = join(dir, "z");
		mkdirSync(other);
		const p = new CandidateProvider({ folders: dir, workers: ["z", "w"] }, dir);
		await expect(p.ready()).rejects.toThrow(/empty/);
		const file = join(other, "a");
		writeFileSync(file, "A");
		const c = await p.ready();
		expect(c.files.map((f) => f.owner)).toEqual(["w", "z"]);
		mkdirSync(join(worker, "node_modules"));
		writeFileSync(join(worker, "node_modules", "tmp"), "generated");
		expect((await p.ready()).revision).toEqual(c.revision);
		chmodSync(file, 0o755);
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		writeFileSync(file, "different");
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		rmSync(file);
		mkdirSync(file);
		writeFileSync(join(file, "child"), "x");
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		rmSync(file, { recursive: true });
		writeFileSync(join(other, "A"), "A");
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		symlinkSync(worker, join(other, "link"));
		await expect(p.ready()).rejects.toThrow(/Unsupported/);
	});
});

it("requires real inputs and a fresh pass at the same token", async () => {
	const { v, run } = setup();
	v.setDependencyState("test", "mock", ["T-1"]);
	const mock = await run();
	expect(mock.eligible).toBe(false);
	v.setDependencyState("test", "real-v4", []);
	const real = await run();
	expect(real.eligible).toBe(true);
	const version = v.version;
	v.setDependencyState("test", "real-v4", []);
	expect(v.version).toBe(version);
	v.setDependencyState("test", "real-v4/K-2-r2", []);
	expect(v.eligible(real.attemptId, "test", real.revision)).toBe(false);
	expect(v.dependencyCurrent(mock)).toBe(false);
	expect(matches(v, real.revision, [real.attemptId], true)).toBe(false);
	expect(matches(v, real.revision, [real.attemptId], false)).toBe(false);
	expect((await run()).eligible).toBe(true);
});
it("projects provisional and superseded failures without rewriting logs", async () => {
	const { v, run, dir } = setup({ argv: node("process.exit(1)") });
	v.setDependencyState("test", "mock", ["T-1"]);
	for (const key of ["v4", "v7"]) {
		const failure = await run();
		const log = readFileSync(join(dir, "evidence.jsonl"), "utf8");
		if (key === "v7") expect(v.get(failure.attemptId)?.stale).toBeFalsy();
		else expect(v.latest("test")?.stale).toBe(true);
		v.setDependencyState("test", key, []);
		for (const receipt of [v.latest("test"), v.get(failure.attemptId)])
			expect(receipt).toMatchObject({ status: "failed", eligible: false, stale: true });
		expect(readFileSync(join(dir, "evidence.jsonl"), "utf8")).toBe(log);
	}
});
it("fences an input validation race and a contract change mid-command", async () => {
	const { v, run } = setup({ argv: node("setTimeout(()=>{},400)") });
	v.setDependencyState("test", "r1", []);
	await expect(v.run({ ...actor, validateInputs: async () => v.setDependencyState("test", "r2", []) })).rejects.toThrow(
		/input/i,
	);
	const pending = run();
	while (v.latest("test")?.stage !== "check" && v.busy) await sleep(5);
	v.setDependencyState("test", "r3", []);
	expect(v.latest("test")?.status).toBe("running");
	expect(await pending).toMatchObject({ status: "passed", stale: true, eligible: false });
});
