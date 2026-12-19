import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CandidateProvider } from "../src/controller/candidate.ts";
import { Scope } from "../src/controller/executor.ts";
import { Review } from "../src/controller/review.ts";

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "review-"));
	const w = join(dir, "w");
	mkdirSync(w);
	const scope = new Scope(15000);
	const provider = new CandidateProvider({ folders: dir, workers: ["w"] }, dir);
	cleanup.push(() => {
		scope.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { dir, w, scope, provider };
}
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const clean of cleanup.splice(0)) clean();
});

describe.skipIf(process.platform === "win32")("review candidate", () => {
	it("reads explicit Git objects, includes modes, binary summaries and deletions, never checkout bytes or external diff", async () => {
		const { dir, w, scope } = setup();
		const git = (...args: string[]) => execFileSync("git", args, { cwd: w, encoding: "utf8" }).trim();
		git("init", "-q", "-b", "team");
		git("config", "user.name", "t");
		git("config", "user.email", "t@ex.org");
		writeFileSync(join(w, "old"), "deleted");
		git("add", ".");
		git("commit", "-qm", "base");
		const p = new CandidateProvider({ git: w, base: git("rev-parse", "HEAD"), branch: "team", workers: ["w"] }, dir);
		git("rm", "-q", "old");
		writeFileSync(join(w, "app"), "landed\n", { mode: 0o755 });
		writeFileSync(join(w, "bin"), "\0");
		git("add", ".");
		git("commit", "-qm", "delivery");
		git("config", "diff.external", "false");
		writeFileSync(join(w, "app"), "not delivered");
		const view = await p.reviewView(await p.ready(), undefined, scope);
		for (const value of ["100755", "deleted file", "Binary files", "+landed"]) expect(view.diff).toContain(value);
		expect(await p.reviewSource(view, "app", "current", scope)).toBe("landed\n");
		expect(await p.reviewSource(view, "old", "base", scope)).toBe("deleted");
		for (const path of ["../app", "/app", "app/.git/HEAD", "app:foo", ".git/config", "missing"])
			await expect(p.reviewSource(view, path, "current", scope)).rejects.toThrow();
	});
	it("merges once, isolates scratch, preserves owners and modes, and shows previous deletions", async () => {
		const { w, dir, scope } = setup();
		const b = join(dir, "b");
		mkdirSync(b);
		const p = new CandidateProvider({ folders: dir, workers: ["w", "b"] }, dir);
		const write = (root: string) => writeFileSync(join(root, "app"), "source", { mode: 0o755 });
		write(w);
		write(b);
		mkdirSync(join(w, "node_modules"));
		write(join(w, "node_modules"));
		const c = await p.ready();
		const view = await p.reviewView(c, undefined, scope);
		expect(view.current.get("app")?.owners).toEqual(["b", "w"]);
		expect(view.diff).toContain("+x111");
		expect(view.diff).not.toContain("node_modules");
		const root = join(dir, "scratch");
		mkdirSync(root);
		const ws = await p.materialize(c, root, scope);
		writeFileSync(join(ws.cwd, "app"), "changed");
		await expect(p.assertClean(ws, scope)).rejects.toThrow(/changed/);
		chmodSync(join(w, "app"), 0o644);
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		writeFileSync(join(b, "app"), "different");
		chmodSync(join(b, "app"), 0o644);
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		rmSync(join(b, "app"));
		mkdirSync(join(b, "app"));
		write(join(b, "app"));
		await expect(p.ready()).rejects.toThrow(/Conflicting/);
		rmSync(join(w, "app"));
		writeFileSync(join(w, "other"), "next");
		expect(await p.reviewSource(view, "app", "current", scope)).toBe("source");
		const next = await p.reviewView(await p.ready(), view, scope);
		expect(next.diff).toContain("Deleted since previous nomination: app");
		expect(await p.reviewSource(next, "app", "base", scope)).toBe("source");
	});
	it("rejects racing capture and cancelled nomination without publishing either lane", async () => {
		const { w, dir, scope, provider } = setup();
		writeFileSync(join(w, "app"), "one");
		const c = await provider.ready();
		writeFileSync(join(w, "app"), "two");
		await expect(provider.reviewView(c, undefined, scope)).rejects.toThrow(/changed/);
		const review = new Review("r", "v", dir);
		const work = review.capture(
			provider,
			scope,
			1,
			[],
			() => 1,
			() => {},
		);
		scope.cancel("stop");
		await expect(work).rejects.toThrow(/stop/);
		expect(review.current).toBeUndefined();
	});
});
