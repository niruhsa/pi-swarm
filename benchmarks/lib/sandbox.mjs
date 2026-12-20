import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, initialize, root } from "./fixtures.mjs";
import { hash, PRODUCT, requireThat } from "./spec.mjs";

export const cli = "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
export const route = "http://127.0.0.1:4119";
export function models(p, key, url = route) {
	const { input, output, cacheRead, cacheWrite } = p.prices;
	return {
		providers: {
			[p.provider]: {
				baseUrl: `${url}/v1`,
				api: "openai-completions",
				apiKey: key,
				models: [
					{
						id: p.id,
						name: p.id,
						input: ["text"],
						reasoning: false,
						cost: { input, output, cacheRead, cacheWrite },
						contextWindow: p.context,
						maxTokens: p.output,
						compat: { supportsUsageInStreaming: true, maxTokensField: "max_tokens" },
					},
				],
			},
		},
	};
}
export const policy = (l) => ({ budgetUsd: l.usd, maxActiveTurns: l.maxActiveTurns });
export const piArgs = (profile, swarm, product = "/product") => [
	join(product, cli),
	"--mode",
	"rpc",
	"--no-session",
	"--no-extensions",
	"--provider",
	profile.provider,
	"--model",
	profile.id,
	"--thinking",
	profile.thinking,
	...(swarm ? ["-e", join(product, "src/index.ts")] : []),
];
function docker(args, input, opts = {}) {
	return execFileSync("docker", args, {
		input,
		encoding: "utf8",
		maxBuffer: 33554432,
		timeout: 30000,
		stdio: "pipe",
		...opts,
	}).trim();
}
export function restrictions(limits) {
	return [
		"--pull=never",
		"--network=none",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--user=1000:1000",
		`--pids-limit=${limits.pids}`,
		`--cpus=${limits.cpus}`,
		`--memory=${limits.memoryMiB}m`,
		`--memory-swap=${limits.memoryMiB}m`,
		"--tmpfs",
		"/tmp:rw,nosuid,nodev,size=256m,mode=1777",
		"--env",
		"TZ=UTC",
		"--env",
		"HOME=/tmp/home",
		"--env",
		"GIT_CONFIG_NOSYSTEM=1",
		"--env",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"--env",
		"PI_CODING_AGENT_DIR=/tmp/home/.pi/agent",
		"--env",
		"PI_SKIP_VERSION_CHECK=1",
		...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "NO_PROXY"].flatMap((key) => [
			"--env",
			`${key}=`,
			"--env",
			`${key.toLowerCase()}=`,
		]),
		"--init",
	];
}
export function inspect(limits) {
	const agent = docker(["image", "inspect", "--format", "{{.Id}}", "pi-bench-agent"]);
	const evaluator = docker(["image", "inspect", "--format", "{{.Id}}", "pi-bench-eval"]);
	const check = `
if(process.getuid()!==1000||Object.keys(require("node:os").networkInterfaces()).some(key=>key!=="lo")
 ||require("node:fs").existsSync("/var/run/docker.sock")||process.env.BENCH_API_KEY)throw Error("isolation unavailable")
`;
	const run = (image, code) => docker(["run", "--rm", ...restrictions(limits), image, "-e", check + code]);
	const cpu = run(
		evaluator,
		'if(require("node:fs").existsSync("/product"))throw Error("unexpected product in evaluator");console.log(JSON.stringify([process.version,process.arch,require("node:os").cpus()[0].model]))',
	);
	const files = git(root, "ls-tree", "-r", "--name-only", PRODUCT, "src", "package.json", "package-lock.json")
		.toString()
		.trim()
		.split("\n");
	const digests = files.map((f) => hash(git(root, "show", `${PRODUCT}:${f}`)));
	const runtime = JSON.parse(
		run(
			agent,
			`const fs=require("node:fs");console.log(JSON.stringify({node:process.version,git:require("node:child_process").execFileSync("git",["--version"],{encoding:"utf8"}).trim(),pi:require("/product/node_modules/@earendil-works/pi-coding-agent/package.json").version,files:${JSON.stringify(files)}.map(f=>require("node:crypto").createHash("sha256").update(fs.readFileSync("/product/"+f)).digest("hex"))}))`,
		),
	);
	requireThat(
		hash(runtime.files) === hash(digests) && runtime.pi === "1.9.1" && runtime.node === JSON.parse(cpu)[0],
		"unexpected product image",
	);
	return {
		agent,
		evaluator,
		cpu,
		node: runtime.node,
		git: runtime.git,
		pi: runtime.pi,
		lock: digests[files.indexOf("package-lock.json")],
		hostNode: process.version,
		hostGit: git(root, "--version").toString().trim(),
		timezone: "UTC",
	};
}
const bootstrap = `
const fs=require("node:fs")
const {files,args}=JSON.parse(fs.readFileSync(0,"utf8"))
for(const [path,value] of Object.entries(files))fs.writeFileSync(path,value,{flag:"wx"})
const r=require("node:child_process").spawnSync(process.execPath,args,{stdio:["ignore","inherit","inherit"]})
process.exit(r.status??1)
`;
export function isolated(runtime, limits) {
	return ({ files, args }) => {
		const name = `score-${randomUUID()}`;
		const result = spawnSync(
			"docker",
			[
				"run",
				"--rm",
				"--name",
				name,
				"-i",
				...restrictions(limits),
				"--tmpfs",
				"/work:rw,nosuid,nodev,size=8m,uid=1000,gid=1000",
				runtime.evaluator,
				"-e",
				bootstrap,
			],
			{
				timeout: limits.evalMs,
				maxBuffer: limits.outputBytes,
				input: JSON.stringify({ files, args }),
				encoding: "utf8",
				killSignal: "SIGKILL",
			},
		);
		const { stdout, stderr, status, error } = result;
		if (error) {
			try {
				docker(["rm", "-f", name]);
			} catch {}
			if (["ETIMEDOUT", "ENOBUFS"].includes(error.code)) return { error: error.code };
		}
		return { stdout, stderr, status, infra: !!error || (status === 125 && stderr.startsWith("docker:")) };
	};
}
// The loopback-only HTTP listener is bridged through docker exec stdio.
// Only the host supplies credentials, chooses the upstream and reconciles spend.
const relay = `
const pending=new Map()
let serial=0
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
const {id,data}=JSON.parse(line)
const res=pending.get(id)
pending.delete(id)
res.writeHead(data?200:403,{"content-type":"text/event-stream"})
res.end(data)
})
require("node:http").createServer(async(req,res)=>{
if(req.method!=="POST"||req.url!=="/v1/chat/completions"){res.writeHead(403);return res.end()}
const id=++serial
let body=""
req.setEncoding("utf8")
for await(const chunk of req){
body+=chunk
if(body.length>2097152)return res.destroy()
}
pending.set(id,res)
console.log(JSON.stringify({id,authorization:req.headers.authorization,body}))
}).listen(4119,"127.0.0.1",()=>console.log("ready"))
`;
const publicSetup = `
const fs=require("node:fs"),exec=require("node:child_process").execFileSync
const input=JSON.parse(fs.readFileSync(0,"utf8"))
const base=(${initialize.toString()})(fs,exec,"/work",input.files)
if(base.commit!==input.commit)throw Error("unexpected base")
const agent=process.env.PI_CODING_AGENT_DIR
fs.mkdirSync(agent,{recursive:true})
fs.mkdirSync(".pi")
fs.writeFileSync(agent+"/models.json",JSON.stringify(input.models))
fs.writeFileSync(".pi/swarm.json",JSON.stringify(input.policy))
if(input.plan)fs.writeFileSync("/tmp/public-plan.json",JSON.stringify(input.plan))
`;
const observe = `
const fs=require("node:fs"),base=".pi/swarms"
if(fs.existsSync(base)){
const ids=fs.readdirSync(base).filter(n=>n!==".gitignore")
if(ids.length!==1)throw Error("ambiguous run")
const dir=base+"/"+ids[0]+"/"
for(const f of ["plan.json","results.json"])if(fs.existsSync(dir+f))console.log(JSON.stringify([f,JSON.parse(fs.readFileSync(dir+f))]))
}
`;
// Run after removing the agent. Reconstruct a new Git directory without any
// agent-supplied config, hooks, alternate stores, grafts or checkout files.
const exportFrozen = `
const fs=require("node:fs")
let bytes=0,count=0
function visit(dir){
for(const name of fs.readdirSync(dir)){
const path=dir+"/"+name,stat=fs.lstatSync(path)
if(++count>20000||stat.isSymbolicLink())throw Error("unsafe export")
if(stat.isDirectory()){
if(path.split("/").length>10)throw Error("too deep")
visit(path)
}else if(stat.isFile()){
bytes+=stat.size
if(bytes>20000000)throw Error("large export")
console.log(JSON.stringify([path,fs.readFileSync(path).toString("base64")]))
}
}
}
for(const dir of [".git",".pi/swarms"])if(fs.existsSync(dir)){
if(!fs.lstatSync(dir).isDirectory()||fs.lstatSync(".pi").isSymbolicLink())throw Error("invalid root")
visit(dir)
}
`;
export function restore(dir, stream) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	git(dir, "init", "-q", "--template=", "--object-format=sha1", "-b", "main");
	for (const line of stream.split("\n").filter(Boolean)) {
		const [name, data] = JSON.parse(line);
		if (
			!/^(?:\.git\/(?:HEAD|packed-refs|refs\/heads\/[a-zA-Z0-9_/-]+|objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}|pack\/pack-[a-f0-9]{40}\.(?:pack|idx)))|\.pi\/swarms\/[a-z0-9-]+\/(?:plan\.json|results\.json|tasks\.json|evidence\.jsonl|review\.json))$/.test(
				name,
			)
		)
			continue;
		const path = join(dir, name);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, Buffer.from(data, "base64"), { flag: name === ".git/HEAD" ? "w" : "wx", mode: 0o600 });
	}
	git(dir, "fsck", "--strict", "--no-reflogs");
	return dir;
}
export function container(runtime, limits, dir, identity = `bench-${randomUUID()}`) {
	const name = identity;
	const mount = `type=volume,src=${name},dst=/work`;
	const exec = (args, input) => docker(["exec", "-i", name, ...args], input, { timeout: 5000, maxBuffer: 2097152 });
	let bridge,
		broken = false;
	function cleanup() {
		bridge?.kill();
		docker(["rm", "-f", name]);
	}
	return {
		get broken() {
			return broken;
		},
		async launch(bundle, gateway) {
			docker(["volume", "create", name]);
			docker([
				"run",
				"-d",
				"--name",
				name,
				...restrictions(limits),
				"--mount",
				mount,
				runtime.agent,
				"-e",
				"setInterval(()=>{},60000)",
			]);
			exec(
				["node", "-e", publicSetup],
				JSON.stringify({
					files: bundle.files,
					commit: bundle.base.commit,
					models: models(bundle.profile, gateway.capability),
					policy: policy(limits),
					plan: bundle.plan,
				}),
			);
			bridge = spawn("docker", ["exec", "-i", name, "node", "-e", relay], { stdio: ["pipe", "pipe", "ignore"] });
			bridge.stdin.on("error", () => {
				broken = true;
			});
			await new Promise((resolve, reject) => {
				let buf = "";
				const timer = setTimeout(() => reject(Error("relay timeout")), 5000);
				bridge.on("error", reject);
				bridge.on("exit", () => {
					broken = true;
					clearTimeout(timer);
					reject(Error("relay closed"));
				});
				bridge.stdout.setEncoding("utf8").on("data", (chunk) => {
					buf += chunk;
					if (buf.length > 4194304) {
						broken = true;
						bridge.kill();
						return;
					}
					while (buf.includes("\n")) {
						const at = buf.indexOf("\n"),
							line = buf.slice(0, at);
						buf = buf.slice(at + 1);
						if (line === "ready") {
							clearTimeout(timer);
							resolve();
							continue;
						}
						try {
							const req = JSON.parse(line);
							gateway
								.request(req)
								.catch(() => null)
								.then((data) => bridge.stdin.write(`${JSON.stringify({ id: req.id, data })}\n`));
						} catch {
							broken = true;
							bridge.kill();
						}
					}
				});
			});
			return spawn("docker", ["exec", "-i", name, "node", ...piArgs(bundle.profile, !!bundle.plan)], { stdio: "pipe" });
		},
		inspect() {
			const rows = exec(["node", "-e", observe]);
			return Object.fromEntries(
				rows
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line)),
			);
		},
		head: () => exec(["git", "rev-parse", "HEAD"]),
		stop: cleanup,
		freeze() {
			const stream = docker([
				"run",
				"--rm",
				...restrictions(limits),
				"--mount",
				`${mount},readonly`,
				runtime.evaluator,
				"-e",
				exportFrozen,
			]);
			return restore(dir, stream);
		},
		dispose() {
			docker(["volume", "rm", name]);
		},
	};
}
