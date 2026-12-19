// Turning the coordinator's swarm_plan call into a SwarmPlan bound to the session's model.
import {
	type AcceptanceCriterion,
	type CheckDefinition,
	type FileAccess,
	fullModelId,
	type HostedModel,
	isSpawnedRole,
	type PlanMember,
	routeKeys,
	type SpawnedRole,
	type SwarmPlan,
	type TaskDefinition,
	validModelRef,
} from "./types.ts";

/** The parts of Pi's model object the swarm needs. */
export interface SessionModel {
	id: string;
	provider: string;
	contextWindow?: number;
	maxTokens?: number;
	cost?: { input?: number; output?: number };
}

export type CheckInput = Omit<CheckDefinition, "cwd" | "timeoutMs"> &
	Partial<Pick<CheckDefinition, "cwd" | "timeoutMs">>;

export type CriterionInput = Omit<AcceptanceCriterion, "id"> & { id?: string };

export const MAX_WORKERS = 8;
// Allow a second batch of work while bounding the number of persistent Pi processes.
export const automaticWorkerLimit = (turns: number) => Math.min(MAX_WORKERS, 2 * turns);

export interface PlanInput {
	/** Planning hints for a fresh /swarm only. A saved plan already has its final roster. */
	requestedWorkers?: number;
	sizingReason?: string;
	tasks?: readonly TaskDefinition[];
	scheduling?: boolean;
	criteria?: readonly CriterionInput[];
	corrections?: boolean;
	checks?: readonly CheckInput[];
	id: string;
	goal: string;
	members: {
		id: string;
		role: SpawnedRole;
		brief: string;
		workspace?: "worktree" | "shared" | "readonly";
		outputs?: readonly string[];
	}[];
}

const checkFields = new Set(["id", "required", "argv", "setupArgv", "cwd", "result", "timeoutMs"]);
export const printable = (s: unknown, max: number): s is string =>
	typeof s === "string" && s.length <= max && s.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s);

/** All input paths, including future amendments, use this validator. Never coerce commands. */
export function normalizeChecks(raw: unknown): readonly Readonly<CheckDefinition>[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > 16) throw new Error("checks must be an array of at most 16 definitions");
	const ids = new Set<string>();
	return Object.freeze(
		Array.from(raw, (c: CheckInput, i) => {
			if (!c || typeof c !== "object" || Object.keys(c).some((k) => !checkFields.has(k)))
				throw new Error(`checks[${i}]: invalid definition or unknown field`);
			const { id, required, cwd = ".", timeoutMs = 120000, result } = c;
			if (!printable(id, 48) || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || ids.has(id))
				throw new Error(`checks[${i}]: duplicate or invalid check id (lowercase kebab case)`);
			ids.add(id);
			if (typeof required !== "boolean") throw new Error(`${id}: required must be boolean`);
			if (!printable(cwd, 256) || /\\|:/.test(cwd) || cwd.split("/").some((part) => !part || part === ".."))
				throw new Error(`${id}: cwd must be a relative path without traversal`);
			if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000)
				throw new Error(`${id}: timeoutMs must be 1–600000`);
			if (result !== "exit-code" && result !== "node-test-tap") throw new Error(`${id}: unsupported result reporter`);
			const args = (key: "argv" | "setupArgv") => {
				const a = c[key];
				if (
					!Array.isArray(a) ||
					!a.length ||
					a.length > 64 ||
					!Array.from(a).every((v) => printable(v, 2048)) ||
					a.join("").length > 8192
				)
					throw new Error(`${id}: invalid or oversized ${key}`);
				return Object.freeze([...a]);
			};
			return Object.freeze({
				id,
				required,
				cwd,
				timeoutMs,
				result,
				argv: args("argv"),
				...(c.setupArgv !== undefined ? { setupArgv: args("setupArgv") } : {}),
			});
		}),
	);
}

export const criterionId = /^AC-[1-9][0-9]{0,11}$/;
export const MAX_CRITERIA = 32;

function nextNumber(rows: readonly CriterionInput[]) {
	return 1 + Math.max(0, ...rows.map((c) => (c.id ? Number(c.id.slice(3)) : 0)));
}

export const nextCriterionId = (rows: readonly CriterionInput[]) => `AC-${nextNumber(rows)}`;

