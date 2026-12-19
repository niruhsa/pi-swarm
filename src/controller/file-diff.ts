import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { taskPath } from "../plan.ts";
import type { ManifestEntry } from "./candidate.ts";

const run = promisify(execFile);
const options = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--name-only", "-z"];
function gitReader(cwd: string) {
	const deadline = performance.now() + 2000;
	return async (...args: string[]) => {
		const timeout = Math.floor(deadline - performance.now());
		if (timeout <= 0) throw new Error("Git preview timed out");
		const { stdout } = await run("git", args, {
			cwd,
			encoding: "buffer",
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
		});
		return stdout;
	};
}
// Never normalize a Git filename into a different declaration (notably a literal backslash).
function exact(path: string) {
	try {
		if (taskPath(path) === path) return path;
	} catch {}
	throw new Error("Unrepresentable file path in preview");
}
function names(bytes: Buffer) {
	if (!bytes.length) return [];
	if (bytes.at(-1) !== 0) throw new Error("Incomplete Git path list");
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
		.decode(bytes.subarray(0, -1))
		.split("\0")
		.map(exact);
}
export async function gitChanges(cwd: string, team: string) {
	const git = gitReader(cwd);
	const refs = async () => {
		const [base, head] = (await git("rev-parse", `refs/heads/${team}^{commit}`, "HEAD^{commit}"))
			.toString("ascii")
			.split("\n");
		if (!base || !head || ![base, head].every((ref) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref)))
			throw new Error("Missing preview commit");
		return { base, head };
	};
	const { base, head } = await refs();
	await git("merge-base", "--is-ancestor", base, head);
	const paths = names(await git("diff", ...options, base, head, "--"));
	const latest = await refs();
	if (base !== latest.base || head !== latest.head) throw new Error("Git tips changed during preview");
	return { base, head, paths };
}

// Only full, already validated and landed contributions reach this reader.
export async function reportedChanges(cwd: string, commits: string[]) {
	const git = gitReader(cwd);
	const paths = new Set<string>();
	for (const id of commits) {
		if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) throw new Error("Expected full commit");
		const output = await git(
			"diff-tree",
			"--root",
			"--no-commit-id",
			"--diff-merges=first-parent",
			"-r",
			...options,
			id,
			"--",
		);
		for (const path of names(output)) paths.add(path);
	}
	return [...paths];
}

export function folderChanges(actor: string, previous: readonly ManifestEntry[], next: readonly ManifestEntry[]) {
	const own = (entries: readonly ManifestEntry[]) =>
		new Map(entries.filter((e) => e.owner === actor).map((e) => [e.path, e.fingerprint]));
	const before = own(previous),
		after = own(next);
	return [...new Set([...before.keys(), ...after.keys()])]
		.filter((path) => before.get(path) !== after.get(path))
		.map(exact);
}
