"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { Webroot, build, dev, start } = require("astralhp");
const { validateConfig } = require("../dist/config-loader.js");
const { TrustedProxies } = require("../dist/trusted-proxies.js");

const cli = path.resolve(__dirname, "../astralhp");

function fixture(t, config) {
	const project = fs.mkdtempSync(path.join(os.tmpdir(), "astralhp-test-webroots-"));
	t.after(() => fs.rmSync(project, { recursive: true, force: true }));
	fs.writeFileSync(path.join(project, "astralhp.mts"), `export const config = ${JSON.stringify(config)};`);
	return project;
}

async function freePort() {
	const server = net.createServer();
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	await new Promise(resolve => server.close(resolve));
	return port;
}

test("discovers .htaccess webroots in descendants and ancestors without treating nested rules as sites", async t => {
	const project = fixture(t, {});
	fs.rmSync(path.join(project, "astralhp.mts"));
	for (const name of ["first", "first/private", "second", "node_modules/ignored", ".git/ignored", ".caches/ignored"]) {
		fs.mkdirSync(path.join(project, name), { recursive: true });
		fs.writeFileSync(path.join(project, name, ".htaccess"), "");
	}
	// A directory with this name is not a marker, and directory symlinks are not traversed.
	fs.mkdirSync(path.join(project, "not-a-site/.htaccess"), { recursive: true });
	fs.symlinkSync(project, path.join(project, "loop"));
	const sites = await Webroot.requireAll(project);
	assert.deepEqual(sites.map(site => site.config.webroot), ["first", "second"].map(name => path.join(project, name)));
	for (const site of sites) {
		assert.equal(site.config.adapter, "apache-static");
		assert.equal(site.configFile, null);
		assert.equal(site.config.prerender, true);
	}
	assert.deepEqual(await Webroot.requireOne(path.join(project, "first/private")), sites[0]);
	assert.deepEqual(await Webroot.resolve("first", project), sites[0]);
	await assert.rejects(Webroot.requireOne(project), /Found multiple AstralHP webroots/);
});

test("workers resolve project directories from configs and package manifests", t => {
	const project = fixture(t, {});
	const site = name => new Webroot({ webroot: path.join(project, name) });
	const first = site("sites/first/www");
	assert.equal(first.projectDir, project);
	for (const name of ["sites/first", "sites/second"]) {
		fs.mkdirSync(path.join(project, name, "www"), { recursive: true });
		fs.writeFileSync(path.join(project, name, "package.json"), "{}");
	}
	const sites = [site("sites/first/www"), site("sites/second/www")];
	assert.equal(sites[0].projectDir, path.join(project, "sites/first"));
	assert.equal(Webroot.workerDirectory(sites), project);
	const configured = new Webroot({ webroot: sites[0].config.webroot }, path.join(project, "astralhp.mts"));
	assert.equal(configured.projectDir, project);
	fs.unlinkSync(path.join(project, "astralhp.mts"));
	assert.equal(Webroot.workerDirectory(sites), path.join(project, "sites"));
	assert.equal(site("standalone").projectDir, path.join(project, "standalone"));
});

test("a configured project uses its declared webroots even when other directories contain .htaccess", async t => {
	const project = fixture(t, {
		adapter: "apache-proxy",
		port: 9001,
		webroot: ["first", { webroot: "second", adapter: "node" }],
	});
	for (const name of [".", "first", "first/private", "second", "third"]) {
		fs.mkdirSync(path.join(project, name), { recursive: true });
		fs.writeFileSync(path.join(project, name, ".htaccess"), "");
	}
	const sites = await Webroot.requireAll(project);
	assert.deepEqual(sites.map(site => [path.relative(project, site.config.webroot), site.config.adapter]), [
		["first", "apache-proxy"], ["second", "node"],
	]);
	assert.equal(sites[0].config.port, 9001);
	assert.equal(sites[0].configFile, path.join(project, "astralhp.mts"));
	assert.deepEqual(await Webroot.requireAll(path.join(project, "third")), sites);
	assert.deepEqual(await Webroot.resolve(path.join(project, "first")), sites[0]);
});

