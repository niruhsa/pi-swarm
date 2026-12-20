import { randomBytes } from "node:crypto";
import { hash, parse, requireThat, validateModel } from "./spec.mjs";

const parts = ["input", "output", "cacheRead", "cacheWrite"];
export const total = (usage) => parts.reduce((sum, k) => sum + usage[k], 0);
const charge = (usage, rates) => parts.reduce((sum, k) => sum + usage[k] * rates[k], 0) / 1e6;
function usageOf(raw) {
	const cacheRead = raw.prompt_tokens_details?.cached_tokens ?? 0;
	const cacheWrite = raw.prompt_tokens_details?.cache_write_tokens ?? 0;
	const usage = {
		input: raw.prompt_tokens - cacheRead - cacheWrite,
		output: raw.completion_tokens,
		cacheRead,
		cacheWrite,
	};
	requireThat(
		parts.every((k) => Number.isSafeInteger(usage[k]) && usage[k] >= 0) &&
			total(usage) === raw.total_tokens &&
			total(usage) > 0,
		"unknown usage",
	);
	return usage;
}
export function fingerprints(body, masks = []) {
	return Object.fromEntries(
		Object.entries({
			system: body.messages.filter((m) => ["system", "developer"].includes(m.role)),
			user: body.messages.filter((m) => m.role === "user"),
			tools: body.tools ?? [],
			messages: body.messages,
		}).map(([key, value]) => {
			const raw = JSON.stringify(value);
			return [key, { raw: hash(raw), normalized: hash(masks.reduce((s, m) => s.replaceAll(m, "<ephemeral>"), raw)) }];
		}),
	);
}
export function ledger(profile, limits, campaign, journal = () => {}) {
	validateModel(profile);
	const { context, output, prices } = profile;
	const maximum =
		(context * Math.max(prices.input, prices.cacheRead, prices.cacheWrite) + output * prices.output) / 1e6;
	const requests = [];
	let closed = false;
	function reserve(tokens, info) {
		requireThat(
			!closed && Number.isSafeInteger(tokens) && tokens > 0 && tokens <= output,
			"admission closed or unbounded",
		);
		const { usd, outstandingUsd, used, held } = snapshot();
		if (
			requests.length >= limits.requests ||
			used + held + context + output > limits.tokens ||
			usd + outstandingUsd + maximum > limits.usd ||
			campaign.usd + maximum > limits.campaignUsd
		) {
			closed = true;
			throw Error("budget");
		}
		const row = { attempt: requests.length + 1, maximum, info };
		requests.push(row);
		campaign.usd += maximum;
		journal({ event: "reserved", ...row });
		return row.attempt;
	}
	function settle(id, raw) {
		const row = requests[id - 1];
		requireThat(row && !row.usage, "unknown or duplicate charge");
		const usage = usageOf(raw);
		const usd = charge(usage, prices);
		row.usage = usage;
		row.usd = usd;
		campaign.usd += usd - maximum;
		journal({ event: "charged", ...row });
		requireThat(
			usd <= maximum && usage.output <= output && total(usage) - usage.output <= context,
			"provider exceeded ceiling",
		);
	}
	function snapshot() {
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		let outstandingUsd = 0,
			usd = 0,
			held = 0;
		for (const row of requests) {
			if (row.usage) {
				for (const k of parts) usage[k] += row.usage[k];
				usd += row.usd;
			} else {
				outstandingUsd += row.maximum;
				held += context + output;
			}
		}
		return { usage, used: total(usage), held, attempts: requests.length, usd, outstandingUsd, incomplete: held > 0 };
	}
	return {
		reserve,
		settle,
		snapshot,
		close() {
			closed = true;
		},
	};
}
export function reconcile(spend, results, soloStats, events = []) {
	const totals = results?.totals ?? soloStats?.tokens;
	const generations = Object.values(results?.members ?? {}).flatMap((m) => m.generations ?? []);
	const piUsd = results?.totals?.costUsd ?? soloStats?.cost;
	const matches = (usage) => parts.every((k) => usage?.[k] === spend.usage[k]);
	const sum = (rows) => Object.fromEntries(parts.map((k) => [k, rows.reduce((n, r) => n + (r?.[k] ?? 0), 0)]));
	const mismatch =
		!matches(totals) ||
		!Number.isFinite(piUsd) ||
		Math.abs(piUsd - spend.usd) > 1e-8 ||
		(results
			? results.costIncomplete !== false ||
				results.outstandingUsd !== 0 ||
				generations.some((g) => g.outstandingUsd !== 0) ||
				generations.reduce((n, g) => n + g.attempts, 0) !== spend.attempts ||
				!matches(sum(generations.map((g) => g.usage)))
			: !matches(sum(events)) || events.length !== spend.attempts);
	return {
		...spend,
		piUsd,
		piOutstanding: results?.outstandingUsd,
		generations,
		mismatch,
		incomplete: spend.incomplete || mismatch,
	};
}
export function gateway(profile, cell, limits, campaign, journal, forward) {
	const meter = ledger(profile, limits, campaign, journal);
	const capability = randomBytes(32).toString("hex");
	const abort = new AbortController();
	let admitted = false,
		closed = false,
		reason,
		deadline = 0;
	const pending = new Set();
	function close() {
		closed = true;
		admitted = false;
		meter.close();
		abort.abort();
	}
	async function handle({ authorization, body }) {
		requireThat(admitted && performance.now() < deadline && authorization === `Bearer ${capability}`, "not admitted");
		api.beforeForward?.();
		requireThat(performance.now() < deadline, "deadline");
		const request = parse(body);
		requireThat(
			request.model === profile.id &&
				request.stream === true &&
				Array.isArray(request.messages) &&
				request.messages.length > 0,
			"unexpected route or payload",
		);
		const limit = request.max_tokens ?? request.max_completion_tokens;
		requireThat(Number.isSafeInteger(limit) && limit <= profile.output && limit > 0, "unbounded output");
		const { messages, tools, tool_choice } = request;
		for (const m of messages) {
			requireThat(
				typeof m.content === "string" ||
					m.content == null ||
					(Array.isArray(m.content) && m.content.every((c) => c.type === "text" && typeof c.text === "string")),
				"unsupported message",
			);
		}
		const payload = {
			model: profile.id,
			messages,
			tools,
			tool_choice,
			stream: true,
			stream_options: { include_usage: true },
			temperature: profile.temperature,
			max_tokens: limit,
			...(cell.seed === null ? {} : { seed: cell.seed }),
		};
		const attempt = meter.reserve(limit, {
			hashes: fingerprints(request, api.masks),
			settings: hash(profile),
			seed: cell.seed,
			limit,
		});
		const response = await forward(payload, abort.signal);
		requireThat(response.ok && response.headers.get("content-type")?.startsWith("text/event-stream"), "provider error");
		let data = "";
		const decoder = new TextDecoder();
		for await (const chunk of response.body) {
			data += decoder.decode(chunk, { stream: true });
			requireThat(data.length < 8388608, "response too large");
		}
		data += decoder.decode();
		const lines = data.split(/\r?\n/).filter((s) => s.startsWith("data:"));
		requireThat(lines.pop()?.trim() === "data: [DONE]", "incomplete response");
		const frames = lines.map((s) => parse(s.slice(5)));
		const charges = frames.filter((r) => r.usage);
		requireThat(charges.length === 1, "missing or ambiguous usage");
		meter.settle(attempt, charges[0].usage);
		const revision = response.headers.get("x-model-revision"),
			build = response.headers.get("x-serving-build");
		journal({ event: "route", attempt, revision, build, model: frames[0]?.model, origin: profile.origin });
		requireThat(
			frames.every((r) => r.model === profile.id) && revision === profile.revision && build === profile.build,
			"model drift",
		);
		return data;
	}
	const api = {
		capability,
		masks: [],
		snapshot: meter.snapshot,
		close,
		get reason() {
			return reason;
		},
		authorize() {
			requireThat(!admitted && !closed, "already authorized");
			deadline = performance.now() + limits.wallMs;
			admitted = true;
		},
		request(req) {
			const p = handle(req)
				.catch((e) => {
					if (!closed)
						reason =
							e.message === "budget" ? "budget" : performance.now() >= deadline && admitted ? "timeout" : "error";
					close();
					throw e;
				})
				.finally(() => pending.delete(p));
			pending.add(p);
			return p;
		},
		async drain() {
			await Promise.allSettled([...pending]);
		},
	};
	return api;
}
