import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckInput, normalizeChecks } from "../plan.ts";
import type { CheckDefinition, DeliveryRevision } from "../types.ts";
import { type Candidate, type CandidateProvider, effectiveCwd } from "./candidate.ts";
import { bounded, type Exit, environment, Scope } from "./executor.ts";

export type Status = "passed" | "failed" | "no_tests" | "skipped" | "cancelled" | "timed_out" | "infra_error";
export interface Counts {
	tests: number;
	pass: number;
	fail: number;
	skipped: number;
	todo: number;
	cancelled: number;
}
export interface Binding {
	criterionId: string;
	criterionRevision: number;
}
export interface Actor {
	actor: string;
	generation: number;
}
interface Admission extends Actor {
	validateInputs?: (candidate: Candidate, scope: Scope) => Promise<void>;
	checkId: string;
	nonce: string;
	guard: () => void;
	remainingMs?: number;
	/** Called in the synchronous admission section, after observing delivery. */
	capture?: (source: DeliveryRevision) => { bindings: Binding[]; candidateId?: string; assignmentId?: string };
}
interface Command extends Exit {
	argv: readonly string[];
	stdout?: string;
	stderr?: string;
	preview?: string;
}
export interface Receipt extends Command, Actor {
	dependencyEpoch?: number;
	schemaVersion: 1;
	runId: string;
	attemptId: string;
	checkId: string;
	definitionId: string;
	bindings: Binding[];
	candidateId?: string;
	assignmentId?: string;
	revision: DeliveryRevision;
	startedAt: string;
	durationMs: number;
	cwd: string;
	effectiveCwd?: string;
	setup?: Command;
	stage: "prepare" | "setup" | "check" | "cleanup" | "persist";
	status: Status | "running";
	reason?: string;
	counts?: Counts;
	eligible: boolean;
	stale?: boolean;
	retained?: string;
}

const hash = (check: CheckDefinition) => createHash("sha256").update(JSON.stringify(check)).digest("hex");
const message = (err: unknown) => String(err instanceof Error ? err.message : err).slice(0, 1000);

// The Node reporter emits this final block in this order. Top-level plan length is not the
// test count (nested suites). Never infer counts by counting `ok` lines or reading stderr.
export function nodeSummary(text: string): Counts | undefined {
	const match =
		/(?:^|\n)1\.\.(\d+)\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms \d+(?:\.\d+)?\n?$/.exec(
			text.replaceAll("\r\n", "\n"),
		);
	if (!match) return;
	const values = match.slice(1).map(Number);
	if (!values.every(Number.isSafeInteger)) return;
	const [plan, tests, suites, pass, fail, cancelled, skipped, todo] = values as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];
	if (tests !== pass + fail + cancelled + skipped + todo || plan > tests + suites || (!plan && (tests || suites)))
		return;
	return { tests, pass, fail, cancelled, skipped, todo };
}

