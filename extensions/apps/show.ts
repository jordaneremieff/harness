import { execFile } from "node:child_process";
import { join } from "node:path";
import { obj, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import { type LaunchResult, launchText } from "./launch.ts";
import type { AppPaneBuild } from "./native/build.mts";

const EXECUTABLE = "Contents/MacOS/AppPane";
const PATH_LIMIT = 4096;

export type AppEntry = { name: string; path: string; bundleIdentifier?: string; running: boolean; browser: boolean };
type Resolution = { app?: AppEntry; candidates?: AppEntry[] };

const stringEnum = <const T extends readonly string[]>(
	values: T,
	options: { description?: string } = {},
): Schema<T[number]> => ({ type: "string", enum: [...values], ...options });

export const ShowParameters = obj(
	{
		app: str({
			minLength: 1,
			maxLength: 1024,
			description: "Name, bundle identifier, or absolute .app path.",
		}),
		action: opt(
			stringEnum(["plan", "launch"], {
				description: "Launch only when requested. Plan is the default and opens no pane.",
			}),
		),
		url: opt(str({ minLength: 1, maxLength: 2048, description: "HTTP(S) address for a fresh browser window." })),
		window: opt(str({ minLength: 1, maxLength: 256, description: "Attach to an existing window by title." })),
		path: opt(
			str({
				minLength: 1,
				maxLength: PATH_LIMIT,
				description: `Absolute file or folder path for a fresh non-browser window, at most ${PATH_LIMIT} UTF-8 bytes. Omit when window or url is set.`,
			}),
		),
	},
	{},
);
export type ShowInput = Static<typeof ShowParameters>;

export const SHOW_DESCRIPTION =
	"Show a real macOS application window in a terminal pane. For a request to open or show the app beside this conversation, use action: launch. It requests one split beside this local Pi pane in Rex without taking focus, then checks for App Pane presentation in that exact split. A created split alone does not confirm presentation. Do not retry an unconfirmed launch. Plan (the default) returns argv for custom placement and opens no pane. A browser gets a new window at url when given. Use window to attach to an existing window by title. For a non-browser, omit window to request a fresh isolated window at path, or omit path for a blank text document in a supported app. Unsupported isolation requests fail instead of attaching to an existing window.";

export type ShowOutcome =
	| { ok: true; app: AppEntry; show: string[]; label: string }
	| { ok: true; launch: LaunchResult }
	| { ok: false; error: string; candidates?: AppEntry[] };

export type ShowContext = {
	/** The installed App Pane bundle. */
	app: string;
	installedBuild: () => Promise<Pick<AppPaneBuild, "presentation" | "windowIsolation"> | undefined>;
	resolve: (executable: string, text: string, signal?: AbortSignal) => Promise<Resolution>;
	/** Starts an install when none is present and returns what the caller tells the agent. */
	install: () => string;
	launch?: (argv: string[], label: string) => Promise<LaunchResult>;
	signal?: AbortSignal;
};

/** An http or https address of at most 2,048 characters without whitespace or control characters. */
export function webAddress(value: string): boolean {
	if (value.length > 2048 || /[\s\p{Cc}]/u.test(value)) return false;
	try {
		const url = new URL(value);
		return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
	} catch {
		return false;
	}
}

/** The pane label: the application's name, at most 32 printable characters. */
export function paneLabel(name: string): string {
	const clean = Array.from(name.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim());
	return (clean.length > 32 ? `${clean.slice(0, 31).join("")}…` : clean.join("")) || "App";
}

function paneText(value: string, limit: number): string | undefined {
	if (/[\p{Cc}\p{Cf}]/u.test(value)) return;
	const text = value.trim();
	if (text && Array.from(text).length <= limit) return text;
}

/** Why the request cannot reach App Pane, before any application is looked up. */
function requestProblem(input: ShowInput): string | undefined {
	if (paneText(input.app, 1024) === undefined)
		return "app must contain 1 to 1024 characters without control characters.";
	if (input.window !== undefined && paneText(input.window, 256) === undefined)
		return "window must contain 1 to 256 characters without control characters.";
	if (input.path !== undefined && (input.url !== undefined || input.window !== undefined))
		return "Use path, url or window, not more than one.";
	if (input.url !== undefined && input.window !== undefined) return "Use url or window, not both.";
	if (input.url !== undefined && !webAddress(input.url)) return "url must be an http or https address without spaces.";
	if (
		input.path !== undefined &&
		(!input.path.startsWith("/") ||
			Buffer.byteLength(input.path, "utf8") > PATH_LIMIT ||
			/[\p{Cc}\p{Cf}\p{Cs}]/u.test(input.path))
	)
		return `path must be an absolute file or folder path of at most ${PATH_LIMIT} UTF-8 bytes, without control characters, format characters or unpaired surrogates.`;
	return undefined;
}

function unmatched(input: ShowInput, resolution: Resolution): ShowOutcome {
	if (resolution.candidates?.length)
		return {
			ok: false,
			error: `"${input.app}" matches several applications; name one of them exactly.`,
			candidates: resolution.candidates,
		};
	return { ok: false, error: `No application on this Mac matches "${input.app}".` };
}

function launchProblem(launch: ShowContext["launch"], presentation: AppPaneBuild["presentation"]): string | undefined {
	if (!launch) return "Launch requires interactive Pi in an exact local Rex pane. No pane was created.";
	if (presentation !== 1)
		return "This App Pane build does not support the presentation check. Use /apps update before launching.";
}

function selectorProblem(input: ShowInput, app: AppEntry): string | undefined {
	if (input.url !== undefined && !app.browser)
		return `${app.name} is not a browser that a pane can open at an address.`;
	if (input.path !== undefined && app.browser) return `${app.name} is a browser. Use url instead of path.`;
}

function showArguments(executable: string, app: AppEntry, input: ShowInput): string[] {
	const argv = [executable, ...(app.browser ? [] : ["--window-isolation-v1"]), "--app", app.path];
	if (input.url !== undefined) argv.push("--url", input.url);
	if (input.window !== undefined) argv.push("--window", input.window.trim());
	if (input.path !== undefined) argv.push("--path", input.path);
	return argv;
}

export async function runShow(input: ShowInput, context: ShowContext): Promise<ShowOutcome> {
	const problem = requestProblem(input);
	if (problem) return { ok: false, error: problem };
	const build = await context.installedBuild();
	if (!build) return { ok: false, error: context.install() };
	if (build.windowIsolation !== 1)
		return { ok: false, error: "This App Pane build does not support window isolation. Use /apps update before use." };
	if (input.action === "launch") {
		const error = launchProblem(context.launch, build.presentation);
		if (error) return { ok: false, error };
	}
	const executable = join(context.app, EXECUTABLE);
	let resolution: Resolution;
	try {
		resolution = await context.resolve(executable, input.app.trim(), context.signal);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `App Pane could not look up applications: ${reason}` };
	}
	const found = resolution.app;
	if (!found) return unmatched(input, resolution);
	const unsupported = selectorProblem(input, found);
	if (unsupported) return { ok: false, error: unsupported };
	const show = showArguments(executable, found, input);
	const label = paneLabel(found.name);
	if (input.action === "launch" && context.launch) return { ok: true, launch: await context.launch(show, label) };
	return { ok: true, app: found, show, label };
}

