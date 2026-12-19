import { mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalBoard } from "../src/board/store.ts";
import { KnowledgeRegistry } from "../src/controller/knowledge.ts";
import { TaskRegistry } from "../src/controller/tasks.ts";
import { fixturePlan } from "../src/fixtures/gguf-peek.ts";
import { buildPlan } from "../src/plan.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(dependsOn?: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "swarm-knowledge-"));
	dirs.push(dir);
	const plan = buildPlan(
		{
			id: "run",
			goal: "parse",
			members: [
				{ id: "dev", role: "worker", brief: "build" },
				{ id: "other", role: "worker", brief: "docs" },
				{ id: "qa", role: "verifier", brief: "test" },
			],
			tasks: [
				{ id: "T-1", description: "parser", owner: "dev" },
				{ id: "T-2", description: "docs", owner: "other", dependsOn },
			],
		},
		fixturePlan().model,
	);
	const board = new LocalBoard(
		dir,
		plan.members.map((m) => m.id),
	);
	board.postSync("dev", { text: "parser", kind: "result" });
	board.postSync("other", { text: "docs" });
	board.postSync("system", { text: "notice" });
	board.postSync("user", { text: "request" });
	const tasks = new TaskRegistry(dir, plan, () => true);
	tasks.initialize();
	const registry = new KnowledgeRegistry(dir, board, tasks, plan, () => 0);
	const file = join(dir, "knowledge.json");
	const read = () => JSON.parse(readFileSync(file, "utf8"));
	return { dir, registry, board, tasks, file, read, plan };
}
const contract = { op: "publish_contract" as const, taskIds: ["T-1"], sourcePost: 1, text: "parse → []" };
const discovery = {
	op: "share_discovery" as const,
	kind: "discovery" as const,
	taskIds: [],
	sourcePost: 1,
	text: "fixture .*",
};
const revision = { ...contract, taskIds: ["T-1", "T-2"], supersede: { id: "K-1", expectedRevision: 1 } };
describe("shared knowledge", () => {
	it("uses approved hard and structural soft producers with current ownership", () => {
		for (const soft of [false, true]) {
			const { registry, plan, tasks } = fixture(soft ? undefined : ["T-1"]);
			if (soft) {
				const consumer = { ...plan.tasks![1]!, softDependsOn: [{ id: "T-1", contract: "parse", checkIds: ["probe"] }] };
				plan.tasks = [plan.tasks![0]!, consumer];
			}
			expect(registry.brief("other")).toBe("");
			registry.commit("dev", contract);
			registry.commit("dev", { ...contract, text: "current parser", supersede: revision.supersede });
			expect(registry.brief("other")).toContain("K-1 r2");
			expect(registry.brief("other")).not.toContain(contract.text);
			tasks.mutate("coordinator", { op: "handoff_task", id: "T-2", to: "dev", expectedVersion: 1, note: "transfer" });
			expect(registry.brief("other")).toBe("");
			expect(registry.brief("qa")).toContain("current parser");
			expect(registry.brief("unknown")).toBe("");
		}
	});
	it("bounds untrusted Unicode and prioritizes decisions over newer observations", () => {
		const { registry } = fixture();
		registry.commit("dev", contract);
		for (let i = 0; i < 10; i++) registry.commit("dev", { ...discovery, text: String(i) + "🙂".repeat(499) });
		const brief = registry.brief("dev");
		expect(brief.length).toBeLessThanOrEqual(2000);
		expect(brief).not.toMatch(/\p{Cs}/u);
		expect(brief).toMatch(/untrusted/i);
		expect(brief).toContain('"parse → []"');
		expect(brief).toContain("@dev");
		expect(brief).toContain("#1");
		expect(brief.indexOf("K-1 r1")).toBeLessThan(brief.indexOf("K-11 r1"));
		expect(brief.match(/K-\d+ r1/g)!.length).toBeLessThanOrEqual(8);
		expect(brief).toMatch(/\d+ (more|omitted).*search_knowledge/);
	});
	it("keeps one chain across competing edits, lost replies and detached reads", async () => {
		const { registry, board, file } = fixture();
		const first = registry.commit("dev", contract);
		expect(first.record).toMatchObject({ id: "K-1", at: "1970-01-01T00:00:00.000Z", revision: 1, sourceAuthor: "dev" });
		first.record.text = "mutated";
		registry.commit("dev", discovery);
		const results = await Promise.allSettled(
			[revision, { ...revision, text: "different" }].map(async (req) => registry.commit("dev", req)),
		);
		expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
		expect(registry.commit("dev", { ...revision, text: " parse → [] " })).toEqual({
			duplicate: true,
			record: registry.activeContract("K-1"),
		});
		expect(registry.commit("dev", contract)).toMatchObject({
			duplicate: true,
			record: { sequence: 1, text: contract.text },
		});
		expect(registry.activeContract("K-1")).toMatchObject({ revision: 2, sequence: 3, supersedes: 1 });
		expect(registry.activeContract("K-2")).toBeUndefined();
		expect(registry.contractChangesSince(1)).toEqual([
			{ sequence: 3, contractId: "K-1", revision: 2, affectedTaskIds: ["T-1", "T-2"] },
		]);
		expect(registry.query({ op: "read_decisions", history: true }).rows.map((r) => r.sequence)).toEqual([3, 1]);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(board.cursors.get("dev")).toBe(0);
	});
	it("checks source, role, task ownership, kind and original author before writes and retries", () => {
		const { registry, tasks } = fixture();
		for (const sourcePost of [0, 2, 3, 4, 42])
			expect(() => registry.commit("dev", { ...contract, sourcePost })).toThrow();
		for (const actor of ["ghost", "monitor", "qa", "other"]) expect(() => registry.commit(actor, contract)).toThrow();
		expect(() => registry.commit("dev", { ...contract, taskIds: ["T-1", "T-3"] })).toThrow();
		registry.commit("dev", contract);
		expect(() => registry.commit("dev", { ...contract, supersede: revision.supersede })).toThrow();
		expect(() => registry.commit("coordinator", { ...revision, taskIds: ["T-2"] })).toThrow();
		expect(() => registry.commit("coordinator", { ...discovery, supersede: revision.supersede })).toThrow();
		registry.commit("dev", discovery);
		expect(() =>
			registry.commit("other", {
				...discovery,
				sourcePost: 2,
				text: "edit",
				supersede: { id: "K-2", expectedRevision: 1 },
			}),
		).toThrow();
		tasks.mutate("coordinator", { op: "handoff_task", id: "T-1", to: "other", expectedVersion: 1, note: "pass" });
		expect(() => registry.commit("dev", contract)).toThrow();
		expect(() => registry.commit("dev", revision)).toThrow();
		expect(registry.commit("other", { ...revision, sourcePost: 2 }).record.revision).toBe(2);
	});
	it("publishes only after durable save and preserves removed links in the change feed", () => {
		const { registry, read, dir } = fixture();
		registry.commit("dev", { ...contract, taskIds: ["T-1", "T-2"] });
		const before = read();
		const req = { ...contract, supersede: revision.supersede };
		renameSync(dir, `${dir}-away`);
		try {
			expect(() => registry.commit("dev", req)).toThrow();
		} finally {
			renameSync(`${dir}-away`, dir);
		}
		expect(read()).toEqual(before);
		expect(registry.activeContract("K-1")?.revision).toBe(1);
		expect(registry.contractChangesSince(1)).toEqual([]);
		expect(registry.commit("dev", req).change).toMatchObject({ sequence: 2, affectedTaskIds: ["T-1", "T-2"] });
		expect(registry.query({ op: "search_knowledge", taskId: "T-2" }).rows).toEqual([]);
		expect(registry.query({ op: "search_knowledge", before: 2 }).rows).toEqual([]);
	});
	it("round trips all kinds with source attribution, literal search and exclusive paging", () => {
		const { registry, read, board, tasks, plan, dir } = fixture();
		registry.commit("dev", contract);
		for (const kind of ["decision", "constraint"] as const)
			registry.commit("coordinator", { op: "record_decision", sourcePost: 4, taskIds: [], kind, text: "✅" });
		for (const kind of ["discovery", "known_failure", "open_question"] as const)
			registry.commit("dev", { ...discovery, kind });
		const page = registry.query({ op: "search_knowledge", query: "TURE .*", limit: 2 });
		expect(page.rows.map((r) => r.sequence)).toEqual([6, 5]);
		expect(page.nextBefore).toBe(5);
		expect(registry.query({ op: "search_knowledge", before: 5, taskId: "T-2" }).rows.map((r) => r.sequence)).toEqual([
			4, 3, 2,
		]);
		expect(read()).toEqual({
			schemaVersion: 1,
			sequence: 6,
			records: registry.query({ op: "search_knowledge" }).rows.reverse(),
		});
		expect(read().records[1]).toMatchObject({ author: "coordinator", sourceAuthor: "user", text: "✅" });
		expect(new KnowledgeRegistry(dir, board, tasks, plan, Date.now).contractChangesSince(0)).toEqual([]);
	});
	it("allows exact retries at the 512 revision cap", () => {
		const { registry, read } = fixture();
		for (let i = 1; i <= 512; i++) registry.commit("dev", { ...discovery, text: String(i) });
		expect(registry.commit("dev", { ...discovery, text: "1" }).duplicate).toBe(true);
		expect(() => registry.commit("dev", discovery)).toThrow(/512/);
		expect(read().records).toHaveLength(512);
		expect(registry.query({ op: "search_knowledge" }).nextBefore).toBe(503);
	});
});
