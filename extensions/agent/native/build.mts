import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";

const directory = dirname(fileURLToPath(import.meta.url));
const shared = "../../../native-pane";
const exec = promisify(execFile);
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
function bestEffort(action: () => void, message: string, log: Log): void {
	try {
		action();
	} catch (error) {
		log(`${message}: ${String(error)}\n`);
	}
}

async function buildUnderLock(app: string, build: AgentAppBuild, execute: Execute) {
	const parent = dirname(app);
	const staged = join(parent, `.agent-app-stage-${randomUUID()}.app`);
	try {
		await verifyDestination(app, execute, stderr);
		await stage(staged, join(parent, `.${app.slice(parent.length + 1)}-swift`), build, execute);
		swap(staged, app, stderr);
		console.log(`Built ${app}`);
	} finally {
		bestEffort(() => rmSync(staged, { recursive: true, force: true }), "Could not remove the staged Agent app", stderr);
	}
}

/** Builds the app from these sources and puts it at `app`; another install holding the lock refuses. */
export async function installAgentApp(app: string, execute: Execute = exec): Promise<number> {
	if (!isAbsolute(app) || !app.endsWith(".app")) throw new Error("Use an absolute path ending in .app.");
	mkdirSync(dirname(app), { recursive: true, mode: 0o700 });
	let release: () => Promise<void>;
	try {
		release = await lockfile.lock(app, { realpath: false, stale: 30_000 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOCKED") throw new Error(`Another install of ${app} is running.`);
		throw error;
	}
	try {
		const git = await gitSource();
		const build: AgentAppBuild = {
			contract: 1,
			agentApp: 1,
			sourceDigest: sourceDigest(),
			source: checkout,
			...(git ? { git } : {}),
		};
		await buildUnderLock(app, build, execute);
		return 0;
	} finally {
		await release().catch((error) => stderr(`Could not release the Agent app install lock: ${String(error)}\n`));
	}
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

async function main(args: string[]): Promise<number> {
	const output = resolve(process.env.AGENT_APP_BUILD_DIR || join(directory, ".build"));
	const app = join(output, "AgentApp.app");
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
