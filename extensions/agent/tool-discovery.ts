import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	getPackageDir,
	parseArgs,
	type Args,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { TOOL_SEARCH_TOOL_NAME } from "./durable-tool-exposure.ts";

export const TOOL_SEARCH_BUILTIN = "builtin:tool-search";

function allowsImplicitSelection(selectors: readonly string[] | undefined): boolean {
	return (
		selectors === undefined ||
		(selectors.length > 0 &&
			selectors.every((entry) => typeof entry === "string" && /^[+-]/u.test(entry)) &&
			selectors.findLast((entry) => entry === `+${TOOL_SEARCH_TOOL_NAME}` || entry === `-${TOOL_SEARCH_TOOL_NAME}`) !==
				`-${TOOL_SEARCH_TOOL_NAME}`)
	);
}

export function allowsDefaultToolSearch(settings: ReturnType<ExtensionAPI["getSettings"]>): boolean {
	return settings.codemode?.mode !== "only" && allowsImplicitSelection(settings.defaultTools);
}

function cliArgs(): Args | undefined {
	// An ordinary SDK session has the same extension API, but its launch tool options are not exposed.
	try {
		if (process.argv[1] === undefined) return undefined;
		const root = getPackageDir();
		const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
		if (manifest.name !== "@earendil-works/pi-coding-agent" || typeof manifest.bin?.pi !== "string") return undefined;
		if (realpathSync(resolve(root, manifest.bin.pi)) !== realpathSync(process.argv[1])) return undefined;
		return parseArgs(process.argv.slice(2));
	} catch {
		return undefined;
	}
}

/** Pi reports a tool's source by its configured path, which can reach the same file through a symlink. */
function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Pi records a session's tools in its system messages. `--continue` and `--session-id` also start
 * a session that has none yet.
 */
function recordsLoadout(session: ExtensionContext["sessionManager"]): boolean {
	return session.getBranch().some((entry) => entry.type === "message" && entry.message.role === "system");
}

/** A fresh ordinary CLI session defaults discovery without changing its tool configuration. */
export function registerDefaultToolSearch(
	pi: Pick<ExtensionAPI, "on" | "getSettings" | "getActiveTools" | "getAllTools" | "setActiveTools">,
	extensionsRoot: string,
	args: Args | undefined = cliArgs(),
): void {
	if (args === undefined || args.noTools || args.noBuiltinTools || !allowsImplicitSelection(args.tools)) return;
	const root = realPath(extensionsRoot);
	pi.on("session_start", (event, ctx) => {
		// Pi restores a recorded loadout. Do not reverse a prior selection on resume, fork, or reload.
		if (event.reason !== "new" && (event.reason !== "startup" || recordsLoadout(ctx.sessionManager))) return;
		if (!allowsDefaultToolSearch(pi.getSettings())) return;
		const active = pi.getActiveTools();
		if (active.includes(TOOL_SEARCH_TOOL_NAME)) return;
		const tools = pi.getAllTools();
		if (
			!tools.some(
				(tool) =>
					tool.name === TOOL_SEARCH_TOOL_NAME &&
					tool.sourceInfo.path === TOOL_SEARCH_BUILTIN &&
					tool.reachesTools !== undefined,
			)
		)
			return;
		const servingDeferredTools = tools.some((tool) => {
			if (tool.exposure !== "deferred" || active.includes(tool.name) || !isAbsolute(tool.sourceInfo.path)) return false;
			const source = relative(root, realPath(tool.sourceInfo.path));
			return source !== "" && source !== ".." && !source.startsWith(`..${sep}`) && !isAbsolute(source);
		});
		if (servingDeferredTools) pi.setActiveTools([...active, TOOL_SEARCH_TOOL_NAME]);
	});
}
