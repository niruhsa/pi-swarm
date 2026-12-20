import { seal } from "../../lib/evaluate.mjs";
import { loadFixture } from "../../lib/fixtures.mjs";
import { expand, hash } from "../../lib/spec.mjs";
import { profile, suite } from "./trusted.mjs";

export function matrix(selected = suite.cases, repeats = 3) {
	const fixtures = Object.fromEntries(
		selected.map((id) => {
			const f = loadFixture(id);
			return [
				id,
				{
					...f,
					base: { commit: hash(f.files).slice(0, 40) },
					baseline: Object.fromEntries(f.pack.tests.map((t) => [t.id, t.protected])),
				},
			];
		}),
	);
	return sealManifest(expand({ ...suite, cases: selected, repeats }, fixtures, profile));
}
function sealManifest(data) {
	return { ...data, digest: hash(data) };
}
export function sampleRows(manifest, cells = manifest.cells) {
	const trials = [],
		receipts = [];
	for (const [i, cell] of cells.entries()) {
		const spec = manifest.tasks[cell.task];
		const sample = (stage, ok) => {
			const id = `${cell.id}-${stage}`,
				tree = hash(id);
			for (const [j, c] of spec.checks.entries())
				receipts.push(
					seal({
						sample: id,
						tree,
						task: cell.task,
						version: spec.task.version,
						check: c.id,
						packDigest: spec.packDigest,
						requirements: c.requirements,
						evaluatorVersion: 1,
						status: ok || j ? "pass" : "fail",
						durationMs: 12,
						evidenceDigest: hash(c),
					}),
				);
			return { id, tree };
		};
		trials.push({
			version: 1,
			digest: manifest.digest,
			cell: cell.id,
			approved: true,
			block: cell.block,
			input: cell.input,
			first: sample("first", i === 0),
			final: sample("final", i % 2 === 0),
			claim: i < 2,
			spend: { usd: 3, incomplete: false },
			verifiedMs: 200 + i,
			stopMs: 100 + i,
			help: i === 2 ? [{ key: "ties", scripted: true }] : [],
		});
	}
	return { trials, receipts };
}
