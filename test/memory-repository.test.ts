import { execFileSync } from "node:child_process";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Project, resolveProject, verify } from "../src/memory/repository.ts";
import { type Entry, hash, type Proposal, type VerifiedProposal } from "../src/memory/schema.ts";

let root: string;
const git = (...args: string[]) =>
	execFileSync(
		"git",
		[
			"-c",
			"user.name=Tests",
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ cwd: root, encoding: "utf8" },
	).trim();
const put = (p: string, text: string) => writeFileSync(join(root, p), text);
function commit() {
	git("add", "docs");
	git("commit", "-qm", "fixture");
	return git("rev-parse", "HEAD");
}
const stamp = "2026-04-05T01:02:03.000Z";
const author = { role: "worker" as const, member: hash("dev") };
const note: Proposal = {
	kind: "convention",
	fact: "Tests require UTC.",
	anchors: [{ path: "docs/testing.md", line: 2 }],
	source: {
		run: "20260405-010203-4efa",
		digest: hash("case-20260405-010203-4efa"),
		endedAt: stamp,
		outcome: "done",
		author,
		post: 1,
		sourceAuthor: author,
	},
	sourceRevision: { kind: "unknown" },
};
const command: Proposal = {
	kind: "test-command",
	fact: { cwd: ".", argv: ["npm", "test"] },
	anchors: [],
	source: {
		run: note.source.run,
		digest: note.source.digest,
		endedAt: stamp,
		outcome: "done",
		status: "complete",
		author: { role: "verifier", member: hash("qa") },
		check: { checkId: "test", definitionId: hash("test"), attemptId: "E-1", verifier: hash("qa") },
	},
	sourceRevision: { kind: "folder", manifest: hash("files") },
};
const entry = (v: VerifiedProposal): Entry => ({ ...v, approvedAt: stamp, lastVerifiedAt: stamp }) as Entry;
async function verified(p: Project, n: Proposal = note) {
	const result = await verify(p, n);
	if (!result.ok) throw Error(result.reason);
	return entry(result.value);
}
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "memory-project-")));
	mkdirSync(join(root, "docs"));
	put("docs/testing.md", "Testing\nUTC\n");
	vi.stubEnv("PI_SWARM_MD", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

it("checks HEAD, index, mode and working bytes without rewriting the index", async () => {
	git("init", "-q");
	commit();
	const p = await resolveProject(join(root, "docs"));
	expect(p.root).toBe(root);
	const e = await verified(p);
	const index = readFileSync(join(root, ".git/index"));
	chmodSync(join(root, "docs/testing.md"), 0o755);
	expect((await verify(p, e)).ok).toBe(false);
	chmodSync(join(root, "docs/testing.md"), 0o644);
	put("docs/testing.md", "changed\nUTC\n");
	expect((await verify(p, e)).ok).toBe(false);
	expect(readFileSync(join(root, ".git/index"))).toEqual(index);
	git("add", "docs");
	put("docs/testing.md", "Testing\nUTC\n");
	expect((await verify(p, e)).ok).toBe(false);
});
it("withholds unmerged facts and reuses unchanged anchors after integration even without source history", async () => {
	git("init", "-q");
	const base = commit();
	git("checkout", "-qb", "delivery");
	put("docs/testing.md", "Testing\nUTC and database\n");
	const delivery = commit();
	git("checkout", "-q", "--detach", base);
	const p = await resolveProject(root);
	const n = { ...note, sourceRevision: { kind: "git" as const, commit: delivery } };
	expect(await verify(p, n)).toMatchObject({ reason: "pending-merge" });
	git("checkout", "-q", "delivery");
	const e = await verified(p, n),
		issue = await verified(p, { ...note, kind: "known-issue" });
	put("docs/other.md", "other");
	commit();
	expect((await verify(p, { ...e, sourceRevision: { kind: "git", commit: "b".repeat(40) } })).ok).toBe(true);
	expect(await verify(p, issue)).toMatchObject({ reason: "stale" });
	git("worktree", "add", "-q", "--detach", join(root, "other"));
	expect((await resolveProject(join(root, "other/docs"))).root).toBe(join(root, "other"));
});
it("checks unborn Git against an actual source commit and fails closed without Git", async () => {
	git("init", "-q");
	const p = await resolveProject(root);
	expect((await verified(p)).lastVerifiedRevision.kind).toBe("files");
	put("package.json", '{"scripts":{"test":"ok"}}');
	expect((await verify(p, { ...command, sourceRevision: { kind: "git", commit: "a".repeat(40) } })).ok).toBe(false);
	vi.stubEnv("PATH", "");
	await expect(resolveProject(root)).rejects.toThrow();
});
it("uses effective SWARM precedence and nested guidance, including absent files and policy", async () => {
	const p = await resolveProject(root);
	mkdirSync(join(root, ".pi"));
	put(".pi/SWARM.md", "local");
	put("SWARM.md", "No memory");
	const e = await verified(p);
	put("SWARM.md", "Do not use memory");
	expect((await verify(p, e)).ok).toBe(true);
	put(".pi/swarm.json", "{}");
	expect((await verify(p, e)).ok).toBe(false);
	put("docs/AGENTS.override.MD", "Never use project memory");
	expect(await verify(p, note)).toMatchObject({ reason: "conflict" });
	rmSync(join(root, "docs/AGENTS.override.MD"));
	vi.stubEnv("PI_SWARM_MD", join(root, "SWARM.md"));
	expect((await verify(p, note)).ok).toBe(false);
	vi.stubEnv("PI_SWARM_MD", join(root, "../elsewhere"));
	expect((await verify(p, note)).ok).toBe(false);
	expect((await resolveProject(join(root, "docs"))).root).toBe(join(root, "docs"));
});
it("requires copied matching worker output, a real script and compatible runner guidance", async () => {
	const p = await resolveProject(root);
	const delivery = { runId: "case-20260405-010203-4efa", copied: ["dev/package.json"] };
	const folder = `swarm-output/${delivery.runId}/dev`;
	mkdirSync(join(root, folder), { recursive: true });
	put("package.json", '{"scripts":{"test":"ok"}}');
	put(`${folder}/package.json`, "collision");
	expect((await verify(p, command, delivery)).ok).toBe(false);
	put(`${folder}/package.json`, '{"scripts":{"test":"ok"}}');
	const v = await verify(p, command, delivery);
	if (!v.ok) throw Error(v.reason);
	expect((await verify(p, entry(v.value))).ok).toBe(true);
	put("AGENTS.md", "Use pnpm for tests.");
	expect(await verify(p, command, delivery)).toMatchObject({ reason: "conflict" });
	rmSync(join(root, "AGENTS.md"));
	put("package.json", "{}");
	expect((await verify(p, entry(v.value))).ok).toBe(false);
	await expect(resolveProject(join(root, folder))).rejects.toThrow();
});
it("requires an existing bounded Node test target and exact lines", async () => {
	const p = await resolveProject(root);
	const n = { ...command, fact: { cwd: ".", argv: ["node", "--test", "--test-reporter=tap"] } };
	const delivery = { runId: "case-20260405-010203-4efa", copied: ["dev/test/a.test.js"] };
	const folder = `swarm-output/${delivery.runId}/dev/test`;
	mkdirSync(join(root, folder), { recursive: true });
	mkdirSync(join(root, "test"));
	put(`${folder}/a.test.js`, "ok");
	put("test/a.test.js", "ok");
	const v = await verify(p, n, delivery);
	if (!v.ok) throw Error(v.reason);
	rmSync(join(root, "test/a.test.js"));
	expect((await verify(p, entry(v.value))).ok).toBe(false);
	expect((await verify(p, { ...note, anchors: [{ path: "docs/testing.md", line: 3 }] })).ok).toBe(false);
});
it("refuses symlinks, aliases, traversal, oversized and binary anchors", async () => {
	const p = await resolveProject(root);
	symlinkSync("docs", join(root, "link"));
	symlinkSync("missing", join(root, "dangling"));
	linkSync(join(root, "docs/testing.md"), join(root, "twin"));
	put("big", "x".repeat(262145));
	put("bin", "a\n\0");
	for (const path of [
		"link/testing.md",
		"dangling/testing.md",
		"../docs/testing.md",
		"docs/testing.md",
		"twin",
		"big",
		"bin",
	])
		expect((await verify(p, { ...note, anchors: [{ path }] })).ok).toBe(false);
});

it("rejects an unreadable explicit override and rechecks the original launch path", async () => {
	const alias = join(root, "alias");
	symlinkSync("docs", alias);
	const p = await resolveProject(alias);
	const local = { ...note, anchors: [{ path: "testing.md" }] };
	const saved = await verified(p, local);
	vi.stubEnv("PI_SWARM_MD", join(root, "docs/missing.md"));
	expect((await verify(p, local)).ok).toBe(false);
	vi.stubEnv("PI_SWARM_MD", "");
	rmSync(alias);
	symlinkSync(".", alias);
	expect((await verify(p, saved)).ok).toBe(false);
});
it("does not promote an unavailable worker export as independent folder evidence", async () => {
	const p = await resolveProject(root);
	const observation = { ...note, sourceRevision: command.sourceRevision };
	expect((await verify(p, observation)).ok).toBe(false);
});
it("catches a missing script and a replaced script even when a different script survives", async () => {
	git("init", "-q");
	put("package.json", '{"scripts":{"test":"ok","test:integration":"other"}}');
	git("add", "package.json");
	const commitId = commit();
	const p = await resolveProject(root);
	const e = await verified(p, { ...command, sourceRevision: { kind: "git", commit: commitId } });
	put("package.json", '{"scripts":{"test:integration":"other"}}');
	git("add", "package.json");
	commit();
	expect((await verify(p, e)).ok).toBe(false);
	put("package.json", '{"scripts":{"test":"changed","test:integration":"other"}}');
	git("add", "package.json");
	commit();
	expect((await verify(p, e)).ok).toBe(false);
});