test("an empty .htaccess is sufficient for CLI discovery, builds, and local development", async t => {
	const project = fixture(t, {});
	fs.rmSync(path.join(project, "astralhp.mts"));
	const root = path.join(project, "www");
	fs.mkdirSync(root);
	fs.writeFileSync(path.join(root, ".htaccess"), "");
	fs.writeFileSync(path.join(root, "index.astro"), "<h1>Zero config</h1>");
	fs.writeFileSync(path.join(root, "about.md"), "# About");
	const listed = spawnSync(process.execPath, [cli], { cwd: project, encoding: "utf8" });
	assert.equal(listed.status, 0, listed.stderr);
	assert.equal(listed.stdout.trim(), "AstralHP webroots:\n  www");
	const built = spawnSync(process.execPath, [cli, "build"], { cwd: project, encoding: "utf8" });
	assert.equal(built.status, 0, built.stderr);
	assert.match(fs.readFileSync(path.join(root, ".caches/dist/index.html"), "utf8"), /Zero config/);
	assert.match(fs.readFileSync(path.join(root, ".caches/dist/about.html"), "utf8"), /<h1[^>]*>About<\/h1>/);
	assert.match(fs.readFileSync(path.join(root, ".htaccess"), "utf8"), /BEGIN ASTRALHP/);
	assert.equal(fs.existsSync(path.join(root, ".caches/dist/.server")), false);
	const site = await Webroot.requireOne(project);
	const port = await freePort();
	const worker = await dev(site, { port });
	try {
		const response = await fetch(`http://localhost:${port}/`);
		assert.equal(response.status, 200);
		assert.match(await response.text(), /Zero config/);
	} finally {
		await worker.close();
	}
});

test("expands paths and overrides, resolves selected webroots, and keeps stable isolated caches", async t => {
	const project = fixture(t, {
		adapter: "apache-proxy",
		port: 9001,
		runtimePath: process.execPath,
		prerender: false,
		webroot: ["first/www", { webroot: "second/www", adapter: "apache-cgi", port: 9002, prerender: true }],
	});
	for (const directory of ["first/www", "second/www"]) fs.mkdirSync(path.join(project, directory), { recursive: true });
	const sites = await Webroot.search(project);
	assert.equal(sites.length, 2);
	assert.deepEqual(sites.map(site => site.config.prerender), [false, true]);
	assert.deepEqual(
		sites.map(site => [site.config.webroot, site.config.adapter, site.config.port, site.config.runtimePath]), [
			[path.join(project, "first/www"), "apache-proxy", 9001, process.execPath],
			[path.join(project, "second/www"), "apache-cgi", 9002, process.execPath],
		],
	);
	assert.notEqual(sites[0].projectCaches, sites[1].projectCaches);
	for (const site of sites) {
		assert.equal(path.dirname(site.projectCaches), path.join(project, ".caches"));
		assert.equal(site.astroCache, path.join(site.projectCaches, ".astro"));
		assert.equal(site.viteCache, path.join(site.astroCache, "vite"));
		assert.equal(site.dist, path.join(site.config.webroot, ".caches/dist"));
		assert.deepEqual(await Webroot.resolve(site.config.webroot), site);
	}
	await assert.rejects(Webroot.requireOne(project), /Found multiple AstralHP webroots/);
	// A second config avoids module-import caching while using the same project directory.
	fs.rmSync(path.join(project, "astralhp.mts"));
	fs.writeFileSync(
		path.join(project, ".astralhp.mts"),
		'export const config = { webroot: ["./second/www", "first/../first/www", "third"] };',
	);
	const reordered = await Webroot.search(project);
	assert.deepEqual(reordered.map(site => site.config.adapter), ["apache-static", "apache-static", "apache-static"]);
	assert.equal(reordered[0].projectCaches, sites[1].projectCaches);
	assert.equal(reordered[1].projectCaches, sites[0].projectCaches);
});

