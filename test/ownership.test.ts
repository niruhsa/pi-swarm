import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileReports, fileWarnings } from "../src/controller/ownership.ts";
import { TaskRegistry } from "../src/controller/tasks.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { buildPlan } from "../src/plan.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const path = "src/p.ts";
function ownershipRegistry(extra: (owner: string) => { path: string; mode: "exclusive" | "read-only" }[] = () => []) {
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
					...extra(owner),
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
		renameSync(dir, `${dir}.old`);
		try {
			expect(fn).toThrow();
		} finally {
			renameSync(`${dir}.old`, dir);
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
const grant = {
	op: "grant_file",
	id: "T-1",
	expectedVersion: 2,
	path,
	toTask: "T-2",
	expectedTargetVersion: 2,
	action: "transfer",
	note: "CLI takes this edit",
} as const;
const reserve = {
	op: "reserve_file",
	id: "T-1",
	expectedVersion: 2,
	path: "extra",
	minutes: 1,
	note: "format",
} as const;
it("changes both versions once and keeps permanent assignments across reopen", () => {
	const { r, claim, list, failSave, stopped } = ownershipRegistry();
	claim("dev");
	claim("cli");
	expect(() => r.changeAccess("cli", grant)).toThrow();
	expect(() => r.changeAccess("dev", { ...grant, expectedTargetVersion: 1 })).toThrow();
	stopped.add("cli");
	expect(() => r.changeAccess("dev", grant)).toThrow();
	stopped.clear();
	expect(r.help("cli", { op: "request_help", id: "T-2", to: "dev", reason: "T-1 edit src/p.ts for T-2" }).to).toBe(
		"dev",
	);
	expect(r.serial).toBe(2);
	failSave(() => r.changeAccess("dev", grant));
	expect(r.changeAccess("dev", grant).rows.map((t) => t.version)).toEqual([3, 3]);
	expect(r.serial).toBe(3);
	expect(list().every((row) => row.history.at(-1)?.note?.includes(path))).toBe(true);
	expect(() => r.changeAccess("dev", grant)).toThrow();
	const id = "T-2";
	r.mutate("cli", { op: "update_task", action: "start", id, expectedVersion: 3 });
	r.mutate("cli", { op: "complete_task", id, expectedVersion: 4, note: "done" });
	expect(r.holdings().some((h) => h.path === path)).toBe(false);
	r.mutate("coordinator", { op: "update_task", id, action: "reopen", note: "edit", expectedVersion: 5 });
	expect(r.holdings().find((h) => h.path === path)).toMatchObject({ owner: "cli", status: "held" });
});
it("recovers from stopped sources and transfers one share", () => {
	const { r, claim, stopped } = ownershipRegistry();
	claim("dev");
	claim("cli");
	stopped.add("dev");
	r.changeAccess("coordinator", { ...grant, action: "share" });
	expect(r.holdings().filter((h) => h.path === path && h.mode === "shared" && h.status === "held")).toHaveLength(2);
	r.changeAccess("coordinator", { ...grant, expectedVersion: 3, expectedTargetVersion: 3 });
	expect(
		r
			.holdings()
			.filter((h) => h.path === path)
			.map((h) => h.owner),
	).toEqual(["cli"]);
});
it("cannot overwrite read-only assignments or exceed capacity on either operation", () => {
	const { r, claim } = ownershipRegistry((owner) =>
		owner === "dev"
			? [
					{ path: "other", mode: "exclusive" },
					{ path: "locked", mode: "exclusive" },
				]
			: [
					{ path: "locked", mode: "read-only" },
					...Array.from({ length: 28 }, (_, i) => ({ path: String(i), mode: "read-only" as const })),
				],
	);
	claim("dev");
	claim("cli");
	expect(() => r.changeAccess("dev", { ...grant, path: "locked" })).toThrow(/target/);
	expect(() => r.changeAccess("dev", { ...grant, path: "other" })).toThrow(/limit/);
	expect(() => r.changeAccess("cli", { ...reserve, id: "T-2" })).toThrow(/limit/);
	expect(r.serial).toBe(2);
	expect(r.changeAccess("dev", grant).rows[1]?.access).toHaveLength(32);
});
it("expires without writing and prunes on next save", () => {
	const { r, claim, time, disk, list, stopped } = ownershipRegistry();
	claim("dev");
	claim("cli");
	for (const minutes of [-1, 0, 1.5, 31]) expect(() => r.changeAccess("dev", { ...reserve, minutes })).toThrow();
	r.changeAccess("dev", reserve);
	const before = disk();
	stopped.add("dev");
	stopped.clear();
	time.now += 59999;
	expect(r.holdings().find((h) => h.path === "extra")).toMatchObject({ expiresAt: 60100, status: "held" });
	expect(() => r.changeAccess("cli", { ...reserve, id: "T-2" })).toThrow();
	expect(() => r.changeAccess("dev", { ...grant, path: "extra", expectedVersion: 3 })).toThrow();
	time.now++;
	expect(r.holdings().some((h) => h.path === "extra")).toBe(false);
	expect(list()[0]!.access).toHaveLength(3);
	expect(disk()).toBe(before);
	expect(r.serial).toBe(3);
	r.changeAccess("cli", { ...reserve, id: "T-2" });
	expect(JSON.parse(disk()).rows[0].access).toHaveLength(3);
	stopped.add("cli");
	r.changeAccess("coordinator", { ...reserve, id: "T-2", minutes: 0, expectedVersion: 3 });
	expect(r.holdings().some((h) => h.path === "extra")).toBe(false);
});
it("cancels on request and handoff", () => {
	const { r, claim } = ownershipRegistry();
	claim("dev");
	r.changeAccess("dev", reserve);
	r.changeAccess("dev", { ...reserve, expectedVersion: 3, minutes: 0 });
	r.changeAccess("dev", { ...reserve, expectedVersion: 4 });
	r.mutate("dev", { op: "handoff_task", id: "T-1", expectedVersion: 5, to: "cli", note: "ready" });
	expect(r.holdings().some((h) => h.path === "extra")).toBe(false);
});

it("warns only on incompatible edits and bounds repeated reports", () => {
	const { r, claim } = ownershipRegistry();
	claim("dev");
	claim("cli");
	const current = r.holdings();
	expect(fileWarnings("cli", ["package.json", "unrelated", "SRC/p.ts"], current)).toEqual([]);
	expect(fileWarnings("cli", [path, path], current)).toEqual([expect.stringContaining("T-1")]);
	expect(fileWarnings("cli", ["docs"], current).join()).toContain("read-only");
	expect(fileWarnings("other", ["package.json"], current).join()).toContain("shared");
	expect(
		fileWarnings(
			"cli",
			[path],
			current.map((h) => ({ ...h, owner: "cli" })),
		),
	).toEqual([]);
	const names = Array.from({ length: 25 }, (_, i) => String(i));
	const warnings = fileWarnings("dev", names, [], new Map(names.map((name) => [name, ["cli"]])));
	expect(warnings).toHaveLength(20);
	expect(warnings.at(-1)).toContain("omitted");
});
it("bounds the report index and suppresses only negotiated overlaps", () => {
	const index = new FileReports();
	const names = Array.from({ length: 4097 }, (_, i) => String(i));
	index.record("T-1", "dev", names, []);
	expect(index.incomplete).toBe(true);
	expect(index.preview("cli", ["0", "4096"], [])).toHaveLength(1);
	index.agree("0", "dev", "cli");
	expect(index.preview("cli", ["0"], [])).toEqual([]);
	expect(index.preview("other", ["0"], [])).toHaveLength(1);
	index.record("T-1", "dev", ["new"], []);
	expect(index.incomplete).toBe(false);
	expect(index.preview("other", ["0"], [])).toEqual([]);
});
