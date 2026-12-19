// Size only new proposals, before routing, pricing and approval. Never resize a running or saved swarm.
import { parseMentions, remapMentions } from "./board/mentions.ts";
import {
	automaticWorkerLimit,
	buildPlan,
	estimateCost,
	MAX_WORKERS,
	type PlanInput,
	preflight,
	printable,
	slug,
	taskPath,
} from "./plan.ts";
import type { HostedModel, PlanMember, SwarmPlan, TaskDefinition } from "./types.ts";

interface Stream {
	member: PlanMember;
	outputs: Set<string>;
	tasks: TaskDefinition[];
}

// The validated graph is acyclic. Only hard edges prevent overlap: mock consumers can start immediately.
function prerequisites(tasks: readonly TaskDefinition[]) {
	const byId = new Map(tasks.map((t) => [t.id, t]));
	return new Map(
		tasks.map((t) => {
			const before = new Set(t.dependsOn);
			for (const id of before) for (const dep of byId.get(id)!.dependsOn ?? []) before.add(dep);
			return [t.id, before];
		}),
	);
}

// One new stream can join several previously separate groups through different outputs.
function groupOutputs(streams: Stream[]) {
	const groups: Stream[][] = [];
	for (const stream of streams) {
		const paths = [...stream.outputs];
		const [first, ...rest] = groups.filter((group) => group.some((s) => paths.some((path) => s.outputs.has(path))));
		if (!first) {
			groups.push([stream]);
			continue;
		}
		for (const other of rest) {
			first.push(...other);
			groups.splice(groups.indexOf(other), 1);
		}
		first.push(stream);
	}
	return groups;
}

function groupWorkers(groups: Stream[][], plan: SwarmPlan, limit: number, reasons: Set<string>) {
	// Reuse an owner only if every pair of tasks across the groups is ordered.
	const before = prerequisites(plan.tasks ?? []);
	const serial = (a: Stream, b: Stream) =>
		a.tasks.length > 0 &&
		b.tasks.length > 0 &&
		a.tasks.every((x) => b.tasks.every((y) => before.get(x.id)!.has(y.id) || before.get(y.id)!.has(x.id)));
	const kind = (g: Stream[]) => g[0]!.member.workspace.kind;
	const teams: Stream[][] = [];
	for (const group of groups) {
		if (group.some((s) => s.member.workspace.kind !== kind(group)))
			throw new Error("Workers writing the same output need the same workspace kind");
		const team = teams.find((g) => kind(g) === kind(group) && g.every((a) => group.every((b) => serial(a, b))));
		if (team) {
			team.push(...group);
			reasons.add("Combined work ordered by hard dependencies.");
		} else teams.push(group);
	}

	// Fold excess briefs into the lightest compatible earlier assignment. Never change workspace permissions.
	for (let i = teams.length - 1; teams.length > limit && i > 0; i--) {
		const group = teams[i]!;
		const target = teams
			.slice(0, i)
			.filter((g) => kind(g) === kind(group))
			.sort((a, b) => a.length - b.length)[0];
		if (!target) continue;
		target.push(...group);
		teams.splice(i, 1);
		reasons.add(`Grouped work to limit coordination to ${limit} workers.`);
	}
	if (teams.length > limit) throw new Error("Cannot combine workers across different workspace kinds");
	return teams;
}

function workstreams(input: PlanInput, plan: SwarmPlan): Stream[] {
	const outputs = new Map(
		input.members.map((m) => {
			if (
				m.outputs !== undefined &&
				(m.role !== "worker" || !Array.isArray(m.outputs) || !m.outputs.length || m.outputs.length > 32)
			)
				throw new Error("Only workers can declare 1–32 outputs");
			return [slug(m.id), new Set(m.outputs?.map(taskPath))];
		}),
	);
	return plan.members
		.filter((m) => m.role === "worker")
		.map((member) => {
			const tasks = plan.tasks?.filter((t) => t.owner === member.id) ?? [];
			const paths = outputs.get(member.id)!;
			for (const t of tasks)
				for (const file of t.fileAccess ?? [])
					if (file.mode === "exclusive" || (plan.noGit && file.mode === "shared")) paths.add(file.path);
			return { member, tasks, outputs: paths };
		});
}

export function buildLivePlan(
	input: PlanInput,
	model: HostedModel,
	opts: { git?: boolean; snapshot?: boolean; maxActiveTurns: number },
): SwarmPlan {
	// Validate all original references before consolidating instructions or owners.
	const plan = buildPlan(input, model, opts);
	if (plan.members.filter((m) => m.role === "verifier").length !== 1)
		throw new Error("A new swarm needs exactly one verifier");
	const { requestedWorkers, sizingReason } = input;
	if (sizingReason !== undefined && !printable(sizingReason, 240))
		throw new Error("sizingReason must be 1–240 printable characters");

	const streams = workstreams(input, plan);
	const groups = groupOutputs(streams);
	const overlap = groups.length < streams.length;
	const reasons = new Set<string>();
	if (sizingReason) reasons.add(sizingReason.trim());
	if (requestedWorkers !== undefined) {
		if (requestedWorkers !== streams.length || requestedWorkers > MAX_WORKERS)
			throw new Error(`requestedWorkers must match the proposal and be between 1 and ${MAX_WORKERS}`);
		reasons.add("Kept the requested worker split.");
		if (overlap) reasons.add("Workers target the same output. Check ownership before starting.");
		return { ...plan, sizing: [...reasons].join(" ") };
	}

	if (overlap) reasons.add("Kept edits to the same output together.");
	const teams = groupWorkers(groups, plan, automaticWorkerLimit(opts.maxActiveTurns), reasons);
	if (!reasons.size)
		reasons.add(
			streams.length === 1
				? "One workstream needs no worker handoff."
				: "Separate assignments can overlap without a known output conflict.",
		);
	const sizing = [...reasons].join(" ");
	if (teams.length === streams.length) return { ...plan, sizing };

	return combineBriefs(plan, teams, sizing);
}

function combineBriefs(plan: SwarmPlan, teams: Stream[][], sizing: string): SwarmPlan {
	const owners = new Map<string, string>();
	const briefs = new Map<string, string>();
	for (const group of teams) {
		const id = group[0]!.member.id;
		if (group.length === 1) continue;
		for (const s of group.slice(1)) owners.set(s.member.id, id);
		const brief = group.map((s) => s.member.brief).join("\n");
		const ids = group.map((s) => s.member.id);
		const internal = parseMentions(brief, ids).length > 0;
		briefs.set(id, internal ? `Handle handoffs to yourself locally.\n${brief}` : brief);
	}
	const owner = (id: string) => owners.get(id) ?? id;
	const members = plan.members
		.filter((m) => !owners.has(m.id))
		.map((m) => ({
			...m,
			brief: remapMentions(briefs.get(m.id) ?? m.brief, owners),
		}));
	return preflight(
		{
			...plan,
			sizing,
			members,
			estimatedCostUsd: estimateCost(plan.model, members.filter((m) => m.role !== "monitor").length),
			...(plan.tasks ? { tasks: plan.tasks.map((t) => (t.owner ? { ...t, owner: owner(t.owner) } : t)) } : {}),
			...(plan.criteria ? { criteria: plan.criteria.map((c) => ({ ...c, owner: owner(c.owner) })) } : {}),
		},
		false,
	);
}
