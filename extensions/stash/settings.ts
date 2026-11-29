import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const SETTINGS_PUBLISH = "harness:settings:publish";
export const SETTINGS_REQUEST = "harness:settings:request";
const DOCUMENT_MAX_BYTES = 131072;
export type Environment = Readonly<Record<string, string | undefined>>;
export type ReadOptions = { agentDir: string; env?: Environment };
export type Origin = "env" | "file" | "default";
export type Diagnostic = {
	field: string;
	source: Origin;
	code: "document" | "unknown" | "invalid" | "coverage" | "relation";
	message: string;
};
export type Source = {
	path: string;
	status: "loaded" | "missing" | "invalid" | "unavailable";
	digest: string | null;
	observedAt: string;
};
export type SettingRecord = {
	name: string;
	key: string;
	type: Field["type"];
	description: string;
	env: string;
	secret: false;
	origin: Origin;
	status: "valid" | "unset" | "invalid";
	value?: string | number | boolean;
};
export type SettingsPublication = {
	version: 2;
	declaration: typeof settings;
	slice: string;
	source: Source;
	records: SettingRecord[];
	diagnostics: Diagnostic[];
};
export type SettingsBus = {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
};

const writerThinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const settings = {
	slice: "stash",
	fields: {
		dir: {
			apply: "use",
			type: "path",
			env: "PI_STASH_DIR",
			description: "Handover store directory.",
			defaultText: "<agentDir>/stash",
		},
		capacity: {
			apply: "use",
			type: "boolean",
			env: "PI_STASH_CAPACITY",
			description:
				"Context-capacity observation and continuity requests. false turns off only this feature; other stash tools and commands stay available.",
			default: true,
		},
		checkpointPercent: {
			apply: "use",
			type: "number",
			env: "PI_STASH_CHECKPOINT_PERCENT",
			description: "Positive checkpoint threshold, strictly below the decision threshold.",
			default: 85,
			max: 100,
		},
		decisionPercent: {
			apply: "use",
			type: "number",
			env: "PI_STASH_DECISION_PERCENT",
			description: "Positive continuity-decision threshold, at most 100.",
			default: 90,
			max: 100,
		},
		stopPercent: {
			apply: "use",
			type: "number",
			env: "PI_STASH_STOP_PERCENT",
			description: "Positive stop threshold, strictly above the decision threshold.",
			default: 95,
			max: 100,
		},
		intakeTokenBudget: {
			apply: "use",
			type: "integer",
			env: "PI_STASH_INTAKE_TOKEN_BUDGET",
			description: "Positive token budget for the unknown-usage text-intake trigger.",
			min: 1,
		},
		checkpointDir: {
			apply: "use",
			type: "path",
			env: "PI_STASH_CHECKPOINT_DIR",
			description: "Working-checkpoint directory, separate from the handover store.",
			defaultText: "<dir>/checkpoints",
		},
		writerModel: {
			apply: "use",
			type: "string",
			env: "PI_STASH_WRITER_MODEL",
			description:
				"Exact provider/model for the independent /stash new writer. Unset follows the workspace Pi default.",
		},
		writerThinkingLevel: {
			apply: "use",
			type: "enum",
			env: "PI_STASH_WRITER_THINKING_LEVEL",
			choices: writerThinkingLevels,
			description:
				"Thinking level for the independent /stash new writer. Unset follows Pi defaults for the selected model.",
		},
	},
} as const;

export type StashSettings = {
	dir: string;
	capacity: boolean;
	checkpointPercent: number;
	decisionPercent: number;
	stopPercent: number;
	intakeTokenBudget: number | undefined;
	checkpointDir: string;
	writerModel?: string;
	writerThinkingLevel?: (typeof writerThinkingLevels)[number];
};
export type Snapshot = Omit<SettingsPublication, "declaration"> & { values: StashSettings };
type Field = {
	type: "path" | "boolean" | "number" | "integer" | "string" | "enum";
	env: string;
	description: string;
	default?: number | boolean;
	defaultText?: string;
	choices?: readonly string[];
	min?: number;
	max?: number;
};

