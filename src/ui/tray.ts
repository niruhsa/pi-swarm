// 7b: the status tray above the editor, and the footer status.
import type { SwarmPolicy } from "../policy.ts";
import { fullModelId, type MemberView, promptTokens, type SwarmSnapshot } from "../types.ts";
import {
	ago,
	cell,
	clip,
	dot,
	duration,
	hints,
	lpad,
	oneLine,
	type RenderKit,
	route,
	spread,
	stateText,
	type Th,
	tokens,
	usd,
} from "./format.ts";
import { modelLine } from "./model.ts";

/** Members shown in the tray: everyone but the coordinator, which is this session. */
export const trayMembers = (snap: SwarmSnapshot): MemberView[] => snap.members.filter((m) => m.role !== "coordinator");

export function trayHeader(t: Th, snap: SwarmSnapshot, width: number): string {
	const last = snap.posts[snap.posts.length - 1];
	const elapsed = duration(snap.now - snap.startedAt);
	let head = t.fg("accent", "⬡ ") + t.bold(snap.plan.id) + t.fg("muted", `  ${elapsed} · ${snap.posts.length} posts`);
	if (snap.stall) {
		head +=
			t.fg("muted", " · ") +
			t.fg("warning", `⚠ stalled ${duration(snap.stall.silentForMs).split(" ")[0]} on @${snap.stall.member}`) +
			t.fg("muted", ` · ${countStates(snap)}`);
		return spread(
			head,
			hints(t, [
				["alt+t", "triage"],
				["alt+s", "board"],
			]),
			width,
		);
	}
	if (last) {
		head +=
			t.fg("muted", " · ") +
			t.fg("dim", `#${last.seq} `) +
			route(last.from, last.to) +
			" " +
			t.fg("muted", oneLine(last.text));
	}
	return spread(
		head,
		hints(t, [
			["alt+s", "board"],
			["alt+w", "hide"],
		]),
		width,
	);
}

export function countStates(snap: SwarmSnapshot): string {
	const working = snap.members.filter((m) => m.state === "working" || m.state === "tool").length;
	const waiting = snap.members.filter((m) => m.state === "waiting").length;
	return `${working} working · ${waiting} waiting`;
}

function memberRow(kit: RenderKit, snap: SwarmSnapshot, m: MemberView, width: number): string {
	const t = kit.theme;
	if (m.role === "monitor") {
		const check = snap.monitorCheckedAt ? `last check ${ago(snap.now - snap.monitorCheckedAt)}` : "not checked yet";
		const note = snap.stall ? `alerted you at #${snap.stall.alertSeq}` : "nothing to report";
		return clip(
			`  ${dot(t, "rules")} ${cell("monitor", 10)} ${t.fg("muted", `rule-based · 0 model calls · ${check} · ${note}`)}`,
			width,
		);
	}
	const narrow = width < 110;
	const last =
		m.lastPost !== undefined && m.lastPostAt !== undefined
			? `last post #${m.lastPost} · ${ago(snap.now - m.lastPostAt)}`
			: `read #${m.readCursor} · no posts yet`;
	const cols = [`  ${dot(t, m.state, m.flagged)} ${cell(m.id, 10)} ${stateText(t, m.state, 8, m.flagged)}`];
	if (!narrow) {
		cols.push(
			t.fg("dim", "↑") + lpad(tokens(promptTokens(m.usage)), 5) + t.fg("dim", " ↓") + lpad(tokens(m.usage.output), 5),
		);
		cols.push(lpad(m.costIncomplete ? "unknown" : usd(m.usage.costUsd), 7));
	}
	cols.push(t.fg("dim", "ctx ") + lpad(tokens(m.contextTokens), 5));
	if (m.model) cols.push(fullModelId(m.model));
	cols.push(cell(m.activity, narrow ? 30 : 34));
	if (!narrow) cols.push(t.fg("dim", last));
	return clip(cols.join("  "), width);
}

export function trayLines(kit: RenderKit, snap: SwarmSnapshot, policy: SwarmPolicy, width: number): string[] {
	const t = kit.theme;
	const out = [trayHeader(t, snap, width)];
	if (snap.stall) {
		out.push(
			clip(`  ${t.fg("muted", snap.stall.rules.join(" · "))} · ${t.fg("dim", "/swarm triage or alt+t to act")}`, width),
		);
	} else {
		for (const m of trayMembers(snap)) out.push(memberRow(kit, snap, m, width));
	}
	out.push(`  ${modelLine(t, snap, policy, width - 2)}`);
	return out;
}

/** One-line footer status, e.g. `⬡ gguf-peek 2 working · 3 waiting`. */
export function statusText(t: Th, snap: SwarmSnapshot): string {
	const head = `${t.fg("accent", "⬡ ")}${snap.plan.id} `;
	if (snap.stall) return head + t.fg("warning", `⚠ stall: @${snap.stall.member}`) + t.fg("dim", " · alt+t triage");
	if (snap.phase === "stopped") return head + t.fg("muted", "stopped");
	if (snap.phase === "done") return head + t.fg("success", "done");
	const working = snap.members.filter((m) => m.state === "working" || m.state === "tool").length;
	const waiting = snap.members.filter((m) => m.state === "waiting").length;
	return head + t.fg("success", `${working} working`) + t.fg("muted", ` · ${waiting} waiting`);
}