test("an existing HTML site can build and run before migrating its first page", async t => {
	const project = fixture(t, { webroot: "www", adapter: "node" });
	const root = path.join(project, "www");
	fs.mkdirSync(path.join(root, "guide"), { recursive: true });
	const home = "<!doctype html><title>Existing site</title>";
	const guide = "<p>Existing guide</p>";
	fs.writeFileSync(path.join(root, "index.html"), home);
	fs.writeFileSync(path.join(root, "guide/index.html"), guide);
	const site = await Webroot.requireOne(project);
	await build(site);
	assert(!fs.existsSync(path.join(site.dist, "index.html")));
	const port = await freePort();
	for (const launch of [dev, start]) {
		const worker = await launch(site, { port });
		try {
			for (const [url, expected] of [["/?v=1", home], ["/guide/", guide], ["/guide/index.html", guide]]) {
				const response = await fetch(`http://localhost:${port}${url}`);
				assert.equal(response.status, 200);
				assert.equal(await response.text(), expected);
			}
			assert.equal((await fetch(`http://localhost:${port}/missing`)).status, 404);
		} finally {
			await worker.close();
		}
	}
	fs.unlinkSync(path.join(root, "guide/index.html"));
	fs.writeFileSync(path.join(root, "guide/index.astro"), "<h1>Migrated guide</h1>");
	await build(site);
	assert.match(fs.readFileSync(site.lookup("/guide/").filename, "utf8"), /Migrated guide/);
	assert.equal(fs.readFileSync(path.join(root, "index.html"), "utf8"), home);
});

test("server-side includes can be imported without publishing a file or route", async t => {
	const project = fs.realpathSync(fixture(t, { webroot: "www", adapter: "apache-proxy" }));
	const site = await Webroot.requireOne(project);
	const root = site.config.webroot;
	fs.mkdirSync(path.join(root, "parts"), { recursive: true });
	fs.writeFileSync(path.join(root, "parts/name.inc.js"), 'export const name = "reader";');
	fs.writeFileSync(
		path.join(root, "parts/message.inc.ts"), `import { name } from "./name.inc.js";
export const message: string = "Hello " + name;`,
	);
	fs.writeFileSync(
		path.join(root, "parts/Card.inc.astro"), `---
import { message } from "./message.inc.ts";
---
<p>{message}</p>
<style>p { color: tomato }</style>`,
	);
	fs.writeFileSync(
		path.join(root, "index.astro"), `---
import Card from "./parts/Card.inc.astro";
---
<html><head></head><body><Card /></body></html>`,
	);

	assert.deepEqual(site.scanPages().map(page => page.pattern), ["/"]);
	await build(site);
	const files = ["parts/Card.inc.astro", "parts/name.inc.js", "parts/message.inc.ts"];
	const rules = fs.readFileSync(path.join(root, ".htaccess"), "utf8").split("# Serve built files")[0];
	const denied = Array.from(
		rules.matchAll(/^RewriteRule "([^"]+)" "-" \[R=404,END,NC\]$/gm), m => new RegExp(m[1], "i"),
	);
	for (const file of files) assert(denied.some(pattern => pattern.test(file)), file);

	const port = await freePort();
	const base = `http://localhost:${port}`;
	for (const launch of [dev, start]) {
		const worker = await launch(site, { port });
		try {
			const html = await (await fetch(base)).text();
			assert.match(html, /Hello reader/);
			assert.equal((await fetch(base + "/parts/Card.inc")).status, 404);
			for (const file of files) {
				const urls = ["/" + file, "/" + file + "?raw"];
				if (launch === dev) {
					const fsUrl = "/@fs" + path.join(root, file);
					urls.push(fsUrl, fsUrl + "?raw");
				}
				for (const url of urls) assert([403, 404].includes((await fetch(base + url)).status), url);
			}
			if (launch === dev) {
				const style = html.match(/src="([^"]+Card\.inc\.astro\?[^"]*type=style[^"]*)"/)?.[1];
				assert(style, html);
				const response = await fetch(new URL(style.replaceAll("&amp;", "&"), base));
				assert.match(await response.text(), /tomato/);
			}
		} finally {
			await worker.close();
		}
	}
});

