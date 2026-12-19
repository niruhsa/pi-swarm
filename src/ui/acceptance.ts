import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	type AcceptanceRow,
	type AcceptanceSnapshot,
	type Amendment,
	definitionChange,
	sameCriterion,
} from "../controller/acceptance.ts";
import type { LiveSwarm } from "../index.ts";
import { nextCriterionId, printable } from "../plan.ts";
import { checkLines, criterionText } from "./plan.ts";

export function acceptanceLines(view: AcceptanceSnapshot, width: number) {
	const { verified, waived, outstanding } = view.counts;
	return [
		`Acceptance v${view.criteriaVersion} · ${verified} verified · ${waived} waived · ${outstanding} outstanding`,
		...view.rows.map(
			(r) =>
				`${r.criterion.id} · @${r.criterion.owner} · ${r.criterion.mandatory ? "required" : "optional"} · ${r.status} · ${r.criterion.expected}${r.waiver ? ` · ${r.waiver.reason}` : r.reason ? ` · ${r.reason}` : ""}`,
		),
	].flatMap((s) => wrapTextWithAnsi(s, Math.max(1, width)));
}

function detail(row: AcceptanceRow) {
	const a = row.assessment;
	return [
		...criterionText(row.criterion),
		`Revision ${row.criterionRevision} · ${row.status}`,
		...row.attempts.map((r) => `${r.checkId}: ${r.state} ${r.attemptId ?? ""}`),
		...(row.handoff ? [`Handoff ${row.handoff.id}: ${row.handoff.note}`] : []),
		...(a
			? [`${a.id} ${a.kind}${row.assessmentCurrent ? "" : " (historical)"} ${a.attemptIds.join(", ")}: ${a.note}`]
			: []),
		...(row.reason ? [row.reason] : []),
		...(row.waiver ? [`User waiver: ${row.waiver.reason}`] : []),
	];
}

/** Require a separate permission response after displaying the entire proposed change. */
export async function manageCriteria(ctx: ExtensionContext, swarm: LiveSwarm, current: () => LiveSwarm | undefined) {
	if (!ctx.hasUI || !swarm.listAcceptance || !swarm.amendAcceptance) return;
	const { runId } = swarm;
	const view = await swarm.listAcceptance();
	const plan = swarm.snapshot().plan;
	const ensureCurrent = () => {
		if (current() !== swarm || runId !== swarm.runId || swarm.snapshot().acceptance?.serial !== view.serial)
			throw new Error("Swarm or criteria changed; reopen /swarm criteria");
	};
	const page = async (lines: string[], actions: string[]) => {
		const rows = lines.flatMap((s) => wrapTextWithAnsi(s, 48));
		for (let at = 0; ; ) {
			ensureCurrent();
			const choices = [...(at + 8 < rows.length ? ["Next page"] : actions), ...(at ? ["Previous page"] : []), "Cancel"];
			const choice = await ctx.ui.select(rows.slice(at, at + 8).join("\n"), choices);
			if (!choice || choice === "Cancel" || !choices.includes(choice)) return;
			ensureCurrent();
			if (choice === "Next page") at += 8;
			else if (choice === "Previous page") at -= 8;
			else return choice;
		}
	};
	ensureCurrent();
	const options = view.rows.map((r) => `${r.criterion.id} · @${r.criterion.owner} · ${r.status}`);
	const selection = await ctx.ui.select(
		`Criteria v${view.criteriaVersion} · ${view.revision?.token ?? view.unavailable}`,
		[...options, "Add", "Cancel"],
	);
	if (!selection || selection === "Cancel") return;
	ensureCurrent();
	const row = view.rows[options.indexOf(selection)];
	if (!row && selection !== "Add") return;
	const action = row ? await page(detail(row), ["Edit", row.waiver ? "Revoke waiver" : "Waive"]) : "Add";
	if (!action) return;
	const id = row?.criterion.id ?? nextCriterionId(view.rows.map((r) => r.criterion));
	const base = {
		runId,
		criterionId: id,
		criterionRevision: row?.criterionRevision ?? 0,
		criteriaVersion: view.criteriaVersion,
		serial: view.serial,
	};
	let change: Amendment;
	let message: string;
	if (action === "Waive" && row) {
		const reason = (await ctx.ui.input(`Reason for waiving ${id}`))?.trim();
		if (!reason) return;
		if (!printable(reason, 1000)) throw new Error("Supply a reason up to 1,000 printable characters");
		change = { ...base, action: "waive", reason };
		message = `Waive ${id} r${row.criterionRevision} only? ${reason}\nThis does not pass any check or waive review.`;
	} else if (action === "Revoke waiver" && row) {
		change = { ...base, action: "revoke" };
		message = `Revoke ${id} r${row.criterionRevision} waiver: ${row.waiver?.reason}? Current evidence will apply.`;
	} else if (action === "Edit" || action === "Add") {
		const checks = [...(plan.checks ?? []), ...view.addedChecks];
		const template = row?.criterion ?? {
			id,
			owner: "",
			mandatory: true,
			expected: "",
			verification: { procedure: "", checkIds: [] },
		};
		const value = await ctx.ui.editor(
			`${action} ${id} · approved IDs: ${checks.map((c) => c.id).join(", ")}. Optional sibling "check": new non-global definition.`,
			JSON.stringify({ criterion: template }, null, 2),
		);
		if (!value?.trim()) return;
		ensureCurrent();
		const { criterion, check } = JSON.parse(value);
		const draft: Amendment = { ...base, action: row ? "edit" : "add", criterion, check };
		const approved = definitionChange(plan, view, draft);
		if (row && sameCriterion(row.criterion, approved.criterion)) return;
		change = { ...draft, ...approved };
		const linked = plan.tasks?.filter((task) => task.criteria?.includes(id)).map((task) => task.id);
		const preview = [
			`Affected: ${id} only`,
			...(linked?.length
				? [
						`Linked tasks: ${linked.join(", ")}. Submitted work will reopen; other claims keep their owner and advance version.`,
					]
				: []),
			...(row ? ["Before:", ...criterionText(row.criterion), "Invalidates its handoff, assessments and waiver."] : []),
			"After:",
			...criterionText(approved.criterion),
			...(approved.check ? ["New immutable check:", ...checkLines({ ...plan, checks: [approved.check] }, 48)] : []),
		];
		if ((await page(preview, ["Proceed"])) !== "Proceed") return;
		message = `Apply ${action.toLowerCase()} to ${id}${approved.check ? ` and approve new check ${approved.check.id} with your OS privileges` : ""}?`;
	} else return;
	ensureCurrent();
	if (!(await ctx.ui.confirm(`Confirm ${action} · ${id}`, message, { blockedKind: "permission" }))) return;
	ensureCurrent();
	ctx.ui.notify(swarm.amendAcceptance(change), "info");
}
