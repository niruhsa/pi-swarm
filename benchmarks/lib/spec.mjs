import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { publicBundle } from "./arms.mjs";

export const PRODUCT = "a4c6dae02c2c970e0216c1515639e942b18a6e51";
export const arms = ["single", "current", "evidence", "review", "combined"];
export const cases = ["range", "format", "normalize", "catalog", "interval-tests", "recent", "aliases"];
export const hash = (value) =>
	createHash("sha256")
		.update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value))
		.digest("hex");
export function requireThat(ok, why) {
	if (!ok) throw Error(why);
}
// Parse with the native grammar, then detect even escaped duplicate object keys.
export function parse(text) {
	const value = JSON.parse(text);
	const stack = [];
	for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
		if (token === "{") stack.push(new Set());
		else if (token === "}") stack.pop();
		else if (token.endsWith(":")) {
			const key = JSON.parse(token.slice(0, -1));
			requireThat(!stack.at(-1).has(key), `duplicate key ${key}`);
			stack.at(-1).add(key);
		}
	}
	return value;
}
export const read = (file) => parse(readFileSync(file, "utf8"));
export function fields(object, keys) {
	requireThat(
		object &&
			typeof object === "object" &&
			!Array.isArray(object) &&
			Object.keys(object).sort().join(" ") === keys.split(" ").sort().join(" ") &&
			Object.keys(object).length === keys.split(" ").length,
		`expected fields ${keys}`,
	);
}
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const printable = (s, n = 1000) =>
	typeof s === "string" && s.length > 0 && s === s.trim() && s.length <= n && /^[ -~]+$/.test(s);
