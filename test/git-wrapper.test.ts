// Members' git is pinned to their worktree (GIT_DIR, GIT_WORK_TREE). The git wrapper first on
// their PATH keeps that pin everywhere except inside a repository nested in the worktree or the
// scratch folder (a submodule, a test's own repository), and for git init and git clone.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { BoardServer } from "../src/board/socket.ts";
import { findGit, gitWrapper } from "../src/controller/git.ts";

const plain = (cwd: string, ...a: string[]) =>
	execFileSync("git", ["-c", "protocol.file.allow=always", ...a], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@e",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@e",
		},
	}).trim();

describe.skipIf(process.platform === "win32")("the members' git wrapper", () => {
	// The user's repository, with a submodule; a run's worktree with the submodule checked out.
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-wrapper-")));
	const lib = join(base, "lib");
	const root = join(base, "app");
	mkdirSync(lib);
	plain(lib, "init", "-q", "-b", "main");
	writeFileSync(join(lib, "lib.txt"), "lib\n");
	plain(lib, "add", ".");
	plain(lib, "commit", "-qm", "lib");
	mkdirSync(root);
	plain(root, "init", "-q", "-b", "main");
	writeFileSync(join(root, "app.txt"), "app\n");
	plain(root, "add", ".");
	plain(root, "commit", "-qm", "app");
	plain(root, "submodule", "add", "-q", lib, "vendor/lib");
	plain(root, "commit", "-qm", "add lib");
	const runDir = join(root, ".pi", "swarms", "run");
	const wt = join(runDir, "worktrees", "worker-1");
	const scratch = join(runDir, "scratch", "worker-1");
	mkdirSync(scratch, { recursive: true });
	plain(root, "worktree", "add", "-q", "-b", "swarm/run/worker-1", wt);
	plain(wt, "submodule", "update", "-q", "--init");
	const gitDir = plain(wt, "rev-parse", "--absolute-git-dir");
	const libHead = plain(lib, "rev-parse", "HEAD");
	const wtHead = plain(wt, "rev-parse", "HEAD");
	const bin = gitWrapper(runDir)!;
	const pin = {
		...process.env,
		GIT_DIR: gitDir,
		GIT_WORK_TREE: wt,
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@e",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@e",
	};
	const member = {
		...pin,
		PATH: [bin, process.env.PATH].join(delimiter),
		PI_SWARM_GIT: findGit(process.env.PATH),
		PI_SWARM_GIT_DIR: gitDir,
		PI_SWARM_WORKTREE: wt,
		PI_SWARM_SCRATCH_DIR: scratch,
	};
	/** Run a shell command as the member's bash tool would, with its PATH. */
	const sh = (cwd: string, cmd: string, env: NodeJS.ProcessEnv = member) =>
		execFileSync("sh", ["-c", cmd], { cwd, env, encoding: "utf8" }).trim();

	it("finds the real git and writes an executable wrapper", () => {
		expect(findGit(process.env.PATH)).toMatch(/\/git$/);
		expect(sh(wt, "command -v git")).toBe(join(bin, "git"));
	});

	it("lets git inside a submodule of the worktree work on the submodule", () => {
		// The plain pin sends it to the worktree, as the review found.
		expect(sh(join(wt, "vendor", "lib"), "git rev-parse --show-toplevel", { ...pin })).toBe(wt);
		expect(sh(join(wt, "vendor", "lib"), "git rev-parse --show-toplevel")).toBe(join(wt, "vendor", "lib"));
		expect(sh(join(wt, "vendor", "lib"), "git rev-parse HEAD && git status --porcelain")).toBe(libHead);
		expect(sh(wt, "git -C vendor/lib rev-parse --show-toplevel")).toBe(join(wt, "vendor", "lib"));
		expect(sh(wt, "cd vendor/lib/. && git log -1 --format=%s")).toBe("lib");
		// The superproject still sees its submodule.
		expect(sh(wt, "git submodule status")).toContain(libHead);
	});

	it("keeps the pin in the worktree, the user's checkout and anywhere else", () => {
		expect(sh(wt, "git rev-parse --show-toplevel")).toBe(wt);
		expect(sh(root, "git rev-parse --show-toplevel && git rev-parse --abbrev-ref HEAD")).toBe(
			`${wt}\nswarm/run/worker-1`,
		);
		expect(sh(scratch, "git rev-parse --show-toplevel")).toBe(wt);
		expect(sh(base, `git -C ${root} rev-parse --show-toplevel`)).toBe(wt);
		// An overridden pin is left alone (the guard refuses overriding it).
		expect(sh(root, `GIT_DIR=${join(root, ".git")} GIT_WORK_TREE=${root} git rev-parse --show-toplevel`)).toBe(root);
	});

	it("lets a test make and use a repository of its own in the scratch folder", () => {
		expect(
			sh(
				scratch,
				"git init -q fixture && cd fixture && echo x > f && git add f && git commit -qm fixture && git rev-parse --show-toplevel && git log --format=%s",
			),
		).toBe(`${join(scratch, "fixture")}\nfixture`);
		// The worktree's branch did not move.
		expect(plain(wt, "rev-parse", "HEAD")).toBe(wtHead);
	});
	it("checks the new commit before exec and preserves Git status and stdin", async () => {
		const team = "swarm/run/main";
		plain(root, "branch", team, wtHead);
		let observedTeam = "",
			observedHead = "",
			calls = 0;
		const token = "a".repeat(64);
		const server = new BoardServer((id, req, capability) => {
			if (id !== "worker-1" || capability !== token || req.op !== "check_files") throw new Error("unexpected frame");
			calls++;
			observedTeam = plain(root, "rev-parse", team);
			observedHead = plain(wt, "rev-parse", "HEAD");
			return { data: { base: observedTeam, head: observedHead, warnings: ["overlap on src/p.ts"] } };
		});
		const socket = await server.listen();
		const env = {
			...member,
			PI_SWARM_SOCKET: socket,
			PI_SWARM_MEMBER: "worker-1",
			PI_SWARM_PREVIEW_CAPABILITY: token,
			PI_SWARM_PREVIEW_CLIENT: resolve("src/controller/push-preview.mjs"),
			PI_SWARM_PREVIEW_NODE: process.execPath,
			PI_SWARM_TEAM_BRANCH: team,
		};
		const run = (cmd: string, cwd = wt, variables = env) =>
			promisify(execFile)("sh", ["-c", cmd], { cwd, env: variables, timeout: 9000 });
		try {
			const { stderr, stdout } =
				await run(`mkdir -p src && echo test > src/p.ts && git add src/p.ts && git commit -qm work && { git push -q . HEAD:${team} && cat; } <<EOF_DATA
untouched
EOF_DATA`);
			expect(observedTeam).toBe(wtHead);
			expect(observedHead).toBe(plain(wt, "rev-parse", "HEAD"));
			expect(stderr).toContain("src/p.ts");
			expect(stdout).toContain("untouched");
			expect(plain(root, "rev-parse", team)).toBe(observedHead);
			await run(`git push --quiet . HEAD:refs/heads/${team}`);
			expect(calls).toBe(2);
			await run(`git push -q . HEAD:refs/heads/${team}`, join(wt, "vendor", "lib"));
			await run("git push -q . HEAD:swarm/run/other");
			expect(calls).toBe(2);
			const broken = await run(`git push . HEAD:${team}`, wt, { ...env, PI_SWARM_SOCKET: `${socket}.missing` });
			expect(broken.stderr).toMatch(/preview unavailable/i);
			plain(wt, "checkout", "--detach", "-q", wtHead);
			await expect(run(`git push -q . HEAD:${team}`)).rejects.toMatchObject({
				code: 1,
				stderr: expect.stringContaining("rejected"),
			});
		} finally {
			await server.close();
		}
	}, 30000);
	it.each(["oversized", "invalid", "late"])(
		"fails open on a %s preview reply",
		async (kind) => {
			const socket = join(tmpdir(), `swarm-malformed-${randomUUID().slice(0, 8)}.sock`);
			const server = createServer((s) => {
				s.on("error", () => {});
				s.once("data", () => {
					if (kind === "invalid") s.end('{"ok":true,"id":1,"result":{"data":{"warnings":"bad"}}}\n');
					if (kind === "oversized") s.end("x".repeat(70000));
				});
			});
			await new Promise<void>((ok, fail) => server.once("error", fail).listen(socket, ok));
			try {
				const { stderr } = await promisify(execFile)(process.execPath, [resolve("src/controller/push-preview.mjs")], {
					timeout: 5000,
					env: {
						...process.env,
						PI_SWARM_MEMBER: "dev",
						PI_SWARM_PREVIEW_CAPABILITY: "a".repeat(64),
						PI_SWARM_SOCKET: socket,
					},
				});
				expect(stderr).toMatch(/preview unavailable/i);
				expect(stderr.length).toBeLessThan(200);
			} finally {
				server.close();
			}
		},
		8000,
	);
});
