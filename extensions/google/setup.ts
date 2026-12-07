import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { arch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ensurePrivateDir, readSnapshot, replacePrivateFile, sha256 } from "./files.ts";
import { ACCOUNT_FILE, GoogleRuntime, gwsEnvironment, managedBuild, SCOPES } from "./gws.ts";
import { GWS_RELEASE, type Release, releaseUrl, reportsGwsVersion } from "./release.ts";
import { GoogleError } from "./result.ts";
import { type Environment, managedExecutable, readSettings } from "./settings.ts";

const SERVICES = ["gmail", "drive", "sheets", "calendar", "docs", "slides", "tasks"] as const;
type Service = (typeof SERVICES)[number];
type Access = "read" | "write";

const READ_SCOPES: Record<Service, string[]> = {
	gmail: [SCOPES.gmailRead],
	drive: [SCOPES.driveRead],
	sheets: [SCOPES.sheetsRead],
	calendar: [SCOPES.calendarListRead, SCOPES.calendarEventsRead, SCOPES.calendarAclRead],
	docs: [SCOPES.docsRead],
	slides: [SCOPES.slidesRead],
	tasks: [SCOPES.tasksRead],
};
const WRITE_SCOPES: Record<Service, string[]> = {
	gmail: [SCOPES.gmailModify],
	drive: [SCOPES.drive],
	sheets: [SCOPES.sheets],
	calendar: [SCOPES.calendar],
	docs: [SCOPES.docs],
	slides: [SCOPES.slidesRead],
	tasks: [SCOPES.tasks],
};
const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
const RELEASE_INFO_MAX_BYTES = 256 * 1024;
const CLIENT_MAX_BYTES = 64 * 1024;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;

type LoginStream = "stdout" | "stderr";

export type SetupDeps = {
	fetch: typeof fetch;
	platformKey: string;
	release: Release;
	log: (line: string, kind?: "sign-in" | "sign-in-output") => void;
	observeLogin?: (chunk: Buffer, stream: LoginStream) => void;
	openUrl: (url: string) => void;
};

export function productionDeps(log: SetupDeps["log"]): SetupDeps {
	return {
		fetch: globalThis.fetch,
		platformKey: `${platform()}-${arch()}`,
		release: GWS_RELEASE,
		log,
		openUrl: (url) => {
			spawn("/usr/bin/open", [url], { shell: false, stdio: "ignore" }).on("error", () => undefined);
		},
	};
}

/**
 * Write scopes include read access, so each service needs only one scope set. Slides has no write
 * tool, so its write access asks for the read scope.
 */
export function scopesFor(services: readonly Service[], access: Access): string[] {
	const table = access === "write" ? WRITE_SCOPES : READ_SCOPES;
	return [...new Set(services.flatMap((service) => table[service]))];
}

type RunResult = { code: number | null; stdout: string; stderr: string };

function runCommand(
	executable: string,
	args: string[],
	options: {
		env: NodeJS.ProcessEnv;
		cwd?: string;
		timeoutMs: number;
		onLine?: (line: string) => void;
		onChunk?: SetupDeps["observeLogin"];
	},
): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(executable, args, {
			shell: false,
			env: options.env,
			cwd: options.cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const capture = () => ({ decoder: new StringDecoder("utf8"), output: "", line: "" as string | null });
		const streams = { stdout: capture(), stderr: capture() };
		const captureLimit = 65_536;
		const extendLine = (stream: ReturnType<typeof capture>, piece: string) => {
			if (stream.line === null) return;
			stream.line = stream.line.length + piece.length <= captureLimit ? stream.line + piece : null;
		};
		const append = (stream: ReturnType<typeof capture>, text: string, end = false) => {
			stream.output = (stream.output + text).slice(-captureLimit);
			if (!options.onLine) return;
			const lines = (end ? `${text}\n` : text).split("\n");
			const tail = lines.pop() ?? "";
			for (const piece of lines) {
				extendLine(stream, piece);
				if (stream.line?.trim()) options.onLine(stream.line.replace(/\r$/, ""));
				stream.line = "";
			}
			extendLine(stream, tail);
		};
		const forward = (chunk: Buffer, sink: LoginStream) => {
			const stream = streams[sink];
			append(stream, stream.decoder.write(chunk));
			options.onChunk?.(chunk, sink);
		};
		const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => forward(chunk, "stdout"));
		child.stderr.on("data", (chunk: Buffer) => forward(chunk, "stderr"));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(new GoogleError("SPAWN_ERROR", `Could not start ${executable}: ${error.message}`));
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			for (const stream of Object.values(streams)) append(stream, stream.decoder.end(), true);
			resolve({ code, stdout: streams.stdout.output, stderr: streams.stderr.output });
		});
	});
}

