#!/usr/bin/env node
// check-slices.mts — repo gate for the vertical-slice architecture rules.
//
// Enforces the AGENTS.md invariants that npm test cannot see:
//   1. every extension under extensions/ is a complete vertical slice:
//      index.ts with a default-export factory and README.md;
//   2. no extension imports a sibling or escapes its slice except through the
//      agent extension's own transport package
//      or the colocated evaluation interfaces;
//   3. no hardcoded counts of tests, tools, or files in tracked docs
//      (AGENTS.md: "Do not hardcode counts ... in durable documentation");
//   4. pillar corpus contract: strict frontmatter on every entry, README as
//      a verbatim-quote inventory, GOVERNANCE.md present with required
//      sections, troll pillar entries resolving, and no retired governance file
//      returning;
//   5. every tracked *.test.mts file is matched by at least one glob in the
//      `test` script of package.json, so a slice that owns a new top-level
//      directory cannot ship tests that `npm test` silently never runs;
//   6. owned TypeScript sources and direct dependency declarations do not use
//      TypeBox. Pi's own transitive dependencies are outside this rule.
//
// Literal module specifiers are extracted with the TypeScript compiler API.
// The import rules do not resolve computed specifiers or arbitrary loader aliases.
// The schema rule covers tracked .ts/.mts files in the owned source roots and
// discovered extension sources, not generated strings or dependency internals.
//
// Exit status: 0 when all rules hold, 1 listing every violation otherwise.

import { execFileSync } from "node:child_process";
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionsRoot = join(root, "extensions");
const main =
	process.argv[1] !== undefined &&
	existsSync(process.argv[1]) &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

const failures: string[] = [];
const fail = (message: string) => failures.push(message);
function reportFailures(): never {
	console.error(`check-slices: ${failures.length} violation(s)`);
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exit(1);
}

const contextVariables = new Set([
	"PI_AGENT_DIR",
	"PI_AGENT_SESSIONS_DIR",
	"PI_MANAGED_INSTALL_ROOT",
	"PI_CODING_AGENT_DIR",
	"PI_SESSION_ID",
	"PI_HARNESS_FILE",
	"PI_CODEMODE_MAX_WORKERS",
	"PI_OFFLINE",
	"PI_PROGRAM_STATUS",
]);
const configurationVariable = (name: string) => !contextVariables.has(name) && !/^PI_.*_TEST_/.test(name);

export interface SourceAnalysis {
	readonly path: string;
	readonly text: string;
	readonly syntaxErrors: readonly ts.Diagnostic[];
	readonly specifiers: readonly string[];
	readonly environmentReads: readonly string[];
}

export interface SourceInventory {
	text(path: string): string;
	analyse(path: string): SourceAnalysis;
}

/** One source text, syntax result, module specifiers and configuration reads for all audits. */
export function analyseSource(path: string, text: string): SourceAnalysis {
	const file = parseSource(text);
	return {
		path,
		text,
		syntaxErrors: syntaxErrors(file),
		specifiers: sourceSpecifiers(file),
		environmentReads: environmentReads(text),
	};
}

/** Reads each path once and reuses its derived analysis across audit passes. */
export function createSourceInventory(
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): SourceInventory {
	const texts = new Map<string, string>();
	const analyses = new Map<string, SourceAnalysis>();
	const text = (path: string): string => {
		const cached = texts.get(path);
		if (cached !== undefined) return cached;
		const value = read(path);
		texts.set(path, value);
		return value;
	};
	return {
		text,
		analyse(path: string): SourceAnalysis {
			const cached = analyses.get(path);
			if (cached !== undefined) return cached;
			const analysis = analyseSource(path, text(path));
			analyses.set(path, analysis);
			return analysis;
		},
	};
}

const inventory = createSourceInventory();
const sources = main ? extensionSources(root) : { files: [], violations: [] };
const sourceFiles = sources.files;
for (const violation of sources.violations) fail(violation);
// Reject unsupported entries before anatomy or declaration reads can follow a link.
if (failures.length) reportFailures();

// --- rule 1: extension anatomy -----------------------------------------

for (const entry of main ? readdirSync(extensionsRoot, { withFileTypes: true }) : []) {
	if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
	const slice = join(extensionsRoot, entry.name);
	const label = `extensions/${entry.name}`;

	const indexFile = join(slice, "index.ts");
	if (!existsSync(indexFile)) {
		fail(`${label}: missing index.ts (every extension registers via index.ts)`);
	} else {
		const source = inventory.text(indexFile);
		if (!/\bexport\s+default\b/.test(source)) {
			fail(`${label}: index.ts has no default export (the Pi factory contract)`);
		}
	}
	if (!existsSync(join(slice, "README.md"))) {
		fail(`${label}: missing README.md (every extension documents its own surface)`);
	}
}

// --- rule 2: no sibling imports ----------------------------------------

function extensionEntryKind(entry: Dirent): "symlink" | "directory" | "unsupported" | "source" | "ignored" {
	if (entry.isSymbolicLink()) return "symlink";
	if (entry.isDirectory()) return entry.name.startsWith(".") || entry.name === "node_modules" ? "ignored" : "directory";
	if (!entry.isFile()) return "ignored";
	if (/\.(js|mjs|cjs|cts|jsx|tsx)$/.test(entry.name)) return "unsupported";
	return /\.(ts|mts)$/.test(entry.name) ? "source" : "ignored";
}

