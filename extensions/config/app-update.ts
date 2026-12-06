import { spawn } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { INSTALL_BUSY, INSTALL_NOT_RETRIED, INSTALL_UNCHANGED, readConfigBuild } from "./native/build.mts";

export { readConfigBuild } from "./native/build.mts";

interface Observer {
	notify(text: string, level: "info" | "warning" | "error"): void;
	status(text?: string): void;
}
const script = fileURLToPath(new URL("./native/build.mts", import.meta.url));

function reportBusy(ui: Observer): void {
	ui.notify("Config app update is already running; the installed app stays until it ends.", "info");
}

function reportFailure(app: string, ui: Observer, failure: string): void {
	ui.notify(
		`Config app update ${failure}; the previous app stays installed. See ${app}.update.log and run /config update to try again.`,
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
			ui.status("Config update");
			ui.notify(`Config app update started in the background; log: ${app}.update.log.`, "info");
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
			reportFailure(app, ui, "failed earlier for these sources and was not retried");
		} else if (code === 0 && (await readConfigBuild(app))) {
			ui.notify("Config app is up to date; open a new pane to use it.", "info");
		} else {
			reportFailure(app, ui, `failed: ${reason}`);
		}
	} finally {
		if (started) ui.status();
	}
}

export class ConfigUpdater {
	private launching = false;

	async check(app: string, ui: Observer, explicit = false): Promise<void> {
		if (process.platform !== "darwin") {
			if (explicit) ui.notify("The Config app requires macOS.", "warning");
			return;
		}
		if (!isAbsolute(app) || !app.endsWith(".app")) {
			ui.notify("The Config app path must be an absolute .app path.", "warning");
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
			reportFailure(app, ui, `failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.launching = false;
		}
	}
}
