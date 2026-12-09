/**
 * Entry of the Agent app's backend. The native app starts it with the Node that runs Pi and
 * speaks one JSON line per message on stdin and stdout; stderr carries diagnostics only. It loads
 * Pi's peer packages from the managed install before any module that imports them.
 */
import { accessSync, constants, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const peers = new Set([
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-agent-core",
]);

/** Pi's agent directory: `PI_CODING_AGENT_DIR`, otherwise `~/.pi/agent`, as Pi's own configuration resolves it. */
function agentDirectory(env: NodeJS.ProcessEnv): string {
	const home = env.HOME || homedir();
	const configured = env.PI_CODING_AGENT_DIR;
	if (!configured) return join(home, ".pi", "agent");
	return configured === "~" || configured.startsWith("~/") ? join(home, configured.slice(1)) : configured;
}

/**
 * The managed launcher is under <agent-home>/bin; its sibling install owns releases.
 * Resolution order: `PI_MANAGED_INSTALL_ROOT`, the launcher on `PATH`, then the
 * install under Pi's agent directory. The last step serves terminals started
 * without an interactive shell, such as multiplexer panes and launchers, whose
 * `PATH` lacks the launcher.
 */
export function managedRelease(env: NodeJS.ProcessEnv = process.env): { root: string; anchor: string } {
	let root = env.PI_MANAGED_INSTALL_ROOT;
	if (!root) {
		for (const directory of (env.PATH ?? "").split(delimiter)) {
			const launcher = join(directory, "pi");
			try {
				accessSync(launcher, constants.X_OK);
				const candidate = join(dirname(dirname(realpathSync(launcher))), "install");
				accessSync(join(candidate, "current-version"), constants.R_OK);
				root = candidate;
				break;
			} catch {
				/* Continue through PATH to the managed launcher. */
			}
		}
	}
	if (!root) {
		const candidate = join(agentDirectory(env), "install");
		try {
			accessSync(join(candidate, "current-version"), constants.R_OK);
			root = candidate;
		} catch {
			/* No managed install under the agent directory. */
		}
	}
	if (!root)
		throw new Error(
			"Managed Pi install not found. Set PI_MANAGED_INSTALL_ROOT to its install directory, put the managed pi launcher on PATH, or keep the install under Pi's agent directory.",
		);
	root = realpathSync(resolve(root));
	const version = readFileSync(join(root, "current-version"), "utf8").trim();
	if (!/^[a-zA-Z0-9_+.-]+$/.test(version) || version === "." || version === "..")
		throw new Error("Managed Pi current-version is invalid");
	const release = join(root, "releases", version);
	accessSync(join(release, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), constants.R_OK);
	return { root, anchor: pathToFileURL(join(release, "entry.mjs")).href };
}

export function installPeerResolver(anchor: string): { deregister(): void } {
	return registerHooks({
		resolve(specifier, context, nextResolve) {
			if ([...peers].some((peer) => specifier === peer || specifier.startsWith(`${peer}/`)))
				return nextResolve(specifier, { ...context, parentURL: anchor });
			return nextResolve(specifier, context);
		},
	});
}

/** The captured Rex pane that opened the app, as Pi passed it. */
function parseOrigin(text: string): Record<string, unknown> {
	let origin: unknown;
	try {
		origin = JSON.parse(text);
	} catch {
		origin = undefined;
	}
	if (origin === null || typeof origin !== "object" || Array.isArray(origin))
		throw new Error("--origin takes the JSON of a captured Rex pane.");
	return origin as Record<string, unknown>;
}

export function parseBackendArgs(args: readonly string[]): {
	owner: string;
	cwd: string;
	agentDir?: string;
	sessionsDir?: string;
	origin?: Record<string, unknown>;
} {
	const value = (name: string) => {
		const index = args.indexOf(name);
		return index < 0 ? undefined : args[index + 1];
	};
	const owner = value("--owner");
	const cwd = value("--cwd");
	const agentDir = value("--agent-dir");
	const sessionsDir = value("--sessions-dir");
	const originText = value("--origin");
	if (!owner || !/^[A-Za-z0-9:._-]{1,256}$/u.test(owner)) throw new Error("--owner takes the opening session ID.");
	if (!cwd || !isAbsolute(cwd)) throw new Error("--cwd takes an absolute directory.");
	if (agentDir !== undefined && !isAbsolute(agentDir)) throw new Error("--agent-dir takes an absolute directory.");
	if (sessionsDir !== undefined && !isAbsolute(sessionsDir))
		throw new Error("--sessions-dir takes an absolute directory.");
	const origin = originText === undefined ? undefined : parseOrigin(originText);
	return {
		owner,
		cwd,
		...(agentDir === undefined ? {} : { agentDir }),
		...(sessionsDir === undefined ? {} : { sessionsDir }),
		...(origin === undefined ? {} : { origin }),
	};
}

async function run(args: readonly string[]): Promise<void> {
	const { owner, cwd, agentDir: given, sessionsDir, origin } = parseBackendArgs(args);
	const [
		{ getAgentDir, getPackageDir },
		{ AgentManager },
		runtime,
		preferences,
		{ newAgentDefaults },
		{ AppSession, RequestLines },
		{ AppRoster },
		{ claimWindow, rememberAgent, rememberedAgent },
		{ AppControls },
		{ AppViews },
		{ AppThreads },
		{ AppEfforts },
		{ formatPrimaryObservation },
	] = await Promise.all([
		import("@earendil-works/pi-coding-agent"),
		import("./manager.ts"),
		import("./app-runtime.ts"),
		import("./agent-preferences.ts"),
		import("./new-agent.ts"),
		import("./app-session.ts"),
		import("./app-roster.ts"),
		import("./app-window.ts"),
		import("./app-controls.ts"),
		import("./app-views.ts"),
		import("./app-threads.ts"),
		import("./app-efforts.ts"),
		import("./primary-observation.ts"),
	]);
	const restoreWarnings = runtime.suppressProcessWarnings();
	const agentDir = given ?? process.env.PI_AGENT_DIR ?? getAgentDir();
	const root = resolve(sessionsDir ?? process.env.PI_AGENT_SESSIONS_DIR ?? join(agentDir, "agent-sessions"));
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const creation = await runtime.creationServices(agentDir);
	if (!creation) throw new Error("The model catalogue could not load, so this app cannot create agents.");
	const manager = new AgentManager({ root: realpathSync(root), agentDir, packageDir: getPackageDir() });
	const controller = new runtime.AppController({ manager, caller: { id: owner, cwd }, creation });
	const write = (message: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const collaborate = (input: Record<string, unknown>) =>
		manager.collaborate({ ...input, origin: "operator" }, controller.caller);
	const roster = new AppRoster({
		source: controller.source,
		owner,
		taskTargets: () => manager.dashboardTaskTargets(owner),
		collaborate,
		readLineage: (id) => manager.status(id),
		emit: (view) => session.roster(view),
	});
	const window = await claimWindow(agentDir, owner, (route) => session.route(route));
	const session: InstanceType<typeof AppSession> = new AppSession({
		controller,
		creation,
		owner,
		roster,
		controls: new AppControls(controller, (id) => roster.listed(id)?.title ?? id),
		views: new AppViews(controller, origin),
		threads: new AppThreads(collaborate, (id) => roster.titleFor(id), owner),
		efforts: new AppEfforts({
			awareness: () => manager.awareness(owner, cwd),
			observe: async (id) => formatPrimaryObservation(await manager.observePrimary(id, { view: "activity" })),
			submit: (id, text) =>
				manager.control("submit", { sessionId: id, message: text, origin: "operator" }, controller.caller),
		}),
		...(window.initial ? { route: window.initial } : {}),
		...(rememberedAgent(agentDir, owner) ? { remembered: rememberedAgent(agentDir, owner) } : {}),
		remember: (id) => rememberAgent(agentDir, owner, id),
		write,
		defaults: async () =>
			newAgentDefaults(preferences.readAgentPreferences(agentDir, creation.catalog), {
				cwd,
				ownership: "The agent answers in its own conversation, which this window shows.",
				models: creation.available ? await creation.available() : creation.catalog.getModels?.(),
				checkInMinutes: 0,
				unsupported: ["checkIn"],
			}),
	});
	// A closed window may leave no reader; writes after that must not end the work in progress.
	process.stdout.on("error", () => {});
	process.stderr.on("error", () => {});
	const lines = new RequestLines();
	const pending = new Set<Promise<void>>();
	const handle = (line: string) => {
		const task = session.handle(line).finally(() => pending.delete(task));
		pending.add(task);
	};
	process.stdin.setEncoding("utf8");
	try {
		// The window closing ends stdin; requests already admitted finish before the backend exits.
		for await (const chunk of process.stdin) for (const line of lines.push(chunk as string)) handle(line);
		for (const line of lines.end()) handle(line);
		await Promise.allSettled(pending);
	} finally {
		window.close();
		roster.close();
		session.unwatch();
		await controller.close();
		restoreWarnings();
	}
}

export async function appBackendMain(args = process.argv.slice(2)): Promise<void> {
	// Pi's agent directory decides where the managed install is found and what the backend reads.
	const given = parseBackendArgs(args).agentDir;
	if (given) process.env.PI_CODING_AGENT_DIR = given;
	const hook = installPeerResolver(managedRelease().anchor);
	try {
		await run(args);
	} finally {
		hook.deregister();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
	await appBackendMain().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
