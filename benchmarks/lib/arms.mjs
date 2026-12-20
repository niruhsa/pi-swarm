export const reviewed = (arm) => arm === "review" || arm === "combined";
export function publicBundle(task, arm) {
	const goal = [
		task.goal,
		...task.criteria.map((c) => `${c.id} ${c.expected} Verify by following this procedure. ${c.procedure}`),
		`Edit only ${[...new Set(task.tasks.flatMap((t) => t.files))].join(", ")}.`,
		`Public commands are ${task.checks.map((c) => c.argv.join(" ")).join(" and ")}.`,
		"Commit all changes. If user input is required, end your response with NEEDS_INPUT followed by a space and the key.",
	].join(" ");
	if (arm === "single")
		return { prompt: `${goal} Work alone. End the final response with a separate line COMPLETE or BLOCKED.` };
	const review = reviewed(arm);
	const mapping = ["combined", "evidence"].includes(arm) ? "evidence" : "baseline";
	const criteria = task.criteria.map(({ id, owner, expected, mandatory, procedure, ...checks }) => ({
		id,
		owner,
		expected,
		mandatory,
		verification: { procedure, checkIds: checks[mapping] },
	}));
	const members = task.workers.map((w) => ({
		...w,
		role: "worker",
		workspace: "worktree",
		brief:
			w.brief +
			" Claim and start your task, land your commits and submit full contribution SHAs before integrated verification. Notify @coordinator and @verifier.",
	}));
	members.push({
		id: "verifier",
		role: "verifier",
		workspace: "readonly",
		brief:
			"Wait for landed submissions. Run approved checks on integrated work, cite current passing attempts and judge coverage for every criterion. Report gaps to @coordinator.",
	});
	if (review)
		members.push({
			id: "reviewer",
			role: "reviewer",
			workspace: "readonly",
			brief:
				"Review nominated integrated work independently. Require rechecks and disposition of every open blocker before approval.",
		});
	return {
		plan: {
			id: task.id,
			goal:
				goal +
				" No scope changes, waivers or escalation." +
				(review
					? " Use swarm_review_candidate to nominate integrated work and nominate again after changes. Require independent approval and disposition of open blockers."
					: ""),
			members,
			criteria,
			tasks: task.tasks,
			checks: task.checks
				.filter((c) => criteria.some((k) => k.verification.checkIds.includes(c.id)))
				.map((c) => ({ ...c, required: true })),
			scheduling: false,
			corrections: false,
		},
	};
}