export function extensionSources(repositoryRoot: string): { files: string[]; violations: string[] } {
	const files: string[] = [];
	const violations: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			switch (extensionEntryKind(entry)) {
				case "symlink":
					violations.push(`${relative(repositoryRoot, path)}: symbolic links are forbidden under extensions/`);
					break;
				case "directory":
					walk(path);
					break;
				case "unsupported":
					violations.push(`${relative(repositoryRoot, path)}: unsupported extension source type; use .ts or .mts`);
					break;
				case "source":
					files.push(path);
			}
		}
	};
	const directory = join(repositoryRoot, "extensions");
	if (existsSync(directory)) walk(directory);
	return { files, violations };
}

function unwrapped(node: ts.Expression): ts.Expression {
	while (
		ts.isParenthesizedExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isSatisfiesExpression(node) ||
		ts.isNonNullExpression(node) ||
		ts.isTypeAssertionExpression(node)
	)
		node = node.expression;
	return node;
}

function callTarget(node: ts.Expression): ts.Expression {
	node = unwrapped(node);
	while (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken)
		node = unwrapped(node.right);
	return node;
}

function moduleFactoryNames(node: ts.Statement): string[] {
	if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return [];
	if (!["node:module", "module"].includes(node.moduleSpecifier.text) || node.importClause?.isTypeOnly) return [];
	const bindings = node.importClause?.namedBindings;
	if (!bindings || !ts.isNamedImports(bindings)) return [];
	return bindings.elements
		.filter((entry) => !entry.isTypeOnly && (entry.propertyName ?? entry.name).text === "createRequire")
		.map((entry) => entry.name.text);
}

function requireBindings(file: ts.SourceFile): { factories: Set<string>; readers: Set<string> } {
	const factories = new Set(file.statements.flatMap(moduleFactoryNames));
	const readers = new Set<string>();
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
			const value = unwrapped(node.initializer);
			if (ts.isCallExpression(value) && isRequireFactory(value.expression, factories)) readers.add(node.name.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return { factories, readers };
}

function isRequireFactory(node: ts.Expression, factories: Set<string>): boolean {
	const target = callTarget(node);
	return ts.isIdentifier(target) && factories.has(target.text);
}

function isModuleCall(node: ts.CallExpression, factories: Set<string>, readers: Set<string>): boolean {
	const target = callTarget(node.expression);
	if (target.kind === ts.SyntaxKind.ImportKeyword) return true;
	if (ts.isIdentifier(target)) return target.text === "require" || readers.has(target.text);
	return ts.isCallExpression(target) && isRequireFactory(target.expression, factories);
}

function literalArgument(node: ts.Expression): ts.Expression {
	const value = unwrapped(node);
	return ts.isArrayLiteralExpression(value) && value.elements.length === 1 ? unwrapped(value.elements[0]) : value;
}

function parseSource(source: string): ts.SourceFile {
	return ts.createSourceFile("source.ts", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
}

function syntaxErrors(file: ts.SourceFile): readonly ts.Diagnostic[] {
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.Preserve,
		noLib: true,
		noResolve: true,
	};
	const host = ts.createCompilerHost(options);
	host.getSourceFile = (name) => (name === file.fileName ? file : undefined);
	// Syntax checks need neither emitted JavaScript nor imported files or library declarations.
	return ts
		.createProgram([file.fileName], options, host)
		.getSyntacticDiagnostics(file)
		.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
}

export function literalSpecifiers(source: string): string[] {
	return sourceSpecifiers(parseSource(source));
}

function sourceSpecifiers(file: ts.SourceFile): string[] {
	const specifiers: string[] = [];
	const { factories, readers } = requireBindings(file);
	const add = (node: ts.Node | undefined) => {
		if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) specifiers.push(node.text);
	};
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
		else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
			add(node.moduleReference.expression);
		else if (ts.isCallExpression(node) && isModuleCall(node, factories, readers) && node.arguments[0])
			add(literalArgument(node.arguments[0]));
		else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
		ts.forEachChild(node, visit);
	};
	visit(file);
	return specifiers;
}

function publicImport(
	root: string,
	file: string,
	sliceName: string,
	sliceDir: string,
	target: string | undefined,
): boolean {
	return (
		(sliceName === "agent" && target === join(root, "transport", "index.ts")) ||
		evaluationImport(root, file, sliceDir, target)
	);
}

function evaluationImport(root: string, file: string, sliceDir: string, target: string | undefined): boolean {
	return (
		dirname(file) === sliceDir &&
		((file.endsWith(".eval.mts") && target === join(root, "evals", "vitest-evals.mts")) ||
			(file.endsWith(".test.mts") && target === join(root, "evals", "subjects", "pi-sdk.mts")))
	);
}

