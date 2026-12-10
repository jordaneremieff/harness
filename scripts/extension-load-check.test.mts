import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkExtensionLoad } from "./extension-load-check.mts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const schemaMaps = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];
const schemaLists = ["allOf", "anyOf", "oneOf", "prefixItems"];
const schemaChildren = [
	"items",
	"additionalItems",
	"additionalProperties",
	"unevaluatedProperties",
	"unevaluatedItems",
	"contains",
	"propertyNames",
	"not",
	"if",
	"then",
	"else",
	"contentSchema",
];

function schemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Inspect schema positions only. Annotation data and user property names are not schema keywords.
// Local definitions are visited directly, including referenced and unused definitions; no references are fetched.
function schemaEntries(schema: Record<string, unknown>, path: string): Array<[unknown, string]> {
	const entries: Array<[unknown, string]> = [];
	for (const keyword of schemaMaps) {
		const map = schema[keyword];
		if (!schemaObject(map)) continue;
		for (const [key, child] of Object.entries(map)) {
			entries.push([child, `${path}[${JSON.stringify(keyword)}][${JSON.stringify(key)}]`]);
		}
	}
	for (const keyword of schemaLists) {
		const list = schema[keyword];
		if (!Array.isArray(list)) continue;
		for (const [index, child] of list.entries()) {
			entries.push([child, `${path}[${JSON.stringify(keyword)}][${index}]`]);
		}
	}
	for (const keyword of schemaChildren) entries.push([schema[keyword], `${path}[${JSON.stringify(keyword)}]`]);
	return entries;
}

function visitTupleSchema(name: string, schema: unknown, path: string, issues: string[]): void {
	if (!schemaObject(schema)) return;
	for (const keyword of ["additionalItems", "prefixItems"]) {
		if (Object.hasOwn(schema, keyword)) issues.push(`${name} ${path}[${JSON.stringify(keyword)}]: tuple keyword`);
	}
	if (Array.isArray(schema.items)) issues.push(`${name} ${path}["items"]: array-valued items`);
	for (const [child, childPath] of schemaEntries(schema, path)) visitTupleSchema(name, child, childPath, issues);
}

function tupleSchemaIssues(name: string, parameters: unknown): string[] {
	const issues: string[] = [];
	visitTupleSchema(name, JSON.parse(JSON.stringify(parameters)), "$", issues);
	return issues;
}

function visitPortableSchema(name: string, schema: unknown, path: string, issues: string[]): void {
	if (!schemaObject(schema)) return;
	if (Object.hasOwn(schema, "const"))
		issues.push(`${name} ${path}["const"]: bare const breaks providers that drop const (use typed enum or boolean)`);
	if (Object.hasOwn(schema, "enum") && typeof schema.type !== "string")
		issues.push(`${name} ${path}["enum"]: untyped enum omits JSON Schema type`);
	for (const [child, childPath] of schemaEntries(schema, path)) visitPortableSchema(name, child, childPath, issues);
}

function portableSchemaIssues(name: string, parameters: unknown): string[] {
	const issues: string[] = [];
	visitPortableSchema(name, JSON.parse(JSON.stringify(parameters)), "$", issues);
	return issues;
}

test("loads exactly the requested entrypoints from isolated discovery directories", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-load-isolation-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	const extension = join(root, "requested.ts");
	await writeFile(extension, "export default function () {}\n");
	const outcome = await checkExtensionLoad([extension], { cwd, agentDir });
	assert.equal(outcome.status, "pass", JSON.stringify(outcome));
	assert.equal(outcome.loaded, 1);
	assert.equal(outcome.expected, 1);
	assert.deepEqual(outcome.failures, []);
	assert.deepEqual(outcome.missing, []);
});

