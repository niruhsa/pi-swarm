// One persistent `pi --mode rpc` child per member, spoken to in newline-delimited JSON.
// Commands carry ids and resolve on their `response`; everything else is an event.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelRef } from "../types.ts";
export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

export interface SessionStats {
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	cost: number;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export interface RpcChildOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	onEvent: (e: RpcEvent) => void;
	onExit: (code: number | null, stderr: string) => void;
	/** How long a command may take to be answered. */
	timeoutMs?: number;
}

export class RpcChild {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private seq = 0;
	private pending = new Map<string, { res: (d: unknown) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>();
	private stderr = "";
	exited = false;
	private exitPromise: Promise<void> = Promise.resolve();

	constructor(private opts: RpcChildOptions) {}

	start(): void {
		const proc = spawn(this.opts.command, this.opts.args, {
			cwd: this.opts.cwd,
			env: this.opts.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		// Spawn failures (e.g. ENOENT) emit error and close but never exit, so every terminal event
		// funnels into one idempotent handler that rejects pending commands and resolves termination.
		let resolveExit: () => void = () => {};
		this.exitPromise = new Promise((res) => {
			resolveExit = res;
		});
		const terminate = (code: number | null) => {
			if (this.exited) return;
			this.exited = true;
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.rej(
					new Error(
						`pi exited (${code ?? "signal"})${this.stderr ? `: ${this.stderr.trim().split("\n").at(-1)}` : ""}`,
					),
				);
			}
			this.pending.clear();
			this.opts.onExit(code, this.stderr.slice(-2000));
			resolveExit();
		};
		proc.on("exit", (code) => terminate(code));
		proc.on("close", (code) => terminate(code));
		proc.on("error", (err) => {
			this.stderr += `\n${err.message}`;
			// An error after a successful spawn (e.g. a failed kill) is not terminal.
			if (proc.pid === undefined) terminate(null);
		});
		proc.stdin.on("error", () => {});
		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (d: string) => {
			this.stderr = (this.stderr + d).slice(-8000);
		});
		let buf = "";
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			buf += chunk;
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i).trim();
				buf = buf.slice(i + 1);
				if (line) this.dispatch(line);
			}
		});
	}

	private dispatch(line: string): void {
		let rec: RpcEvent;
		try {
			rec = JSON.parse(line) as RpcEvent;
		} catch {
			return;
		}
		if (rec.type === "response" && typeof rec.id === "string" && this.pending.has(rec.id)) {
			const p = this.pending.get(rec.id);
			this.pending.delete(rec.id);
			if (!p) return;
			clearTimeout(p.timer);
			if (rec.success) p.res(rec.data);
			else p.rej(new Error(String(rec.error ?? `${rec.command} failed`)));
			return;
		}
		this.opts.onEvent(rec);
	}

	send<T = unknown>(cmd: { type: string; [k: string]: unknown }): Promise<T> {
		const proc = this.proc;
		if (!proc || this.exited) return Promise.reject(new Error("pi is not running"));
		const id = `c${++this.seq}`;
		return new Promise<T>((res, rej) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				rej(new Error(`${cmd.type} timed out`));
			}, this.opts.timeoutMs ?? 30_000);
			this.pending.set(id, { res: res as (d: unknown) => void, rej, timer });
			proc.stdin.write(`${JSON.stringify({ ...cmd, id })}\n`);
		});
	}

	state(): Promise<{ model?: ExtensionContext["model"] }> {
		return this.send({ type: "get_state" });
	}
	select(ref: ModelRef): Promise<void> {
		return this.send({ type: "set_model", provider: ref.provider, modelId: ref.id });
	}
	prompt(message: string, busy = false): Promise<{ disposition: string }> {
		return this.send({ type: "prompt", message, ...(busy ? { streamingBehavior: "followUp" } : {}) });
	}

	abort(): Promise<unknown> {
		return this.send({ type: "abort" });
	}

	compact(): Promise<unknown> {
		return this.send({ type: "compact" });
	}

	stats(): Promise<SessionStats> {
		return this.send<SessionStats>({ type: "get_session_stats" });
	}

	/** Orderly shutdown: close stdin and SIGTERM, then SIGKILL after `graceMs`. */
	async stop(graceMs = 5000): Promise<void> {
		const proc = this.proc;
		if (!proc || this.exited) return;
		proc.stdin.end();
		proc.kill("SIGTERM");
		const t = setTimeout(() => proc.kill("SIGKILL"), graceMs);
		let reap: NodeJS.Timeout | undefined;
		await Promise.race([
			this.exitPromise,
			new Promise<void>((resolve) => {
				reap = setTimeout(resolve, graceMs + 1000);
			}),
		]);
		clearTimeout(t);
		clearTimeout(reap);
		if (!this.exited) {
			proc.stdout.destroy();
			proc.stderr.destroy();
			proc.stdin.destroy();
			proc.unref();
			throw new Error("Could not confirm Pi termination");
		}
	}

	recentStderr(): string {
		return this.stderr.slice(-2000);
	}
}