test("serves prerendered and live endpoints alongside browser scripts", async t => {
	const project = fixture(t, { webroot: "www", adapter: "apache-proxy" });
	const site = await Webroot.requireOne(project);
	const api = path.join(site.config.webroot, "api");
	fs.mkdirSync(api, { recursive: true });
	fs.writeFileSync(path.join(api, "status.astro.js"), 'export const GET = () => new Response("ready");');
	fs.writeFileSync(path.join(site.config.webroot, "client.js"), "console.log('client');");
	const typescript = "export const version: number = 1;";
	for (const ext of ["ts", "tsx"]) fs.writeFileSync(path.join(site.config.webroot, `client.${ext}`), typescript);
	const script = path.join(site.config.webroot, "version.js.astro.js");
	fs.writeFileSync(script, 'export const GET = () => new Response("v1");');
	fs.writeFileSync(
		path.join(site.config.webroot, "feed.json.astro.ts"), `
const version: number = 1;
export function GET() { return Response.json({ version }); }
`,
	);
	fs.writeFileSync(
		path.join(api, "[id].astro.ts"), `
export const prerender = false;
export async function POST({ params, request }) {
	return Response.json([params.id, await request.text()], { status: 201 });
}
`,
	);
	await build(site);
	fs.writeFileSync(script, 'export const GET = () => new Response("v2");');
	assert.equal(fs.readFileSync(path.join(site.dist, "api/status"), "utf8"), "ready");
	const rules = fs.readFileSync(path.join(site.config.webroot, ".htaccess"), "utf8");
	assert.ok(rules.includes('RewriteRule "^api/[^/]+?/?$" "http://127.0.0.1:'));

	const port = await freePort();
	const base = `http://localhost:${port}`;
	for (const launch of [dev, start]) {
		const worker = await launch(site, { port });
		try {
			assert.equal(await (await fetch(base + "/api/status")).text(), "ready");
			assert.deepEqual(await (await fetch(base + "/feed.json")).json(), { version: 1 });
			assert.equal(await (await fetch(base + "/client.js")).text(), "console.log('client');");
			for (const ext of ["ts", "tsx"]) {
				const page = await fetch(base + `/client.${ext}`, { headers: { Accept: "text/html, */*;q=0.8" } });
				assert.equal(await page.text(), typescript);
				if (launch === dev) assert.match(page.headers.get("content-type"), /text\/plain/);
			}
			assert.equal(await (await fetch(base + "/version.js")).text(), launch === dev ? "v2" : "v1");
			const post = await fetch(base + "/api/example", { method: "POST", body: "hello" });
			assert.equal(post.status, 201);
			assert.deepEqual(await post.json(), ["example", "hello"]);
			for (const pathname of ["/api/status.astro.js", "/feed.json.astro.ts?raw"]) {
				assert.ok([403, 404].includes((await fetch(base + pathname)).status));
			}
		} finally {
			await worker.close();
		}
	}

	fs.writeFileSync(path.join(api, "status.astro"), "");
	assert.throws(() => site.scanPages(), /both map to \/api\/status/);
});

for (const adapter of ["apache-static", "apache-proxy", "apache-cgi"]) {
	test(`${adapter} builds an HTML-only webroot`, async t => {
		const project = fixture(t, { adapter });
		fs.writeFileSync(path.join(project, "index.html"), "<p>Existing site</p>");
		const site = await Webroot.requireOne(project);
		await build(site);
		assert(fs.statSync(site.dist).isDirectory());
		assert(!fs.existsSync(path.join(site.dist, "index.html")));
		const rules = fs.readFileSync(path.join(project, ".htaccess"), "utf8");
		assert.match(rules, /BEGIN ASTRALHP/);
		assert.doesNotMatch(rules, /ProxyPreserveHost|ExecCGI/);
	});
}

