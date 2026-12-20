import { expect, it } from "vitest";
import {
	actionsFor,
	checkMonitor,
	checkProgress,
	DEFAULT_PROGRESS,
	DEFAULT_RULES,
	type MonitorInput,
	ProgressTracker,
	progressRules,
} from "../src/controller/monitor.ts";

const input: MonitorInput = {
	now: 1000,
	members: [{ id: "api", state: "waiting", lastProgressAt: 800, failedCalls: ["bash", "bash", "bash"], unread: [] }],
	done: false,
	posts: [],
};

it("preserves the legacy API, independent defaults and disabled/done results", () => {
	expect(DEFAULT_RULES).toEqual({ silentMs: 300000, repeatedFailures: 3, unreadMs: 60000 });
	expect(checkMonitor(input)).toEqual({
		rewake: [],
		key: "api:same failing tool call ≥ 3×",
		stall: {
			member: "api",
			detectedAt: 1000,
			silentForMs: 200,
			summary: "@api hasn't posted for 1m and repeated the same failing call (bash).",
			rules: ["same failing tool call ≥ 3×"],
			waitingOn: {},
			unread: [],
			actions: actionsFor("api", []),
		},
	});
	expect(checkMonitor({ ...input, done: true })).toEqual({ rewake: [] });
	expect(DEFAULT_PROGRESS).toEqual({
		failedRevisions: 3,
		confirmMs: 30000,
		minTokens: 32000,
		minReplies: 6,
		questionWindowMs: 1200000,
	});
	expect(
		progressRules({
			failedRevisions: 9,
			confirmMs: 0,
			minReplies: 1,
			minTokens: 1.2,
			questionWindowMs: Number.MAX_SAFE_INTEGER + 1,
		}),
	).toEqual(DEFAULT_PROGRESS);
	expect(progressRules({ failedRevisions: 2, minReplies: 12, minTokens: 1 })).toEqual({
		...DEFAULT_PROGRESS,
		failedRevisions: 2,
		minReplies: 12,
		minTokens: 1,
	});
	const facts = new ProgressTracker().facts({ mono: 0, coordinatorAt: 0, members: [] });
	expect(checkProgress(input)).toEqual([]);
	expect(checkProgress(input, facts, { ...DEFAULT_RULES, progress: false })).toEqual([]);
	expect(checkProgress({ ...input, done: true }, facts)).toEqual([]);
});

import {
	type CheckObservation,
	type ProgressEvent,
	type ProgressLive,
	reportedTest,
	waitEdge,
} from "../src/controller/monitor.ts";
import type { BoardEntry } from "../src/types.ts";

