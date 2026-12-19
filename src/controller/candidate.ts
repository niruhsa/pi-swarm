// The only checked source resolver. The source identity includes provenance, not just merged bytes.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { printable } from "../plan.ts";
import type { DeliveryRevision } from "../types.ts";
import { bounded, Scope } from "./executor.ts";
import { generated } from "./folders.ts";

interface Input {
	path: string;
	fingerprint: string;
}
export interface ManifestEntry extends Input {
	owner: string;
}
export interface Candidate {
	revision: DeliveryRevision;
	files: ManifestEntry[];
	gaps: { id: string; reason: string; who: string[] }[];
}
export interface Workspace {
	root: string;
	cwd: string;
	candidate: Candidate;
	inputs: Input[];
}
export type Source =
	| { git: string; branch: string; base: string; workers: string[] }
	| { folders: string; workers: string[] };

async function directory(path: string, scope: Scope) {
	scope.check();
	if (!(await scope.wait(lstat(path))).isDirectory()) throw new Error(`Not a directory or symbolic link: ${path}`);
}

async function parents(root: string, rel: string, scope: Scope) {
	await directory(root, scope);
	let at = root;
	for (const part of rel.split("/").slice(0, -1)) {
		at = join(at, part);
		await directory(at, scope);
	}
}

/** Open without following links, stream fixed-size chunks, and copy from that same handle if requested. */
async function fingerprint(
	root: string,
	rel: string,
	scope: Scope,
	dest?: string,
	gitHash?: string,
	collect?: (chunk: Buffer) => void,
): Promise<string> {
	await parents(root, rel, scope);
	const path = join(root, rel);
	const file = await scope.wait(open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
	let out: FileHandle | undefined;
	try {
		const st = await scope.wait(file.stat());
		if (!st.isFile()) throw new Error(`Unsupported entry: ${rel}`);
		if (dest) {
			await scope.wait(mkdir(dirname(dest), { recursive: true }));
			out = await scope.wait(open(dest, "wx", 0o600));
		}
		const hash = createHash(gitHash ?? "sha256");
		if (gitHash) hash.update(`blob ${st.size}\0`);
		const buf = Buffer.allocUnsafe(65536);
		let size = 0;
		for (;;) {
			const { bytesRead } = await scope.wait(file.read(buf));
			if (!bytesRead) break;
			const chunk = buf.subarray(0, bytesRead);
			if (gitHash && !size && chunk.toString("ascii", 0, 60).startsWith("version https://git-lfs.github.com/spec/"))
				throw new Error(`Unsupported LFS input: ${rel}`);
			size += bytesRead;
			hash.update(chunk);
			collect?.(chunk);
			if (out) await scope.wait(out.writeFile(chunk));
		}
		if (size !== st.size) throw new Error(`Changed during read: ${rel}`);
		if (out) await scope.wait(out.chmod(st.mode & 0o777));
		// Git tracks the owner execute bit. A restrictive umask may clear the other two at checkout.
		const x = st.mode & (gitHash ? 0o100 : 0o111);
		return hash.digest("hex") + (x ? `+x${x.toString(8).padStart(3, "0")}` : "");
	} finally {
		await bounded(Promise.all([out?.close(), file.close()]), 1000);
	}
}

async function walk(root: string, scope: Scope): Promise<Input[]> {
	const files: Input[] = [];
	async function visit(rel: string) {
		const at = join(root, rel);
		await directory(at, scope);
		const entries = await scope.wait(readdir(at, { withFileTypes: true }));
		for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (generated(e.name, e.isDirectory())) continue;
			const path = join(rel, e.name);
			if (e.isDirectory()) await visit(path);
			else if (e.isFile()) files.push({ path, fingerprint: await fingerprint(root, path, scope) });
			else throw new Error(`Unsupported entry: ${path}`);
		}
	}
	await visit("");
	return files;
}

