import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { adviceLine, precedence, trusted } from "./context.ts";
import { type Batch, propose, readHistory, type Terminal } from "./history.ts";
import { type Reason, resolveProject, validRun, verify, verifyBatch } from "./repository.ts";
import { citation, type Entry, type Proposal, type VerifiedProposal } from "./schema.ts";
import { applyApprovedChange, conflict, loadStore, sameSnapshot } from "./store.ts";

type Pending = { session: string; cwd: string; batch: Batch; notified: boolean };
const why = (reason: Reason) => (reason === "pending-merge" ? "Review after merge" : reason);
const destination = ".pi/swarm-memory/approved.json";
function describe(row: Proposal | VerifiedProposal) {
	const { source: s, sourceRevision: r } = row;
	const revision =
		r.kind === "unknown"
			? "unknown"
			: r.kind === "branch"
				? `branch observation ${r.commit}`
				: r.kind === "folder"
					? `folder ${r.manifest}`
					: `Git ${r.commit}`;
	const k = s.knowledge,
		c = s.check;
	return [
		`${row.kind} · ${JSON.stringify(row.fact)}`,
		`References · ${row.anchors.map(citation).join(", ")}`,
		`Run ${s.run} · ${s.digest} · ${s.endedAt} · ${s.outcome} ${s.status ?? ""}`,
		`Author · ${s.author.role} ${s.author.member.slice(0, 12)}`,
		k && [k.id, "revision", k.revision, "sequence", k.sequence].join(" "),
		s.sourceAuthor && `Post #${s.post} · ${s.sourceAuthor.role} ${s.sourceAuthor.member.slice(0, 12)}`,
		c && `Check ${c.checkId} · ${c.attemptId} · ${c.definitionId} · verifier ${c.verifier.slice(0, 12)}`,
		`Source · ${revision}`,
		"lastVerifiedRevision" in row && `Checkout · ${JSON.stringify(row.lastVerifiedRevision)}`,
		"id" in row && `Future coordinator text\n${adviceLine(row)}`,
	]
		.filter(Boolean)
		.join("\n");
}
function corroboration(row: VerifiedProposal) {
	const r = row.sourceRevision;
	return [
		"I checked the cited project files and this observation is accurate and safe to share.",
		(r.kind === "unknown" || r.kind === "branch") &&
			"I independently corroborated this legacy observation without a delivery revision.",
		row.kind === "known-issue" && "I confirmed the documented issue still exists and is reproducible.",
		row.kind === "strategy" && "I confirmed the link between this approach and the passing check.",
		row.kind === "test-command" && "The receipt supports only the invocation. It establishes no coverage.",
	]
		.filter(Boolean)
		.join("\n");
}
function errorCode(e: unknown) {
	const safe = ["unsafe", "stale", "busy", "capacity", "write-failed", "duplicate", "conflict"];
	return e instanceof Error && safe.includes(e.message) ? e.message : "unavailable";
}

