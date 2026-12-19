import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ModelBudget, requestReserve } from "./model-budget.ts";
import {
	type Bindings,
	bindRoutes,
	estimateRoster,
	modelRef,
	type Physical,
	resolveRoute,
	routeViews,
} from "./models.ts";
import type { SwarmPolicy } from "./policy.ts";
import {
	addUsage,
	fullModelId,
	type ModelRef,
	type RouteKey,
	type SwarmPlan,
	sessionUsage,
	type Usage,
	ZERO_USAGE,
} from "./types.ts";

function definition(plan: SwarmPlan) {
	const copy = structuredClone(plan);
	copy.boardPath = "";
	for (const m of copy.members) {
		delete m.workspace.branch;
		delete m.workspace.path;
	}
	return copy;
}
const same = (model: Physical | undefined, ref: ModelRef) => model?.provider === ref.provider && model.id === ref.id;
export function virtualModel(model: Physical, id: string, level: ReturnType<ExtensionAPI["getThinkingLevel"]>) {
	const { provider, contextWindow, maxTokens, input } = model;
	return { provider, id, name: `Swarm · ${model.id}`, contextWindow, maxTokens, input, thinkingLevels: [level] };
}

/** One lifetime in one Pi session. Only the route views may leave this object for display. */
export class ModelGate {
	readonly budget: ModelBudget;
	private readonly thinking;
	private readonly id = `swarm-${randomUUID()}`;
	private bindings: Bindings = {};
	private approved?: SwarmPlan;
	private expected?: ModelRef;
	private guard?: ModelRef;
	private ctx?: ExtensionContext;
	private session?: string;
	private closed = false;
	private claimed = false;
	private installed = false;
	private base = ZERO_USAGE;
	private seq = 0;
	private normal?: string;
	private direct?: string;
	private held?: string;
	private reported = ZERO_USAGE;
	private charged = 0;
	private keys: string[] = [];
	constructor(
		private pi: ExtensionAPI,
		private original: Physical,
		private policy: SwarmPolicy,
	) {
		this.budget = new ModelBudget(policy.budgetUsd);
		this.thinking = pi.getThinkingLevel();
		if (policy.routingError) throw new Error(policy.routingError);
		if (original.api === "pi-virtual") throw new Error("Select a physical model before running a swarm");
	}
	toJSON() {
		return undefined;
	}
	private get ref() {
		return { provider: this.original.provider, id: this.original.id };
	}
	capture(ctx: ExtensionContext) {
		this.ctx = ctx;
		this.session = ctx.sessionManager.getSessionId();
		this.base = sessionUsage(ctx.sessionManager.getEntries());
	}
	current(ctx = this.ctx) {
		return (
			!this.closed &&
			!!ctx &&
			ctx.sessionManager.getSessionId() === this.session &&
			same(ctx.model, this.installed ? this.guard! : this.original)
		);
	}
	selection(model: Physical, ctx: ExtensionContext) {
		if (!this.expected || !same(model, this.expected)) return false;
		this.ctx = ctx;
		return true;
	}
	binding(key: RouteKey) {
		const binding = this.bindings[key];
		if (!binding) throw new Error(`Unapproved model role ${key}`);
		return binding;
	}
	private verify(key: RouteKey, ctx: ExtensionContext) {
		const bound = this.binding(key);
		const current = resolveRoute(modelRef(bound.view), ctx.modelRegistry);
		if (current.fingerprint !== bound.fingerprint)
			throw new Error(`Model route changed for ${key}. Approve a fresh plan.`);
		return current.physical;
	}
	private coordinator(ctx: ExtensionContext) {
		if (!this.ctx) this.capture(ctx);
		const b = resolveRoute(this.policy.roleModels?.coordinator ?? this.ref, ctx.modelRegistry);
		if (this.bindings.coordinator && this.bindings.coordinator.fingerprint !== b.fingerprint)
			throw new Error("Coordinator route changed");
		this.bindings.coordinator = b;
		return b;
	}
	preview(plan: SwarmPlan, ctx: ExtensionContext) {
		if (this.approved || this.claimed || this.closed) throw new Error("Model selection is already finalized");
		this.coordinator(ctx);
		const bindings = bindRoutes(plan.members, this.ref, this.policy, ctx.modelRegistry);
		const models = routeViews(bindings);
		this.bindings = bindings;
		return {
			...plan,
			model: models.coordinator!,
			models,
			estimatedCostUsd: estimateRoster(plan.members, models),
			budgetUsd: this.policy.budgetUsd,
		};
	}
	private async consent(ctx: ExtensionContext, planning: boolean) {
		if (!ctx.hasUI || !this.current(ctx) || ctx.signal?.aborted) return false;
		const rows: string[] = [];
		for (const [role, { view: r }] of Object.entries(this.bindings)) {
			if (this.policy.budgetUsd !== undefined && !r.priceKnown)
				throw new Error(`Unknown price for ${role} with budgetUsd set`);
			if (r.exposure !== "local")
				rows.push(
					`${role}: ${r.provider} / ${fullModelId(r)} · ${r.route} (${r.exposure}) · ${r.priceKnown ? `$${r.price.input}/$${r.price.output} per million input/output, $${requestReserve(r)} initial request reserve` : "price unknown"}`,
				);
		}
		if (!rows.length) return true;
		return (
			(await ctx.ui.confirm(
				planning ? "Allow external swarm planning?" : "Allow external swarm run?",
				[
					...rows,
					"Routing beyond these origins is uncertain. Providers or proxies may forward requests.",
					planning
						? "Share your goal, local project files, tool output and existing session history for planning and its reminder?"
						: "Share the goal, local project files, board posts, diffs, tool results and existing session history with these destinations, including retries and any listed escalation?",
				].join("\n"),
				{ blockedKind: "permission" },
			)) === true
		);
	}
	async approvePlanning(ctx: ExtensionContext) {
		const { view } = this.coordinator(ctx);
		if (!this.budget.canReserve(view)) throw new Error("Planning request exceeds budget or price is unknown");
		if (!(await this.consent(ctx, true))) return false;
		return this.install(ctx);
	}
	async approveRun(plan: SwarmPlan, ctx: ExtensionContext) {
		if (this.claimed) throw new Error("Swarm approval already used");
		if (!this.ctx) this.preview(plan, ctx);
		if (!isDeepStrictEqual(plan.models, routeViews(this.bindings)) || plan.budgetUsd !== this.policy.budgetUsd)
			throw new Error("Model preview changed");
		const exact = definition(plan);
		if (!(await this.consent(ctx, false)) || !this.current(ctx) || ctx.signal?.aborted) return false;
		for (const role of Object.keys(this.bindings)) this.verify(role as RouteKey, ctx);
		if (!this.installed && !(await this.install(ctx))) return false;
		if (!this.current() || !isDeepStrictEqual(exact, definition(plan))) return false;
		this.approved = exact;
		return true;
	}
	assertApproved(plan: SwarmPlan) {
		if (!this.current() || !this.approved || !isDeepStrictEqual(this.approved, definition(plan)))
			throw new Error("Missing or stale swarm model approval");
		for (const role of Object.keys(this.bindings)) this.verify(role as RouteKey, this.ctx!);
	}
	/** Only one controller may start work against this approval. */
	claim(plan: SwarmPlan) {
		if (this.claimed) throw new Error("Swarm approval already used");
		this.assertApproved(plan);
		this.claimed = true;
	}
	private async install(ctx: ExtensionContext) {
		if (!this.current(ctx) || ctx.signal?.aborted) return false;
		const m = this.verify("coordinator", ctx);
		this.guard = { provider: m.provider, id: this.id };
		this.pi.registerVirtualModel({
			...virtualModel(m, this.id, this.thinking),
			route: (request, fresh) => {
				if (!this.installed || !this.current(fresh) || request.signal?.aborted || !same(request.model, this.guard!))
					throw new Error("Inactive swarm model guard");
				const model = this.verify("coordinator", fresh);
				this.reconcile();
				const direct = request.reason === "direct";
				const key = !direct && this.held ? this.held : this.reserve();
				if (!key) throw new Error("Swarm model budget exhausted");
				if (direct) this.direct = key;
				else {
					this.normal = key;
					this.held = undefined;
				}
				this.keys.push(key);
				return { model, thinkingLevel: request.thinkingLevel };
			},
		});
		const guard = ctx.modelRegistry.find(m.provider, this.id);
		if (guard?.api !== "pi-virtual") throw new Error("Missing coordinator guard");
		this.expected = this.guard;
		try {
			const ok = await this.pi.setModel(guard);
			this.installed = true;
			if (!ok || !this.current() || ctx.signal?.aborted) return false;
			this.pi.setThinkingLevel(this.thinking);
			return true;
		} finally {
			this.expected = undefined;
		}
	}
	private reserve() {
		const key = `${this.id}:coordinator:0:${++this.seq}`;
		return this.budget.reserve(key, this.binding("coordinator").view) ? key : undefined;
	}
	hold() {
		this.held ??= this.reserve();
		return !!this.held;
	}
	release() {
		if (this.held) this.budget.cancelUnsent(this.held);
		this.held = undefined;
	}
	get attempts() {
		return this.keys.length;
	}
	get outstanding() {
		return this.keys.reduce((sum, key) => sum + this.budget.estimate(key), 0);
	}
	usage() {
		const session = this.ctx ? addUsage(sessionUsage(this.ctx.sessionManager.getEntries()), this.base, -1) : ZERO_USAGE;
		return session.costUsd >= this.reported.costUsd ? session : this.reported;
	}
	record(delta: Usage | undefined, direct = false) {
		const key = direct ? this.direct : this.normal;
		if (direct) this.direct = undefined;
		else this.normal = undefined;
		if (!delta || !(delta.input || delta.output || delta.cacheRead || delta.cacheWrite || delta.costUsd)) return;
		this.reported = addUsage(this.reported, delta);
		if (key) {
			const costUsd = Math.max(0, this.reported.costUsd - this.charged);
			this.budget.settle(key, { ...delta, costUsd });
			this.charged += costUsd;
		}
		this.reconcile();
	}
	reconcile(usage = this.usage()) {
		if (usage.costUsd > this.charged && this.bindings.coordinator) {
			this.budget.charge(this.bindings.coordinator.view, { ...usage, costUsd: usage.costUsd - this.charged });
			this.charged = usage.costUsd;
		}
	}
	invalidate() {
		this.closed = true;
		this.release();
	}
	async dispose() {
		this.invalidate();
		const guard = this.guard;
		if (!guard) return;
		this.guard = undefined;
		try {
			if (this.ctx?.sessionManager.getSessionId() === this.session && same(this.ctx?.model, guard)) {
				this.expected = this.original;
				if (!(await this.pi.setModel(this.original)) || !same(this.ctx?.model, this.original))
					throw new Error("Could not restore original Pi model");
				this.pi.setThinkingLevel(this.thinking);
			}
		} finally {
			this.expected = undefined;
			this.pi.unregisterVirtualModel(guard.provider, guard.id);
		}
	}
}