function conflicts(files: Input[]): string | undefined {
	const names = new Map<string, { path: string; fingerprint?: string }>();
	for (const file of files) {
		let path = "";
		for (const part of file.path.split("/")) {
			path = path ? `${path}/${part}` : part;
			const key = path.normalize("NFC").toLowerCase();
			const fp = path === file.path ? file.fingerprint : undefined;
			const prev = names.get(key);
			if (prev && (prev.path !== path || prev.fingerprint !== fp))
				return `Conflicting files or directories: ${prev.path}, ${path}`;
			names.set(key, { path, fingerprint: fp });
		}
	}
}

// Neither the review diff nor the source view ever consults an agent's mutable working directory.
export interface ReviewFile {
	blob?: string;
	bytes?: Buffer;
	owners: string[];
	fingerprint: string;
}
export interface ReviewView {
	diff: string;
	base: Map<string, ReviewFile>;
	current: Map<string, ReviewFile>;
}
const REVIEW_LIMIT = 4 * 1024 * 1024;
export function reviewPath(path: string) {
	if (
		!printable(path, 1024) ||
		/[:\\]/.test(path) ||
		path.split("/").some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git")
	)
		throw new Error("Unsupported candidate-relative path");
	return path;
}
const text = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

export class CandidateProvider {
	private epoch = 0;
	private observed?: string;
	private serial = 0;
	private published = 0;
	unsafe = false;
	constructor(
		readonly source: Source,
		private runDir: string,
	) {}

	private update(serial: number, identity?: string) {
		if (serial < this.published) {
			// Concurrent matching observations are harmless; differing or failed ones must
			// break continuity, never permit an old receipt to become current again.
			if (identity === this.observed) return;
			this.observed = undefined;
			this.epoch++;
			throw new Error("Source observation superseded");
		}
		this.published = serial;
		if (identity !== this.observed) {
			this.observed = identity;
			this.epoch++;
		}
	}

	current(revision: DeliveryRevision) {
		return this.observed !== undefined && revision.token === `${this.epoch}:${this.observed}`;
	}