test("renders Markdown and MDX routes with inherited, per-webroot, and explicit page layouts", async t => {
	const project = fixture(t, {
		markdownLayout: "Article.astro",
		excludePages: ["legacy/", "draft.md"],
		webroot: ["www", { webroot: "docs", markdownLayout: "docs/Guide.astro", adapter: "node", prerender: false }],
	});
	for (const root of ["www", "docs"]) fs.mkdirSync(path.join(project, root, "posts"), { recursive: true });
	for (const [file, tag] of [["Article.astro", "article"], ["docs/Guide.astro", "main"], ["Other.astro", "aside"]]) {
		fs.writeFileSync(path.join(project, file), `<${tag} data-title={Astro.props.frontmatter.title}><slot /></${tag}>`);
	}
	fs.mkdirSync(path.join(project, "www/legacy"));
	fs.writeFileSync(path.join(project, "www/legacy/old.md"), "# Legacy");
	fs.writeFileSync(path.join(project, "www/draft.md"), "# Draft");
	const page = "---\ntitle: Welcome\n---\n# Hello";
	fs.writeFileSync(path.join(project, "www/index.md"), page);
	fs.writeFileSync(
		path.join(project, "www/inferred.md"),
		"---\nlayout: ../Other.astro\n---\n```md\n# Code sample\n```\n\n## The **first** [heading](/)\n\n# Later",
	);
	fs.writeFileSync(path.join(project, "www/brief.md"), "**Short post**");
	fs.writeFileSync(path.join(project, "docs/posts/index.md"), page);
	fs.writeFileSync(path.join(project, "docs/posts/[slug].md"), "# Dynamic post");
	fs.writeFileSync(
		path.join(project, "www/posts/news.md"), "---\nlayout: ../../Other.astro\ntitle: News\n---\n**Update**",
	);
	fs.writeFileSync(path.join(project, "www/plain.astro"), "<p>Plain Astro</p>");
	fs.writeFileSync(path.join(project, "Callout.astro"), "<blockquote><slot /></blockquote>");
	const mdx = `import Callout from '../../Callout.astro';

<section class="whatever">

## Getting started

Write a paragraph with **emphasis**.

<Callout>Bring your *favorite* editor.</Callout>

</section>`;
	for (const root of ["www", "docs"]) {
		fs.writeFileSync(path.join(project, root, "posts/guide.mdx"), mdx);
	}
	fs.writeFileSync(path.join(project, "www/override.mdx"), "---\nlayout: ../Other.astro\ntitle: Override\n---\n# Hi");
	const [www, docs] = await Webroot.requireAll(project);
	for (const site of [www, docs]) await build(site);
	for (const site of [www, docs]) assert(!fs.existsSync(path.join(site.astroCache, "markdown")));
	assert(!fs.existsSync(path.join(www.dist, "legacy")));
	assert(!fs.existsSync(path.join(www.dist, "draft.html")));
	const html = (site, name) => fs.readFileSync(path.join(site.dist, name), "utf8");
	assert.match(html(www, "index.html"), /<article data-title="Welcome">\s*<h1[^>]*>Hello<\/h1>/);
	assert.match(html(www, "inferred.html"), /<aside data-title="The first heading">/);
	assert.match(html(www, "brief.html"), /<article>[\s\S]*<strong>Short post<\/strong>/);
	assert.match(html(www, "posts/news.html"), /<aside data-title="News">[\s\S]*<strong>Update<\/strong>/);
	assert.doesNotMatch(html(www, "plain.html"), /<article/);
	function checkMdx(content, layoutTag) {
		assert.match(content, new RegExp(`<${layoutTag} data-title="Getting started">\\s*<section class="whatever"`));
		assert.match(content, /<h2[^>]*>Getting started<\/h2>/);
		assert.match(content, /<strong>emphasis<\/strong>/);
		assert.match(content, /<blockquote[^>]*>Bring your <em>favorite<\/em> editor\.<\/blockquote>/);
	}
	checkMdx(html(www, "posts/guide.html"), "article");
	assert.match(html(www, "override.html"), /<aside data-title="Override">/);
	assert.equal(docs.lookup("/posts").kind, "miss");
	assert.equal(www.lookup("/draft.md").kind, "file");
	assert.equal(docs.lookup("/posts/guide.mdx").kind, "miss");
	const port = await freePort();
	for (const launch of [dev, start]) {
		const server = await launch(docs, { port });
		try {
			const raw = await fetch(`http://localhost:${port}/posts/index.md`);
			assert.equal(raw.status, 200);
			assert.match(raw.headers.get("content-type"), /^text\/markdown\b/);
			assert.equal(await raw.text(), page);
			const response = await fetch(`http://localhost:${port}/posts`);
			assert.equal(response.status, 200);
			assert.match(await response.text(), /<main data-title="Welcome"/);
			const guide = await fetch(`http://localhost:${port}/posts/guide`);
			assert.equal(guide.status, 200);
			checkMdx(await guide.text(), "main");
			const post = await fetch(`http://localhost:${port}/posts/example`);
			assert.equal(post.status, 200);
			assert.match(await post.text(), /<main data-title="Dynamic post">[\s\S]*>Dynamic post<\/h1>/);
		} finally {
			await server.close();
		}
	}
});

