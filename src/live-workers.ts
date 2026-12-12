import { fork } from "node:child_process";
import cluster from "node:cluster";
import os from "node:os";
import { type LiveServerInfo, WorkerProcess, type WorkerRequest } from "./astro-process.js";
import type { LoadedWebrootConfig } from "./config-loader.js";

/** One project shares its listeners across all production workers. */
export class LiveWorkers {
	private readonly count: number;
	private readonly request: WorkerRequest;
	private workers = new Set<WorkerProcess>();
	urls: readonly string[] = [];

	constructor(webroots: LoadedWebrootConfig[]) {
		const workers = webroots[0]!.config.workers ?? 1;
		this.count = workers === "auto" ? os.availableParallelism() : workers;
		this.request = { operation: "start", webroots };
		if (this.count > 1) cluster.setupPrimary({ exec: WorkerProcess.entrypoint, args: [] });
	}

	get status(): string {
		if (this.count === 1) return this.workers.size ? "running" : "stopped";
		return `${this.workers.size}/${this.count} running`;
	}

	private async launch(group: Set<WorkerProcess>): Promise<LiveServerInfo> {
		const child = this.count > 1 ? cluster.fork() : fork(WorkerProcess.entrypoint);
		const worker = new WorkerProcess(this.request, child);
		group.add(worker);
		worker.finished.catch(error => {
			if (group === this.workers) console.error(error.message);
		}).finally(() => {
			group.delete(worker);
			if (group === this.workers && !group.size) this.urls = [];
		});
		return await worker.waitUntilReady() as LiveServerInfo;
	}

	private async drain(group: Set<WorkerProcess>): Promise<void> {
		// Wait for every worker to release its listeners even if one exits with an error.
		const results = await Promise.allSettled([...group].map(worker => worker.close()));
		for (const result of results) {
			if (result.status === "rejected") console.error(result.reason.message);
		}
	}

	async start(): Promise<string> {
		// A standalone worker owns its port exclusively. Cluster workers can
		// join the same listeners before the previous generation drains.
		if (this.count === 1) await this.close();
		const previous = this.workers;
		const next = new Set<WorkerProcess>();
		let info: LiveServerInfo;
		try {
			const starts = Array.from({ length: this.count }, () => this.launch(next));
			const results = await Promise.all(starts);
			if (next.size !== this.count) throw new Error("A worker exited during startup");
			info = results[0]!;
		} catch (error) {
			await Promise.allSettled([...next].map(worker => worker.close()));
			throw error;
		}
		this.workers = next;
		this.urls = info.urls;
		await this.drain(previous);
		return info.startupMessage;
	}

	async close(): Promise<void> {
		const previous = this.workers;
		this.workers = new Set();
		this.urls = [];
		await this.drain(previous);
	}
}