const api = { member: "api", generation: 1 };
const tasks = [{ id: "T-1", owner: "api", version: 1, ready: true, waitingOn: [] }];
function trace() {
	const tracker = new ProgressTracker();
	let ordinal = 0;
	const live: ProgressLive = {
		mono: 100,
		coordinatorAt: 1100,
		tasks,
		members: ["tests", "api", "x", "a"].map((id) => ({
			id,
			generation: 1,
			role: "worker",
			turn: 1,
			available: true,
			active: false,
			queued: false,
			pending: false,
			assigned: false,
			compacting: false,
		})),
	};
	const send = (event: ProgressEvent) => tracker.record({ ...event, ordinal: ++ordinal, mono: live.mono });
	const activity = {
		...input,
		members: live.members.map((m) => ({ ...input.members[0]!, id: m.id, failedCalls: [] })),
	};
	const facts = () => tracker.facts(live);
	const hits = () => checkProgress(activity, facts());
	const reply = (request: string, amount = 5000) => send({ type: "reply", ...api, request, input: amount, output: 0 });
	const decision = (n: number, text: string, revision = 1, taskIds = ["T-1"]) =>
		send({ type: "knowledge", decision: true, id: `K-${n}`, revision, sourcePost: n + 3, text, taskIds });
	const park = (member: string, to: string, turn = 1, aborted = false) => {
		const actor = { member, generation: 1, turn };
		send({
			type: "park",
			...actor,
			edge: waitEdge(
				`waiting for @${to}`,
				actor,
				turn,
				live.members.map((m) => m.id),
			),
		});
		send({ type: "settle", ...actor, aborted });
	};
	const fail = (n: number, over: Partial<CheckObservation> = {}) => {
		const attemptId = `E-${n}`;
		send({
			type: "check",
			receipt: {
				checkId: "probe",
				attemptId,
				definitionId: "d",
				delivery: String(n),
				member: "tests",
				scope: ["AC-1 r1"],
				taskIds: ["T-1"],
				failed: true,
				test: "one",
				...over,
			},
		});
		live.currentFailures = [attemptId];
	};
	const edit = (n: number, member = n % 2 ? "api" : "tests", after = n % 2 ? "Y" : "X") => {
		live.tip = String(n);
		send({
			type: "edits",
			batch: {
				member,
				generation: 1,
				taskId: member === "api" ? "T-1" : "T-2",
				version: n + 1,
				tip: String(n),
				parent: String(n - 1),
				changes: ["z", "b", "a", "d"].map((path) => ({ path, before: n % 2 ? "X" : "Y", after })),
			},
		});
	};
	return { live, send, hits, activity, facts, reply, decision, park, fail, edit };
}

it("requires distinct deliveries in an uninterrupted series with an unambiguous reported test", () => {
	const { live, hits, fail } = trace();
	fail(1);
	fail(3);
	expect(hits()).toEqual([]);
	fail(5);
	const [hit] = hits();
	expect(hit!.stall.diagnosis).toMatchObject({
		kind: "repeat-check",
		evidence: { sameTest: true, attempts: [{ attemptId: "E-1" }, { attemptId: "E-3" }, { attemptId: "E-5" }] },
	});
	expect(hit!.stall.actions).toEqual([]);
	expect(hit!.stall.silentForMs).toBe(0);
	expect(hits()).toEqual([hit]);
	live.currentFailures = [];
	expect(hits()).toEqual([]);
	fail(6);
	expect(hits()[0]!.key).toBe(hit!.key);
	live.checking = true;
	expect(hits()).toEqual([]);
	live.checking = false;
	live.excluded = ["E-3"];
	expect(hits()).toEqual([]);
	live.excluded = [];
	live.issues = [{ id: "BUG-2", failureId: "E-6", stage: "diagnose", diagnosisUsed: false }];
	expect(hits()[0]!.stall.diagnosis.recommendation).toContain("list_corrections");
	fail(7, { failed: false });
	expect(hits()).toEqual([]);
	for (const n of [8, 9, 10]) fail(n, { test: undefined });
	expect(hits()[0]!.key).not.toBe(hit!.key);
	expect(hits()[0]!.stall.summary).toContain("same approved check");
});
it("retains only complete matching TAP pairs and never exposes case names", () => {
	const prefix = "TAP version 13\n# Subtest: secret\nnot ok 1 - secret";
	const id = reportedTest(`${prefix}\n  ---`);
	expect(id).toMatch(/^[a-f0-9]{64}$/);
	for (const bad of [
		prefix,
		`${prefix}x\n`,
		`${prefix}\n# Subtest: second\n`,
		`other\n${prefix}\n`,
		`${prefix.replaceAll("secret", "x".repeat(300))}\n`,
	])
		expect(reportedTest(bad)).toBeUndefined();
});
it("breaks on changed bindings, inputs, named case, stale failure, same identity and classifications", () => {
	for (const changed of [
		{ definitionId: "other" },
		{ scope: ["AC-1 r2"] },
		{ dependencyEpoch: 2 },
		{ test: "two" },
		{ failed: false },
		{ delivery: "1" },
	]) {
		const { fail, hits } = trace();
		fail(1);
		fail(2, changed);
		fail(3);
		expect(hits()).toEqual([]);
	}
	for (const delivery of ["commit", "manifest"]) {
		const { fail, hits } = trace();
		for (const n of [1, 2, 3]) fail(n, { delivery });
		expect(hits()).toEqual([]);
	}
});

