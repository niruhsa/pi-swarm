import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { gateway } from "../../lib/gateway.mjs";
import { runTrial } from "../../lib/run.mjs";
import { models, route } from "../../lib/sandbox.mjs";
import { profile, suite } from "./trusted.mjs";

// Replay top-level decisions without Pi, the Docker daemon or any network.
export async function replay(turns) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
	});
	const send = (row) => child.stdout.write(`${JSON.stringify(row)}\n`);
	const commands = [];
	let stopped = false,
		now = 0;
	child.stdin.setEncoding("utf8").on("data", (chunk) => {
		const command = JSON.parse(chunk);
		commands.push(command);
		const model = models(profile, "dummy").providers.bench;
		const state = {
			thinkingLevel: "off",
			model: { ...model.models[0], api: model.api, baseUrl: `${route}/v1`, provider: profile.provider },
		};
		send({
			type: "response",
			id: command.id,
			command: command.type,
			success: true,
			data: command.type === "get_state" ? state : {},
		});
		if (command.type === "prompt") {
			const text = turns.shift();
			if (!text) {
				now += suite.limits.wallMs;
				return;
			}
			send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
			send({ type: "agent_settled" });
		}
	});
	const runtime = {
		launch: () => child,
		stop() {
			stopped = true;
		},
		head: () => "1".repeat(40),
	};
	const cell = { id: "replay", arm: "single" };
	const meter = gateway(
		profile,
		cell,
		suite.limits,
		{ usd: 0 },
		() => {},
		() => {
			throw Error("unexpected call");
		},
	);
	const trial = await runTrial(
		cell,
		{
			runtime,
			limits: suite.limits,
			profile,
			prompt: "code",
			task: { clarifications: { ties: "Either policy" } },
			journal: () => {},
		},
		meter,
		() => ++now,
	);
	return { trial, commands, stopped };
}
