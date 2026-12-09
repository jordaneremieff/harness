/**
 * Views that other extensions register for an agent (docs/conventions/agent-views.md), as the Agent
 * app hosts them: the running host's inventory names each view; the page loads the view's modules
 * from the owner's own directory through the app's scheme, with types erased; and each request of a
 * view goes through the owner's contribution command on the agent's running host. Nothing here
 * starts a host.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AppController } from "./app-runtime.ts";
import { openSplitPane } from "./app-launch.ts";
import { ownerDirectory, readViewDescriptor, resolveViewEntry, type ViewDescriptor } from "./view-descriptor.ts";

/** One view the agent's running host advertises. `url` is where the page imports its entry. */
export interface AppView {
	readonly token: string;
	readonly title: string;
	readonly contribution: string;
	readonly url: string;
}

interface Registered {
	readonly sessionId: string;
	readonly contribution: string;
	readonly command: string;
	readonly directory: string;
}

/** Where the page loads view modules from: the app's own scheme, so the page's script policy admits them. */
export const VIEW_BASE = "agent-app://app/views/";

/** A view module path: bare relative segments of letters, digits, dots, dashes and underscores, ending in .ts or .js. */
const MODULE_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:ts|js)$/u;
/** The largest module a view may serve. */
const MODULE_BYTES = 512 * 1024;

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export class AppViews {
	private readonly controller: Pick<AppController, "manager" | "caller">;
	/** The Rex pane that opened the app; absent in a window that Pi did not open over a Rex pane. */
	private readonly origin?: Record<string, unknown>;
	/** Tokens of views the page was given, by token. A token names one owner directory and one agent. */
	private readonly registered = new Map<string, Registered>();

	constructor(controller: Pick<AppController, "manager" | "caller">, origin?: Record<string, unknown>) {
		this.controller = controller;
		if (origin) this.origin = origin;
	}

	/**
	 * The views the agent's host advertises now, read from one passive status observation. A host
	 * that is not running advertises none; the answer says so instead of starting it.
	 */
	async views(sessionId: string): Promise<{ views: AppView[]; note?: string }> {
		const status = await this.controller.manager.status(sessionId);
		const inventory = record(status) && record(status.inventory) ? status.inventory : undefined;
		if (!inventory) return { views: [], note: "The agent's host is not running, so it shows no extension views." };
		const contributions = Array.isArray(inventory.contributions) ? inventory.contributions.filter(record) : [];
		const views: AppView[] = [];
		for (const contribution of contributions) {
			const view = this.register(sessionId, contribution);
			if (view) views.push(view);
		}
		return { views };
	}

	private register(sessionId: string, contribution: Record<string, unknown>): AppView | undefined {
		if (contribution.view === undefined || typeof contribution.name !== "string") return undefined;
		if (typeof contribution.source !== "string") return undefined;
		let descriptor: ViewDescriptor;
		let entry: string;
		let directory: string;
		try {
			descriptor = readViewDescriptor(contribution.view);
			entry = resolveViewEntry(contribution.source, descriptor);
			directory = ownerDirectory(contribution.source);
		} catch {
			return undefined;
		}
		const token = randomUUID();
		this.registered.set(token, {
			sessionId,
			contribution: contribution.name,
			command: descriptor.command,
			directory,
		});
		return {
			token,
			title: descriptor.title,
			contribution: contribution.name,
			url: `${VIEW_BASE}${token}/${relative(directory, entry).split(sep).join("/")}`,
		};
	}

	/**
	 * One module of a registered view, `<token>/<path>`, as JavaScript. The path stays inside the
	 * owner's directory after symbolic links resolve; TypeScript types are erased.
	 */
	module(path: unknown): { text: string } {
		if (typeof path !== "string") throw new Error("The view module path is missing.");
		const slash = path.indexOf("/");
		const view = this.registered.get(path.slice(0, slash));
		const rest = path.slice(slash + 1);
		if (slash < 1 || !view || !MODULE_PATH.test(rest) || rest.split("/").some((part) => part.startsWith(".")))
			throw new Error("The view module is not part of a registered view.");
		const file = realpathSync(resolve(view.directory, rest));
		const inside = relative(view.directory, file);
		if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside) || !statSync(file).isFile())
			throw new Error("The view module leaves its owner directory.");
		if (statSync(file).size > MODULE_BYTES) throw new Error("The view module is too large.");
		const source = readFileSync(file, "utf8");
		return { text: file.endsWith(".ts") ? stripTypeScriptTypes(source, { mode: "strip" }) : source };
	}

	/**
	 * One request of a view through its owner's command on the agent's running host, stated as the
	 * operator's. It never starts the host; an admitted request is never resent.
	 */
	async request(token: unknown, data: unknown): Promise<{ text: string; data?: unknown }> {
		const view = typeof token === "string" ? this.registered.get(token) : undefined;
		if (!view) throw new Error("The view is not registered.");
		const answer = await this.controller.manager.control(
			"command",
			{ sessionId: view.sessionId, name: view.command, data, origin: "operator", invocationId: randomUUID() },
			this.controller.caller,
			{ launch: false },
		);
		if (!record(answer) || typeof answer.text !== "string")
			throw new Error(`The ${view.contribution} command answered without text.`);
		return { text: answer.text, ...(answer.data === undefined ? {} : { data: answer.data }) };
	}

	/**
	 * Run a registered view's one-use argv, which its owner's command issued, as the program of a new
	 * Rex pane to the left of the Pi pane that opened the app. Nothing runs without that pane.
	 */
	async openPane(token: unknown, argv: unknown): Promise<{ opened: boolean; text: string }> {
		const view = typeof token === "string" ? this.registered.get(token) : undefined;
		if (!view) throw new Error("The view is not registered.");
		if (!Array.isArray(argv) || !argv.length || argv.length > 64 || !argv.every((part) => typeof part === "string"))
			throw new Error("The pane program is not a list of arguments.");
		if (!this.origin)
			return {
				opened: false,
				text: "Nothing opened: this window has no Rex pane to open beside. Open the Agent app with /agent from Pi in Rex, then try again.",
			};
		const result = await openSplitPane({ origin: this.origin, argv, cwd: this.controller.caller.cwd });
		if (result.outcome === "created")
			return { opened: true, text: "Opened in a new pane to the left of the Pi pane that opened this app." };
		return { opened: false, text: result.detail };
	}
}
