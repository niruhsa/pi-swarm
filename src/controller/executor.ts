// POSIX only. A scope owns one sequential chain of preparation, setup and check processes.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export function environment(root: string): NodeJS.ProcessEnv {
	const temp = join(root, "tmp");
	return {
		PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"].join(":"),
		HOME: join(root, "home"),
		TMPDIR: temp,
		TEMP: temp,
		TMP: temp,
		LANG: "C",
		LC_ALL: "C",
		TZ: "UTC",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_LFS_SKIP_SMUDGE: "1",
		GIT_NO_LAZY_FETCH: "1",
		GIT_CEILING_DIRECTORIES: root,
	};
}

export async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Timed out awaiting cleanup")), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

// Always address the group, including when the leader has already exited.
function group(pid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function reap(pid: number): Promise<boolean> {
	if (!group(pid, "SIGTERM")) return true;
	for (let i = 0; i < 60; i++) {
		if (!group(pid, 0)) return true;
		if (i === 20) group(pid, "SIGKILL");
		await sleep(25);
	}
	return !group(pid, 0);
}

export interface Exit {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

export class Scope {
	private deadline: number;
	private timer: NodeJS.Timeout;
	private abort = new AbortController();
	private finish!: () => void;
	readonly finished = new Promise<void>((resolve) => {
		this.finish = resolve;
	});
	cause?: "timed_out" | "cancelled";
	unsafe = false;

	constructor(
		timeoutMs: number,
		private guard?: () => void,
	) {
		this.deadline = performance.now() + timeoutMs;
		this.timer = setTimeout(() => this.cancel("attempt deadline", "timed_out"), timeoutMs);
		this.timer.unref();
	}

	cancel(reason: string, cause: Scope["cause"] = "cancelled") {
		if (this.cause) return;
		this.cause = cause;
		this.abort.abort(new Error(reason));
	}

	close() {
		clearTimeout(this.timer);
		this.finish();
	}
	get reason(): string | undefined {
		return this.abort.signal.reason?.message;
	}

	check() {
		if (this.unsafe) throw new Error("Cannot confirm process termination");
		if (performance.now() >= this.deadline) this.cancel("attempt deadline", "timed_out");
		try {
			this.guard?.();
		} catch {
			this.cancel("admission revoked");
		}
		this.abort.signal.throwIfAborted();
	}

	/** Bound an async filesystem operation; the caller checks again before any followup operation. */
	async wait<T>(work: Promise<T>): Promise<T> {
		const signal = this.abort.signal;
		let rejectAbort: () => void;
		const stopped = new Promise<never>((_, reject) => {
			rejectAbort = () => reject(signal.reason);
			if (signal.aborted) rejectAbort();
			else signal.addEventListener("abort", rejectAbort, { once: true });
		});
		try {
			const result = await Promise.race([work, stopped]);
			this.check();
			return result;
		} finally {
			signal.removeEventListener("abort", rejectAbort!);
		}
	}

	async run(
		argv: readonly string[],
		cwd: string,
		env: NodeJS.ProcessEnv,
		output: (chunk: Buffer, stderr: boolean) => void,
	): Promise<Exit> {
		this.check();
		const proc = spawn(argv[0]!, argv.slice(1), {
			cwd,
			env,
			shell: false,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
		const exited = new Promise<void>((resolve, reject) => {
			proc.once("exit", () => resolve());
			proc.once("error", reject);
		});
		let ioError: Error | undefined;
		for (const stream of [proc.stdout, proc.stderr]) {
			stream.on("data", (chunk: Buffer) => output(chunk, stream === proc.stderr));
			stream.on("error", (err) => {
				ioError = err;
			});
		}
		try {
			await this.wait(exited);
		} catch (err) {
			if (!this.cause) throw err;
		} finally {
			if (proc.pid && !(await reap(proc.pid))) this.unsafe = true;
			try {
				await bounded(closed, 1000);
			} catch {
				this.unsafe = true;
				proc.stdout.destroy();
				proc.stderr.destroy();
				proc.unref();
			}
		}
		if (ioError) throw ioError;
		return { exitCode: proc.exitCode, signal: proc.signalCode };
	}

	async git(cwd: string, root: string, ...args: string[]): Promise<string> {
		const chunks: Buffer[] = [];
		let size = 0,
			error = "";
		const exit = await this.run(
			[
				"git",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"protocol.allow=never",
				"-c",
				"protocol.file.allow=always",
				...args,
			],
			cwd,
			environment(root),
			(chunk, stderr) => {
				if (stderr) {
					if (error.length < 1000) error += chunk.toString().slice(0, 1000);
				} else {
					size += chunk.length;
					if (size <= 16 * 1024 * 1024) chunks.push(chunk);
				}
			},
		);
		this.check();
		if (this.unsafe || exit.exitCode !== 0 || size > 16 * 1024 * 1024)
			throw new Error(`git ${args[0]} failed: ${error.trim() || "invalid or oversized response"}`);
		return new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
	}
}
