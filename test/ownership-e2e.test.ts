import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { StubModel, stubAgentEnv } from "./helpers/stub-model.ts";

it.skipIf(process.platform === "win32")(
	"approves advisory assignments in real Pi, lands a quiet shared edit and warns on the next push",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "swarm-own-e2e-"));
		const cwd = join(root, "repo");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		git("config", "user.name", "t");
		git("config", "user.email", "t@example.com");
		const fileAccess = [{ path: "package.json", mode: "shared" }];
		const plan = {
			id: "ownership",
			goal: "Add parser",
			members: [
				{ id: "dev", role: "worker", brief: "Own src/p.ts" },
				{ id: "cli", role: "worker", brief: "Edit the manifest" },
				{ id: "qa", role: "verifier", brief: "Check work" },
			],
			tasks: [
				{
					id: "T-1",
					description: "parser",
					owner: "dev",
					fileAccess: [...fileAccess, { path: "src/p.ts", mode: "exclusive" }],
				},
				{ id: "T-2", description: "manifest", owner: "cli", fileAccess },
			],
		};
		writeFileSync(join(cwd, "saved.json"), JSON.stringify(plan));
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ maxActiveTurns: 1 }));
		git("add", ".");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		const replies: string[] = [];
		let team = "";
		const stub = new StubModel((r) => {
			if (r.member === "coordinator") return { text: "Standing by." };
			if (!r.step) return { tool: "read_board" };
			if (r.step === 1 && ["dev", "cli"].includes(r.member))
				return { tool: "claim_task", args: { id: r.member === "dev" ? "T-1" : "T-2", expectedVersion: 1 } };
			if (r.member === "cli" && !r.turn) {
				team = /git push \. HEAD:(\S+?)`/.exec(r.system)?.[1] ?? "";
				if (r.step === 2)
					return {
						tool: "bash",
						args: {
							command: `echo '{}' > package.json && git add package.json && git commit -qm shared && git push -q . HEAD:${team}`,
						},
					};
				if (r.step === 3 || r.step === 4) replies.push(String(r.messages.at(-1)?.content));
				if (r.step === 3)
					return {
						tool: "bash",
						args: {
							command: `mkdir -p src && echo parser > src/p.ts && git add src/p.ts && git commit -qm overlap && git push -q . HEAD:${team}`,
						},
					};
			}
			return { tool: "swarm_wait" };
		});
		const url = await stub.start();
		const child = spawn(
			process.execPath,
			[
				resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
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
			{ cwd, env: { PATH: process.env.PATH, ...stubAgentEnv(join(root, "home"), url) } },
		);
		const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
		let approved = false,
			card = "",
			stderr = "";
		let start: { id: string; value: string } | undefined;
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			const rec = JSON.parse(line);
			if (rec.message?.customType === "swarm-plan") card = rec.message.content;
			if (rec.type === "extension_ui_request") {
				const value = rec.options?.find((s: string) => s.startsWith("Start  ·"));
				if (value) {
					card = rec.title;
					start = { id: rec.id, value };
				} else if (rec.method === "select" || rec.method === "confirm") {
					const prompt = JSON.stringify(rec);
					const trusted = prompt.includes(new URL(url).origin) || prompt.includes(cwd);
					const choice = trusted ? rec.options?.find((s: string) => /^(allow|approve|yes|trust)/i.test(s)) : undefined;
					send({ type: "extension_ui_response", id: rec.id, confirmed: trusted, value: choice, cancelled: !trusted });
				}
			}
			if (start && card.includes("exclusive") && card.includes("shared") && card.includes("src/p.ts")) {
				approved = true;
				send({ type: "extension_ui_response", ...start });
				start = undefined;
			}
		});
		try {
			send({ type: "prompt", id: "1", message: "/swarm plan saved.json" });
			const deadline = Date.now() + 40000;
			while (replies.length < 2 && child.exitCode === null && Date.now() < deadline) await sleep(100);
			expect(approved, stderr).toBe(true);
			expect(
				replies,
				JSON.stringify(stub.requests.map((r) => [r.member, r.step, r.messages.at(-1)?.content]).slice(-6)),
			).toHaveLength(2);
			expect(stub.requests.find((r) => r.member === "cli")?.system).toContain("check_files");
			expect(stub.requests.find((r) => r.member === "cli")?.tools.map((t) => t.name)).toContain("check_files");
			expect(stub.requests.find((r) => r.member === "coordinator")?.lastUser).toContain("grant_file");
			expect(replies[0]).not.toMatch(/overlap|unavailable|request_help/i);
			expect(replies[1]).toContain("src/p.ts");
			expect(replies[1]).toContain("T-1");
			expect(git("log", "-2", "--format=%s", team)).toBe("overlap\nshared");
			expect(git("rev-parse", team)).toBe(git("rev-parse", team.replace(/main$/, "cli")));
			expect(git("rev-parse", "HEAD")).toBe(base);
			expect(git("status", "--porcelain")).toBe("");
			expect(existsSync(join(cwd, "src"))).toBe(false);
		} finally {
			send({ type: "prompt", id: "2", message: "/swarm stop" });
			const dir = join(cwd, ".pi", "swarms");
			const run = existsSync(dir) && readdirSync(dir).find((n) => n.startsWith("ownership-"));
			if (run) for (let i = 0; i < 100 && !existsSync(join(dir, run, "results.json")); i++) await sleep(100);
			child.stdin.end();
			child.kill("SIGTERM");
			await stub.stop();
			if (run && existsSync(join(dir, run, "results.json")))
				expect(JSON.parse(readFileSync(join(dir, run, "results.json"), "utf8")).tasks.serial).toBe(2);
			rmSync(root, { recursive: true, force: true });
		}
	},
	75000,
);
