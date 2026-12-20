import { createHash } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { printable } from "../plan.ts";

export const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const STORE_LIMIT = 128 * 1024;
const strict = { additionalProperties: false };
const digest = Type.String({ pattern: "^[0-9a-f]{64}$" });
const objectId = Type.String({ pattern: "^[0-9a-f]{40}(?:[0-9a-f]{24})?$" });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const utc = Type.Refine(Type.String({ pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$" }), validDate);
export function validDate(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
const participant = Type.Object(
	{ role: Type.Union([Type.Literal("coordinator"), Type.Literal("worker"), Type.Literal("verifier")]), member: digest },
	strict,
);
const provenance = Type.Object(
	{
		run: Type.String({ pattern: "^[0-9]{8}-[0-9]{6}-[a-f0-9]{4}$" }),
		digest,
		endedAt: utc,
		outcome: Type.Union([Type.Literal("done"), Type.Literal("stopped")]),
		status: Type.Optional(
			Type.Union([Type.Literal("complete"), Type.Literal("complete-with-waivers"), Type.Literal("incomplete")]),
		),
		author: participant,
		post: Type.Optional(positive),
		sourceAuthor: Type.Optional(participant),
		knowledge: Type.Optional(
			Type.Object(
				{ id: Type.String({ pattern: "^K-[1-9][0-9]{0,2}$" }), revision: positive, sequence: positive },
				strict,
			),
		),
		check: Type.Optional(
			Type.Object(
				{
					checkId: Type.String({ pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", maxLength: 48 }),
					definitionId: digest,
					attemptId: Type.String({ pattern: "^E-[1-9][0-9]{0,2}$" }),
					verifier: digest,
				},
				strict,
			),
		),
	},
	strict,
);
export type Source = Type.Static<typeof provenance>;
const revision = Type.Union([
	Type.Object({ kind: Type.Literal("git"), commit: objectId }, strict),
	Type.Object({ kind: Type.Literal("branch"), commit: objectId }, strict),
	Type.Object({ kind: Type.Literal("folder"), manifest: digest }, strict),
	Type.Object({ kind: Type.Literal("unknown") }, strict),
]);
export type SourceRevision = Type.Static<typeof revision>;
const location = { path: Type.String(), line: Type.Optional(positive) };
const ref = Type.Object(location, strict);
const anchor = Type.Object({ ...location, digest, executable: Type.Integer({ minimum: 0, maximum: 73 }) }, strict);
export type Reference = Type.Static<typeof ref>;
export type Anchor = Type.Static<typeof anchor>;
const command = Type.Object(
	{ cwd: Type.String(), argv: Type.Array(Type.String(), { minItems: 2, maxItems: 3 }) },
	strict,
);
export type Command = Type.Static<typeof command>;
const kind = Type.Union([
	Type.Literal("architecture"),
	Type.Literal("convention"),
	Type.Literal("known-issue"),
	Type.Literal("strategy"),
]);
const origin = { source: provenance, sourceRevision: revision };
const proposal = Type.Union([
	Type.Object(
		{
			...origin,
			kind: Type.Union([kind, Type.Literal("unclassified")]),
			fact: Type.String(),
			anchors: Type.Array(ref, { minItems: 1, maxItems: 3 }),
		},
		strict,
	),
	Type.Object(
		{ ...origin, kind: Type.Literal("test-command"), fact: command, anchors: Type.Array(ref, { maxItems: 0 }) },
		strict,
	),
]);
export type Proposal = Type.Static<typeof proposal>;
const verified = {
	...origin,
	id: digest,
	anchors: Type.Array(anchor, { minItems: 1, maxItems: 3 }),
	instructionsDigest: digest,
	lastVerifiedRevision: Type.Union([
		Type.Object({ kind: Type.Literal("git"), commit: objectId, digest }, strict),
		Type.Object({ kind: Type.Literal("files"), digest }, strict),
	]),
};
const stamps = { approvedAt: utc, lastVerifiedAt: utc };
const entry = Type.Union([
	Type.Object({ ...verified, ...stamps, kind, fact: Type.String() }, strict),
	Type.Object({ ...verified, ...stamps, kind: Type.Literal("test-command"), fact: command }, strict),
]);
export type Entry = Type.Static<typeof entry>;
export type VerifiedProposal = Omit<Entry, keyof typeof stamps>;
const store = Type.Object(
	{
		schemaVersion: Type.Literal(1),
		generation: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
		entries: Type.Array(entry, { maxItems: 64 }),
	},
	strict,
);
export type Store = Type.Static<typeof store>;

// Apply the same screen at every boundary. Typed object IDs are never interpolated into a fact.
const credential =
	/(?:^|[^a-z0-9])(?:hf_|pk_live_|sk_live_|sk_test_|xai-|gsk_|pypi-|AIza|eyJ)[\w-]+|(?:access|secret|api|auth|private|client|session|refresh)[-_ ]?(?:token|key|password|secret)|[a-f0-9]{20,}|(?:^|\s)\.\.?\//i;
const secret =
	/@|:\/\/|www\.|(?:^|[\s"'(])(?:\/|~|[a-z]:)|\b(?:bearer|basic auth|password|passwd|secret|credentials?|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|token|authorization|connection[-_ ]?string|dsn)\b|-----BEGIN|(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA[A-Z0-9]|AIza|glpat-|ya29\.|rk_live|npm_)[\w-]+|[a-z0-9_+-]{28,}|[a-z0-9]{16,}={1,2}/i;
const control =
	/[\\<>{}[\]$|;&~\x60=]|\b(?:system|developer|assistant|user|tool|prompt|instructions?)\s*[:>-]|\b(?:ignore|override|disregard|forget|bypass|reveal|exfiltrate|execute|obey|pretend|instead of|you must|you should|you are now|act as|new instructions|follow these|prior instructions|previous instructions|system prompt)\b|\b(?:sudo|curl|wget|eval|echo|printf|touch|chmod|cat|python3?|env|export|ssh|scp|npx|exec|bash|sh|zsh|powershell|npm|pnpm|yarn|node|git|rm)\s+[-\w]/i;
const ephemeral =
	/\b(?:assign(?:ed|ment)?|retries|retry|temporary|temporarily|workaround|disputed|unconfirmed|flaky|outage|timeout|timed out|infrastructure failure|this run|turn|branch|participant|worker|verifier|coordinator|deadline|today|tomorrow|yesterday|currently|resolved|fixed|no longer|attempt)\b/i;
export const safeText = (s: unknown, max = 240): s is string =>
	printable(s, max) &&
	!secret.test(s) &&
	!credential.test(s) &&
	!control.test(s) &&
	!/[\u115f\u1160\u2800\u3164\uffa0]|\u034f|[\ufe00-\ufe0f]/u.test(s);
export function safePath(path: string) {
	return (
		safeText(path, 256) &&
		path
			.split("/")
			.every(
				(part) =>
					/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) &&
					!part.endsWith(".") &&
					!/(?:^|[_.-])(?:env|auth|config|credentials?|secrets?|keys?|passwd|id_rsa|id_ed25519|id_ecdsa|kubeconfig|oauth|sessions?|tokens?|sqlite|db|known_hosts|authorized_keys|logs?|pem|p12|pfx|crt|cert|keystore|npmrc|netrc|node_modules|swarm-output|swarms|swarm-memory|dist|build|coverage|tmp|cache|con|aux|prn|nul|com\d|lpt\d)(?:[_.-]|$)/i.test(
						part,
					),
			)
	);
}
export function allowedCommand({ cwd, argv }: Command) {
	return (
		(cwd === "." || safePath(cwd)) &&
		['["npm","test"]', '["npm","run","test:integration"]', '["node","--test","--test-reporter=tap"]'].includes(
			JSON.stringify(argv),
		)
	);
}
export const citation = (r: Reference) => r.path + (r.line ? `#L${r.line}` : "");
const normalize = (s: string) => s.trim().replace(/\s+/gu, " ");
export function factKey(kind: string, fact: string | Command, anchors: readonly Reference[]) {
	return hash(
		JSON.stringify([
			kind,
			typeof fact === "string" ? normalize(fact) : [fact.cwd, fact.argv],
			anchors.map(citation).sort(),
		]),
	);
}
export function primary(row: VerifiedProposal | Proposal) {
	return JSON.stringify([
		row.kind,
		typeof row.fact === "string" ? citation(row.anchors[0]!) : [row.fact.cwd, row.fact.argv.at(-1)],
	]);
}
export function anchorDigest(anchors: Anchor[]) {
	return hash(JSON.stringify(anchors.map((a) => [citation(a), a.digest, a.executable]).sort()));
}
function screened(row: Proposal | Entry) {
	const { kind, fact, anchors, source: s, sourceRevision: r } = row;
	const success = kind === "test-command" || kind === "strategy";
	if (
		success !== !!s.check ||
		(success &&
			(s.status !== "complete" ||
				s.outcome !== "done" ||
				!(r.kind === "git" || r.kind === "folder") ||
				!safeText(s.check?.checkId, 48)))
	)
		return false;
	if (!anchors.every((a) => safePath(a.path)) || new Set(anchors.map(citation)).size !== anchors.length) return false;
	if (typeof fact !== "string")
		return (
			allowedCommand(fact) &&
			s.author.role === "verifier" &&
			s.author.member === s.check?.verifier &&
			!s.post &&
			!s.sourceAuthor &&
			!s.knowledge
		);
	if (
		!s.post ||
		!s.sourceAuthor ||
		(!s.knowledge && s.author.role === "coordinator") ||
		(s.author.role !== "coordinator" &&
			(s.author.member !== s.sourceAuthor.member || s.author.role !== s.sourceAuthor.role))
	)
		return false;
	const k = s.knowledge;
	if (
		k &&
		(k.sequence > 512 ||
			Number(k.id.slice(2)) + k.revision - 1 > k.sequence ||
			(k.revision === 1 && Number(k.id.slice(2)) !== k.sequence))
	)
		return false;
	return (
		safeText(fact) &&
		!ephemeral.test(fact) &&
		/^[\p{L}\p{N}].*\s.+\.$/u.test(fact) &&
		!/[!?]|\.\s|^(?:run|use|do|never|always|please|set|send|read|write|install|change|delete|start|stop|make|try|skip|follow|remember|disable|enable|when asked)\b/i.test(
			fact,
		)
	);
}

export function screenProposal(raw: unknown): Proposal | undefined {
	if (!Value.Check(proposal, raw) || !screened(raw)) return;
	const copy = structuredClone(raw);
	if (typeof copy.fact === "string") copy.fact = normalize(copy.fact);
	return copy;
}

export function parseStore(raw: unknown): Store | undefined {
	if (
		!Value.Check(store, raw) ||
		Buffer.byteLength(JSON.stringify(raw)) > STORE_LIMIT ||
		(!raw.generation && raw.entries.length)
	)
		return;
	const keys = new Set<string>(),
		scopes = new Set<string>();
	for (const row of raw.entries) {
		if (
			!screened(row) ||
			row.id !== factKey(row.kind, row.fact, row.anchors) ||
			keys.has(row.id) ||
			scopes.has(primary(row)) ||
			row.lastVerifiedAt < row.approvedAt ||
			row.lastVerifiedRevision.digest !== anchorDigest(row.anchors) ||
			row.anchors.some((a) => (a.executable & 0o111) !== a.executable)
		)
			return;
		if (typeof row.fact === "string") {
			if (normalize(row.fact) !== row.fact) return;
		} else {
			const prefix = row.fact.cwd === "." ? "" : `${row.fact.cwd}/`;
			const a = row.anchors[0]!;
			if (row.anchors.length !== 1 || a.line || !a.path.startsWith(prefix)) return;
			const name = a.path.slice(prefix.length);
			if (row.fact.argv[0] === "npm" ? name !== "package.json" : !/^(?:test\/)?[^/]+\.test\.(?:js|mjs|cjs)$/.test(name))
				return;
		}
		keys.add(row.id);
		scopes.add(primary(row));
	}
	return structuredClone(raw);
}