// A dialog lifetime is intentionally independent of model approval. A new run, a
// replacement dialog or shutdown aborts the UI and invalidates every awaiting continuation.
export class MemoryReview {
	private pending?: Pending;
	private dialog?: AbortController;
	private epoch = 0;
	constructor(private idle: () => boolean) {}
	cancel() {
		this.dialog?.abort();
		this.dialog = undefined;
	}
	reset() {
		this.cancel();
		this.pending = undefined;
		this.epoch++;
	}
	observe(ctx: ExtensionContext, session: string, cwd: string, runId: string, terminal: Terminal) {
		const epoch = this.epoch;
		queueMicrotask(() => {
			try {
				if (this.epoch !== epoch || !trusted(ctx) || ctx.sessionManager.getSessionId() !== session || ctx.cwd !== cwd)
					return;
				const batch = propose(readHistory({ cwd, runId, terminal }));
				if (!batch.proposals.length) return;
				this.pending = { session, cwd, batch, notified: false };
				this.notify(ctx);
			} catch {
				/* Memory must never interrupt the controller or its teardown. */
			}
		});
	}
	notify(ctx?: ExtensionContext) {
		const p = this.pending;
		if (
			!p ||
			p.notified ||
			!ctx ||
			!this.idle() ||
			!trusted(ctx) ||
			ctx.cwd !== p.cwd ||
			ctx.sessionManager.getSessionId() !== p.session
		)
			return;
		p.notified = true;
		const kinds = [...new Set(p.batch.proposals.map((row) => row.kind))];
		ctx.ui.notify(
			"Review " +
				p.batch.proposals.length +
				" project memory suggestions (" +
				kinds.join(", ") +
				") with /swarm memory.",
			"info",
		);
	}
	async manage(ctx: ExtensionContext, rest: string, available: () => boolean) {
		if (!trusted(ctx) || ctx.signal?.aborted) return;
		if (!available() || !ctx.isIdle?.()) {
			ctx.ui.notify("Review project memory when planning and the swarm have stopped and Pi is idle.", "info");
			return;
		}
		const runId = rest.match(/^review (\S+)$/)?.[1];
		if (rest && (!runId || !validRun(runId))) {
			ctx.ui.notify("Use /swarm memory or /swarm memory review <run-id>.", "info");
			return;
		}
		this.cancel();
		const controller = new AbortController();
		this.dialog = controller;
		const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
		const opts = { signal, blockedKind: "permission" as const };
		const session = ctx.sessionManager.getSessionId(),
			cwd = ctx.cwd;
		const current = () =>
			!signal.aborted &&
			this.dialog === controller &&
			ctx.cwd === cwd &&
			ctx.sessionManager.getSessionId() === session &&
			trusted(ctx) &&
			ctx.isIdle() &&
			!ctx.signal?.aborted &&
			available();
		const check = () => {
			if (!current()) throw Error("stale");
		};
		try {
			const project = await resolveProject(cwd);
			check();
			const store = await loadStore(project, signal);
			check();
			const pending = this.pending;
			const capture = () =>
				runId
					? propose(readHistory({ cwd, runId }))
					: pending?.session === session && pending.cwd === cwd
						? pending.batch
						: undefined;
			const batch = capture();
			const rows = batch?.proposals ?? [];
			const fresh = () => {
				if (!current()) return false;
				if (runId && !isDeepStrictEqual(batch, capture())) return false;
				return true;
			};
			const recheck = async () => {
				if (!fresh() || !sameSnapshot(store, await loadStore(project, signal)) || !fresh()) throw Error("stale");
			};
			const approved = await verifyBatch(project, store.entries, signal);
			check();
			const candidates = await verifyBatch(project, rows, signal, "", batch?.delivery);
			check();
			const choices = new Map<string, Proposal | Entry>();
			for (const [i, row] of rows.entries()) {
				const candidate = candidates[i]!;
				if (candidate.ok) {
					const old = store.entries.findIndex((e) => e.id === candidate.value.id);
					if (old !== -1 && approved[old]?.ok) continue;
				}
				const label = candidate.ok || row.kind === "unclassified" ? "" : ` · ${why(candidate.reason)}`;
				choices.set(`Review ${i + 1} · ${row.kind} · ${JSON.stringify(row.fact)}${label}`, row);
			}
			for (const [i, row] of store.entries.entries()) {
				const status = approved[i]!;
				choices.set(
					"Approved " +
						(i + 1) +
						" · " +
						row.kind +
						" · " +
						JSON.stringify(row.fact) +
						(status.ok ? "" : ` · withheld (${why(status.reason)})`),
					row,
				);
			}
			if (!choices.size) {
				ctx.ui.notify(
					runId ? "No eligible suggestions in that history." : "No pending suggestions or approved project memory.",
					"info",
				);
				return;
			}
			const choice = await ctx.ui.select(
				`Project memory · untrusted observations\n${precedence}`,
				["Later", ...choices.keys()],
				opts,
			);
			if (!choice || !choices.has(choice)) return;
			await recheck();
			const row = choices.get(choice)!;
			if ("id" in row) {
				const prior = approved[store.entries.indexOf(row)]!;
				const detail = [
					describe(row),
					`Approved ${row.approvedAt} · last verified ${row.lastVerifiedAt}`,
					prior.ok ? "Available for consent" : `Withheld · ${why(prior.reason)}`,
					destination,
				].join("\n");
				if ((await ctx.ui.select(detail, ["Later", "Remove"], opts)) !== "Remove") return;
				await recheck();
				if (!(await ctx.ui.confirm("Remove this fact?", detail, opts))) return;
				await recheck();
				await applyApprovedChange(project, store, { action: "remove", id: row.id, current: fresh });
				if (current()) ctx.ui.notify("Removed one project memory fact.", "info");
				return;
			}
			const drop = () => {
				if (this.pending?.session === session && this.pending.cwd === cwd) {
					const proposals = this.pending.batch.proposals.filter((p) => !isDeepStrictEqual(p, row));
					this.pending.batch = { ...this.pending.batch, proposals };
				}
			};
			let proposal = row;
			if (row.kind === "unclassified") {
				const kind = await ctx.ui.select(describe(row), ["Later", "architecture", "convention", "Reject"], opts);
				await recheck();
				if (kind === "Reject") return drop();
				if (kind !== "architecture" && kind !== "convention") return;
				proposal = { ...row, kind };
			}
			const verified = await verify(project, proposal, batch?.delivery);
			check();
			if (row.kind !== "unclassified" && !isDeepStrictEqual(candidates[rows.indexOf(row)], verified))
				throw Error("stale");
			const old = verified.ok ? conflict(store, verified.value) : undefined;
			const action = old ? "Replace" : "Save this fact";
			const detail = verified.ok
				? [
						old && `Previous observation\n${describe(old)}`,
						old && "Proposed replacement",
						describe(verified.value),
						precedence,
						corroboration(verified.value),
						"Save locally in " +
							destination +
							". A later coordinator may receive this text, including through an external provider, only with separate consent.",
					]
						.filter(Boolean)
						.join("\n\n")
				: `${describe(row)}\nWithheld · ${why(verified.reason)}`;
			const change = await ctx.ui.select(detail, ["Later", "Reject", ...(verified.ok ? [action] : [])], opts);
			if (!change || change === "Later") return;
			await recheck();
			if (change === "Reject") return drop();
			if (change !== action || !verified.ok) return;
			const stillVerified = async () => {
				if (!isDeepStrictEqual(verified, await verify(project, proposal, batch?.delivery))) throw Error("stale");
				await recheck();
			};
			await stillVerified();
			if (!(await ctx.ui.confirm(`${action}?`, detail, opts))) return;
			await stillVerified();
			await applyApprovedChange(project, store, {
				action: "save",
				proposal,
				verified: verified.value,
				replace: old?.id,
				delivery: batch?.delivery,
				current: fresh,
			});
			if (current()) {
				drop();
				ctx.ui.notify("Saved one project memory fact.", "info");
			}
		} catch (e) {
			if (current())
				ctx.ui.notify(`Project memory unchanged (${errorCode(e)}). Reopen /swarm memory to review.`, "warning");
		} finally {
			if (this.dialog === controller) this.dialog = undefined;
		}
	}
}
