/// <reference types="vite/client" />
import fs from "node:fs";
import { contentHash } from "./utils.js";
import { DevWebroot, Webroot } from "./webroot.js";

const hashes = new Map<string, { stat: fs.Stats; hash: string }>();

function fileHash(filename: string): string {
	const cached = hashes.get(filename);
	const stat = fs.statSync(filename);
	if (
		cached && cached.stat.mtimeMs === stat.mtimeMs && cached.stat.size === stat.size &&
		cached.stat.ctimeMs === stat.ctimeMs && cached.stat.ino === stat.ino
	) return cached.hash;

	// A deploy may replace the path between stat and open. Cache the metadata of the file we actually read.
	const fd = fs.openSync(filename, "r");
	try {
		const opened = fs.fstatSync(fd);
		const hash = contentHash(fs.readFileSync(fd));
		hashes.set(filename, { stat: opened, hash });
		return hash;
	} finally {
		fs.closeSync(fd);
	}
}

let site: Webroot | undefined;
export function assetWebroot(): Webroot {
	const Site = import.meta.env.MODE === "development" ? DevWebroot : Webroot;
	return site ??= new Site({
		webroot: import.meta.env.ASTRALHP_WEBROOT,
		urlPaths: import.meta.env.ASTRALHP_URL_PATHS,
	});
}

function cachebustFile(
	webroot: Webroot,
	source: string,
	base: URL,
	dist: boolean,
): string {
	if (source.includes("?") || source.includes("#")) {
		throw new Error(`Cachebusted assets must not contain a query or fragment: ${source}`);
	}
	if (!source || source.includes("\\")) throw new Error(`Invalid cachebusted asset URL: ${source}`);
	if (/^(?:https?:)?\/\//i.test(source)) {
		const filename = webroot.mappedAsset(source)?.filename;
		if (!filename) throw new Error(`No local file mapped for asset URL: ${source}`);
		return `${source}?v=${fileHash(filename)}`;
	}
	const resolved = new URL(source, base);
	if (resolved.origin !== base.origin || /^[a-z][a-z\d+.-]*:/i.test(source)) {
		throw new Error(`Cachebusted assets must use a local or mapped URL: ${source}`);
	}
	const lookup = webroot.lookup(resolved, { dist });
	if (lookup.kind !== "file") throw new Error(`Cachebusted asset does not exist in the webroot: ${source}`);
	return `${source}?v=${fileHash(lookup.filename)}`;
}

export function cachebust(webroot: Webroot, source: string, base: URL): string {
	return cachebustFile(webroot, source, base, false);
}

export function cachebustES3Script(webroot: Webroot, source: string, base: URL): string {
	return cachebustFile(webroot, source.replace(/\.tsx?$/i, ".js"), base, true);
}
