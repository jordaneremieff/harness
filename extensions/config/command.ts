import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConfigBridge } from "./bridge.ts";
import { isObject } from "./json.ts";

const packageRoot = new URL("../../", import.meta.url);
const adapters = {
	capture: fileURLToPath(new URL("extensions/rex/terminal-origin.ts", packageRoot)),
	split: fileURLToPath(new URL("extensions/rex/terminal-pane.ts", packageRoot)),
};

export function commandInput(args: string): { mode: "open" | "update"; query?: string } {
	const text = args.trim().replace(/[\p{Cc}\p{Cf}]/gu, " ");
	if (text === "update") return { mode: "update" };
	return { mode: "open", ...(text ? { query: text.slice(0, 200) } : {}) };
}
export function completions(prefix: string) {
	return "update".startsWith(prefix.trim())
		? [{ value: "update", label: "update", description: "Build and install the Config app from the loaded checkout." }]
		: null;
}

function adapter(
	action: keyof typeof adapters,
	signal: AbortSignal,
	input?: unknown,
	env: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			process.execPath,
			[adapters[action], action],
			{
				timeout: action === "capture" ? 4000 : 7000,
				maxBuffer: 32768,
				encoding: "utf8",
				killSignal: "SIGKILL",
				signal,
				env,
			},
			(error, stdout) => {
				if (error) reject(error);
				else
					try {
						resolve(JSON.parse(stdout));
					} catch (parseError) {
						reject(parseError);
					}
			},
		);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
	});
}

export type OpenResult = { outcome: "revealed" | "created"; detail: string };

/**
 * Opens the app in a Rex split beside the invoking conversation. One creation attempt at
 * most: an unconfirmed result is reported, never retried or replaced.
 */
export async function openConfig(options: {
	app: string;
	cwd: string;
	query?: string;
	bridge: ConfigBridge;
	signal: AbortSignal;
}): Promise<OpenResult> {
	if (options.bridge.reveal(options.query))
		return { outcome: "revealed", detail: "Config is already open for this conversation; it moved to the front." };
	const executable = join(options.app, "Contents", "MacOS", "Config");
	try {
		await access(executable, constants.X_OK);
	} catch {
		throw new Error(`The Config app is not installed at ${options.app}. Run /config update.`);
	}
	const origin = await adapter("capture", options.signal).catch(() => null);
	options.signal.throwIfAborted();
	if (!isObject(origin) || origin.version !== 1 || origin.terminal !== "Rex" || !isObject(origin.exact))
		throw new Error("No exact Rex pane is available for this conversation.");
	const capability = await options.bridge.capability();
	const argv = [executable, "--live", capability.path, ...(options.query ? ["--query", options.query] : [])];
	const receipt = await adapter("split", options.signal, {
		version: 1,
		origin,
		argv,
		cwd: options.cwd,
		label: "Config",
	}).catch(() => null);
	if (
		!isObject(receipt) ||
		receipt.version !== 1 ||
		!["created", "stale", "unavailable", "uncertain"].includes(String(receipt.outcome))
	)
		throw new Error("Config pane creation is unconfirmed. Check the Rex tab before another attempt.");
	if (receipt.outcome === "stale" || receipt.outcome === "unavailable") await capability.remove();
	if (receipt.outcome !== "created")
		throw new Error(typeof receipt.detail === "string" ? receipt.detail : "Config pane creation is unconfirmed.");
	return { outcome: "created", detail: "Config opened beside this conversation." };
}

/** The Rex route that a pane program inherits: its server and its own terminal block. */
export type RexPane = { server: string; block: string };

/** A pane route as the native app reports it from its own environment, or undefined. */
export function rexPane(value: unknown): RexPane | undefined {
	if (!isObject(value)) return;
	const { server, block } = value;
	if (typeof server !== "string" || typeof block !== "string") return;
	if (!server.length || server.length > 4096 || !/^block:[^\s]{1,200}$/u.test(block)) return;
	if (/[\p{Cc}\p{Cf}]/u.test(server)) return;
	return { server, block };
}

/**
 * Starts a program in a Rex split to the right of the given pane, as Rex's terminal-pane contract
 * defines. The helpers run with that pane's route as their inherited Rex environment, so Rex itself
 * confirms the block. One creation attempt at most; an unconfirmed result is reported, never retried.
 */
export async function openPane(
	pane: RexPane,
	program: { argv: string[]; cwd: string; label: string },
	signal: AbortSignal = AbortSignal.timeout(15000),
): Promise<{ outcome: "created" | "stale" | "unavailable" | "uncertain"; detail: string }> {
	const env = { ...process.env, REX_SERVER: pane.server, REX_BLOCK: pane.block };
	const origin = await adapter("capture", signal, undefined, env).catch(() => null);
	if (!isObject(origin) || origin.version !== 1 || origin.terminal !== "Rex" || !isObject(origin.exact))
		return { outcome: "unavailable", detail: "Rex did not confirm the Config pane, so no reader pane opened." };
	const receipt = await adapter(
		"split",
		signal,
		{ version: 1, origin, argv: program.argv, cwd: program.cwd, label: program.label },
		env,
	).catch(() => null);
	if (
		!isObject(receipt) ||
		receipt.version !== 1 ||
		!["created", "stale", "unavailable", "uncertain"].includes(String(receipt.outcome))
	)
		return {
			outcome: "uncertain",
			detail: "Reader pane creation is unconfirmed. Check the Rex tab before another attempt.",
		};
	return {
		outcome: receipt.outcome as "created" | "stale" | "unavailable" | "uncertain",
		detail: typeof receipt.detail === "string" ? receipt.detail : "Reader pane creation is unconfirmed.",
	};
}
