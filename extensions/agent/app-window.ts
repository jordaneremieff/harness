/**
 * One Agent app window per opening session, and the route a later /agent hands to it. The window's
 * backend keeps a presence file with its process ID while it runs; /agent writes the route beside
 * it, and the backend watches the directory and takes the route. Both files live in the Agent
 * directory's own state, keyed by the opening session, so each tab can have its own window and an
 * app update never touches them. A presence file whose process is not alive counts as absent.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** Sheets a route may open on an agent's page. */
export const APP_SHEETS = ["configure", "profile", "command", "schedule", "timers"] as const;
export type AppSheet = (typeof APP_SHEETS)[number];

/** Where the window opens: the list of agents, creation, one agent's page, peer threads, or related efforts. */
export type AppRoute =
	| { readonly view: "agents" }
	| { readonly view: "new" }
	| { readonly view: "agent"; readonly sessionId: string; readonly sheet?: AppSheet }
	| { readonly view: "threads"; readonly threadId?: string }
	| { readonly view: "efforts" };

export function parseRoute(value: unknown): AppRoute | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { view, sessionId, sheet, threadId } = value as {
		view?: unknown;
		sessionId?: unknown;
		sheet?: unknown;
		threadId?: unknown;
	};
	if (view === "agents" || view === "new" || view === "efforts") return { view };
	if (view === "threads") {
		if (threadId === undefined) return { view };
		return typeof threadId === "string" && threadId && threadId.length <= 256 ? { view, threadId } : undefined;
	}
	if (view !== "agent" || typeof sessionId !== "string" || !sessionId || sessionId.length > 512) return undefined;
	if (sheet === undefined) return { view, sessionId };
	return APP_SHEETS.includes(sheet as AppSheet) ? { view, sessionId, sheet: sheet as AppSheet } : undefined;
}

export function windowFiles(
	agentDir: string,
	owner: string,
): { directory: string; presence: string; route: string; selected: string } {
	const directory = join(agentDir, "agent-app-windows");
	const key = createHash("sha256").update(owner).digest("hex").slice(0, 32);
	return {
		directory,
		presence: join(directory, `${key}.json`),
		route: join(directory, `${key}.route.json`),
		selected: join(directory, `${key}.selected.json`),
	};
}

/** The agent the session's window showed last, which a later window of that session opens on. */
export function rememberedAgent(agentDir: string, owner: string): string | undefined {
	const value = readJson(windowFiles(agentDir, owner).selected) as { sessionId?: unknown } | undefined;
	return typeof value?.sessionId === "string" && value.sessionId && value.sessionId.length <= 512
		? value.sessionId
		: undefined;
}

export function rememberAgent(agentDir: string, owner: string, sessionId: string): void {
	const files = windowFiles(agentDir, owner);
	mkdirSync(files.directory, { recursive: true, mode: 0o700 });
	writeAtomic(files.selected, { sessionId });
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

/** How long a window waits for its directory watch to report its first change before it records itself anyway. */
const WATCH_READY_MS = 2000;

/**
 * The backend's side: record this window, take a route left for it, and pass each later route to
 * `onRoute` as the directory watch reports it. The window records itself only after the watch has
 * reported a change of its own, so a route handed to a recorded window always reaches the watch.
 * `close` stops the watch and removes the presence file while it still names this process.
 */
export async function claimWindow(
	agentDir: string,
	owner: string,
	onRoute: (route: AppRoute) => void,
	pid = process.pid,
): Promise<{ readonly initial?: AppRoute; close(): void }> {
	const files = windowFiles(agentDir, owner);
	mkdirSync(files.directory, { recursive: true, mode: 0o700 });
	const route = basename(files.route);
	const probe = `${files.presence}.${pid}.watch`;
	let ready = () => {};
	const watching = new Promise<void>((resolve) => {
		ready = resolve;
	});
	let present = false;
	const watcher = watch(files.directory, { persistent: false }, (_event, changed) => {
		if (changed === basename(probe)) ready();
		if (!present || (changed !== null && changed !== route)) return;
		const next = takeRoute(files.route);
		if (next) onRoute(next);
	});
	watcher.on("error", () => {});
	writeFileSync(probe, "", { mode: 0o600 });
	const timer = setTimeout(ready, WATCH_READY_MS);
	await watching;
	clearTimeout(timer);
	rmSync(probe, { force: true });
	writeAtomic(files.presence, { pid });
	present = true;
	const initial = takeRoute(files.route);
	return {
		...(initial ? { initial } : {}),
		close() {
			watcher.close();
			if ((readJson(files.presence) as { pid?: unknown } | undefined)?.pid === pid)
				rmSync(files.presence, { force: true });
		},
	};
}