test("the load CLI ignores ambient local and global extensions", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-load-ambient-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const work = join(root, "work");
	const home = join(root, "home");
	await mkdir(join(work, ".pi", "extensions"), { recursive: true });
	await mkdir(join(home, ".pi", "agent", "extensions"), { recursive: true });
	await writeFile(
		join(work, ".pi", "extensions", "local.ts"),
		"export default function () { throw new Error('ambient local extension'); }\n",
	);
	await writeFile(
		join(home, ".pi", "agent", "extensions", "global.ts"),
		"export default function () { throw new Error('ambient global extension'); }\n",
	);
	const extension = join(root, "requested.ts");
	await writeFile(extension, "export default function () {}\n");
	const script = fileURLToPath(new URL("./extension-load-check.mts", import.meta.url));
	const { stdout } = await promisify(execFile)(process.execPath, [script, extension], {
		cwd: work,
		env: { ...process.env, HOME: home, PI_AGENT_DIR: "" },
		timeout: 20_000,
	});
	assert.match(stdout, /Loaded 1 extension/);
});

test("the load CLI accepts one shared-channel listener per extension without a leak warning", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-load-listeners-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const extensions: string[] = [];
	for (let index = 0; index < 12; index++) {
		const extension = join(root, `listener-${index}.ts`);
		await writeFile(extension, "export default function (pi) { pi.events.on('shared:request', () => {}); }\n");
		extensions.push(extension);
	}
	const script = fileURLToPath(new URL("./extension-load-check.mts", import.meta.url));
	const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, ...extensions], {
		cwd: root,
		timeout: 20_000,
	});
	assert.match(stdout, /Loaded 12 extensions/);
	assert.doesNotMatch(stderr, /MaxListenersExceededWarning/);
});

test("the load CLI fails when a requested entrypoint is absent", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-load-missing-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const script = fileURLToPath(new URL("./extension-load-check.mts", import.meta.url));
	const missing = join(root, "absent.ts");
	await assert.rejects(
		promisify(execFile)(process.execPath, [script, missing], { cwd: root, timeout: 20_000 }),
		(error: unknown) => {
			const failure = error as { code: number; stderr: string };
			assert.equal(failure.code, 1);
			assert.match(failure.stderr, /did not load the requested extension entrypoint/);
			return true;
		},
	);
});

test("the load CLI reports factory and registration failures from Pi", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-loader-contract-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const script = fileURLToPath(new URL("./extension-load-check.mts", import.meta.url));
	const extension = join(root, "example.ts");
	const options = {
		cwd: root,
		env: { ...process.env, NODE_V8_COVERAGE: join(root, "coverage") },
		timeout: 20_000,
		maxBuffer: 100_000,
	};
	await writeFile(extension, "export default function (pi) { pi.on('session_start', () => {}); }\n");
	const loaded = await promisify(execFile)(process.execPath, [script, extension], options);
	assert.match(loaded.stdout, /Loaded 1 extension/);
	for (const [source, message] of [
		["export const value = 1;", /does not export a valid factory function/],
		["export default function () { throw new Error('factory refused'); }", /factory refused/],
		[
			"export default function (pi) { pi.registerTool({ name: 'invalid', parameters: null }); }",
			/must define an object parameter schema/,
		],
	] as const) {
		await writeFile(extension, source);
		await assert.rejects(promisify(execFile)(process.execPath, [script, extension], options), (error: unknown) => {
			const failure = error as { code: number; stderr: string };
			assert.equal(failure.code, 1);
			assert.match(failure.stderr, message);
			return true;
		});
	}
});

