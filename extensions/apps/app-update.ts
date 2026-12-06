import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXECUTABLE, INSTALL_BUSY, INSTALL_NOT_RETRIED, INSTALL_UNCHANGED } from "./native/build.mts";

export interface Observer {
	notify(text: string, level: "info" | "warning" | "error"): void;
	status(text?: string): void;
}
const script = fileURLToPath(new URL("./native/build.mts", import.meta.url));

function busyNotice(ui: Observer): void {
	ui.notify("App Pane app update is already running; the installed app stays until it ends.", "info");
}

function regularFile(path: string): boolean {
	try {
		return lstatSync(path).isFile();
	} catch {
		return false;
	}
}

function failureNotice(ui: Observer, reason: string, app: string, earlier = false): void {
	const failure = earlier ? "failed earlier for these sources and was not retried" : `failed: ${reason}`;
	const installed = regularFile(join(app, EXECUTABLE)) ? "; the previous app stays installed" : "";
	const log = `${app}.update.log`;
	const retry = regularFile(log) ? `See ${log} and run` : "Run";
	ui.notify(`App Pane app update ${failure}${installed}. ${retry} /apps update to try again.`, "error");
}

async function install(app: string, ui: Observer, start: typeof spawn, explicit: boolean): Promise<void> {
	const log = `${app}.update.log`;
	const child = start(process.execPath, [script, "update", app, explicit ? "explicit" : "auto"], {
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
			ui.status("App Pane update");
			ui.notify(`App Pane app update started in the background; log: ${log}.`, "info");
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
			if (explicit) busyNotice(ui);
		} else if (code === INSTALL_NOT_RETRIED) {
			failureNotice(ui, reason, app, true);
		} else if (code === 0) {
			ui.notify("App Pane app is up to date; open a new pane to use it.", "info");
		} else {
			failureNotice(ui, reason, app);
		}
	} finally {
		if (started) ui.status();
	}
}

/** Starts a detached check against the installed App Pane without delaying Pi. */
export class AppPaneUpdater {
	private statusOwner: symbol | undefined;
	private readonly start: typeof spawn;

	constructor(start: typeof spawn = spawn) {
		this.start = start;
	}

	async check(app: string, ui: Observer, explicit = false): Promise<void> {
		if (process.platform !== "darwin") {
			if (explicit) ui.notify("App panes require macOS.", "warning");
			return;
		}
		const owner = Symbol();
		const status = (text?: string) => {
			if (text) this.statusOwner = owner;
			if (this.statusOwner !== owner) return;
			if (!text) this.statusOwner = undefined;
			ui.status(text);
		};
		try {
			await install(app, { notify: ui.notify, status }, this.start, explicit);
		} catch (error) {
			failureNotice(ui, error instanceof Error ? error.message : String(error), app);
		}
	}
}
