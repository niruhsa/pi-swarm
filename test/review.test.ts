import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CandidateProvider } from "../src/controller/candidate.ts";
import { type Issue, retestProof } from "../src/controller/corrections.ts";
import { Scope } from "../src/controller/executor.ts";
import { Review } from "../src/controller/review.ts";
import { Verification } from "../src/controller/verification.ts";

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
	it("corrections cannot reuse a replaced verifier assignment on the same nomination", async () => {
		const { dir, w, scope, provider } = setup();
		writeFileSync(join(w, "app"), "ok");
		const review = new Review("r", "v", dir);
		await review.capture(
			provider,
			scope,
			1,
			[],
			() => 1,
			() => {},
		);
		const v = new Verification(
			dir,
			"run",
			provider,
			[{ id: "probe", required: true, result: "exit-code", argv: ["node", "-v"] }],
			() => {},
		);
		const run = () =>
			v.run({
				actor: "v",
				generation: review.current!.verifier.generation,
				nonce: "x",
				checkId: "probe",
				guard: () => {},
				capture: () => ({
					bindings: [],
					candidateId: review.current!.candidateId,
					assignmentId: review.current!.verifier.assignmentId,
				}),
			});
		const proof = () =>
			retestProof(
				[{ checkId: "probe", afterAttempt: 0 } as Issue],
				v,
				review.current!.revision,
				undefined,
				(r) => r.assignmentId === review.current!.verifier.assignmentId,
			);
		await run();
		expect(proof().ids).toEqual(["E-1"]);
		review.replace("v", 2);
		expect(proof().ids).toEqual([]);
		await run();
		expect(proof().ids).toEqual(["E-2"]);
	});
	it("gates approval on diff pages per generation, validates locations and keeps stable IDs through rechecks", async () => {
		const { dir, w, scope, provider } = setup();
		const review = new Review("r", "v", dir);
		const capture = () =>
			review.capture(
				provider,
				scope,
				1,
				[],
				() => 1,
				() => {
					review.invalidate("changed");
				},
			);
		writeFileSync(join(w, "app"), "1".repeat(9000));
		await capture();
		const a = review.current!.reviewer;
		const approve = { ...a, verdict: "approved" as const, findings: [], rechecks: [] };
		const read = (page: number, path?: string) => review.read(a, { ...a, page, path }, "goal", provider, scope);
		await expect(read(1)).rejects.toThrow(/first/);
		await expect(read(0, "app")).rejects.toThrow(/first/);
		expect(review.discussion).toBe(false);
		expect(await read(0)).toMatchObject({ goal: "goal", pages: 2, nextPage: 1 });
		await read(0);
		await read(1, "app");
		expect(() => review.submit(a, approve)).toThrow(/complete diff/);
		await read(1);
		expect(() => review.submit(review.current!.verifier, approve)).toThrow(/reviewer/);
		expect(() => review.submit(a, { ...approve, candidateId: "C-2" })).toThrow(/candidate/);
		expect(() => review.submit(a, { ...approve, verdict: "incomplete" })).toThrow(/reason/);
		const incomplete = { ...approve, verdict: "incomplete" as const, note: "need context" };
		expect(review.submit(a, incomplete).report.verdict).toBe("incomplete");
		expect(review.submit(a, incomplete).duplicate).toBe(true);
		review.replace("r", 2);
		expect(review.discussion).toBe(false);
		expect(() => review.submit(a, approve)).toThrow(/assignment/);
		const b = review.current!.reviewer;
		expect(() => review.submit(b, { ...approve, ...b })).toThrow(/complete diff/);
		await review.read(b, b, "goal", provider, scope);
		await review.read(b, { ...b, page: 1 }, "goal", provider, scope);
		const defect = {
			severity: "blocking" as const,
			path: "app",
			line: 1,
			reasoning: "bad parse",
			scenario: "empty input",
		};
		const request = { ...approve, ...b, verdict: "changes_requested" as const, findings: [defect] };
		for (const bad of [
			{ path: "../app" },
			{ path: "unknown" },
			{ endLine: 1, line: 2 },
			{ criterionId: "AC-3" },
			{ taskId: "T-1" },
			{ side: "base" as const },
			{ scenario: "\n" },
		])
			expect(() => review.submit(b, { ...request, findings: [{ ...defect, ...bad }] })).toThrow();
		expect(() => review.submit(b, { ...request, verdict: "approved" })).toThrow(/blockers/);
		expect(review.submit(b, request).changed).toMatchObject([{ findingId: "F-1", route: "w", status: "open" }]);
		expect(review.submit(b, request).duplicate).toBe(true);
		expect(() => review.submit(b, { ...approve, ...b })).toThrow(/final/);
		writeFileSync(join(w, "app"), "fixed");
		await capture();
		const c = review.current!.reviewer;
		expect(await review.read(c, c, "goal", provider, scope)).toMatchObject({ openBlockers: [{ findingId: "F-1" }] });
		const resolved = {
			findingId: "F-1",
			path: "app",
			line: 1,
			disposition: "resolved" as const,
			rationale: "handles empty input",
		};
		for (const rechecks of [
			[],
			[resolved, resolved],
			[{ ...resolved, findingId: "F-2" }],
			[{ ...resolved, disposition: "still_open" as const }],
		])
			expect(() => review.submit(c, { ...approve, ...c, rechecks })).toThrow();
		const suggestion = { ...defect, severity: "suggestion" as const };
		const done = review.submit(c, { ...approve, ...c, findings: [suggestion], rechecks: [resolved] });
		expect(done.changed).toMatchObject([
			{ findingId: "F-1", status: "resolved" },
			{ findingId: "F-2", status: "suggestion" },
		]);
		expect(review.open).toHaveLength(0);
		expect(review.report?.verdict).toBe("approved");
	});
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