async function reportsVersion(executable: string, version: string): Promise<boolean> {
	const present = await lstat(executable).catch(() => undefined);
	if (!present?.isFile()) return false;
	const result = await runCommand(executable, ["--version"], {
		env: { PATH: "/usr/bin:/bin", HOME: "/" },
		timeoutMs: COMMAND_TIMEOUT_MS,
	}).catch(() => undefined);
	return result?.code === 0 && reportsGwsVersion(result.stdout, version);
}

async function downloadBytes(
	fetch: typeof globalThis.fetch,
	url: string,
	maxBytes: number,
	label: string,
	headers?: HeadersInit,
	signal?: AbortSignal,
): Promise<Buffer> {
	const deadline = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
	const response = await fetch(url, { headers, signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
	const reader = response.body?.getReader();
	const overLimit = () => new GoogleError("DOWNLOAD_FAILED", `${label} exceeds the size limit.`);
	try {
		if (!response.ok) throw new GoogleError("DOWNLOAD_FAILED", `${label} returned HTTP ${response.status}.`, true);
		if (Number(response.headers.get("content-length")) > maxBytes) throw overLimit();
		if (!reader) return Buffer.alloc(0);
		const buffer = Buffer.allocUnsafe(maxBytes);
		let bytes = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const next = bytes + value.byteLength;
			if (next > maxBytes) throw overLimit();
			buffer.set(value, bytes);
			bytes = next;
		}
		return buffer.subarray(0, bytes);
	} catch (error) {
		void reader?.cancel().catch(() => undefined);
		throw error;
	} finally {
		reader?.releaseLock();
	}
}

/** Install the pinned gws release at `executable` unless it already reports the pinned version. */
export async function installGws(
	executable: string,
	deps: SetupDeps,
	options: { signal?: AbortSignal; checkDestination?: () => Promise<unknown> } = {},
): Promise<{ installed: boolean }> {
	const { release } = deps;
	const { signal, checkDestination } = options;
	signal?.throwIfAborted();
	await checkDestination?.();
	if (await reportsVersion(executable, release.version)) return { installed: false };
	const asset = release.assets[deps.platformKey];
	if (!asset)
		throw new GoogleError(
			"UNSUPPORTED_PLATFORM",
			`No pinned gws ${release.version} archive exists for ${deps.platformKey}.`,
		);
	deps.log(`Downloading gws ${release.version} (${asset.name}).`);
	const archive = await downloadBytes(
		deps.fetch,
		releaseUrl(release.version, asset.name),
		ARCHIVE_MAX_BYTES,
		"The gws download",
		undefined,
		signal,
	);
	if (sha256(archive) !== asset.sha256)
		throw new GoogleError("CHECKSUM_MISMATCH", "The gws archive does not match its pinned SHA-256 digest.");
	await checkDestination?.();
	signal?.throwIfAborted();
	await mkdir(dirname(executable), { recursive: true, mode: 0o755 });
	const staging = await mkdtemp(join(dirname(executable), ".install-"));
	try {
		const archivePath = join(staging, asset.name);
		await writeFile(archivePath, archive, { mode: 0o600 });
		const extracted = await runCommand("/usr/bin/tar", ["-xzf", archivePath, "-C", staging, "./gws"], {
			env: { PATH: "/usr/bin:/bin" },
			timeoutMs: COMMAND_TIMEOUT_MS,
		});
		if (extracted.code !== 0)
			throw new GoogleError("INSTALL_FAILED", `tar could not extract gws: ${extracted.stderr.trim()}`);
		if (!(await reportsVersion(join(staging, "gws"), release.version)))
			throw new GoogleError("INSTALL_FAILED", `The extracted gws does not report version ${release.version}.`);
		await checkDestination?.();
		signal?.throwIfAborted();
		await rename(join(staging, "gws"), executable);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
	deps.log(`Installed gws ${release.version}.`);
	return { installed: true };
}

export function googleToolRuntime(
	agentDir: string,
	env: Environment = process.env,
	deps: SetupDeps = productionDeps(() => undefined),
): GoogleRuntime {
	return new GoogleRuntime(agentDir, env, async (executable, signal) => {
		await installGws(executable, deps, { signal, checkDestination: () => managedBuild(agentDir) });
	});
}

/** Copy a Google Cloud Desktop app OAuth client into the gws configuration directory. */
export async function importClient(configDir: string, source: string): Promise<void> {
	const { bytes } = await readSnapshot(resolve(source), CLIENT_MAX_BYTES);
	const value: unknown = JSON.parse(bytes.toString("utf8"));
	const installed = value && typeof value === "object" ? (value as Record<string, unknown>).installed : undefined;
	const client = installed && typeof installed === "object" ? (installed as Record<string, unknown>) : undefined;
	if (typeof client?.client_id !== "string" || typeof client.client_secret !== "string")
		throw new GoogleError("INVALID_ARGUMENT", "The client file must be a Google Cloud Desktop app OAuth client JSON.");
	await ensurePrivateDir(configDir);
	await replacePrivateFile(join(configDir, "client_secret.json"), Buffer.from(`${JSON.stringify(value)}\n`));
}

type Paths = { executable: string; configDir: string; stateDir: string; managed: boolean };

function paths(agentDir: string, env: Environment): Paths {
	const { values } = readSettings({ agentDir, env });
	const managed = managedExecutable(agentDir);
	const executable = values.executable ?? managed;
	return {
		executable,
		configDir: values.configDir,
		stateDir: join(values.configDir, "pi-extension"),
		managed: executable === managed,
	};
}

async function authStatus(executable: string, env: NodeJS.ProcessEnv, stateDir: string) {
	const result = await runCommand(executable, ["auth", "status"], {
		env,
		cwd: stateDir,
		timeoutMs: COMMAND_TIMEOUT_MS,
	});
	const value: unknown = result.code === 0 ? JSON.parse(result.stdout) : undefined;
	const status = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	return {
		user: typeof status.user === "string" ? status.user : undefined,
		scopes: Array.isArray(status.scopes)
			? status.scopes.filter((item): item is string => typeof item === "string")
			: [],
	};
}

type SetupOptions = {
	agentDir: string;
	env: Environment;
	client?: string;
	account?: string;
	services: readonly Service[];
	access: Access;
};

type SetupReport = { executable: string; installed: boolean; account: string; scopes: string[] };

/**
 * Install gws when the managed copy is used, import the OAuth client, sign in with the scopes for the chosen
 * services, and record the signed-in account. Sign-in opens Google's consent page in the browser.
 */
export async function setup(options: SetupOptions, deps: SetupDeps): Promise<SetupReport> {
	const target = paths(options.agentDir, options.env);
	const { installed } = target.managed ? await installGws(target.executable, deps) : { installed: false };
	if (!target.managed && !(await reportsVersion(target.executable, deps.release.version)))
		throw new GoogleError(
			"BACKEND_VERSION_MISMATCH",
			`The configured gws executable does not report version ${deps.release.version}.`,
		);
	if (options.client) await importClient(target.configDir, options.client);
	const client = await lstat(join(target.configDir, "client_secret.json")).catch(() => undefined);
	if (!client?.isFile())
		throw new GoogleError("SETUP_REQUIRED", "Pass --client with the Desktop app OAuth client JSON file.");
	await ensurePrivateDir(target.stateDir);
	const env = gwsEnvironment(options.env, target.configDir, target.stateDir);
	const scopes = scopesFor(options.services, options.access);
	await runCommand(target.executable, ["auth", "logout"], { env, cwd: target.stateDir, timeoutMs: COMMAND_TIMEOUT_MS });
	deps.log("Opening Google sign-in. Approve access in the browser.", "sign-in");
	const login = await runCommand(target.executable, ["auth", "login", "--scopes", scopes.join(",")], {
		env,
		cwd: target.stateDir,
		timeoutMs: LOGIN_TIMEOUT_MS,
		onChunk: deps.observeLogin,
		onLine: (line) => {
			deps.log(line, "sign-in-output");
			const url = /^\s*(https:\/\/accounts\.google\.com\/\S+)\s*$/.exec(line)?.[1];
			if (url) deps.openUrl(url);
		},
	});
	if (login.code !== 0)
		throw new GoogleError(
			"AUTH_REQUIRED",
			`gws sign-in failed: ${login.stderr.trim() || `exit ${String(login.code)}`}`,
		);
	const status = await authStatus(target.executable, env, target.stateDir);
	if (!status.user) throw new GoogleError("AUTH_STATUS_UNAVAILABLE", "gws did not report the signed-in account.");
	if (options.account && status.user.toLowerCase() !== options.account.toLowerCase()) {
		const message = `Signed in as ${status.user}, not ${options.account}.`;
		try {
			await clearLocalSignIn(target, env);
		} catch (error) {
			throw new GoogleError("WRONG_ACCOUNT", `${message} Local sign-out failed: ${String(error)}`);
		}
		throw new GoogleError(
			"WRONG_ACCOUNT",
			`${message} Signed out locally. Run setup again and choose ${options.account}.`,
		);
	}
	await replacePrivateFile(
		join(target.stateDir, ACCOUNT_FILE),
		Buffer.from(`${JSON.stringify({ account: status.user })}\n`),
	);
	return { executable: target.executable, installed, account: status.user, scopes: status.scopes };
}

export type UpdateReport = { executable: string; pinned: string; installed: boolean; latest?: string };

/** Install the pinned gws release if it is missing or damaged, and report the newest upstream release. */
export async function update(options: { agentDir: string; env: Environment }, deps: SetupDeps): Promise<UpdateReport> {
	const target = paths(options.agentDir, options.env);
	if (!target.managed)
		throw new GoogleError(
			"CONFIG_ERROR",
			"google.executable points outside the managed install; update that copy yourself.",
		);
	const { installed } = await installGws(target.executable, deps);
	const latest = await downloadBytes(
		deps.fetch,
		"https://api.github.com/repos/googleworkspace/cli/releases/latest",
		RELEASE_INFO_MAX_BYTES,
		"The gws release information",
		{ accept: "application/vnd.github+json" },
	)
		.then((bytes) => (JSON.parse(bytes.toString("utf8")) as { tag_name?: unknown }).tag_name)
		.catch(() => undefined);
	return {
		executable: target.executable,
		pinned: deps.release.version,
		installed,
		...(typeof latest === "string" ? { latest: latest.replace(/^v/, "") } : {}),
	};
}

/** Remove the local gws credentials. The grant at Google stays until it is removed in the Google Account. */
export async function logout(options: { agentDir: string; env: Environment }): Promise<void> {
	const target = paths(options.agentDir, options.env);
	await ensurePrivateDir(target.stateDir);
	await clearLocalSignIn(target, gwsEnvironment(options.env, target.configDir, target.stateDir));
}

async function clearLocalSignIn(target: Paths, env: NodeJS.ProcessEnv): Promise<void> {
	const result = await runCommand(target.executable, ["auth", "logout"], {
		env,
		cwd: target.stateDir,
		timeoutMs: COMMAND_TIMEOUT_MS,
	});
	if (result.code !== 0) throw new GoogleError("BACKEND_ERROR", `gws auth logout failed: ${result.stderr.trim()}`);
	await rm(join(target.stateDir, ACCOUNT_FILE), { force: true });
}

export function parseSetupArgs(words: string[]): {
	client?: string;
	account?: string;
	services: Service[];
	access: Access;
} {
	const values: Record<string, string> = {};
	for (let index = 0; index < words.length; index += 2) {
		const flag = words[index];
		const value = words[index + 1];
		if (!["--client", "--account", "--services", "--access"].includes(flag) || value === undefined)
			throw new GoogleError(
				"INVALID_ARGUMENT",
				`Unknown or incomplete option ${flag ?? ""}. Use --client, --account, --services and --access.`,
			);
		values[flag.slice(2)] = value;
	}
	const services = (values.services ?? SERVICES.join(",")).split(",").map((item) => item.trim());
	const unknown = services.filter((item) => !(SERVICES as readonly string[]).includes(item));
	if (unknown.length)
		throw new GoogleError("INVALID_ARGUMENT", `Unknown services: ${unknown.join(", ")}. Use ${SERVICES.join(", ")}.`);
	const access = values.access ?? "read";
	if (access !== "read" && access !== "write")
		throw new GoogleError("INVALID_ARGUMENT", "--access takes read or write.");
	return { client: values.client, account: values.account, services: services as Service[], access };
}
