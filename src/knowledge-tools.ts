import { Type } from "typebox";
import { Value } from "typebox/value";
import { printable, taskId } from "./plan.ts";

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
export const knowledgeOperation = Type.Unsafe<KnowledgeOperation>(
	Type.Union(
		knowledgeTools.map((op) => Type.Object({ op: Type.Literal(op), ...knowledgeParameters[op].properties }, strict)),
	),
);
export function isKnowledgeOperation(req: unknown): req is KnowledgeOperation {
	if (!Value.Check(knowledgeOperation, req)) return false;
	if ("text" in req) return printable(req.text, 1000);
	return req.op !== "search_knowledge" || req.query === undefined || printable(req.query, 128);
}
