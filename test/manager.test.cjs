"use strict";

const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");

const cli = path.resolve(__dirname, "../astralhp");
const exec = promisify(execFile);

async function fixture(t, webroot = "www") {
	const project = fs.mkdtempSync(path.join(os.tmpdir(), "astralhp-manager-"));
	const options = {
		cwd: project,
		timeout: 20000,
		env: { ...process.env, XDG_CACHE_HOME: path.join(project, ".caches/user-cache") },
	};
	const run = (...args) => exec(process.execPath, [cli, ...args], options);
	const root = path.join(project, webroot);
	const entry = path.join(root, ".caches/dist/.server/app.mjs");
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	t.after(async () => {
		try {
			await run("stop");
			await run("stop", webroot);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});
	const tcp = net.createServer().listen(0, "127.0.0.1");
	await once(tcp, "listening");
	const { port } = tcp.address();
	await new Promise(resolve => tcp.close(resolve));
	options.env.PORT = String(port);
	fs.writeFileSync(
		path.join(project, "astralhp.mts"),
		`export const config = { adapter: "apache-proxy", webroot: ${JSON.stringify(webroot)} };`,
	);
	function publish(version) {
		fs.writeFileSync(
			entry, `setInterval(() => {}, 60000);
export function handler(req, res) {
	res.write('${version}');
	if (req.url === '/live/slow') setTimeout(() => res.end(), 500);
	else res.end();
}`,
		);
	}
	return { project, options, run, entry, publish, url: `http://127.0.0.1:${port}/live` };
}

test("background commands wait for readiness and recover from a failed reload", async t => {
	const { run, publish, entry, options, url, project } = await fixture(t);
	await assert.rejects(run("start"), /no Astro server entrypoint/);
	publish("first");
	// Simulate a previous manager exiting without closing its control socket.
	await exec(process.execPath, [
		"-e", 'require("node:net").createServer().listen(".caches/run/control.sock", () => process.exit(0))',
	], options);
	const starts = await Promise.all([run("start"), run("start")]);
	assert.equal(starts.filter(result => result.stdout.includes("already running")).length, 1);
	for (const result of starts) assert(result.stdout.includes(new URL("/", url).href));
	assert.equal(await (await fetch(url)).text(), "first");
	const started = starts.find(result => !result.stdout.includes("already running"));
	assert(fs.readFileSync(path.join(project, ".caches/run/server.log"), "utf8").includes(started.stdout));
	delete options.env.PORT;
	const slow = await fetch(`${url}/slow`);
	publish("second");
	const [body] = await Promise.all([slow.text(), run("reload")]);
	assert.equal(body, "first");
	assert.equal(await (await fetch(url)).text(), "second");
	fs.writeFileSync(entry, 'setInterval(() => {}, 60000); throw new Error("broken build");');
	await assert.rejects(run("reload"), /broken build/);
	assert.match((await run("start")).stdout, /already running/);
	assert.match((await run("ps")).stdout, /\trunning\t/);
	assert.equal(await (await fetch(url)).text(), "second");
	publish("fixed");
	await run("reload");
	assert.equal(await (await fetch(url)).text(), "fixed");
	await run("stop");
	await assert.rejects(fetch(url));
	assert.match((await run("stop")).stdout, /already stopped/);
	await assert.rejects(run("reload"), /not running/);
});

test("start and reload build first even when the server is stopped", async t => {
	const { project, run, entry, url } = await fixture(t);
	const source = path.join(project, "www/live.astro.js");
	const writePage = version =>
		fs.writeFileSync(
			source, `export const prerender = false;
export function GET() { return new Response("${version} " + process.pid); }`,
		);
	const readPage = async () => (await fetch(url)).text();
	writePage("offline");
	await assert.rejects(run("reload", "-b"), /not running/);
	assert(fs.existsSync(entry));
	assert.match((await run("ps")).stdout, /No AstralHP managers/);

	writePage("first");
	await run("start", "--build", "www");
	const first = await readPage();
	assert.match(first, /^first \d+$/);
	fs.writeFileSync(source, "export const = ;");
	await assert.rejects(run("reload", "-b"));
	assert.equal(await readPage(), first);

	writePage("second");
	await run("reload", ".", "--build");
	assert.match(await readPage(), /^second \d+$/);
	await assert.rejects(run("stop", "-b"), /Unknown option/);
	await run("stop");
	fs.writeFileSync(source, "export const = ;");
	await assert.rejects(run("start", "-b"));
	assert.match((await run("ps")).stdout, /No AstralHP managers/);
});

test("reload resizes the worker pool without replacing the manager", async t => {
	const { project, run, entry, url } = await fixture(t);
	const configure = workers =>
		fs.writeFileSync(
			path.join(project, "astralhp.mts"),
			`export const config = { adapter: "apache-proxy", webroot: "www", workers: ${workers} };`,
		);
	fs.writeFileSync(entry, "export function handler(req, res) { res.end(String(process.pid)); }");
	await run("start");
	const status = async () => (await run("ps", ".")).stdout.trim().split("\n")[1].split("\t");
	const [manager] = await status();
	const pid = async () => (await fetch(url, { headers: { Connection: "close" } })).text();
	const first = await pid();
	configure(0);
	await assert.rejects(run("reload"), /workers must be a positive integer/);
	assert.equal(await pid(), first);
	for (const count of [2, 3, 1]) {
		configure(count);
		await run("reload");
		const [current, workers] = await status();
		assert.equal(current, manager);
		assert.equal(workers, count === 1 ? "running" : `${count}/${count} running`);
		const pids = new Set();
		for (let i = 0; i < 12; i++) pids.add(await pid());
		assert.equal(pids.size, count);
	}
});

test("auto sizes the worker pool at manager startup", t => {
	const { LiveWorkers } = require("../dist/live-workers.js");
	const sites = [{ config: { workers: "auto" } }];
	let cpus = 3;
	t.mock.method(os, "availableParallelism", () => cpus);
	const workers = new LiveWorkers(sites);
	cpus = 1;
	assert.equal(workers.status, "0/3 running");
	assert.equal(new LiveWorkers(sites).status, "stopped");
});

test("clustered Node workers share a port and keep serving through reloads", async t => {
	const { project, run, entry, url } = await fixture(t);
	fs.writeFileSync(
		path.join(project, "astralhp.mts"),
		'export const config = { adapter: "node", webroot: "www", workers: 2 };',
	);
	const publish = version =>
		fs.writeFileSync(
			entry, `export function handler(req, res) {
	res.end("${version} " + process.pid);
	if (req.url === "/live/exit") process.exit(1);
}`,
		);
	const pids = async version => {
		const result = new Set();
		for (let i = 0; i < 12 && result.size < 2; i++) {
			const response = await fetch(url, { headers: { Connection: "close" } });
			const [body, pid] = (await response.text()).split(" ");
			assert.equal(body, version);
			result.add(pid);
		}
		assert.equal(result.size, 2);
		return result;
	};
	await assert.rejects(run("start"), /no Astro server entrypoint/);
	publish("first");
	const { stdout } = await run("start");
	assert.equal(stdout.match(/AstralHP running/g).length, 1);
	assert.match((await run("ps")).stdout, /2\/2 running/);
	const first = await pids("first");
	// Let one replacement start listening before its sibling fails.
	fs.writeFileSync(
		entry, `import cluster from "node:cluster";
if (cluster.worker.id % 2 === 0) {
	await new Promise(resolve => setTimeout(resolve, 300));
	throw new Error("broken build");
}
export function handler(req, res) { res.end("partial"); }`,
	);
	await assert.rejects(run("reload"), /broken build/);
	assert.deepEqual(await pids("first"), first);
	await (await fetch(url + "/exit")).text();
	assert.match((await run("ps")).stdout, /1\/2 running/);
	assert.match(await (await fetch(url)).text(), /^first /);
	publish("second");
	await run("reload");
	for (const pid of await pids("second")) assert(!first.has(pid));
	assert.match((await run("ps")).stdout, /2\/2 running/);
	await run("stop");
	await assert.rejects(fetch(url));
});

test("an unhandled rejection in a proxy request is logged and the worker keeps serving", async t => {
	const { project, run, url } = await fixture(t);
	fs.writeFileSync(
		path.join(project, "www/live.astro.js"), `
export const prerender = false;
export async function GET({ url }) {
	if (url.searchParams.has("reject")) {
		void Promise.reject(new Error("detached proxy task failed"));
		await new Promise(resolve => setImmediate(resolve));
	}
	return new Response(String(process.pid));
}`,
	);
	await run("build");
	await run("start");
	const pid = await (await fetch(url)).text();
	assert.match(pid, /^\d+$/);
	assert.equal(await (await fetch(url + "?reject")).text(), pid);
	assert.equal(await (await fetch(url)).text(), pid);
	const log = fs.readFileSync(path.join(project, ".caches/run/server.log"), "utf8");
	assert.match(log, /Unhandled rejection while rendering .*\/live\?reject/);
	assert.match(log, /Error: detached proxy task failed/);
});

test("background start prints one ephemeral URL shared by both Apache proxy workers", async t => {
	const { project, options, run } = await fixture(t);
	fs.writeFileSync(
		path.join(project, "astralhp.mts"),
		'export const config = { adapter: "apache-proxy", webroot: "www", workers: 2 };',
	);
	fs.writeFileSync(
		path.join(project, "www/live.astro.js"),
		"export const prerender = false; export function GET() { return new Response(String(process.pid)); }",
	);
	await run("build");
	options.env.PORT = "0";
	const { stdout } = await run("start");
	const url = stdout.match(/^AstralHP running, listening to (http:\/\/127\.0\.0\.1:[1-9]\d*\/)$/m)?.[1];
	assert(url, stdout);
	const pids = new Set();
	for (let i = 0; i < 12 && pids.size < 2; i++) {
		const response = await fetch(new URL("/live", url), { headers: { Connection: "close" } });
		assert.equal(response.status, 200);
		pids.add(await response.text());
	}
	assert.equal(pids.size, 2);
});

test("competing webroots share one project manager and report the winning selection", async t => {
	const { project, publish, run } = await fixture(t);
	publish("ready");
	fs.cpSync(path.join(project, "www"), path.join(project, "admin"), { recursive: true });
	const config = path.join(project, "astralhp.mts");
	const configure = roots =>
		fs.writeFileSync(config, `export const config = { adapter: "apache-proxy", webroot: ${JSON.stringify(roots)} };`);
	configure(["www", "admin"]);
	const starts = await Promise.allSettled([run("start", "www"), run("start", "admin")]);
	assert.equal(starts.filter(result => result.status === "fulfilled").length, 1);
	const winner = starts[0].status === "fulfilled" ? "www" : "admin";
	const loser = winner === "www" ? "admin" : "www";
	fs.writeFileSync(path.join(project, loser, "package.json"), "{}");
	const error = starts.find(result => result.status === "rejected").reason.stderr;
	assert(error.includes(`configured for: ${fs.realpathSync(path.join(project, winner))}`), error);
	assert(error.includes(`Requested: ${fs.realpathSync(path.join(project, loser))}`), error);
	assert.match((await run("start", winner)).stdout, /already running/);
	fs.writeFileSync(config, "throw new Error('broken config');");
	const status = (await run("ps", ".")).stdout;
	assert.equal((await run("ps", loser)).stdout, status);
	assert.equal((await run("ps")).stdout, status);
	await assert.rejects(run("reload", loser), /broken config/);
	configure([loser]);
	await assert.rejects(run("reload", loser), /no longer configured/);
	configure([loser, winner]);
	await run("reload", loser);
	assert.equal((await run("ps")).stdout, status);
	await run("stop");
	configure(["www", "admin"]);
	await run("start");
	configure(["admin", "www"]);
	assert.match((await run("start", ".")).stdout, /already running/);
	await run("stop", loser);
});

test("manages a configured webroot outside its project", async t => {
	const { project, run, publish } = await fixture(t);
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "astralhp-external-"));
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
	publish("external");
	fs.cpSync(path.join(project, "www"), outside, { recursive: true });
	fs.writeFileSync(
		path.join(project, "astralhp.mts"),
		`export const config = { adapter: "apache-proxy", webroot: ${JSON.stringify(outside)} };`,
	);
	await run("start", outside);
	assert(fs.statSync(path.join(project, ".caches/run/control.sock")).isSocket());
	assert.equal((await run("ps", outside)).stdout, (await run("ps", ".")).stdout);
	await run("stop", outside);
	assert.match((await run("ps", ".")).stdout, /No AstralHP manager/);
});

