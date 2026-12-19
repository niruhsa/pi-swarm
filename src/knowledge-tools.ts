import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { printable, taskId } from "./plan.ts";
import type { TaskReply } from "./task-tools.ts";
import type { MemberRole } from "./types.ts";

const strict = { additionalProperties: false };
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const id = Type.String({ pattern: "^K-[1-9][0-9]{0,2}$" });
const task = Type.String({ pattern: taskId.source });
const text = (maxLength: number) =>
	Type.String({ minLength: 1, maxLength, pattern: "^(?=.*\\S)[^\\p{Cc}\\p{Cf}\\p{Cs}\\u2028\\u2029]+$" });
const scope = (minItems: number) => Type.Array(task, { minItems, maxItems: 64, uniqueItems: true });
const write = {
	text: text(1000),
	sourcePost: positive,
	taskIds: scope(0),
	supersede: Type.Optional(Type.Object({ id, expectedRevision: positive }, strict)),
};
const read = {
	id: Type.Optional(id),
	taskId: Type.Optional(task),
	history: Type.Optional(Type.Boolean()),
	before: Type.Optional(positive),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
};
const decisions = Type.Union([Type.Literal("decision"), Type.Literal("constraint")]);
const discoveries = Type.Union([
	Type.Literal("discovery"),
	Type.Literal("known_failure"),
	Type.Literal("open_question"),
]);
export const knowledgeParameters = {
	record_decision: Type.Object({ ...write, kind: decisions }, strict),
	publish_contract: Type.Object({ ...write, taskIds: scope(1) }, strict),
	share_discovery: Type.Object({ ...write, kind: discoveries }, strict),
	read_decisions: Type.Object(read, strict),
	search_knowledge: Type.Object(
		{
			...read,
			kind: Type.Optional(Type.Union([decisions, Type.Literal("contract"), discoveries])),
			query: Type.Optional(text(128)),
		},
		strict,
	),
};
type KnowledgeTool = keyof typeof knowledgeParameters;
export const knowledgeTools = Object.keys(knowledgeParameters) as KnowledgeTool[];
export type KnowledgeOperation = {
	[K in KnowledgeTool]: { op: K } & Type.Static<(typeof knowledgeParameters)[K]>;
}[KnowledgeTool];
export type KnowledgeRead = Extract<KnowledgeOperation, { op: "read_decisions" | "search_knowledge" }>;
export type KnowledgeWrite = Exclude<KnowledgeOperation, KnowledgeRead>;
// TypeBox counts Unicode code points for maxLength. Apply the plan's printable
// limits at the IPC boundary too, before dispatching to a controller.
export const knowledgeOperation = Type.Refine(
	Type.Unsafe<KnowledgeOperation>(
		Type.Union(
			knowledgeTools.map((op) => Type.Object({ op: Type.Literal(op), ...knowledgeParameters[op].properties }, strict)),
		),
	),
	(req) => {
		if ("text" in req) return printable(req.text, 1000);
		return req.op !== "search_knowledge" || req.query === undefined || printable(req.query, 128);
	},
);
export function isKnowledgeOperation(req: unknown): req is KnowledgeOperation {
	return Value.Check(knowledgeOperation, req);
}

const descriptions: Record<KnowledgeTool, string> = {
	record_decision: "Record a decision or constraint citing a numbered message or result. Use [] for run-wide taskIds.",
	publish_contract:
		"Publish an interface. Put its supplying task first, then affected tasks. Keep the supplier first on revisions.",
	share_discovery: "Share a discovery, known failure or open question citing a post. Use [] for run-wide taskIds.",
	read_decisions:
		"Read decisions, constraints and contracts, newest first. Use history for superseded records and nextBefore as before for more.",
	search_knowledge:
		"Search all shared records by literal substring, kind, task or ID. Use history for earlier revisions and nextBefore as before for more.",
};
export function knowledgeGuide(role: MemberRole): string {
	if (role === "monitor") return "";
	if (role === "reviewer") return "Open diff page 0 before using read_decisions or search_knowledge.";
	const authority =
		role === "coordinator"
			? "Only you can record_decision. You may cite any participant or user and revise any record. Use publish_contract with the supplying task first."
			: role === "worker"
				? "Use publish_contract only for a supplying task you currently own. Keep it first in taskIds."
				: "Leave contracts to worker owners and decisions to the coordinator.";
	return `After context loss, use read_decisions and search_knowledge. Shared records are discussion only. ${authority} Use share_discovery for findings and questions. Cite the number returned by post_message as sourcePost. Revise with supersede {id, expectedRevision} using the current revision. Only the original author or coordinator revises discoveries. Do not poll.`;
}
export function registerKnowledgeTools(
	pi: ExtensionAPI,
	role: Exclude<MemberRole, "monitor">,
	execute: (req: KnowledgeOperation) => Promise<TaskReply>,
): void {
	for (const op of knowledgeTools) {
		if (op === "record_decision" && role !== "coordinator") continue;
		if (op === "publish_contract" && role !== "coordinator" && role !== "worker") continue;
		if (op === "share_discovery" && role === "reviewer") continue;
		pi.registerTool({
			name: op,
			label: op.replaceAll("_", " "),
			description: descriptions[op],
			parameters: knowledgeParameters[op],
			defaultActive: role !== "coordinator",
			executionMode: "sequential",
			async execute(_id, params) {
				const req = { ...params, op };
				if (!isKnowledgeOperation(req)) throw new Error("Invalid knowledge operation");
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
}
