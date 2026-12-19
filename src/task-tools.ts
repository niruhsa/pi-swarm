import { Type } from "typebox";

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