test("a managed start selects a single project when discovery finds several", async t => {
	const { project, run, publish } = await fixture(t);
	publish("parent");
	const nested = path.join(project, "nested");
	fs.mkdirSync(nested);
	fs.cpSync(path.join(project, "www"), path.join(nested, "www"), { recursive: true });
	fs.copyFileSync(path.join(project, "astralhp.mts"), path.join(nested, "astralhp.mts"));
	const { stdout } = await run("start");
	assert(!stdout.includes(nested), stdout);
	assert.match((await run("status", nested)).stdout, /No AstralHP manager/);
	await run("stop");

	fs.mkdirSync(path.join(project, "sibling"));
	fs.renameSync(path.join(project, "astralhp.mts"), path.join(project, "sibling", "astralhp.mts"));
	await assert.rejects(run("start"), /Found multiple AstralHP projects/);
});

async function serveForeground(options, ...args) {
	const child = spawn(process.execPath, [cli, "serve", ...args], { ...options, stdio: ["ignore", "pipe", "inherit"] });
	const exit = once(child, "exit");
	let output = "";
	for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
		output += chunk;
		if (/^Serving .+\n/m.test(output)) break;
	}
	child.stdout.resume();
	assert.match(output, /^Serving .+\n/m);
	return { child, exit, output };
}

