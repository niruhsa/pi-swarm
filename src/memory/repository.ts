import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { repoRoot } from "../controller/git.ts";
import { inside } from "../paths.ts";
import { projectRoot, projectSwarmMd } from "../prompts.ts";
import {
	type Anchor,
	anchorDigest,
	type Entry,
	factKey,
	hash,
	type Proposal,
	parseStore,
	type Reference,
	safePath,
	screenProposal,
	type VerifiedProposal,
} from "./schema.ts";

export type Project = { root: string; cwd: string; launchPath: string; git: boolean; identity: string; launch: string };
export type Delivery = { runId: string; copied: string[] };
export type Reason = "unsafe" | "unavailable" | "pending-merge" | "stale" | "conflict";
export type Result = { ok: true; value: VerifiedProposal } | { ok: false; reason: Reason };
export const identity = (s: Stats) => [s.dev, s.ino].join("/");
const unavailable = () => new Error("unavailable");
const sizeLimit = 256 * 1024;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const run = promisify(execFile);
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function dirId(path: string) {
	const s = stat(path);
	if (!s?.isDirectory() || realpathSync(path) !== path) throw unavailable();
	return identity(s);
}
export async function resolveProject(cwd: string): Promise<Project> {
	const launchPath = resolve(cwd);
	cwd = realpathSync(launchPath);
	if (/(?:^|\/)(?:\.pi\/swarms|swarm-output)(?:\/|$)/i.test(cwd)) throw unavailable();
	const root = realpathSync(projectRoot(cwd));
	const marker = stat(join(root, ".git"));
	for (let d = cwd; ; d = dirname(d)) {
		if (stat(join(d, ".git"))?.isSymbolicLink()) throw unavailable();
		if ((d === root && marker) || dirname(d) === d) break;
	}
	if (!inside(root, cwd) || (marker && (await repoRoot(cwd)) !== root)) throw unavailable();
	const project = { root, cwd, launchPath, git: !!marker, identity: dirId(root), launch: dirId(cwd) };
	if (marker && (await git(project, ["rev-parse", "--show-toplevel"])).trim() !== root) throw unavailable();
	return project;
}
export function assertProject(p: Project) {
	if (
		realpathSync(p.launchPath) !== p.cwd ||
		stat(join(p.root, ".git"))?.isSymbolicLink() ||
		dirId(p.root) !== p.identity ||
		dirId(p.cwd) !== p.launch ||
		projectRoot(p.cwd) !== p.root ||
		!!stat(join(p.root, ".git")) !== p.git
	)
		throw unavailable();
}

// This lower-level walk also serves the fixed internal .pi paths. Public citations
// go through safePath first. A missing component is distinct from an unsafe one.
export function inspect(root: string, path: string): Stats | undefined {
	if (!path || path.includes("\\") || path.includes(":") || !inside(root, join(root, path))) throw unavailable();
	const parts = path.split("/");
	if (parts.some((part) => !part || part === "." || part === "..")) throw unavailable();
	let current = root;
	let s: Stats | undefined;
	for (const part of parts) {
		current = join(current, part);
		s = stat(current);
		if (!s) return;
		if (s.isSymbolicLink() || realpathSync(current) !== current || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1)))
			throw unavailable();
	}
	return s;
}
function unchanged(a: Stats, b: Stats) {
	return (
		identity(a) === identity(b) &&
		a.size === b.size &&
		a.ctimeMs === b.ctimeMs &&
		a.mtimeMs === b.mtimeMs &&
		a.mode === b.mode
	);
}
export function readContained(root: string, path: string, max = sizeLimit) {
	const before = inspect(root, path);
	if (!before) return;
	if (!before.isFile() || before.size > max || !constants.O_NOFOLLOW) throw unavailable();
	const fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!unchanged(before, fstatSync(fd))) throw unavailable();
		const data = Buffer.alloc(before.size + 1);
		let n = 0;
		while (n < data.length) {
			const count = readSync(fd, data, n, data.length - n, null);
			if (!count) break;
			n += count;
		}
		const after = inspect(root, path);
		if (!after || n !== before.size || !unchanged(before, after) || !unchanged(before, fstatSync(fd)))
			throw unavailable();
		const bytes = data.subarray(0, n);
		if (bytes.includes(0)) throw unavailable();
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		return { bytes, text, mode: before.mode, identity: identity(before) };
	} finally {
		closeSync(fd);
	}
}

