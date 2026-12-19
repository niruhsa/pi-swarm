// Full-screen board overlay.
import { matchesKey } from "@earendil-works/pi-tui";
import type { SwarmPolicy } from "../policy.ts";
import { type BoardEntry, fullModelId, type MemberView, promptTokens, type SwarmSnapshot } from "../types.ts";
import { BoardReview } from "./board-review.ts";
import { BoardTasks } from "./board-tasks.ts";
import {
	cell,
	clip,
	defaultClock,
	dot,
	duration,
	hints,
	lpad,
	oneLine,
	type RenderKit,
	route,
	spread,
	stateText,
	tokens,
	usd,
} from "./format.ts";
import { modelSummary } from "./model.ts";
import { countStates } from "./tray.ts";

export type BoardAction =
	| { type: "close" }
	| { type: "open"; member: string }
	| { type: "nudge"; member: string }
	| { type: "post" };

type Pane = "posts" | "roster" | "tasks" | "review";
const paneLabel = (pane: Pane) => (pane === "review" ? "code review" : pane);

export class BoardView {
	private readonly tasks: BoardTasks;
	private readonly review: BoardReview;
	pane: Pane = "posts";
	follow = true;
	expanded = false;
	filter: string | undefined;
	sel: number;
	rosterSel = 0;
	msgScroll = 0;

	constructor(
		private snap: SwarmSnapshot,
		private policy: SwarmPolicy,
		sel?: number,
	) {
		this.tasks = new BoardTasks(snap);
		this.review = new BoardReview(snap);
		this.sel = sel ?? snap.posts[snap.posts.length - 1]?.seq ?? 0;
		if (sel !== undefined) this.follow = false;
	}

	/** Replace the snapshot; with follow on, the selection moves to the newest post. */
	update(snap: SwarmSnapshot): void {
		this.snap = snap;
		const keptTask = this.tasks.update(snap);
		this.review.update(snap);
		if (this.pane === "tasks" && !keptTask) this.expanded = false;
		if (!this.panes().includes(this.pane)) {
			this.pane = "posts";
			this.expanded = false;
		}
		const visible = this.visiblePosts();
		if (this.follow && visible.length) this.sel = visible[visible.length - 1]?.seq ?? this.sel;
	}

	visiblePosts(): BoardEntry[] {
		const f = this.filter;
		if (!f) return this.snap.posts;
		return this.snap.posts.filter((p) => p.from === f || p.to.includes(f));
	}

	private filterTargets(): (string | undefined)[] {
		return [undefined, ...this.snap.members.map((m) => m.id)];
	}

	private panes(): Pane[] {
		const panes: Pane[] = ["posts", "roster"];
		if (this.snap.tasks || this.snap.plan.tasks) panes.push("tasks");
		if (this.review.reviewer) panes.push("review");
		return panes;
	}

	private nextPane(): Pane {
		const panes = this.panes();
		return panes[panes.indexOf(this.pane) + 1] ?? "posts";
	}

