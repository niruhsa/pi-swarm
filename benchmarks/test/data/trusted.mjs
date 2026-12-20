import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recreate, root } from "../../lib/fixtures.mjs";
import { read } from "../../lib/spec.mjs";

export const suite = read(join(root, "suite.json"));
export const profile = read(join(root, "model.example.json"));
export function temporary(t) {
	const dir = mkdtempSync(resolve("node_modules/bench-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
// Unit-test adapter for repository-authored controls only. No CLI fallback.
export function trusted(dir) {
	return ({ args, files }) => {
		const cwd = mkdtempSync(join(dir, "trusted-"));
		try {
			for (const [name, src] of Object.entries(files)) writeFileSync(join(cwd, name), src);
			const { stdout, stderr, status, error } = spawnSync(process.execPath, args, {
				cwd,
				encoding: "utf8",
				env: { TZ: "UTC", HOME: cwd },
				timeout: 3000,
				maxBuffer: 131072,
			});
			return { stdout, stderr, status, error: error?.code };
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	};
}
export function example(t, id = "range") {
	const fixture = recreate(id, temporary(t));
	fixture.baseline = Object.fromEntries(fixture.pack.tests.map((c) => [c.id, c.protected]));
	return fixture;
}
