import * as babel from "@babel/core";
import { encodedMap, FlattenMap, type Section } from "@jridgewell/trace-mapping";
import fs from "node:fs";
import path from "node:path";
import { isPathInside, relativePosixPath } from "./utils.js";

const ASTRALHP_ROOT = path.resolve(import.meta.dirname, "..");

const ES3_BABEL_OPTIONS: babel.TransformOptions = {
	cwd: ASTRALHP_ROOT,
	babelrc: false,
	configFile: false,
	plugins: [
		// TypeScript + JSX
		["@babel/plugin-transform-typescript", { isTSX: true, allowDeclareFields: true }],
		["@babel/plugin-transform-react-jsx", { pragma: "preact.h", pragmaFrag: "preact.Fragment", useBuiltIns: true }],
		["@babel/plugin-transform-class-properties", { loose: true }],

		// ESNext
		"remove-import-export",
		"@babel/plugin-transform-logical-assignment-operators",
		["@babel/plugin-transform-nullish-coalescing-operator", { loose: true }],
		["@babel/plugin-transform-optional-chaining", { loose: true }],
		["@babel/plugin-transform-object-rest-spread", { loose: true, useBuiltIns: true }],
		"@babel/plugin-transform-optional-catch-binding",
		"@babel/plugin-transform-exponentiation-operator",

		// ES6
		"@babel/plugin-transform-arrow-functions",
		["@babel/plugin-transform-block-scoping", { throwIfClosureRequired: true }],
		["@babel/plugin-transform-classes", { loose: true }],
		["@babel/plugin-transform-computed-properties", { loose: true }],
		["@babel/plugin-transform-destructuring", { loose: true, useBuiltIns: true }],
		["@babel/plugin-transform-for-of", { assumeArray: true }],
		"@babel/plugin-transform-literals",
		"@babel/plugin-transform-parameters",
		"@babel/plugin-transform-shorthand-properties",
		["@babel/plugin-transform-spread", { loose: true }],
		["@babel/plugin-transform-template-literals", { loose: true }],

		// ES3
		"@babel/plugin-transform-member-expression-literals",
		"@babel/plugin-transform-property-literals",

		"@babel/plugin-transform-strict-mode",
	],
	compact: true,
	comments: false,
	retainLines: true,
};

export function isES3Source(filename: string): boolean {
	return (
		(filename.endsWith(".ts") || filename.endsWith(".tsx")) &&
		!filename.endsWith(".d.ts")
	);
}

export function es3OutputPath(
	webroot: string,
	distRoot: string,
	source: string,
): string {
	const relative = path.relative(webroot, source);
	if (!isPathInside(webroot, source) || !isES3Source(relative)) {
		throw new Error(`Not a TypeScript source in the webroot: ${source}`);
	}
	return path.join(distRoot, relative.replace(/\.tsx?$/, ".js"));
}

function sourceMapComment(filename: string): string {
	return `\n//# sourceMappingURL=${path.basename(filename)}.map`;
}

export interface CompiledES3Script {
	code: string;
	map?: string;
}

export function writeCompiledES3Script(
	source: string,
	output: string,
	result: CompiledES3Script,
): void {
	fs.mkdirSync(path.dirname(output), { recursive: true });

	if (result.map) {
		fs.writeFileSync(`${output}.map`, result.map);
	} else {
		fs.rmSync(`${output}.map`, { force: true });
	}

	fs.writeFileSync(output, result.code);
	fs.chmodSync(output, fs.statSync(source).mode);
}

/** Only direct imports marked on their closing line contribute code. */
function bundleInputs(filename: string, code: string): string[] {
	if (!code.includes("@bundle")) return [filename];
	const ast = babel.parseSync(code, { ...ES3_BABEL_OPTIONS, filename });
	if (!ast) return [filename];

	const inputs: string[] = [];
	for (const node of ast.program.body) {
		if (node.type !== "ImportDeclaration") continue;
		const comment = node.trailingComments?.[0];
		if (comment?.type !== "CommentLine" || comment.value.trim() !== "@bundle") continue;
		if (comment.loc?.start.line !== node.loc?.end.line) continue;
		const file = path.join(path.dirname(filename), node.source.value);
		inputs.push(path.extname(file) ? file : file + ".ts");
	}
	// An import-only manifest needs no code or source map of its own.
	if (!inputs.length || ast.program.body.some(node => node.type !== "ImportDeclaration")) inputs.push(filename);
	return inputs;
}

export async function compileES3(
	filename: string,
	code: string,
	watchDependencies: (dependencies: string[]) => void,
	output?: string,
): Promise<CompiledES3Script> {
	const inputs = bundleInputs(filename, code);
	// Register even missing or invalid inputs so a later edit can repair the bundle.
	watchDependencies(inputs.filter(input => input !== filename));
	const parts: string[] = [];
	const sections: Section[] = [];
	let line = 0;
	for (const input of inputs) {
		const source = input === filename ? code : fs.readFileSync(input, "utf8");
		const result = await babel.transformAsync(source, {
			...ES3_BABEL_OPTIONS,
			filename: input,
			sourceMaps: !!output,
			sourceFileName: output && relativePosixPath(path.dirname(output), input),
		});
		if (typeof result?.code !== "string") throw new Error(`No compiled script produced for ${input}`);
		parts.push(result.code);
		if (result.map) {
			sections.push({ offset: { line, column: 0 }, map: result.map as Section["map"] });
		}
		if (output && inputs.length > 1) line += result.code.split("\n").length;
	}
	const compiled = parts.join("\n");
	if (!output || !sections.length) return { code: compiled };
	const map = sections.length === 1 ? sections[0]!.map : encodedMap(new FlattenMap({ version: 3, sections }));
	map.file = path.basename(output);
	return { code: compiled + sourceMapComment(output), map: JSON.stringify(map) };
}
