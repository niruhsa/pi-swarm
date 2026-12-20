import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reviewed } from "./arms.mjs";
import { git, ref } from "./fixtures.mjs";
import { effective } from "./pi-rpc.mjs";
import { filename, hash, parse, read, requireThat } from "./spec.mjs";

const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
function descendant(dir, base, commit) {
	requireThat(sha(commit) && commit !== base && ref(dir, `${commit}^{commit}`) === commit, "missing or base object");
	git(dir, "merge-base", "--is-ancestor", base, commit);
}
export function pin(dir, base, commit, task, first = false) {
	if (!first || commit !== base) descendant(dir, base, commit);
	const tree = ref(dir, `${commit}^{tree}`),
		files = {};
	let bytes = 0;
	const names = git(dir, "ls-tree", "-rz", "-l", commit).toString().split("\0").filter(Boolean);
	requireThat(names.length <= 32, "oversized export");
	for (const entry of names) {
		const m = /^100644 blob ([a-f0-9]{40})\s+(\d+)\t(.+)$/.exec(entry);
		requireThat(m && filename(m[3]) && Number(m[2]) <= 65536, "unsafe tree");
		bytes += Number(m[2]);
		requireThat(bytes <= 262144, "oversized export");
		const data = git(dir, "cat-file", "blob", m[1]);
		files[m[3]] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
	}
	const diff = hash(git(dir, "diff", "--binary", "--no-ext-diff", "--no-textconv", base, commit));
	const sample = { id: randomUUID(), tree, task: task.id, version: task.version, files };
	return { sample, identity: { id: sample.id, tree, commit, diff } };
}
export function taskFacts(rows, task, paths) {
	const commits = new Map(),
		changed = new Map(),
		reopened = new Set(),
		keys = new Set();
	let incomplete = !rows?.length,
		feedback;
	for (const row of rows ?? []) {
		if (row.truncated || !row.history?.length) incomplete = true;
		let previous;
		const submissions = [row.submission];
		for (const item of row.history ?? []) {
			const key = `${row.id}/${item.version}`;
			if (keys.has(key)) continue;
			keys.add(key);
			if (item.state === "changes_requested" && ["review", "verified", "done"].includes(previous)) {
				reopened.add(key);
				if (!feedback || item.at < feedback) feedback = item.at;
			}
			previous = item.state;
			submissions.push(item.submission);
		}
		if (!submissions.some(Boolean)) incomplete = true;
		for (const s of submissions.filter(Boolean)) {
			if (!task.workers.some((w) => w.id === s.actor) || !s.contributions?.length) {
				incomplete = true;
				continue;
			}
			for (const c of s.contributions) {
				if (c.status !== "delivered" || !sha(c.value)) {
					incomplete = true;
					continue;
				}
				if (commits.has(c.value)) {
					if (commits.get(c.value) !== s.actor) incomplete = true;
					continue;
				}
				try {
					const list = paths(c.value, s.revision?.commit);
					commits.set(c.value, s.actor);
					for (const name of list) {
						if (!changed.has(name)) changed.set(name, new Set());
						changed.get(name).add(s.actor);
					}
				} catch {
					incomplete = true;
				}
			}
		}
	}
	const shared = [...changed.keys()].filter(
		(f) => new Set(task.tasks.filter((r) => r.files.includes(f)).map((r) => r.owner)).size > 1,
	);
	return {
		rework: reopened.size,
		reopened: new Set([...reopened].map((s) => s.split("/")[0])).size,
		feedback,
		paths: changed.size,
		overlap: [...changed.values()].filter((s) => s.size > 1).length,
		plannedSharing: shared.length,
		incomplete: incomplete || !commits.size,
	};
}
export function boundary(arm, results, evidence, feedback, nominationUtc) {
	const start = evidence.find((r) => r.event === "start");
	const nomination = results.review?.nominations?.[0];
	const first = reviewed(arm) ? nomination : start;
	if (first?.revision?.kind !== "git" || !sha(first.revision.commit)) return null;
	if (!reviewed(arm) && first.runId !== results.runId) return null;
	const at = first.startedAt ?? nominationUtc ?? start?.startedAt;
	if (feedback && (!at || feedback < at)) return null;
	return { commit: first.revision.commit, at };
}
export function collect(trial, dir, bundle) {
	const { base, task, plan } = bundle;
	const out = {
		claim: !plan && trial.decision === "COMPLETE",
		waived: false,
		samples: [],
		native: [],
		firstMissing: "unobserved",
		finalMissing: "no_delivery",
	};
	let final, first;
	try {
		requireThat(ref(dir, `${base.commit}^{tree}`) === base.tree, "base mismatch");
		if (!plan) {
			final = ref(dir, "HEAD");
			first = trial.firstHead;
		} else {
			const root = join(dir, ".pi/swarms");
			const runs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
			requireThat(runs.length === 1, "ambiguous run");
			const run = runs[0].name,
				folder = join(root, run);
			const actual = read(join(folder, "plan.json"));
			effective(actual, bundle);
			requireThat(actual.runId === run, "mismatched plan");
			const r = read(join(folder, "results.json"));
			requireThat(
				r.swarm === task.id &&
					r.runId === run &&
					r.commit === base.commit &&
					r.provider === bundle.profile.provider &&
					r.model === bundle.profile.id,
				"wrong results",
			);
			out.results = r;
			out.waived = r.completion?.status === "complete-with-waivers";
			out.claim = out.waived || r.completion?.status === "complete";
			out.native = (r.acceptance?.rows ?? [])
				.filter(
					(x) =>
						x.status === "verified" &&
						x.assessmentCurrent &&
						x.attempts?.every((a) => a.eligible) &&
						x.assessment?.revision?.token === r.completion?.revision?.token,
				)
				.map((x) => x.criterion.id);
			out.mismatch =
				r.acceptance?.criteriaVersion > 1 ||
				Object.values(r.members ?? {}).some((m) =>
					m.generations?.some(
						(g) => g.reason === "escalation" || g.model?.provider !== r.provider || g.model?.model !== r.model,
					),
				);
			const registry = join(folder, "tasks.json");
			const rows = existsSync(registry) ? read(registry).rows : [];
			out.team = taskFacts(rows, task, (commit, revision) => {
				descendant(dir, base.commit, commit);
				requireThat(sha(revision), "missing landed revision");
				git(dir, "merge-base", "--is-ancestor", commit, revision);
				requireThat(
					git(dir, "rev-list", "--parents", "-1", commit).toString().trim().split(" ").length === 2,
					"ambiguous parent",
				);
				return git(dir, "diff", "--name-only", "-z", "--no-renames", `${commit}^`, commit)
					.toString()
					.split("\0")
					.filter(Boolean);
			});
			const file = join(folder, "evidence.jsonl");
			const evidence = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(parse) : [];
			const handoff = boundary(bundle.arm, r, evidence, out.team.feedback, trial.nominationUtc);
			first = handoff?.commit;
			out.handoff = handoff?.at;
			requireThat(r.branch?.name === actual.branch, "wrong branch");
			const landed = ref(dir, `refs/heads/${actual.branch}`);
			requireThat(
				landed === r.branch.commit &&
					(!r.completion?.revision ||
						(r.completion.revision.kind === "git" && r.completion.revision.commit === landed)),
				"wrong revision",
			);
			final = landed;
		}
	} catch (e) {
		out.problem = e.message;
		out.mismatch = true;
	}
	for (const [key, commit] of [
		["final", final],
		["first", first],
	]) {
		if (!commit) continue;
		try {
			if (key === "first" && commit === out.final?.commit) out.first = out.final;
			else {
				const { sample, identity } = pin(dir, base.commit, commit, task, key === "first");
				out.samples.push(sample);
				out[key] = identity;
			}
			delete out[`${key}Missing`];
		} catch {
			out[`${key}Missing`] = "invalid_object";
		}
	}
	return out;
}