	handleInput(data: string, width = 80, rows = 24): BoardAction | undefined {
		if (matchesKey(data, "escape") || data === "q") {
			if (this.expanded) {
				this.expanded = false;
				return undefined;
			}
			return { type: "close" };
		}
		if (matchesKey(data, "tab")) {
			this.pane = this.nextPane();
			this.expanded = false;
			return undefined;
		}
		if (this.pane === "tasks" || this.pane === "review") {
			if (this.pane === "tasks" && !this.snap.tasks?.rows.length) return undefined;
			if (matchesKey(data, "enter")) this.expanded = !this.expanded;
			this[this.pane].handleInput(data, this.expanded, width, rows);
			return undefined;
		}
		const posts = this.visiblePosts();
		const idx = posts.findIndex((p) => p.seq === this.sel);
		const members = this.snap.members;
		if (matchesKey(data, "up") || data === "k") {
			if (this.expanded) this.msgScroll = Math.max(0, this.msgScroll - 1);
			else if (this.pane === "roster") this.rosterSel = Math.max(0, this.rosterSel - 1);
			else if (idx > 0) {
				this.sel = posts[idx - 1]?.seq ?? this.sel;
				this.follow = false;
				this.msgScroll = 0;
			}
		} else if (matchesKey(data, "down") || data === "j") {
			if (this.expanded) this.msgScroll += 1;
			else if (this.pane === "roster") this.rosterSel = Math.min(members.length - 1, this.rosterSel + 1);
			else if (idx >= 0 && idx < posts.length - 1) {
				this.sel = posts[idx + 1]?.seq ?? this.sel;
				this.msgScroll = 0;
			}
		} else if (matchesKey(data, "enter")) {
			this.expanded = !this.expanded;
			this.msgScroll = 0;
		} else if (data === "f") {
			this.follow = !this.follow;
			if (this.follow) this.sel = posts[posts.length - 1]?.seq ?? this.sel;
		} else if (data === "p") {
			const targets = this.filterTargets();
			this.filter = targets[(targets.indexOf(this.filter) + 1) % targets.length];
			const vis = this.visiblePosts();
			if (!vis.some((p) => p.seq === this.sel)) this.sel = vis[vis.length - 1]?.seq ?? 0;
			this.msgScroll = 0;
		} else if (data === "o" || data === "n") {
			const m = this.pane === "roster" ? members[this.rosterSel] : this.memberForPost();
			if (m) return { type: data === "o" ? "open" : "nudge", member: m.id };
		} else if (data === "@" && this.policy.userPosts === "direct") {
			return { type: "post" };
		}
		return undefined;
	}

	/** The selected post, resolved against the filtered list: undefined when the filter hides it. */
	selectedPost(): BoardEntry | undefined {
		return this.visiblePosts().find((p) => p.seq === this.sel);
	}

	private memberForPost(): MemberView | undefined {
		const p = this.selectedPost();
		const id = p?.to[0] ?? p?.from;
		return this.snap.members.find((m) => m.id === id);
	}

	render(kit: RenderKit, width: number, rows: number): string[] {
		if (this.pane === "tasks" || this.pane === "review")
			return this[this.pane].render(kit, width, rows, this.expanded, paneLabel(this.nextPane()));
		const t = kit.theme;
		const clock = kit.clock ?? defaultClock;
		const snap = this.snap;
		const W = width;
		const border = () => t.fg("borderMuted", "─".repeat(W));
		const posts = this.visiblePosts();
		const selPost = this.selectedPost();
		const narrow = W < 120;

		const title =
			" " +
			t.fg("accent", t.bold("Swarm board ")) +
			t.bold(snap.plan.id) +
			t.fg("muted", ` · ${snap.posts.length} posts · ${duration(snap.now - snap.startedAt)} · `) +
			(this.follow ? t.fg("success", "[follow: on]") : t.fg("muted", "[follow: off]"));
		const summary = narrow ? fullModelId(snap.plan.model) : modelSummary(snap, this.policy);
		const head = [spread(title, t.fg("muted", `${summary} `), W), border()];

		const roster = this.rosterLines(kit, W, narrow);
		const footer = [
			border(),
			" " +
				t.fg(
					"muted",
					selPost
						? `Post ${posts.findIndex((p) => p.seq === selPost.seq) + 1}/${posts.length} · #${selPost.seq} ${route(selPost.from, selPost.to)}${this.follow ? " · new posts scroll in while follow is on" : ""}`
						: this.filter
							? `No posts from or to ${this.filter}`
							: "No posts yet",
				),
			` ${hints(t, this.hintItems(narrow))}`,
		];

		// Message pane content.
		const md = selPost ? kit.markdown(selPost.text, W, 3) : [];
		const thread = selPost ? this.threadLine(kit, selPost, W) : undefined;
		const msgBody = thread ? [...md, "", thread] : md;

		const fixed = head.length + footer.length;
		let budget = Math.max(0, rows - fixed);
		const out = [...head];

		if (!this.expanded) {
			// Roster first, unless it would crowd out the posts.
			const showRoster = budget - roster.length - 1 >= 6;
			if (showRoster) {
				out.push(...roster, border());
				budget -= roster.length + 1;
			}
			const postRows = Math.min(posts.length, Math.max(3, Math.ceil((budget - 3) * 0.55)));
			out.push(...this.postLines(kit, posts, postRows, W, clock));
			out.push(border());
			budget -= postRows + 2;
		}

		const msgRows = Math.max(0, budget - 1);
		const maxScroll = Math.max(0, msgBody.length - msgRows);
		this.msgScroll = Math.min(this.msgScroll, maxScroll);
		const shown = msgBody.slice(this.msgScroll, this.msgScroll + msgRows);
		if (selPost) {
			const refTxt = selPost.ref ? ` · ref #${selPost.ref}` : "";
			const range = msgBody.length
				? ` · lines ${this.msgScroll + 1}–${this.msgScroll + shown.length} of ${msgBody.length}`
				: "";
			out.push(
				" " +
					t.bold("Message") +
					t.fg(
						"muted",
						` · #${selPost.seq} ${route(selPost.from, selPost.to)} · ${clock(selPost.ts, true)}${refTxt}${range}`,
					),
			);
		} else {
			out.push(` ${t.bold("Message")}`);
		}
		out.push(...shown);
		while (out.length + footer.length < rows) out.push("");
		return [...out.slice(0, Math.max(0, rows - footer.length)), ...footer].map((l) => clip(l, W));
	}

