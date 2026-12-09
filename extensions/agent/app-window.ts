/**
 * One Agent app window per opening session, and the route a later /agent hands to it. The window's
 * backend keeps a presence file with its process ID while it runs; /agent writes the route beside
 * it, and the backend watches the directory and takes the route. Both files live in the Agent
 * directory's own state, keyed by the opening session, so each tab can have its own window and an
 * app update never touches them. A presence file whose process is not alive counts as absent.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where the window opens: the list of agents, creation, or one agent's page. */
/** Sheets a route may open on an agent's page. */
export const APP_SHEETS = ["configure", "profile", "command", "schedule", "timers"] as const;
export type AppSheet = (typeof APP_SHEETS)[number];

export type AppRoute =
	| { readonly view: "agents" }
	| { readonly view: "new" }
	| { readonly view: "agent"; readonly sessionId: string; readonly sheet?: AppSheet };

export function parseRoute(value: unknown): AppRoute | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { view, sessionId, sheet } = value as { view?: unknown; sessionId?: unknown; sheet?: unknown };
	if (view === "agents" || view === "new") return { view };
	if (view !== "agent" || typeof sessionId !== "string" || !sessionId || sessionId.length > 512) return undefined;
	if (sheet === undefined) return { view, sessionId };
	return APP_SHEETS.includes(sheet as AppSheet) ? { view, sessionId, sheet: sheet as AppSheet } : undefined;
}

export function windowFiles(agentDir: string, owner: string): { directory: string; presence: string; route: string } {
	const directory = join(agentDir, "agent-app-windows");
	const key = createHash("sha256").update(owner).digest("hex").slice(0, 32);
	return { directory, presence: join(directory, `${key}.json`), route: join(directory, `${key}.route.json`) };
}

function writeAtomic(file: string, value: unknown): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	try {
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function alive(pid: unknown): boolean {
	if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return false;
	try {
		process.kill(pid as number, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Take the pending route once: read it and remove it. */
function takeRoute(file: string): AppRoute | undefined {
	const route = parseRoute(readJson(file));
	rmSync(file, { force: true });
	return route;
}

/**
 * Hand a route to the session's open window, or leave it for the window about to open. Answers
 * whether a live window holds the session.
 */
export function handRoute(agentDir: string, owner: string, route: AppRoute): "handed" | "absent" {
	const files = windowFiles(agentDir, owner);
	mkdirSync(files.directory, { recursive: true, mode: 0o700 });
	writeAtomic(files.route, route);
	const presence = readJson(files.presence) as { pid?: unknown } | undefined;
	if (alive(presence?.pid)) return "handed";
	rmSync(files.presence, { force: true });
	return "absent";
}

/**
 * The backend's side: record this window, take a route left for it, and pass each later route to
 * `onRoute` as the directory watch reports it. `close` stops the watch and removes the presence
 * file while it still names this process.
 */
export function claimWindow(
	agentDir: string,
	owner: string,
	onRoute: (route: AppRoute) => void,
	pid = process.pid,
): { readonly initial?: AppRoute; close(): void } {
	const files = windowFiles(agentDir, owner);
	mkdirSync(files.directory, { recursive: true, mode: 0o700 });
	writeAtomic(files.presence, { pid });
	const initial = takeRoute(files.route);
	const name = files.route.slice(files.directory.length + 1);
	const watcher = watch(files.directory, { persistent: false }, (_event, changed) => {
		if (changed !== null && changed !== name) return;
		const route = takeRoute(files.route);
		if (route) onRoute(route);
	});
	watcher.on("error", () => {});
	return {
		...(initial ? { initial } : {}),
		close() {
			watcher.close();
			if ((readJson(files.presence) as { pid?: unknown } | undefined)?.pid === pid)
				rmSync(files.presence, { force: true });
		},
	};
}
