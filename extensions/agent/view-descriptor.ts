import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** Package contract: docs/conventions/agent-views.md. */
export interface ViewDescriptor {
	readonly version: 1;
	/** The view's name on its tab in the agent's page. */
	readonly title: string;
	readonly entry: string;
	readonly export: "agentView";
	/** A command of the same contribution that serves the view's requests. */
	readonly command: string;
}

const COMMAND_NAME = /^[a-z][a-z0-9-]{0,63}$/u;

function readRecord(value: unknown, kind: string, fields: readonly string[]): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${kind} descriptor must be an object`);
	const record = value as Record<string, unknown>;
	if (Object.keys(record).some((key) => !fields.includes(key)))
		throw new Error(`${kind} descriptor has unknown fields`);
	return record;
}

/** A bare relative file path under the owner directory: no empty, `.` or `..` segment, URL, drive, query, fragment or control character. */
function readEntry(value: unknown, kind: string): string {
	if (
		typeof value !== "string" ||
		!value.startsWith("./") ||
		/[\\:?#\u0000-\u0020\u007f-\u009f]/u.test(value) ||
		value
			.slice(2)
			.split("/")
			.some((part) => part === "" || part === "." || part === "..")
	) {
		throw new Error(`${kind} entry must be a bare relative file path inside its owner directory`);
	}
	return value;
}

/** Accept only a local module identity and the owner command that serves its requests; the host checks that command exists. */
export function readViewDescriptor(value: unknown): ViewDescriptor {
	const record = readRecord(value, "View", ["version", "title", "entry", "export", "command"]);
	if (record.version !== 1 || record.export !== "agentView")
		throw new Error("View descriptor requires version 1 and export agentView");
	if (typeof record.command !== "string" || !COMMAND_NAME.test(record.command))
		throw new Error("View descriptor requires the name of an owner command");
	if (typeof record.title !== "string" || !/^\S(?:.{0,38}\S)?$/u.test(record.title))
		throw new Error("View descriptor requires a short title");
	return {
		version: 1,
		title: record.title,
		entry: readEntry(record.entry, "View"),
		export: "agentView",
		command: record.command,
	};
}

/** Bind an entry to its canonical admitted owner and refuse symlink escapes. */
function resolveOwnedEntry(source: string, entry: string, kind: string): string {
	if (!isAbsolute(source)) throw new Error(`${kind} source must be an absolute file path`);
	const canonicalSource = realpathSync(source);
	if (!statSync(canonicalSource).isFile()) throw new Error(`${kind} source must be a file`);
	const owner = dirname(canonicalSource);
	const resolved = realpathSync(resolve(owner, entry));
	const inside = relative(owner, resolved);
	if (
		inside === "" ||
		inside === ".." ||
		inside.startsWith(`..${sep}`) ||
		isAbsolute(inside) ||
		!statSync(resolved).isFile()
	)
		throw new Error(`${kind} entry escapes its owner directory or is not a file`);
	return resolved;
}

/** The canonical path of a view's entry module, inside the directory of the contribution's source. */
export function resolveViewEntry(source: string, descriptor: ViewDescriptor): string {
	return resolveOwnedEntry(source, readViewDescriptor(descriptor).entry, "View");
}

/** The canonical directory that holds a contribution's source; a view's modules stay inside it. */
export function ownerDirectory(source: string): string {
	return dirname(realpathSync(source));
}
