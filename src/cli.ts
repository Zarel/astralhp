import path from "node:path";
import { parseArgs } from "node:util";

import { build, buildAll, dev } from "./astro-process.js";
import { managedProject } from "./config-loader.js";
import { init } from "./init.js";
import { RemoteManager, serve } from "./manager.js";
import { Webroot } from "./webroot.js";

function usage() {
	return "Usage:\n" +
		" ([dir] is always optional, -b/--build will build first)\n" +
		" astralhp                    Show any detected AstralHP webroots.\n" +
		" astralhp init [dir]         Create a new AstralHP webroot and project.\n" +
		" astralhp dev [dir]          Start a development server.\n" +
		" astralhp build [dir]        Build for production.\n" +
		" astralhp serve [dir]        Start a prod server.\n" +
		" astralhp start [-b] [dir]   Start a prod server in the background.\n" +
		" astralhp reload [-b] [dir]  Reload a running prod server.\n" +
		" astralhp stop [dir]         Stop the prod server.\n" +
		" astralhp status [dir]       Show the status of any running prod servers.\n" +
		" astralhp help               Show this help.";
}

const COMMANDS = new Set(["init", "dev", "build", "serve", "start", "reload", "stop", "status", "ps"]);

function printManagers(managers: RemoteManager[]) {
	console.log("PID\tWORKER\tWEBROOTS");
	for (const manager of managers) {
		console.log([manager.pid, manager.worker, manager.webroots.join(", ")].join("\t"));
	}
}

async function buildProject(directory?: string) {
	const project = await managedProject(directory);
	const webroots = project.configs.map(Webroot.fromLoadedConfig);
	if (webroots.length === 1) await build(webroots[0]!);
	else await buildAll(webroots);
	return project;
}

async function main(argv: string[]) {
	const [command, ...args] = argv;
	if (!command) {
		const webroots = await Webroot.search();
		if (!webroots.length) {
			console.log("No AstralHP webroots found.");
			console.log("For help, use: astralhp help");
			return;
		}
		console.log("AstralHP webroots:");
		for (const webroot of webroots) {
			const webrootPath = path.relative(process.cwd(), webroot.config.webroot) || ".";
			console.log("  " + webrootPath);
		}
		return;
	}
	if (command === "help" || command === "--help" || command === "-h") {
		console.log(usage());
		return;
	}
	const { values, positionals } = parseArgs({
		args,
		options: command === "start" || command === "reload" ? { build: { type: "boolean", short: "b" } } : {},
		allowPositionals: true,
	});
	if (positionals.length > 1 || !COMMANDS.has(command)) {
		throw new Error(usage());
	}
	const [directory] = positionals;
	const project = values.build ? await buildProject(directory) : undefined;
	if (command === "init") {
		await init(directory);
		return;
	}
	switch (command) {
		case "dev": {
			const webroot = directory === undefined ? await Webroot.requireOne() : await Webroot.resolve(directory);
			await (await dev(webroot)).finished;
			break;
		}
		case "build": {
			if (directory === undefined) await buildAll(await Webroot.requireAll());
			else await build(await Webroot.resolve(directory));
			break;
		}
		case "serve": {
			const message = await serve(directory);
			console.log(message);
			if (process.send) process.send({ message });
			break;
		}
		case "ps":
		case "status": {
			if (directory === undefined) {
				const managers = await RemoteManager.list();
				if (managers.length) printManagers(managers);
				else console.log("No AstralHP managers running.");
			} else {
				const manager = await RemoteManager.status(directory);
				if (manager) printManagers([manager]);
				else console.log("No AstralHP manager running for this project.");
			}
			break;
		}
		case "start":
			console.log(await RemoteManager.startBackground(project ?? await managedProject(directory)));
			break;
		case "reload":
		case "stop":
			console.log(await RemoteManager.control(command, project?.projectDir ?? directory));
			break;
	}
}

main(process.argv.slice(2)).catch(error => {
	if (process.send) process.send({ failed: true, message: error.message });
	console.error(`astralhp: ${error.message}`);
	process.exitCode = 1;
});
