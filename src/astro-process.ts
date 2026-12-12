import { type ChildProcess, fork } from "node:child_process";
import type { Worker } from "node:cluster";
import { fileURLToPath } from "node:url";

import type { LoadedWebrootConfig } from "./config-loader.js";
import type { DevServerOptions } from "./dev-server.js";
import type { LiveServerOptions } from "./live-server.js";
import { canonicalPath } from "./utils.js";
import { Webroot } from "./webroot.js";

export interface WorkerRequest {
	operation: "build" | "dev" | "start";
	webroots: LoadedWebrootConfig[];
	options?: DevServerOptions | LiveServerOptions;
}

interface SerializedError {
	name: string;
	message: string;
	stack?: string;
}

type WorkerMessage =
	{ type: "ready"; result?: unknown } |
	{ type: "error"; error: SerializedError };

function workerError(error: SerializedError): Error {
	const result = new Error(error.message);
	result.name = error.name;
	if (error.stack) result.stack = error.stack;
	return result;
}

export interface AstralHPProcess {
	readonly finished: Promise<void>;
	close(): Promise<void>;
}

export interface LiveServerInfo {
	readonly urls: readonly string[];
	readonly startupMessage: string;
}

export interface AstralHPLiveProcess extends AstralHPProcess, LiveServerInfo {}

export class WorkerProcess implements AstralHPProcess {
	static readonly entrypoint: string = fileURLToPath(new URL("./astro-worker.js", import.meta.url));
	readonly finished: Promise<void>;
	private readonly child: ChildProcess;
	private readonly ready: Promise<unknown>;

	constructor(request: WorkerRequest, child: ChildProcess | Worker) {
		this.child = "process" in child ? child.process : child;

		let resolveReady!: (result: unknown) => void;
		let rejectReady!: (error: Error) => void;
		this.ready = new Promise((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});
		// A caller may only care about the process finishing.
		this.ready.catch(() => {});

		let ready = false;
		let reportedError: Error | undefined;
		this.finished = new Promise((resolve, reject) => {
			child.on("message", (message: WorkerMessage) => {
				if (message.type === "ready") {
					ready = true;
					resolveReady(message.result);
				} else if (message.type === "error") {
					reportedError = workerError(message.error);
					rejectReady(reportedError);
				}
			});
			child.once("error", error => {
				reportedError = error;
				rejectReady(error);
				reject(error);
			});
			child.once("exit", (code, signal) => {
				if (reportedError) {
					reject(reportedError);
					return;
				}
				if (!ready) {
					const error = new Error(
						signal ?
							`AstralHP worker was terminated by ${signal}` :
							`AstralHP worker exited with status ${code}`,
					);
					rejectReady(error);
					reject(error);
					return;
				}
				if (code === 0) {
					resolve();
				} else {
					reject(
						new Error(
							signal ?
								`AstralHP worker was terminated by ${signal}` :
								`AstralHP worker exited with status ${code}`,
						),
					);
				}
			});
		});
		// Startup callers observe `ready`; runtime callers can observe `finished`.
		this.finished.catch(() => {});

		this.child.send(request);
	}

	waitUntilReady(): Promise<unknown> {
		return this.ready;
	}

	async close(): Promise<void> {
		if (this.child.connected) this.child.send({ type: "close" });
		await this.finished;
	}
}

function run(
	operation: WorkerRequest["operation"],
	webroots: Webroot | readonly Webroot[],
	options?: WorkerRequest["options"],
	cwd?: string,
): WorkerProcess {
	const roots: readonly Webroot[] = Array.isArray(webroots) ?
		webroots :
		[webroots as Webroot];
	if (!roots.length) throw new Error("No AstralHP webroots found");
	if (operation === "start") cwd ??= Webroot.workerDirectory(roots);
	const request = {
		operation,
		webroots: roots.map(({ config, configFile, isolatedCache }) => ({ config, configFile, isolatedCache })),
		...(options === undefined ? {} : { options }),
	};
	return new WorkerProcess(request, fork(WorkerProcess.entrypoint, [], { cwd }));
}

/** Webroots that share bundle output must finish collecting entries before any dist is published. */
function linkedWebroots(first: Webroot, sites: readonly Webroot[]): Webroot[] {
	const group = new Set([first]);
	const directories = (site: Webroot) => Object.values(site.config.urlPaths).map(canonicalPath);
	for (const site of group) {
		for (const other of sites) {
			if (site.configFile !== other.configFile || group.has(other)) continue;
			if (
				directories(site).includes(canonicalPath(other.config.webroot)) ||
				directories(other).includes(canonicalPath(site.config.webroot))
			) group.add(other);
		}
	}
	return [...group];
}

async function selectedGroup(site: Webroot): Promise<Webroot[]> {
	if (!site.configFile || !site.isolatedCache && !Object.keys(site.config.urlPaths).length) return [site];
	const others = (await Webroot.requireAll(site.projectDir)).filter(other =>
		other.config.webroot !== site.config.webroot
	);
	return linkedWebroots(site, others);
}

async function buildGroup(sites: Webroot[]): Promise<void> {
	const worker = run("build", sites);
	await worker.waitUntilReady();
	await worker.finished;
}

export async function buildAll(sites: Webroot[]): Promise<void> {
	const remaining = new Set(sites);
	for (const site of remaining) {
		const group = linkedWebroots(site, [...remaining]);
		await buildGroup(group);
		for (const built of group) remaining.delete(built);
	}
}

export async function build(webroot: Webroot): Promise<string> {
	await buildGroup(await selectedGroup(webroot));
	return webroot.dist;
}

export async function dev(
	webroot: Webroot,
	options: DevServerOptions = {},
): Promise<AstralHPProcess> {
	const worker = run("dev", await selectedGroup(webroot), options);
	await worker.waitUntilReady();
	return worker;
}

/** Start a single serving process. The CLI manager handles the project's workers setting. */
export async function start(
	webroots: Webroot | readonly Webroot[],
	{ logStartup = true, ...options }: LiveServerOptions & { logStartup?: boolean } = {},
	cwd?: string,
): Promise<AstralHPLiveProcess> {
	const worker = run("start", webroots, options, cwd);
	const info = await worker.waitUntilReady() as LiveServerInfo;
	if (logStartup) console.log(info.startupMessage);
	return Object.assign(worker, info);
}
