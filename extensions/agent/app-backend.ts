/**
 * Entry of the New agent app's backend. The native app starts it with the Node that runs Pi and
 * speaks one JSON line per message on stdin and stdout; stderr carries diagnostics only. It loads
 * Pi's peer packages from the managed install, as the attached terminal does.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installPeerResolver, managedRelease } from "./terminal.ts";

export function parseBackendArgs(args: readonly string[]): {
	owner: string;
	cwd: string;
	agentDir?: string;
	sessionsDir?: string;
} {
	const value = (name: string) => {
		const index = args.indexOf(name);
		return index < 0 ? undefined : args[index + 1];
	};
	const owner = value("--owner");
	const cwd = value("--cwd");
	const agentDir = value("--agent-dir");
	const sessionsDir = value("--sessions-dir");
	if (!owner || !/^[A-Za-z0-9:._-]{1,256}$/u.test(owner)) throw new Error("--owner takes the opening session ID.");
	if (!cwd || !isAbsolute(cwd)) throw new Error("--cwd takes an absolute directory.");
	if (agentDir !== undefined && !isAbsolute(agentDir)) throw new Error("--agent-dir takes an absolute directory.");
	if (sessionsDir !== undefined && !isAbsolute(sessionsDir))
		throw new Error("--sessions-dir takes an absolute directory.");
	return {
		owner,
		cwd,
		...(agentDir === undefined ? {} : { agentDir }),
		...(sessionsDir === undefined ? {} : { sessionsDir }),
	};
}

async function run(args: readonly string[]): Promise<void> {
	const { owner, cwd, agentDir: given, sessionsDir } = parseBackendArgs(args);
	const [
		{ getAgentDir, getPackageDir },
		{ AgentManager },
		client,
		preferences,
		{ newAgentDefaults },
		{ AppSession, RequestLines },
	] = await Promise.all([
		import("@earendil-works/pi-coding-agent"),
		import("./manager.ts"),
		import("./terminal-client.ts"),
		import("./agent-preferences.ts"),
		import("./new-agent.ts"),
		import("./app-session.ts"),
	]);
	const restoreWarnings = client.suppressProcessWarnings();
	const agentDir = given ?? process.env.PI_AGENT_DIR ?? getAgentDir();
	const root = resolve(sessionsDir ?? process.env.PI_AGENT_SESSIONS_DIR ?? join(agentDir, "agent-sessions"));
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const creation = await client.creationServices(agentDir);
	if (!creation) throw new Error("The model catalogue could not load, so this app cannot create agents.");
	const manager = new AgentManager({ root: realpathSync(root), agentDir, packageDir: getPackageDir() });
	const controller = new client.TerminalController({ manager, caller: { id: owner, cwd }, creation });
	const write = (message: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const session = new AppSession({
		controller,
		creation,
		owner,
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
