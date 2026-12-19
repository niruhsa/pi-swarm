import { fullModelId, type RouteView, type Usage } from "./types.ts";

export const requestReserve = (r: RouteView) => (20000 * r.price.input + 2000 * r.price.output) / 1e6;
const identity = (r: RouteView) => JSON.stringify([r.provider, fullModelId(r)]);

/** Shared by planning, the coordinator, and every child generation. No await between test and debit. */
export class ModelBudget {
	private readonly peaks = new Map<string, number>();
	private readonly pending = new Map<string, { route: RouteView; amount: number }>();
	private readonly used = new Set<string>();
	spent = 0;
	incomplete = false;
	constructor(readonly capUsd?: number) {}
	get outstanding() {
		let total = 0;
		for (const { amount } of this.pending.values()) total += amount;
		return total;
	}
	estimate(key: string) {
		return this.pending.get(key)?.amount ?? 0;
	}
	private next(route: RouteView) {
		return Math.max(requestReserve(route), this.peaks.get(identity(route)) ?? 0);
	}
	canReserve(route: RouteView) {
		return (
			this.capUsd === undefined || (route.priceKnown && this.spent + this.outstanding + this.next(route) < this.capUsd)
		);
	}
	reserve(key: string, route: RouteView) {
		if (this.used.has(key) || !this.canReserve(route)) return false;
		this.used.add(key);
		this.pending.set(key, { route, amount: this.next(route) });
		if (!route.priceKnown) this.incomplete = true;
		return true;
	}
	cancelUnsent(key: string) {
		this.pending.delete(key);
	}
	settle(key: string, usage: Usage | undefined) {
		const hold = this.pending.get(key);
		if (!hold || !usage || !Number.isFinite(usage.costUsd) || usage.costUsd < 0) return;
		this.pending.delete(key);
		this.charge(hold.route, usage);
	}
	/** Pi's total includes cache writes, reads and tier adjustments. */
	charge(route: RouteView, usage: Usage) {
		const id = identity(route);
		this.spent += usage.costUsd;
		this.peaks.set(id, Math.max(this.peaks.get(id) ?? 0, usage.costUsd));
	}
}
