import { isDeepStrictEqual } from "node:util";
import { evaluatorVersion } from "./evaluate.mjs";
import { hash, random, requireThat } from "./spec.mjs";

export const rate = (n, d) => ({ n, d, value: d ? n / d : null });
const sum = (rows, f) => rows.reduce((s, r) => s + Number(f(r)), 0);
const count = (rows, f) => rows.filter(f).length;
function quantile(numbers, p) {
	const values = [...numbers].sort((a, b) => a - b);
	return values[Math.ceil(p * values.length) - 1] ?? null;
}
function score(candidate, spec, receipts) {
	const checks = spec.checks;
	const mandatory = spec.task.criteria.filter((c) => c.mandatory);
	const statuses = new Map();
	const rows = candidate ? (receipts.get(candidate.id) ?? []) : [];
	const extra = rows.some((r) => !checks.some((c) => c.id === r.check));
	for (const c of checks) {
		const matching = rows.filter((r) => r.check === c.id);
		if (extra || matching.length !== 1) continue;
		const { seal, ...row } = matching[0];
		if (
			hash(row) === seal &&
			row.tree === candidate.tree &&
			row.task === spec.task.id &&
			row.version === spec.task.version &&
			row.packDigest === spec.packDigest &&
			row.evaluatorVersion === evaluatorVersion &&
			isDeepStrictEqual(c.requirements, row.requirements) &&
			Number.isFinite(row.durationMs) &&
			row.durationMs >= 0 &&
			/^[a-f0-9]{64}$/.test(row.evidenceDigest) &&
			["pass", "fail"].includes(row.status)
		)
			statuses.set(c.id, row.status);
	}
	const protectedChecks = checks.filter((c) => c.protected && spec.baseline[c.id]);
	const required = checks.filter((c) => c.protected || c.requirements.some((id) => mandatory.some((m) => m.id === id)));
	const covered = count(
		mandatory,
		(m) =>
			checks.some((c) => c.requirements.includes(m.id)) &&
			checks.filter((c) => c.requirements.includes(m.id)).every((c) => statuses.get(c.id) === "pass"),
	);
	const failed = !candidate || required.some((c) => statuses.get(c.id) === "fail");
	const missing = required.some((c) => !statuses.has(c.id));
	return {
		verdict: failed ? "fail" : missing ? "unknown" : "pass",
		covered,
		possible: mandatory.length,
		regressions: count(protectedChecks, (c) => statuses.get(c.id) === "fail"),
		pairs: count(protectedChecks, (c) => statuses.has(c.id)),
		protected: protectedChecks.length,
		unresolved: !!candidate && missing,
	};
}
function aggregate(planned, rows, declined) {
	const n = rows.length;
	const success = rows.filter((r) => r.pass);
	const claims = rows.filter((r) => r.claim);
	const falseClaims = count(claims, (r) => r.final.verdict === "fail");
	const unknownClaims = count(claims, (r) => r.final.verdict === "unknown");
	const evaluated = rows.filter((r) => r.hasDelivery && !r.final.unresolved);
	const knownUsd = sum(rows, (r) => r.spend?.usd ?? 0);
	const incomplete = count(rows, (r) => !Number.isFinite(r.spend?.usd) || r.spend.incomplete);
	const latency = success.map((r) => r.verifiedMs).filter(Number.isFinite);
	const stop = rows.map((r) => r.stopMs).filter(Number.isFinite);
	const comparable = sum(rows, (r) => r.final.pairs);
	const requirements = sum(rows, (r) => r.final.possible);
	const teams = rows.filter((r) => r.arm !== "single");
	const verdicts = (group) =>
		Object.fromEntries(["pass", "fail", "unknown"].map((v) => [v, count(group, (r) => r.final.verdict === v)]));
	return {
		planned,
		started: n,
		declined,
		pending: planned - n - declined,
		evaluated: evaluated.length,
		missing: count(rows, (r) => !r.hasDelivery),
		unknown: count(rows, (r) => r.final.unresolved),
		mismatches: count(rows, (r) => r.mismatch),
		success: rate(success.length, n),
		claims: claims.length,
		waived: count(claims, (r) => r.waived),
		unclaimed: count(success, (r) => !r.claim),
		crossTab: { claimed: verdicts(claims), unclaimed: verdicts(rows.filter((r) => !r.claim)) },
		falseCompletion: rate(falseClaims, claims.length),
		falseUpper: rate(falseClaims + unknownClaims, claims.length),
		coverage: rate(
			sum(rows, (r) => r.final.covered),
			requirements,
		),
		native: rate(
			sum(teams, (r) => r.native),
			sum(teams, (r) => r.final.possible),
		),
		regression: rate(
			sum(rows, (r) => r.final.regressions),
			comparable,
		),
		missingPairs: sum(rows, (r) => r.final.protected) - comparable,
		regressedDeliveries: rate(
			count(evaluated, (r) => r.final.regressions > 0),
			evaluated.length,
		),
		first: rate(
			count(rows, (r) => r.first.verdict === "pass"),
			n,
		),
		missingFirst: count(rows, (r) => !r.hasFirst),
		unknownFirst: count(rows, (r) => r.first.unresolved),
		recovered: count(success, (r) => r.hasFirst && r.first.verdict === "fail"),
		lost: count(rows, (r) => r.first.verdict === "pass" && r.final.verdict === "fail"),
		intervention: rate(
			count(rows, (r) => r.help?.length),
			n,
		),
		scripted: count(rows, (r) => r.help?.some((h) => h.scripted)),
		direct: count(rows, (r) => r.help?.some((h) => h.direct)),
		unscripted: count(rows, (r) => r.help?.some((h) => !h.scripted)),
		rework: sum(teams, (r) => r.team?.rework ?? 0),
		reopened: sum(teams, (r) => r.team?.reopened ?? 0),
		teamMissing: count(teams, (r) => !r.team || r.team.incomplete),
		overlap: rate(
			sum(teams, (r) => r.team?.overlap ?? 0),
			sum(teams, (r) => r.team?.paths ?? 0),
		),
		plannedSharing: sum(teams, (r) => r.team?.plannedSharing ?? 0),
		knownUsd,
		outstandingUsd: sum(rows, (r) => r.spend?.outstandingUsd ?? 0),
		incomplete,
		totalUsd: incomplete ? null : knownUsd,
		perSuccess: incomplete || !success.length ? null : knownUsd / success.length,
		tokens: Object.fromEntries(
			["input", "output", "cacheRead", "cacheWrite"].map((k) => [k, sum(rows, (r) => r.spend?.usage?.[k] ?? 0)]),
		),
		requests: sum(rows, (r) => r.spend?.attempts ?? 0),
		unknownUsage: count(rows, (r) => !r.spend?.usage || r.spend.held > 0),
		unreconciled: count(rows, (r) => r.spend?.mismatch),
		agentMs: sum(stop, (ms) => ms),
		medianMs: quantile(latency, 0.5),
		p90Ms: quantile(latency, 0.9),
		timeMissing: n - stop.length + success.length - latency.length,
		stopMedianMs: quantile(stop, 0.5),
		stopP90Ms: quantile(stop, 0.9),
		timeouts: count(rows, (r) => r.reason === "timeout"),
		byDeadline: rate(
			count(success, (r) => r.verifiedMs <= r.deadline),
			n,
		),
	};
}
function bootstrap(pairs, seed) {
	if (!pairs.length) return null;
	const groups = [...Map.groupBy(pairs, (p) => p.task).values()];
	const rng = random(seed),
		deltas = [];
	for (let i = 0; i < 2000; i++) {
		let n = 0,
			net = 0;
		for (let j = 0; j < groups.length; j++) {
			const group = groups[Math.floor(rng() * groups.length)];
			n += group.length;
			net += sum(group, (p) => p.delta);
		}
		deltas.push((100 * net) / n);
	}
	return [quantile(deltas, 0.025), quantile(deltas, 0.975)];
}
const comparisons = [
	["current", "single"],
	["evidence", "current"],
	["review", "current"],
	["combined", "current"],
	["combined", "review"],
	["combined", "evidence"],
];
function compare(a, b, manifest, rows, totals) {
	const pairs = [];
	const planned = manifest.cells.filter((c) => c.arm === a).length;
	for (const block of Map.groupBy(rows, (r) => r.block).values()) {
		const x = block.find((r) => r.arm === a),
			y = block.find((r) => r.arm === b);
		if (!x || !y || block.some((r) => r.mismatch) || x.final.unresolved || y.final.unresolved) continue;
		pairs.push({
			task: x.task,
			delta: Number(x.pass) - Number(y.pass),
			cost: x.spend?.usd - y.spend?.usd,
			joint: x.pass && y.pass,
			ms: x.verifiedMs - y.verifiedMs,
		});
	}
	const net = sum(pairs, (p) => p.delta);
	const joint = pairs.filter((p) => p.joint && Number.isFinite(p.ms));
	const costKnown = !totals[a].incomplete && !totals[b].incomplete;
	const usable =
		pairs.length === planned &&
		rows.length === manifest.cells.length &&
		costKnown &&
		!totals[a].timeMissing &&
		!totals[b].timeMissing &&
		!manifest.pilot;
	return {
		a,
		b,
		pairs: pairs.length,
		missing: planned - pairs.length,
		wins: count(pairs, (p) => p.delta === 1),
		ties: count(pairs, (p) => !p.delta),
		losses: count(pairs, (p) => p.delta === -1),
		pp: pairs.length ? (100 * net) / pairs.length : null,
		interval: bootstrap(pairs, manifest.suite.seed),
		joint: joint.length,
		medianDeltaMs: quantile(
			joint.map((p) => p.ms),
			0.5,
		),
		incrementalUsd: net > 0 && costKnown ? sum(pairs, (p) => p.cost) / net : null,
		allStartUsd: [totals[a].totalUsd, totals[b].totalUsd],
		timeouts: [totals[a].timeouts, totals[b].timeouts],
		interpretation: manifest.pilot
			? "Wiring pilot only"
			: !usable || net <= 0 || !joint.length
				? "Overhead lacks demonstrated benefit"
				: "Exploratory paired improvement",
	};
}
export function summarize(manifest, trials, receipts) {
	const bySample = Map.groupBy(receipts, (r) => r.sample);
	const byId = new Map(),
		samples = new Set();
	for (const t of trials) {
		requireThat(
			t.digest === manifest.digest && !byId.has(t.cell) && manifest.cells.some((c) => c.id === t.cell),
			"duplicate or foreign trial",
		);
		byId.set(t.cell, t);
		for (const id of new Set([t.first?.id, t.final?.id].filter(Boolean))) {
			requireThat(!samples.has(id), "reused sample");
			samples.add(id);
		}
	}
	const rows = [],
		declined = [];
	for (const cell of manifest.cells) {
		const t = byId.get(cell.id);
		if (!t) continue;
		if (!t.approved) {
			declined.push(cell);
			continue;
		}
		const spec = manifest.tasks[cell.task];
		const final = score(t.final, spec, bySample),
			first = score(t.first, spec, bySample);
		rows.push({
			...cell,
			final,
			first,
			hasDelivery: !!t.final,
			hasFirst: !!t.first,
			pass: final.verdict === "pass",
			claim: t.claim === true,
			waived: t.waived === true,
			help: t.help,
			spend: t.spend,
			reason: t.reason,
			team: t.team,
			native: count(spec.task.criteria, (c) => c.mandatory && t.native?.includes(c.id)),
			verifiedMs: t.verifiedMs,
			stopMs: t.stopMs,
			deadline: manifest.suite.limits.wallMs,
			mismatch: t.mismatch || t.block !== cell.block || t.input !== cell.input,
		});
	}
	const group = (filter) =>
		Object.fromEntries(
			manifest.suite.arms.map((arm) => {
				const pick = (r) => r.arm === arm && filter(r);
				return [arm, aggregate(count(manifest.cells, pick), rows.filter(pick), count(declined, pick))];
			}),
		);
	const arms = group(() => true);
	const tasks = Object.fromEntries(manifest.suite.cases.map((id) => [id, group((r) => r.task === id)]));
	const category = (id) => manifest.tasks[id].task.category;
	const categories = Object.fromEntries(
		[...new Set(manifest.suite.cases.map(category))].map((c) => [c, group((r) => category(r.task) === c)]),
	);
	return {
		version: 1,
		digest: manifest.digest,
		campaign: manifest.campaign,
		model: manifest.profile.id,
		revision: manifest.profile.revision,
		profile: hash(manifest.profile),
		resources: {
			cpus: manifest.suite.limits.cpus,
			memoryMiB: manifest.suite.limits.memoryMiB,
			hardware: manifest.runtime?.cpu,
			maxActiveTurns: manifest.suite.limits.maxActiveTurns,
		},
		pilot: manifest.pilot,
		exploratory: true,
		partial: rows.length !== manifest.cells.length,
		incomplete: Object.values(arms).some(
			(a) => a.unknown || a.mismatches || a.incomplete || a.timeMissing || a.unknownFirst,
		),
		arms,
		tasks,
		categories,
		comparisons: comparisons.map(([a, b]) => compare(a, b, manifest, rows, arms)),
	};
}
