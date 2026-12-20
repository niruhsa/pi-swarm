// 7d: the stall triage panel, shown in the editor slot when the user asks for it.
import { stripVTControlCharacters } from "node:util";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { evidenceLines } from "../controller/monitor.ts";
import type { StallAction, SwarmSnapshot } from "../types.ts";
import {
	bar,
	cell,
	clip,
	defaultClock,
	dot,
	duration,
	hints,
	lpad,
	type RenderKit,
	stateText,
	tokens,
} from "./format.ts";

/** Members waiting on `member`, directly or through a chain (`a` waits on `b`, which waits on `member`). */
export function waitersOn(waitingOn: Record<string, string>, member: string): string[] {
	const deps = new Map(
		Object.entries(waitingOn).map(([id, on]) => [id, [...on.matchAll(/@([\w-]+)/g)].map((m) => m[1])]),
	);
	const out = new Set<string>();
	let grew = true;
	while (grew) {
		grew = false;
		for (const [id, on] of deps) {
			if (id === member || out.has(id)) continue;
			if (on.some((x) => x === member || (x !== undefined && out.has(x)))) {
				out.add(id);
				grew = true;
			}
		}
	}
	return [...out];
}

export type TriageResult = { type: "action"; action: StallAction } | { type: "board" } | { type: "later" };

export class TriageView {
	sel = 0;

	constructor(private snap: SwarmSnapshot) {}

	update(snap: SwarmSnapshot): void {
		this.snap = snap;
		this.sel = Math.min(this.sel, Math.max(0, (snap.stall?.actions.length ?? 1) - 1));
	}

	handleInput(data: string): TriageResult | undefined {
		const actions = this.snap.stall?.actions ?? [];
		if (matchesKey(data, "escape")) return { type: "later" };
		if (matchesKey(data, "alt+s")) return { type: "board" };
		if (!actions.length) {
			this.sel = 0;
			return;
		}
		if (matchesKey(data, "up")) this.sel = Math.max(0, this.sel - 1);
		else if (matchesKey(data, "down")) this.sel = Math.min(actions.length - 1, this.sel + 1);
		else if (matchesKey(data, "enter")) {
			const a = actions[this.sel];
			if (a) return { type: "action", action: a };
		} else {
			const a = actions.find((x) => x.key === data);
			if (a) return { type: "action", action: a };
		}
		return undefined;
	}

	render(kit: RenderKit, width: number): string[] {
		const t = kit.theme;
		const snap = this.snap;
		const stall = snap.stall;
		const rule = t.fg("warning", "─".repeat(width));
		if (!stall) return [rule, ` ${t.fg("success", "No stall")} ${t.fg("muted", "· esc to close")}`, rule];
		const clock = kit.clock ?? defaultClock;

		const waiting = waitersOn(stall.waitingOn, stall.member).length;
		const narrow = width < 110;
		const out = [rule, ""];
		const plain = (s: string) => stripVTControlCharacters(s).replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");
		if (stall.diagnosis) {
			const line = (s: string, color: "warning" | "muted" | "text" | "accent") => {
				for (const part of wrapTextWithAnsi(plain(s), Math.max(1, width - 2)))
					out.push(clip(` ${t.fg(color, part)}`, width));
			};
			line(stall.summary, "warning");
			line(`Contact @${stall.member} · #${stall.alertSeq} · ${clock(stall.detectedAt)}`, "muted");
			out.push("");
			for (const evidence of evidenceLines(stall.diagnosis)) line(evidence, "text");
			out.push("");
			line(`Next step · ${stall.diagnosis.recommendation}`, "accent");
			if (stall.actions.some((a) => a.key === "k"))
				line("Reopen triage and verify the target before replacing a session.", "muted");
		} else {
			out.push(
				clip(
					" " +
						t.fg("warning", t.bold(`⚠ Stall in ${snap.plan.id}`)) +
						t.fg(
							"muted",
							` · @${stall.member} hasn't posted for ${duration(stall.silentForMs)} · ${waiting} members are waiting on it · ${clock(stall.detectedAt)}`,
						),
					width,
				),
			);
			out.push("");
			out.push(...kit.markdown(stall.summary, width, 1));
			out.push(clip(` ${t.fg("dim", "rules hit")}  ${t.fg("muted", stall.rules.join(" · "))}`, width));
		}
		out.push("");
		const ctxW = narrow ? 18 : 30;
		const barW = narrow ? 6 : 12;
		out.push(
			clip(
				t.fg(
					"dim",
					`     ${cell("member", 13)}${cell("state", 10)}${cell("context", ctxW)}${cell("read", 6)}${cell("post", 6)}waiting on`,
				),
				width,
			),
		);
		for (const m of snap.members) {
			const window = m.model?.contextWindow ?? snap.plan.model.contextWindow;
			const frac = window ? m.contextTokens / window : 0;
			const ctx =
				m.role === "monitor"
					? t.fg("dim", cell("–", ctxW))
					: cell(
							`${bar(t, frac, barW)} ${lpad(tokens(m.contextTokens), 5)}${t.fg("dim", `/${tokens(window)}`)}${narrow ? "" : ` ${lpad(`${Math.round(frac * 100)}%`, 4)}`}`,
							ctxW,
						);
			const name = m.flagged ? t.fg("error", t.bold(cell(m.id, 13))) : cell(m.id, 13);
			const on = stall.diagnosis ? plain(stall.waitingOn[m.id] ?? "–") : (stall.waitingOn[m.id] ?? "–");
			out.push(
				clip(
					`   ${dot(t, m.state, m.flagged)} ${name}${stateText(t, m.state, 10, !stall.diagnosis && m.flagged)}${ctx}${cell(`#${m.readCursor}`, 6)}${cell(m.lastPost !== undefined ? `#${m.lastPost}` : "–", 6)}${m.flagged ? t.fg("error", on) : t.fg("muted", on)}`,
					width,
				),
			);
		}
		out.push("");
		stall.actions.forEach((a, i) => {
			const isSel = i === this.sel;
			const arrow = isSel ? t.fg("accent", "→ ") : "  ";
			const label = isSel ? t.fg("accent", cell(a.label, 22)) : t.fg("text", cell(a.label, 22));
			out.push(clip(` ${arrow}${t.fg("dim", a.key)}  ${label}${t.fg("muted", a.description)}`, width));
		});
		out.push("");
		const keys = stall.actions.map((a) => a.key).join("/");
		out.push(
			clip(
				` ${hints(
					t,
					keys
						? [
								["↑↓", "navigate"],
								["enter", "select"],
								[keys, "act"],
								["alt+s", "board"],
								["esc", "later"],
							]
						: [
								["alt+s", "board"],
								["esc", "later"],
							],
				)}`,
				width,
			),
		);
		out.push("", rule);
		return out;
	}
}