test("serve stays in the foreground and accepts commands for its explicit webroot", async t => {
	const { options, project, run, publish, entry, url } = await fixture(t);
	publish("foreground");
	const started = await run("start", "www");
	await run("stop", "www");
	const { exit, output } = await serveForeground(options, "www");
	const webroot = fs.realpathSync(path.join(project, "www"));
	assert.equal(output, `AstralHP running, listening to ${new URL("/", url).href}\nServing ${webroot}\n`);
	assert.equal(started.stdout, output);
	assert.equal(await (await fetch(url)).text(), "foreground");
	// Request the old worker from the replacement before it starts listening.
	fs.writeFileSync(
		entry, `const previous = await (await fetch("${url}")).text();
export function handler(req, res) { res.end("replaced " + previous); }`,
	);
	await run("reload");
	assert.equal(await (await fetch(url)).text(), "replaced foreground");
	await run("stop", "www");
	assert.deepEqual(await exit, [0, null]);
});

test("a crashed manager releases its SQLite lock and the next start reclaims control.sock", async t => {
	const { project, options, run, entry, publish, url } = await fixture(t);
	fs.writeFileSync(entry, "export function handler(req, res) { res.end('exiting', () => process.exit(1)); }");
	const { child, exit } = await serveForeground(options);
	const runtime = path.join(project, ".caches/run");
	const lockFile = path.join(runtime, "manager.sqlite");
	const lockInode = fs.statSync(lockFile).ino;
	const socket = path.join(runtime, "control.sock");

	// Leave the manager alive without a worker so the HTTP port is free.
	assert.equal(await (await fetch(url)).text(), "exiting");
	publish("recovered");
	await assert.rejects(run("start"), /worker is stopped/);
	assert.match((await run("ps")).stdout, /\tstopped\t/);
	child.kill("SIGKILL");
	await exit;
	assert(fs.lstatSync(socket).isSocket());
	assert.match((await run("stop")).stdout, /already stopped/);

	await run("start");
	assert.equal(await (await fetch(url)).text(), "recovered");
	assert.deepEqual(fs.readdirSync(runtime).filter(name => name.endsWith(".sock")), ["control.sock"]);
	assert.equal((await run("ps")).stdout.trim().split("\n").length, 2);
	await run("stop");
	assert(!fs.existsSync(socket));
	assert.equal(fs.statSync(lockFile).ino, lockInode);
});