test("opens external Markdown and MDX links in a new tab when enabled", async t => {
	const project = fixture(t, { webroot: ["default", { webroot: "enabled", markdownAddTargetBlank: true }] });
	const source = `## Main rules

[Site](https://example.org) [Network](//example.org/docs)
[Local](/docs) [Fragment](#main-rules) [Email](mailto:team@example.org)`;
	for (const site of await Webroot.requireAll(project)) {
		fs.mkdirSync(site.config.webroot);
		for (const extension of ["md", "mdx"]) {
			fs.writeFileSync(path.join(site.config.webroot, extension + "." + extension), source);
		}
		await build(site);
		for (const file of ["md.html", "mdx.html"]) {
			const html = fs.readFileSync(path.join(site.dist, file), "utf8");
			assert.match(html, /<h2 id="main-rules">/);
			for (
				const href of ["https://example.org", "//example.org/docs", "/docs", "#main-rules", "mailto:team@example.org"]
			) {
				const link = html.match(/<a [^>]+>/g).find(tag => tag.includes(`href="${href}"`));
				assert.ok(link, href);
				const newTab = site.config.markdownAddTargetBlank && href.includes("//");
				assert.equal(link.includes('target="_blank"'), newTab);
				assert.equal(link.includes('rel="noopener"'), newTab);
			}
		}
	}
});

test("workers accepts a positive integer or auto for the whole project", async t => {
	for (const workers of [0, -1, 1.5, "2", "max", null, Infinity]) {
		assert.throws(() => validateConfig({ workers }, "config"), /workers must be a positive integer/);
	}
	assert.throws(() => validateConfig({ webroot: [{ webroot: "www", workers: 2 }] }, "config"), /project level/);
	const project = fixture(t, { workers: 2, webroot: ["www", { webroot: "admin" }] });
	const sites = await Webroot.requireAll(project);
	assert.deepEqual(sites.map(site => site.config.workers), [2, 2]);
	const single = new Webroot({ webroot: project });
	assert.equal(single.config.workers, 1);
});

test("rejects malformed multi-webroot configurations", () => {
	for (const value of [null, 42, "", {}, [], [""], [null], [42], [{}], [{ webroot: "" }], [["www"]]]) {
		assert.throws(() => validateConfig({ webroot: value }, "config"), /webroot/);
	}
	assert.throws(() => validateConfig({ webroot: [{ webroot: ["other"] }] }, "config"), /non-empty webroot/);
	for (const entry of [
		{ adapter: "unknown" }, { port: -1 }, { runtimePath: "bun" }, { prerender: "false" }, { typo: true },
		{ markdownLayout: "" }, { markdownLayout: 42 }, { markdownAddTargetBlank: "true" }, { serveSourceFiles: "false" },
		{ excludePages: "legacy" }, { excludePages: [42] }, { excludePages: ["/absolute"] },
	]) {
		assert.throws(() => validateConfig({ webroot: [{ webroot: "www", ...entry }] }, "config"));
	}
	assert.throws(() => new Webroot({ webroot: ["www"] }, "/tmp/astralhp.mts"), /represents one directory/);
});

