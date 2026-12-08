import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";

const directory = dirname(fileURLToPath(import.meta.url));
const shared = "../../../native-pane";
const exec = promisify(execFile);
export const INSTALL_BUSY = 75;
export const INSTALL_UNCHANGED = 76;
export const INSTALL_NOT_RETRIED = 77;
const lockOptions = { realpath: false, stale: 30_000 };
const transientRetryDelay = 250;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const sharedInputs = [`${shared}/Package.swift`, `${shared}/Sources`];
const buildInputs = ["build.mts", "Package.swift", "Sources", ...sharedInputs];
type GitSource = { commit: string; modified: boolean };
export type AppPaneBuild = {
	contract: 1;
	appPane: 1;
	presentation?: 1;
	windowIsolation?: 1;
	sourceDigest: string;
	source: string;
	git?: GitSource;
};
type Log = (text: string) => void;
const stderr: Log = (text) => {
	process.stderr.write(text);
};
export const EXECUTABLE = "Contents/MacOS/AppPane";
const bundleId = "local.harness.app-pane";

function files(root: string, directory: string): string[] {
	return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
		if (entry.name.startsWith(".")) return [];
		const path = join(directory, entry.name);
		return entry.isDirectory() ? files(root, path) : entry.isFile() ? [path] : [];
	});
}

/** The digest of every input of the build: this script, both package manifests and their sources. */
export function sourceDigest(root = directory): string {
	const hash = createHash("sha256");
	const inputs = [
		"build.mts",
		"Package.swift",
		`${shared}/Package.swift`,
		...files(root, "Sources"),
		...files(root, `${shared}/Sources`),
	];
	for (const path of inputs.sort())
		hash
			.update(`${path}\0`)
			.update(readFileSync(join(root, path)))
			.update("\0");
	return `sha256:${hash.digest("hex")}`;
}

async function git(root: string, args: string[]): Promise<string | undefined> {
	const result = await exec("git", ["--no-optional-locks", ...args], {
		cwd: root,
		timeout: 5_000,
		killSignal: "SIGKILL",
		maxBuffer: 128 * 1024,
	}).catch(() => undefined);
	return result?.stdout.trim();
}

async function gitSource(root: string): Promise<GitSource | undefined> {
	const commit = await git(root, ["rev-parse", "--verify", "HEAD"]);
	if (!commit || !commitPattern.test(commit)) return;
	const status = await git(root, ["status", "--porcelain", "--untracked-files=all", "--", ...buildInputs]);
	if (status !== undefined) return { commit, modified: status !== "" };
}

function parseGit(value: unknown): GitSource | undefined {
	if (!value || typeof value !== "object" || !("commit" in value) || !("modified" in value)) return;
	if (typeof value.commit === "string" && commitPattern.test(value.commit) && typeof value.modified === "boolean") {
		return { commit: value.commit, modified: value.modified };
	}
}

export async function readAppPaneBuild(app: string): Promise<AppPaneBuild | undefined> {
	try {
		const executable = join(app, EXECUTABLE);
		if (!(await stat(executable)).isFile()) return undefined;
		await access(executable, constants.X_OK);
		const manifest = join(app, "Contents/Resources/build.json");
		const info = await stat(manifest);
		if (!info.isFile() || info.size > 8192) return undefined;
		const record = JSON.parse(await readFile(manifest, "utf8")) as Partial<AppPaneBuild> | null;
		if (
			record?.contract !== 1 ||
			record.appPane !== 1 ||
			typeof record.source !== "string" ||
			!isAbsolute(record.source) ||
			typeof record.sourceDigest !== "string" ||
			!digestPattern.test(record.sourceDigest)
		)
			return;
		const git = parseGit(record.git);
		return {
			contract: 1,
			appPane: 1,
			...(record.presentation === 1 ? { presentation: 1 } : {}),
			...(record.windowIsolation === 1 ? { windowIsolation: 1 } : {}),
			source: record.source,
			sourceDigest: record.sourceDigest,
			...(git ? { git } : {}),
		};
	} catch {
		return undefined;
	}
}

async function keepInstalled(root: string, app: string, current: AppPaneBuild): Promise<boolean> {
	const installed = await readAppPaneBuild(app);
	if (installed?.sourceDigest === current.sourceDigest) return true;
	const old = current.git;
	const newer = installed?.git;
	if (!old || !newer || old.modified || newer.modified || old.commit === newer.commit) return false;
	return (await git(root, ["merge-base", "--is-ancestor", old.commit, newer.commit])) !== undefined;
}