export function auditSliceImports(root: string, file: string, analysis: SourceAnalysis): string[] {
	const violations: string[] = [];
	const fail = (message: string) => violations.push(message);
	const rel = relative(root, file);
	if (analysis.syntaxErrors.length) return [`${rel}: TypeScript syntax errors prevent a complete import check`];
	const sliceName = rel.split(/[\\/]/)[1];
	const sliceDir = join(root, "extensions", sliceName);
	analysis.specifiers.forEach((specifier) => {
		// Literal './' and '../' spellings are resolved against the importing
		// file before comparison, so a './' prefix cannot dodge the escape
		// check (e.g. './../sibling/index.ts').
		const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
		const normalized = isRelative ? relative(sliceDir, resolve(dirname(file), specifier)) : specifier;
		const target = isRelative ? resolve(dirname(file), specifier) : undefined;
		const publicContract = publicImport(root, file, sliceName, sliceDir, target);
		const cross = normalized.match(/\/extensions\/([^/]+)\//);
		if (isRelative && normalized.startsWith("..") && !publicContract) {
			fail(`${rel}: import "${specifier}" escapes the extension slice`);
		} else if (specifier.startsWith("/")) {
			fail(`${rel}: absolute import "${specifier}"`);
		} else if (/^extensions\//.test(normalized)) {
			fail(`${rel}: import "${specifier}" reaches into extensions/ by path`);
		} else if (cross && cross[1] !== sliceName) {
			fail(`${rel}: import "${specifier}" reaches into extension "${cross[1]}"`);
		}
	});
	return violations;
}

for (const file of sourceFiles) {
	for (const violation of auditSliceImports(root, file, inventory.analyse(file))) fail(violation);
}

// --- configuration declaration and documentation contract -------------

function configurationSource(repositoryRoot: string, file: string): boolean {
	const path = relative(join(repositoryRoot, "extensions"), file).replaceAll("\\", "/");
	return (
		!/\.(test|eval)\.mts$/.test(path) &&
		!/(?:^|\/)(?:fixtures|test-fixtures)\//.test(path) &&
		!/(?:^|\/)[^/]*-fixture\.(ts|mts)$/.test(path)
	);
}
// Lexical detection covers direct and injected env access, not arbitrary aliases.
export function environmentReads(source: string): string[] {
	const pattern = /(?:\benv|\bprocess\s*\.\s*env|\))\s*(?:\.\s*(PI_[A-Z0-9_]+)|\[\s*["'](PI_[A-Z0-9_]+)["']\s*\])/g;
	return [...new Set([...source.matchAll(pattern)].map((match) => match[1] ?? match[2]).filter(configurationVariable))];
}

export type Field = {
	type: "string" | "path" | "integer" | "number" | "boolean" | "enum" | "json";
	env: string;
	description: string;
	apply: "use" | "reload" | "restart";
	default?: unknown;
	defaultText?: string;
	secret?: boolean;
	absolute?: boolean;
	min?: number;
	max?: number;
	minLength?: number;
	maxLength?: number;
	choices?: readonly string[];
	schema?: Record<string, unknown>;
};
export type Declaration = { slice: string; fields: Record<string, Field> };
const fieldKeys = new Set([
	"type",
	"env",
	"description",
	"apply",
	"default",
	"defaultText",
	"secret",
	"absolute",
	"min",
	"max",
	"minLength",
	"maxLength",
	"choices",
	"schema",
]);
const settingTypes = new Set(["string", "path", "integer", "number", "boolean", "enum", "json"]);
const applies = { use: "next use", reload: "reload", restart: "restart" } as const satisfies Record<
	Field["apply"],
	string
>;
const validText = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}\ud800-\udfff]/u.test(value);
const plainObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

function plainDataEntries(value: object): (string | symbol)[] {
	const keys = Reflect.ownKeys(value);
	if (!Array.isArray(value)) return keys;
	if (Object.getPrototypeOf(value) !== Array.prototype || keys.length !== value.length + 1)
		throw new Error("Declaration arrays must be plain, dense and have no extra properties");
	if (keys.some((key, i) => key !== (i < value.length ? String(i) : "length")))
		throw new Error("Declaration arrays must be plain, dense and have no extra properties");
	return keys.slice(0, -1);
}

function dataProperty(value: object, key: string | symbol): unknown {
	if (typeof key !== "string") throw new Error("Declaration contains a symbol");
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!descriptor || !("value" in descriptor)) throw new Error("Declaration contains an accessor");
	if (!descriptor.enumerable) throw new Error("Declaration contains a hidden property");
	return descriptor.value;
}

function assertPlainData(value: unknown, seen = new Set<object>(), depth = 0): void {
	// Schema keyword containers and schema nodes are separate levels of plain data.
	if (depth > 36) throw new Error("Declaration is too deep");
	if (value === null || typeof value === "string" || typeof value === "boolean") return;
	if (typeof value === "number" && Number.isFinite(value)) return;
	if (!plainObject(value) && !Array.isArray(value)) throw new Error("Declaration must be plain data");
	if (seen.has(value)) throw new Error("Declaration must not be cyclic");
	seen.add(value);
	for (const key of plainDataEntries(value)) assertPlainData(dataProperty(value, key), seen, depth + 1);
	seen.delete(value);
}

const SCHEMA_MAX_BYTES = 32768;
const SCHEMA_MAX_DEPTH = 16;
const schemaTypes = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const schemaFormats = new Set(["model", "provider", "path"]);

function validPattern(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		new RegExp(value, "u");
		return true;
	} catch {
		return false;
	}
}

const isNumber = (value: unknown) => typeof value === "number";
const isBoolean = (value: unknown) => typeof value === "boolean";
const isCount = (value: unknown) => isNumber(value) && Number.isInteger(value) && value >= 0;
const nonemptyArray = (value: unknown) => Array.isArray(value) && value.length > 0;

const schemaKeywordChecks = {
	type: (value) => typeof value === "string" && schemaTypes.has(value),
	format: (value) => typeof value === "string" && schemaFormats.has(value),
	properties: plainObject,
	patternProperties: (value) => plainObject(value) && Object.keys(value).every(validPattern),
	required: (value) =>
		Array.isArray(value) && value.every((name) => typeof name === "string") && new Set(value).size === value.length,
	additionalProperties: (value) => isBoolean(value) || plainObject(value),
	propertyNames: plainObject,
	items: plainObject,
	anyOf: nonemptyArray,
	minProperties: isCount,
	maxProperties: isCount,
	minItems: isCount,
	maxItems: isCount,
	minLength: isCount,
	maxLength: isCount,
	minimum: isNumber,
	maximum: isNumber,
	uniqueItems: isBoolean,
	deprecated: isBoolean,
	pattern: validPattern,
	enum: nonemptyArray,
	examples: Array.isArray,
	title: (value) => validText(value, SCHEMA_MAX_BYTES) && value === value.trim() && !value.endsWith("."),
	description: (value) => validText(value, SCHEMA_MAX_BYTES),
	// assertPlainData already checks arbitrary JSON values.
	const: () => true,
	default: () => true,
} satisfies Record<string, (value: unknown) => boolean>;

