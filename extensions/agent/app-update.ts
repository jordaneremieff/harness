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
const script = fileURLToPath(new URL("./native/build.mts", import.meta.url));

function reportBusy(ui: Observer): void {
	ui.notify("Agent app update is already running; the installed app stays until it ends.", "info");
}

async function reportFailure(app: string, ui: Observer, failure: string): Promise<void> {
	const log = `${app}.update.log`;
	const hasLog = (await lstat(log).catch(() => undefined))?.isFile();
	const previous = existsSync(app) ? "; the previous app stays installed" : "";
	ui.notify(
		`Agent app update ${failure}${previous}. The delivery owner must repair the update.${hasLog ? ` Build log: ${log}.` : ""}`,
		"error",
	);
}

async function install(app: string, ui: Observer, explicit: boolean): Promise<void> {
	const child = spawn(process.execPath, [script, "update", app, explicit ? "explicit" : "auto"], {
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
		if (code === INSTALL_UNCHANGED) return;
		if (code === INSTALL_BUSY) {
			if (explicit) reportBusy(ui);
		} else if (code === INSTALL_NOT_RETRIED) {
			await reportFailure(app, ui, "failed earlier for these sources and was not retried");
		} else if (code === 0 && (await readAgentAppBuild(app))) {
			ui.notify("Agent app is up to date; /agent new opens it.", "info");
		} else {
			await reportFailure(app, ui, `failed: ${reason}`);
		}
	} finally {
		if (started) ui.status();
	}
}

/** Keeps the installed Agent app built from the sources this Pi process loaded; see native app updates. */
export class AgentAppUpdater {
	private launching = false;

	async check(app: string, ui: Observer, explicit = false): Promise<void> {
		if (!isAbsolute(app) || !app.endsWith(".app")) {
			ui.notify("The Agent app path must be an absolute .app path.", "warning");
			return;
		}
		if (this.launching) {
			if (explicit) reportBusy(ui);
			return;
		}
		this.launching = true;
		try {
			await install(app, ui, explicit);
		} catch (error) {
			await reportFailure(app, ui, `failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.launching = false;
		}
	}
}
