"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const test = require("node:test");
const { originalPositionFor, TraceMap } = require("@jridgewell/trace-mapping");
const { build, dev, Webroot } = require("astralhp");
const { assetReferences } = require("../dist/asset-references.js");
const { DevWebroot } = require("../dist/webroot.js");
const { AstralHPServer } = require("../dist/live-server.js");

function scriptURL(site, name) {
	const hash = createHash("sha256").update(fs.readFileSync(path.join(site.dist, `scripts/${name}.js`)))
		.digest("hex").slice(0, 16);
	return `/scripts/${name}.js?v=${hash}`;
}

function fixture(t, Site = Webroot) {
	const root = fs.mkdtempSync(path.resolve(__dirname, "../.astralhp-test-es3-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, "scripts"));
	fs.writeFileSync(path.join(root, "scripts/legacy.ts"), "const value: number = 1;");
	return new Site({ webroot: root, adapter: "node" });
}

test("collects imported ES3 tags, including aliases, namespaces, and conditional references", t => {
	const site = fixture(t);
	const source = `---
import { ES3 as Legacy } from "astralhp/components";
import * as Assets from "astralhp/components";
import ES3 from "./unrelated.astro";
---
😀<!-- <Legacy src="missing.ts" /> -->
<ES3 src={anything} />
{false && <Legacy src="../scripts/legacy.ts" defer />}
<Assets.ES3 src="/scripts/legacy.ts" />`;
	const result = assetReferences(site, path.join(site.config.webroot, "nested/page.astro"), source);
	assert.deepEqual(result.sources, [path.join(site.config.webroot, "scripts/legacy.ts")]);
	assert.deepEqual(result.assets.map(asset => asset.pathname), ["/scripts/legacy.ts", "/scripts/legacy.ts"]);
	const [legacy, namespaced] = result.assets;
	assert.equal(source.slice(legacy.start, legacy.end), '"../scripts/legacy.ts"');
	assert.equal(legacy.insert, source.lastIndexOf("<Legacy") + "<Legacy".length);
	assert.equal(source.slice(namespaced.start, namespaced.end), '"/scripts/legacy.ts"');
	assert.equal(namespaced.insert, source.indexOf("<Assets.ES3") + "<Assets.ES3".length);
});

test("rejects dynamic, missing, external, and escaping ES3 sources", t => {
	const site = fixture(t);
	const filename = path.join(site.config.webroot, "index.astro");
	const check = tag => assetReferences(site, filename, `---\nimport { ES3 } from "astralhp/components";\n---\n${tag}`);
	for (const tag of ["<ES3 src={name} />", "<ES3 {...props} />", '<ES3 src="/scripts/legacy.ts" src="other.ts" />']) {
		assert.throws(() => check(tag), /requires a literal src/);
	}
	assert.throws(() => check('<ES3 src="/scripts/legacy.ts" {...props} />'), /spreads to appear before src/);
	assert.doesNotThrow(() => check('<ES3 {...props} src="/scripts/legacy.ts" />'));
	for (
		const src of [
			"https://example.test/script.js",
			"//example.test/script.js",
			"/scripts/legacy.ts?x",
			"/scripts/legacy.ts#x",
		]
	) {
		assert.throws(() => check(`<ES3 src="${src}" />`), /local path/);
	}
	assert.throws(() => check('<ES3 src="missing.ts" />'), /does not exist/);
	assert.throws(() => check('<ES3 src="../outside.ts" />'), /inside the webroot/);
});

test("builds only ES3 references from prerendered pages and dynamic shared components", async t => {
	const site = fixture(t);
	fs.mkdirSync(path.join(site.config.webroot, ".components"));
	fs.writeFileSync(path.join(site.config.webroot, "scripts/unused.ts"), "THIS IS NOT VALID TYPESCRIPT");
	fs.writeFileSync(path.join(site.config.webroot, "scripts/static.ts"), "const prerendered: number = 2;");
	fs.writeFileSync(path.join(site.config.webroot, "scripts/conditional.ts"), "const conditional: number = 3;");
	fs.writeFileSync(
		path.join(site.config.webroot, ".components/Shared.astro"),
		`---
import { ES3 } from "astralhp/components";
---
<ES3 src="../scripts/legacy.ts" defer data-test="shared" />`,
	);
	fs.writeFileSync(
		path.join(site.config.webroot, "index.astro"),
		`---
import Shared from "./.components/Shared.astro";
import { ES3 } from "astralhp/components";
export const prerender = false;
---
<Shared />
{Astro.url.searchParams.has("legacy") && <ES3 src="/scripts/conditional.ts" />}`,
	);
	fs.writeFileSync(
		path.join(site.config.webroot, "about.astro"),
		`---
import { ES3 } from "astralhp/components";
export const prerender = true;
---
<ES3 src="scripts/static.ts" />`,
	);
	await build(site);
	for (const name of ["legacy", "static", "conditional"]) {
		assert(fs.existsSync(path.join(site.dist, `scripts/${name}.js`)));
	}
	assert(!fs.existsSync(path.join(site.dist, "scripts/unused.js")));
	assert(!fs.existsSync(path.join(site.dist, "index.html")));
	assert.match(
		fs.readFileSync(path.join(site.dist, "about.html"), "utf8"), /src="\/scripts\/static.js\?v=[a-f0-9]{16}"/,
	);
	const originalURL = scriptURL(site, "static");
	assert(fs.readFileSync(path.join(site.dist, "about.html"), "utf8").includes(`src="${originalURL}"`));
	// Dynamic pages use the compiled hash without requiring the TypeScript source.
	fs.rmSync(path.join(site.config.webroot, "scripts/legacy.ts"));
	const server = new AstralHPServer([site], { port: 0 });
	await server.listen();
	try {
		const base = `http://127.0.0.1:${server.server.address().port}`;
		const response = await fetch(`${base}/?legacy=1`);
		assert.equal(response.status, 200);
		const html = await response.text();
		assert.match(html, /src="\/scripts\/legacy.js\?v=[a-f0-9]{16}"/);
		assert.match(html, /data-test="shared"/);
		assert.match(html, /src="\/scripts\/conditional.js\?v=[a-f0-9]{16}"/);
		for (const name of ["legacy", "conditional"]) assert(html.includes(`src="${scriptURL(site, name)}"`));
	} finally {
		await server.close();
	}
	// Rebuilding after removing a reference must not retain its old output.
	fs.writeFileSync(path.join(site.config.webroot, "index.astro"), "No legacy scripts");
	fs.writeFileSync(path.join(site.config.webroot, "scripts/static.ts"), "const prerendered: number | string = 2;");
	await build(site);
	assert(!fs.existsSync(path.join(site.dist, "scripts/legacy.js")));
	assert(!fs.existsSync(path.join(site.dist, "scripts/conditional.js")));
	assert(fs.existsSync(path.join(site.dist, "scripts/static.js")));
	assert.equal(scriptURL(site, "static"), originalURL);
	assert(fs.readFileSync(path.join(site.dist, "about.html"), "utf8").includes(`src="${originalURL}"`));
	fs.writeFileSync(path.join(site.config.webroot, "scripts/static.ts"), "const prerendered: number = 3;");
	await build(site);
	assert.notEqual(scriptURL(site, "static"), originalURL);
	assert(fs.readFileSync(path.join(site.dist, "about.html"), "utf8").includes(`src="${scriptURL(site, "static")}"`));
});

test("ES3 bundles only explicitly marked direct imports, in order, with a combined source map", async t => {
	const site = fixture(t);
	const root = site.config.webroot;
	const scripts = path.join(root, "scripts");
	fs.writeFileSync(
		path.join(root, "index.astro"), `
<script es3 src="scripts/app.ts"></script>
<script es3 src="scripts/manifest.ts"></script>
<script es3>
import "./scripts/legacy"; // @bundle
const inline: number = value + 1;
</script>`,
	);
	fs.writeFileSync(
		path.join(scripts, "helper.js"), `import "./nested"; // @bundle
export const helper = () => value + 1;`,
	);
	const imports = `import { value } from "./legacy"; // @bundle
import "./global-only";
import "./also-global";
// @bundle
import "./block"; /* @bundle */
import {
	helper
} from "./helper.js"; // @bundle`;
	fs.writeFileSync(path.join(scripts, "manifest.ts"), imports);
	fs.writeFileSync(path.join(scripts, "app.ts"), imports + "\nconst answer: number = helper();");
	await build(site);
	const html = fs.readFileSync(path.join(site.dist, "index.html"), "utf8");
	assert.match(html, /var value=1;\s*[^<]*var inline=value\+1;/);
	assert.deepEqual(fs.readdirSync(path.join(site.dist, "scripts")).sort(), [
		"app.js", "app.js.map", "manifest.js", "manifest.js.map",
	]);
	for (const name of ["app", "manifest"]) {
		const file = path.join(site.dist, "scripts", name + ".js");
		const code = fs.readFileSync(file, "utf8");
		assert(html.includes(scriptURL(site, name)));
		assert.match(code, /var value=1;[\s\S]*var helper=function/);
		assert.equal(code.match(/sourceMappingURL=/g).length, 1);
		const map = JSON.parse(fs.readFileSync(file + ".map", "utf8"));
		const files = ["legacy.ts", "helper.js"];
		if (name === "app") files.push("app.ts");
		assert.equal(map.file, name + ".js");
		assert.deepEqual(map.sources.map(source => path.basename(source)), files);
		assert.deepEqual(map.sourcesContent, files.map(source => fs.readFileSync(path.join(scripts, source), "utf8")));
		if (name === "app") {
			const before = code.slice(0, code.indexOf("answer")).split("\n");
			const pos = originalPositionFor(new TraceMap(map), { line: before.length, column: before.at(-1).length });
			assert.equal(path.basename(pos.source), "app.ts");
			assert.equal(pos.line, imports.split("\n").length + 1);
		}
	}
});

test("a missing marked ES3 import fails the build", async t => {
	const site = fixture(t);
	fs.writeFileSync(path.join(site.config.webroot, "index.astro"), '<script es3 src="scripts/legacy.ts"></script>');
	fs.writeFileSync(path.join(site.config.webroot, "scripts/legacy.ts"), 'import "./missing"; // @bundle');
	await assert.rejects(build(site), /missing\.ts/);
});

async function until(check) {
	const deadline = Date.now() + 10000;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	assert.fail("Timed out waiting for development compilation");
}

test("development compiles and watches ES3 references without compiling unrelated TypeScript", async t => {
	const site = fixture(t, DevWebroot);
	const shared = fixture(t);
	const dependency = path.join(shared.config.webroot, "scripts/legacy.ts");
	const relative = path.relative(path.join(site.config.webroot, "scripts"), dependency);
	fs.writeFileSync(path.join(site.config.webroot, "unused.ts"), "THIS IS NOT VALID TYPESCRIPT");
	fs.writeFileSync(path.join(site.config.webroot, "scripts/plain.js"), "var plain = 1;");
	const production = path.join(site.caches, "dist/scripts");
	fs.mkdirSync(production, { recursive: true });
	fs.writeFileSync(path.join(production, "plain.js"), "var plain = 0;");
	const page = path.join(site.config.webroot, "index.astro");
	const inline = path.join(site.config.webroot, "scripts/inline.ts");
	fs.writeFileSync(inline, "const inline = 10;");
	fs.writeFileSync(
		page, `---
import { ES3 } from "astralhp/components";
---
<script es3>
import "./scripts/inline"; // @bundle
</script>
<ES3 src="scripts/legacy.ts" /><ES3 src="scripts/plain.js" />`,
	);
	const reservation = net.createServer();
	await new Promise(resolve => reservation.listen(0, "127.0.0.1", resolve));
	const port = reservation.address().port;
	await new Promise(resolve => reservation.close(resolve));
	const worker = await dev(site, { port });
	try {
		const base = `http://localhost:${port}`;
		const response = await fetch(base);
		assert.equal(response.status, 200);
		const html = await response.text();
		assert(html.includes(`src="${scriptURL(site, "legacy")}"`));
		assert.match(html, /var inline=10/);
		fs.writeFileSync(inline, "const inline = 11;");
		await until(async () => (await (await fetch(base)).text()).includes("var inline=11"));
		const plainHash = createHash("sha256").update("var plain = 1;").digest("hex").slice(0, 16);
		assert(html.includes(`src="/scripts/plain.js?v=${plainHash}"`));
		const originalURL = scriptURL(site, "legacy");
		const output = path.join(site.dist, "scripts/legacy.js");
		assert.match(fs.readFileSync(output, "utf8"), /var value=1/);
		assert(!fs.existsSync(path.join(site.dist, "unused.js")));
		fs.writeFileSync(path.join(site.config.webroot, "scripts/legacy.ts"), "const value: number = 42;");
		await until(() => /var value=42/.test(fs.readFileSync(output, "utf8")));
		await until(async () => (await (await fetch(base)).text()).includes(`src="${scriptURL(site, "legacy")}"`));
		assert.notEqual(scriptURL(site, "legacy"), originalURL);
		assert.match(await (await fetch(`${base}/scripts/legacy.js`)).text(), /var value=42/);
		fs.writeFileSync(path.join(site.config.webroot, "scripts/legacy.ts"), `import "${relative}"; // @bundle`);
		await until(() => /var value=1;/.test(fs.readFileSync(output, "utf8")));
		const bundledURL = scriptURL(site, "legacy");
		fs.writeFileSync(dependency, "const value: number = 99;");
		await until(() => /var value=99;/.test(fs.readFileSync(output, "utf8")));
		assert.notEqual(scriptURL(site, "legacy"), bundledURL);
		await until(async () => (await (await fetch(base)).text()).includes(`src="${scriptURL(site, "legacy")}"`));
		fs.writeFileSync(page, "No legacy scripts");
		await until(async () => (await (await fetch(base)).text()).includes("No legacy scripts") && !fs.existsSync(output));
	} finally {
		await worker.close();
	}
});
