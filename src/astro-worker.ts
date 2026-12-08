import fs from "node:fs";
import path from "node:path";
import { ApacheProxy } from "./apache-proxy.js";
import { astroConfig } from "./astro-config.js";
import type { AstralHPResolvedRoutes } from "./astro-integration.js";
import type { WorkerRequest } from "./astro-process.js";
import { prepareSite, publishSite } from "./build.js";
import { AssetBundles } from "./bundles.js";
import { type DevServerOptions, startDev } from "./dev-server.js";
import { ES3Scripts } from "./es3.js";
import { type LiveServerOptions, startLive } from "./live-server.js";
import { resolveServerPort } from "./utils.js";
import { DevWebroot, Webroot } from "./webroot.js";

function send(message: object): Promise<void> {
	return new Promise((resolve, reject) => {
		if (!process.send) {
			reject(new Error("AstralHP worker requires an IPC channel"));
			return;
		}
		process.send(message, error => error ? reject(error) : resolve());
	});
}

function serializedError(error: unknown) {
	if (error instanceof Error) {
		return {
			name: error.name,
			message: error.message,
			...(error.stack === undefined ? {} : { stack: error.stack }),
		};
	}
	return {
		name: "Error",
		message: String(error),
	};
}

let close: (() => Promise<void>) | undefined;
let closing = false;

async function shutdown(): Promise<void> {
	if (closing) return;
	closing = true;
	try {
		await close?.();
		if (process.connected) process.disconnect();
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
		if (process.connected) process.disconnect();
	}
}

async function buildSites(sites: Webroot[]): Promise<void> {
	const project = new Map<string, AssetBundles>();
	const resolved = new Map<Webroot, AstralHPResolvedRoutes>();
	const bundles = sites.map(site => new AssetBundles(site, new ES3Scripts(site), project));
	for (const assets of bundles) {
		const site = assets.webroot;
		const config = astroConfig(
			site, { onRoutesResolved: routes => resolved.set(site, routes) }, assets.es3, assets,
		);
		await prepareSite(site, config);
	}
	for (const assets of bundles) {
		await assets.writeTo(assets.webroot.nextDist);
		await assets.es3.writeTo(assets.webroot.nextDist);
	}
	// Publish asset hosts first so new HTML can immediately reference their files.
	bundles.sort((a, b) => Number(b.sharesAssets) - Number(a.sharesAssets));
	for (const { webroot } of bundles) publishSite(webroot, resolved.get(webroot)!);
}

async function run(request: WorkerRequest): Promise<void> {
	const { webroots } = request;
	switch (request.operation) {
		case "build": {
			const sites = webroots.map(Webroot.fromLoadedConfig);
			if (sites.length === 1) {
				await buildSites(sites);
			} else {
				// Selected builds can share staging directories even when started from different webroots.
				const { DatabaseSync } = await import("node:sqlite");
				const cache = path.join(sites[0]!.projectDir, ".caches");
				fs.mkdirSync(cache, { recursive: true });
				const lock = new DatabaseSync(path.join(cache, "build.sqlite"));
				try {
					lock.exec("PRAGMA busy_timeout = 60000");
					lock.exec("BEGIN IMMEDIATE");
					await buildSites(sites);
				} finally {
					lock.close();
				}
			}
			await send({ type: "ready" });
			process.disconnect();
			break;
		}
		case "dev": {
			const project = new Map<string, AssetBundles>();
			const [selected] = webroots.map(({ config, configFile, isolatedCache }) => {
				const site = new DevWebroot(config, configFile, isolatedCache);
				return new AssetBundles(site, new ES3Scripts(site), project);
			});
			const { webroot } = selected!;
			fs.rmSync(webroot.dist, { recursive: true, force: true });
			const options = request.options as DevServerOptions | undefined;
			const endpoints: RegExp[] = [];
			const config = astroConfig(
				webroot, {
					onRoutesResolved({ routes }) {
						endpoints.length = 0;
						for (const route of routes) {
							if (route.type === "endpoint") endpoints.push(route.patternRegex);
						}
					},
				}, selected!.es3, selected,
			);
			const server = await startDev(webroot, config, {
				...options,
				port: options?.port ?? resolveServerPort(webroot.config.port),
			}, endpoints);
			close = () => server.stop();
			await send({ type: "ready" });
			break;
		}
		case "start": {
			if (webroots.some(site => site.config.adapter === "apache-proxy")) {
				process.on("unhandledRejection", ApacheProxy.logUnhandledRejection);
			}
			const servers = await startLive(
				webroots.map(Webroot.fromLoadedConfig),
				request.options as LiveServerOptions | undefined,
			);
			close = async () => {
				await Promise.all(servers.map(server => server.close()));
				process.exit(0);
			};
			await send({
				type: "ready",
				result: {
					urls: servers.map(server => server.url),
					startupMessage: servers.map(server => server.startupMessage).join("\n"),
				},
			});
			break;
		}
	}
}

process.once("message", (request: WorkerRequest) => {
	run(request).catch(async error => {
		try {
			await send({ type: "error", error: serializedError(error) });
		} catch {}
		if (request.operation === "start") process.exit(1);
		process.exitCode = 1;
		if (process.connected) process.disconnect();
	});
});

process.on("message", message => {
	if (
		message && typeof message === "object" &&
		"type" in message && message.type === "close"
	) {
		void shutdown();
	}
});

process.on("disconnect", () => {
	void shutdown();
});
