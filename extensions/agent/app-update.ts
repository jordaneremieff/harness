/**
 * Keeps the installed Agent app built from the sources this Pi process loaded, under the native
 * app update convention: a detached builder installs it in the background, with its own lock,
 * failure record, log and notices. `/agent new` waits for an install that runs and opens the app
 * when it ends.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { INSTALL_BUSY, INSTALL_NOT_RETRIED, INSTALL_UNCHANGED, readAgentAppBuild } from "./native/build.mts";

interface Observer {
	notify(text: string, level: "info" | "warning" | "error"): void;
	status(text?: string): void;
}

/** How an install ended. `failed` carries the reason and the log path when the log exists. */
export type InstallOutcome =
	| { readonly kind: "unchanged" | "installed" | "busy" }
	| { readonly kind: "failed"; readonly reason: string; readonly log?: string };

/** "auto" checks first; "explicit" rebuilds; "wait" checks first and waits for another install's lock. */
export type InstallMode = "auto" | "explicit" | "wait";

const script = fileURLToPath(new URL("./native/build.mts", import.meta.url));

function reportBusy(ui: Observer): void {
	ui.notify("Agent app update is already running; the installed app stays until it ends.", "info");
}

async function failed(app: string, reason: string): Promise<InstallOutcome> {
	const log = `${app}.update.log`;
	const hasLog = (await lstat(log).catch(() => undefined))?.isFile();
	return { kind: "failed", reason, ...(hasLog ? { log } : {}) };
}

/** The failure notice: the reason, whether the previous app stays, and where the log is. */
export function failureText(app: string, outcome: Extract<InstallOutcome, { kind: "failed" }>): string {
	const previous = existsSync(app) ? "; the previous app stays installed" : "";
	return `Agent app update ${outcome.reason}${previous}. Run /agent update to retry.${outcome.log ? ` Build log: ${outcome.log}.` : ""}`;
}

async function install(app: string, ui: Observer, mode: InstallMode): Promise<InstallOutcome> {
	const child = spawn(process.execPath, [script, "update", app, mode], {
		detached: true,
		cwd: dirname(script),
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	let started = false;
	let reason = "the builder exited without an install receipt";
	child.on("message", (value: unknown) => {
		if (!value || typeof value !== "object" || !("kind" in value)) return;
		if (value.kind === "started" && !started) {
			started = true;
			ui.status("Agent app update");
			ui.notify(`Agent app update started in the background; log: ${app}.update.log.`, "info");
		}
		if (value.kind === "failure" && "reason" in value && typeof value.reason === "string") reason = value.reason;
	});
	const finished = new Promise<number | null>((resolve) => {
		child.once("error", (error) => {
			reason = error.message;
			resolve(null);
		});
		child.once("close", resolve);
	});
	child.unref();
	child.channel?.unref();
	try {
		const code = await finished;
		if (code === INSTALL_UNCHANGED) return { kind: "unchanged" };
		if (code === INSTALL_BUSY) return { kind: "busy" };
		if (code === INSTALL_NOT_RETRIED) return failed(app, "failed earlier for these sources and was not retried");
		if (code === 0 && (await readAgentAppBuild(app))) return { kind: "installed" };
		return failed(app, `failed: ${reason}`);
	} finally {
		if (started) ui.status();
	}
}

export class AgentAppUpdater {
	private running?: Promise<InstallOutcome>;
	private readonly run: typeof install;

	/** `run` replaces the detached builder in tests. */
	constructor(run: typeof install = install) {
		this.run = run;
	}

	/** The install this process runs now, if any. */
	get current(): Promise<InstallOutcome> | undefined {
		return this.running;
	}

	/** One install at a time in this process; its outcome is also reported as notices. */
	check(app: string, ui: Observer, mode: InstallMode = "auto"): Promise<InstallOutcome> {
		if (!isAbsolute(app) || !app.endsWith(".app"))
			return Promise.resolve({ kind: "failed", reason: "needs an absolute .app path" });
		if (this.running) {
			if (mode === "explicit") reportBusy(ui);
			return this.running;
		}
		const running = this.run(app, ui, mode)
			.catch((error: unknown) => failed(app, `failed: ${error instanceof Error ? error.message : String(error)}`))
			.then((outcome) => {
				if (outcome.kind === "failed") ui.notify(failureText(app, outcome), "error");
				else if (outcome.kind === "installed") ui.notify("Agent app is up to date; /agent new opens it.", "info");
				else if (outcome.kind === "busy" && mode === "explicit") reportBusy(ui);
				return outcome;
			})
			.finally(() => {
				if (this.running === running) this.running = undefined;
			});
		this.running = running;
		return running;
	}
}