	private hintItems(narrow = false): [string, string][] {
		if (this.expanded)
			return [
				["↑↓", "scroll"],
				["enter", "collapse"],
				["esc", "back"],
			];
		const items: [string, string][] = [
			["esc", "back"],
			["tab", paneLabel(this.nextPane())],
			["↑↓", "select"],
			["enter", narrow ? "open" : "expand"],
			["f", "follow"],
			["p", `filter${this.filter ? `: ${this.filter}` : ""}`],
			["o", narrow ? "open" : "open member"],
			["n", "nudge"],
		];
		if (this.policy.userPosts === "direct") items.push(["@", narrow ? "post" : "post as you"]);
		return items;
	}

	private rosterLines(kit: RenderKit, W: number, narrow: boolean): string[] {
		const t = kit.theme;
		const snap = this.snap;
		const direct = this.policy.userPosts === "direct";
		const out: string[] = [];
		const paneTitle = (s: string, active: boolean) => (active ? t.fg("accent", t.bold(s)) : t.bold(s));
		out.push(
			" " +
				paneTitle("Roster", this.pane === "roster") +
				t.fg("muted", ` · ${snap.members.length} members${direct ? " + you" : ""} · ${countStates(snap)}`),
		);
		const header = narrow
			? `${cell("member", 13) + cell("state", 9) + lpad("ctx", 6)}  ${cell("read", 5)}now`
			: cell("member", 13) +
				cell("state", 10) +
				cell("tokens ↑/↓", 14) +
				lpad("cost", 8) +
				"  " +
				lpad("ctx", 6) +
				"  " +
				cell("read", 6) +
				cell("post", 6) +
				"now";
		out.push(t.fg("dim", `     ${header}`));
		snap.members.forEach((m, i) => {
			const cursor = this.pane === "roster" && i === this.rosterSel ? t.fg("accent", ">") : " ";
			const name = m.flagged ? t.fg("error", t.bold(cell(m.id, 13))) : cell(m.id, 13);
			const ctx = m.role === "monitor" ? t.fg("dim", lpad("–", 6)) : lpad(tokens(m.contextTokens), 6);
			const read = `#${m.readCursor}`;
			const post = m.lastPost !== undefined ? `#${m.lastPost}` : "–";
			const activity =
				m.role === "coordinator" ? `this session · ${m.activity.replace(/^this session · /, "")}` : m.activity;
			const now = t.fg(
				m.flagged ? "error" : "muted",
				m.model ? `${m.model.provider}/${fullModelId(m.model)} · ${activity}` : activity,
			);
			let line: string;
			if (narrow) {
				line = ` ${cursor} ${dot(t, m.state, m.flagged)} ${name}${stateText(t, m.state, 9, m.flagged)}${ctx}  ${cell(read, 5)}${now}`;
			} else {
				const tok =
					m.role === "monitor"
						? t.fg("dim", cell("0 model calls", 14))
						: cell(`↑${tokens(promptTokens(m.usage))} ↓${tokens(m.usage.output)}`, 14);
				const cost =
					m.role === "monitor"
						? t.fg("dim", lpad("–", 8))
						: lpad(m.costIncomplete ? "unknown" : usd(m.usage.costUsd), 8);
				line = ` ${cursor} ${dot(t, m.state, m.flagged)} ${name}${stateText(t, m.state, 10, m.flagged)}${tok}${cost}  ${ctx}  ${cell(read, 6)}${cell(post, 6)}${now}`;
			}
			out.push(clip(line, W));
		});
		if (direct) {
			out.push(
				clip(
					`   ${t.fg("dim", "·")} ${t.fg("accent", cell("you", 13))}${t.fg("muted", cell("watching", narrow ? 9 : 10))}${t.fg("muted", "press @ to post to the board as you")}`,
					W,
				),
			);
		}
		return out;
	}

