/** Native codemode source preparation: a finite default budget without changing the script. */
import { CODEMODE_OPTIONS_PREFIX, CodemodeSourceError, parseCodemodeSource } from "@earendil-works/pi-codemode";

/** Execution budget of a native script that names no `timeout_ms` in its options line. */
export const DEFAULT_NATIVE_CODEMODE_TIMEOUT_MS = 300_000;

/** Largest `timeout_ms` the public source parser accepts. */
const MAX_TIMEOUT_MS = 2_147_483_647;

function validTimeout(timeoutMs: number): void {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new CodemodeSourceError(`A codemode timeout must be a positive integer up to ${MAX_TIMEOUT_MS}.`);
	}
}

function withTimeout(source: string, parsed: ReturnType<typeof parseCodemodeSource>, timeoutMs: number): string {
	const options = {
		...(parsed.options.maxOutputTokens === undefined ? {} : { max_output_tokens: parsed.options.maxOutputTokens }),
		timeout_ms: timeoutMs,
	};
	const line = `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(options)}`;
	// With an options line, Pi returns the script from the first newline onwards.
	if (parsed.code === source) return `${line}\n${source}`;
	const indentation = source.slice(0, source.length - source.trimStart().length);
	const carriageReturn = source.at(source.length - parsed.code.length - 1) === "\r" ? "\r" : "";
	return `${indentation}${line}${carriageReturn}${parsed.code}`;
}

/** Set the script's `timeout_ms` without changing its other options or its source text. */
export function replaceCodemodeTimeout(source: string, timeoutMs: number): string {
	const parsed = parseCodemodeSource(source);
	validTimeout(timeoutMs);
	return withTimeout(source, parsed, timeoutMs);
}

/**
 * Native codemode argument preparation. Every script gets a finite, persisted
 * execution budget; an explicitly supplied valid timeout stays as written.
 * Other argument fields pass through to normal schema validation.
 */
export function prepareNativeCodemodeArguments(args: unknown): { readonly code: string } {
	if (typeof args !== "object" || args === null || Array.isArray(args)) {
		throw new Error("The codemode arguments must be an object with a `code` string.");
	}
	const code = (args as { readonly code?: unknown }).code;
	if (typeof code !== "string") throw new Error("The codemode `code` argument must be a string.");
	const parsed = parseCodemodeSource(code);
	return {
		...args,
		code: parsed.options.timeoutMs === undefined ? withTimeout(code, parsed, DEFAULT_NATIVE_CODEMODE_TIMEOUT_MS) : code,
	};
}
