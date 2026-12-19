import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { bindRoutes, estimateRoster, resolveRoute, routeViews } from "../src/models.ts";
import { buildPlan, hostedModelFrom, preflight, savedPlanInput } from "../src/plan.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { fullModelId } from "../src/types.ts";

const original = { provider: "llamacpp", id: "qwen3.5-9b" };
const worker = { provider: "llamacpp", id: "paid" };
const reviewer = { provider: "huggingface", id: "org/review:wafer" };
function registry(overrides = {}, auth = true, oauth = false, extension = false) {
	return {
		find: (provider: string, id: string) =>
			id === "absent"
				? undefined
				: {
						provider,
						id,
						baseUrl: "http://127.0.0.1:8080/v1",
						api: "openai-completions",
						contextWindow: 65536,
						maxTokens: 16384,
						cost: id === "paid" ? { input: 1, output: 2 } : { input: 0, output: 0 },
						...overrides,
					},
		hasConfiguredAuth: () => auth,
		isUsingOAuth: () => oauth,
		getProviderAuthStatus: () => ({ source: "models_json_key" }),
		getRegisteredProviderIds: () => (extension ? ["llamacpp"] : []),
	} as unknown as ExtensionContext["modelRegistry"];
}
const plan = buildPlan(
	{ id: "test", goal: "test", members: ["a", "b"].map((id) => ({ id, role: "worker", brief: id })) },
	hostedModelFrom(original),
);
it("binds only present roles and counts both workers", () => {
	const models = routeViews(
		bindRoutes(
			plan.members,
			original,
			{ ...DEFAULT_POLICY, roleModels: { worker, reviewer: { ...reviewer, id: "absent" } } },
			registry(),
		),
	);
	expect(Object.keys(models)).toEqual(["coordinator", "worker"]);
	expect(estimateRoster(plan.members, models)).toBeCloseTo(0.152);
	expect(() => preflight({ ...plan, models: { ...models, worker: undefined } })).toThrow();
});
it("round-trips a separate pinned reviewer and discards a saved grant", () => {
	const models = routeViews(
		bindRoutes(
			[...plan.members, { ...plan.members[1]!, role: "reviewer" }],
			original,
			{ ...DEFAULT_POLICY, roleModels: { reviewer } },
			registry(),
		),
	);
	expect(fullModelId(models.reviewer!)).toBe("org/review:wafer");
	expect(models.reviewer?.exposure).not.toBe("local");
	expect(savedPlanInput({ ...plan, models, approved: true })).not.toHaveProperty("models");
});
it("trusts only fixed loopback, never labels unknown prices free", () => {
	expect(resolveRoute(original, registry()).view.exposure).toBe("local");
	for (const reg of [
		registry({ baseUrl: "https://127.0.0.1.example.com/v1?token=secret" }),
		registry({}, true, true),
		registry({}, true, false, true),
		registry({ api: "custom" }),
	]) {
		const { view } = resolveRoute(original, reg);
		expect(view.exposure).not.toBe("local");
		expect(view.priceKnown).toBe(false);
		expect(JSON.stringify(view)).not.toContain("secret");
	}
	expect(
		estimateRoster(plan.members, {
			coordinator: resolveRoute(original, registry()).view,
			worker: resolveRoute(worker, registry({ cost: undefined })).view,
		}),
	).toBeUndefined();
});
it("rejects virtual, absent and unauthenticated selections", () => {
	for (const reg of [registry({ api: "pi-virtual" }), registry({}, false)])
		expect(() => resolveRoute(worker, reg)).toThrow();
	expect(() => resolveRoute({ ...worker, id: "absent" }, registry())).toThrow();
});