function describeWindow(app: AppEntry, selector: string | undefined): string {
	const attach = selector === "--window";
	if (app.browser) {
		const window = attach ? "the existing window that you named" : "a new window of this browser";
		return `${app.name} (${app.running ? "running" : "not running; the pane starts it"}). The pane shows ${window}. Closing the pane ${attach ? "puts the window back where it was" : "closes that window"}; closing the window closes the pane.`;
	}
	if (attach) {
		return `The pane requests an attachment to the named window of ${app.name}. The app must already be running. The pane restores the window when it closes if it can still verify the window's identity.`;
	}
	const target = selector === "--path" ? "at the requested path" : "with a blank text document";
	return `The pane requests a fresh, isolated window of ${app.name} ${target}. If App Pane cannot establish isolation, it refuses to use an existing window.`;
}

export function outcomeText(outcome: ShowOutcome): string {
	if (!outcome.ok) {
		const names = outcome.candidates?.map((entry) => `${entry.name} (${entry.path})`).join("; ");
		return names ? `${outcome.error} Candidates: ${names}.` : outcome.error;
	}
	if ("launch" in outcome) return launchText(outcome.launch);
	const { app } = outcome;
	const selector = outcome.show[app.browser ? 3 : 4];
	const browserWindow = app.browser && selector !== "--window";
	return [
		`show: ${JSON.stringify(outcome.show)}`,
		`label: ${outcome.label}`,
		describeWindow(app, selector),
		"Use this exact show as the program of a new split to the right of your pane, with no target and without taking focus, set to close when its program ends, unless the operator names another placement.",
		...(browserWindow
			? [
					"Keep the new pane's ID. To open another tab, send :tab or :tab <http(s) URL> and Enter to that exact pane, even when another window has focus, and check the pane's reply; do not use a system URL opener or a keyboard shortcut. For page actions, use the browser tools on a tab in the browser window ID that the pane shows.",
				]
			: []),
	].join("\n");
}

const isEntry = (value: unknown): value is AppEntry =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as AppEntry).name === "string" &&
	typeof (value as AppEntry).path === "string" &&
	(value as AppEntry).path.startsWith("/") &&
	typeof (value as AppEntry).running === "boolean" &&
	typeof (value as AppEntry).browser === "boolean" &&
	((value as AppEntry).bundleIdentifier === undefined || typeof (value as AppEntry).bundleIdentifier === "string");

/** Runs the installed program with arguments that print one JSON value, within five seconds. */
function runJson(executable: string, args: string[], signal?: AbortSignal): Promise<unknown> {
	return new Promise((resolve, reject) => {
		execFile(
			executable,
			args,
			{ timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) },
			(error, stdout) => {
				if (error) return reject(error);
				try {
					resolve(JSON.parse(stdout));
				} catch {
					reject(new Error("App Pane printed no JSON."));
				}
			},
		);
	});
}

export async function resolveWith(executable: string, text: string, signal?: AbortSignal): Promise<Resolution> {
	const value = await runJson(executable, ["--resolve", text], signal);
	if (typeof value !== "object" || value === null) throw new Error("App Pane printed an invalid answer.");
	const { app, candidates } = value as Resolution;
	return {
		...(isEntry(app) ? { app } : {}),
		...(Array.isArray(candidates) ? { candidates: candidates.filter(isEntry).slice(0, 8) } : {}),
	};
}
