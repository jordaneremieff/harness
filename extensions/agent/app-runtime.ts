/**
 * The Agent app backend's runtime: the model catalogue and trust facts that creation needs, and
 * the controller over the Agent extension's own manager. Selection and reading never start a host; only Send, Reconnect and
 * creation do, and each is explicit.
 */
import { basename, join } from "node:path";
import {
	ModelRuntime,
	ProjectTrustStore,
	SettingsManager,
	hasTrustRequiringProjectResources,
} from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, type Api, type Model } from "@earendil-works/pi-ai";
import { isThinkingLevel, missingModelMessage } from "./configuration.ts";
import type { AgentCaller, AgentManager } from "./manager.ts";
import { createAgentObservationSource, type AgentObservationSource } from "./agent-observation.ts";
import type { PreferenceCatalog } from "./agent-preferences.ts";
import type { NewAgentInput } from "./new-agent.ts";

/** What independent creation needs from this process: a model catalogue and the trust facts for a cwd. */
export interface AppCreation {
	readonly catalog: PreferenceCatalog;
	/** Models with configured credentials; absent where the catalogue cannot tell. */
	available?(): Promise<readonly Model<Api>[]>;
	validateModel(model: { provider: string; modelId: string }, level: string): string;
	/** Whether `cwd` needs a trust decision that nothing has made yet. */
	trustUndecided(cwd: string): boolean;
	readonly agentDir: string;
}

/** The public services creation needs in this process: the configured catalogue and trust facts. */
export async function creationServices(agentDir: string): Promise<AppCreation | undefined> {
	try {
		const runtime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const trust = new ProjectTrustStore(agentDir);
		return {
			agentDir,
			catalog: runtime,
			available: () => runtime.getAvailable(),
			validateModel: (model, level) => {
				const selected = runtime.getModel(model.provider, model.modelId);
				if (!selected) throw new Error(missingModelMessage(model, runtime.getError()));
				if (!isThinkingLevel(level)) throw new Error("Unknown reasoning level");
				return clampThinkingLevel(selected, level);
			},
			trustUndecided: (cwd) => {
				if (!hasTrustRequiringProjectResources(cwd) || trust.get(cwd) !== null) return false;
				const fallback = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust();
				return fallback !== "always" && fallback !== "never";
			},
		};
	} catch {
		return undefined;
	}
}

/**
 * Drop Node process warnings until the returned restore runs. Node prints each warning straight to
 * stderr, which the Agent app keeps for diagnostics: a lazily loaded built-in such as `node:sqlite`
 * would otherwise write an ExperimentalWarning there at each first use.
 */
export function suppressProcessWarnings(): () => void {
	const emitWarning = process.emitWarning;
	process.emitWarning = () => {};
	return () => {
		process.emitWarning = emitWarning;
	};
}

export type AppManager = Pick<
	AgentManager,
	"resolveTarget" | "control" | "snapshot" | "status" | "dashboardPage" | "observeLive" | "subscribeRoster" | "close"
> &
	Partial<Pick<AgentManager, "spawn">>;

/** The outcome of a creation: the new agent and, when its first message was admitted, the receipt. */
export interface AppCreated {
	readonly text: string;
	readonly receipt?: string;
	readonly sessionId?: string;
}

/**
 * The app's controls over the Agent extension's own manager, with the opening session as the
 * caller. Native work, admission and creation belong to the manager and the host.
 */
export class AppController {
	readonly source: AgentObservationSource;
	readonly manager: AppManager;
	readonly caller: AgentCaller;
	readonly creation?: AppCreation;
	private closed = false;
	private closing?: Promise<void>;

	constructor(options: { manager: AppManager; caller: AgentCaller; creation?: AppCreation }) {
		this.manager = options.manager;
		this.caller = options.caller;
		this.creation = options.creation;
		this.source = createAgentObservationSource({
			list: (input) => this.manager.dashboardPage(input),
			snapshot: (id, params, signal) => this.manager.snapshot(id, params, signal),
			observeLive: (id, scope, listener, signal) => this.manager.observeLive(id, scope, listener, signal),
			subscribeRoster: (listener) => this.manager.subscribeRoster(listener),
		});
	}

	/** Admit operator input whose answer stays in the target conversation itself. */
	async admit(id: string, text: string, mode: "steer" | "followUp"): Promise<unknown> {
		if (this.closed) throw new Error("The Agent app backend is closing.");
		return this.manager.control(
			"submit",
			{ sessionId: id, message: text, whenBusy: mode, origin: "operator", replyTo: id },
			this.caller,
		);
	}

	/** Start the host if needed; retained unfinished work resumes and no new input starts. */
	async connect(id: string): Promise<void> {
		await this.manager.control("attach", { sessionId: id }, this.caller);
	}

	/**
	 * Create an independent operator conversation: idle creation through the manager with the
	 * machine's preferences and this process's model catalogue, then the first message through the
	 * normal operator admission. One request identity per form keeps a retry from creating a second
	 * conversation.
	 */
	async create(input: NewAgentInput & { requestId: string }): Promise<AppCreated> {
		const creation = this.creation;
		const spawn = this.manager.spawn?.bind(this.manager);
		if (!creation || !spawn) throw new Error("Creation needs the configured model catalogue; it is unavailable here.");
		const creator: AgentCaller = {
			...this.caller,
			preferenceCatalog: creation.catalog,
			validateModel: (model, level) => creation.validateModel(model, level),
		};
		const { prompt: first, checkInMinutes: _checkIn, ...fields } = input.request.spawn;
		const created = (await spawn(
			{ ...fields, origin: "operator", requestId: input.requestId },
			creator,
			input.onCreated,
		)) as { sessionId: string; cwd?: string };
		const id = created.sessionId;
		const place = basename(created.cwd ?? this.caller.cwd);
		const prompt = typeof first === "string" && first.trim() ? first : undefined;
		if (!prompt) return { text: `Created an idle conversation in ${place}`, sessionId: id };
		try {
			await this.admit(id, prompt, "followUp");
			return { text: `Started a conversation in ${place}.`, receipt: "admitted", sessionId: id };
		} catch {
			// The conversation exists. Keep it; never create another.
			return { text: `Created the conversation in ${place}, but its first message was not confirmed.`, sessionId: id };
		}
	}

	async close(): Promise<void> {
		if (this.closed) return this.closing;
		this.closed = true;
		this.source.select(undefined);
		this.source.releaseTasks();
		this.closing = this.manager.close();
		await this.closing;
	}
}