test("rejects duplicate webroots within an array and across configs", async t => {
	const project = fixture(t, { webroot: ["www", "./www/"] });
	await assert.rejects(Webroot.search(project), /configured more than once/);
	fs.rmSync(path.join(project, "astralhp.mts"));
	for (const sibling of ["first", "second"]) {
		fs.mkdirSync(path.join(project, sibling));
		fs.writeFileSync(path.join(project, sibling, "astralhp.mts"), 'export const config = { webroot: "../www" };');
	}
	await assert.rejects(Webroot.search(project), /configured by both/);
});

test("trustedProxies accepts only IPs, CIDRs, and the Cloudflare preset", () => {
	for (const value of [
		"cloudflare", null, [true], [""], ["proxy.example"], ["::/129"], ["192.0.2.1/33"],
		["192.0.2.1/"], ["192.0.2.1/8/0"], ["192.0.2.1/-1"], ["::1%eth0"],
	]) {
		assert.throws(() => validateConfig({ trustedProxies: value }, "config"), /trustedProxies/);
	}
	const chain = "203.0.113.5, 192.0.2.1, 104.22.72.97";
	assert.equal(new TrustedProxies([]).clientAddress(chain), "104.22.72.97");
	assert.equal(new TrustedProxies(["cloudflare"]).clientAddress(chain), "192.0.2.1");
	const trusted = new TrustedProxies(["cloudflare", "192.0.2.1", "2001:db8::/48"]);
	assert.equal(trusted.clientAddress(chain), "203.0.113.5");
	assert.equal(trusted.clientAddress("203.0.113.5, 2606:4700::1, 2001:db8::2"), "203.0.113.5");
	assert.equal(trusted.clientAddress("203.0.113.5, 192.0.2.2"), "192.0.2.2");
	assert.equal(trusted.clientAddress("203.0.113.5, 104.28.0.1"), "104.28.0.1");
	assert.equal(trusted.clientAddress("203.0.113.5, unknown, 192.0.2.1"), "192.0.2.1");
	assert.equal(trusted.clientAddress("203.0.113.5, , 192.0.2.1"), "192.0.2.1");
});

test("Apache proxy preserves the public URL for dynamic pages and form origin checks", async t => {
	const project = fixture(t, {
		webroot: ".",
		adapter: "apache-proxy",
		prerender: false,
		trustedProxies: ["cloudflare", "192.0.2.0/24"],
	});
	fs.writeFileSync(
		path.join(project, "form.astro"), `---
const value = Astro.request.method === "POST" ? (await Astro.request.formData()).get("value") : null;
return Response.json({ url: Astro.url.href, request: Astro.request.url, address: Astro.clientAddress, value });
---`,
	);
	const site = await Webroot.requireOne(project);
	await build(site);
	assert.doesNotMatch(fs.readFileSync(path.join(project, ".htaccess"), "utf8"), /unset X-Forwarded-For/);
	const port = await freePort();
	const worker = await start(site, { port });
	t.after(() => worker.close());
	const pathname = "/form?message=a%2Fb";
	const backend = `http://127.0.0.1:${port}${pathname}`;
	const origin = "https://public.example:8443";
	const forwarded = {
		"X-Forwarded-Host": "public.example:8443",
		"X-Forwarded-Port": "9000", // The public port comes from X-Forwarded-Host.
		"X-Forwarded-Proto": "https",
		"X-Forwarded-For": "192.0.2.10",
	};
	const headers = { ...forwarded, "X-AstralHP-Document-Root": site.config.webroot };
	const post = origin => fetch(backend, {
		method: "POST",
		headers: { ...headers, Origin: origin },
		body: new URLSearchParams({ value: "hello" }),
	});
	const good = await post(origin);
	assert.equal(good.status, 200);
	assert.deepEqual(await good.json(), {
		url: origin + pathname,
		request: origin + pathname,
		address: "192.0.2.10",
		value: "hello",
	});
	assert.equal((await post("https://elsewhere.example")).status, 403);
	const alias = await fetch(backend, { headers: { ...headers, "X-Forwarded-Host": "alias.example" } });
	assert.equal((await alias.json()).url, "https://alias.example" + pathname);
	for (const [header, address] of [
		["192.0.2.10, 2001:db8::2", "2001:db8::2"],
		["198.51.100.1, 203.0.113.5, 104.22.72.97, 192.0.2.10", "203.0.113.5"],
		["unknown", "127.0.0.1"],
	]) {
		const response = await fetch(backend, { headers: { ...headers, "X-Forwarded-For": header } });
		assert.equal((await response.json()).address, address);
	}
	const direct = await (await fetch(backend, { headers: forwarded })).json();
	assert.equal(direct.url, `http://localhost:${port}${pathname}`);
	assert.equal(direct.address, "127.0.0.1");
});

