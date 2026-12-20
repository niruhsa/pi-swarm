import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { collect } from "./lib/collect.mjs";
import { controls, evaluate, seal } from "./lib/evaluate.mjs";
import { recreate, root } from "./lib/fixtures.mjs";
import { gateway, reconcile } from "./lib/gateway.mjs";
import { loadManifest, report } from "./lib/report.mjs";
import { runTrial } from "./lib/run.mjs";
import { container, inspect, isolated } from "./lib/sandbox.mjs";
import { expand, hash, read, requireThat, validateModel, validateSuite } from "./lib/spec.mjs";

export function atomic(path, data) {
	const tmp = `${path}.${randomUUID()}`;
	writeFileSync(tmp, `${JSON.stringify(data)}\n`, { flag: "wx", mode: 0o600, flush: true });
	try {
		linkSync(tmp, path);
	} finally {
		unlinkSync(tmp);
	}
}
function revision() {
	const files = [
		"cli.mjs",
		"runtime/Containerfile",
		...readdirSync(join(root, "lib"))
			.filter((f) => f.endsWith(".mjs"))
			.sort()
			.map((f) => `lib/${f}`),
	];
	return hash(files.map((f) => [f, hash(readFileSync(join(root, f)))]));
}
function external(dir) {
	const distance = relative(resolve(root, ".."), dir);
	requireThat(distance === ".." || distance.startsWith("../"), "output must be outside the repository");
	const stat = lstatSync(dir);
	requireThat(
		stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid(),
		"owner-only directory required",
	);
}
export function freeze(suite, profile, dir, runtime, execute, prior) {
	const fixtures = {};
	for (const id of suite.cases) {
		const f = recreate(id, dir);
		f.baseline = prior ? prior.tasks[id].baseline : controls(f, execute);
		fixtures[id] = f;
	}
	const data = {
		...expand(suite, fixtures, profile),
		campaign: prior?.campaign ?? randomUUID(),
		runtime,
		benchmark: revision(),
	};
	return { fixtures, manifest: { ...data, digest: hash(data) } };
}
async function campaign(dir, locked, signal) {
	const { suite, profile, digest } = locked;
	validateSuite(suite);
	validateModel(profile);
	requireThat(
		!JSON.stringify(profile).includes("replace-") && !profile.origin.endsWith(".invalid"),
		"example profile cannot be used live",
	);
	const runtime = inspect(suite.limits),
		judge = isolated(runtime, suite.limits);
	const { manifest, fixtures } = freeze(suite, profile, dir, runtime, judge, locked);
	requireThat(manifest.digest === digest, "approved inputs or runtime changed");
	const key = process.env.BENCH_API_KEY;
	requireThat(key, "missing gateway credential");
	const live = async (payload, abort) =>
		fetch(`${profile.origin}/v1/chat/completions`, {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
				"cache-control": "no-store",
				"x-model-revision": profile.revision,
				"x-serving-build": profile.build,
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.any([abort, AbortSignal.timeout(suite.limits.wallMs)]),
		});
	const campaignSpend = { usd: 0 };
	const lock = join(dir, "running");
	atomic(lock, { digest, pid: process.pid });
	try {
		for (const cell of manifest.cells) {
			if (signal.aborted) break;
			const folder = join(dir, cell.id);
			if (existsSync(folder)) {
				requireThat(
					existsSync(join(folder, "run.json")),
					"interrupted cell retained; start a new campaign for replacement",
				);
				const { seal: checksum, ...previous } = read(join(folder, "run.json"));
				requireThat(
					hash(previous) === checksum &&
						previous.digest === digest &&
						previous.cell === cell.id &&
						!previous.mismatch &&
						!previous.spend.incomplete,
					"invalid prior record",
				);
				campaignSpend.usd += previous.spend.usd + previous.spend.outstandingUsd;
				continue;
			}
			mkdirSync(folder, { mode: 0o700 });
			const journal = (event) =>
				appendFileSync(join(folder, "events.jsonl"), `${JSON.stringify(event)}\n`, {
					mode: 0o600,
					flush: event.event !== "rpc",
				});
			const identity = `bench-${randomUUID()}`;
			journal({ event: "begin", cell: cell.id, digest, identity, utc: new Date().toISOString() });
			const { task, base, files, pack } = fixtures[cell.task];
			const box = container(runtime, suite.limits, join(folder, "frozen"), identity);
			const meter = gateway(profile, cell, suite.limits, campaignSpend, journal, live);
			const bundle = {
				...manifest.tasks[cell.task].bundles[cell.arm],
				task,
				base,
				files,
				arm: cell.arm,
				profile,
				limits: suite.limits,
				runtime: box,
				journal,
				signal,
			};
			const trial = await runTrial(cell, bundle, meter);
			const approved = trial.times.approval !== undefined;
			const row = {
				version: 1,
				digest,
				block: cell.block,
				input: cell.input,
				approved,
				...trial,
				stopMs: approved ? trial.times.stop - trial.times.approval : null,
			};
			const receipts = [];
			try {
				requireThat(!trial.cleanupFailed, "runtime cleanup failed");
				const repo = box.freeze();
				const { samples, ...facts } = collect(trial, repo, bundle);
				Object.assign(row, facts);
				row.spend = reconcile(trial.spend, facts.results, trial.stats, trial.usage);
				if (trial.error || meter.reason === "error" || !approved) row.mismatch = true;
				for (const sample of samples) {
					atomic(join(folder, `${sample.id}.json`), sample);
					const result = evaluate(sample, pack, judge, suite.limits.evalRetries, (entry, diagnostic) => {
						journal({ event: "evaluation", ...entry });
						atomic(join(folder, `${randomUUID()}.diagnostic.json`), { entry, diagnostic });
					});
					receipts.push(...result);
					if (sample.id === facts.final?.id) {
						row.times.evaluation = performance.now();
						if (result.every((r) => r.status === "pass")) row.verifiedMs = row.times.evaluation - trial.times.approval;
					}
				}
			} catch (e) {
				row.problem = e.message;
				row.mismatch = true;
				row.spend.incomplete = true;
			} finally {
				try {
					box.dispose();
				} catch {
					row.cleanupFailed = true;
					row.mismatch = true;
				}
				atomic(join(folder, "receipts.json"), receipts);
				row.receipts = hash(receipts);
				atomic(join(folder, "run.json"), seal(row));
			}
			requireThat(
				!row.mismatch && !row.spend.incomplete && !row.cleanupFailed,
				"trial stopped on invalid inputs, isolation or accounting; records retained",
			);
		}
	} finally {
		unlinkSync(lock);
	}
}
export async function main(argv) {
	const [command, ...args] = argv;
	const flags = {
		prepare: ["suite", "model", "out", "case", "repeats"],
		run: ["out", "live", "approve"],
		report: ["out"],
	};
	requireThat(Object.hasOwn(flags, command), "expected prepare, run or report");
	const { values, tokens } = parseArgs({
		args,
		tokens: true,
		options: Object.fromEntries(flags[command].map((k) => [k, { type: k === "live" ? "boolean" : "string" }])),
	});
	requireThat(values.out && tokens.length === Object.keys(values).length, "missing output or repeated flag");
	const dir = resolve(values.out);
	if (command === "prepare") {
		const suite = read(values.suite),
			profile = read(values.model);
		validateSuite(suite);
		validateModel(profile);
		if (values.case || values.repeats) {
			requireThat(suite.cases.includes(values.case) && values.repeats === "1", "pilot requires --case ID --repeats 1");
			suite.cases = [values.case];
			suite.repeats = 1;
		}
		const parent = realpathSync(resolve(dir, ".."));
		requireThat(
			parent !== resolve(root, "..") && !parent.startsWith(`${resolve(root, "..")}/`),
			"private output required",
		);
		const runtime = inspect(suite.limits);
		mkdirSync(dir, { mode: 0o700 });
		external(realpathSync(dir));
		const { manifest } = freeze(suite, profile, dir, runtime, isolated(runtime, suite.limits));
		atomic(join(dir, "manifest.json"), manifest);
		console.log(
			JSON.stringify(
				{
					directory: dir,
					destination: profile.origin,
					model: profile.id,
					revision: profile.revision,
					limits: suite.limits,
					prices: profile.prices,
					commands: Object.values(manifest.tasks).flatMap((t) => t.task.checks.map((c) => c.argv)),
					runs: manifest.cells.length,
					maximumUsd: manifest.maximumUsd,
					pilot: manifest.pilot,
					digest: manifest.digest,
				},
				null,
				2,
			),
		);
		return;
	}
	external(realpathSync(dir));
	const locked = loadManifest(dir);
	if (command === "run") {
		requireThat(values.live === true && values.approve === locked.digest, "explicit --live --approve DIGEST required");
		const abort = new AbortController(),
			stop = () => abort.abort();
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
		try {
			await campaign(dir, locked, abort.signal);
		} finally {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
		}
	} else report(dir, locked);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.umask(0o077);
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