/** Allocate above all imported IDs. Project definitions only, even for saved rows with runtime fields. */
export function normalizeCriteria(
	raw: unknown,
	members: readonly PlanMember[],
	checks: readonly CheckDefinition[],
): readonly AcceptanceCriterion[] {
	if (!Array.isArray(raw) || !raw.length || raw.length > MAX_CRITERIA)
		throw new Error(`criteria must contain 1–${MAX_CRITERIA} definitions`);
	if (!checks.length) throw new Error("criteria require approved checks");
	const ids = new Set<string>();
	for (const [i, c] of raw.entries()) {
		if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error(`criteria[${i}] must be an object`);
		if (c.id === undefined) continue;
		if (typeof c.id !== "string" || !criterionId.test(c.id) || ids.has(c.id))
			throw new Error(`criteria[${i}]: invalid or duplicate id (expected AC-1, AC-2, …)`);
		ids.add(c.id);
	}
	let next = nextNumber(raw);
	return Object.freeze(
		raw.map((c: CriterionInput) => {
			const id = c.id ?? `AC-${next++}`;
			if (!criterionId.test(id)) throw new Error("criteria: ID range exhausted");
			const { owner, expected, mandatory } = c;
			if (!members.some((m) => m.role === "worker" && m.id === owner))
				throw new Error(`${id}: owner must be a worker ID`);
			if (!printable(expected, 1000)) throw new Error(`${id}: expected must be 1–1000 printable characters`);
			if (typeof mandatory !== "boolean") throw new Error(`${id}: mandatory must be boolean`);
			const { procedure, checkIds } = c.verification ?? {};
			if (!printable(procedure, 1000))
				throw new Error(`${id}: verification.procedure must be 1–1000 printable characters`);
			if (
				!Array.isArray(checkIds) ||
				!checkIds.length ||
				checkIds.length > checks.length ||
				new Set(checkIds).size !== checkIds.length ||
				!Array.from(checkIds).every((key) => checks.some((check) => check.id === key))
			)
				throw new Error(`${id}: verification.checkIds must name distinct approved checks`);
			return Object.freeze({
				id,
				owner,
				mandatory,
				expected: expected.trim(),
				verification: Object.freeze({ procedure: procedure.trim(), checkIds: Object.freeze([...checkIds]) }),
			});
		}),
	);
}

export const taskId = /^T-[1-9][0-9]{0,11}$/;

/** Labels only, never filesystem capabilities. Use the same portable form for output references. */
export function taskPath(value: unknown): string {
	if (!printable(value, 256) || /^[\\/]|:/.test(value)) throw new Error("Expected a relative task path");
	const parts = value
		.replaceAll("\\", "/")
		.split("/")
		.filter((p) => p && p !== ".");
	if (!parts.length || parts.includes("..")) throw new Error("Invalid task path or traversal");
	return parts.join("/");
}

export function hasFileAccess(plan: SwarmPlan): boolean {
	return !!plan.tasks?.some((t) => t.fileAccess?.length);
}

function normalizeAccess(entries: readonly FileAccess[]) {
	if (!Array.isArray(entries) || !entries.length || entries.length > 32)
		throw new Error("Expected 1–32 fileAccess entries");
	const paths = new Set<string>();
	return Object.freeze(
		Array.from(entries, (entry: FileAccess) => {
			if (
				!entry ||
				typeof entry !== "object" ||
				Array.isArray(entry) ||
				Object.keys(entry).length !== 2 ||
				!Object.hasOwn(entry, "mode") ||
				!Object.hasOwn(entry, "path") ||
				!["exclusive", "shared", "read-only"].includes(entry.mode)
			)
				throw new Error("Invalid fileAccess entry");
			const path = taskPath(entry.path);
			if (paths.has(path)) throw new Error("Duplicate fileAccess path");
			paths.add(path);
			return Object.freeze({ path, mode: entry.mode });
		}),
	);
}

function taskDefinitions(raw: unknown, saved = false): TaskDefinition[] {
	if (!Array.isArray(raw) || !raw.length || raw.length > 64) throw new Error("tasks must contain 1–64 definitions");
	return Array.from(raw, (t: TaskDefinition, i) => {
		if (!t || typeof t !== "object" || Array.isArray(t)) throw new Error(`Invalid tasks[${i}]`);
		const { id, description, owner, dependsOn, softDependsOn, files, fileAccess, criteria } = t;
		if (
			!saved &&
			Object.keys(t).some(
				(k) =>
					!["id", "description", "owner", "dependsOn", "softDependsOn", "files", "fileAccess", "criteria"].includes(k),
			)
		)
			throw new Error(`Unknown field in tasks[${i}]`);
		return { id, description, owner, dependsOn, softDependsOn, files, fileAccess, criteria };
	});
}