test("programmatic start serves all webroots in one child regardless of configured worker counts", async t => {
	const project = fixture(t, { adapter: "apache-proxy", workers: 2, webroot: ["first", { webroot: "second" }] });
	for (const name of ["first", "second"]) {
		fs.mkdirSync(path.join(project, name));
		fs.writeFileSync(
			path.join(project, name, "index.astro"), `---\nexport const prerender = true;\n---\n${name} static`,
		);
		fs.writeFileSync(
			path.join(project, name, "live.astro"),
			`---\nexport const prerender = false;\n---\n${name} dynamic {process.cwd()} pid={process.pid} parent={process.ppid}`,
		);
	}
	const listed = spawnSync(process.execPath, [cli], { cwd: project, encoding: "utf8" });
	assert.equal(listed.status, 0, listed.stderr);
	assert.equal(listed.stdout.trim(), "AstralHP webroots:\n  first\n  second");
	const ambiguous = spawnSync(process.execPath, [cli, "dev"], { cwd: project, encoding: "utf8" });
	assert.equal(ambiguous.status, 1);
	assert.match(ambiguous.stderr, /Found multiple AstralHP webroots; specify one/);
	const built = spawnSync(process.execPath, [cli, "build"], { cwd: project, encoding: "utf8" });
	assert.equal(built.status, 0, built.stderr);
	const sites = await Webroot.search(project);
	for (const site of sites) {
		assert(fs.statSync(path.join(site.astroCache, "types.d.ts")).isFile());
		assert(fs.statSync(path.join(site.dist, ".server/app.mjs")).isFile());
		assert.match(
			fs.readFileSync(path.join(site.dist, "index.html"), "utf8"),
			new RegExp(`${path.basename(site.config.webroot)} static`),
		);
	}
	const second = new Webroot({ ...sites[1].config, workers: "auto" });
	const worker = await start([sites[0], second], { port: 0, host: "127.0.0.1" });
	try {
		assert.equal(worker.urls.length, 1);
		const pids = new Set();
		for (const site of sites) {
			const response = await fetch(new URL("/live", worker.urls[0]), {
				headers: { "X-AstralHP-Document-Root": site.config.webroot, Connection: "close" },
			});
			assert.equal(response.status, 200);
			const html = await response.text();
			assert(html.includes(`${path.basename(site.config.webroot)} dynamic ${fs.realpathSync(project)}`));
			assert(html.includes(`parent=${process.pid}`));
			pids.add(html.match(/pid=(\d+)/)[1]);
		}
		assert.equal(pids.size, 1);
	} finally {
		await worker.close();
	}
});

test("selected webroots can run concurrent dev servers with separate Astro and Vite caches", async t => {
	const project = fixture(t, { webroot: ["first", "second"] });
	for (const name of ["first", "second"]) {
		fs.mkdirSync(path.join(project, name));
		fs.writeFileSync(path.join(project, name, "index.astro"), `${name} development`);
	}
	const sites = await Webroot.search(project);
	const workers = [];
	try {
		for (const site of sites) {
			const port = await freePort();
			workers.push({ worker: await dev(await Webroot.resolve(site.config.webroot), { port }), port, site });
		}
		for (const { port, site } of workers) {
			const response = await fetch(`http://localhost:${port}/`);
			assert.equal(response.status, 200);
			assert.match(await response.text(), new RegExp(`${path.basename(site.config.webroot)} development`));
			assert(fs.statSync(path.join(site.astroCache, "types.d.ts")).isFile());
			assert(fs.statSync(site.viteCache).isDirectory());
		}
	} finally {
		await Promise.all(workers.map(({ worker }) => worker.close()));
	}
});
