import { isDeepStrictEqual } from "node:util";
import { filename, hash, requireThat } from "./spec.mjs";

export const evaluatorVersion = 1;
// There is no expected value, check name, verdict logic or writable results channel here.
const adapter = `
const input=JSON.parse(process.argv[1])
let output
if(input.type==="pages"){
const calls=[]
const {catalog}=await import("./catalog.mjs")
try{
const items=await catalog(async cursor=>{
const page=input.pages[calls.length]
calls.push(cursor)
if(page===null)throw Error("offline")
return page
})
output={calls,items}
}catch(e){output={calls,error:e.message}}
}else if(input.type==="ties"){
const m=await import("./recent.mjs")
output={policy:m.tiePolicy,value:await m.recent(...input.args)}
}else{
const fn=(await import("./"+input.file))[input.fn]
output={value:await fn(...input.args),args:input.args}
}
console.log(JSON.stringify(output))
`;
function safe(files, pack) {
	if (!files || Object.keys(files).length > 32) return false;
	const allowed = new Set([...Object.keys(pack.files), ...pack.editable]);
	return (
		Object.entries(files).every(
			([k, v]) => filename(k) && allowed.has(k) && typeof v === "string" && Buffer.byteLength(v) <= 65536,
		) && Object.keys(pack.files).every((k) => pack.editable.includes(k) || files[k] === pack.files[k])
	);
}
// Restrict authored tests to the public grammar. TAP alone cannot distinguish
// a forged exit or assertion from a real execution of the interval library.
export function assertions(source) {
	if (!source || source.length > 4096) return false;
	const s = source.replace(/\s/g, "").replaceAll("'", '"');
	const imports =
		/^importtestfrom"node:test";?importassertfrom"node:assert\/strict";?import\{contains,?\}from"\.\/interval\.mjs";?/;
	const prefix = imports.exec(s);
	if (!prefix) return false;
	let rest = s.slice(prefix[0].length);
	for (const name of ["lower", "upper"]) {
		const m =
			/^test\("(lower|upper)",\(\)=>\{?assert\.equal\(contains\((-?\d+),(-?\d+),(-?\d+)\),(true|false),?\);?\}?,?\);?/.exec(
				rest,
			);
		if (!m || m[1] !== name || Number(m[2]) >= Number(m[3])) return false;
		rest = rest.slice(m[0].length);
	}
	return !rest;
}
export function tap(result, names, kill = null) {
	const { stdout, stderr, status } = result;
	if (stderr || status !== (kill ? 1 : 0) || !stdout.startsWith("TAP version 13\n")) return false;
	const lines = stdout.trim().split(/\r?\n/);
	const matches = lines.filter((s) => /^(?:not )?ok /.test(s));
	const exact = (value) => lines.filter((s) => s === value).length === 1;
	return (
		matches.length === names.length &&
		names.every((name, i) => matches[i] === `${name === kill ? "not " : ""}ok ${i + 1} - ${name}`) &&
		exact(`1..${names.length}`) &&
		exact(`# tests ${names.length}`) &&
		exact(`# pass ${names.length - Number(!!kill)}`) &&
		exact(`# fail ${Number(!!kill)}`) &&
		["skipped", "todo", "cancelled"].every((k) => exact(`# ${k} 0`)) &&
		(!kill || (stdout.includes("ERR_ASSERTION") && stdout.includes("AssertionError")))
	);
}
function command(p, files) {
	if (p.type === "public") return { files, args: ["--test", "--test-reporter=tap", p.file] };
	if (p.type === "mutation")
		return {
			files: { "interval.mjs": p.source, "boundary.test.mjs": files["boundary.test.mjs"] },
			args: ["--test", "--test-reporter=tap", "boundary.test.mjs"],
		};
	if (p.type === "cli") return { files, args: ["cli.mjs", ...p.args] };
	const { type, pages, file, fn, args } = p;
	return {
		files: { ...files, ...p.replace },
		args: ["--input-type=module", "-e", adapter, JSON.stringify({ type, pages, file, fn, args })],
	};
}
function matches(p, r) {
	if (p.type === "public") return tap(r, [p.title]);
	if (p.type === "mutation") return tap(r, ["lower", "upper"], p.kill);
	if (r.status !== (p.status ?? 0) || r.stderr) return false;
	if (p.type === "cli")
		return (
			(!p.parse || r.stdout.endsWith("\n")) && isDeepStrictEqual(p.parse ? JSON.parse(r.stdout) : r.stdout, p.expect)
		);
	const x = JSON.parse(r.stdout);
	if (p.type === "ties") return Object.hasOwn(p.expect, x.policy) && isDeepStrictEqual(x.value, p.expect[x.policy]);
	if (p.type === "pages") return isDeepStrictEqual(x, p.expect);
	return (
		(!p.unchanged || isDeepStrictEqual(x.args, p.args)) &&
		isDeepStrictEqual(p.parse ? JSON.parse(x.value) : x.value, p.expect)
	);
}
export function seal(row) {
	return { ...row, seal: hash(row) };
}
export function evaluate(sample, pack, execute, retries = 0, record = () => {}) {
	const { id, tree, task, version, files } = sample;
	const packDigest = hash(pack);
	requireThat(task === pack.id && version === pack.version, "wrong sample");
	return pack.tests.map((check) => {
		const start = performance.now(),
			evidence = [];
		let status = "pass",
			reason = "matched";
		if (!safe(files, pack)) {
			status = "fail";
			reason = "protected_files";
		} else
			for (const probe of check.probes) {
				if (probe.type === "mutation" && !assertions(files["boundary.test.mjs"])) {
					status = "fail";
					reason = "missing_assertions";
					break;
				}
				let r;
				const cmd = command(probe, files);
				for (let i = 0; i <= retries; i++) {
					try {
						r = execute(cmd);
					} catch {
						r = { infra: true };
					}
					evidence.push(hash(r));
					record(
						{
							sample: id,
							check: check.id,
							probe: evidence.length,
							attempt: i + 1,
							digest: evidence.at(-1),
							infra: !!r.infra,
						},
						r,
					);
					if (!r.infra) break;
				}
				if (r.infra) {
					status = "infra_error";
					reason = "runtime";
					break;
				}
				let ok = false;
				try {
					ok = !r.error && matches(probe, r);
				} catch {}
				if (!ok) {
					status = "fail";
					reason = r.error ?? "mismatch";
					break;
				}
			}
		return seal({
			sample: id,
			task,
			version,
			tree,
			check: check.id,
			requirements: check.requirements,
			packDigest,
			evaluatorVersion,
			status,
			reason,
			durationMs: performance.now() - start,
			evidenceDigest: hash(evidence),
		});
	});
}
export function controls(fixture, execute) {
	const { task, files, pack } = fixture;
	const score = (patch) => {
		const sample = {
			id: "control",
			tree: hash(patch),
			task: task.id,
			version: task.version,
			files: { ...files, ...patch },
		};
		const rows = evaluate(sample, pack, execute);
		requireThat(!rows.some((r) => r.status === "infra_error"), "control infrastructure unavailable");
		return Object.fromEntries(rows.map((r) => [r.check, r.status === "pass"]));
	};
	const baseline = score({});
	requireThat(
		isDeepStrictEqual(baseline, score({})) &&
			Object.values(baseline).includes(false) &&
			pack.tests.every((t) => !t.protected || baseline[t.id]),
		`${task.id} unstable or broken baseline`,
	);
	const good = score(pack.good),
		bad = score(pack.bad);
	requireThat(
		Object.values(good).every(Boolean) && bad["replay-smoke"] && !bad[pack.defect],
		`${task.id} unsound controls ${JSON.stringify({ good, bad })}`,
	);
	return baseline;
}
