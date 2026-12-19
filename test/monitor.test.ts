import { describe, expect, it } from "vitest";
import { checkMonitor, DEFAULT_RULES, type MemberActivity, type MonitorInput } from "../src/controller/monitor.ts";
import type { BoardEntry } from "../src/types.ts";

const MIN = 60_000;
const NOW = 100 * MIN;

const post = (seq: number, from: string, to: string[], ts: number, text = "x"): BoardEntry => ({
	seq,
	ts,
	from,
	to,
	kind: "message",
	text,
});
const member = (id: string, over: Partial<MemberActivity> = {}): MemberActivity => ({
	id,
	state: "waiting",
	lastProgressAt: NOW,
	failedCalls: [],
	unread: [],
	...over,
});
const input = (members: MemberActivity[], posts: BoardEntry[] = [], done = false): MonitorInput => ({
	now: NOW,
	members,
	posts,
	done,
});

describe("checkMonitor", () => {
	it("is quiet while work progresses, including a slow successful tool", () => {
		const posts = [post(1, "verifier", ["worker-1"], NOW - 2 * MIN)];
		const f = checkMonitor(
			input([member("worker-1", { state: "tool", lastProgressAt: NOW - 4 * MIN }), member("verifier")], posts),
		);
		expect(f).toEqual({ rewake: [] });
	});

	it("flags a silent member that others are waiting on", () => {
		const posts = [post(1, "verifier", ["worker-1"], NOW - 7 * MIN, "please fix")];
		const f = checkMonitor(
			input([member("worker-1", { state: "working", lastProgressAt: NOW - 6 * MIN }), member("verifier")], posts),
		);
		expect(f.stall?.member).toBe("worker-1");
		expect(f.stall?.rules).toEqual(["no post > 5m"]);
		expect(Object.keys(f.stall?.waitingOn ?? {})).toEqual(["verifier"]);
		expect(f.stall?.summary).toMatch(/@verifier is waiting on @worker-1/);
		expect(f.stall?.actions.map((a) => a.key)).toEqual(["d", "n", "c", "k", "o"]);
	});

	it("flags repeated identical failing tool calls", () => {
		const f = checkMonitor(input([member("worker-2", { state: "working", failedCalls: ["bash", "bash", "bash"] })]));
		expect(f.stall?.rules).toEqual([`same failing tool call ≥ ${DEFAULT_RULES.repeatedFailures}×`]);
		expect(checkMonitor(input([member("worker-2", { failedCalls: ["bash", "edit", "bash"] })])).stall).toBeUndefined();
	});

	it("retries the wake of a parked member with an old unread mention, then alerts", () => {
		const posts = [post(1, "coordinator", ["worker-1"], NOW - 90_000)];
		const first = checkMonitor(input([member("worker-1", { unread: [1] })], posts));
		expect(first.rewake).toEqual(["worker-1"]);
		expect(first.stall).toBeUndefined();
		const later = [post(1, "coordinator", ["worker-1"], NOW - 3 * MIN)];
		const second = checkMonitor(input([member("worker-1", { unread: [1] })], later));
		expect(second.stall?.rules).toEqual(["mention unread > 2m"]);
	});

	it("only retries an unread handoff, never infers dependency wakes from task notices", () => {
		const notices = [
			{ ...post(1, "system", [], NOW - 90000, "T-1 review @verifier"), kind: "system" as const },
			{ ...post(2, "system", ["worker-1"], NOW - 90000, "T-2 handoff"), kind: "system" as const },
		];
		expect(checkMonitor(input([member("worker-1", { unread: [2] }), member("verifier")], notices)).rewake).toEqual([
			"worker-1",
		]);
	});

	it("alerts when every member is parked with nothing unread and the swarm isn't done", () => {
		const posts = [post(1, "worker-1", [], NOW - 6 * MIN)];
		const f = checkMonitor(input([member("worker-1"), member("verifier")], posts));
		expect(f.stall?.rules).toEqual(["no runnable member"]);
		expect(f.key).toBe("idle:1");
		expect(checkMonitor(input([member("worker-1"), member("verifier")], posts, true)).stall).toBeUndefined();
	});

	it("keeps the idle key when the only new post is the monitor's own alert", () => {
		const posts = [post(1, "worker-1", [], NOW - 6 * MIN)];
		const before = checkMonitor(input([member("worker-1"), member("verifier")], posts));
		const alert: BoardEntry = { ...post(2, "monitor", [], NOW - MIN, "Stall: ..."), kind: "alert" };
		const after = checkMonitor(input([member("worker-1"), member("verifier")], [...posts, alert]));
		expect(after.key).toBe(before.key);
	});

	it("gives the same key for the same blocker so it alerts once", () => {
		const m = member("worker-2", { state: "working", failedCalls: ["bash", "bash", "bash"] });
		expect(checkMonitor(input([m])).key).toBe(checkMonitor(input([m])).key);
	});
});