test("serialized package registrations and built-in schemas exclude tuple notation", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "package-tool-schemas-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	// Keep jiti's transformed modules out of the parent coverage merge: they share source URLs
	// with native imports but different line maps. The bounded child still performs the real load.
	const capture = `
		import assert from "node:assert/strict";
		import { dirname, join } from "node:path";
		import { fileURLToPath, pathToFileURL } from "node:url";
		const [repositoryRoot, root] = process.argv.slice(1);
		const entry = process.env.PI_POLICY_TEST_PI_ROOT
			? join(process.env.PI_POLICY_TEST_PI_ROOT, "dist/index.js")
			: fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		const { DefaultResourceLoader, SettingsManager } = await import(pathToFileURL(entry).href);
		const { createAllTools } = await import(pathToFileURL(join(dirname(entry), "core/tools/index.js")).href);
		const loader = new DefaultResourceLoader({
			cwd: root, agentDir: join(root, "agent"),
			settingsManager: SettingsManager.inMemory({
				packages: [{ source: repositoryRoot, skills: [], prompts: [], themes: [] }],
			}),
			noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		assert.deepEqual(errors, []);
		assert.ok(extensions.length > 0, "the package must load extensions");
		const metadata = ({ name, parameters }) => ({ name, parameters });
		const registered = extensions.flatMap(extension => [...extension.tools.values()].map(({ definition }) => metadata(definition)));
		assert.ok(registered.length > 0, "the package must register tools");
		const builtins = Object.values(createAllTools(root)).map(metadata);
		console.log(JSON.stringify({ extensions: extensions.map(extension => extension.path), registered, builtins }));
	`;
	const { stdout } = await promisify(execFile)(
		process.execPath,
		["--input-type=module", "-e", capture, repositoryRoot, root],
		{
			cwd: repositoryRoot,
			timeout: 60_000,
			maxBuffer: 2_000_000,
			env: { ...process.env, NODE_V8_COVERAGE: join(root, "coverage") },
		},
	);
	type Schema = { name: string; parameters: unknown };
	const { extensions, registered, builtins } = JSON.parse(stdout) as {
		extensions: string[];
		registered: Schema[];
		builtins: Schema[];
	};
	const tools = [...builtins, ...registered];
	t.diagnostic(
		`Checked ${tools.length} schemas: ${builtins.length} built-ins and ${registered.length} registrations from ${extensions.length} package extensions`,
	);
	assert.deepEqual(
		tools.flatMap((tool) => tupleSchemaIssues(tool.name, tool.parameters)),
		[],
	);
	assert.deepEqual(
		registered.flatMap((tool) => portableSchemaIssues(tool.name, tool.parameters)),
		[],
	);
});

test("portable schema inspection catches bare const and untyped enum while allowing typed enums", () => {
	assert.equal(portableSchemaIssues("sample", { type: "object", properties: { a: { const: "x" } } }).length, 1);
	assert.equal(portableSchemaIssues("sample", { type: "object", properties: { a: { enum: ["x", "y"] } } }).length, 1);
	assert.deepEqual(
		portableSchemaIssues("sample", {
			type: "object",
			properties: { a: { type: "string", enum: ["x", "y"] }, b: { type: "boolean" } },
		}),
		[],
	);
});

test("tuple inspection visits schema containers and reports the tool and exact path", () => {
	const tuple = { type: "array", items: [{ const: "only" }], additionalItems: false };
	for (const keyword of schemaMaps) {
		assert.deepEqual(tupleSchemaIssues("sample", { [keyword]: { "a.b": tuple } }), [
			`sample $["${keyword}"]["a.b"]["additionalItems"]: tuple keyword`,
			`sample $["${keyword}"]["a.b"]["items"]: array-valued items`,
		]);
	}
	for (const keyword of schemaLists.filter((key) => key !== "prefixItems")) {
		assert.equal(tupleSchemaIssues("sample", { [keyword]: [tuple] }).length, 2);
	}
	for (const keyword of schemaChildren.filter((key) => key !== "additionalItems")) {
		assert.equal(tupleSchemaIssues("sample", { [keyword]: tuple }).length, 2);
	}
	assert.deepEqual(tupleSchemaIssues("sample", { prefixItems: [true] }), ['sample $["prefixItems"]: tuple keyword']);
	assert.equal(tupleSchemaIssues("sample", { additionalItems: true }).length, 1);
	assert.equal(
		tupleSchemaIssues("sample", { $ref: "#/$defs/loop", $defs: { loop: { $ref: "#/$defs/loop", ...tuple } } }).length,
		2,
	);
	assert.equal(tupleSchemaIssues("sample", { toJSON: () => tuple }).length, 2, "inspection follows serialization");
});

test("tuple inspection preserves boolean schemas, data, and arbitrary property names", () => {
	const data = { items: [], additionalItems: false, prefixItems: [] };
	assert.deepEqual(
		tupleSchemaIssues("sample", {
			properties: { items: true, additionalItems: false, prefixItems: { type: "string" } },
			patternProperties: { "items|prefixItems": { type: "string" } },
			items: true,
			additionalProperties: false,
			allOf: [true, false],
			default: data,
			const: data,
			enum: [data],
			examples: [data],
			example: data,
			dependencies: { field: ["items", "additionalItems", "prefixItems"] },
			dependentRequired: { field: ["items"] },
		}),
		[],
	);
});