async function git(p: Project, args: string[], signal?: AbortSignal) {
	signal?.throwIfAborted();
	const { stdout } = await run(
		"git",
		[
			"--literal-pathspecs",
			"--no-replace-objects",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			cwd: p.root,
			timeout: 1500,
			signal,
			maxBuffer: 256 * 1024,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				LC_ALL: "C",
				GIT_NO_LAZY_FETCH: "1",
				GIT_OPTIONAL_LOCKS: "0",
				GIT_ALLOW_PROTOCOL: "",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
		},
	);
	return stdout;
}
async function head(p: Project, signal?: AbortSignal) {
	if (!p.git) return;
	try {
		const current = (await git(p, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal)).trim();
		if (!oid.test(current)) throw unavailable();
		return current;
	} catch (err) {
		if ((err as { code?: number }).code !== 1) throw unavailable();
		const ref = (await git(p, ["symbolic-ref", "-q", "HEAD"], signal)).trim();
		if (!ref.startsWith("refs/heads/") || (await git(p, ["for-each-ref", "--count=1", ref], signal)))
			throw unavailable();
	}
}
export async function assertUntracked(p: Project, signal?: AbortSignal) {
	assertProject(p);
	if (!p.git) return;
	const path = ".pi/swarm-memory";
	const [index, commit] = await Promise.all([git(p, ["ls-files", "-z", "--", path], signal), head(p, signal)]);
	if (index || (commit && (await git(p, ["ls-tree", "-z", commit, "--", path], signal)))) throw unavailable();
}

function commandTarget(p: Project, row: Proposal) {
	if (row.kind !== "test-command") return row.anchors;
	const { cwd, argv } = row.fact;
	const prefix = cwd === "." ? "" : `${cwd}/`;
	if (argv[0] === "npm") return [{ path: `${prefix}package.json` }];
	const files: string[] = [];
	let count = 0;
	for (const dir of [prefix, `${prefix}test/`]) {
		if (dir && !inspect(p.root, dir.slice(0, -1))?.isDirectory()) continue;
		const folder = opendirSync(join(p.root, dir));
		try {
			for (let f = folder.readSync(); f; f = folder.readSync()) {
				if (++count > 128) throw unavailable();
				if (f.isFile() && /\.test\.(?:js|mjs|cjs)$/.test(f.name) && safePath(dir + f.name)) files.push(dir + f.name);
			}
		} finally {
			folder.closeSync();
		}
	}
	const path = files.sort()[0];
	if (!path) throw unavailable();
	return [{ path }];
}