export function* valueSchemaChildren(node: Record<string, unknown>): Generator<[path: string, value: unknown]> {
	for (const keyword of ["properties", "patternProperties"] as const) {
		const schemas = node[keyword];
		if (plainObject(schemas)) for (const [name, child] of Object.entries(schemas)) yield [`${keyword}/${name}`, child];
	}
	for (const keyword of ["propertyNames", "additionalProperties", "items"] as const) {
		const child = node[keyword];
		if (plainObject(child)) yield [keyword, child];
	}
	if (Array.isArray(node.anyOf)) for (const [index, child] of node.anyOf.entries()) yield [`anyOf/${index}`, child];
}

function validateSchemaNode(node: unknown, depth: number): void {
	if (depth > SCHEMA_MAX_DEPTH) throw new Error("Value schema is too deep");
	if (!plainObject(node)) throw new Error("Value schema must be an object");
	for (const [key, value] of Object.entries(node)) {
		if (!Object.hasOwn(schemaKeywordChecks, key)) throw new Error(`Unsupported value schema keyword: ${key}`);
		if (!schemaKeywordChecks[key as keyof typeof schemaKeywordChecks](value))
			throw new Error(`Invalid value schema keyword: ${key}`);
	}
	for (const [, child] of valueSchemaChildren(node)) validateSchemaNode(child, depth + 1);
}

function validateFieldBounds(field: Field): void {
	const numeric = field.type === "integer" || field.type === "number";
	for (const key of ["min", "max"] as const) {
		const bound = field[key];
		if (bound !== undefined && (!numeric || !Number.isFinite(bound))) throw new Error("Invalid numeric bound");
	}
	validateTextBounds(field);
	if ((field.min ?? -Infinity) > (field.max ?? Infinity)) throw new Error("Inverted bounds");
}
function validateTextBounds(field: Field): void {
	const text = field.type === "string" || field.type === "path";
	for (const key of ["minLength", "maxLength"] as const) {
		const bound = field[key];
		if (bound !== undefined && (!text || !Number.isSafeInteger(bound) || bound < 0))
			throw new Error("Invalid text bound");
	}
	if ((field.minLength ?? 0) > (field.maxLength ?? Infinity)) throw new Error("Inverted bounds");
}
function validateFieldOptions(field: Field): void {
	if (Object.hasOwn(field, "default") && Object.hasOwn(field, "defaultText")) throw new Error("Conflicting defaults");
	if (field.defaultText !== undefined && !validText(field.defaultText, 2048)) throw new Error("Invalid default text");
	for (const key of ["secret", "absolute"] as const)
		if (field[key] !== undefined && typeof field[key] !== "boolean") throw new Error("Invalid field flag");
	if (
		field.secret &&
		(field.type !== "string" || Object.hasOwn(field, "default") || Object.hasOwn(field, "defaultText"))
	)
		throw new Error("Secrets are strings without defaults");
	if (field.absolute !== undefined && field.type !== "path") throw new Error("Absolute applies to paths");
}
function validateField(field: Field): void {
	if (
		!plainObject(field) ||
		Object.keys(field).some((key) => !fieldKeys.has(key)) ||
		!settingTypes.has(field.type) ||
		!validText(field.description, 2048)
	)
		throw new Error("Invalid field declaration");
	if (typeof field.apply !== "string" || !Object.hasOwn(applies, field.apply)) throw new Error("Invalid apply value");
	validateFieldBounds(field);
	validateFieldOptions(field);
	if (field.type === "json") {
		if (!Object.hasOwn(field, "schema")) throw new Error("JSON fields require a value schema");
		validateSchemaNode(field.schema, 1);
		if (Buffer.byteLength(JSON.stringify(field.schema)) > SCHEMA_MAX_BYTES)
			throw new Error("Value schema is too large");
	} else if (Object.hasOwn(field, "schema")) throw new Error("Value schemas apply to JSON fields");
	if (field.type === "enum") {
		if (
			!Array.isArray(field.choices) ||
			!field.choices.length ||
			field.choices.some((choice) => !validText(choice, 4096)) ||
			new Set(field.choices).size !== field.choices.length
		)
			throw new Error("Invalid enum choices");
	} else if (field.choices !== undefined) throw new Error("Choices apply to enums");
}

function snakeName(value: string): string {
	return value
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toUpperCase();
}

export function validateSettingsDeclaration(value: unknown, slice: string): asserts value is Declaration {
	assertPlainData(value);
	if (
		!plainObject(value) ||
		Object.keys(value).some((key) => key !== "slice" && key !== "fields") ||
		value.slice !== slice ||
		!/^[a-z][a-zA-Z0-9]{0,63}$/.test(slice) ||
		slice === "version" ||
		!plainObject(value.fields)
	)
		throw new Error("Declaration export mismatch");
	if (Object.keys(value.fields).length > 128) throw new Error("Too many fields");
	const names = new Set<string>();
	for (const [key, candidate] of Object.entries(value.fields)) {
		if (!/^[a-z][a-zA-Z0-9]{0,63}$/.test(key)) throw new Error("Invalid field key");
		const field = candidate as Field;
		validateField(field);
		if (
			typeof field.env !== "string" ||
			!/^PI_[A-Z][A-Z0-9_]*$/.test(field.env) ||
			field.env.length > 128 ||
			names.has(field.env) ||
			field.env !== `PI_${snakeName(slice)}_${snakeName(key)}`
		)
			throw new Error("Invalid or duplicate explicit environment name");
		names.add(field.env);
	}
}

