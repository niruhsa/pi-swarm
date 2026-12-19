import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DeliveryRevision } from "../types.ts";
import type { CandidateProvider, Workspace } from "./candidate.ts";
import { bounded, Scope } from "./executor.ts";

/** Verifier-only inputs, never the check tree or a collected output. Refresh only between tool batches. */
export class JudgmentLane {
	private workspace?: Workspace;
	private job?: Scope;
	private roots = new Set<string>();
	constructor(
		private provider: CandidateProvider,
		private scratch: string,
		private warn: (s: string) => void,
	) {}
	get current() {
		return this.workspace;
	}
	get pending() {
		return this.job?.finished;
	}
	cancel(reason: string) {
		this.job?.cancel(reason);
	}
	private async discard(root: string) {
		try {
			await bounded(rm(root, { recursive: true, force: true }), 3000);
			this.roots.delete(root);
		} catch {
			this.warn(`Retained private verifier inputs: ${root}`);
		}
	}
	async close() {
		this.cancel("shutdown");
		await this.pending;
		this.workspace = undefined;
		if (!this.provider.unsafe) await Promise.all([...this.roots].map((r) => this.discard(r)));
		else
			for (const root of this.roots)
				this.warn(`Could not confirm termination; retained private verifier inputs: ${root}`);
	}
	async prepare(guard: () => void, expected?: DeliveryRevision) {
		if (this.job || this.provider.unsafe) throw new Error("Verifier preparation unavailable");
		const scope = new Scope(30000, guard);
		this.job = scope;
		const root = join(this.scratch, `judgment-${randomUUID()}`);
		try {
			const previous = this.workspace;
			this.workspace = undefined;
			if (previous) await this.discard(previous.root);
			scope.check();
			const candidate = await this.provider.ready(scope, expected);
			this.roots.add(root);
			await scope.wait(mkdir(root, { mode: 0o700 }));
			const workspace = await this.provider.materialize(candidate, root, scope);
			scope.check();
			this.workspace = workspace;
		} catch (err) {
			if (scope.unsafe) this.provider.unsafe = true;
			else if (this.roots.has(root)) await this.discard(root);
			throw err;
		} finally {
			scope.close();
			this.job = undefined;
		}
	}
	async validate(revision: DeliveryRevision, guard: () => void) {
		const ws = this.workspace;
		if (!ws || ws.candidate.revision.token !== revision.token || this.job)
			throw new Error("No current pinned inputs; wait for a fresh verifier wake");
		const scope = new Scope(10000, guard);
		this.job = scope;
		try {
			await this.provider.assertClean(ws, scope);
			await this.provider.ready(scope, revision);
			scope.check();
		} finally {
			scope.close();
			if (scope.unsafe) this.provider.unsafe = true;
			this.job = undefined;
		}
	}
}