export const filename = (s) => typeof s === "string" && /^[a-z][a-z0-9.-]*\.mjs$/.test(s) && !s.includes("..");
const id = (s) => printable(s, 32) && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(s);
export function unique(values, valid, max = 64) {
	requireThat(
		Array.isArray(values) &&
			values.length > 0 &&
			values.length <= max &&
			new Set(values).size === values.length &&
			values.every(valid),
		"empty, invalid or duplicate entries",
	);
	return values;
}
export function validateSuite(s) {
	fields(s, "version cases arms repeats seed limits");
	requireThat(s.version === 1 && positive(s.seed) && positive(s.repeats) && s.repeats <= 1000, "unsupported suite");
	unique(s.cases, (c) => cases.includes(c));
	unique(s.arms, (a) => arms.includes(a));
	requireThat(
		s.arms.length === arms.length && (s.repeats >= 3 || (s.cases.length === 1 && s.repeats === 1)),
		"expected full arms and repeats, or one pilot",
	);
	const l = s.limits;
	fields(l, "wallMs requests tokens usd campaignUsd cpus memoryMiB pids maxActiveTurns evalMs evalRetries outputBytes");
	for (const [key, n] of Object.entries(l))
		requireThat(
			["usd", "campaignUsd"].includes(key) ? Number.isFinite(n) && n > 0 : positive(n) && n <= 2147483647,
			`invalid limit ${key}`,
		);
	requireThat(l.usd * s.cases.length * s.arms.length * s.repeats <= l.campaignUsd, "unaffordable campaign");
}
export function validateModel(p) {
	fields(p, "version provider id revision build origin context output temperature thinking seedSupported cache prices");
	requireThat(
		p.version === 1 &&
			p.provider === "bench" &&
			printable(p.id, 90) &&
			/^[\w][\w./:-]*$/.test(p.id) &&
			!p.id.includes("..") &&
			!/(^|[:/-])(latest|auto|off|low|medium|high|xhigh|max|minimal)$/i.test(p.id),
		"invalid physical model",
	);
	for (const v of [p.revision, p.build, p.prices?.version])
		requireThat(printable(v, 128) && /^[\w.:-]+$/.test(v) && !["latest", "auto"].includes(v), "invalid pin");
	requireThat(
		positive(p.output) &&
			positive(p.context) &&
			p.output < p.context &&
			p.thinking === "off" &&
			p.cache === "disabled" &&
			Number.isFinite(p.temperature) &&
			p.temperature >= 0 &&
			p.temperature <= 2 &&
			typeof p.seedSupported === "boolean",
		"unsupported settings",
	);
	const u = new URL(p.origin);
	const local = ["127.0.0.1", "[::1]"].includes(u.hostname);
	requireThat(
		p.origin === u.origin && (u.protocol === "https:" || (local && u.protocol === "http:")),
		"invalid origin",
	);
	fields(p.prices, "version input output cacheRead cacheWrite");
	const rates = ["input", "output", "cacheRead", "cacheWrite"].map((k) => p.prices[k]);
	requireThat(
		rates.every((x) => Number.isFinite(x) && x >= 0) &&
			((p.prices.input > 0 && p.prices.output > 0) || (local && rates.every((x) => x === 0))),
		"unknown or unsupported rates",
	);
}
export function validateTask(t) {
	fields(t, "version id category goal workers tasks criteria checks files clarifications");
	requireThat(
		t.version === 1 && cases.includes(t.id) && printable(t.goal, 500) && printable(t.category, 64),
		"invalid task",
	);
	unique(t.files, filename);
	requireThat(
		t.clarifications &&
			typeof t.clarifications === "object" &&
			!Array.isArray(t.clarifications) &&
			Object.entries(t.clarifications).every(([k, v]) => id(k) && printable(v)),
		"bad clarifications",
	);
	const workers = unique(
		t.workers.map((w) => w.id),
		(v) => id(v) && !["verifier", "reviewer", "coordinator", "monitor"].includes(v),
		8,
	);
	for (const w of t.workers) {
		fields(w, "id brief");
		requireThat(printable(w.brief, 300), "invalid brief");
	}
	const checks = unique(
		t.checks.map((c) => c.id),
		id,
		16,
	);
	for (const c of t.checks) {
		fields(c, "id argv result cwd timeoutMs");
		const file = c.argv.at(-1);
		requireThat(
			c.cwd === "." &&
				positive(c.timeoutMs) &&
				c.timeoutMs <= 600000 &&
				t.files.includes(file) &&
				file === `${c.id}.test.mjs` &&
				((c.result === "node-test-tap" &&
					JSON.stringify(c.argv) === JSON.stringify(["node", "--test", "--test-reporter=tap", file])) ||
					(c.result === "exit-code" && JSON.stringify(c.argv) === JSON.stringify(["node", file]))),
			"unsafe check",
		);
	}
	unique(
		t.criteria.map((c) => c.id),
		(s) => /^AC-[1-9]\d{0,11}$/.test(s),
		32,
	);
	requireThat(
		t.criteria.some((c) => c.mandatory === true),
		"no mandatory criteria",
	);
	for (const c of t.criteria) {
		fields(c, "id expected owner mandatory procedure baseline evidence");
		requireThat(
			printable(c.expected) && printable(c.procedure) && typeof c.mandatory === "boolean" && workers.includes(c.owner),
			"bad criterion",
		);
		for (const refs of [c.baseline, c.evidence]) unique(refs, (k) => checks.includes(k));
		requireThat(
			c.baseline.length === 1 && c.baseline[0] === "smoke" && c.evidence.includes("smoke") && c.evidence.length >= 2,
			"missing evidence",
		);
	}
	unique(
		t.tasks.map((row) => row.id),
		(s) => /^T-[1-9]\d{0,11}$/.test(s),
	);
	for (const row of t.tasks) {
		fields(row, "id description owner files criteria");
		requireThat(printable(row.description, 500) && workers.includes(row.owner), "bad assignment");
		unique(row.criteria, (k) => t.criteria.some((c) => c.id === k && c.owner === row.owner), 32);
		unique(row.files, (f) => filename(f) && !t.checks.some((c) => c.argv.includes(f)), 32);
	}
	requireThat(
		workers.every((w) => t.tasks.some((row) => row.owner === w)) &&
			t.criteria.every((c) => t.tasks.some((row) => row.criteria.includes(c.id))),
		"unassigned",
	);
}
export function random(seed) {
	let n = seed >>> 0;
	return () => {
		n = (Math.imul(1664525, n) + 1013904223) >>> 0;
		return n / 4294967296;
	};
}
function shuffle(items, rng) {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[copy[i], copy[j]] = [copy[j], copy[i]];
	}
	return copy;
}
export function expand(suite, fixtures, profile) {
	validateSuite(suite);
	validateModel(profile);
	const reserve =
		(profile.context * Math.max(profile.prices.input, profile.prices.cacheRead, profile.prices.cacheWrite) +
			profile.output * profile.prices.output) /
		1e6;
	requireThat(
		reserve <= suite.limits.usd && profile.context + profile.output <= suite.limits.tokens,
		"cannot admit a single request",
	);
	const rng = random(suite.seed),
		tasks = {},
		cells = [];
	for (const id of suite.cases) {
		const { task, base, pack, baseline } = fixtures[id];
		validateTask(task);
		requireThat(
			task.id === id &&
				pack.id === id &&
				pack.tests.every((c) => typeof baseline[c.id] === "boolean" && (!c.protected || baseline[c.id])),
			"unvalidated case",
		);
		tasks[id] = {
			task,
			base,
			packDigest: hash(pack),
			baseline,
			checks: pack.tests.map(({ id, requirements, protected: protectedBase }) => ({
				id,
				requirements,
				protected: protectedBase,
			})),
			bundles: Object.fromEntries(suite.arms.map((arm) => [arm, publicBundle(task, arm)])),
		};
	}
	const order = shuffle(suite.arms, rng),
		ids = shuffle(suite.cases, rng);
	for (let repeat = 0; repeat < suite.repeats; repeat++) {
		for (let slot = 0; slot < order.length; slot++) {
			for (const [i, id] of ids.entries()) {
				const arm = order[(slot + repeat + i) % order.length];
				const { base, task, packDigest, bundles } = tasks[id];
				const seed = profile.seedSupported ? Number.parseInt(hash([id, repeat, suite.seed]).slice(0, 7), 16) : null;
				const block = hash([id, task.version, base, profile, packDigest, suite.limits, repeat, seed]);
				cells.push({
					id: `${id}-${repeat}-${arm}`,
					task: id,
					arm,
					repeat,
					block,
					seed,
					input: hash(bundles[arm]),
				});
			}
		}
	}
	return {
		version: 1,
		product: PRODUCT,
		pilot: suite.repeats === 1,
		suite,
		profile,
		tasks,
		cells,
		maximumUsd: cells.length * suite.limits.usd,
	};
}
