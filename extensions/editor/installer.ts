import { execFileSync } from "node:child_process";
import {
	accessSync,
	appendFileSync,
	constants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { buildEditorApp, editorSourceDigest, executableInApp, recordInApp } from "./native/build.mts";

const native = fileURLToPath(new URL("./native/", import.meta.url));

/** Full command lines of the running processes. */
type RunningCommands = () => readonly string[];

function runningCommands(): readonly string[] {
	return execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).split("\n");
}

const slotName = /^[0-9a-f]{64}$/;
function removeUnusedSlots(apps: string, current: string, running: RunningCommands): void {
	let commands: readonly string[];
	let names: string[];
	try {
		commands = running();
		names = readdirSync(apps);
	} catch {
		return;
	}
	const present = new Set(names);
	for (const name of names) {
		if (name === current || !slotName.test(name) || present.has(`${name}.lock`)) continue;
		const slot = join(apps, name);
		const app = join(slot, "Editor.app");
		try {
			if (appInUse(app, commands)) continue;
			removeSlot(slot, app, name, running);
		} catch {
			// Cleanup never prevents use of the current build.
		}
	}
}

function appInUse(app: string, commands: readonly string[]): boolean {
	const canonical = realpathSync(app);
	return commands.some((command) => command.includes(`${app}/`) || command.includes(`${canonical}/`));
}

function removeSlot(slot: string, app: string, digest: string, running: RunningCommands): void {
	const before = lstat(slot);
	if (!before?.isDirectory() || !owned(before) || lstat(`${slot}.lock`)) return;
	const release = lockfile.lockSync(slot, { retries: 0 });
	try {
		const now = lstat(slot);
		if (!now?.isDirectory() || !sameEntry(before, now) || !ownedBundle(app, digest)) return;
		if (readdirSync(slot).some((child) => child !== "Editor.app" && child !== "build.log")) return;
		const log = lstat(join(slot, "build.log"));
		if (log && (!log.isFile() || !owned(log))) return;
		if (!appInUse(app, running())) rmSync(slot, { recursive: true, force: true });
	} finally {
		release();
	}
}

function lstat(path: string) {
	return lstatSync(path, { throwIfNoEntry: false });
}

type Entry = NonNullable<ReturnType<typeof lstat>>;
const owned = (entry: Entry) => entry.uid === process.getuid?.() && (entry.mode & 0o022) === 0;
const sameEntry = (a: Entry, b: Entry) => a.dev === b.dev && a.ino === b.ino;

function ownedBundle(app: string, digest: string): Entry | undefined {
	try {
		const bundle = lstat(app);
		if (!bundle?.isDirectory() || !owned(bundle)) return;
		const record = join(app, recordInApp);
		const info = lstat(record);
		if (!info?.isFile() || !owned(info) || info.size > 1024) return;
		if (realpathSync(record) !== join(realpathSync(app), recordInApp)) return;
		if (JSON.parse(readFileSync(record, "utf8"))?.sourceDigest === digest) return bundle;
	} catch {
		return;
	}
}

