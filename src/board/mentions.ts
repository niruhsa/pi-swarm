// @mention parsing for board posts. Only names on the roster count, and code is ignored,
// so `@pytest.fixture` in a snippet or an unknown @name never wakes anyone.
import type { MemberId } from "../types.ts";

const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g;
const MENTION = /(^|[^\w@./-])@([a-z][\w-]*)/gi;

/** Retarget handoffs after combining briefs. Leave code and scoped package names intact. */
export function remapMentions(text: string, aliases: ReadonlyMap<MemberId, MemberId>): string {
	return text
		.split(CODE)
		.map((part, i) =>
			i % 2
				? part
				: part.replace(MENTION, (match, prefix, id, offset) => {
						const to = aliases.get(id.toLowerCase());
						return to && part[offset + match.length] !== "/" ? `${prefix}@${to}` : match;
					}),
		)
		.join("");
}

/** Roster members mentioned in `text`, in order of first mention, without duplicates. */
export function parseMentions(text: string, roster: readonly MemberId[]): MemberId[] {
	const known = new Map(roster.map((id) => [id.toLowerCase(), id]));
	const prose = text.replace(CODE, " ");
	const out: MemberId[] = [];
	for (const m of prose.matchAll(MENTION)) {
		const id = known.get((m[2] ?? "").toLowerCase());
		if (id && !out.includes(id)) out.push(id);
	}
	return out;
}
