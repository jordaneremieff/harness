import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const settings = {
	slice: "memory",
	fields: {
		dir: {
			apply: "use",
			type: "path",
			env: "PI_MEMORY_DIR",
			absolute: true,
			maxLength: 1024,
			defaultText: "<agentDir>/memory",
			description: "Absolute directory of the Markdown memory corpus.",
		},
		proactive: {
			apply: "use",
			type: "boolean",
			env: "PI_MEMORY_PROACTIVE",
			default: true,
			description:
				"Automatic recall candidates, storage cues, and the unavailable-state line for admitted input. false turns off only these notices; memory tools, guidance, and pointer indexes stay available.",
		},
	},
} as const;

const DOCUMENT_MAX_BYTES = 131072;
export const SETTINGS_PUBLISH = "harness:settings:publish";
const SETTINGS_REQUEST = "harness:settings:request";
type Environment = Readonly<Record<string, string | undefined>>;
type Origin = "env" | "file" | "default";
type ReadOptions = { agentDir: string; env?: Environment };
type Key = keyof typeof settings.fields;
type Values = { dir: string; proactive: boolean };
type Diagnostic = {
	field: string;
	source: Origin;
	code: "document" | "unknown" | "secret" | "invalid" | "coverage" | "relation";
	message: string;
};
type Source = {
	path: string;
	status: "loaded" | "missing" | "invalid" | "unavailable";
	digest: string | null;
	observedAt: string;
};
type SettingRecord = {
	name: string;
	key: string;
	type: "path" | "boolean";
	description: string;
	env: string;
	secret: boolean;
	origin: Origin;
	status: "valid" | "unset" | "invalid";
	value?: string | boolean;
};
export type SettingsPublication = {
	version: 2;
	declaration: typeof settings;
	slice: string;
	source: Source;
	records: SettingRecord[];
	diagnostics: Diagnostic[];
};