export function validateTaskOwner(plan: SwarmPlan, id: string, owner?: string) {
	if (!plan.scheduling) return;
	const role = plan.members.find((m) => m.id === owner)?.role;
	if (plan.tasks?.some((t) => t.softDependsOn?.some((e) => e.id === id)) && role !== "worker")
		throw new Error(`${id}: soft producer requires a worker owner`);
	if (
		(role === "reviewer" || role === "verifier") &&
		plan.members.some((m) => m.role === "reviewer") &&
		plan.tasks?.some((t) => t.dependsOn?.includes(id))
	)
		throw new Error(`${id}: review lanes cannot own prerequisites`);
}

function normalizeTasks(raw: unknown, plan: SwarmPlan) {
	const tasks = taskDefinitions(raw);
	const ids = new Set(tasks.map((t) => t.id));
	if (ids.size !== tasks.length) throw new Error("Duplicate task ID");
	const rows = tasks.map(({ id, description, owner, dependsOn, softDependsOn, files, fileAccess, criteria }) => {
		if (typeof id !== "string" || !taskId.test(id)) throw new Error("Expected task ID T-1, T-2, …");
		if (!printable(description, 500)) throw new Error(`${id}: expected 1–500 printable characters`);
		if (owner !== undefined && !plan.members.some((m) => m.id === owner && m.role !== "monitor"))
			throw new Error(`${id}: ineligible owner`);
		const refs = (list: unknown, field: string, valid: (value: string) => boolean) => {
			if (list === undefined) return undefined;
			if (!Array.isArray(list) || list.length > 32) throw new Error(`${id}: invalid ${field} array`);
			const values = Array.from(list, (item) => (field === "files" ? taskPath(item) : item));
			if (new Set(values).size !== values.length || !values.every((v) => typeof v === "string" && valid(v)))
				throw new Error(`${id}: invalid or duplicate ${field} reference`);
			return Object.freeze(values as string[]);
		};
		const hard = refs(dependsOn, "dependsOn", (d) => d !== id && ids.has(d));
		if (
			softDependsOn !== undefined &&
			(!plan.scheduling || !Array.isArray(softDependsOn) || softDependsOn.length + (hard?.length ?? 0) > 32)
		)
			throw new Error(`${id}: softDependsOn requires scheduling and at most 32 total dependencies`);
		const seen = new Set(hard);
		const soft =
			softDependsOn &&
			Object.freeze(
				Array.from(softDependsOn, (edge) => {
					if (
						!edge ||
						typeof edge !== "object" ||
						Object.keys(edge).some((k) => !["id", "contract", "checkIds"].includes(k)) ||
						!ids.has(edge.id) ||
						edge.id === id ||
						seen.has(edge.id) ||
						!printable(edge.contract, 500)
					)
						throw new Error(`${id}: invalid soft dependency or contract`);
					seen.add(edge.id);
					const checkIds = refs(
						edge.checkIds,
						"required checks",
						(c) => !!plan.checks?.some((check) => check.id === c && check.required),
					);
					if (!checkIds?.length || checkIds.length > 16) throw new Error(`${id}: expected 1–16 required checks`);
					return Object.freeze({ id: edge.id, contract: edge.contract, checkIds });
				}),
			);
		return Object.freeze({
			id,
			description: description.trim(),
			...(owner !== undefined ? { owner } : {}),
			...(hard ? { dependsOn: hard } : {}),
			...(soft ? { softDependsOn: soft } : {}),
			...(files !== undefined ? { files: refs(files, "files", () => true) } : {}),
			...(fileAccess !== undefined ? { fileAccess: normalizeAccess(fileAccess) } : {}),
			...(criteria !== undefined
				? { criteria: refs(criteria, "criteria", (c) => !!plan.criteria?.some((a) => a.id === c)) }
				: {}),
		});
	});
	for (const t of rows) validateTaskOwner(plan, t.id, t.owner);
	const remaining = new Map(
		rows.map((t) => [t.id, [...(t.dependsOn ?? []), ...(t.softDependsOn ?? []).map((e) => e.id)]]),
	);
	while (remaining.size) {
		const ready = [...remaining].find(([, deps]) => deps.every((d) => !remaining.has(d)));
		if (!ready) throw new Error("Cyclic task dependencies");
		remaining.delete(ready[0]);
	}
	return Object.freeze(rows);
}

