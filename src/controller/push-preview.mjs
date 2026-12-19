// One advisory frame on the board socket. The shell always execs Git afterwards.
import { createConnection } from "node:net";

const { PI_SWARM_SOCKET: path, PI_SWARM_MEMBER: member, PI_SWARM_PREVIEW_CAPABILITY: capability } = process.env;
const limit = 32768;
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const line = (value) =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= 1500 &&
	!/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);
let socket;
let finished = false;
const timer = setTimeout(() => finish(), 3000);
function finish(data) {
	if (finished) return;
	finished = true;
	clearTimeout(timer);
	socket?.destroy();
	if (!data || data.unavailable)
		console.error(`File preview unavailable${data?.unavailable ? ` · ${data.unavailable}` : ""}`);
	for (const warning of data?.warnings ?? []) console.error(`File warning · ${warning}`);
}
try {
	socket = createConnection({ path }, () =>
		socket.write(`${JSON.stringify({ id: 1, member, capability, req: { op: "check_files" } })}\n`),
	);
	const chunks = [];
	let size = 0;
	socket
		.on("error", () => finish())
		.on("close", () => finish())
		.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) return finish();
			chunks.push(chunk);
			if (!chunk.includes(10)) return;
			try {
				const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
				const data = reply?.result?.data;
				if (
					reply?.id !== 1 ||
					reply.ok !== true ||
					!Array.isArray(data?.warnings) ||
					data.warnings.length > 20 ||
					!data.warnings.every(line)
				)
					return finish();
				if (
					data.unavailable !== undefined
						? !line(data.unavailable)
						: !(
								typeof data.base === "string" &&
								commit.test(data.base) &&
								typeof data.head === "string" &&
								commit.test(data.head)
							)
				)
					return finish();
				finish(data);
			} catch {
				finish();
			}
		});
} catch {
	finish();
}
