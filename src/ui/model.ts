// The model line under the tray: model, route, turn limit, tokens and spend.
import type { SwarmPolicy } from "../policy.ts";
import { fullModelId, type HostedModel, promptTokens, type SwarmSnapshot, totals } from "../types.ts";
import { clip, type Th, tokens, usd } from "./format.ts";

/** The route, and for the HF router whether it is pinned to one provider. */
export function routeLabel(m: HostedModel): string {
	if (m.pin) return `${m.route} · pinned to ${m.pin}`;
	return m.provider === "huggingface" ? `${m.route} · unpinned` : m.route;
}

/** e.g. `qwen3.5-9b · llamacpp · ≤2 turns at once · ↑151k ↓11k · $0` */
function summary(snap: SwarmSnapshot, policy: SwarmPolicy) {
	const m = snap.plan.model;
	const mixed = snap.members.some(
		({ model: r }) => r && (r.provider !== m.provider || fullModelId(r) !== fullModelId(m)),
	);
	const incomplete = snap.members.some((x) => x.costIncomplete || x.model?.priceKnown === false);
	const cost = incomplete ? "cost incomplete" : usd(totals(snap.members).costUsd);
	const spend = policy.budgetUsd ? `${cost} of ${usd(policy.budgetUsd)}` : cost;
	return { mixed, spend, incomplete };
}
export function modelLine(t: Th, snap: SwarmSnapshot, policy: SwarmPolicy, width: number): string {
	const m = snap.plan.model;
	const u = totals(snap.members);
	const { mixed, spend, incomplete } = summary(snap, policy);
	const parts = [
		...(mixed ? ["mixed models"] : [fullModelId(m), routeLabel(m)]),
		`≤${policy.maxActiveTurns} turns at once`,
		`↑${tokens(promptTokens(u))} ↓${tokens(u.output)}`,
		spend,
	];
	if (incomplete) parts.unshift(parts.pop()!);
	return clip(t.fg("dim", parts.join(" · ")), width);
}

/** Short form for title bars: model id, route and spend. */
export function modelSummary(snap: SwarmSnapshot, policy: SwarmPolicy): string {
	const { mixed, spend } = summary(snap, policy);
	if (mixed) return `mixed models · ${spend}`;
	return `${fullModelId(snap.plan.model)} · ${snap.plan.model.route} · ${spend}`;
}