type Snapshot = Omit<SettingsPublication, "declaration"> & { values: Values };
function textValid(value: unknown): value is string {
	return typeof value === "string" && !/[\p{Cc}\p{Cf}\ud800-\udfff]/u.test(value);
}
function unknownField(key: string): string {
	const suffix = textValid(key) ? key.slice(0, 64) : "<invalid-key>";
	return `${settings.slice}.${/[\ud800-\udbff]$/.test(suffix) ? suffix.slice(0, -1) : suffix}`;
}
function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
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
function diagnostic(field: string, source: Origin, code: Diagnostic["code"]): Diagnostic {
	const messages = {
		document: "Configuration document is invalid or unavailable.",
		unknown: "Unknown setting in this section.",
		secret: "Secret settings are environment-only; document input was rejected.",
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

function checked(value: unknown, agentDir: string): string {
	if (!textValid(value) || !value.length || value.length > settings.fields.dir.maxLength || !isAbsolute(value))
		throw new Error("Invalid directory");
	const path = resolve(agentDir, value);
	if (path.length > settings.fields.dir.maxLength) throw new Error("Resolved path exceeds length bound");
	return path;
}
function checkedBoolean(input: unknown, origin: Origin): boolean {
	if (origin === "env" && ["true", "false", "0", "1"].includes(String(input))) return input === "true" || input === "1";
	if (origin === "file" && typeof input === "boolean") return input;
	throw new Error("Invalid boolean");
}
type Selection = { value: string | boolean; origin: Origin; invalid: boolean };
function defaultDir(agentDir: string): string {
	try {
		return checked(resolve(agentDir, "memory"), agentDir);
	} catch {
		throw new Error("Invalid default for memory.dir");
	}
}
function readSection(options: ReadOptions) {
	const { source, document, diagnostics } = readDocument(options);
	const sectionValue = document && Object.hasOwn(document, settings.slice) ? document[settings.slice] : undefined;
	let section: Record<string, unknown> = {};
	if (sectionValue !== undefined) {
		if (object(sectionValue)) section = sectionValue;
		else diagnostics.push(diagnostic(settings.slice, "file", "invalid"));
	}
	const add = (fact: Diagnostic) => {
		if (diagnostics.length < 256) diagnostics.push(fact);
		else if (!diagnostics.some((item) => item.code === "coverage"))
			diagnostics.push(diagnostic("coverage", "file", "coverage"));
	};
	for (const key of Object.keys(section)) {
		if (!Object.hasOwn(settings.fields, key)) add(diagnostic(unknownField(key), "file", "unknown"));
	}
	return { source, section, diagnostics, add };
}
function selectField(
	key: Key,
	fallback: Selection["value"] | (() => string),
	section: Record<string, unknown>,
	options: ReadOptions,
	add: (fact: Diagnostic) => void,
): Selection {
	const field = settings.fields[key];
	const name = `${settings.slice}.${key}`;
	const env = options.env ?? process.env;
	const origin = env[field.env] !== undefined ? "env" : Object.hasOwn(section, key) ? "file" : undefined;
	if (origin !== undefined) {
		try {
			const input = origin === "env" ? env[field.env] : section[key];
			const value = field.type === "boolean" ? checkedBoolean(input, origin) : checked(input, options.agentDir);
			return { value, origin, invalid: false };
		} catch {
			add(diagnostic(name, origin, "invalid"));
		}
	}
	const value = typeof fallback === "function" ? fallback() : fallback;
	return { value, origin: "default", invalid: origin !== undefined };
}
function settingRecord(key: Key, selected: Selection): SettingRecord {
	const field = settings.fields[key];
	return {
		name: `${settings.slice}.${key}`,
		key,
		type: field.type,
		description: field.description,
		env: field.env,
		secret: false,
		origin: selected.origin,
		status: selected.invalid ? "invalid" : "valid",
		value: selected.value,
	};
}
export function readSettings(options: ReadOptions): Snapshot {
	const { source, section, diagnostics, add } = readSection(options);
	const dir = selectField("dir", () => defaultDir(options.agentDir), section, options, add);
	const proactive = selectField("proactive", settings.fields.proactive.default, section, options, add);
	const values = { dir: dir.value as string, proactive: proactive.value as boolean };
	const records = [settingRecord("dir", dir), settingRecord("proactive", proactive)];
	return { version: 2, slice: settings.slice, source, values, records, diagnostics };
}

type MemoryConfiguration =
	| { mode: "private" | "configured"; dir: string; proactive: boolean }
	| { mode: "unavailable"; dir?: undefined; proactive: boolean; refusal: string };

export function readMemoryConfiguration(options: ReadOptions): MemoryConfiguration {
	const {
		values,
		source,
		records: [dir],
		diagnostics,
	} = readSettings(options);
	const unavailable = (reason: string): MemoryConfiguration => ({
		mode: "unavailable",
		proactive: values.proactive,
		refusal: `Memory unavailable: ${reason}`,
	});
	if (dir.status === "invalid") return unavailable("the selected memory.dir or PI_MEMORY_DIR is invalid.");
	if (dir.origin === "default") {
		if (source.status === "invalid" || source.status === "unavailable")
			return unavailable("the machine settings document is invalid or unavailable.");
		if (diagnostics.some((item) => item.field === settings.slice && item.code === "invalid"))
			return unavailable("the memory section of the machine settings document is invalid.");
	}
	return { mode: dir.origin === "default" ? "private" : "configured", dir: values.dir, proactive: values.proactive };
}

export function requireMemoryRoot(config: MemoryConfiguration): string {
	if ("refusal" in config) throw new Error(config.refusal);
	return config.dir;
}
export type SettingsBus = {
	emit: (channel: string, data: unknown) => void;
	on: (channel: string, handler: (data: unknown) => void) => () => void;
};
function bounded<T>(value: T): T {
	if (Buffer.byteLength(JSON.stringify(value)) > 262144) throw new Error("Settings payload exceeds byte limit");
	return structuredClone(value);
}

function publication(options: ReadOptions): SettingsPublication {
	const { slice, source, records, diagnostics } = readSettings(options);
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
