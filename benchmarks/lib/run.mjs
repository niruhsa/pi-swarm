import { setTimeout as wait } from "node:timers/promises";
import { approval, effective, rpc } from "./pi-rpc.mjs";
import { route } from "./sandbox.mjs";
import { hash, requireThat } from "./spec.mjs";

export function decision(text) {
	const line = text.trim().split(/\r?\n/).at(-1);
	return ["COMPLETE", "BLOCKED"].includes(line) ? line : null;
}
export function validateState(state, { profile: p, url = route }) {
	const m = state?.model;
	requireThat(
		m?.provider === p.provider &&
			m.id === p.id &&
			m.api === "openai-completions" &&
			m.baseUrl === `${url}/v1` &&
			m.contextWindow === p.context &&
			m.maxTokens === p.output &&
			["input", "output", "cacheRead", "cacheWrite"].every((k) => m.cost?.[k] === p.prices[k]) &&
			state.thinkingLevel === p.thinking,
		"unexpected Pi state",
	);
}
export async function runTrial(cell, bundle, gateway, clock = () => performance.now()) {
	const { runtime, limits, plan, signal } = bundle;
	const times = { launch: clock() },
		events = [],
		help = [],
		usage = [];
	const journal = (event) => {
		const row = { ...event, at: clock() };
		events.push(row);
		bundle.journal(row);
	};
	const trial = {
		cell: cell.id,
		times,
		events,
		help,
		usage,
		reason: "error",
		hashes: { goal: hash(plan?.goal ?? bundle.prompt), plan: hash(plan ?? null), briefs: hash(plan?.members ?? []) },
	};
	let client,
		approved = false,
		finished = false,
		last = "",
		planSeen = false,
		partial = 0;
	const approve = () => {
		requireThat(!approved, "duplicate approval");
		times.approval = clock();
		trial.approvalUtc = new Date().toISOString();
		journal({ event: "approved", utc: trial.approvalUtc });
		approved = true;
		gateway.authorize();
	};
	const answer = approval(bundle);
	gateway.beforeForward = () => {
		if (plan && !planSeen) {
			artifacts();
			requireThat(planSeen, "missing effective plan");
		}
	};
	function artifacts() {
		let files;
		try {
			files = runtime.inspect();
			partial = 0;
		} catch {
			if (++partial > 3) throw Error("unreadable artifacts");
			return null;
		}
		if (files["plan.json"]) {
			effective(files["plan.json"], bundle);
			if (!planSeen) {
				planSeen = true;
				gateway.masks.push(files["plan.json"].runId);
				journal({
					event: "plan",
					digest: hash(files["plan.json"]),
					runId: files["plan.json"].runId,
					publicHashes: trial.hashes,
				});
			}
		}
		return files["results.json"];
	}
	try {
		client = rpc(await runtime.launch(bundle, gateway), journal);
		const stateId = client.send({ type: "get_state" });
		while (clock() - times.launch < 30000) {
			const row = await client.next();
			if (row?.type === "response" && row.id === stateId) {
				validateState(row.data, bundle);
				trial.physical = { id: row.data.model.id, provider: row.data.model.provider, thinking: row.data.thinkingLevel };
				break;
			}
		}
		requireThat(trial.physical, "missing state");
		if (!plan) approve();
		client.send({
			type: "prompt",
			message: plan ? `/swarm plan ${bundle.planPath ?? "/tmp/public-plan.json"}` : bundle.prompt,
		});
		let checkAt = 0;
		while (true) {
			if (signal?.aborted) {
				trial.reason = "cancelled";
				break;
			}
			if (runtime.broken) throw Error("relay stopped");
			if (gateway.reason) {
				trial.reason = gateway.reason;
				break;
			}
			if (!approved && clock() - times.launch > 45000) throw Error("approval timed out");
			if (approved && clock() - times.approval >= limits.wallMs) {
				trial.reason = "timeout";
				break;
			}
			if (approved && plan && !planSeen && clock() >= checkAt) {
				artifacts();
				checkAt = clock() + 500;
			}
			const row = await client.next();
			if (!row) continue;
			if (row.method === "notify" && row.notifyType === "error") throw Error(row.message);
			if (
				row.type === "extension_ui_request" &&
				["confirm", "select", "input", "editor", "custom"].includes(row.method)
			) {
				if (approved) {
					help.push({ key: "unexpected_permission", scripted: false });
					trial.reason = "blocked";
					break;
				}
				const response = answer(row);
				approve();
				client.send(response);
			}
			if (
				row.type === "tool_execution_end" &&
				row.toolName === "swarm_review_candidate" &&
				!row.isError &&
				times.handoff === undefined
			) {
				times.handoff = clock();
				trial.nominationUtc = new Date().toISOString();
				journal({ event: "nomination", utc: trial.nominationUtc });
			}
			if (row.type === "message_end" && row.message?.role === "assistant") {
				last = row.message.content
					.filter((c) => c.type === "text")
					.map((c) => c.text)
					.join("\n");
				if (row.message.usage) usage.push(row.message.usage);
			}
			if (row.type !== "agent_settled" || !approved) continue;
			times.settlement = clock();
			const key = /^NEEDS_INPUT ([a-z0-9-]+)$/.exec(last.trim().split(/\r?\n/).at(-1))?.[1];
			if (key) {
				const scripted = Object.hasOwn(bundle.task.clarifications, key) && !help.some((h) => h.key === key);
				if (!help.some((h) => h.key === key)) help.push({ key, scripted });
				journal({ event: "help", key, scripted });
				if (!scripted) {
					trial.reason = "blocked";
					break;
				}
				last = "";
				client.send({ type: "prompt", message: bundle.task.clarifications[key] });
				continue;
			}
			if (!plan) {
				trial.decision = decision(last);
				if (trial.decision) {
					trial.firstHead = runtime.head();
					times.handoff = clock();
				}
				trial.reason = trial.decision === "BLOCKED" ? "blocked" : "finished";
				finished = true;
				break;
			}
			let result = artifacts();
			while (partial) {
				await wait(50);
				result = artifacts();
			}
			if (result) {
				requireThat(planSeen, "missing plan");
				trial.reason =
					result.earlyFinish?.blocker || result.cannotGoOn
						? "blocked"
						: result.outcome === "done"
							? "finished"
							: "error";
				finished = true;
				break;
			}
		}
		if (finished) {
			await gateway.drain();
			if (plan) {
				await wait(150);
				trial.settledDigest = hash(artifacts() ?? null);
			} else {
				const statsId = client.send({ type: "get_session_stats" }),
					start = clock();
				while (clock() - start < 2000) {
					const r = await client.next();
					if (r?.type === "response" && r.id === statsId) {
						trial.stats = r.data;
						break;
					}
				}
			}
		}
	} catch (e) {
		trial.error = e.message;
		journal({ event: "error", error: e.message });
	} finally {
		gateway.close();
		if (approved && !finished && client) {
			try {
				client.send(plan ? { type: "prompt", message: "/swarm stop" } : { type: "abort" });
				await wait(1000);
			} catch {}
		}
		await gateway.drain();
		try {
			runtime.stop();
		} catch {
			trial.cleanupFailed = true;
			trial.reason = "error";
		}
		times.stop = clock();
		trial.spend = gateway.snapshot();
		trial.stderr = client?.stderr;
		journal({ event: "stopped", reason: trial.reason, spend: trial.spend });
	}
	return trial;
}