	private postLines(
		kit: RenderKit,
		posts: BoardEntry[],
		n: number,
		W: number,
		clock: (ts: number, s?: boolean) => string,
	): string[] {
		const t = kit.theme;
		const active = this.pane === "posts";
		const filter = this.filter ? `from or to: ${this.filter}` : "from: anyone · to: anyone";
		const out = [
			" " +
				(active ? t.fg("accent", t.bold("Posts")) : t.bold("Posts")) +
				t.fg("muted", ` · ${posts.length} · ${filter}`),
		];
		const idx = Math.max(
			0,
			posts.findIndex((p) => p.seq === this.sel),
		);
		const start = Math.max(0, Math.min(idx - Math.floor(n / 2), posts.length - n));
		const routeW = W < 120 ? 22 : 25;
		for (const p of posts.slice(start, start + n)) {
			const isSel = p.seq === this.sel;
			const marker = isSel ? t.fg("accent", ">") : " ";
			const r =
				p.from === "system"
					? t.fg("dim", cell("system", routeW))
					: cell(`${p.from} ${t.fg("dim", "→")} ${p.to.length ? p.to.join(", ") : "all"}`, routeW);
			const body =
				p.kind === "system"
					? t.fg("dim", oneLine(p.text))
					: p.kind === "alert"
						? t.fg("warning", oneLine(p.text))
						: oneLine(p.text);
			let line = ` ${marker} ${lpad(`#${p.seq}`, 4)}  ${t.fg("dim", clock(p.ts))}  ${r} ${body}`;
			line = clip(line, W);
			out.push(isSel ? t.bold(line) : line);
		}
		return out;
	}

	/** `#8 worker-1 ready … → #9 … → #10 …`: refs back from the post, then replies to it. */
	threadLine(kit: RenderKit, post: BoardEntry, W: number): string | undefined {
		const t = kit.theme;
		const bySeq = new Map(this.snap.posts.map((p) => [p.seq, p]));
		const chain: BoardEntry[] = [post];
		let cur = post;
		while (cur.ref !== undefined && chain.length < 4) {
			const prev = bySeq.get(cur.ref);
			if (!prev || chain.includes(prev)) break;
			chain.unshift(prev);
			cur = prev;
		}
		for (const p of this.snap.posts) if (p.ref === post.seq && chain.length < 6) chain.push(p);
		if (chain.length < 2) return undefined;
		const words = (s: string) => oneLine(s).split(/\s+/).slice(0, 4).join(" ");
		const item = (p: BoardEntry) => {
			const txt = `#${p.seq} ${p.from === "system" ? "" : `${p.from} `}${words(p.text)}`;
			return p.seq === post.seq ? txt : t.fg("muted", txt);
		};
		return clip(`   ${t.fg("dim", "thread  ")}${chain.map(item).join(t.fg("muted", " → "))}`, W);
	}
}
