import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { SwarmPlan } from "./types.ts";

const strict = { additionalProperties: false };
const id = Type.String({ pattern: "^T-[1-9][0-9]{0,11}$" });
const member = Type.String({ minLength: 1, maxLength: 32 });
const note = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });
const versioned = { id, expectedVersion: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) };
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
	list_tasks: Type.Object(
		{
			id: Type.Optional(id),
			owner: Type.Optional(member),
			state: Type.Optional(Type.Union(states.map((s) => Type.Literal(s)))),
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
const descriptions: Record<TaskTool, string> = {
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
) {
	for (const op of taskTools)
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
