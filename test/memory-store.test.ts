import { execFileSync } from "node:child_process";
import fs, {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Project, resolveProject, verify } from "../src/memory/repository.ts";
import { hash, type Proposal, parseStore } from "../src/memory/schema.ts";
import { applyApprovedChange, loadStore, type Snapshot } from "../src/memory/store.ts";

let cwd: string, p: Project, dir: string, file: string;
const author = { role: "worker" as const, member: hash("worker") };
const note: Proposal = {
	kind: "architecture",
	fact: "Parsers consume tokens.",
	anchors: [{ path: "parser.ts" }],
	source: {
		run: "20260505-000000-abcd",
		digest: hash("run"),
		endedAt: "2026-05-05T00:00:00.000Z",
		outcome: "done",
		author,
		sourceAuthor: author,
		post: 1,
	},
	sourceRevision: { kind: "unknown" },
};
async function save(snapshot: Snapshot, proposal = note, replace?: string, current = () => true) {
	const v = await verify(p, proposal);
	if (!v.ok) throw Error(v.reason);
	return applyApprovedChange(p, snapshot, { action: "save", proposal, verified: v.value, replace, current });
}
async function initial() {
	await save(await loadStore(p));
	return loadStore(p);
}
const bytes = () => readFileSync(file, "utf8");
beforeEach(async () => {
	cwd = mkdtempSync(join(tmpdir(), "memory-store-"));
	dir = join(cwd, ".pi/swarm-memory");
	file = join(dir, "approved.json");
	writeFileSync(join(cwd, "parser.ts"), "ok");
	p = await resolveProject(cwd);
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(cwd, { force: true, recursive: true });
});

it("creates a private ignored file only on approval and never refreshes duplicates", async () => {
	const empty = await loadStore(p);
	expect(empty.entries).toEqual([]);
	expect(existsSync(dir)).toBe(false);
	await expect(save(empty, note, undefined, () => false)).rejects.toThrow("stale");
	expect(existsSync(dir)).toBe(false);
	const snap = await initial(),
		old = bytes();
	expect(snap.generation).toBe(1);
	expect(Object.isFrozen(snap.entries[0]?.source)).toBe(true);
	expect(statSync(dir).mode & 0o777).toBe(0o700);
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
	await expect(save(snap)).rejects.toThrow("duplicate");
	expect(bytes()).toBe(old);
	const changed = { ...note, fact: "Parsers consume streams." };
	await expect(save(snap, changed)).rejects.toThrow("conflict");
	await save(snap, changed, snap.entries[0]!.id);
	const next = await loadStore(p);
	expect(next.entries.map((e) => e.fact)).toEqual([changed.fact]);
	await applyApprovedChange(p, next, { action: "remove", id: next.entries[0]!.id, current: () => true });
	expect(await loadStore(p)).toMatchObject({ generation: 3, entries: [] });
});
it("serializes two writers and refuses a stale or pre-existing lock", async () => {
	const empty = await loadStore(p);
	const result = await Promise.allSettled([save(empty), save(empty, { ...note, fact: "Parsers consume streams." })]);
	expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	const snap = await loadStore(p),
		old = bytes();
	await expect(save(empty)).rejects.toThrow("stale");
	const lock = join(dir, ".lock");
	writeFileSync(lock, "external");
	await expect(save(snap)).rejects.toThrow("busy");
	expect(readFileSync(lock, "utf8")).toBe("external");
	expect(bytes()).toBe(old);
});
it("fails closed on changed bytes, evidence, directory identity and interrupted rename", async () => {
	const snap = await initial(),
		old = bytes(),
		id = snap.entries[0]!.id;
	const update = { ...note, fact: "Parsers consume streams." };
	writeFileSync(file, `${old} `);
	await expect(save(snap, update, id)).rejects.toThrow("stale");
	writeFileSync(file, old);
	const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
		throw Error("ENOSPC secret-canary");
	});
	await expect(save(snap, update, id)).rejects.toThrow(/^write-failed$/);
	spy.mockRestore();
	expect(bytes()).toBe(old);
	expect(readdirSync(dir).sort()).toEqual([".gitignore", "approved.json"]);
	const v = await verify(p, update);
	if (!v.ok) throw Error();
	writeFileSync(join(cwd, "parser.ts"), "changed");
	await expect(
		applyApprovedChange(p, snap, {
			action: "save",
			proposal: update,
			verified: v.value,
			replace: id,
			current: () => true,
		}),
	).rejects.toThrow("stale");
	renameSync(dir, `${dir}-old`);
	mkdirSync(dir, { mode: 0o700 });
	writeFileSync(file, old, { mode: 0o600 });
	writeFileSync(join(dir, ".gitignore"), "*\n", { mode: 0o600 });
	await expect(save(snap, update, id)).rejects.toThrow("stale");
	expect(bytes()).toBe(old);
});
it("disables unknown, tampered, over-capacity and nonprivate stores", async () => {
	await initial();
	const saved = JSON.parse(bytes()),
		row = saved.entries[0];
	for (const data of [
		{ ...saved, schemaVersion: 2 },
		{ ...saved, extra: "forged" },
		{ ...saved, entries: [{ ...row, kind: "strategy" }] },
		{ ...saved, entries: [{ ...row, anchors: [{ ...row.anchors[0], path: "other.ts" }] }] },
		{ ...saved, entries: Array(65).fill(row) },
	]) {
		expect(parseStore(data)).toBeUndefined();
		writeFileSync(file, JSON.stringify(data));
		await expect(loadStore(p)).rejects.toThrow("unsafe");
	}
	writeFileSync(file, " ".repeat(131073));
	await expect(loadStore(p)).rejects.toThrow("unsafe");
	writeFileSync(file, JSON.stringify(saved));
	chmodSync(file, 0o644);
	await expect(loadStore(p)).rejects.toThrow("unsafe");
});
it("rejects hard links, symlinked paths and a hostile ignore file", async () => {
	await initial();
	const target = join(cwd, "other");
	linkSync(file, target);
	await expect(loadStore(p)).rejects.toThrow("unsafe");
	rmSync(target);
	writeFileSync(join(dir, ".gitignore"), "!approved.json");
	await expect(loadStore(p)).rejects.toThrow("unsafe");
	renameSync(dir, target);
	symlinkSync(target, dir);
	await expect(loadStore(p)).rejects.toThrow("unsafe");
});
it("refuses tracked stores even if the private bytes parse", async () => {
	await initial();
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["add", "-f", ".pi/swarm-memory/approved.json"], { cwd });
	await expect(loadStore(await resolveProject(cwd))).rejects.toThrow("unsafe");
});