	async observe(job?: Scope): Promise<Candidate> {
		const scope = job ?? new Scope(10000);
		const serial = ++this.serial;
		try {
			const src = this.source;
			const gaps: Candidate["gaps"] = [];
			const files: ManifestEntry[] = [];
			let identity: string;
			if ("git" in src) {
				identity = (
					await scope.git(src.git, this.runDir, "rev-parse", "--verify", `refs/heads/${src.branch}^{commit}`)
				).trim();
				if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(identity)) throw new Error("Missing team commit");
				if (identity === src.base)
					gaps.push({ id: "land", reason: `No member has landed a commit on ${src.branch}`, who: src.workers });
			} else {
				await directory(src.folders, scope);
				for (const owner of [...src.workers].sort()) {
					const inputs = await walk(join(src.folders, owner), scope);
					if (!inputs.length) gaps.push({ id: owner, reason: `@${owner}'s folder is empty`, who: [owner] });
					for (const input of inputs) files.push({ owner, ...input });
				}
				const conflict = conflicts(files);
				if (conflict) gaps.push({ id: "conflict", reason: conflict, who: ["coordinator"] });
				identity = createHash("sha256")
					.update(JSON.stringify([[...src.workers].sort(), files]))
					.digest("hex");
			}
			scope.check();
			this.update(serial, identity);
			const epoch = this.epoch;
			const token = `${epoch}:${identity}`;
			const revision: DeliveryRevision =
				"git" in src
					? { kind: "git", commit: identity, epoch, token }
					: { kind: "folder", manifest: identity, epoch, token };
			return { revision, files, gaps };
		} catch (err) {
			if (scope.cause !== "cancelled") this.update(serial);
			throw err;
		} finally {
			if (!job) scope.close();
			if (scope.unsafe) this.unsafe = true;
		}
	}

	async ready(scope?: Scope, expected?: DeliveryRevision): Promise<Candidate> {
		const c = await this.observe(scope);
		if (c.gaps.length) throw new Error(c.gaps.map((g) => g.reason).join("; "));
		if (expected && expected.token !== c.revision.token) throw new Error("Delivery changed; request a fresh check");
		return c;
	}

	/** Capture the full diff or fail explicitly. Folder bytes come from the same verified file handles as the manifest. */
	async reviewView(c: Candidate, previous: ReviewView | undefined, scope: Scope): Promise<ReviewView> {
		scope.check();
		if (this.unsafe || c.gaps.length || !this.current(c.revision)) throw new Error("Stale or unavailable delivery");
		const src = this.source;
		let diff: string;
		let base = new Map<string, ReviewFile>();
		let current = new Map<string, ReviewFile>();
		if ("git" in src && c.revision.kind === "git") {
			const git = (...args: string[]) => scope.git(src.git, this.runDir, ...args);
			const tree = async (sha: string) => {
				const files = new Map<string, ReviewFile>();
				for (const row of (await git("ls-tree", "-rz", sha)).split("\0")) {
					if (!row) continue;
					const item = /^(\d+) blob ([a-f0-9]+)\t(.+)$/s.exec(row);
					if (!item) throw new Error("Unsupported review tree entry");
					files.set(reviewPath(item[3]!), { blob: item[2], fingerprint: `${item[1]}:${item[2]}`, owners: [] });
				}
				return files;
			};
			base = await tree(src.base);
			current = await tree(c.revision.commit);
			diff = await git(
				"diff",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				"--no-renames",
				"--full-index",
				"--ignore-submodules=none",
				"--src-prefix=a/",
				"--dst-prefix=b/",
				src.base,
				c.revision.commit,
				"--",
			);
		} else if ("folders" in src) {
			base = previous?.current ?? base;
			let size = 0;
			for (const f of c.files) {
				const path = reviewPath(f.path);
				const copy = current.get(path);
				if (copy) {
					copy.owners.push(f.owner);
					continue;
				}
				const chunks: Buffer[] = [];
				const fp = await fingerprint(join(src.folders, f.owner), path, scope, undefined, undefined, (chunk) => {
					size += chunk.length;
					if (size > REVIEW_LIMIT) throw new Error("Merged review input exceeds 4 MiB");
					chunks.push(Buffer.from(chunk));
				});
				if (fp !== f.fingerprint) throw new Error(`Source changed during review capture: ${path}`);
				current.set(path, { bytes: Buffer.concat(chunks), owners: [f.owner], fingerprint: fp });
			}
			const sections: string[] = [];
			for (const path of [...new Set([...base.keys(), ...current.keys()])].sort()) {
				const file = current.get(path),
					old = base.get(path);
				if (!file) {
					sections.push(`Deleted since previous nomination: ${path} ${old!.fingerprint}`);
					continue;
				}
				const change = !old
					? "added"
					: old.fingerprint === file.fingerprint && old.owners.join() === file.owners.join()
						? "unchanged"
						: "modified";
				const bytes = file.bytes!;
				sections.push(
					`+++ ${path} (${change}; ${file.fingerprint})\n${bytes.includes(0) ? `Binary file, ${bytes.length} bytes` : text(bytes)}`,
				);
			}
			diff = sections.join("\n");
		} else throw new Error("Wrong source type");
		if (Buffer.byteLength(diff) > REVIEW_LIMIT) throw new Error("Review diff exceeds 4 MiB; incomplete");
		await this.ready(scope, c.revision);
		return { diff, base, current };
	}

	async reviewSource(view: ReviewView, path: string, side: "base" | "current", scope: Scope) {
		scope.check();
		const file = view[side].get(reviewPath(path));
		if (!file) throw new Error("Path not found on that side of the candidate");
		if (file.bytes) {
			if (file.bytes.includes(0)) throw new Error("Binary source; use the diff summary");
			return text(file.bytes);
		}
		if (!file.blob || !("git" in this.source)) throw new Error("Unsupported source");
		const content = await scope.git(this.source.git, this.runDir, "cat-file", "blob", file.blob);
		if (content.includes("\0")) throw new Error("Binary source; use the diff summary");
		return content;
	}

	/** root is a newly allocated, private directory owned by this job. */
	async materialize(candidate: Candidate, root: string, scope: Scope): Promise<Workspace> {
		const cwd = join(root, "workspace");
		const inputs: Input[] = [];
		if (candidate.gaps.length || !this.current(candidate.revision)) throw new Error("Stale or incomplete source");
		for (const path of [cwd, join(root, "home"), join(root, "tmp")]) await scope.wait(mkdir(path, { mode: 0o700 }));
		if ("git" in this.source && candidate.revision.kind === "git") {
			const sha = candidate.revision.commit;
			const git = (...args: string[]) => scope.git(cwd, root, ...args);
			await git("init", "-q", "--template=", `--object-format=${sha.length === 40 ? "sha1" : "sha256"}`);
			await git(
				"fetch",
				"--no-tags",
				"--no-recurse-submodules",
				"--no-auto-maintenance",
				"--depth=1",
				"--",
				this.source.git,
				sha,
			);
			const tree = await git("ls-tree", "-rz", sha);
			for (const item of tree.split("\0")) {
				if (!item) continue;
				const match = /^100(644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(item);
				if (!match) throw new Error(`Unsupported Git input (links/submodules): ${item.slice(0, 200)}`);
				inputs.push({ path: match[3]!, fingerprint: match[2] + (match[1] === "755" ? "+x100" : "") });
			}
			const conflict = conflicts(inputs);
			if (conflict) throw new Error(conflict);
			await git("checkout", "-q", "--detach", "--no-recurse-submodules", sha);
		} else if ("folders" in this.source) {
			const copied = new Set<string>();
			for (const f of candidate.files) {
				if (copied.has(f.path)) continue;
				const fp = await fingerprint(join(this.source.folders, f.owner), f.path, scope, join(cwd, f.path));
				if (fp !== f.fingerprint) throw new Error(`Source changed during copy: ${f.path}`);
				copied.add(f.path);
				inputs.push(f);
			}
			if ((await walk(cwd, scope)).length !== inputs.length) throw new Error("Materialized manifest mismatch");
		}
		const workspace = { root, cwd, candidate, inputs };
		await this.assertClean(workspace, scope);
		await this.ready(scope, candidate.revision);
		return workspace;
	}

	async assertClean(workspace: Workspace, scope: Scope) {
		const { cwd, root, candidate, inputs } = workspace;
		const revision = candidate.revision;
		await directory(root, scope);
		await directory(cwd, scope);
		let algorithm: string | undefined;
		if (revision.kind === "git") {
			await directory(join(cwd, ".git"), scope);
			const head = await scope.git(cwd, root, "rev-parse", "--verify", "HEAD^{commit}");
			if (head.trim() !== revision.commit) throw new Error("Candidate HEAD moved");
			algorithm = revision.commit.length === 40 ? "sha1" : "sha256";
		}
		for (const f of inputs) {
			if ((await fingerprint(cwd, f.path, scope, undefined, algorithm)) !== f.fingerprint)
				throw new Error(`Candidate input changed: ${f.path}`);
		}
	}

	async compareOutput(c: Candidate, output: { dir: string; copied: string[] }) {
		const scope = new Scope(10000);
		try {
			const copied = new Set(output.copied);
			for (const f of c.files) {
				const path = join(f.owner, f.path);
				if (!copied.has(path)) throw new Error(`Worker file not copied: ${path}`);
				await directory(dirname(output.dir), scope);
				if ((await fingerprint(output.dir, path, scope)) !== f.fingerprint) throw new Error(`Export differs: ${path}`);
			}
		} finally {
			scope.close();
		}
	}
}

export async function effectiveCwd(workspace: Workspace, relative: string, scope: Scope) {
	await directory(workspace.root, scope);
	const path = join(workspace.cwd, relative);
	await parents(workspace.cwd, `${relative}/.`, scope);
	const root = await scope.wait(realpath(workspace.cwd));
	const actual = await scope.wait(realpath(path));
	if (actual !== root && !actual.startsWith(`${root}/`)) throw new Error("cwd outside candidate");
	return actual;
}