function rejectInactive(input: object) {
	for (const key of ["reviewer", "review"]) {
		if (Object.hasOwn(input, key)) throw new Error(`${key} is not supported yet`);
	}
}

function savedCriteria(rows: readonly CriterionInput[]) {
	if (!Array.isArray(rows) || rows.length > MAX_CRITERIA) throw new Error("Invalid criteria array");
	return rows.map((c: CriterionInput) => ({
		id: c?.id,
		owner: c?.owner,
		expected: c?.expected,
		mandatory: c?.mandatory,
		verification: { procedure: c?.verification?.procedure, checkIds: c?.verification?.checkIds },
	}));
}

/** Definitions only. Never restore policy, approvals, results or member sessions from disk. */
export function savedPlanInput(value: unknown): PlanInput {
	if (!value || typeof value !== "object") throw new Error("Expected a plan object");
	const raw = value as PlanInput;
	rejectInactive(raw);
	return {
		id: raw.id,
		goal: raw.goal,
		checks: raw.checks,
		...(raw.scheduling !== undefined ? { scheduling: raw.scheduling } : {}),
		...(raw.corrections !== undefined ? { corrections: raw.corrections } : {}),
		...(raw.tasks !== undefined ? { tasks: taskDefinitions(raw.tasks, true) } : {}),
		...(raw.criteria !== undefined ? { criteria: savedCriteria(raw.criteria) } : {}),
		members: raw.members
			.filter((m) => !["coordinator", "monitor"].includes(m.role))
			.map((m) => {
				const saved = m.workspace as { kind?: string } | string | undefined;
				const ws = typeof saved === "string" ? saved : saved?.kind;
				if (ws !== undefined && !["worktree", "readonly", "shared", "folder"].includes(ws))
					throw new Error(`Unknown workspace for ${m.id}`);
				return {
					id: m.id,
					role: m.role,
					brief: m.brief,
					workspace: ws === "folder" ? undefined : (ws as typeof m.workspace),
				};
			}),
	};
}

export const EVIDENCE_ENABLED = true;
export const CRITERIA_ENABLED = true;
export const REVIEW_ENABLED = true;
export const TASKS_ENABLED = true;

