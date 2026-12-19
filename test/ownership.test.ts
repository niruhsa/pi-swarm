import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { TaskRegistry } from "../src/controller/tasks.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { buildPlan } from "../src/plan.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const path = "src/p.ts";
function ownershipRegistry() {
	const dir = mkdtempSync(join(tmpdir(), "ownership-"));
	dirs.push(dir);
	const plan = buildPlan(
		{
			id: "work",
			goal: "build",
			members: [
				...["dev", "cli"].map((id) => ({ id, role: "worker" as const, brief: "build" })),
				{ id: "qa", role: "verifier", brief: "check" },
			],
			tasks: ["dev", "cli"].map((owner, i) => ({
				id: `T-${i + 1}`,
				owner,
				description: "build",
				fileAccess: [
					{ path, mode: "exclusive" },
					{ path: "package.json", mode: "shared" },
					{ path: "docs", mode: "read-only" },
				],
			})),
		},
		fixturePlan().model,
	);
	const stopped = new Set<string>();
	const time = { now: 100 };
	const r = new TaskRegistry(
		dir,
		plan,
		(id) => !stopped.has(id),
		() => time.now,
	);
	r.initialize();
	const claim = (actor: string) =>
		r.mutate(actor, { op: "claim_task", id: actor === "dev" ? "T-1" : "T-2", expectedVersion: 1 });
	const list = () => r.list("dev", { op: "list_tasks" }).rows;
	const disk = () => readFileSync(join(dir, "tasks.json"), "utf8");
	const failSave = (fn: () => unknown) => {
		const before = disk();
		const memory = list();
		const serial = r.serial;
		renameSync(dir, dir + ".old");
		try {
			expect(fn).toThrow();
		} finally {
			renameSync(dir + ".old", dir);
		}
		expect(disk()).toBe(before);
		expect(list()).toEqual(memory);
		expect(r.serial).toBe(serial);
	};
	return { r, claim, list, stopped, time, failSave, disk };
}
it.each(["dev", "cli"])("publishes one exclusive and both shared writers with %s first", async (first) => {
	const { r, claim, list, failSave, disk } = ownershipRegistry();
	failSave(() => claim(first));
	await Promise.all([first, first === "cli" ? "dev" : "cli"].map(async (actor) => claim(actor)));
	expect(list().map((t) => t.state)).toEqual(["claimed", "claimed"]);
	const current = r.holdings();
	expect(current.filter((h) => h.status === "held").map((h) => h.owner)).toEqual([
		first,
		first,
		first === "cli" ? "dev" : "cli",
	]);
	expect(current.filter((h) => h.status === "reader")).toHaveLength(2);
	expect(current.filter((h) => h.status === "conflict")).toHaveLength(1);
	expect(r.summary({}).holdings).toEqual(current);
	expect(r.list("dev", { op: "list_tasks", owner: "mine" }).holdings?.every((h) => h.owner === "dev")).toBe(true);
	const before = disk();
	r.snapshot({}).rows[0]!.owner = "qa";
	r.snapshot({});
	expect(disk()).toBe(before);
	expect(r.holdings()).toEqual(current);
});
it("keeps priority on blocked handoff and releases to the next writer on submission", () => {
	const { r, claim, stopped } = ownershipRegistry();
	claim("dev");
	claim("cli");
	const id = "T-1";
	const note = "details";
	r.mutate("dev", { op: "update_task", id, action: "block", expectedVersion: 2, note });
	stopped.add("dev");
	expect(r.holdings()[0]?.owner).toBe("dev");
	r.mutate("coordinator", { op: "handoff_task", id, to: "cli", expectedVersion: 3, note });
	expect(r.holdings()[0]).toMatchObject({ owner: "cli", status: "held", taskId: id });
	r.mutate("cli", { op: "update_task", id, action: "resume", expectedVersion: 4 });
	r.mutate("cli", { op: "complete_task", id, expectedVersion: 5, note });
	expect(r.holdings()[0]?.taskId).toBe("T-2");
	r.mutate("coordinator", { op: "update_task", id, action: "reopen", expectedVersion: 6, note });
	expect(r.holdings().find((h) => h.taskId === id && h.path === path)?.status).toBe("conflict");
	r.mutate("coordinator", { op: "handoff_task", id, to: "qa", expectedVersion: 7, note });
	expect(r.holdings().every((h) => h.taskId === "T-2")).toBe(true);
});
