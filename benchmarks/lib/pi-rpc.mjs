import { isDeepStrictEqual } from "node:util";
import { route } from "./sandbox.mjs";
import { requireThat } from "./spec.mjs";

const usd = (n) => `$${n === 0 ? "0" : n.toFixed(n < 0.01 ? 4 : n < 1 ? 3 : 2)}`;
const compact = (s) => s.replace(/\s+/g, " ").trim();
function roster(plan) {
	return [
		{
			id: "coordinator",
			role: "coordinator",
			workspace: "session",
			brief: "Coordinates delivery, uses controller completion and reports remaining gaps.",
		},
		...plan.members,
		{
			id: "monitor",
			role: "monitor",
			workspace: "none",
			brief: "Rule-based checks for stalls and missed wakes; no model calls.",
		},
	];
}
const roles = (plan) => [
	...new Set(
		roster(plan)
			.map((m) => m.role)
			.filter((r) => r !== "monitor"),
	),
];
const estimate = (p, count) => (count * (60000 * p.prices.input + 8000 * p.prices.output)) / 1e6;
const reserve = (p) => (20000 * p.prices.input + 2000 * p.prices.output) / 1e6;
const workers = (plan) => plan.members.filter((m) => m.role === "worker").length;
export function card({ plan, profile: p, limits, url = route }) {
	const members = roster(plan);
	const lines = [`swarm_plan ${plan.id} · coordinator + ${plan.members.length} members + monitor`, `goal ${plan.goal}`];
	let cost = 0;
	for (const role of roles(plan)) {
		const count = members.filter((m) => m.role === role).length;
		cost += estimate(p, count);
		lines.push(
			`${role} × ${count} · ${p.provider} / ${p.id}`,
			`${url} · local · ${p.context} context`,
			`estimate ${usd(estimate(p, count))} · request/retry reserve ${usd(reserve(p))}`,
		);
	}
	lines.push("monitor · 0 model calls", `Roster estimate ${usd(cost)} · cap ${usd(limits.usd)}`);
	if (cost > limits.usd) lines.push("Roster estimate exceeds the budget. The run may stop before verification.");
	lines.push(
		`workspace git worktree per member, your checkout untouched · board .pi/swarms/${plan.id}-…/`,
		"merge you merge verified branches; the coordinator proposes the merge",
		"member workspace brief",
	);
	const labels = { session: "this session", readonly: "read-only checkout", none: "rules · 0 tokens" };
	for (const m of members) lines.push(`@${m.id} ${labels[m.workspace] ?? `swarm/${m.id}`} ${m.brief}`);
	if (roles(plan).includes("reviewer"))
		lines.push(
			"Independent reviewer @reviewer · approval required on the nominated delivery in addition to verification. Blocking findings require recheck; suggestions do not block.",
		);
	lines.push(
		"Tasks · initial assignments reserve first claim; tracking does not gate finish",
		"Tasks enable shared knowledge in knowledge.json. Contract changes notify affected owners.",
	);
	for (const t of plan.tasks)
		lines.push(
			`${t.id} · @${t.owner} · ${t.description}`,
			`Files: ${JSON.stringify(t.files)}`,
			`Criteria: ${t.criteria.join(", ")}`,
		);
	lines.push("Acceptance criteria · pending");
	for (const c of plan.criteria)
		lines.push(
			`${c.id} · @${c.owner} · ${c.mandatory ? "required" : "optional"} · ${c.expected}`,
			`Verify: ${c.verification.procedure}`,
			`Checks: ${c.verification.checkIds.join(", ")}`,
		);
	lines.push(
		"WARNING: checks run project code, including workers' changes, with your OS privileges.",
		"Checks require worktrees; shared checkout disabled.",
	);
	for (const c of plan.checks)
		lines.push(
			`check ${c.id} · required=true · ${c.result} · ${c.timeoutMs} ms`,
			`cwd=${JSON.stringify(c.cwd)}`,
			`argv=${JSON.stringify(c.argv)}`,
		);
	lines.push(`Start swarm ${plan.id}?`);
	return lines.join("\n");
}
export function startOption(plan) {
	return `Start  · spawns ${plan.members.length} Pi members (pi --mode rpc) on approved role models, creates ${workers(plan)} worktrees`;
}
export function approval(bundle) {
	const seen = new Set();
	return (req) => {
		requireThat(req.id && !seen.has(req.id) && seen.size === 0 && bundle.plan, "stale or unexpected permission");
		seen.add(req.id);
		const value = startOption(bundle.plan);
		// Pi sees only our loopback route. An external consent request implies route drift.
		requireThat(
			req.method === "select" &&
				compact(req.title) === compact(card(bundle)) &&
				req.options.filter((s) => s.startsWith("Start")).length === 1 &&
				req.options.includes(value),
			"unapproved card or destination",
		);
		return { type: "extension_ui_response", id: req.id, value };
	};
}
export function effective(actual, { plan, profile: p, base, limits, url = route }) {
	requireThat(
		actual?.commit === base.commit &&
			new RegExp(`^${plan.id}-\\d{8}-\\d{6}-[a-f0-9]{4}$`).test(actual.runId) &&
			actual.branch === `swarm/${actual.runId}/main`,
		"wrong base or run",
	);
	requireThat(
		actual.policy?.budgetUsd === limits.usd &&
			actual.budgetUsd === limits.usd &&
			actual.policy.maxActiveTurns === limits.maxActiveTurns &&
			!actual.policy.timeLimitMinutes &&
			!actual.policy.roleModels,
		"changed policy",
	);
	for (const k of ["id", "goal", "tasks", "criteria", "checks", "scheduling", "corrections"])
		requireThat(isDeepStrictEqual(actual[k], plan[k]), `changed ${k}`);
	const projected = actual.members.map(({ id, role, brief, workspace }) => ({
		id,
		role,
		brief,
		workspace: workspace.kind,
	}));
	requireThat(
		isDeepStrictEqual(projected, roster(plan)) && isDeepStrictEqual(Object.keys(actual.models), roles(plan)),
		"changed roster",
	);
	for (const m of [actual.model, ...Object.values(actual.models)])
		requireThat(
			m.model === p.id &&
				m.provider === p.provider &&
				m.route === url &&
				m.exposure === "local" &&
				m.priceKnown &&
				!m.pin &&
				m.price.input === p.prices.input &&
				m.price.output === p.prices.output &&
				m.contextWindow === p.context &&
				m.maxOutputTokens === p.output,
			"changed route",
		);
}
export function lines(emit, limit = 4194304) {
	let buf = "";
	return (chunk) => {
		buf += chunk;
		for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
			requireThat(i <= limit, "oversized record");
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			if (line.trim()) emit(JSON.parse(line));
		}
		requireThat(buf.length <= limit, "oversized partial record");
	};
}
export function rpc(child, journal) {
	const pending = new Map(),
		queue = [];
	let serial = 0,
		error,
		stderr = "",
		wake;
	const fail = (e) => {
		error = e;
		wake?.();
	};
	const stream = lines((row) => {
		if (row.type === "response") {
			requireThat(row.id && pending.get(row.id) === row.command && row.success, "unexpected RPC response");
			pending.delete(row.id);
		}
		requireThat(queue.length < 10000, "RPC queue overflow");
		queue.push(row);
		wake?.();
	});
	child.stdout.setEncoding("utf8").on("data", (data) => {
		try {
			stream(data);
		} catch (e) {
			fail(e);
		}
	});
	child.stderr.setEncoding("utf8").on("data", (data) => {
		stderr = (stderr + data).slice(-8192);
	});
	child.once("exit", () => fail(Error("Pi exited")));
	child.on("error", fail);
	child.stdin.on("error", fail);
	function send(row) {
		if (row.type !== "extension_ui_response") {
			row.id = String(++serial);
			pending.set(row.id, row.type);
		}
		journal({ event: "send", type: row.type, id: row.id });
		child.stdin.write(`${JSON.stringify(row)}\n`);
		return row.id;
	}
	async function next(ms = 100) {
		if (!queue.length && !error)
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, ms);
				wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		wake = undefined;
		if (error) throw error;
		const row = queue.shift();
		if (row) journal({ event: "rpc", type: row.type, method: row.method, id: row.id, command: row.command });
		return row;
	}
	return {
		send,
		next,
		get stderr() {
			return stderr;
		},
	};
}