function matches(app: string, digest: string): boolean {
	if (!ownedBundle(app, digest)) return false;
	try {
		const executable = join(app, executableInApp);
		if (!lstat(executable)?.isFile()) return false;
		accessSync(executable, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

class RepairBlocked extends Error {}

type Repair = (staged: string, backup: string) => void;

function repairBundle(app: string, digest: string, running: RunningCommands): Repair {
	const slot = dirname(app);
	const apps = dirname(slot);
	const verify = () => {
		const cache = lstat(apps),
			directory = lstat(slot),
			bundle = ownedBundle(app, digest);
		if (!bundle || !cache?.isDirectory() || !owned(cache) || !directory?.isDirectory() || !owned(directory)) {
			throw new RepairBlocked(`Editor did not repair ${app}: bundle ownership is unverified.`);
		}
		let inUse: boolean;
		try {
			inUse = appInUse(app, running());
		} catch {
			throw new RepairBlocked(`Editor did not repair ${app}: process use is unverified.`);
		}
		if (inUse) throw new RepairBlocked(`Editor did not repair ${app}: the app is in use.`);
		return { cache, directory, bundle };
	};
	const original = verify();
	return (staged, backup) => {
		const current = verify();
		if (
			!sameEntry(original.cache, current.cache) ||
			!sameEntry(original.directory, current.directory) ||
			!sameEntry(original.bundle, current.bundle) ||
			matches(app, digest)
		) {
			throw new RepairBlocked(`Editor did not repair ${app}: the bundle changed.`);
		}
		renameSync(app, backup);
		try {
			if (lstat(app)) throw Error("The replacement path is occupied.");
			renameSync(staged, app);
		} catch (error) {
			try {
				if (lstat(app)) throw Error("The replacement path is occupied.");
				renameSync(backup, app);
			} catch {
				throw new RepairBlocked(`Editor did not replace ${app}. The original bundle stays at ${backup}.`);
			}
			throw error;
		}
	};
}

async function buildInSlot(
	app: string,
	sources: string,
	digest: string,
	build: typeof buildEditorApp,
	hasLock: () => boolean,
	paneAppearance: string,
	repair?: Repair,
) {
	const slot = dirname(app);
	const stage = mkdtempSync(join(slot, ".stage-"));
	const stagedApp = join(stage, "Editor.app");
	const log = join(stage, "build.log");
	const lastLog = join(slot, "build.log");
	const backup = join(stage, "previous.app");
	let published = false;
	try {
		writeFileSync(log, "", { mode: 0o600 });
		await build({ sources, app: stagedApp, scratch: join(stage, "swift"), log, digest, paneAppearance });
		if (!hasLock()) throw new Error("The cache lock was lost during the build.");
		if (!matches(stagedApp, digest)) throw new Error("The build did not produce an executable Editor app.");
		renameSync(log, lastLog);
		if (repair) repair(stagedApp, backup);
		else renameSync(stagedApp, app);
		published = true;
	} catch (error) {
		if (lstat(log)) {
			appendFileSync(log, `${error instanceof Error ? error.message : String(error)}\n`);
			renameSync(log, lastLog);
		}
		if (error instanceof RepairBlocked) throw error;
		throw new Error(`Editor did not build. See ${lastLog} and run /editor again.`, { cause: error });
	} finally {
		if (published || !lstat(backup)) rmSync(stage, { recursive: true, force: true });
	}
}

export function editorAppInstaller(
	sources = native,
	build = buildEditorApp,
	running: RunningCommands = runningCommands,
): (agentDir: string) => Promise<string> {
	return async (agentDir) => {
		const digest = editorSourceDigest(sources);
		const apps = resolve(agentDir, "editor-apps");
		const slot = join(apps, digest);
		const app = join(slot, "Editor.app");
		const executable = join(app, executableInApp);
		if (matches(app, digest)) return executable;
		mkdirSync(slot, { recursive: true, mode: 0o700 });

		let compromised = false;
		const release = await lockfile
			.lock(slot, {
				stale: 30_000,
				retries: { retries: 210, factor: 1, minTimeout: 750, maxTimeout: 750 },
				onCompromised: () => {
					compromised = true;
				},
			})
			.catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ELOCKED") throw error;
				throw new Error("Another Pi process is still building Editor. Run /editor again after that build ends.");
			});
		try {
			if (matches(app, digest)) return executable;
			const repair = lstat(app) ? repairBundle(app, digest, running) : undefined;
			await buildInSlot(
				app,
				sources,
				digest,
				build,
				() => !compromised,
				resolve(agentDir, "pane-appearance.json"),
				repair,
			);
			removeUnusedSlots(apps, digest, running);
			return executable;
		} finally {
			if (!compromised) await release();
		}
	};
}

export const ensureEditorApp = editorAppInstaller();
