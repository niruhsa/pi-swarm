import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { SwarmPlan } from "./types.ts";

const strict = { additionalProperties: false };
const id = Type.String({ pattern: "^T-[1-9][0-9]{0,11}$" });
const member = Type.String({ minLength: 1, maxLength: 32 });
const note = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });
const versioned = { id, expectedVersion: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) };
const path = Type.String({ minLength: 1, maxLength: 256 });
const states = [
	"todo",
	"claimed",
	"in_progress",
	"blocked",
	"review",
	"changes_requested",
	"verified",
	"done",
] as const;
export type TaskState = (typeof states)[number];
export const taskParameters = {
	check_files: Type.Object({}, strict),
	list_tasks: Type.Object(
		{
			id: Type.Optional(id),
			owner: Type.Optional(member),
			state: Type.Optional(Type.Union(states.map((s) => Type.Literal(s)))),
		},
		strict,
	),
	reserve_file: Type.Object({ ...versioned, path, minutes: Type.Integer({ minimum: 0, maximum: 30 }), note }, strict),
	grant_file: Type.Object(
		{
			...versioned,
			path,
			toTask: id,
			expectedTargetVersion: versioned.expectedVersion,
			action: Type.Union([Type.Literal("transfer"), Type.Literal("share")]),
			note,
		},
		strict,
	),
	claim_task: Type.Object(versioned, strict),
	update_task: Type.Object(
		{
			...versioned,
			action: Type.Union([
				Type.Literal("start"),
				Type.Literal("block"),
				Type.Literal("resume"),
				Type.Literal("reopen"),
			]),
			note: Type.Optional(note),
		},
		strict,
	),
	handoff_task: Type.Object({ ...versioned, to: member, note }, strict),
	complete_task: Type.Object(
		{
			...versioned,
			note,
			contributions: Type.Optional(
				Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 32, uniqueItems: true }),
			),
		},
		strict,
	),
	request_help: Type.Object({ id, reason: note, to: Type.Optional(member) }, strict),
};
export type TaskTool = keyof typeof taskParameters;
export const taskTools = Object.keys(taskParameters) as TaskTool[];
export function enabledTaskTools(fileAccess: boolean, worker = false) {
	return taskTools.filter((op) =>
		op === "check_files" ? worker && fileAccess : fileAccess || (op !== "reserve_file" && op !== "grant_file"),
	);
}
export type TaskOperation = { [K in TaskTool]: { op: K } & Type.Static<(typeof taskParameters)[K]> }[TaskTool];
export const taskOperation = Type.Unsafe<TaskOperation>(
	Type.Union(taskTools.map((op) => Type.Object({ op: Type.Literal(op), ...taskParameters[op].properties }, strict))),
);
export function isTaskOperation(req: unknown): req is TaskOperation {
	return Value.Check(taskOperation, req);
}

export const taskGuide =
	"Use list_tasks (owner: mine) for current assignments and versions. Claim before starting; use update_task to start, block or resume. complete_task submits for review, not proof or run completion. Mention downstream owners yourself; dependencies never wake them. Do not poll.";
export function taskGuideFor(plan: SwarmPlan): string {
	return plan.scheduling
		? "Scheduled tasks take precedence over generic board instructions. Use list_tasks for current versions. Claim todo with claim_task before update_task start. Wait for hard dependencies. Use only approved soft mocks until real inputs arrive. Cite landed full commit IDs or your own output paths in complete_task. Handoffs wake owners automatically. Verification requires fresh real checks and judgment. If blocked, request help or park with swarm_wait. Do not poll."
		: taskGuide;
}

export function fileAccessGuide(coordinator: boolean, folder: boolean) {
	const coordination =
		"File access is advisory. Use list_tasks for current holders, conflicts and versions. Ask via request_help({id, to, reason}) on your own task, naming the holder, both task IDs, path and requested transfer, sharing or concrete edit. Leave proposed edits to the holder. Decline or follow up on the board. Only grant_file by a permanent holder or coordinator changes sharing or transfers access. No files move.";
	if (coordinator)
		return (
			coordination +
			" Workers can reserve_file for 1–30 minutes. Cancel for an unavailable owner with zero. Ask workers to check_files before " +
			(folder ? "submission." : "pushing.")
		);
	return (
		coordination +
		" Use reserve_file for 1–30 minutes on a free path, zero to cancel. " +
		(folder
			? "Call check_files before submission to review your folder changes."
			: "After rebase and commit, call check_files before pushing so you can negotiate first. Supported team pushes check again, but automatic warnings appear in Bash output after the command returns.")
	);
}

const descriptions: Record<TaskTool, string> = {
	check_files:
		"Preview advisory overlap in committed changes after rebase and commit, before pushing, or in changes to your worker folder since submission.",
	reserve_file:
		"Reserve a free relative path exclusively on your active task for 1–30 minutes. Zero cancels it. Coordinator can cancel for an unavailable worker.",
	grant_file:
		"Transfer or share a permanent file grant between active worker tasks at both current versions. Only the holder or coordinator can grant.",
	list_tasks:
		"Read current tasks, versions, dependencies, blockers and result references without reading the board. Filter owner by member ID or mine.",
	claim_task:
		"Claim an available or reserved todo at its current version. Waiting is allowed; start only once dependencies are submitted.",
	update_task:
		"Owner: start, block with a concrete note, or resume. Coordinator: reopen with a reason. Never changes approved criteria.",
	handoff_task:
		"Transfer open work to an available member. Note what is ready, what remains and where to find it. No files move.",
	complete_task:
		"Owner: submit with a handoff note, optionally citing full Git commits or paths in your own output. Coordinator: close only a currently verified task.",
	request_help:
		"Ask a teammate for help via the board, once per task version. Defaults to coordinator; coordinator must specify to. Does not block or transfer work.",
};
export interface TaskReply {
	data: unknown;
	endTurn?: string;
	error?: boolean;
}
export function registerTaskTools(
	pi: ExtensionAPI,
	coordinator: boolean,
	execute: (req: TaskOperation) => Promise<TaskReply>,
	fileAccess = coordinator,
) {
	for (const op of enabledTaskTools(fileAccess, !coordinator))
		pi.registerTool({
			name: op,
			label: op.replaceAll("_", " "),
			description: descriptions[op],
			parameters: taskParameters[op],
			defaultActive: !coordinator,
			executionMode: "sequential",
			async execute(_id, params) {
				const req = { ...params, op };
				if (!isTaskOperation(req)) throw new Error("Invalid task operation");
				const result = await execute(req);
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(result.data) + (result.endTurn ? `\n${result.endTurn}` : ""),
						},
					],
					details: result.data,
					...(result.endTurn ? { terminate: true } : {}),
					...(result.error ? { isError: true } : {}),
				};
			},
		});
}
