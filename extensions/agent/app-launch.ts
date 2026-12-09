/**
 * Opens the New agent app in a Rex float over the tab of the Pi pane that ran /agent new, through
 * the Rex-owned terminal-origin and terminal-pane helpers as fixed subprocesses. One attempt; an
 * unconfirmed float is never retried.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const captureProgram = fileURLToPath(new URL("../rex/terminal-origin.ts", import.meta.url));
const paneProgram = fileURLToPath(new URL("../rex/terminal-pane.ts", import.meta.url));
const backendProgram = fileURLToPath(new URL("./app-backend.ts", import.meta.url));
/** The app's builder in the loaded package: `install` builds the app and puts it in Pi's agent directory. */
export const appBuildScript = fileURLToPath(new URL("./native/build.mts", import.meta.url));
/** The float's place as fractions of the tab: a moderate landscape rectangle in the middle, the tab around it in view. */
export const APP_BOUNDS: [number, number, number, number] = [0.22, 0.14, 0.56, 0.68];

export type PaneOutcome = "created" | "stale" | "unavailable" | "uncertain";
export type Helper = (program: string, verb: "capture" | "float", input?: object) => Promise<unknown>;

const object = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const runHelper: Helper = (program, verb, input) =>
	new Promise((resolve, reject) => {
		const child = execFile(process.execPath, [program, verb], { timeout: 7500, maxBuffer: 32768 }, (error, stdout) => {
			if (error) return reject(new Error("No terminal acknowledgement."));
			try {
				resolve(JSON.parse(stdout));
			} catch {
				reject(new Error("Invalid terminal acknowledgement."));
			}
		});
		child.stdin?.on("error", () => {});
		child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
	});

/**
 * Settings of this process that a float would not inherit: Rex starts it from the login shell.
 * The harness document, the Agent extension's own overrides and the managed Pi install.
 */
const FORWARDED = /^PI_(?:HARNESS_FILE|MANAGED_INSTALL_ROOT|AGENT_[A-Z_]+)$/u;

export function forwardedEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
	return Object.entries(env)
		.filter(([name, value]) => FORWARDED.test(name) && value !== undefined && !value.includes("\0"))
		.sort(([a], [b]) => a.localeCompare(b))
		.slice(0, 16)
		.flatMap(([name, value]) => ["--env", `${name}=${value}`]);
}

/** The installed app's program and its arguments: Pi's own Node runs the backend from the loaded package. */
export function appArgv(
	app: string,
	launch: { owner: string; cwd: string; agentDir: string; sessionsDir?: string },
): string[] {
	return [
		join(app, "Contents/MacOS/AgentApp"),
		"--node",
		process.execPath,
		"--backend",
		backendProgram,
		"--owner",
		launch.owner,
		"--cwd",
		launch.cwd,
		"--agent-dir",
		launch.agentDir,
		...(launch.sessionsDir === undefined ? [] : ["--sessions-dir", launch.sessionsDir]),
		...forwardedEnvironment(),
	];
}

/** The Rex origin of this process, or undefined outside a verified Rex pane. */
export async function captureOrigin(helper: Helper = runHelper): Promise<Record<string, unknown> | undefined> {
	const origin = await helper(captureProgram, "capture").catch(() => null);
	return object(origin) && origin.version === 1 && object(origin.exact) ? origin : undefined;
}

export async function openAppPane(
	request: { origin: Record<string, unknown>; argv: string[]; cwd: string },
	helper: Helper = runHelper,
): Promise<{ outcome: PaneOutcome; detail: string }> {
	const result = await helper(paneProgram, "float", {
		version: 1,
		origin: request.origin,
		argv: request.argv,
		cwd: request.cwd,
		bounds: APP_BOUNDS,
		label: "New agent",
	}).catch(() => undefined);
	if (
		!object(result) ||
		!["created", "stale", "unavailable", "uncertain"].includes(result.outcome as string) ||
		typeof result.detail !== "string"
	)
		return {
			outcome: "uncertain",
			detail: "Rex did not confirm the New agent window. Look at the tab before you retry.",
		};
	return { outcome: result.outcome as PaneOutcome, detail: result.detail };
}