const README_START = "<!-- harness:settings:start -->";
const README_END = "<!-- harness:settings:end -->";
function tableCell(value: string): string {
	return value
		.replace(/\|/g, "\\|")
		.replace(/[\r\n]/g, " ")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}
export function settingsReadme(declaration: Declaration): string {
	const rows = Object.entries(declaration.fields).map(([key, field]) => {
		const fallback = field.secret
			? "env-only"
			: (field.defaultText ?? (Object.hasOwn(field, "default") ? JSON.stringify(field.default) : "unset"));
		const constraints = (["min", "max", "minLength", "maxLength"] as const)
			.filter((name) => field[name] !== undefined)
			.map((name) => `${name} ${field[name]}`);
		if (field.absolute) constraints.push("absolute input");
		if (field.choices) constraints.push(field.choices.join(", "));
		if (field.type === "json") constraints.push("declared schema");
		return `| ${[key, `\`${field.env}\``, field.type, tableCell(fallback), applies[field.apply], tableCell(constraints.join("; ") || "none"), tableCell(field.description)].join(" | ")} |`;
	});
	return [
		README_START,
		"| Key | Environment | Type | Default | Applies | Constraints | Description |",
		"|---|---|---|---|---|---|---|",
		...rows,
		README_END,
	].join("\n");
}
export function checkSettingsReadme(declaration: Declaration, readme: string): boolean {
	const start = readme.indexOf(README_START);
	const end = readme.indexOf(README_END, start);
	return (
		start >= 0 &&
		end >= start &&
		readme.indexOf(README_START, start + README_START.length) < 0 &&
		readme.indexOf(README_END, end + README_END.length) < 0 &&
		readme.slice(start, end + README_END.length) === settingsReadme(declaration)
	);
}

function hasSettingsReader(runtime: readonly SourceAnalysis[]): boolean {
	return runtime.some((analysis) => /\breadSettings\s*\(/.test(analysis.text));
}
async function loadSettingsDeclaration(
	repositoryRoot: string,
	declarationPath: string,
	slice: string,
	inventory: SourceInventory,
): Promise<Declaration> {
	const analysis = inventory.analyse(declarationPath);
	const importsEntrypoint = analysis.specifiers.some((specifier) => {
		const target = resolve(dirname(declarationPath), specifier);
		return target.startsWith(`${join(repositoryRoot, "extensions")}/`) && target.endsWith("/index.ts");
	});
	if (importsEntrypoint) throw new Error("Settings module imports an entrypoint");
	// Module import-time passivity is enforced by source review.
	const module = await import(pathToFileURL(declarationPath).href);
	validateSettingsDeclaration(module.settings, slice);
	if (typeof module.readSettings !== "function" || typeof module.publishSettings !== "function")
		throw new Error("Missing local settings functions");
	return module.settings;
}

export async function auditSettings(
	repositoryRoot: string,
	files: string[],
	onReadmeMismatch?: (path: string, projection: string) => void,
	inventory: SourceInventory = createSourceInventory(),
): Promise<string[]> {
	const violations: string[] = [];
	const sliceNames = [
		...new Set(files.map((file) => relative(join(repositoryRoot, "extensions"), file).split(/[\\/]/)[0])),
	];
	for (const slice of sliceNames) {
		const directory = join(repositoryRoot, "extensions", slice);
		const runtime = files.filter(
			(file) => file.startsWith(`${directory}/`) && configurationSource(repositoryRoot, file),
		);
		const analyses = runtime.map((file) => inventory.analyse(file));
		const reads = analyses.flatMap((analysis) =>
			analysis.environmentReads.map((name) => ({ file: analysis.path, name })),
		);
		const declarationPath = join(directory, "settings.ts");
		if (!existsSync(declarationPath)) {
			violations.push(
				...reads.map(
					({ file, name }) => `${relative(repositoryRoot, file)}: ${name} requires an owning settings.ts declaration`,
				),
			);
			if (!reads.length && hasSettingsReader(analyses))
				violations.push(`extensions/${slice}: readSettings consumer requires an owning settings.ts declaration`);
			continue;
		}
		const readmePath = join(directory, "README.md");
		const readme = existsSync(readmePath) ? inventory.text(readmePath) : "";
		try {
			const declaration = await loadSettingsDeclaration(repositoryRoot, declarationPath, slice, inventory);
			if (!checkSettingsReadme(declaration, readme)) {
				onReadmeMismatch?.(`extensions/${slice}/README.md`, settingsReadme(declaration));
				violations.push(
					`extensions/${slice}/README.md: configuration table differs from settings.ts; apply the replacement printed above`,
				);
			}
			violations.push(
				...reads
					.filter(({ name }) => !Object.values(declaration.fields).some((field) => field.env === name))
					.map(({ file, name }) => `${relative(repositoryRoot, file)}: ${name} is not declared by settings.ts`),
			);
		} catch {
			violations.push(
				`extensions/${slice}/settings.ts: cannot load valid plain settings declaration and local functions`,
			);
		}
	}
	return violations;
}
if (main) {
	const violations = await auditSettings(
		root,
		sourceFiles,
		(path, projection) => {
			console.log(
				`check-slices: paste-ready replacement for ${path}\n--- BEGIN ${path} configuration ---\n${projection}\n--- END ${path} configuration ---`,
			);
		},
		inventory,
	);
	for (const violation of violations) fail(violation);
}

// --- tracked source and documentation inventory -----------------------

const tracked = main
	? execFileSync("git", ["ls-files"], {
			cwd: root,
			encoding: "utf8",
		})
	: "";
// --- rule 6: owned schemas use the native package ----------------------

function typeboxPackage(specifier: string): boolean {
	return ["typebox", "@sinclair/typebox"].some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

export function auditSchemaImports(root: string, file: string, analysis: SourceAnalysis): string[] {
	const label = relative(root, file);
	if (analysis.syntaxErrors.length)
		return [`${label}: TypeScript syntax errors prevent a complete schema import check`];
	return analysis.specifiers
		.filter(typeboxPackage)
		.map((specifier) => `${label}: import "${specifier}" uses TypeBox; use @earendil-works/pi-schema`);
}

export function auditSchemaDependencies(manifest: unknown): string[] {
	if (!plainObject(manifest)) return [];
	const violations: string[] = [];
	for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
		const declarations = manifest[section];
		if (!plainObject(declarations)) continue;
		for (const name of ["typebox", "@sinclair/typebox"]) {
			if (Object.hasOwn(declarations, name))
				violations.push(`package.json: ${section} declares "${name}"; use @earendil-works/pi-schema`);
		}
	}
	return violations;
}

if (main) {
	const owned = new Set([
		...tracked.split("\n"),
		...sourceFiles.map((file) => relative(root, file).replaceAll("\\", "/")),
	]);
	for (const file of owned) {
		if (!/^(extensions|scripts|transport|evals)\/.*\.(ts|mts)$/.test(file)) continue;
		const path = join(root, file);
		if (!existsSync(path)) continue;
		for (const violation of auditSchemaImports(root, path, inventory.analyse(path))) fail(violation);
	}
	const manifest = join(root, "package.json");
	if (existsSync(manifest)) {
		for (const violation of auditSchemaDependencies(JSON.parse(inventory.text(manifest)))) fail(violation);
	}
}

// --- rule 3: no hardcoded counts in tracked docs -----------------------

const countPattern = /\b\d+\s+(test|tests|tool|tools|file|files)\b/g;
for (const doc of tracked.split("\n")) {
	if (!doc.endsWith(".md")) continue;
	const path = join(root, doc);
	// `git ls-files` includes an unstaged deletion. A gate over the working tree
	// must ignore that absent path rather than crash before it reports findings.
	if (!existsSync(path)) continue;
	const text = inventory.text(path);
	for (const match of text.matchAll(countPattern)) {
		fail(`${doc}: hardcoded count "${match[0]}"`);
	}
}

// --- rule 4: pillar corpus contract ------------------------------------

export interface PillarEntry {
	type: string;
	filename: string;
	title: string;
	index: string;
}

const PILLAR_SECTIONS: Array<[string, string]> = [
	["principle", "Principles"],
	["pattern", "Patterns"],
	["heuristic", "Heuristics"],
];
const TYPE_BY_HEADING: Record<string, string> = {
	"# Principle:": "principle",
	"# Pattern:": "pattern",
	"# Heuristic:": "heuristic",
};
const REQUIRED_GOVERNANCE_HEADINGS = [
	"Document Types",
	"Application Contract",
	"Consultation Procedure",
	"Contradiction Handling",
];
const REQUIRED_MAINTENANCE_HEADINGS = [
	"Supplying doctrine to subagents",
	"Falsification",
	"Common Composition Paths",
	"Mutation Rules",
	"Provenance Policy",
];

function decodeFatalUtf8(raw: Buffer): string {
	return new TextDecoder("utf-8", { fatal: true }).decode(raw);
}

function frontmatterEnd(lines: string[]): number {
	for (let i = 1; i < lines.length && i <= 20; i += 1) {
		if (/^---\s*$/.test(lines[i])) return i;
		if (/^# /.test(lines[i])) break;
	}
	throw new Error(`frontmatter opened on line 1 but has no closing --- fence`);
}

function parsePillarFrontmatter(text: string): { title: string; index: string } {
	if (!/^---\r?\n/.test(text)) {
		throw new Error(`frontmatter missing; expected opening --- on line 1`);
	}
	const lines = text.split(/\r?\n/);
	const closeIndex = frontmatterEnd(lines);

	const seen = new Map<string, string>();
	for (let i = 1; i < closeIndex; i += 1) {
		const line = lines[i];
		const kv = line.match(/^([A-Za-z]+):\s+("(?:[^"\\]|\\.)*")\s*$/);
		if (!kv) {
			throw new Error(`frontmatter line ${i + 1}: expected double-quoted scalar (allowed keys: title, index)`);
		}
		const key = kv[1];
		if (key !== "title" && key !== "index") {
			throw new Error(`frontmatter line ${i + 1}: unknown key "${key}"; allowed keys are title, index`);
		}
		if (seen.has(key)) {
			throw new Error(`frontmatter line ${i + 1}: duplicate key "${key}"`);
		}
		try {
			seen.set(key, JSON.parse(kv[2]) as string);
		} catch {
			throw new Error(`frontmatter line ${i + 1}: key "${key}" is not a valid quoted string`);
		}
	}
	const title = seen.get("title");
	if (title === undefined) throw new Error(`frontmatter missing required key "title"`);
	const index = seen.get("index");
	if (index === undefined) throw new Error(`frontmatter missing required key "index"`);
	return { title, index };
}

function parseInventory(readme: string): Array<{ href: string; title: string; cell: string }> {
	const inventory: Array<{ href: string; title: string; cell: string }> = [];
	for (const match of readme.matchAll(/^\| \[([^\]]+)\]\(([^)]+)\) \| (.+?) \|$/gm)) {
		inventory.push({ href: match[2].replace(/^pillars\//, ""), title: match[1], cell: match[3] });
	}
	return inventory;
}

function pillarText(path: string, label: string, violations: string[]): string | undefined {
	try {
		return decodeFatalUtf8(readFileSync(path));
	} catch {
		violations.push(`${label}: invalid UTF-8`);
		return undefined;
	}
}

function pillarHeading(text: string, label: string, violations: string[]): { type: string; title: string } | undefined {
	const bodyLines = text.split(/\r?\n/).slice(text.split(/\r?\n/).findIndex((line) => /^---\s*$/.test(line)) + 1);
	for (const line of bodyLines) {
		const h1 = line.match(/^(#[^#].*)$/);
		if (!h1) continue;
		const typed = h1[1].match(/^(# (?:Principle|Pattern|Heuristic):) (.+)$/);
		if (typed) return { type: TYPE_BY_HEADING[typed[1]], title: typed[2] };
		violations.push(`${label}: H1 "${h1[1]}" lacks a typed "# Principle:/Pattern:/Heuristic:" form`);
		break;
	}
	return undefined;
}

function pillarEntry(pillarsDir: string, filename: string, violations: string[]): PillarEntry | undefined {
	const typeMatch = filename.match(/^(principle|pattern|heuristic)-.+\.md$/);
	if (!typeMatch) return undefined;
	const label = `pillars/${filename}`;
	const text = pillarText(join(pillarsDir, filename), label, violations);
	if (text === undefined) return undefined;
	let meta: { title: string; index: string };
	try {
		meta = parsePillarFrontmatter(text);
	} catch (error) {
		violations.push(`${label}: ${(error as Error).message}`);
		return undefined;
	}
	const heading = pillarHeading(text, label, violations);
	if (!heading?.title || !heading.type) {
		violations.push(`${label}: no typed H1 found after frontmatter`);
		return undefined;
	}
	if (typeMatch[1] !== heading.type) {
		violations.push(`${label}: filename prefix "${typeMatch[1]}" disagrees with H1 type "${heading.type}"`);
	}
	if (meta.title !== heading.title) {
		violations.push(`${label}: frontmatter title "${meta.title}" != H1 name "${heading.title}"`);
	}
	return { type: heading.type, filename, title: meta.title, index: meta.index };
}

function auditPillarIdentities(entries: PillarEntry[], violations: string[]): void {
	const identityKeys = new Set<string>();
	for (const entry of entries) {
		const identity = `${entry.type}:${entry.title}`;
		if (identityKeys.has(identity)) violations.push(`duplicate (type,title) identity "${identity}"`);
		identityKeys.add(identity);
	}
}

function auditPillarInventory(
	inventory: ReturnType<typeof parseInventory>,
	filesByKey: ReadonlyMap<string, PillarEntry>,
	violations: string[],
): boolean {
	const inventoryByHref = new Map(inventory.map((row) => [row.href, row] as const));
	for (const [href, row] of inventoryByHref) {
		const entry = filesByKey.get(href);
		if (!entry) {
			violations.push(`pillars/README.md: row links to unknown entry "${href}"`);
			continue;
		}
		if (row.title !== entry.title) {
			violations.push(`pillars/README.md: row label "${row.title}" != frontmatter title "${entry.title}" (${href})`);
		}
		if (row.cell !== entry.index) {
			violations.push(`pillars/README.md: row cell for ${href} does not byte-match the frontmatter index`);
		}
	}
	for (const [href] of filesByKey) {
		if (!inventoryByHref.has(href)) violations.push(`pillars/README.md: missing inventory row for ${href}`);
	}
	return ![...filesByKey].every(([href, entry]) => {
		const row = inventoryByHref.get(href);
		return row !== undefined && row.title === entry.title && row.cell === entry.index;
	});
}

function auditPillarGovernance(pillarsDir: string, violations: string[]): void {
	const governancePath = join(pillarsDir, "GOVERNANCE.md");
	if (!existsSync(governancePath)) {
		violations.push("pillars/GOVERNANCE.md: required governance document is missing");
		return;
	}
	const governance = decodeFatalUtf8(readFileSync(governancePath));
	for (const heading of REQUIRED_GOVERNANCE_HEADINGS) {
		if (!governance.includes(`## ${heading}`)) {
			violations.push(`pillars/GOVERNANCE.md: missing required section "## ${heading}"`);
		}
	}
	const maintenancePath = join(pillarsDir, "GOVERNANCE-MAINTENANCE.md");
	if (!existsSync(maintenancePath)) {
		violations.push("pillars/GOVERNANCE-MAINTENANCE.md: required maintenance governance document is missing");
		return;
	}
	const maintenance = decodeFatalUtf8(readFileSync(maintenancePath));
	for (const heading of REQUIRED_MAINTENANCE_HEADINGS) {
		if (!maintenance.includes(`## ${heading}`)) {
			violations.push(`pillars/GOVERNANCE-MAINTENANCE.md: missing required section "## ${heading}"`);
		}
	}
}

