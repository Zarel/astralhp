import cluster from "node:cluster";
import os from "node:os";
import { type LiveServerInfo, WorkerProcess, type WorkerRequest } from "./astro-process.js";
import type { LoadedWebrootConfig } from "./config-loader.js";

/** One generation of production workers sharing a project's listeners. */
export class LiveWorkers {
	private readonly count: number;
	private readonly request: WorkerRequest;
	private readonly workers = new Set<WorkerProcess>();
	urls: readonly string[] = [];

	constructor(webroots: LoadedWebrootConfig[]) {
		const workers = webroots[0]!.config.workers ?? 1;
		this.count = workers === "auto" ? os.availableParallelism() : workers;
		this.request = { operation: "start", webroots };
	}

	get status(): string {
		if (this.count === 1) return this.workers.size ? "running" : "stopped";
		return `${this.workers.size}/${this.count} running`;
	}

	private async launch(): Promise<LiveServerInfo> {
		const worker = new WorkerProcess(this.request, cluster.fork());
		this.workers.add(worker);
		worker.finished.catch(error => {
			if (this.urls.length) console.error(error.message);
		}).finally(() => {
			this.workers.delete(worker);
			if (!this.workers.size) this.urls = [];
		});
		return await worker.waitUntilReady() as LiveServerInfo;
	}

	async start(): Promise<string> {
		try {
			const starts = Array.from({ length: this.count }, () => this.launch());
			const results = await Promise.all(starts);
			if (this.workers.size !== this.count) throw new Error("A worker exited during startup");
			this.urls = results[0]!.urls;
			return results[0]!.startupMessage;
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	async close(): Promise<void> {
		this.urls = [];
		// Wait for every worker to release its listeners even if one exits with an error.
		const results = await Promise.allSettled([...this.workers].map(worker => worker.close()));
		for (const result of results) {
			if (result.status === "rejected") console.error(result.reason.message);
		}
	}
}
