import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	assertProject,
	assertUntracked,
	type Delivery,
	identity,
	inspect,
	type Project,
	readContained,
	verify,
} from "./repository.ts";
import { hash, type Proposal, parseStore, primary, STORE_LIMIT, type Store, type VerifiedProposal } from "./schema.ts";

const folder = ".pi/swarm-memory";
const path = `${folder}/approved.json`,
	ignore = `${folder}/.gitignore`,
	lock = `${folder}/.lock`;
export type Snapshot = Readonly<Store & { directory?: string; digest: string }>;
type Change = { current: () => boolean } & (
	| { action: "remove"; id: string }
	| { action: "save"; proposal: Proposal; verified: VerifiedProposal; replace?: string; delivery?: Delivery }
);
class StoreError extends Error {}
function fail(reason: "unsafe" | "stale" | "busy" | "capacity" | "duplicate" | "conflict" | "write-failed"): never {
	throw new StoreError(reason);
}
function freeze<T>(obj: T): T {
	if (obj && typeof obj === "object") for (const value of Object.values(obj)) freeze(value);
	return Object.freeze(obj);
}
function directory(p: Project) {
	assertProject(p);
	const d = inspect(p.root, folder);
	if (!d) return;
	if (!d.isDirectory() || (d.mode & 0o777) !== 0o700) fail("unsafe");
	return identity(d);
}
function read(p: Project): Snapshot {
	const id = directory(p);
	const rule = readContained(p.root, ignore, 16);
	const file = readContained(p.root, path, STORE_LIMIT);
	if ((rule && rule.text !== "*\n" && rule.text !== "*") || (file && (!rule || (file.mode & 0o777) !== 0o600)))
		fail("unsafe");
	const data: Store | undefined = file
		? parseStore(JSON.parse(file.text))
		: { schemaVersion: 1, generation: 0, entries: [] };
	if (!data || directory(p) !== id) fail("unsafe");
	return freeze({ ...data, directory: id, digest: hash(file?.bytes ?? "") });
}
export async function loadStore(p: Project, signal?: AbortSignal): Promise<Snapshot> {
	try {
		await assertUntracked(p, signal);
		signal?.throwIfAborted();
		return read(p);
	} catch {
		fail("unsafe");
	}
}

export function sameSnapshot(a: Snapshot, b: Snapshot) {
	return a.directory === b.directory && a.generation === b.generation && a.digest === b.digest;
}
export function conflict(snapshot: Snapshot, row: VerifiedProposal) {
	return snapshot.entries.find((e) => e.id === row.id || primary(e) === primary(row));
}
async function update(p: Project, s: Snapshot, change: Change) {
	const entries = [...s.entries];
	if (change.action === "remove") {
		const index = entries.findIndex((e) => e.id === change.id);
		if (index === -1) fail("stale");
		entries.splice(index, 1);
	} else {
		const fresh = await verify(p, change.proposal, change.delivery);
		if (!fresh.ok || !isDeepStrictEqual(fresh.value, change.verified)) fail("stale");
		const old = conflict(s, fresh.value);
		if (old?.id === fresh.value.id && (await verify(p, old)).ok) fail("duplicate");
		if (old?.id !== change.replace) fail("conflict");
		if (
			old?.source.check &&
			old.source.digest === fresh.value.source.digest &&
			old.source.check.attemptId === fresh.value.source.check?.attemptId
		)
			fail("stale");
		const stamp = new Date().toISOString();
		const row = { ...fresh.value, approvedAt: stamp, lastVerifiedAt: stamp };
		const checked = parseStore({ schemaVersion: 1, generation: 1, entries: [row] });
		if (!checked) fail("unsafe");
		if (old) entries.splice(entries.indexOf(old), 1);
		entries.push(checked.entries[0]!);
	}
	const next = { schemaVersion: 1, generation: s.generation + 1, entries };
	const bytes = `${JSON.stringify(next)}\n`;
	if (entries.length > 64 || Buffer.byteLength(bytes) > STORE_LIMIT || !Number.isSafeInteger(next.generation))
		fail("capacity");
	if (!parseStore(next)) fail("conflict");
	return bytes;
}

// Only the local confirmation flow calls this. A repository file cannot confer permission.
export async function applyApprovedChange(p: Project, expected: Snapshot, change: Change) {
	let ownedDir: string | undefined;
	const owned = new Map<string, string>();
	const check = () => {
		if (!change.current()) fail("stale");
	};
	const ensure = () => {
		if (!ownedDir || directory(p) !== ownedDir) fail("stale");
	};
	function create(name: string, text: string) {
		ensure();
		const fd = fs.openSync(join(p.root, name), "wx", 0o600);
		try {
			owned.set(name, identity(fs.fstatSync(fd)));
			fs.writeFileSync(fd, text);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	}
	function ours(name: string) {
		ensure();
		const s = inspect(p.root, name);
		return s && identity(s) === owned.get(name);
	}
	try {
		check();
		const initial = await loadStore(p);
		if (!sameSnapshot(initial, expected)) fail("stale");
		check();
		if (!initial.directory) {
			if (change.action === "remove") fail("stale");
			if (!inspect(p.root, ".pi")) fs.mkdirSync(join(p.root, ".pi"), { mode: 0o700 });
			if (!inspect(p.root, ".pi")?.isDirectory()) fail("unsafe");
			fs.mkdirSync(join(p.root, folder), { mode: 0o700 });
		}
		ownedDir = directory(p);
		if (initial.directory && initial.directory !== ownedDir) fail("stale");
		const baseline = { ...initial, directory: ownedDir };
		if (inspect(p.root, lock)) fail("busy");
		try {
			create(lock, "");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("busy");
			throw error;
		}
		if (!inspect(p.root, ignore)) {
			create(ignore, "*\n");
			owned.delete(ignore);
		}
		const snapshot = await loadStore(p);
		if (!sameSnapshot(snapshot, baseline) || !ours(lock)) fail("stale");
		check();
		const bytes = await update(p, snapshot, change);
		check();
		const temp = `${folder}/${randomUUID()}.tmp`;
		create(temp, bytes);
		if (
			!sameSnapshot(read(p), snapshot) ||
			!ours(temp) ||
			!ours(lock) ||
			readContained(p.root, temp, STORE_LIMIT)?.text !== bytes
		)
			fail("stale");
		check();
		fs.renameSync(join(p.root, temp), join(p.root, path));
		owned.delete(temp);
	} catch (error) {
		if (error instanceof StoreError) throw error;
		fail("write-failed");
	} finally {
		for (const name of [...owned.keys()].reverse()) {
			try {
				if (ours(name)) fs.unlinkSync(join(p.root, name));
			} catch {
				/* A changed directory or lock belongs to someone else. */
			}
		}
	}
}