function auditTrollEntries(root: string, violations: string[]): void {
	// The troll skill names corpus entries by the identifiers that the pillars tool accepts.
	const label = "skills/troll/SKILL.md";
	const doctrinePath = join(root, label);
	if (!existsSync(doctrinePath)) return;
	const doctrine = decodeFatalUtf8(readFileSync(doctrinePath));
	for (const match of doctrine.matchAll(/`((?:principle|pattern|heuristic)-[a-z0-9-]+)`/g)) {
		if (!existsSync(join(root, "pillars", `${match[1]}.md`))) {
			violations.push(`${label}: pillar entry ${match[1]} does not exist`);
		}
	}
}

function projectPillarInventory(entries: PillarEntry[], inventory: ReturnType<typeof parseInventory>): string {
	const filesByKey = new Map(entries.map((entry) => [entry.filename, entry]));
	const sortedEntries = [...entries].sort((a, b) => a.filename.localeCompare(b.filename));
	return PILLAR_SECTIONS.map(([type, heading]) => {
		// Preserve inventory order, then append new entries in filename order.
		const ordered = inventory.flatMap((row) => {
			const entry = filesByKey.get(row.href);
			return entry?.type === type ? [entry] : [];
		});
		for (const entry of sortedEntries) {
			if (entry.type === type && !ordered.includes(entry)) ordered.push(entry);
		}
		const column = type === "principle" ? "Core belief" : type === "pattern" ? "Structure" : "Recognition → move";
		return [
			`### ${heading}`,
			``,
			`| ${heading.replace(/s$/, "")} | ${column} |`,
			`|---|---|`,
			...ordered.map((entry) => `| [${entry.title}](${entry.filename}) | ${entry.index} |`),
		].join("\n");
	}).join("\n\n");
}