/** Shared preflight, also called for direct controller starts. Returns an independent approved copy. */
export function preflight(input: SwarmPlan, starting = true): SwarmPlan {
	rejectInactive(input);
	const plan = structuredClone(input);
	if (plan.members.some((m) => !isSpawnedRole(m) && m.role !== "coordinator" && m.role !== "monitor"))
		throw new Error("Unsupported member role");
	if (plan.models !== undefined) {
		const routes = plan.models;
		if (
			!routes ||
			typeof routes !== "object" ||
			Array.isArray(routes) ||
			plan.members.some((m) => m.role !== "monitor" && !routes[m.role])
		)
			throw new Error("Missing role model");
		for (const [role, r] of Object.entries(routes)) {
			if (
				!routeKeys.includes(role) ||
				!plan.members.some((m) => m.role === (role === "workerEscalation" ? "worker" : role)) ||
				!r ||
				!validModelRef({ provider: r.provider, id: fullModelId(r) }) ||
				!["local", "hosted", "unknown"].includes(r.exposure) ||
				typeof r.priceKnown !== "boolean" ||
				!printable(r.route, 2048) ||
				![r.contextWindow, r.maxOutputTokens, r.price?.input, r.price?.output].every(
					(n) => Number.isFinite(n) && n >= 0,
				)
			)
				throw new Error("Invalid route projection");
		}
		if (
			!routes.coordinator ||
			fullModelId(routes.coordinator) !== fullModelId(plan.model) ||
			routes.coordinator.provider !== plan.model.provider
		)
			throw new Error("Coordinator model mismatch");
	}
	const checks = normalizeChecks(plan.checks);
	if (plan.corrections !== undefined && typeof plan.corrections !== "boolean")
		throw new Error("corrections must be a boolean");
	if (plan.corrections && !checks.length) throw new Error("corrections require approved checks");
	if (plan.criteria !== undefined) {
		plan.criteria = normalizeCriteria(plan.criteria, plan.members, checks);
		if (starting && !CRITERIA_ENABLED) throw new Error("Structured criteria not enabled yet");
	}
	const reviewers = plan.members.filter((m) => m.role === "reviewer");
	if (reviewers.length) {
		if (reviewers.length !== 1 || !checks.length || !plan.criteria?.length)
			throw new Error("Review requires exactly one reviewer, approved checks and criteria");
		if (starting && !REVIEW_ENABLED) throw new Error("Independent review not enabled yet");
	}
	if (plan.scheduling !== undefined && typeof plan.scheduling !== "boolean")
		throw new Error("scheduling must be boolean");
	if (plan.scheduling && !plan.tasks) throw new Error("scheduling requires tasks");
	if (plan.tasks !== undefined) {
		plan.tasks = normalizeTasks(plan.tasks, plan);
		if (starting && !TASKS_ENABLED) throw new Error("Task tracking not enabled yet");
	}
	if (!plan.tasks && !checks.length) return plan;
	if (checks.length && starting && !EVIDENCE_ENABLED) throw new Error("Evidence checks not enabled yet");
	if (checks.length && starting && !["linux", "darwin"].includes(process.platform))
		throw new Error("Evidence checks require POSIX process groups on Linux or macOS");
	if (checks.length && !plan.criteria && !checks.some((c) => c.required))
		throw new Error("Evidence needs at least one run-wide required check");
	if (
		checks.length &&
		(!plan.members.some((m) => m.role === "worker") || plan.members.filter((m) => m.role === "verifier").length !== 1)
	)
		throw new Error("Checks require workers and exactly one verifier");
	if (
		new Set(plan.members.map((m) => m.id)).size !== plan.members.length ||
		plan.members.some(
			(m) =>
				slug(m.id) !== m.id ||
				(m.role !== "coordinator" && m.id === "coordinator") ||
				(m.role !== "monitor" && m.id === "monitor"),
		)
	)
		throw new Error("Invalid or duplicate member id");
	if (!checks.length) return plan;
	for (const m of plan.members) {
		const kind =
			m.role === "coordinator"
				? "session"
				: m.role === "monitor"
					? "none"
					: plan.noGit
						? "folder"
						: m.role === "worker"
							? "worktree"
							: "readonly";
		if (m.workspace.kind !== kind)
			throw new Error(`Checks require ${kind} for @${m.id}; shared or mixed checkouts are unsupported`);
	}
	return { ...plan, checks };
}

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The session's model as the swarm sees it. An HF router id like `org/model:provider` splits into model and pin. */
export function hostedModelFrom(m: SessionModel): HostedModel {
	const i = m.id.lastIndexOf(":");
	const suffix = i > 0 ? m.id.slice(i + 1) : "";
	const pinned = m.provider === "huggingface" && suffix && !THINKING.has(suffix) && !suffix.includes("/");
	return {
		provider: m.provider,
		model: pinned ? m.id.slice(0, i) : m.id,
		...(pinned ? { pin: suffix } : {}),
		route: m.provider === "huggingface" ? "HF router" : m.provider,
		contextWindow: m.contextWindow ?? 0,
		maxOutputTokens: m.maxTokens ?? 0,
		price: { input: m.cost?.input ?? 0, output: m.cost?.output ?? 0 },
	};
}

export const slug = (s: string): string =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32) || "swarm";

/** Rough planning estimate: ~60k input and ~8k output tokens per member over a run, at uncached rates. */
export function estimateCost(model: HostedModel, members: number): number {
	return (members * (60_000 * model.price.input + 8_000 * model.price.output)) / 1e6;
}

/**
 * Bind a swarm_plan call to the session's model. With git false (the folder is not in a git
 * repository) every member gets a subfolder of its own, whatever the plan asked for: worktrees need
 * a repository. With snapshot (a repository with no commits) shared members get worktrees: the
 * user's checkout has no history to land work on.
 */
