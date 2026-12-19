import { taskPath } from "../plan.ts";
import type { Candidate, CandidateProvider, ManifestEntry } from "./candidate.ts";
import { Scope } from "./executor.ts";
import type { Contribution } from "./tasks.ts";

/** A pointer never selects the delivery. Compare only with the provider's independently observed candidate. */
export async function taskContributions(
	provider: CandidateProvider,
	candidate: Candidate,
	actor: string,
	refs: string[],
	runDir: string,
	guard: () => void,
): Promise<Contribution[]> {
	const { revision, files } = candidate;
	const source = provider.source;
	if (revision.kind === "folder") {
		const paths = refs.map(taskPath);
		if (new Set(paths).size !== paths.length) throw new Error("Duplicate output path");
		return paths.map((value) => {
			if (!files.some((f) => f.owner === actor && f.path === value))
				throw new Error(`Not a manifest file in @${actor}'s worker folder: ${value}`);
			return { value, status: candidate.gaps.length ? "draft" : "delivered" };
		});
	}
	if (!("git" in source)) throw new Error("No Git delivery");
	const scope = new Scope(10000, guard);
	try {
		const result: Contribution[] = [];
		for (const value of refs) {
			if (
				!/^[0-9a-f]+$/.test(value) ||
				value.length !== revision.commit.length ||
				(await scope.git(source.git, runDir, "cat-file", "-t", value)).trim() !== "commit"
			)
				throw new Error("Cite exact full commit object IDs");
			// A nonempty set difference means this object has not landed on the team ref.
			const draft = await scope.git(source.git, runDir, "rev-list", "-1", value, "--not", revision.commit, "--");
			result.push({ value, status: draft.trim() ? "draft" : "delivered" });
		}
		return result;
	} finally {
		scope.close();
		if (scope.unsafe) provider.unsafe = true;
	}
}

export type InputRef = { commit: string } | ManifestEntry;

/** Validate pinned pointers, independent of the global proof or completeness of other folders. */
export async function validateTaskInputs(
	provider: CandidateProvider,
	candidate: Candidate,
	inputs: readonly InputRef[],
	runDir: string,
	scope: Scope,
) {
	const source = provider.source;
	for (const ref of inputs) {
		if ("commit" in ref && "git" in source && candidate.revision.kind === "git") {
			const git = (...args: string[]) => scope.git(source.git, runDir, "merge-base", ...args);
			if (
				ref.commit !== source.base &&
				(await git(source.base, ref.commit)).trim() === source.base &&
				(await git(ref.commit, candidate.revision.commit)).trim() === ref.commit
			)
				continue;
		} else if (
			"path" in ref &&
			candidate.revision.kind === "folder" &&
			!candidate.gaps.some((g) => g.id === "conflict") &&
			candidate.files.some((f) => f.owner === ref.owner && f.path === ref.path && f.fingerprint === ref.fingerprint)
		)
			continue;
		throw new Error("Missing, changed, conflicting or unlanded input. Submit a fresh handoff");
	}
}
export async function submissionInputs(
	provider: CandidateProvider,
	candidate: Candidate,
	actor: string,
	contributions: Contribution[],
	runDir: string,
	guard: () => void,
) {
	const inputs = contributions.map(({ value }) =>
		candidate.revision.kind === "git"
			? { commit: value }
			: candidate.files.find((f) => f.owner === actor && f.path === value)!,
	);
	const scope = new Scope(10000, guard);
	try {
		await validateTaskInputs(provider, candidate, inputs, runDir, scope);
		return inputs;
	} finally {
		scope.close();
		if (scope.unsafe) provider.unsafe = true;
	}
}
