// 7a: the plan card shown before anything runs.

import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { requestReserve } from "../model-budget.ts";
import { estimateCost } from "../plan.ts";
import type { SwarmPolicy } from "../policy.ts";
import { type AcceptanceCriterion, fullModelId, isSpawnedRole, type PlanMember, type SwarmPlan } from "../types.ts";
import { cell, clip, type RenderKit, tokens, usd } from "./format.ts";
import { routeLabel } from "./model.ts";

/** The plan card's notice for a folder that is not in a git repository. */
export const NO_GIT_NOTICE = "No git repo: members work in their own subfolders";
/** The plan card's notice for a git repository with no commits yet. */
export const SNAPSHOT_NOTICE = "No commits yet: worktrees branch from a snapshot of your files";

export function workspaceLabel(m: PlanMember): string {
	switch (m.workspace.kind) {
		case "session":
			return "this session";
		case "worktree":
			return m.workspace.branch ?? "worktree";
		case "shared":
			return "shared checkout";
		case "folder":
			return "own subfolder";
		case "readonly":
			// Its own checkout, detached where the team branch starts: never the user's checkout.
			return "read-only checkout";
		default:
			return "rules · 0 tokens";
	}
}

export function memberCount(plan: SwarmPlan): string {
	const spawned = plan.members.filter(isSpawnedRole).length;
	const monitor = plan.members.some((m) => m.role === "monitor") ? " + monitor" : "";
	return `coordinator + ${spawned} members${monitor}`;
}

export const mergeLabel = (policy: SwarmPolicy): string =>
	policy.merge === "user"
		? "you merge verified branches; the coordinator proposes the merge"
		: "the coordinator merges verified branches after you approve";

export interface PlanCardOptions {
	expanded: boolean;
	started: boolean;
}

// Printable ASCII JSON keeps whitespace, escapes and argument boundaries visible even across wraps.
const literal = (value: unknown) =>
	JSON.stringify(value).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function criterionText(c: AcceptanceCriterion) {
	return [
		`${c.id} · @${c.owner} · ${c.mandatory ? "required" : "optional"} · ${c.expected}`,
		`Verify: ${c.verification.procedure}`,
		`Checks: ${c.verification.checkIds.join(", ")}`,
	];
}

export function criterionLines(plan: SwarmPlan, width: number): string[] {
	if (!plan.criteria)
		return plan.checks?.length
			? wrapTextWithAnsi("Unstructured: checks and standalone verifier judgment only.", width)
			: [];
	return ["Acceptance criteria · pending", ...plan.criteria.flatMap(criterionText)].flatMap((line) =>
		wrapTextWithAnsi(line, Math.max(1, width)),
	);
}

export function taskLines(plan: SwarmPlan, width: number): string[] {
	if (!plan.tasks?.length) return [];
	return [
		"Tasks · initial assignments reserve first claim; tracking does not gate finish",
		...(plan.scheduling ? ["Scheduled handoffs · automatic wakes and required reruns"] : []),
		"Tasks enable shared knowledge in knowledge.json. Contract changes notify affected owners.",
		...plan.tasks.flatMap((t) => [
			`${t.id} · ${t.owner ? `@${t.owner}` : "unassigned"} · ${t.description}`,
			...(t.dependsOn?.length ? [`${plan.scheduling ? "Hard" : "Depends on"}: ${t.dependsOn.join(", ")}`] : []),
			...(t.softDependsOn ?? []).flatMap((e) => [
				`Soft · ${e.id} mock`,
				e.contract,
				`Required rerun · ${e.checkIds.join(", ")}`,
			]),
			...(t.files?.length ? [`Files: ${literal(t.files)}`] : []),
			...(t.fileAccess ?? []).flatMap(({ path, mode }) => {
				const overlap =
					mode !== "read-only" &&
					plan.tasks!.some(
						(other) =>
							other !== t &&
							other.fileAccess?.some(
								(a) => a.path === path && a.mode !== "read-only" && (mode === "exclusive" || a.mode === "exclusive"),
							),
					);
				return [
					`Advisory ${literal(mode)} ${literal(path)}`,
					...(overlap ? ["Possible overlap with another task"] : []),
				];
			}),
			...(t.criteria?.length ? [`Criteria: ${t.criteria.join(", ")}`] : []),
		]),
	].flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)));
}