test("ps discovers live managers across projects and skips stale registrations", async t => {
	const first = await fixture(t);
	const second = await fixture(t);
	second.options.env.XDG_CACHE_HOME = first.options.env.XDG_CACHE_HOME;
	first.publish("first");
	second.publish("second");
	const ps = async () =>
		(await exec(process.execPath, [cli, "ps"], {
			...first.options,
			cwd: os.tmpdir(),
		})).stdout.trim();
	assert.equal(await ps(), "No AstralHP managers running.");
	await first.run("start");
	await second.run("start", "www");
	const index = path.join(first.options.env.XDG_CACHE_HOME, "astralhp/managers");
	fs.symlinkSync(path.join(first.project, "missing.sock"), path.join(index, "stale"));
	const listed = (await ps()).split("\n");
	assert.equal(listed.length, 3);
	assert.equal(listed[0], "PID\tWORKER\tWEBROOTS");
	for (const command of ["ps", "status"]) {
		assert.deepEqual((await first.run(command)).stdout.trim().split("\n"), listed);
	}
	for (const [site, projectDir] of [[first, "."], [second, "www"]]) {
		const webroot = fs.realpathSync(path.join(site.project, "www"));
		const row = listed.find(line => line.split("\t")[2] === webroot);
		assert.match(row, /^\d+\trunning\t[^\t]+$/);
		for (const command of ["ps", "status"]) {
			assert.deepEqual((await site.run(command, projectDir)).stdout.trim().split("\n"), [listed[0], row]);
		}
	}
	assert(!fs.readdirSync(index).includes("stale"));
	await second.run("stop", "www");
	assert.equal((await ps()).split("\n").length, 2);
	await first.run("stop");
	assert.equal(await ps(), "No AstralHP managers running.");
});

