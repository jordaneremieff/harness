import { execFile } from "node:child_process";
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
import { stripTypeScriptTypes } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
const buildPaths = ["build.mts", "Package.swift", "Sources", "web", `${shared}/Package.swift`, `${shared}/Sources`];
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
type GitSource = { commit: string; modified: boolean };
export type AgentAppBuild = { contract: 1; agentApp: 1; sourceDigest: string; source: string; git?: GitSource };
type Log = (text: string) => void;
type Execute = (
	command: string,
	args: string[],
	options: { cwd: string; timeout: number; killSignal: "SIGKILL"; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;
const stderr: Log = (text) => {
	process.stderr.write(text);
};

function files(root: string, directory: string): string[] {
	return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
		if (entry.name.startsWith(".")) return [];
		const path = join(directory, entry.name);
		return entry.isDirectory() ? files(root, path) : entry.isFile() ? [path] : [];
	});
}
function webSources(root: string): string[] {
	return files(root, "web").filter(
		(path) => /\.(?:html|css|ts|js|png|woff2)$/u.test(path) && !path.endsWith(".d.ts") && !path.endsWith(".test.mts"),
	);
}
export function sourceDigest(root = directory): string {
	const hash = createHash("sha256");
	const inputs = [
		"build.mts",
		"Package.swift",
		`${shared}/Package.swift`,
		...files(root, "Sources"),
		...webSources(root),
		...files(root, `${shared}/Sources`),
	];
	for (const path of inputs.sort())
		hash
			.update(`${path}\0`)
			.update(readFileSync(join(root, path)))
			.update("\0");
	return `sha256:${hash.digest("hex")}`;
}

async function git(args: string[]): Promise<string | undefined> {
	const result = await exec("git", ["--no-optional-locks", ...args], {
		cwd: directory,
		timeout: 5_000,
		killSignal: "SIGKILL",
		maxBuffer: 128 * 1024,
	}).catch(() => undefined);
	return result?.stdout.trim();
}

async function gitSource(): Promise<GitSource | undefined> {
	const commit = await git(["rev-parse", "--verify", "HEAD"]);
	if (!commit || !commitPattern.test(commit)) return;
	const status = await git([
		"status",
		"--porcelain",
		"--untracked-files=all",
		"--ignored=matching",
		"--",
		...buildPaths,
	]);
	if (status !== undefined) return { commit, modified: status !== "" };
}

function parseGit(value: unknown): GitSource | undefined {
	if (
		value &&
		typeof value === "object" &&
		"commit" in value &&
		"modified" in value &&
		typeof value.commit === "string" &&
		commitPattern.test(value.commit) &&
		typeof value.modified === "boolean"
	)
		return { commit: value.commit, modified: value.modified };
}

export async function readAgentAppBuild(app: string): Promise<AgentAppBuild | undefined> {
	try {
		const binary = join(app, executable);
		if (!(await stat(binary)).isFile()) return undefined;
		await access(binary, constants.X_OK);
		const manifest = join(app, "Contents/Resources/build.json");
		const info = await stat(manifest);
		if (!info.isFile() || info.size > 8192) return undefined;
		const record = JSON.parse(await readFile(manifest, "utf8")) as Partial<AgentAppBuild> | null;
		if (
			record?.contract !== 1 ||
			record.agentApp !== 1 ||
			typeof record.source !== "string" ||
			!isAbsolute(record.source) ||
			typeof record.sourceDigest !== "string" ||
			!digestPattern.test(record.sourceDigest)
		)
			return undefined;
		const git = parseGit(record.git);
		return {
			contract: 1,
			agentApp: 1,
			source: record.source,
			sourceDigest: record.sourceDigest,
			...(git ? { git } : {}),
		};
	} catch {
		return undefined;
	}
}

async function keepInstalled(installed: AgentAppBuild | undefined, current: GitSource | undefined): Promise<boolean> {
	const newer = installed?.git;
	if (!current || !newer || current.modified || newer.modified || current.commit === newer.commit) return false;
	return (await git(["merge-base", "--is-ancestor", current.commit, newer.commit])) !== undefined;
}

