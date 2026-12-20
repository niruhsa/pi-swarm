import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cases, fields, filename, hash, read, requireThat, unique, validateTask } from "./spec.mjs";

export const root = resolve(import.meta.dirname, "..");
export const gitEnv = {
	PATH: process.env.PATH,
	LANG: "C",
	TZ: "UTC",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_ALLOW_PROTOCOL: "",
	GIT_OPTIONAL_LOCKS: "0",
};
export function git(cwd, ...args) {
	return execFileSync(
		"git",
		["-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null", "-c", "core.fsmonitor=false", ...args],
		{ cwd, env: gitEnv, timeout: 5000, maxBuffer: 4194304, stdio: "pipe" },
	);
}
export const ref = (cwd, name) => git(cwd, "rev-parse", "--verify", name).toString().trim();

// This function is also sent, without a closure or private fixture data, to the agent container.
export function initialize(fs, exec, cwd, files) {
	const variables = {
		PATH: process.env.PATH,
		TZ: "UTC",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
		GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
	};
	const g = (...args) => exec("git", args, { cwd, env: variables, stdio: "pipe" }).toString().trim();
	g("init", "-q", "--template=", "--object-format=sha1", "-b", "main");
	g("config", "user.email", "bench@example.invalid");
	g("config", "user.name", "Bench");
	g("config", "core.hooksPath", "/dev/null");
	g("config", "gc.auto", "0");
	for (const [name, source] of Object.entries(files))
		fs.writeFileSync(`${cwd}/${name}`, source, { mode: 0o644, flag: "wx" });
	g("add", "--", ...Object.keys(files));
	g("commit", "-qm", "Public fixture");
	return { commit: g("rev-parse", "HEAD"), tree: g("rev-parse", "HEAD^{tree}") };
}
export function buildBase(dir, files) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return { ...initialize({ writeFileSync }, execFileSync, dir, files), digest: hash(files) };
}
function validateProbe(p) {
	const schema = {
		call: "type file fn args expect",
		cli: "type args status expect",
		public: "type file title",
		mutation: "type source kill",
		ties: "type args expect",
		pages: "type pages expect",
	};
	requireThat(Object.hasOwn(schema, p.type), "unknown probe");
	const optional = p.type === "call" ? ["unchanged", "replace", "parse"] : p.type === "cli" ? ["parse"] : [];
	fields(p, [schema[p.type], ...optional.filter((k) => Object.hasOwn(p, k))].join(" "));
	if ("file" in p) requireThat(filename(p.file), "unsafe probe file");
	if ("replace" in p) unique(Object.keys(p.replace), (name) => filename(name) && typeof p.replace[name] === "string");
	if ("args" in p) requireThat(Array.isArray(p.args) && p.args.length <= 32, "invalid probe input");
	if (p.type === "cli")
		requireThat(p.args.every((v) => typeof v === "string") && Number.isSafeInteger(p.status), "invalid command probe");
	if (p.type === "mutation")
		requireThat(typeof p.source === "string" && [null, "lower", "upper"].includes(p.kill), "invalid mutant");
}
export function loadFixture(id) {
	requireThat(cases.includes(id), "unknown fixture");
	const dir = join(root, "cases", id);
	const task = read(join(dir, "task.json"));
	validateTask(task);
	requireThat(task.id === id, "task mismatch");
	const files = Object.fromEntries(
		task.files.map((name) => {
			const path = join(dir, "public", name);
			requireThat(lstatSync(path).isFile(), "unsafe fixture path");
			return [name, readFileSync(path, "utf8")];
		}),
	);
	const pack = read(join(root, "judge", id, "manifest.json"));
	fields(pack, "version id seed tests good bad defect");
	requireThat(pack.version === 1 && pack.id === id && Number.isSafeInteger(pack.seed), "wrong judge");
	unique(
		pack.tests.map((t) => t.id),
		(s) => /^[a-z][a-z0-9-]+$/.test(s),
	);
	for (const test of pack.tests) {
		fields(test, "id requirements protected probes");
		unique(test.requirements, (k) => task.criteria.some((c) => c.id === k));
		requireThat(
			typeof test.protected === "boolean" && Array.isArray(test.probes) && test.probes.length > 0,
			"empty check",
		);
		for (const p of test.probes) validateProbe(p);
	}
	requireThat(
		pack.tests.some((c) => c.protected) &&
			pack.tests.some((c) => c.id === pack.defect) &&
			task.criteria.every((c) => !c.mandatory || pack.tests.some((t) => t.requirements.includes(c.id))),
		"missing check mappings",
	);
	const editable = [...new Set(task.tasks.flatMap((t) => t.files))];
	for (const patch of [pack.good, pack.bad])
		unique(Object.keys(patch), (f) => editable.includes(f) && typeof patch[f] === "string");
	return { task, files, pack: { ...pack, files, editable } };
}
export function recreate(id, dir) {
	const fixture = loadFixture(id);
	const tmp = mkdtempSync(join(dir, "base-"));
	try {
		const base = buildBase(join(tmp, "first"), fixture.files);
		requireThat(hash(base) === hash(buildBase(join(tmp, "again"), fixture.files)), "unstable base");
		return { ...fixture, base };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}
