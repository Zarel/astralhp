"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");
const { build, dev, Webroot } = require("astralhp");
const { assetReferences } = require("../dist/asset-references.js");
const { AstralHPServer } = require("../dist/live-server.js");

function fixture(t) {
	const project = fs.mkdtempSync(path.resolve(__dirname, "../.astralhp-test-css-"));
	t.after(() => fs.rmSync(project, { recursive: true, force: true }));
	const root = path.join(project, "www");
	fs.mkdirSync(root);
	const configFile = path.join(project, "astralhp.mts");
	fs.writeFileSync(configFile, 'export const config = { webroot: "www", adapter: "node" };');
	for (const directory of ["styles", ".components", "nested", "images"]) fs.mkdirSync(path.join(root, directory));
	fs.writeFileSync(path.join(root, "styles/plain.css"), "/* keep this */ body { margin: 0; }\n");
	fs.writeFileSync(path.join(root, "styles/_tokens.scss"), "$color: #123456;");
	fs.writeFileSync(path.join(root, "styles/_theme.scss"), '@forward "tokens";');
	fs.writeFileSync(
		path.join(root, "styles/main.scss"),
		'@use "theme"; .panel { color: theme.$color; a { background: url("../images/icon.svg"); } }',
	);
	fs.writeFileSync(path.join(root, "styles/unused.scss"), "this is invalid SCSS {");
	fs.writeFileSync(path.join(root, "images/icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
	fs.writeFileSync(
		path.join(root, ".components/Styles.astro"),
		`---
import { CSS as Style } from "astralhp/components";
import * as Assets from "astralhp/components";
---
<Style src="../styles/main.scss" media="screen" />
<Assets.CSS src="../styles/plain.css" />`,
	);
	fs.writeFileSync(
		path.join(root, "index.astro"),
		`---
import Styles from "./.components/Styles.astro";
export const prerender = true;
---
<Styles />`,
	);
	fs.writeFileSync(
		path.join(root, "nested/[id].astro"),
		`---
import Styles from "../.components/Styles.astro";
export const prerender = false;
---
<Styles />`,
	);
	return new Webroot({ webroot: "www", adapter: "node" }, configFile);
}

function stylesheetURL(html) {
	const match = html.match(/href="(\/styles\/main.css\?v=[a-f0-9]+)"/);
	assert(match, html);
	return match[1];
}

test("CSS validates literal local sources with the same path rules as JS", t => {
	const site = fixture(t);
	const filename = path.join(site.config.webroot, "nested/page.astro");
	const frontmatter = '---\nimport { CSS } from "astralhp/components";\n---\n';
	const parse = tag => assetReferences(site, filename, frontmatter + tag, "CSS");
	const tag = '<CSS src="../styles/plain.css" />';
	const [relative] = parse(tag).assets;
	assert.equal(relative.pathname, "/styles/plain.css");
	assert.equal((frontmatter + tag).slice(relative.start, relative.end), '"../styles/plain.css"');
	assert.equal(relative.insert, frontmatter.length + "<CSS".length);
	assert.equal(
		parse('<CSS src="/styles/main.scss" />').assets[0].source, path.join(site.config.webroot, "styles/main.scss"),
	);
	assert.throws(() => parse("<CSS src={filename} />"), /literal src/);
	assert.throws(() => parse('<CSS src="../../outside.css" />'), /inside the webroot/);
	assert.throws(() => parse('<CSS src="/missing.scss" />'), /does not exist/);
	assert.throws(() => parse('<CSS src="https://example.test/style.css" />'), /local path/);
	fs.symlinkSync(__filename, path.join(site.config.webroot, "styles/escape.css"));
	assert.throws(() => parse('<CSS src="/styles/escape.css" />'), /inside the webroot/);
});

test("CSS keeps plain files intact and compiles SCSS for prerendered and dynamic pages", async t => {
	const site = fixture(t);
	const plain = fs.readFileSync(path.join(site.config.webroot, "styles/plain.css"), "utf8");
	await build(site);
	let html = fs.readFileSync(path.join(site.dist, "index.html"), "utf8");
	const before = stylesheetURL(html);
	assert.match(html, /media="screen"/);
	assert.match(html, /href="\/styles\/plain.css\?v=[a-f0-9]{16}"/);
	assert(!fs.existsSync(path.join(site.dist, "styles/plain.css")));
	assert(!fs.existsSync(path.join(site.dist, "styles/unused.css")));
	const css = fs.readFileSync(path.join(site.dist, "styles/main.css"), "utf8");
	assert.match(css, /color:#123456/);
	assert.match(css, /\.panel a/);
	assert.match(css, /\.\.\/images\/icon.svg/);
	assert(fs.existsSync(path.join(site.dist, "styles/main.css.map")));
	// A source-only comment changes the map, but not the served stylesheet.
	fs.appendFileSync(path.join(site.config.webroot, "styles/_tokens.scss"), "\n// No output change\n");
	await build(site);
	assert.equal(stylesheetURL(fs.readFileSync(path.join(site.dist, "index.html"), "utf8")), before);
	fs.writeFileSync(path.join(site.config.webroot, "styles/_tokens.scss"), "$color: #654321;");
	await build(site);
	html = fs.readFileSync(path.join(site.dist, "index.html"), "utf8");
	assert.notEqual(stylesheetURL(html), before);
	fs.rmSync(path.join(site.config.webroot, "styles/main.scss"));
	const server = new AstralHPServer([site], { port: 0 });
	await server.listen();
	try {
		const base = `http://127.0.0.1:${server.server.address().port}`;
		const response = await fetch(`${base}/nested/anything`);
		assert.equal(response.status, 200);
		assert.equal(stylesheetURL(await response.text()), stylesheetURL(html));
		assert.match(await (await fetch(`${base}${stylesheetURL(html)}`)).text(), /color:#654321/);
		assert.equal(await (await fetch(`${base}/styles/plain.css`)).text(), plain);
	} finally {
		await server.close();
	}
});

test("cachebust-only scripts and plain styles resolve mapped URLs and track changes on live pages", async t => {
	const original = fixture(t);
	const directory = path.join(original.projectDir, "assets");
	fs.mkdirSync(directory);
	const urlPaths = { "//assets.test/": "unused", "//assets.test/shared/": "assets" };
	const site = new Webroot({ ...original.config, urlPaths }, original.configFile);
	const script = path.join(directory, "app.js");
	const css = path.join(directory, "site.css");
	fs.writeFileSync(script, "var app = 1;");
	fs.writeFileSync(css, "body {}");
	const tags = `
<script cachebust-only defer nomodule src="//assets.test/shared/app.js"></script>
<style src="https://assets.test/shared/site.css" media="print"></style>
<script cachebust-only src="../app.js"></script>`;
	fs.writeFileSync(path.join(site.config.webroot, "app.js"), "var local = true;");
	fs.writeFileSync(path.join(site.config.webroot, "nested/assets.astro"), tags);
	fs.writeFileSync(
		path.join(site.config.webroot, "nested/live.astro"), "---\nexport const prerender = false;\n---\n" + tags,
	);
	await build(site);
	const html = fs.readFileSync(path.join(site.dist, "nested/assets.html"), "utf8");
	assert.match(html, /<script defer nomodule src="\/\/assets\.test\/shared\/app\.js\?v=[a-f0-9]{16}"><\/script>/);
	assert.match(html, /href="https:\/\/assets\.test\/shared\/site\.css\?v=[a-f0-9]{16}"/);
	assert.match(html, /src="\/app\.js\?v=[a-f0-9]{16}"/);
	const server = new AstralHPServer([site], { port: 0 });
	await server.listen();
	t.after(() => server.close());
	const url = `http://127.0.0.1:${server.server.address().port}/nested/live`;
	const live = await (await fetch(url)).text();
	for (const asset of html.matchAll(/(?:src|href)="([^"]+\?v=[a-f0-9]+)"/g)) assert(live.includes(asset[1]));
	fs.writeFileSync(script, "var app = 2;");
	fs.writeFileSync(css, "body { color: navy; }");
	const changed = await (await fetch(url)).text();
	for (const asset of ["app.js", "site.css"]) {
		const pattern = new RegExp("shared/" + asset + "[?]v=([a-f0-9]+)");
		assert.notEqual(changed.match(pattern)[1], live.match(pattern)[1]);
	}
});

test("native style sources render the same CSS as the component", async t => {
	const site = fixture(t);
	const root = site.config.webroot;
	fs.writeFileSync(
		path.join(root, "index.astro"), `---
import { CSS } from "astralhp/components";
---
<div id="component">
<CSS src="/styles/main.scss" media="print" />
<CSS src="styles/plain.css" inline />
</div>
<div id="native">
<style src="/styles/main.scss" media="print"></style>
<style src="styles/plain.css" inline></style>
</div>
<style is:inline>.ordinary { color: blue; }</style>`,
	);
	await build(site);
	const html = fs.readFileSync(path.join(site.dist, "index.html"), "utf8");
	const contents = id => html.match(new RegExp('<div id="' + id + '">([\\s\\S]*?)</div>'))[1];
	assert.equal(contents("native"), contents("component"));
	assert(stylesheetURL(contents("native")));
	assert.match(contents("native"), /<style>\/\* keep this \*\/ body \{ margin: 0; \}/);
	assert.match(html, /<style>\.ordinary \{ color: blue; \}<\/style>/);
});

test("CSS rejects two sources that would use the same compiled stylesheet URL", async t => {
	const site = fixture(t);
	fs.writeFileSync(path.join(site.config.webroot, "styles/main.css"), "body { color: red; }");
	fs.writeFileSync(
		path.join(site.config.webroot, "index.astro"),
		`---
import { CSS } from "astralhp/components";
---
<CSS src="/styles/main.css" /><CSS src="/styles/main.scss" />`,
	);
	await assert.rejects(build(site), /Asset output collision/);
});

test("CSS inline embeds plain CSS and SCSS with asset-relative URLs on static and dynamic pages", async t => {
	const site = fixture(t);
	fs.appendFileSync(
		path.join(site.config.webroot, "styles/plain.css"),
		`
@import "./other.css";
.icon { --image: url('../images/icon.svg'); background: image-set("../images/icon.svg" 1x); }
.text::after { content: "</StYlE><script>bad()</script>"; }
`,
	);
	fs.writeFileSync(
		path.join(site.config.webroot, ".components/Styles.astro"),
		`---
import { CSS } from "astralhp/components";
const attributes = { inline: true, "data-plain": "yes" };
---
<CSS src="../styles/main.scss" inline media="screen" />
<CSS {...attributes} src="../styles/plain.css" />
<CSS src="../styles/plain.css" inline={false} data-external="yes" />`,
	);
	await build(site);
	const check = html => {
		assert.match(html, /<style[^>]*media="screen"[^>]*>/);
		assert.match(html, /<style[^>]*data-plain="yes"[^>]*>/);
		assert.match(html, /color:#123456/);
		assert.match(html, /url\(["']?\/images\/icon.svg/);
		assert.match(html, /@import "\/styles\/other.css"/);
		assert.match(html, /image-set\("\/images\/icon.svg"/);
		assert.doesNotMatch(html, /sourceMappingURL|\sinline(?:=|\s|>)/i);
		assert.match(html, /\\3c \/StYlE>/);
		assert.equal((html.match(/<style\b/g) ?? []).length, 2);
		assert.equal((html.match(/<\/style>/gi) ?? []).length, 2);
		assert.equal((html.match(/<link\b/g) ?? []).length, 1);
		assert.match(html, /data-external="yes"/);
	};
	check(fs.readFileSync(path.join(site.dist, "index.html"), "utf8"));
	// Inline content must be part of the server build, not read from source per request.
	fs.rmSync(path.join(site.config.webroot, "styles"), { recursive: true });
	const server = new AstralHPServer([site], { port: 0 });
	await server.listen();
	try {
		const response = await fetch(`http://127.0.0.1:${server.server.address().port}/nested/test`);
		assert.equal(response.status, 200);
		check(await response.text());
	} finally {
		await server.close();
	}
});

test("CSS development refreshes inline plain CSS and SCSS dependencies", async t => {
	const site = fixture(t);
	const filename = path.join(site.config.webroot, ".components/Styles.astro");
	fs.writeFileSync(
		filename, `<style inline src="../styles/main.scss"></style>
<style inline src="../styles/plain.css"></style>`,
	);
	const reservation = net.createServer();
	await new Promise(resolve => reservation.listen(0, "127.0.0.1", resolve));
	const port = reservation.address().port;
	await new Promise(resolve => reservation.close(resolve));
	const worker = await dev(site, { port });
	try {
		const url = `http://localhost:${port}/nested/test`;
		const before = await (await fetch(url)).text();
		assert.match(before, /color:#123456/);
		assert.match(before, /margin: 0/);
		fs.writeFileSync(path.join(site.config.webroot, "styles/plain.css"), "body { margin: 9px; }");
		fs.writeFileSync(path.join(site.config.webroot, "styles/_tokens.scss"), "$color: #654321;");
		let after = before;
		const deadline = Date.now() + 15000;
		while ((!after.includes("margin: 9px") || !after.includes("color:#654321")) && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 100));
			after = await (await fetch(url)).text();
		}
		assert.match(after, /margin: 9px/);
		assert.match(after, /color:#654321/);
	} finally {
		await worker.close();
	}
});

test("CSS development rebuilds SCSS when a forwarded partial changes", async t => {
	const site = fixture(t);
	const reservation = net.createServer();
	await new Promise(resolve => reservation.listen(0, "127.0.0.1", resolve));
	const port = reservation.address().port;
	await new Promise(resolve => reservation.close(resolve));
	const worker = await dev(site, { port });
	try {
		const base = `http://localhost:${port}`;
		const response = await fetch(`${base}/nested/test`);
		assert.equal(response.status, 200);
		const before = stylesheetURL(await response.text());
		assert.match(await (await fetch(`${base}${before}`)).text(), /color:#123456/);
		fs.writeFileSync(path.join(site.config.webroot, "styles/_tokens.scss"), "$color: #654321;");
		let after = before;
		const deadline = Date.now() + 15000;
		while (after === before && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 100));
			after = stylesheetURL(await (await fetch(`${base}/nested/test`)).text());
		}
		assert.notEqual(after, before);
		assert.match(await (await fetch(`${base}${after}`)).text(), /color:#654321/);
	} finally {
		await worker.close();
	}
});