export function conflicts(row: Proposal | VerifiedProposal, text: string) {
	if (
		/\b(?:no|never|disable|forbid|ignore|without|do not|don.t|avoid|skip|disallow)\b.{0,50}\bmemor(?:y|ies)\b|\bmemory\b.{0,30}\b(?:off|disabled|forbidden|prohibited|banned|not allowed)\b/i.test(
			text,
		)
	)
		return true;
	const tests = row.kind === "test-command" || (typeof row.fact === "string" && /\btests?\b/i.test(row.fact));
	const words = typeof row.fact === "string" ? (row.fact.toLowerCase().match(/[a-z0-9_-]{4,}/g) ?? []) : [];
	for (const line of text.toLowerCase().split(/\r?\n/)) {
		if (tests && /\b(?:pnpm|yarn|bun|deno)\b/.test(line) && /\btests?(?:ing)?\b/.test(line)) return true;
		if (
			!/\b(?:never|avoid|only|must|use|require[sd]?|instead|not|without|always|prohibit|forbid|ignore|no|skip)\b/.test(
				line,
			)
		)
			continue;
		if (
			row.anchors.some((a) => line.includes(a.path.toLowerCase())) ||
			(tests && /\btests?(?:ing)?\b/.test(line)) ||
			words.some((w) => line.includes(w))
		)
			return true;
	}
	return false;
}
function guidance(p: Project, refs: Reference[], cache: Map<string, string | undefined>) {
	const dirs = new Set<string>();
	for (const dir of [p.cwd, ...refs.map((r) => dirname(join(p.root, r.path)))]) {
		for (let d = dir; ; d = dirname(d)) {
			if (!inside(p.root, d) || dirs.size > 64) throw unavailable();
			dirs.add(d);
			if (d === p.root) break;
		}
	}
	const sources = projectSwarmMd(p.cwd).map((f) => resolve(f));
	const mandatory = sources.length;
	if (!process.env.PI_SWARM_MD) {
		// existsSync alone would silently skip a dangling higher-priority override.
		if (!inspect(p.root, ".pi/SWARM.md")) inspect(p.root, "SWARM.md");
	}
	for (const dir of [...dirs].sort())
		for (const name of ["AGENTS.override", "AGENTS", "CLAUDE"])
			for (const ext of ["md", "MD"]) sources.push(join(dir, `${name}.${ext}`));
	sources.push(join(p.cwd, ".pi/swarm.json"));
	if (sources.length > 400) throw unavailable();
	const parts: string[] = [];
	let length = 0;
	const fingerprints = sources.map((file, index) => {
		const path = relative(p.root, file).split(sep).join("/");
		if (!cache.has(path)) cache.set(path, readContained(p.root, path)?.text);
		const text = cache.get(path);
		if (index < mandatory && text === undefined) throw unavailable();
		if (text !== undefined) {
			length += text.length;
			if (length > 1024 * 1024) throw unavailable();
			parts.push(text);
		}
		return [path, text === undefined ? null : hash(text)];
	});
	return { digest: hash(JSON.stringify(fingerprints)), text: parts.join("\n") };
}

function isEntry(row: Entry | Proposal): row is Entry {
	return "id" in row;
}
type File = NonNullable<ReturnType<typeof readContained>>;
function snapshot(p: Project, refs: Reference[]) {
	return refs.map((ref) => {
		if (!safePath(ref.path)) throw unavailable();
		const file = readContained(p.root, ref.path);
		if (!file) throw unavailable();
		const lines = file.text.split("\n");
		if (ref.line && ref.line > lines.length - Number(!lines.at(-1))) throw unavailable();
		const anchor: Anchor = { ...ref, digest: hash(file.bytes), executable: file.mode & 0o111 };
		return { file, anchor };
	});
}
function matchesGit(rows: string, path: string, file: File, commit: string, index = false) {
	const blob = createHash(commit.length === 40 ? "sha1" : "sha256")
		.update(`blob ${file.bytes.length}\0`)
		.update(file.bytes)
		.digest("hex");
	const mode = file.mode & 0o100 ? "100755" : "100644";
	return rows.split("\0").includes(`${mode} ${index ? `${blob} 0` : `blob ${blob}`}\t${path}`);
}
function exported(p: Project, row: Proposal, anchors: Anchor[], delivery?: Delivery) {
	if (!delivery || hash(delivery.runId) !== row.source.digest || !validRun(delivery.runId)) return false;
	return anchors.every((a) => {
		const matches = delivery.copied.filter(
			(name) => /^[a-z0-9][a-z0-9-]{0,31}\//.test(name) && name.slice(name.indexOf("/") + 1) === a.path,
		);
		if (matches.length !== 1) return false;
		const file = readContained(p.cwd, `swarm-output/${delivery.runId}/${matches[0]}`);
		return file && hash(file.bytes) === a.digest && (file.mode & 0o111) === a.executable;
	});
}
export function validRun(id: string) {
	return (
		typeof id === "string" &&
		/^[a-z0-9][a-z0-9-]{0,31}-\d{8}-\d{6}-[a-f0-9]{4}$/.test(id) &&
		!id.slice(0, -21).includes("--")
	);
}