async function run(
	command: string,
	args: string[],
	cwd = directory,
	timeout = 180_000,
	log = stderr,
	execute: Execute = exec,
): Promise<string> {
	try {
		const result = await execute(command, args, { cwd, timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
		if (result.stderr) log(result.stderr);
		return result.stdout.trim();
	} catch (error) {
		if (error && typeof error === "object" && "stdout" in error) log(String(error.stdout));
		if (error && typeof error === "object" && "stderr" in error) log(String(error.stderr));
		throw error;
	}
}

function retryBuildSpawn(execute: Execute, log: Log): Execute {
	let used = false;
	return async (command, args, options) => {
		try {
			return await execute(command, args, options);
		} catch (error) {
			const failure = error as (NodeJS.ErrnoException & { path?: string }) | undefined;
			// Node's spawn error identifies a command that never started.
			if (used || failure?.code !== "EAGAIN" || failure.syscall !== `spawn ${command}` || failure.path !== command)
				throw error;
			used = true;
			log(`Could not start ${command} (EAGAIN); retrying the command once.\n`);
			await delay(250);
			return execute(command, args, options);
		}
	};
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
	for (const target of [join(directory, shared), directory]) console.log(await run("swift", args, target));
}

function stageWeb(resources: string): void {
	for (const path of webSources(directory)) {
		const target = join(resources, path.replace(/\.ts$/u, ".js"));
		const source = join(directory, path);
		mkdirSync(dirname(target), { recursive: true });
		if (path.endsWith(".ts")) {
			const script = stripTypeScriptTypes(readFileSync(source, "utf8"), { mode: "strip" });
			writeFileSync(target, script.replace(/(["'])(\.\.?\/[^"'\s]+)\.ts\1/gu, "$1$2.js$1"));
		} else copyFileSync(source, target);
	}
}

const executable = "Contents/MacOS/AgentApp";
const bundleId = "local.harness.agent-app";
const checkout = resolve(directory, "../../..");
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>Agent</string>
<key>CFBundleExecutable</key><string>AgentApp</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`;
const plistTool = "/usr/libexec/PlistBuddy";
async function stage(app: string, scratch: string, build: AgentAppBuild, execute: Execute, log?: Log): Promise<void> {
	const flags = ["build", "-c", "release", "--product", "AgentApp", "--scratch-path", scratch];
	const output = await run("swift", flags, directory, 180_000, log, execute);
	if (log) log(`${output}\n`);
	else console.log(output);
	const binary = join(await run("swift", [...flags, "--show-bin-path"], directory, 15_000, log, execute), "AgentApp");
	const resources = join(app, "Contents/Resources");
	mkdirSync(dirname(join(app, executable)), { recursive: true });
	copyFileSync(binary, join(app, executable));
	stageWeb(resources);
	if (build.sourceDigest !== sourceDigest()) throw new Error("Agent app sources changed during the build.");
	writeFileSync(join(resources, "build.json"), `${JSON.stringify(build)}\n`);
	writeFileSync(join(app, "Contents/Info.plist"), plist);
	await run("codesign", ["--force", "--sign", "-", app], directory, 20_000, log, execute);
}
async function verifyDestination(app: string, execute: Execute, log: Log): Promise<void> {
	if (!existsSync(app)) return;
	const identity = await run(
		plistTool,
		["-c", "Print CFBundleIdentifier", join(app, "Contents/Info.plist")],
		directory,
		5_000,
		log,
		execute,
	);
	if (identity !== bundleId) throw new Error(`Refusing to replace another app: ${app}`);
}
function swap(staged: string, app: string, log: Log): void {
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
			log(`The Agent app was replaced, but the previous bundle could not be removed: ${String(error)}\n`);
		}
	}
}
function readFailure(path: string): string | null | undefined {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.size !== 72) return null;
			const text = readFileSync(fd, "utf8");
			const digest = text.slice(0, -1);
			return text.endsWith("\n") && digestPattern.test(digest) ? digest : null;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	}
}

function recordFailure(path: string, digest: string): void {
	const temporary = `${path}.${randomUUID()}`;
	writeFileSync(temporary, `${digest}\n`, { flag: "wx", mode: 0o600 });
	try {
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
	try {
		if (!fstatSync(fd).isFile()) throw new Error("The Agent app build log must be a regular file.");
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function report(message: { kind: "started" } | { kind: "failure"; reason: string }): void {
	if (process.connected) process.send?.(message, () => {});
}

function bestEffort(action: () => void, message: string, log: Log): void {
	try {
		action();
	} catch (error) {
		log(`${message}: ${String(error)}\n`);
	}
}

async function buildUnderLock(
	app: string,
	build: AgentAppBuild,
	background: boolean,
	failure: string | null | undefined,
	execute: Execute,
) {
	const parent = dirname(app);
	const staged = join(parent, `.agent-app-stage-${randomUUID()}.app`);
	const failurePath = `${app}.update.failed`;
	let fd: number | undefined;
	const log: Log = (text) => {
		if (fd === undefined) stderr(text);
		else {
			try {
				writeSync(fd, text);
			} catch (error) {
				stderr(`${String(error)}\n`);
			}
		}
	};
	try {
		if (background) {
			fd = openLog(app);
			report({ kind: "started" });
			log(`Agent app build for ${build.sourceDigest}\n`);
		}
		const buildExecute = background ? retryBuildSpawn(execute, log) : execute;
		await verifyDestination(app, buildExecute, log);
		await stage(
			staged,
			join(parent, `.${app.slice(parent.length + 1)}-swift`),
			build,
			buildExecute,
			background ? log : undefined,
		);
		swap(staged, app, log);
		if (typeof failure === "string")
			bestEffort(() => rmSync(failurePath, { force: true }), "Could not clear the Agent app failure record", log);
		if (background) log(`Built ${app}\n`);
		else console.log(`Built ${app}`);
	} catch (error) {
		if (background) {
			log(`${String(error)}\n`);
			// Leave unrecognised records untouched.
			if (failure !== null)
				bestEffort(
					() => recordFailure(failurePath, build.sourceDigest),
					"Could not save the Agent app failure record",
					log,
				);
		}
		throw error;
	} finally {
		bestEffort(() => rmSync(staged, { recursive: true, force: true }), "Could not remove the staged Agent app", log);
		const logFile = fd;
		if (logFile !== undefined) bestEffort(() => closeSync(logFile), "Could not close the Agent app build log", stderr);
	}
}

export async function installAgentApp(
	app: string,
	mode?: "auto" | "explicit" | "wait",
	execute: Execute = exec,
): Promise<number> {
	if (!isAbsolute(app) || !app.endsWith(".app")) throw new Error("Use an absolute path ending in .app.");
	mkdirSync(dirname(app), { recursive: true, mode: 0o700 });
	let release: () => Promise<void>;
	try {
		// "wait" is an automatic install that waits up to three minutes for another install to end.
		const retries = mode === "wait" ? { retries: 180, factor: 1, minTimeout: 1000, maxTimeout: 1000 } : 0;
		release = await lockfile.lock(app, { realpath: false, stale: 30_000, retries });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOCKED") return INSTALL_BUSY;
		throw error;
	}
	try {
		const digest = sourceDigest();
		const automatic = mode === "auto" || mode === "wait";
		const installed = automatic ? await readAgentAppBuild(app) : undefined;
		if (installed?.sourceDigest === digest) return INSTALL_UNCHANGED;
		const git = await gitSource();
		if (automatic && (await keepInstalled(installed, git))) return INSTALL_UNCHANGED;
		const failure = readFailure(`${app}.update.failed`);
		if (automatic && failure === digest) return INSTALL_NOT_RETRIED;
		const build: AgentAppBuild = {
			contract: 1,
			agentApp: 1,
			sourceDigest: digest,
			source: checkout,
			...(git ? { git } : {}),
		};
		await buildUnderLock(app, build, mode !== undefined, failure, execute);
		return 0;
	} finally {
		await release().catch((error) => stderr(`Could not release the Agent app install lock: ${String(error)}\n`));
	}
}

async function backgroundInstall(args: string[]): Promise<number> {
	const [app, mode] = args;
	try {
		if (!app || args.length !== 2 || (mode !== "auto" && mode !== "explicit" && mode !== "wait"))
			throw new Error("Invalid Agent app update request.");
		return await installAgentApp(app, mode);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		report({ kind: "failure", reason: reason.replace(/\s+/gu, " ").slice(0, 512) });
		return 1;
	}
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

async function main(args: string[]): Promise<number> {
	const output = resolve(process.env.AGENT_APP_BUILD_DIR || join(directory, ".build"));
	const app = join(output, "AgentApp.app");
	if (args[0] === "update") return backgroundInstall(args.slice(1));
	const agentDir = defaultAgentDir();
	if (args[0] === "test" && args.length === 1) {
		await test();
		return 0;
	}
	if (args[0] === "build" && args.length === 1) return installAgentApp(app);
	if (args[0] === "install" && args.length <= 2)
		return installAgentApp(args[1] ?? join(agentDir, "agent-app", "AgentApp.app"));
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