function settingsPath({ agentDir, env = process.env }: ReadOptions): string {
	if (!isAbsolute(agentDir) || !textValid(agentDir) || agentDir.length > 4096)
		throw new Error("agentDir must be an absolute directory path");
	const override = env.PI_HARNESS_FILE;
	if (override !== undefined && (!textValid(override) || !override.length || override.length > 4096))
		throw new Error("PI_HARNESS_FILE must be a nonempty path");
	const path = resolve(agentDir, override ?? "harness.json");
	if (path.length > 4096) throw new Error("Configuration path exceeds length limit");
	return path;
}
function unknownKey(key: string): string {
	if (!textValid(key)) return "<invalid-key>";
	const unit = key.charCodeAt(63);
	return key.slice(0, unit >= 0xd800 && unit <= 0xdbff ? 63 : 64);
}
function diagnostic(field: string, source: Origin, code: Diagnostic["code"]): Diagnostic {
	const messages = {
		document: "Configuration document is invalid or unavailable.",
		unknown: "Unknown setting in this section.",
		invalid: "Selected input is invalid; the safe default is in effect.",
		coverage: "Additional diagnostics were omitted at the diagnostic limit.",
		relation: "Effective settings violate an owning cross-field constraint; values are unchanged.",
	};
	return { field, source, code, message: messages[code] };
}
function boundedRead(fd: number): Buffer {
	const bytes = Buffer.alloc(DOCUMENT_MAX_BYTES + 1);
	let length = 0;
	while (length < bytes.length) {
		const count = readSync(fd, bytes, length, bytes.length - length, length);
		if (!count) break;
		length += count;
	}
	return bytes.subarray(0, length);
}
function readDocument(options: ReadOptions): {
	source: Source;
	document?: Record<string, unknown>;
	diagnostics: Diagnostic[];
} {
	const source: Source = {
		path: settingsPath({ agentDir: options.agentDir, env: {} }),
		status: "unavailable",
		digest: null,
		observedAt: new Date().toISOString(),
	};
	try {
		source.path = settingsPath(options);
	} catch {
		return { source, diagnostics: [diagnostic("PI_HARNESS_FILE", "env", "document")] };
	}
	let fd: number | undefined;
	let readComplete = false;
	try {
		fd = openSync(source.path, constants.O_RDONLY | constants.O_NONBLOCK);
		if (!fstatSync(fd).isFile()) throw new Error("Nonregular source");
		const content = boundedRead(fd);
		readComplete = true;
		if (content.length > DOCUMENT_MAX_BYTES) throw new Error("Oversized document");
		source.digest = createHash("sha256").update(content).digest("hex");
		const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content));
		if (!object(value) || value.version !== 1) throw new Error("Invalid document envelope");
		source.status = "loaded";
		return { source, document: value, diagnostics: [] };
	} catch (error) {
		if (object(error) && error.code === "ENOENT") return { source: { ...source, status: "missing" }, diagnostics: [] };
		source.status = readComplete ? "invalid" : "unavailable";
		return { source, diagnostics: [diagnostic("document", "file", "document")] };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function textValid(value: unknown): value is string {
	return typeof value === "string" && !/[\p{Cc}\p{Cf}\ud800-\udfff]/u.test(value);
}
function parseEnvironment(field: Field, raw: unknown): unknown {
	if (typeof raw !== "string" || Buffer.byteLength(raw) > DOCUMENT_MAX_BYTES)
		throw new Error("Invalid environment input");
	if (field.type === "boolean") {
		if (raw === "1" || raw === "true") return true;
		if (raw === "0" || raw === "false") return false;
		return undefined;
	}
	if (field.type === "number" || field.type === "integer")
		return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) ? Number(raw) : undefined;
	return raw;
}
function checkedPath(input: unknown, agentDir: string): string {
	if (!textValid(input) || !input.length || input.length > 4096) throw new Error("Invalid path");
	const path = resolve(agentDir, input);
	if (path.length > 4096) throw new Error("Resolved path exceeds length bound");
	return path;
}
function checkedNumber(field: Field, input: unknown): number {
	if (
		typeof input !== "number" ||
		!Number.isFinite(input) ||
		input < (field.min ?? -Infinity) ||
		input > (field.max ?? Infinity)
	)
		throw new Error("Invalid number");
	if (field.type === "integer" ? !Number.isSafeInteger(input) : input <= 0) throw new Error("Invalid number");
	return input;
}