// One index and tree lookup per selection. Only promotion consults historical objects.
export async function verifyBatch(
	p: Project,
	rows: readonly (Entry | Proposal)[],
	signal?: AbortSignal,
	priority = "",
	delivery?: Delivery,
): Promise<Result[]> {
	const failed = (reason: Reason): Result => ({ ok: false, reason });
	try {
		assertProject(p);
		const commit = await head(p, signal);
		const paths = new Set<string>();
		const pending = rows.map((input) => {
			const stored = "id" in input;
			const row = stored
				? parseStore({ schemaVersion: 1, generation: 1, entries: [input] })?.entries[0]
				: screenProposal(input);
			if (!row || row.kind === "unclassified") return undefined;
			try {
				const refs = "id" in row ? row.anchors : commandTarget(p, row);
				for (const r of refs) paths.add(r.path);
				return { row, refs };
			} catch {
				return undefined;
			}
		});
		const args = ["--", ...paths];
		const [tree, index] =
			commit && paths.size
				? await Promise.all([
						git(p, ["ls-tree", "-z", commit, ...args], signal),
						git(p, ["ls-files", "--stage", "-z", ...args], signal),
					])
				: ["", ""];
		const cache = new Map<string, string | undefined>();
		const results: Result[] = [];
		for (const item of pending) {
			signal?.throwIfAborted();
			if (!item) {
				results.push(failed("unsafe"));
				continue;
			}
			const { row, refs } = item;
			if (row.kind === "unclassified") {
				results.push(failed("unsafe"));
				continue;
			}
			const stored = "id" in row;
			const rev = row.sourceRevision;
			const source = !stored && (rev.kind === "git" || rev.kind === "branch") ? rev.commit : undefined;
			try {
				const original = source
					? source === commit
						? tree
						: p.git
							? await git(p, ["ls-tree", "-z", source, "--", ...refs.map((r) => r.path)], signal)
							: ""
					: "";
				const files = snapshot(p, refs),
					anchors = files.map((f) => f.anchor);
				if (source && !files.every(({ file, anchor: a }) => matchesGit(original, a.path, file, source))) {
					results.push(failed("pending-merge"));
					continue;
				}
				if (
					commit &&
					!files.every(
						({ file, anchor: a }) =>
							matchesGit(tree, a.path, file, commit) && matchesGit(index, a.path, file, commit, true),
					)
				) {
					results.push(failed("stale"));
					continue;
				}
				if (!stored && rev.kind === "folder" && !exported(p, row, anchors, delivery)) {
					results.push(failed("unavailable"));
					continue;
				}
				if (row.kind === "test-command" && row.fact.argv[0] === "npm") {
					const script = JSON.parse(files[0]!.file.text)?.scripts?.[row.fact.argv.at(-1)!];
					if (typeof script !== "string" || !script.trim()) throw unavailable();
				}
				const instructions = guidance(p, refs, cache);
				if (conflicts(row, `${instructions.text}\n${priority}`)) {
					results.push(failed("conflict"));
					continue;
				}
				const digest = anchorDigest(anchors);
				const lastVerifiedRevision: Entry["lastVerifiedRevision"] = commit
					? { kind: "git", commit, digest }
					: { kind: "files", digest };
				if (isEntry(row)) {
					const last = row.lastVerifiedRevision;
					if (
						row.instructionsDigest !== instructions.digest ||
						last.digest !== digest ||
						((row.kind === "known-issue" || row.kind === "strategy") &&
							(last.kind !== lastVerifiedRevision.kind || (last.kind === "git" && last.commit !== commit)))
					) {
						results.push(failed("stale"));
						continue;
					}
					results.push({ ok: true, value: row });
				} else {
					results.push({
						ok: true,
						value: {
							...row,
							kind: row.kind,
							id: factKey(row.kind, row.fact, anchors),
							anchors,
							instructionsDigest: instructions.digest,
							lastVerifiedRevision,
						},
					});
				}
			} catch {
				results.push(failed(source ? "pending-merge" : "unavailable"));
			}
		}
		assertProject(p);
		signal?.throwIfAborted();
		return results;
	} catch {
		return rows.map(() => failed("unavailable"));
	}
}
export async function verify(p: Project, row: Proposal | Entry, delivery?: Delivery): Promise<Result> {
	return (await verifyBatch(p, [row], undefined, "", delivery))[0]!;
}
