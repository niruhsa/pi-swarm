import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize } from "./metrics.mjs";
import { hash, read, requireThat } from "./spec.mjs";

const fmt = (x) => (Number.isFinite(x) ? Number(x.toFixed(6)) : "n/a");
const ratio = (r) => (r.d ? `${r.n}/${r.d} (${fmt(r.value * 100)}%)` : "n/a");
export function markdown(report) {
	const lines = [
		"# Independent delivery benchmark",
		"",
		`${report.model} · ${report.revision}`,
		"",
		report.pilot
			? "Wiring pilot only. No winner can be inferred."
			: "Exploratory sample. Intervals resample tasks with all repeats.",
		report.partial
			? "Partial manifest. Planned cells remain outside the approved starts."
			: "All planned trials started.",
		report.incomplete ? "Missing data or input drift. Definitive comparisons are suppressed." : "",
		"",
	];
	function table(name, arms) {
		lines.push(
			`## ${name}`,
			"",
			"| Arm | Planned | Declined | Starts | Scored | Missing | Unknown | Success | False claim bounds | Coverage | First pass | Regressions | Help | Tokens | Known USD | Outstanding USD | USD / success | Median / p90 ms | Timeouts |",
			"|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
		);
		for (const [arm, r] of Object.entries(arms))
			lines.push(
				`| ${[arm, r.planned, r.declined, r.started, r.evaluated, r.missing, r.unknown, ratio(r.success), `${ratio(r.falseCompletion)} to ${ratio(r.falseUpper)}`, ratio(r.coverage), ratio(r.first), ratio(r.regression), ratio(r.intervention), Object.values(r.tokens).reduce((a, b) => a + b, 0), fmt(r.knownUsd), fmt(r.outstandingUsd), fmt(r.perSuccess), `${fmt(r.medianMs)} / ${fmt(r.p90Ms)}`, r.timeouts].join(" | ")} |`,
			);
		lines.push("");
	}
	table("Model totals", report.arms);
	lines.push(
		"## Completion and accounting",
		"",
		"| Arm | Claims | Waived | Correct without claim | Claimed pass / fail / unknown | Native coverage | Unobserved first | Recovered / lost | Missing regression pairs | Rework / distinct | Path overlap | Incomplete teams | Incomplete spend | Agent seconds | By deadline |",
		"|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
	);
	for (const [arm, r] of Object.entries(report.arms)) {
		const claimed = r.crossTab.claimed;
		lines.push(
			`| ${[arm, r.claims, r.waived, r.unclaimed, [claimed.pass, claimed.fail, claimed.unknown].join(" / "), ratio(r.native), r.missingFirst, [r.recovered, r.lost].join(" / "), r.missingPairs, arm === "single" ? "n/a" : [r.rework, r.reopened].join(" / "), ratio(r.overlap), r.teamMissing, r.incomplete, fmt(r.agentMs / 1000), ratio(r.byDeadline)].join(" | ")} |`,
		);
	}
	lines.push("");
	lines.push(
		"## Paired comparisons",
		"",
		"| Difference | Pairs | Missing | Wins / ties / losses | Change in pp | 95% interval | Additional USD / gain | Joint successes | Median change ms | All-start USD | Timeouts | Interpretation |",
		"|---|---|---|---|---|---|---|---|---|---|---|---|",
	);
	for (const c of report.comparisons)
		lines.push(
			`| ${[`${c.a} vs ${c.b}`, c.pairs, c.missing, [c.wins, c.ties, c.losses].join(" / "), fmt(c.pp), c.interval?.map(fmt).join(" to ") ?? "n/a", fmt(c.incrementalUsd), c.joint, fmt(c.medianDeltaMs), c.allStartUsd.map(fmt).join(" / "), c.timeouts.join(" / "), c.interpretation].join(" | ")} |`,
		);
	lines.push("");
	for (const [id, rows] of Object.entries(report.tasks)) table(`Task · ${id}`, rows);
	for (const [id, rows] of Object.entries(report.categories)) table(`Category · ${id}`, rows);
	lines.push(
		"Ratios include their denominators. Known cost is a lower bound when accounting is incomplete. See the JSON for claim cross-tabs, missing pairs, rework, overlap, intervention types, native coverage, stop times and token categories.",
		"",
	);
	return lines.join("\n");
}
export function loadManifest(dir) {
	const { digest, ...manifest } = read(join(dir, "manifest.json"));
	requireThat(hash(manifest) === digest && manifest.version === 1, "manifest drift");
	return { ...manifest, digest };
}
export function interrupted(cell, digest, events) {
	const holds = new Map(),
		usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let usd = 0,
		attempts = 0;
	for (const r of events) {
		if (r.event === "reserved") {
			holds.set(r.attempt, r.maximum);
			attempts++;
		}
		if (r.event === "charged" && holds.delete(r.attempt)) {
			usd += r.usd;
			for (const k of Object.keys(usage)) usage[k] += r.usage[k];
		}
	}
	return {
		cell: cell.id,
		digest,
		approved: events.some((e) => e.event === "approved"),
		input: cell.input,
		block: cell.block,
		mismatch: true,
		reason: "cancelled",
		spend: { usd, usage, attempts, outstandingUsd: [...holds.values()].reduce((s, n) => s + n, 0), incomplete: true },
	};
}
export function report(dir, manifest = loadManifest(dir)) {
	const trials = [],
		receipts = [];
	for (const cell of manifest.cells) {
		requireThat(/^[a-z0-9-]+$/.test(cell.id), "invalid cell");
		const folder = join(dir, cell.id),
			run = join(folder, "run.json"),
			journal = join(folder, "events.jsonl");
		if (!existsSync(run)) {
			if (existsSync(journal)) {
				const lines = readFileSync(journal, "utf8").split("\n");
				trials.push(
					interrupted(
						cell,
						manifest.digest,
						lines.slice(0, -1).map((line) => JSON.parse(line)),
					),
				);
			}
			continue;
		}
		const { seal, ...row } = read(run);
		requireThat(hash(row) === seal && row.cell === cell.id && row.version === 1, "corrupt terminal row");
		trials.push(row);
		const file = join(folder, "receipts.json");
		if (existsSync(file)) {
			const data = read(file);
			if (hash(data) === row.receipts) receipts.push(...data);
		}
	}
	const result = summarize(manifest, trials, receipts);
	for (const [ext, data] of [
		["md", markdown(result)],
		["json", `${JSON.stringify(result, null, 2)}\n`],
	]) {
		const path = join(dir, `report.${ext}`);
		writeFileSync(`${path}.tmp`, data, { mode: 0o600, flag: "wx" });
		renameSync(`${path}.tmp`, path);
	}
	return result;
}
