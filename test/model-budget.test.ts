import { expect, it } from "vitest";
import { ModelBudget } from "../src/model-budget.ts";
import { type RouteView, ZERO_USAGE } from "../src/types.ts";

const cheap: RouteView = {
	provider: "local",
	model: "a",
	route: "loopback",
	priceKnown: true,
	exposure: "local",
	contextWindow: 100000,
	maxOutputTokens: 4000,
	price: { input: 1, output: 2 },
};
const expensive = { ...cheap, model: "b", price: { input: 2, output: 4 } };
const free = { ...cheap, model: "c", price: { input: 0, output: 0 } };
it("reserves each physical request once while permitting free work", () => {
	const b = new ModelBudget(0.06);
	expect(b.reserve("w1", cheap)).toBe(true);
	expect(b.reserve("w1", cheap)).toBe(false);
	expect(b.reserve("w2", expensive)).toBe(false);
	b.settle("w1", { ...ZERO_USAGE, costUsd: 0.01 });
	b.settle("w1", { ...ZERO_USAGE, costUsd: 0.04 });
	expect(b.reserve("w2", expensive)).toBe(true);
	expect(b.reserve("retry", cheap)).toBe(false);
	expect(b.reserve("free", free)).toBe(true);
	b.cancelUnsent("w2");
	expect(b.reserve("compact", cheap)).toBe(true);
});
it("retains missing estimates, reconciles failures and learns route peaks", () => {
	const b = new ModelBudget(0.07);
	expect(b.reserve("lost", cheap)).toBe(true);
	b.settle("lost", undefined);
	expect(b.outstanding).toBeCloseTo(0.024);
	expect(b.canReserve(expensive)).toBe(false);
	b.settle("lost", { ...ZERO_USAGE, cacheWrite: 1200, costUsd: 0.04 });
	expect(b.spent).toBe(0.04);
	expect(b.outstanding).toBe(0);
	expect(b.canReserve(cheap)).toBe(false);
	expect(b.canReserve(free)).toBe(true);
});
it("rejects exact cap and unknown prices unless uncapped", () => {
	expect(new ModelBudget(0.024).canReserve(cheap)).toBe(false);
	const unknown = { ...free, priceKnown: false };
	expect(new ModelBudget(10).canReserve(unknown)).toBe(false);
	const b = new ModelBudget();
	expect(b.reserve("u", unknown)).toBe(true);
	expect(b.incomplete).toBe(true);
});
