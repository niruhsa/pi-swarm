import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimateCost, hostedModelFrom } from "./plan.ts";
import type { SwarmPolicy } from "./policy.ts";
import {
	fullModelId,
	type ModelRef,
	type PlanMember,
	type RouteKey,
	type Routes,
	type RouteView,
	validModelRef,
} from "./types.ts";

export type Physical = NonNullable<ExtensionContext["model"]>;
type Registry = ExtensionContext["modelRegistry"];
export interface BoundRoute {
	view: RouteView;
	fingerprint: string;
	physical: Physical;
}
export type Bindings = Partial<Record<RouteKey, BoundRoute>>;

export function physicalFingerprint(m: Physical) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				m.provider,
				m.id,
				m.api,
				m.baseUrl,
				m.contextWindow,
				m.maxTokens,
				m.cost,
				m.input,
				m.reasoning,
				m.compat,
				m.headers,
			]),
		)
		.digest("hex");
}

export function resolveRoute(ref: ModelRef, registry: Registry): BoundRoute {
	if (!validModelRef(ref)) throw new Error("Invalid physical model reference");
	const { provider, id } = ref;
	const m = registry.find(provider, id);
	if (!m || m.provider !== provider || m.id !== id || !m.api || m.api === "pi-virtual")
		throw new Error(`Unknown or non-physical model ${provider}/${id}`);
	if (!registry.hasConfiguredAuth(m)) throw new Error(`Missing configured auth for ${provider}/${id}`);
	const source = registry.getProviderAuthStatus(provider).source;
	const oauth = registry.isUsingOAuth(m);
	const custom = registry.getRegisteredProviderIds().includes(provider);
	const router = ["huggingface", "openrouter", "vercel-ai-gateway"].includes(provider);
	const url = URL.parse(m.baseUrl);
	const http = url && ["http:", "https:"].includes(url.protocol);
	const loopback = http && (url.hostname === "[::1]" || /^127(?:\.\d+){3}$/.test(url.hostname));
	const direct = m.api === "openai-completions" && !custom && !oauth && !router && source === "models_json_key";
	const local = loopback && direct && !url.username && !url.password && !url.search && !url.hash;
	const exposure = local ? "local" : http && !loopback && !custom && !oauth ? "hosted" : "unknown";
	const rates = [m.cost?.input, m.cost?.output];
	const priceKnown = rates.every((v) => Number.isFinite(v) && v >= 0) && (!!local || rates.some((v) => v > 0));
	const view: RouteView = {
		...hostedModelFrom(m),
		exposure,
		priceKnown,
		route: http ? url.origin : "unresolved destination",
	};
	if (!priceKnown) view.price = { input: 0, output: 0 };
	const fingerprint = createHash("sha256")
		.update(JSON.stringify([physicalFingerprint(m), source, oauth, custom, exposure]))
		.digest("hex");
	// The same public projection is shared by the plan, snapshots and budget.
	Object.freeze(view.price);
	return { view: Object.freeze(view), physical: m, fingerprint };
}
export function bindRoutes(
	members: readonly PlanMember[],
	original: ModelRef,
	policy: SwarmPolicy,
	registry: Registry,
): Bindings {
	if (policy.routingError) throw new Error(policy.routingError);
	const bindings: Bindings = {};
	const keys = new Set<RouteKey>();
	for (const { role } of members) if (role !== "monitor") keys.add(role);
	if (policy.roleModels?.workerEscalation && keys.has("worker")) keys.add("workerEscalation");
	for (const key of keys) bindings[key] = resolveRoute(policy.roleModels?.[key] ?? original, registry);
	return bindings;
}
export function routeViews(bindings: Bindings): Routes {
	return Object.fromEntries(Object.entries(bindings).map(([k, b]) => [k, b.view]));
}
export function estimateRoster(members: readonly PlanMember[], routes: Routes) {
	let total = 0;
	for (const { role } of members) {
		if (role === "monitor") continue;
		const route = routes[role];
		if (!route?.priceKnown) return undefined;
		total += estimateCost(route, 1);
	}
	return total;
}
export const modelRef = (view: RouteView): ModelRef => ({ provider: view.provider, id: fullModelId(view) });