const LIMIT = 32 * 1024;
class Capture {
	private head = Buffer.alloc(0);
	private tail = Buffer.alloc(0);
	private length = 0;
	private summaries = 0;
	private previous = "";
	push(chunk: Buffer) {
		this.length += chunk.length;
		if (this.head.length < LIMIT) this.head = Buffer.concat([this.head, chunk.subarray(0, LIMIT - this.head.length)]);
		this.tail = Buffer.from(Buffer.concat([this.tail, chunk]).subarray(-LIMIT));
		const text = this.previous + chunk.toString("latin1");
		this.summaries += (text.match(/\n# tests /g) ?? []).length;
		this.previous = text.slice(-8);
	}
	counts() {
		if (!/^TAP version 13\r?\n/.test(this.head.toString()) || this.summaries !== 1) return;
		return nodeSummary(this.tail.toString());
	}
	bytes() {
		if (this.length <= LIMIT) return this.head;
		if (this.length <= 2 * LIMIT) return Buffer.concat([this.head, this.tail.subarray(2 * LIMIT - this.length)]);
		return Buffer.concat([this.head, Buffer.from("\n... [truncated] ...\n"), this.tail]);
	}
}

function classify(exit: Exit, result: CheckDefinition["result"], counts?: Counts): { status: Status; reason?: string } {
	if (exit.signal || exit.exitCode === null)
		return { status: "infra_error", reason: `Unexpected signal or missing exit: ${exit.signal}` };
	if (exit.exitCode !== 0 || counts?.fail)
		return { status: "failed", reason: `Exit ${exit.exitCode}${counts ? `; ${counts.fail} failed` : ""}` };
	if (result === "node-test-tap") {
		if (!counts || counts.cancelled)
			return { status: "infra_error", reason: "Missing, invalid or cancelled Node TAP report" };
		if (!counts.tests) return { status: "no_tests" };
		if (counts.skipped || counts.todo) return { status: "skipped" };
	}
	return { status: "passed" };
}

/** Controller-owned ledger. Only records in this instance can be used as evidence. */
export class Verification {
	private dependencies = new Map<string, { key: string; epoch: number; waitingFor: readonly string[] }>();
	private definitions = new Map<string, Readonly<CheckDefinition>>();
	private attempts = new Map<string, Receipt>();
	private active?: { admission: Admission; scope: Scope; done: Promise<void> };
	private unsafe = false;
	version = 0;
	constructor(
		private runDir: string,
		private runId: string,
		readonly provider: CandidateProvider,
		checks: readonly CheckInput[],
		private warn: (reason: string) => void,
	) {
		for (const c of normalizeChecks(checks)) this.definitions.set(c.id, c);
	}
	get checks() {
		return [...this.definitions.values()];
	}
	/** Stage before persisting a scope amendment; commit once, without yielding after persistence. */
	stageAddition(input: CheckInput) {
		const checks = normalizeChecks([...this.checks, input]);
		const next = checks.at(-1)!;
		if (next.required) throw new Error("Live amendments cannot add run-wide checks");
		return () => {
			if (this.definitions.has(next.id) || this.definitions.size >= 16) throw new Error("Check addition superseded");
			this.definitions.set(next.id, next);
		};
	}
	get busy() {
		return !!this.active;
	}
	get pending() {
		return this.active?.done;
	}
	cancel(reason: string, request?: Actor & { nonce: string }) {
		const job = this.active;
		if (
			!job ||
			(request &&
				(request.actor !== job.admission.actor ||
					request.generation !== job.admission.generation ||
					request.nonce !== job.admission.nonce))
		)
			return false;
		job.scope.cancel(reason);
		return true;
	}
	setDependencyState(checkId: string, key: string, waitingFor: readonly string[]) {
		const old = this.dependencies.get(checkId);
		if (old?.key === key && old.waitingFor.join() === waitingFor.join()) return;
		this.dependencies.set(checkId, { key, epoch: (old?.epoch ?? 0) + 1, waitingFor: Object.freeze([...waitingFor]) });
		this.version++;
	}
	waitingForInputs(checkId: string): readonly string[] {
		return this.dependencies.get(checkId)?.waitingFor ?? [];
	}
	dependencyCurrent(receipt: Readonly<Receipt>): boolean {
		const dep = this.dependencies.get(receipt.checkId);
		return !dep || (dep.epoch === receipt.dependencyEpoch && !dep.waitingFor.length);
	}
	private project(r?: Receipt) {
		return r && !this.dependencyCurrent(r) ? { ...r, stale: true, eligible: false } : r;
	}
	get(id: string): Readonly<Receipt> | undefined {
		return this.project(this.attempts.get(id));
	}
	latest(checkId: string, binding?: Binding): Readonly<Receipt> | undefined {
		return this.project(
			[...this.attempts.values()].findLast(
				(r) =>
					r.checkId === checkId &&
					(!binding ||
						r.bindings.some(
							(b) => b.criterionId === binding.criterionId && b.criterionRevision === binding.criterionRevision,
						)),
			),
		);
	}
	get attemptCount() {
		return this.attempts.size;
	}
	remainingAttempts(checkId: string) {
		return this.definitions.has(checkId)
			? 8 - [...this.attempts.values()].filter((r) => r.checkId === checkId).length
			: 0;
	}
	currentFailure(attemptId: string, revision: DeliveryRevision, binding?: Binding): boolean {
		const r = this.get(attemptId);
		if (!r) return false;
		const check = this.definitions.get(r.checkId);
		if (!check || !this.provider.current(revision)) return false;
		return [r, this.latest(r.checkId, binding)].every(
			(row) =>
				row?.attemptId === attemptId &&
				row.checkId === check.id &&
				row.definitionId === hash(check) &&
				row.revision.token === revision.token &&
				!row.stale &&
				row.stage === "check" &&
				row.status === "failed" &&
				(check.result !== "node-test-tap" || (!!row.counts && !row.counts.cancelled)) &&
				(binding
					? row.bindings.some(
							(b) => b.criterionId === binding.criterionId && b.criterionRevision === binding.criterionRevision,
						)
					: !row.bindings.length),
		);
	}
	eligible(id: string, checkId: string, revision: DeliveryRevision, binding?: Binding): boolean {
		const r = this.latest(checkId, binding);
		const check = this.definitions.get(checkId);
		return !!(
			r?.eligible &&
			this.dependencyCurrent(r) &&
			r.attemptId === id &&
			check &&
			r.definitionId === hash(check) &&
			r.revision.token === revision.token &&
			this.provider.current(revision)
		);
	}

	private persist(event: "start" | "terminal", r: Receipt) {
		appendFileSync(join(this.runDir, "evidence.jsonl"), `${JSON.stringify({ event, ...r })}\n`, { mode: 0o600 });
	}

	async run(admission: Admission): Promise<Receipt> {
		admission.guard();
		const check = this.definitions.get(admission.checkId);
		if (!check) throw new Error("Unknown check ID");
		if (this.active) throw new Error("Another check is in progress");
		if (this.unsafe || this.provider.unsafe)
			throw new Error("Earlier executor not confirmed stopped; no further launches");
		if (!this.remainingAttempts(check.id)) throw new Error("Attempt limit reached for this check");
		const start = performance.now();
		const scope = new Scope(Math.min(check.timeoutMs, admission.remainingMs ?? Infinity), admission.guard);
		this.active = { admission, scope, done: scope.finished };
		try {
			const dependencyEpoch = this.dependencies.get(check.id)?.epoch;
			const candidate = await this.provider.ready(scope);
			scope.check();
			if (admission.validateInputs && !this.waitingForInputs(check.id).length) {
				await admission.validateInputs(candidate, scope);
				scope.check();
				await this.provider.ready(scope, candidate.revision);
			}
			if (dependencyEpoch !== this.dependencies.get(check.id)?.epoch)
				throw new Error("Inputs changed during check admission; retry");
			scope.check();
			const captured = admission.capture?.(candidate.revision) ?? { bindings: [] };
			const r: Receipt = {
				schemaVersion: 1,
				...(dependencyEpoch !== undefined ? { dependencyEpoch } : {}),
				runId: this.runId,
				attemptId: `E-${this.attempts.size + 1}`,
				checkId: check.id,
				definitionId: hash(check),
				actor: admission.actor,
				generation: admission.generation,
				...structuredClone(captured),
				revision: candidate.revision,
				startedAt: new Date().toISOString(),
				durationMs: 0,
				cwd: check.cwd,
				argv: check.argv,
				exitCode: null,
				signal: null,
				stage: "prepare",
				status: "running",
				eligible: false,
			};
			this.attempts.set(r.attemptId, r);
			this.version++;
			const root = join(tmpdir(), `pi-evidence-${randomUUID()}`);
			let allocated = false;
			try {
				this.persist("start", r);
				mkdirSync(join(this.runDir, "evidence", r.attemptId), { recursive: true, mode: 0o700 });
				scope.check();
				const creation = mkdir(root, { mode: 0o700 });
				try {
					await scope.wait(creation);
					allocated = true;
				} catch (err) {
					// A filesystem callback can arrive after cancellation. Never launch from it.
					if (scope.cause)
						void creation
							.then(
								() => rm(root, { recursive: true, force: true }),
								() => {},
							)
							.catch(() => this.warn(`Retained private check directory: ${root}`));
					throw err;
				}
				const workspace = await this.provider.materialize(candidate, root, scope);
				const run = async (command: Command, stage: "setup" | "check") => {
					r.effectiveCwd = await effectiveCwd(workspace, check.cwd, scope);
					await this.provider.ready(scope, r.revision);
					scope.check();
					r.stage = stage;
					const stdout = new Capture(),
						stderr = new Capture();
					try {
						const exit = await scope.run(command.argv, r.effectiveCwd, environment(root), (chunk, err) =>
							(err ? stderr : stdout).push(chunk),
						);
						Object.assign(command, exit);
					} finally {
						for (const [name, stream] of [
							["stdout", stdout],
							["stderr", stderr],
						] as const) {
							const ref = `evidence/${r.attemptId}/${stage}.${name}.log`;
							writeFileSync(join(this.runDir, ref), stream.bytes(), { mode: 0o600, flag: "wx" });
							command[name] = ref;
						}
						command.preview = [stdout, stderr]
							.map((s) => s.bytes().subarray(0, 512).toString())
							.join("\n")
							.trim();
					}
					scope.check();
					if (scope.unsafe) throw new Error("Cannot confirm process termination");
					if (stage === "check" && check.result === "node-test-tap") r.counts = stdout.counts();
					await this.provider.assertClean(workspace, scope);
				};
				if (check.setupArgv) {
					r.setup = { argv: check.setupArgv, exitCode: null, signal: null };
					await run(r.setup, "setup");
					if (r.setup.exitCode !== 0) throw new Error(`Setup failed: ${r.setup.exitCode ?? r.setup.signal}`);
				}
				await run(r, "check");
				Object.assign(r, classify(r, check.result, r.counts));
			} catch (err) {
				r.status = "infra_error";
				r.reason = message(err);
			}
			if (allocated) {
				try {
					if (scope.unsafe) throw new Error("Cannot confirm executor stopped");
					await bounded(rm(root, { recursive: true, force: true }), 3000);
				} catch (err) {
					r.stage = "cleanup";
					r.status = "infra_error";
					r.reason = message(err);
					r.retained = root;
				}
			}
			try {
				scope.check();
				await this.provider.ready(scope, r.revision);
				scope.check();
			} catch (err) {
				if (!scope.cause) r.stale = true;
				r.reason ??= message(err);
			}
			if (scope.cause && !scope.unsafe && !r.retained) {
				r.status = scope.cause;
				r.reason = scope.reason;
			}
			r.durationMs = Math.round(performance.now() - start);
			if (!this.dependencyCurrent(r)) r.stale = true;
			r.eligible = r.status === "passed" && !r.stale && !scope.unsafe && this.provider.current(r.revision);
			try {
				this.persist("terminal", r);
			} catch (err) {
				r.stage = "persist";
				r.status = "infra_error";
				r.eligible = false;
				r.reason = message(err);
				this.warn(`Could not save ${r.attemptId}: ${r.reason}`);
			}
			this.version++;
			return structuredClone(r);
		} finally {
			scope.close();
			if (scope.unsafe) this.unsafe = true;
			this.active = undefined;
		}
	}
}