export function buildPlan(
	input: PlanInput,
	model: HostedModel,
	opts: { git?: boolean; snapshot?: boolean } = {},
): SwarmPlan {
	rejectInactive(input);
	const checks = normalizeChecks(input.checks);
	const git = opts.git ?? true;
	const id = slug(input.id || input.goal);
	const seen = new Set(["coordinator", "monitor"]);
	const members: PlanMember[] = [
		{
			id: "coordinator",
			role: "coordinator",
			workspace: { kind: "session" },
			brief: checks.length
				? "Coordinates delivery, uses controller completion and reports remaining gaps."
				: git
					? "Relays your instructions, answers questions and proposes the merge when @verifier signs off."
					: "Relays your instructions, answers questions and finishes the run when @verifier signs off.",
		},
	];
	for (const m of input.members) {
		if (!isSpawnedRole(m)) throw new Error("Unsupported member role");
		const mid = slug(m.id);
		if (seen.has(mid)) throw new Error(`Duplicate or reserved member id @${mid}`);
		seen.add(mid);
		const asked = m.workspace ?? (m.role === "worker" ? "worktree" : "readonly");
		if (git && checks.length && asked === "shared")
			throw new Error("Checks require separate worktrees, not shared checkouts");
		const kind = !git ? "folder" : opts.snapshot && asked === "shared" ? "worktree" : asked;
		members.push({
			id: mid,
			role: m.role,
			workspace: kind === "worktree" ? { kind, branch: `swarm/${mid}` } : { kind },
			brief: m.brief.trim(),
		});
	}
	if (!members.some((m) => m.role === "worker")) throw new Error("A swarm needs at least one worker");
	members.push({
		id: "monitor",
		role: "monitor",
		workspace: { kind: "none" },
		brief: "Rule-based checks for stalls and missed wakes; no model calls.",
	});
	const children = members.filter(isSpawnedRole).length;
	return preflight(
		{
			id,
			...(checks.length ? { checks } : {}),
			...(input.scheduling !== undefined ? { scheduling: input.scheduling } : {}),
			...(input.corrections !== undefined ? { corrections: input.corrections } : {}),
			...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
			...(input.criteria !== undefined ? { criteria: normalizeCriteria(input.criteria, members, checks) } : {}),
			goal: input.goal.trim(),
			model,
			members,
			boardPath: `.pi/swarms/${id}-…/`,
			estimatedCostUsd: estimateCost(model, children + 1),
			...(git ? {} : { noGit: true }),
			...(git && opts.snapshot ? { snapshot: true } : {}),
		},
		false,
	);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrite absolute paths into the repository (root) in the briefs as repo-relative ones: each
 * member works in its own worktree, and an absolute path would send its writes into the user's
 * checkout instead. Returns the plan and the ids of the members whose briefs changed.
 */
export function relativeBriefs(plan: SwarmPlan, root: string): { plan: SwarmPlan; changed: string[] } {
	const base = root.replace(/\/+$/, "");
	if (!base) return { plan, changed: [] };
	const under = new RegExp(`${escapeRe(base)}/+`, "g");
	const bare = new RegExp(`${escapeRe(base)}(?![\\w./-])`, "g");
	const changed: string[] = [];
	const members = plan.members.map((m) => {
		const brief = m.brief.replace(under, "").replace(bare, "the repository root");
		if (brief === m.brief) return m;
		changed.push(m.id);
		return { ...m, brief };
	});
	return { plan: changed.length ? { ...plan, members } : plan, changed };
}

/** A compact swarm_plan call for the planning prompt, so a small model sees the arguments' shape. */
const planExample = (git: boolean): string =>
	JSON.stringify({
		id: "fix-parser",
		goal: "Return an empty array for empty input without breaking valid records.",
		sizingReason: "The fix and both regression cases depend on the same parser behavior.",
		checks: [
			{ id: "parser-tests", required: true, argv: ["node", "--test", "--test-reporter=tap"], result: "node-test-tap" },
		],
		criteria: [
			{
				owner: "worker-1",
				expected: "parse('') returns []",
				mandatory: true,
				verification: { procedure: "Inspect the empty-input assertion and its TAP result", checkIds: ["parser-tests"] },
			},
			{
				owner: "worker-1",
				expected: "parse('a,b') still returns ['a','b']",
				mandatory: true,
				verification: {
					procedure: "Compare the two-field regression case with its TAP output",
					checkIds: ["parser-tests"],
				},
			},
		],
		members: [
			{
				id: "worker-1",
				role: "worker",
				outputs: [git ? "src/parser.mjs" : "parser.mjs", "parser.test.mjs"],
				brief: git
					? "Owns src/parser.mjs and parser.test.mjs; cover both cases, land changes and @mention @verifier with the SHA."
					: "Owns parser.mjs and parser.test.mjs in its folder; cover both cases and @mention @verifier with the files.",
			},
			{
				id: "verifier",
				role: "verifier",
				brief: git
					? "Runs the committed tests as they are on each handed-off commit, then runs the program on a real input for each requirement of the goal; compare against criteria and report evidence and gaps to @coordinator."
					: "Runs the workers' tests as they are on each handoff, then runs the program on a real input for each requirement of the goal; report evidence and gaps to @coordinator.",
			},
		],
	});

export const planningPrompt = (
	goal: string,
	opts: { git?: boolean; maxActiveTurns?: number; budgetUsd?: number } = {},
): string =>
	[
		`Plan a swarm for this goal: ${goal}`,
		"",
		"Use at most 3 read or ls calls first, just enough to split the work. Then your reply must be one swarm_plan",
		"tool call with a short id, the goal, one or more workers and one verifier",
		`that runs the ${opts.git === false ? "handed-off" : "committed"} tests and checks each requirement of the goal on the real program. Each brief names the owner's files, what done looks like, and who to @mention when finished.`,
		"Size by independent deliverables. Use one worker for a small change with its tests and docs, or a tightly coupled chain. Keep shared edits together. Add workers when substantial independent work outweighs handoff costs. For example, adapters behind a stable interface can each have their own worker.",
		"List each worker's relative write paths in outputs. Explain the work split in sizingReason (one line, no headcounts). Overlapping outputs and serial tasks can be grouped before approval. Write self-contained briefs.",
		`Only if the user specifies a worker count or separate assignments (including a tests-only author), match that split and set requestedWorkers to the exact number of workers, 1–${MAX_WORKERS}. Exclude verification and review. Otherwise omit requestedWorkers.`,
		...(opts.maxActiveTurns
			? [
					`Automatic sizing allows up to ${automaticWorkerLimit(opts.maxActiveTurns)} workers. The concurrent turn limit is ${opts.maxActiveTurns} including the coordinator. Extra turns queue.`,
				]
			: []),
		...(opts.budgetUsd
			? [`Keep the team economical. The whole run including planning shares a $${opts.budgetUsd} budget.`]
			: []),
		'A plan written as text does nothing: no swarm exists until swarm_plan returns "Started swarm".',
		`Example arguments: ${planExample(opts.git !== false)}`,
		...(opts.git === false
			? [
					"This folder is not a git repository: each member will work in a subfolder of its own, with no",
					"branches or commits, and may read this folder. Give each worker distinct outputs, named by their",
					"path in its own subfolder. At the end, the subfolders are copied into swarm-output/ here.",
				]
			: [
					"Name files by their path relative to the repository root (src/app.py), never by absolute path:",
					"each member works in its own checkout, so an absolute path would point outside it.",
				]),
		"For automatic handoffs opt in with scheduling: true and tasks. Use dependsOn for hard prerequisite task IDs. Use softDependsOn [{id,contract,checkIds}] only for agreed mocks with a worker producer and required integration checks. Keep the graph acyclic. Without scheduling, mention downstream owners manually.",
		"By default propose criteria and checks for approval. Cover every explicit requirement and relevant regression, one observable outcome per criterion. Name its worker owner ID, concrete expected result, mandatory true or false, and specific verification procedure with approved checkIds. IDs are assigned automatically.",
		"Only when explicitly requested, include corrections: true with approved checks for bounded repair and verifier retesting. Otherwise omit it.",
		"Use checks {id,required,argv,result}: node-test-tap for node --test --test-reporter=tap, exit-code for non-test probes or builds. required means independently run-wide, even after a waiver. Checks run on isolated delivery, not the user's checkout. Without criteria, include at least one required check if checks are proposed.",
		"Only when the user asks for independent review, add one separate reviewer with a review brief alongside the verifier, criteria and checks. Have workers hand integrated files, limitations and reproduction commands to @coordinator for nomination. An independent test author, if requested, is a separate tests-only worker deriving cases from the requirements, not a reviewer or verifier.",
		"When the user asks for shared decisions or shared knowledge, propose tasks with explicit task IDs (T-1, T-2, …), descriptions and owners.",
		"Do not start editing yourself.",
	].join("\n");