export function checkLines(plan: SwarmPlan, width: number): string[] {
	if (!plan.checks?.length) return [];
	const rows = [
		"WARNING: checks run project code, including workers' changes, with your OS privileges.",
		...(plan.corrections
			? [
					"Corrections may incur extra model cost. Per issue: up to 2 repair attempts, one diagnosis by a reviewer if available, then reassignment or approved escalation for the second attempt. Requires verifier closure.",
				]
			: []),
		...(plan.noGit ? [] : ["Checks require worktrees; shared checkout disabled."]),
		...plan.checks.flatMap((c) => [
			`check ${c.id} · required=${c.required} · ${c.result} · ${c.timeoutMs} ms`,
			`cwd=${literal(c.cwd)}`,
			...(c.setupArgv ? [`setupArgv=${literal(c.setupArgv)}`] : []),
			`argv=${literal(c.argv)}`,
		]),
	];
	return rows.flatMap((row) => row.match(new RegExp(`.{1,${Math.max(1, width)}}`, "g")) ?? []);
}

export function modelRows(plan: SwarmPlan, width: number): string[] {
	if (!plan.models) return [];
	const rows = Object.entries(plan.models).flatMap(([role, r]) => {
		const conditional = role === "workerEscalation";
		const count = plan.members.filter((m) => m.role === role).length;
		return [
			`${conditional ? "worker escalation (conditional)" : `${role} × ${count}`} · ${r.provider} / ${fullModelId(r)}`,
			`${r.route} · ${r.exposure} · ${r.contextWindow} context`,
			`${conditional ? "per worker" : "estimate"} ${r.priceKnown ? usd(estimateCost(r, conditional ? 1 : count)) : "unknown"} · request/retry reserve ${r.priceKnown ? usd(requestReserve(r)) : "unknown"}`,
		];
	});
	rows.push(
		"monitor · 0 model calls",
		`Roster estimate ${plan.estimatedCostUsd === undefined ? "unknown" : usd(plan.estimatedCostUsd)} · cap ${plan.budgetUsd === undefined ? "none" : usd(plan.budgetUsd)}`,
	);
	if (plan.budgetUsd !== undefined && plan.estimatedCostUsd !== undefined && plan.estimatedCostUsd > plan.budgetUsd)
		rows.push("Roster estimate exceeds the budget. The run may stop before verification.");
	return rows.flatMap((row) => wrapTextWithAnsi(row, Math.max(1, width)));
}
export function planLines(
	kit: RenderKit,
	plan: SwarmPlan,
	policy: SwarmPolicy,
	opts: PlanCardOptions,
	width: number,
): string[] {
	const t = kit.theme;
	const title =
		t.fg("toolTitle", t.bold("swarm_plan ")) + t.fg("accent", plan.id) + t.fg("muted", ` · ${memberCount(plan)}`);
	const worktrees = plan.members.filter((m) => m.workspace.kind === "worktree").length;
	if (opts.started && !opts.expanded) {
		return [
			clip(
				title +
					t.fg(
						"muted",
						` · ${fullModelId(plan.model)} · ${worktrees ? `${worktrees} worktrees` : plan.noGit ? "own subfolders, no git" : "shared checkout"}`,
					) +
					t.fg("dim", " (ctrl+o to expand)"),
				width,
			),
		];
	}
	const m = plan.model;
	const label = (s: string) => t.fg("muted", cell(s, 11));
	const narrow = width < 100;
	const lines = [title, ""];
	wrapTextWithAnsi(plan.goal, Math.max(20, width - 11)).forEach((g, i) => {
		lines.push((i === 0 ? label("goal") : " ".repeat(11)) + g);
	});
	if (plan.sizing) {
		const workers = plan.members.filter((pm) => pm.role === "worker").length;
		const review = plan.members.some((pm) => pm.role === "reviewer") ? " + 1 reviewer" : "";
		const turns = policy.maxActiveTurns;
		lines.push(
			...[
				`Recommended · ${workers} worker${workers === 1 ? "" : "s"} + 1 verifier${review}`,
				plan.sizing,
				`Up to ${turns} concurrent turn${turns === 1 ? "" : "s"} including your coordinator. Other turns queue.`,
			].flatMap((row) => wrapTextWithAnsi(row, Math.max(1, width))),
		);
	}
	if (plan.models) lines.push(...modelRows(plan, width));
	else
		lines.push(
			label("model") +
				fullModelId(m) +
				t.fg("muted", ` · ${routeLabel(m)} for every member and retry · ${tokens(m.contextWindow)} context`),
		);
	const shared = plan.members.some((x) => x.workspace.kind === "shared");
	lines.push(
		plan.noGit
			? label("workspace") + t.fg("warning", NO_GIT_NOTICE) + t.fg("muted", ` · board ${plan.boardPath}`)
			: label("workspace") +
					(shared ? "your checkout, shared by all workers" : "git worktree per member, your checkout untouched") +
					t.fg("muted", ` · board ${plan.boardPath}`),
	);
	if (plan.snapshot) lines.push(" ".repeat(11) + t.fg("warning", SNAPSHOT_NOTICE));
	if (!plan.noGit) lines.push(label("merge") + mergeLabel(policy));
	const cap = policy.budgetUsd ? ` · stops at ${usd(policy.budgetUsd)}` : "";
	// A local model has no per-token price, so there is no cost to estimate.
	if (!plan.models && plan.estimatedCostUsd !== undefined && (m.price.input > 0 || m.price.output > 0)) {
		lines.push(
			label("cost") +
				`about ${usd(plan.estimatedCostUsd)}` +
				t.fg("muted", ` at ${m.pin ?? "router"} rates ($${m.price.input} / $${m.price.output} per M in / out)${cap}`),
		);
	}
	lines.push("");
	const wsW = narrow ? 17 : 19;
	const idW = 14;
	lines.push(t.fg("dim", `${cell("member", idW) + cell("workspace", wsW)}brief`));
	// Briefs are user-editable and may span several lines: wrap each line into its own row,
	// because one render row must never contain a newline.
	const briefW = Math.max(10, width - idW - wsW);
	for (const pm of plan.members) {
		const rows = pm.brief
			.replace(/`/g, "")
			.split(/\r?\n/)
			.flatMap((l) => (l.trim() ? wrapTextWithAnsi(l, briefW) : [""]));
		rows.forEach((row, i) => {
			lines.push(
				i === 0
					? cell(t.fg("accent", `@${pm.id}`), idW) + t.fg("muted", cell(workspaceLabel(pm), wsW)) + row
					: " ".repeat(idW + wsW) + row,
			);
		});
	}
	const reviewer = plan.members.find((pm) => pm.role === "reviewer");
	const review = reviewer
		? wrapTextWithAnsi(
				`Independent reviewer @${reviewer.id} · approval required on the nominated delivery in addition to verification. Blocking findings require recheck; suggestions do not block.`,
				Math.max(1, width),
			)
		: [];
	return [
		...lines.map((l) => clip(l, width)),
		...review,
		...taskLines(plan, width),
		...criterionLines(plan, width),
		...checkLines(plan, width),
	];
}

export function startChoices(plan: SwarmPlan): string[] {
	const spawned = plan.members.filter(isSpawnedRole).length;
	const worktrees = plan.members.filter((m) => m.workspace.kind === "worktree").length;
	const shared = plan.members.some((m) => m.workspace.kind === "shared");
	return [
		`Start  · spawns ${spawned} Pi members (pi --mode rpc) on ${plan.models ? "approved role models" : fullModelId(plan.model)}${worktrees ? `, creates ${worktrees} worktrees` : ""}`,
		"Edit a brief",
		...(plan.models ? ["Inspect models"] : []),
		...(plan.criteria ? ["Edit a criterion"] : []),
		...(plan.tasks?.length ? ["Inspect tasks"] : []),
		...(plan.checks?.length ? ["Inspect approved commands"] : []),
		// Without git there are no worktrees to switch from; without a commit, no checkout to share.
		...(plan.noGit || plan.snapshot || plan.checks?.length
			? []
			: [shared ? "Use a git worktree per editing worker" : "Use one shared checkout instead of worktrees"]),
		"Cancel",
	];
}

/** Toggle editing workers between their own worktrees and one shared checkout. */
export function toggleWorkspaces(plan: SwarmPlan): SwarmPlan {
	if (plan.checks?.length) return plan;
	const shared = plan.members.some((m) => m.workspace.kind === "shared");
	return {
		...plan,
		members: plan.members.map((m) => {
			if (m.role !== "worker") return m;
			return shared
				? { ...m, workspace: { kind: "worktree" as const, branch: `swarm/${m.id}` } }
				: { ...m, workspace: { kind: "shared" as const } };
		}),
	};
}