type Execute = (
	command: string,
	args: string[],
	options: ExecFileOptionsWithStringEncoding,
) => Promise<{ stdout: string; stderr: string }>;
type Run = (command: string, args: string[], timeout: number) => Promise<string>;

async function run(
	command: string,
	args: string[],
	cwd = directory,
	timeout = 300_000,
	log = stderr,
	execute: Execute = exec,
): Promise<string> {
	try {
		const result = await execute(command, args, {
			cwd,
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: 4 * 1024 * 1024,
			encoding: "utf8",
		});
		if (result.stderr) log(result.stderr);
		return result.stdout.trim();
	} catch (error) {
		if (error && typeof error === "object" && "stdout" in error) log(String(error.stdout));
		if (error && typeof error === "object" && "stderr" in error) log(String(error.stderr));
		throw error;
	}
}

async function test(): Promise<void> {
	const framework = join(await run("xcode-select", ["-p"], directory, 5_000), "Library/Developer/Frameworks");
	const args = ["test", "--no-parallel"];
	if (existsSync(join(framework, "Testing.framework")))
		args.push(
			"-Xswiftc",
			"-F",
			"-Xswiftc",
			framework,
			"-Xswiftc",
			"-Xfrontend",
			"-Xswiftc",
			"-disable-cross-import-overlays",
			"-Xlinker",
			"-F",
			"-Xlinker",
			framework,
			"-Xlinker",
			"-rpath",
			"-Xlinker",
			framework,
		);
	console.log(await run("swift", args));
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>App Pane</string>
<key>CFBundleExecutable</key><string>AppPane</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
<key>NSAppleEventsUsageDescription</key><string>Open tabs in the browser window shown in this pane, and close the window when the pane closes.</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`;
const plistTool = "/usr/libexec/PlistBuddy";

async function stage(
	app: string,
	scratch: string,
	root: string,
	build: AppPaneBuild,
	run: Run,
	log: Log,
): Promise<void> {
	const flags = ["build", "-c", "release", "--product", "AppPane", "--scratch-path", scratch];
	log(`${await run("swift", flags, 300_000)}\n`);
	const binary = join(await run("swift", [...flags, "--show-bin-path"], 15_000), "AppPane");
	const resources = join(app, "Contents/Resources");
	mkdirSync(dirname(join(app, EXECUTABLE)), { recursive: true });
	mkdirSync(resources, { recursive: true });
	copyFileSync(binary, join(app, EXECUTABLE));
	if (build.sourceDigest !== sourceDigest(root)) throw new Error("App Pane sources changed during the build.");
	writeFileSync(join(resources, "build.json"), `${JSON.stringify(build)}\n`);
	writeFileSync(join(app, "Contents/Info.plist"), plist);
	await run("codesign", ["--force", "--sign", "-", app], 20_000);
}

async function verifyDestination(app: string, run: Run): Promise<void> {
	if (!existsSync(app)) return;
	const identity = await run(plistTool, ["-c", "Print CFBundleIdentifier", join(app, "Contents/Info.plist")], 5_000);
	if (identity !== bundleId) throw new Error(`Refusing to replace another app: ${app}`);
}

export function swap(staged: string, app: string, log = stderr): void {
	const previous = `${staged}.previous`;
	const replacing = existsSync(app);
	if (replacing) renameSync(app, previous);
	try {
		renameSync(staged, app);
	} catch (error) {
		if (replacing) renameSync(previous, app);
		throw error;
	}
	if (replacing) {
		try {
			rmSync(previous, { recursive: true });
		} catch (error) {
			log(`App Pane was replaced, but the previous bundle could not be removed: ${String(error)}\n`);
		}
	}
}

function scratchPath(app: string): string {
	return join(dirname(app), `.${basename(app)}-swift`);
}

function failedDigest(path: string): string | undefined {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.size !== 72) return;
			const digest = readFileSync(fd, "utf8").trim();
			if (digestPattern.test(digest)) return digest;
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function saveFailure(path: string, digest: string): void {
	const temporary = `${path}.${randomUUID()}`;
	try {
		writeFileSync(temporary, `${digest}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function openLog(app: string): number {
	const fd = openSync(
		`${app}.update.log`,
		constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		0o600,
	);
	if (fstatSync(fd).isFile()) return fd;
	closeSync(fd);
	throw new Error("The App Pane build log must be a regular file.");
}

function installRunner(cwd: string, log: Log, retryAvailable: boolean, execute?: Execute): Run {
	return async (command, args, timeout) => {
		const attempt = () => run(command, args, cwd, timeout, log, execute);
		try {
			return await attempt();
		} catch (error) {
			const failure = error as NodeJS.ErrnoException | undefined | null;
			if (!retryAvailable || failure?.code !== "EAGAIN" || failure.syscall !== `spawn ${command}`) throw error;
			retryAvailable = false;
			log(`Retrying ${command} once after a transient process-start failure.\n`);
			await delay(transientRetryDelay);
			return attempt();
		}
	};
}

function reason(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").slice(0, 512);
}

function warn(error: unknown, log: Log): void {
	log(`${reason(error)}\n`);
}

type Update = { explicit: boolean; background?: boolean; started?(): void; root?: string; execute?: Execute };

async function loadedBuild(root: string): Promise<AppPaneBuild> {
	const digest = sourceDigest(root);
	const git = await gitSource(root);
	return {
		contract: 1,
		appPane: 1,
		presentation: 1,
		windowIsolation: 1,
		sourceDigest: digest,
		source: resolve(root, "../../.."),
		...(git ? { git } : {}),
	};
}

async function skipInstall(root: string, app: string, build: AppPaneBuild): Promise<number | undefined> {
	if (await keepInstalled(root, app, build)) return INSTALL_UNCHANGED;
	if (failedDigest(`${app}.update.failed`) === build.sourceDigest) return INSTALL_NOT_RETRIED;
}

async function buildUnderLock(app: string, root: string, build: AppPaneBuild, options: Update): Promise<number> {
	const failure = `${app}.update.failed`;
	const staged = join(dirname(app), `.app-pane-stage-${randomUUID()}.app`);
	let fd: number | undefined;
	const log: Log = (text) => {
		if (fd === undefined) stderr(text);
		else {
			try {
				writeSync(fd, text);
			} catch (error) {
				warn(error, stderr);
			}
		}
	};
	try {
		if (options.background) fd = openLog(app);
		options.started?.();
		log(`App Pane build for ${build.sourceDigest}\n`);
		const run = installRunner(root, log, options.background === true, options.execute);
		await verifyDestination(app, run);
		await stage(staged, scratchPath(app), root, build, run, log);
		swap(staged, app, log);
	} catch (error) {
		warn(error, log);
		try {
			saveFailure(failure, build.sourceDigest);
		} catch (writeError) {
			warn(writeError, log);
		}
		throw error;
	} finally {
		try {
			rmSync(staged, { recursive: true, force: true });
		} catch (error) {
			warn(error, log);
		}
		if (fd !== undefined) closeSync(fd);
	}
	try {
		rmSync(failure, { force: true });
	} catch (error) {
		warn(error, stderr);
	}
	return 0;
}

export async function updateAppPane(app: string, options: Update): Promise<number> {
	if (!isAbsolute(app) || !app.endsWith(".app")) throw new Error("Use an absolute path ending in .app.");
	if (await lockfile.check(app, lockOptions)) return INSTALL_BUSY;
	const root = options.root ?? directory;
	const build = await loadedBuild(root);
	if (!options.explicit) {
		const skip = await skipInstall(root, app, build);
		if (skip !== undefined) return skip;
	}
	mkdirSync(dirname(app), { recursive: true, mode: 0o700 });
	let release: () => Promise<void>;
	try {
		release = await lockfile.lock(app, lockOptions);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOCKED") return INSTALL_BUSY;
		throw error;
	}
	try {
		if (!options.explicit) {
			const skip = await skipInstall(root, app, build);
			if (skip !== undefined) return skip;
		}
		return await buildUnderLock(app, root, build, options);
	} finally {
		await release().catch((error) => warn(error, stderr));
	}
}

function report(message: { kind: "started" } | { kind: "failure"; reason: string }): void {
	if (process.connected) process.send?.(message, () => {});
}

async function backgroundInstall(app: string, explicit: boolean): Promise<number> {
	try {
		return await updateAppPane(app, { explicit, background: true, started: () => report({ kind: "started" }) });
	} catch (error) {
		report({ kind: "failure", reason: reason(error) });
		return 1;
	}
}

async function main(args: string[]): Promise<number> {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	if (args[0] === "test" && args.length === 1) {
		await test();
		return 0;
	}
	if (args[0] === "build" && args.length === 1) {
		return updateAppPane(join(directory, ".build", "AppPane.app"), { explicit: true });
	}
	if (args[0] === "install" && args.length <= 2) {
		return updateAppPane(args[1] ?? join(agentDir, "apps", "AppPane.app"), { explicit: true });
	}
	if (args[0] === "update" && args.length === 3 && (args[2] === "auto" || args[2] === "explicit")) {
		return backgroundInstall(args[1], args[2] === "explicit");
	}
	throw new Error("usage: node build.mts build | install [absolute app path] | test");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