it("groups inverse paths and keeps the series anchor as the three-tip window slides", () => {
	const { live, hits, edit, send, facts } = trace();
	edit(1);
	edit(2);
	expect(hits()).toEqual([]);
	edit(3);
	const first = hits()[0]!;
	expect(first.stall.diagnosis).toMatchObject({
		kind: "edit-reversal",
		evidence: { paths: ["a", "b", "d"], omitted: 1 },
	});
	edit(3);
	expect(hits()).toEqual([first]);
	edit(4);
	expect(hits()[0]!.key).toBe(first.key);
	expect(facts().batches).toHaveLength(3);
	live.tip = "other";
	expect(hits()).toEqual([]);
	send({ type: "invalidate", tasks: ["T-1"] });
	edit(5);
	edit(6);
	expect(hits()).toEqual([]);
	edit(7);
	expect(hits()[0]!.key).not.toBe(first.key);
	send({ type: "invalidate", path: "a" });
	expect(hits()[0]!.stall.diagnosis.evidence).toMatchObject({ paths: ["b", "d", "z"], omitted: 0 });
	edit(7, "tests");
	expect(hits()).toEqual([]);
});
it("ignores one reporter, forward edits and gaps", () => {
	for (const kind of ["reporter", "forward", "gap"]) {
		const { edit, hits, send } = trace();
		edit(1);
		edit(2, kind === "reporter" ? "api" : "tests", kind === "forward" ? "Z" : "X");
		if (kind === "gap") send({ type: "edits" });
		edit(3);
		expect(hits()).toEqual([]);
	}
});

it("canonicalizes two and three member cycles, never a tail, proposal or scheduled wake", () => {
	const { park, live, hits, send, activity } = trace();
	park("a", "tests");
	park("api", "tests");
	park("tests", "api", 1, true);
	expect(hits()).toEqual([]);
	park("tests", "api");
	const first = hits()[0]!;
	expect(first.stall.waitingOn).toEqual({ api: "@tests", tests: "@api" });
	expect(first.stall.summary).toContain("api → tests → api");
	live.members.reverse();
	expect(hits()).toEqual([first]);
	const m = live.members.find((m) => m.id === "api")!;
	for (const flag of ["pending", "queued", "active", "compacting"] as const) {
		m[flag] = true;
		expect(hits()).toEqual([]);
		m[flag] = false;
	}
	m.available = false;
	expect(hits()).toEqual([]);
	m.available = true;
	activity.members[0]!.unread = [99];
	expect(hits()).toEqual([]);
	activity.members[0]!.unread = [];
	send({ type: "unread", ...api });
	expect(hits()).toEqual([]);
	m.turn = 2;
	park("api", "x", 2);
	park("x", "tests");
	expect(hits()[0]!.stall.summary).toContain("api → x → tests → api");
	expect(hits()[0]!.key).not.toBe(first.key);
	send({ type: "turn", ...api });
	expect(hits()).toEqual([]);
});
it("accepts only a whole park reason or a unique unresolved hard wait with current versions", () => {
	const { send, hits, park, live } = trace();
	const roster = ["api", "tests"];
	const rows = [
		{ ...tasks[0]!, waitingOn: ["T-2"] },
		{ ...tasks[0]!, id: "T-2", owner: "tests" },
	];
	for (const reason of [
		"@tests",
		"waiting for @tests and @x",
		"waiting for @api",
		"waiting for @unknown",
		"waiting for T-2",
	])
		expect(waitEdge(reason, api, 1, roster, tasks)).toBeUndefined();
	expect(waitEdge("waiting for T-2", api, 1, roster, [...rows, rows[0]!])).toBeUndefined();
	live.tasks = rows;
	send({ type: "park", ...api, turn: 1, edge: waitEdge("waiting for T-2", api, 1, roster, rows) });
	park("tests", "api");
	expect(hits()).toEqual([]);
	send({ type: "settle", ...api, turn: 1, aborted: false });
	expect(hits()).toHaveLength(1);
	rows[1]!.version++;
	expect(hits()).toEqual([]);
});