test("manages a distant project through either the project directory or its webroot", async t => {
	const nested = "nested-site/".repeat(12);
	const webroot = nested + "www";
	const { project, options, run, entry, url } = await fixture(t, webroot);
	const projectDir = fs.realpathSync(path.join(project, nested));
	const root = path.join(projectDir, "www");
	fs.renameSync(path.join(project, "astralhp.mts"), path.join(projectDir, "astralhp.mts"));
	fs.writeFileSync(
		path.join(projectDir, "astralhp.mts"), 'export const config = { adapter: "apache-proxy", webroot: "www" };',
	);
	const socket = path.join(projectDir, ".caches/run/control.sock");
	fs.writeFileSync(entry, "export function handler(req, res) { res.end(process.cwd()); }");
	assert.equal((await run("status", webroot)).stdout.trim(), "No AstralHP manager running for this project.");
	await exec(process.execPath, [cli, "start", root], { ...options, cwd: os.tmpdir() });
	assert(fs.statSync(socket).isSocket());
	const status = (await run("status", root)).stdout;
	assert.equal(status.trim().split("\n")[1].split("\t")[2], root);
	assert.equal((await run("ps")).stdout, status);
	assert.equal(await (await fetch(url)).text(), projectDir);
	await run("reload", projectDir);
	assert.equal(await (await fetch(url)).text(), projectDir);
	await run("stop", projectDir);
	assert(!fs.existsSync(socket));
});