function selectedValue(field: Field, input: unknown, origin: Origin, agentDir: string): string | number | boolean {
	const value = origin === "env" ? parseEnvironment(field, input) : input;
	if (field.type === "path") return checkedPath(value, agentDir);
	if (field.type === "boolean") {
		if (typeof value !== "boolean") throw new Error("Invalid boolean");
		return value;
	}
	if (field.type === "string") {
		if (!textValid(value) || value.length > 4096 || !/^[^\s/:]+\/\S+$/u.test(value))
			throw new Error("Invalid provider/model identity");
		return value;
	}
	if (field.type === "enum") {
		if (typeof value !== "string" || !field.choices?.includes(value)) throw new Error("Invalid choice");
		return value;
	}
	return checkedNumber(field, value);
}
function addDiagnostic(diagnostics: Diagnostic[], fact: Diagnostic): void {
	if (diagnostics.length < 256) diagnostics.push(fact);
	else if (!diagnostics.some((item) => item.code === "coverage"))
		diagnostics.push(diagnostic("coverage", "file", "coverage"));
}
function ownSection(document: Record<string, unknown> | undefined, diagnostics: Diagnostic[]): Record<string, unknown> {
	const value = document && Object.hasOwn(document, settings.slice) ? document[settings.slice] : undefined;
	if (value === undefined) return {};
	if (!object(value)) {
		diagnostics.push(diagnostic(settings.slice, "file", "invalid"));
		return {};
	}
	for (const key of Object.keys(value)) {
		if (!Object.hasOwn(settings.fields, key))
			addDiagnostic(diagnostics, diagnostic(`${settings.slice}.${unknownKey(key)}`, "file", "unknown"));
	}
	return value;
}
function safeDefault(
	key: string,
	field: Field,
	agentDir: string,
	values: Record<string, string | number | boolean | undefined>,
): string | number | boolean | undefined {
	try {
		let value: string | number | boolean | undefined = field.default;
		if (key === "dir") value = join(agentDir, "stash");
		if (key === "checkpointDir") value = join(values.dir as string, "checkpoints");
		return value === undefined ? undefined : selectedValue(field, value, "default", agentDir);
	} catch {
		throw new Error(`Invalid default for ${settings.slice}.${key}`);
	}
}
function selectField(
	key: string,
	field: Field,
	fallback: string | number | boolean | undefined,
	section: Record<string, unknown>,
	options: ReadOptions,
	diagnostics: Diagnostic[],
): SettingRecord {
	const env = options.env ?? process.env;
	let value = fallback;
	let origin: Origin = "default";
	let invalid = false;
	const selectedOrigin = env[field.env] !== undefined ? "env" : Object.hasOwn(section, key) ? "file" : undefined;
	if (selectedOrigin !== undefined) {
		try {
			value = selectedValue(
				field,
				selectedOrigin === "env" ? env[field.env] : section[key],
				selectedOrigin,
				options.agentDir,
			);
			origin = selectedOrigin;
		} catch {
			invalid = true;
			addDiagnostic(diagnostics, diagnostic(`${settings.slice}.${key}`, selectedOrigin, "invalid"));
		}
	}
	return {
		name: `${settings.slice}.${key}`,
		key,
		type: field.type,
		description: field.description,
		env: field.env,
		secret: false,
		origin,
		status: invalid ? "invalid" : value === undefined ? "unset" : "valid",
		...(value === undefined ? {} : { value }),
	};
}
export function readSettings(options: ReadOptions): Snapshot {
	const { source, document, diagnostics } = readDocument(options);
	const values: Record<string, string | number | boolean | undefined> = Object.create(null);
	const records: SettingRecord[] = [];
	const section = ownSection(document, diagnostics);
	for (const [key, field] of Object.entries(settings.fields) as [string, Field][]) {
		const fallback = safeDefault(key, field, options.agentDir, values);
		const record = selectField(key, field, fallback, section, options, diagnostics);
		values[key] = record.value;
		records.push(record);
	}
	return { version: 2, slice: settings.slice, source, values: values as Snapshot["values"], records, diagnostics };
}

function invalidRelations(values: StashSettings): Set<string> {
	const invalid = new Set<string>();
	if (!values.capacity) return invalid;
	if (values.checkpointPercent >= values.decisionPercent) {
		invalid.add("checkpointPercent");
		invalid.add("decisionPercent");
	}
	if (values.decisionPercent >= values.stopPercent) {
		invalid.add("decisionPercent");
		invalid.add("stopPercent");
	}
	return invalid;
}

function checkedSnapshot(options: ReadOptions): Snapshot {
	const snapshot = readSettings(options);
	const invalid = invalidRelations(snapshot.values);
	if (invalid.size) {
		for (const key of invalid) {
			const record = snapshot.records.find((item) => item.key === key);
			if (!record) throw new Error(`Missing setting record ${settings.slice}.${key}`);
			record.status = "invalid";
			snapshot.diagnostics.push(diagnostic(record.name, record.origin, "relation"));
		}
	}
	return snapshot;
}

function bounded<T>(value: T): T {
	if (Buffer.byteLength(JSON.stringify(value)) > 262144) throw new Error("Settings payload exceeds byte limit");
	return structuredClone(value);
}

function publication(options: ReadOptions): SettingsPublication {
	const { slice, source, records, diagnostics } = checkedSnapshot(options);
	return bounded({ version: 2, slice, declaration: settings, source, records, diagnostics });
}

export function publishSettings(bus: SettingsBus, options: ReadOptions): () => void {
	const publish = () => bus.emit(SETTINGS_PUBLISH, publication(options));
	const off = bus.on(SETTINGS_REQUEST, (value) => {
		if (object(value) && value.version === 2) publish();
	});
	try {
		publish();
	} catch (error) {
		off();
		throw error;
	}
	return off;
}