it("counts only distinct valid replies and resets only on relevant new progress", () => {
	const { reply, hits, send, live, facts } = trace();
	for (let n = 0; n < 5; n++) reply(String(n), 6000);
	reply("4");
	reply("negative", -1);
	reply("invalid", NaN);
	reply("cache", 0);
	expect(hits()).toEqual([]);
	send({ type: "milestone", member: "tests", generation: 1, label: "unrelated" });
	reply("5", 2000);
	const first = hits()[0]!;
	expect(first.stall.diagnosis).toMatchObject({ kind: "no-progress", evidence: { input: 32000, replies: 6 } });
	expect(first.stall.actions.map((a) => a.key)).toEqual(["o", "d", "n", "c", "k"]);
	live.tasks = [{ ...tasks[0]!, ready: false }];
	expect(hits()).toEqual([]);
	live.tasks = tasks;
	for (let n = 6; n < 20; n++) reply(String(n));
	expect(facts().windows[0]!.replies).toHaveLength(12);
	expect(hits()[0]!.key).toBe(first.key);
	const milestone = { type: "milestone", ...api, label: "proof", slot: "probe", identity: "pass" } as const;
	send(milestone);
	expect(hits()).toEqual([]);
	reply("large", 50000);
	expect(hits()).toEqual([]);
	send(milestone);
	for (let n = 0; n < 5; n++) reply(`new${n}`);
	expect(hits()[0]!.key).not.toBe(first.key);
	send({ type: "milestone", ...api, label: "context compacted" });
	expect(hits()).toEqual([]);
});
it("requires three matching reads inside an unassigned window, excludes system traffic", () => {
	const { reply, hits, live, send } = trace();
	live.tasks = undefined;
	for (let n = 0; n < 6; n++) reply(String(n), 5400);
	for (let n = 1; n <= 3; n++) {
		expect(hits()).toEqual([]);
		send({
			type: "delivery",
			...api,
			turn: 1,
			read: true,
			entries: [{ from: "system", kind: "alert", text: "", to: [], seq: n, ts: 1 }],
		});
	}
	expect(hits()).toHaveLength(1);
	send({ type: "revoke", ...api });
	expect(hits()).toEqual([]);
});

it("compares only active decisions with intersecting scope and strict clauses", () => {
	const { decision, hits } = trace();
	decision(1, "wire.format = json");
	decision(2, "wire.format = csv", 1, ["T-2"]);
	decision(3, "wire.format=json");
	expect(hits()).toEqual([]);
	decision(2, "wire.format=csv", 2);
	const [first] = hits();
	expect(first!.stall.diagnosis.taskIds).toEqual(["T-1"]);
	expect(JSON.stringify(first)).not.toContain("csv");
	decision(2, "wire.format = csv", 1);
	decision(4, "other = x");
	expect(hits()).toEqual([first]);
	decision(2, "wire.format=json", 3);
	expect(hits()).toEqual([]);
	decision(2, "wire.format=csv", 4);
	expect(hits()[0]!.key).not.toBe(first!.key);
	decision(2, "For example wire.format=csv", 5);
	expect(hits()).toEqual([]);
	decision(5, "Parser must trim input", 1, []);
	decision(6, "Parser must not trim input or must trim output");
	expect(hits()).toEqual([]);
	decision(6, "Parser   must not trim input.", 2);
	expect(hits()).toHaveLength(1);
	decision(6, "“Parser must not trim input”", 3);
	expect(hits()).toEqual([]);
});