export function auditPillars(root: string): { violations: string[]; readmeProjection: string } {
	const violations: string[] = [];
	const pillarsDir = join(root, "pillars");

	if (!existsSync(pillarsDir)) {
		// Fixture roots for the extension-only rules carry no corpus; nothing to audit.
		return { violations, readmeProjection: "" };
	}

	if (existsSync(join(pillarsDir, "AGENTS.md"))) {
		violations.push("pillars/AGENTS.md must not exist; durable rules live in pillars/GOVERNANCE.md");
	}
	const readmePath = join(pillarsDir, "README.md");
	if (existsSync(readmePath)) {
		const content = pillarText(readmePath, "pillars/README.md", violations);
		if (content?.includes("pillars/AGENTS.md")) {
			violations.push("pillars/README.md: references retired pillars/AGENTS.md; point at pillars/GOVERNANCE.md");
		}
	}

	const entries: PillarEntry[] = [];
	for (const filename of readdirSync(pillarsDir).sort()) {
		const entry = pillarEntry(pillarsDir, filename, violations);
		if (entry) entries.push(entry);
	}
	auditPillarIdentities(entries, violations);
	const readme = pillarText(readmePath, "pillars/README.md", violations) ?? "";
	const rows = parseInventory(readme);
	const filesByKey = new Map(entries.map((entry) => [entry.filename, entry]));
	const inventoryMismatch = auditPillarInventory(rows, filesByKey, violations);

	auditPillarGovernance(pillarsDir, violations);
	auditTrollEntries(root, violations);

	// Build the paste-ready projection only from fully valid metadata.
	const metaInvalid = violations.some((violation) =>
		/^(pillars\/(principle|pattern|heuristic)-|duplicate \(|skills\/troll\/SKILL\.md)/.test(violation),
	);
	const readmeDiverged = entries.length !== rows.length || inventoryMismatch;
	const readmeProjection = !metaInvalid && readmeDiverged ? projectPillarInventory(entries, rows) : "";
	return { violations, readmeProjection };
}

// --- rule 5: npm test globs cover every tracked test file ---------------

// `*` matches any run of characters except a path separator; no other glob
// feature is used by the test script, so none is supported here.
const globToRegExp = (glob: string): RegExp =>
	new RegExp(`^${glob.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "*" ? "[^/]*" : `\\${ch}`))}$`);

const packageJsonPath = join(root, "package.json");
if (main && existsSync(packageJsonPath)) {
	let testScript: string | undefined;
	try {
		const manifest = JSON.parse(inventory.text(packageJsonPath)) as {
			scripts?: Record<string, string>;
		};
		const candidate = manifest.scripts?.test;
		if (typeof candidate === "string") testScript = candidate;
	} catch {
		// An unparseable manifest is not this rule's business; other gates own it.
	}
	if (testScript !== undefined) {
		const globs = [...testScript.matchAll(/["']([^"']*\.test\.mts)["']/g)].map((match) => globToRegExp(match[1]));
		for (const file of tracked.split("\n")) {
			if (!file.endsWith(".test.mts")) continue;
			if (globs.some((pattern) => pattern.test(file))) continue;
			fail(`${file}: no npm test glob matches it, so \`npm test\` never runs this file`);
		}
	}
}

if (main) {
	const pillarAudit = auditPillars(root);
	if (pillarAudit.readmeProjection) {
		console.log(
			`check-slices: paste-ready replacement for pillars/README.md\n--- BEGIN pillars/README.md inventory ---\n${pillarAudit.readmeProjection}\n--- END pillars/README.md inventory ---`,
		);
		fail("pillars/README.md: rows diverge from entry frontmatter; apply the replacement printed above");
	}
	for (const violation of pillarAudit.violations) fail(violation);

	if (failures.length > 0) reportFailures();
	console.log("check-slices: ok — extension anatomy, slice isolation, settings declarations, doc counts, test globs");
}
