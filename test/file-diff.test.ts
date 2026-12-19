import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { folderChanges, gitChanges, reportedChanges } from "../src/controller/file-diff.ts";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function repo() {
	const cwd = mkdtempSync(join(tmpdir(), "ownership-git-"));
	dirs.push(cwd);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "test",
				GIT_AUTHOR_EMAIL: "t@example.com",
				GIT_COMMITTER_NAME: "test",
				GIT_COMMITTER_EMAIL: "t@example.com",
			},
		}).trim();
	const write = (path: string, bytes: string | Buffer = "hello") => writeFileSync(join(cwd, path), bytes);
	const commit = () => {
		git("add", "-A");
		git("commit", "-qm", "work");
		return git("rev-parse", "HEAD");
	};
	git("init", "-q", "-b", "team");
	write("old file");
	write("script");
	commit();
	git("branch", "worker");
	write("teammate");
	const base = commit();
	git("switch", "-q", "worker");
	git("rebase", "-q", "team");
	return { cwd, git, write, commit, base };
}
it("checks only the proposed delivery, preserving literal spaces, mode, binary and both rename paths", async () => {
	const { cwd, git, write, commit, base } = repo();
	renameSync(join(cwd, "old file"), join(cwd, "new file"));
	const rename = commit();
	write("dirty");
	expect(await gitChanges(cwd, "team")).toEqual({ base, head: rename, paths: ["new file", "old file"] });
	chmodSync(join(cwd, "script"), 0o755);
	write(" a ", Buffer.from([0, 1, 0]));
	git("add", "script", " a ");
	git("commit", "-qm", "mode");
	expect((await gitChanges(cwd, "team")).paths).toEqual([" a ", "new file", "old file", "script"]);
	expect(await reportedChanges(cwd, [git("rev-parse", "HEAD")])).toEqual([" a ", "script"]);
	git("branch", "-f", "team", "HEAD");
	expect((await gitChanges(cwd, "team")).paths).toEqual([]);
});
it("refuses divergence and literal names that would alias a declaration", async () => {
	const { cwd, git, write, commit } = repo();
	write("x\\y");
	commit();
	await expect(gitChanges(cwd, "team")).rejects.toThrow(/path/i);
	git("switch", "-q", "team");
	write("other");
	commit();
	git("switch", "-q", "worker");
	await expect(gitChanges(cwd, "team")).rejects.toThrow();
});
it("detects a team tip moved during observation", async () => {
	const { cwd, write, commit } = repo();
	write("next");
	commit();
	const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	write(
		"git",
		`#!/bin/sh
if [ "$1" = diff ]; then "${real}" update-ref refs/heads/team HEAD; fi
exec "${real}" "$@"`,
	);
	chmodSync(join(cwd, "git"), 0o755);
	vi.stubEnv("PATH", `${cwd}:${process.env.PATH}`);
	await expect(gitChanges(cwd, "team")).rejects.toThrow(/changed/);
});
it("compares owner-specific manifests including deletion and execute bits", () => {
	const entry = { path: "script", fingerprint: "bytes", owner: "dev" };
	expect(
		folderChanges(
			"dev",
			[entry, { ...entry, path: "gone" }, { ...entry, path: "other", owner: "cli" }],
			[{ ...entry, fingerprint: "bytes+x100" }],
		).sort(),
	).toEqual(["gone", "script"]);
});
it.each(["invalid utf8", "overflow", "timeout"])(
	"fails closed for %s output without trimming a partial path list",
	async (kind) => {
		const { cwd, write } = repo();
		const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const fail =
			kind === "invalid utf8"
				? "printf '\\377\\000'"
				: kind === "overflow"
					? "head -c 4300000 /dev/zero"
					: "exec sleep 5";
		write(
			"git",
			`#!/bin/sh
if [ "$1" = diff ]; then ${fail}; exit 0; fi
exec "${real}" "$@"`,
		);
		chmodSync(join(cwd, "git"), 0o755);
		vi.stubEnv("PATH", `${cwd}:${process.env.PATH}`);
		await expect(gitChanges(cwd, "team")).rejects.toThrow();
	},
	8000,
);
