import { taskPath } from "../plan.ts";
import type { Candidate, CandidateProvider } from "./candidate.ts";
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