const message = (seq: number, from: string, text: string, ref?: number): BoardEntry => ({
	from,
	seq,
	text,
	ts: 50 - seq,
	kind: "message",
	ref,
	to: [from === "api" ? "coordinator" : "api"],
});
it("observes a concrete answer on the page before counting two distinct later turns", () => {
	const { send, hits, live, decision } = trace();
	decision(1, "wire.format=json");
	const ask = (seq: number, turn: number, text = "@coordinator Port 12?") =>
		send({ type: "question", ...api, owned: ["T-1"], entry: message(seq, "api", text), turn });
	ask(12, 1);
	const answer = message(13, "coordinator", "@api Use 12 per K-1", 12);
	send({ type: "answer", entry: answer });
	ask(14, 2);
	ask(15, 3);
	send({ type: "delivery", ...api, entries: [answer], read: true, turn: 4 });
	ask(17, 4, "Port   12?");
	ask(18, 4);
	ask(19, 6, "Port 13?");
	expect(hits()).toEqual([]);
	ask(21, 7);
	const [first] = hits();
	expect(first!.stall.diagnosis.evidence).toEqual({ question: 12, answer: 13, repeats: [17, 21], decisions: ["K-1"] });
	expect(JSON.stringify(first)).not.toContain("Port");
	expect(hits()).toEqual([first]);
	decision(1, "wire.format=csv", 2);
	expect(hits()).toEqual([]);
	ask(22, 8);
	const next = message(23, "coordinator", "Choose 13", 22);
	send({ type: "answer", entry: next });
	send({ type: "delivery", ...api, turn: 9, entries: [next], read: false });
	ask(24, 10);
	ask(25, 11);
	expect(hits()[0]!.key).not.toBe(first!.key);
	live.mono += 1200000;
	expect(hits()).toEqual([]);
});
it("never infers a delivered answer from a cursor jump, wrong recipient, quote or bare reference", () => {
	for (const item of ["jump", "wrong", "quote", "question", "ref", "assignment"]) {
		const { send, hits } = trace();
		const ask = (seq: number) =>
			send({ type: "question", ...api, turn: seq, owned: [], entry: message(seq, "api", "Port?") });
		ask(1);
		const answer = message(
			2,
			"coordinator",
			item === "quote" ? "> Use 12" : item === "question" ? "Use 12?" : "Use 12",
			item === "ref" ? 99 : 1,
		);
		if (item === "wrong") {
			answer.to = ["x"];
			answer.wake = ["api"];
		}
		send({ type: "answer", entry: answer });
		send({ type: "delivery", ...api, entries: item === "jump" ? [] : [answer], read: true, turn: 2 });
		if (item === "assignment") send({ type: "milestone", ...api, label: "assignment" });
		ask(3);
		ask(4);
		expect(hits()).toEqual([]);
	}
});
it("evaluates detached frozen inputs deterministically and orders simultaneous candidates", () => {
	const { decision, park, fail, edit, reply, activity, facts } = trace();
	decision(1, "x=1");
	decision(2, "x=2");
	park("api", "tests");
	park("tests", "api");
	for (let n = 1; n <= 6; n++) {
		reply(String(n), 6000);
		if (n <= 3) {
			fail(n);
			edit(n);
		}
	}
	const copy = facts();
	Object.freeze(copy.windows);
	Object.freeze(copy.decisions);
	Object.freeze(copy.members);
	const result = checkProgress(activity, Object.freeze(copy));
	expect(result.map((f) => f.stall.diagnosis.kind)).toEqual([
		"wait-cycle",
		"decision-conflict",
		"repeat-check",
		"edit-reversal",
		"no-progress",
	]);
	expect(checkProgress(activity, copy)).toEqual(result);
	expect(checkProgress({ ...activity, done: true }, copy)).toEqual([]);
	expect(checkProgress(activity, copy, { ...DEFAULT_RULES, progress: false })).toEqual([]);
	copy.batches.length = 0;
	expect(checkProgress(activity, facts())).toEqual(result);
});
