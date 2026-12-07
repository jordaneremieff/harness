/**
 * agent/durable-services: native Pi Durable bootstrap for one cwd-bound agent host.
 *
 * The bootstrap creates Pi's public cwd-bound services with its own EventBus,
 * so the configured extension set of a primary session at that directory loads
 * with the same settings, package routing, and project-trust resolution. The
 * caller may name the running Pi installation with `packageDir`; the bootstrap
 * then loads that installation's public package entry instead of the copy this
 * module resolves by itself. While the factories run, configured extensions
 * that have a native Durable form emit one contribution on
 * `durable:contribution`. The bootstrap matches every contribution's source
 * against the resolved paths of the loaded extensions, records the configured
 * extensions that emitted nothing, and installs a Durable registry whose
 * built-in extension supplies the coding tools and the resource-derived prompt
 * sections. A contribution whose source matches no loaded extension entrypoint
 * is reported and never installed.
 *
 * The inventory is complete before any contribution's `create()` runs. The
 * caller reports it in agent status; the built-in prompt section names every
 * ordinary-only extension to the model. The caller owns the registry, the
 * services, and the Durable storage lifecycle. It opens the Harness with
 * `durable` from this result and the returned registry, calls `install(harness)`
 * before scheduling starts, and closes storage after `close()`. `close()` aborts
 * the host signal, then awaits the registered close work in reverse registration
 * order and releases every execution environment it created.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import * as Durable from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import {
	CONFIG_DIR_NAME,
	ProjectTrustStore,
	SettingsManager,
	createAgentSessionServices,
	createAgentSessionFromServices,
	resolveModelScopeWithDiagnostics,
	SessionManager,
	createEventBus,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	formatSkillsForPrompt,
	getAgentDir,
	hasTrustRequiringProjectResources,
	createReadToolDefinition,
	type AgentSessionServices,
	type InlineExtension,
	type LoadExtensionsResult,
	type ModelRuntime,
	type ScopedModel,
} from "@earendil-works/pi-coding-agent";
import { createProjectTrustResolver, type ProjectTrustDecision } from "./trust-support.ts";
import { resolveWorkspaceWorkerModel } from "./workspace-model.ts";
import { CheckInTask, CheckInDeadlineTask } from "./durable-checkins.ts";
import { skillFileReader } from "./durable-tool-exposure.ts";
import { NativePromptWindow } from "./prompt-window.ts";
import { UnplacedWatchTask } from "./unplaced-inputs.ts";
import { AGENT_ENTRY_CHANNEL, type AgentEntryRequest } from "./entry-binding.ts";
import type { IndependentCommandLaunch, IndependentExecution } from "./independent-launch.ts";
import { createNativeAgentEntry } from "./native-entry.ts";
import { readSettings } from "./settings.ts";
import { limitExtensionToolTime } from "./tool-time-limit.ts";
import { TOOL_SEARCH_BUILTIN } from "./tool-discovery.ts";
import type { CatalogView } from "./catalog-view.ts";
import { withLiveActivity, type ChangesView, type LiveActivityItem } from "./live-activity.ts";
import {
	readDisplayDescriptor,
	readPanelDescriptor,
	resolveDisplayEntry,
	resolvePanelEntry,
	type DisplayDescriptor,
	type PanelDescriptor,
} from "./display-descriptor.ts";

/** One command invocation as the host dispatches it. */
export interface DurableCommandCall {
	readonly args: string;
	readonly data?: JsonValue;
	/** Who stated the invocation, when the caller said so. Audit context, never approval. */
	readonly origin?: "operator" | "model";
	readonly conversation: Durable.Conversation;
	/** The host's open Harness, for task-level control such as `abortTask()`. */
	readonly harness: Durable.Harness;
	readonly context: Context;
	/** The host that runs the command. Key per-host bindings by it, because one process can run several hosts. */
	readonly host: DurableContributionHost;
	/**
	 * Unique per invocation and stable when the caller retries the same
	 * invocation. Derive request IDs from it, never from the arguments alone:
	 * two identical invocations are two requests.
	 */
	readonly invocationId: string;
}

/** A command answer: bounded text for every caller, plus owner JSON for a structured caller. */
export interface DurableCommandResult {
	readonly text: string;
	readonly data?: JsonValue;
}

/** Commands that agent controls invoke by name against one conversation. */
export interface DurableCommand {
	readonly name: string;
	readonly description: string;
	/** Run against one conversation. The result text returns to the caller; `data` answers a structured request. */
	run(call: DurableCommandCall): Promise<string | DurableCommandResult>;
}

/** One native Durable form emitted by a configured extension factory. */
export interface DurableContribution {
	readonly name: string;
	/** Absolute path of the emitting extension's entrypoint, such as `fileURLToPath(import.meta.url)`. */
	readonly source: string;
	create(host: DurableContributionHost): Durable.Extension | Promise<Durable.Extension>;
	readonly commands?: readonly DurableCommand[];
	/** Pure in-memory presentation of current activity; read only by the live feed. */
	liveActivity?(host: DurableContributionHost): readonly LiveActivityItem[];
	/** Presentation-only module the attached terminal imports locally; see docs/conventions/tool-display.md. */
	readonly display?: DisplayDescriptor;
	/** Interactive browser module the attached terminal imports locally; see docs/conventions/operator-panels.md. */
	readonly panel?: PanelDescriptor;
}

/** Session host passed to every contribution `create()` call. */
export interface DurableContributionHost {
	/** The bootstrap's pi-durable module. Take every pi-durable runtime value from it. */
	readonly durable: typeof Durable;
	/** Pi's cwd-bound services: settings, resources, and model runtime. Read-only use. */
	readonly services: AgentSessionServices;
	readonly cwd: string;
	readonly agentDir: string;
	/** Catalog directory for store-local handle resolution. */
	readonly catalogRoot?: string;
	/** The agent storage: one root conversation plus its forks and child agents. */
	readonly storageId: string;
	/**
	 * The host's open Harness. The host opens it before the first `create()`
	 * call and starts scheduling only after it installs every contribution.
	 */
	readonly harness: Durable.Harness;
	/** Aborted when the host starts to shut down. */
	readonly signal: AbortSignal;
	/**
	 * Register final work, such as a flush. At close the host aborts `signal`,
	 * then awaits every registered function in reverse registration order
	 * before storage closes. A failure is reported and does not stop the others.
	 */
	onClose(dispose: () => void | Promise<void>): void;
	/** Everything the host installs. Complete before the first `create()` call. */
	readonly inventory: DurableInventory;
	/** Admit independent contributed work, with no answer route to this storage. */
	readonly launchIndependent: IndependentCommandLaunch;
	/**
	 * The ordinary Pi session at the top of this storage's chain of creating owners, read at each call. Every
	 * conversation of the storage shares it. Provenance for presentation, not authority or a reply route.
	 */
	ordinarySession(): string | undefined;
}

/** Native contributions and Pi's loader results, complete before the first contribution `create()` call. */
export interface DurableInventory {
	/** Contributions in emission order, with their command metadata. */
	readonly contributions: readonly {
		readonly name: string;
		readonly source: string;
		readonly commands: readonly { readonly name: string; readonly description: string }[];
		/** Present only for an admitted contribution whose display entry resolved inside its owner directory. */
		readonly display?: DisplayDescriptor;
		/** Present only when the panel entry resolved inside its owner directory and its command belongs to this contribution. */
		readonly panel?: PanelDescriptor;
	}[];
	/** Resolved paths of loaded extensions that emitted no contribution. */
	readonly ordinaryOnly: readonly string[];
	/** Bounded Pi loader errors, including conflicts on loaded extensions; absent when empty. */
	readonly failed?: readonly { readonly path: string; readonly error: string }[];
}

/** Inputs for the cwd-bound Durable bootstrap. */
export interface CreateDurableServicesOptions {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly catalogRoot?: string;
	/** The agent storage identity passed to contributions. */
	readonly storageId: string;
	/** Aborted when the owning host shuts down; also aborts the bootstrap signal. */
	readonly signal?: AbortSignal;
	/**
	 * Root directory of the running Pi installation whose services and resources
	 * this bootstrap uses. Its public package root export is loaded dynamically;
	 * absent means the installation this module resolves by itself.
	 */
	readonly packageDir?: string;
	readonly settingsManager?: SettingsManager;
	/**
	 * Select this runner's Agent entrypoint before configured factories execute.
	 * Local extensions/agent/index.ts references redirect to this canonical file.
	 * A configured local package directory that is another copy of the package
	 * holding this entrypoint (the same manifest name, with its own
	 * extensions/agent/index.ts) is replaced as a whole by the runner's copy,
	 * and the replacement is reported with both directories. Other resources
	 * retain their SDK scopes and trust. SDK settings saves stay
	 * in process memory rather than changing the configured source documents.
	 * Reads use the source manager's bootstrap snapshot, including scope errors.
	 * An in-process settings reload does not reread files; host reload creates new services.
	 */
	readonly agentExtensionPath?: string;
	/** A runtime that already carries inherited providers. The bootstrap registers loaded providers into it. */
	readonly modelRuntime?: ModelRuntime;
	/** Additional extension resource paths, as the CLI `-e` paths of the configured set. */
	readonly extensionPaths?: readonly string[];
	readonly skillPaths?: readonly string[];
	/** Inline extension factories that supply built-in registrations such as codemode. */
	readonly extensionFactories?: readonly InlineExtension[];
	/**
	 * Native built-in extensions to install after the host's coding and prompt
	 * built-in and before every contribution, in this order. Called once per
	 * host after the inventory is complete, so the callback can build
	 * inventory-aware built-ins for codemode, MCP, or agent controls. Accepts
	 * plain extensions or a bundle whose `close` releases their resources when
	 * `DurableServices.close()` runs.
	 */
	readonly buildBuiltin?: (
		host: DurableContributionHost,
	) =>
		| Durable.Extension
		| readonly Durable.Extension[]
		| DurableBuiltinExecution
		| Promise<Durable.Extension | readonly Durable.Extension[] | DurableBuiltinExecution>;
	/** Explicit project-trust decision. Absent: project handlers, saved decisions, then the default setting. */
	readonly trusted?: boolean;
	/** Saved project-trust decisions consulted when `trusted` is absent. */
	readonly trustStore?: ProjectTrustStore;
	/** Route one unresolved project-trust ask to the primary session; undefined refuses. */
	readonly askPrimary?: (cwd: string) => Promise<ProjectTrustDecision | undefined>;
	/** Full project-trust resolution, for a caller that already owns that logic. */
	readonly resolveProjectTrust?: (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean>;
	/**
	 * Receives non-fatal bootstrap failures (load errors and unmatched
	 * contributions) as errors, and each replaced package directory as one line
	 * of text. Must not throw.
	 */
	readonly onReport?: (error: unknown) => void;
	readonly launchIndependent?: IndependentCommandLaunch;
	/** The ordinary Pi session at the top of the storage's chain of creating owners. Absent: none. */
	readonly ordinarySession?: () => string | undefined;
}

/** Native built-in extensions plus the release for the resources they hold. */
interface DurableBuiltinExecution {
	readonly extensions: Durable.Extension | readonly Durable.Extension[];
	/** Discovery depends on the admitted registrations, not the resource inventory. */
	afterContributions?(
		contributed: readonly Durable.Extension[],
		registry: Durable.RegistrySnapshot,
	): Durable.Extension | undefined;
	/** Bounded initial capability readiness; settled before any generation resumes. */
	readonly ready?: Promise<void>;
	close?(): void | Promise<void>;
}

/** Cwd-bound services, the installed Durable registry, and the host inventory. */
export interface DurableServices {
	/** The bootstrap's pi-durable module, for the caller's own runtime values and the Harness. */
	readonly durable: typeof Durable;
	readonly services: AgentSessionServices;
	/** The exact host passed to contributions; command callers pass it to `DurableCommand.run`. */
	readonly contributionHost: DurableContributionHost;
	readonly registry: Durable.Registry;
	readonly inventory: DurableInventory;
	readonly commands: ReadonlyMap<string, DurableCommand>;
	/** Only contributed getters; absent when none installed. Receives the base for one live feed publication. */
	liveActivityView?(view: CatalogView): ChangesView;
	/** Harness settings read through the settings manager at every resolution. */
	readonly settings: Durable.HarnessSettings;
	/** Execution environments by conversation cwd. `close()` cleans every one. */
	readonly env: NonNullable<Durable.HarnessOptions["env"]>;
	/**
	 * Install every native contribution against the host's open Harness. The
	 * caller opens the Harness with `registry` and no resume, calls this once
	 * before scheduling starts, and closes storage after `close()`.
	 */
	install(harness: Durable.Harness): Promise<void>;
	/**
	 * Reload the resource loader, which refreshes the extension factory cache,
	 * with the canonical Agent entry binding installed around the whole load.
	 * The binding is removed when the reload settles or fails, and a rejected
	 * Agent entry fails the reload.
	 */
	reloadResources(): Promise<void>;
	close(): Promise<void>;
}

/** The public Pi package exports this bootstrap needs from the selected installation. */
interface PiRuntime {
	createAgentSessionServices: typeof createAgentSessionServices;
	createAgentSessionFromServices: typeof createAgentSessionFromServices;
	resolveModelScopeWithDiagnostics: typeof resolveModelScopeWithDiagnostics;
	SessionManager: typeof SessionManager;
	createEventBus: typeof createEventBus;
	createFindTool: typeof createFindTool;
	createGrepTool: typeof createGrepTool;
	createLsTool: typeof createLsTool;
	createReadTool: typeof createReadTool;
	createReadToolDefinition: typeof createReadToolDefinition;
	formatSkillsForPrompt: typeof formatSkillsForPrompt;
	getAgentDir: typeof getAgentDir;
	hasTrustRequiringProjectResources: typeof hasTrustRequiringProjectResources;
	ProjectTrustStore: typeof ProjectTrustStore;
	SettingsManager: typeof SettingsManager;
	CONFIG_DIR_NAME: typeof CONFIG_DIR_NAME;
}

const localRuntime: PiRuntime = {
	CONFIG_DIR_NAME,
	createAgentSessionServices,
	createAgentSessionFromServices,
	resolveModelScopeWithDiagnostics,
	SessionManager,
	createEventBus,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	formatSkillsForPrompt,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	SettingsManager,
	createReadToolDefinition,
};

/** Read the `import` target of one package `exports` value, then the `default` target. */
function rootExportTarget(exports: unknown): string | undefined {
	if (typeof exports === "string") return exports;
	if (typeof exports !== "object" || exports === null) return undefined;
	const entry = (exports as Record<string, unknown>)["."];
	if (typeof entry === "string") return entry;
	if (typeof entry !== "object" || entry === null) return undefined;
	const conditions = entry as Record<string, unknown>;
	if (typeof conditions.import === "string") return conditions.import;
	if (typeof conditions.default === "string") return conditions.default;
	return undefined;
}

/** Resolve the public root export of a Pi package directory from its own manifest. */
function resolvePackageEntry(packageDir: string): string {
	const manifestPath = join(packageDir, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		name?: string;
		main?: string;
		exports?: unknown;
	};
	if (manifest.name !== "@earendil-works/pi-coding-agent")
		throw new Error(`packageDir ${packageDir} is not @earendil-works/pi-coding-agent`);
	const target = rootExportTarget(manifest.exports) ?? manifest.main;
	if (typeof target !== "string")
		throw new Error(`packageDir ${packageDir} declares no importable package root export`);
	return resolve(packageDir, target);
}

/** Load the services and resource code of the selected running Pi installation. */
async function loadPiRuntime(packageDir: string | undefined): Promise<PiRuntime> {
	if (packageDir === undefined) return localRuntime;
	const entry = resolvePackageEntry(packageDir);
	const loaded = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
	for (const name of [
		"createAgentSessionServices",
		"createAgentSessionFromServices",
		"resolveModelScopeWithDiagnostics",
		"SessionManager",
		"createEventBus",
		"createFindTool",
		"createGrepTool",
		"createLsTool",
		"createReadTool",
		"createReadToolDefinition",
		"formatSkillsForPrompt",
		"getAgentDir",
		"hasTrustRequiringProjectResources",
		"ProjectTrustStore",
		"SettingsManager",
	] as const) {
		if (typeof loaded[name] !== "function") throw new Error(`packageDir ${packageDir} does not export ${name}`);
	}
	if (typeof loaded.CONFIG_DIR_NAME !== "string")
		throw new Error(`packageDir ${packageDir} does not export CONFIG_DIR_NAME`);
	return loaded as unknown as PiRuntime;
}

async function selectIndependentModel(
	pi: PiRuntime,
	{ settingsManager, modelRuntime }: AgentSessionServices,
	override: string | undefined,
): Promise<ScopedModel | undefined> {
	const patterns = settingsManager.getEnabledModels();
	const scope = patterns?.length
		? (await pi.resolveModelScopeWithDiagnostics(patterns, modelRuntime)).scopedModels
		: [];
	if (override === undefined) {
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModel = settingsManager.getDefaultModel();
		return scope.find(({ model }) => model.provider === savedProvider && model.id === savedModel) ?? scope[0];
	}
	const slash = override.indexOf("/");
	const provider = override.slice(0, slash);
	const id = override.slice(slash + 1);
	const matches = (model: { provider: string; id: string }) => model.provider === provider && model.id === id;
	if (patterns?.length) {
		const scoped = scope.find(({ model }) => matches(model));
		if (scoped) return scoped;
	} else {
		const model = (await modelRuntime.getAvailable()).find(matches);
		if (model) return { model };
	}
	throw new Error(
		"The explicit independent model is unavailable. Check its exact provider/model identity, provider authentication, and the workspace's Pi enabledModels setting.",
	);
}

/**
 * Resolve a fresh CLI-style selection using only public Pi scope and SDK
 * contracts. The resolution selects this process's Agent and package copy, as
 * the host that the caller starts next does.
 */
export async function resolveConfiguredAgent(
	options: Pick<
		CreateDurableServicesOptions,
		"cwd" | "agentDir" | "packageDir" | "modelRuntime" | "extensionPaths" | "askPrimary" | "onReport"
	> & {
		readonly command?: string;
		readonly execution?: IndependentExecution;
		readonly worker?: { readonly trusted?: boolean; readonly thinkingLevel?: IndependentExecution["thinkingLevel"] };
	},
): Promise<{ model: { provider: string; modelId: string }; thinkingLevel: string; projectTrusted: boolean }> {
	const pi = await loadPiRuntime(options.packageDir);
	const agentDir = options.agentDir ?? pi.getAgentDir();
	const trusted = options.worker?.trusted;
	const prepared = await createDurableServices({
		...options,
		agentDir,
		agentExtensionPath: defaultAgentEntrypoint,
		storageId: "independent-selection",
		...(trusted === undefined ? {} : { resolveProjectTrust: async () => trusted }),
	});
	try {
		const { settingsManager, modelRuntime } = prepared.services;
		if (options.worker !== undefined) {
			const model = await resolveWorkspaceWorkerModel(prepared.services, pi.resolveModelScopeWithDiagnostics);
			return {
				model: { provider: model.provider, modelId: model.id },
				thinkingLevel: clampThinkingLevel(model, options.worker.thinkingLevel ?? "off"),
				projectTrusted: settingsManager.isProjectTrusted(),
			};
		}
		const errors = settingsManager.drainErrors();
		if (errors.length)
			throw new Error(
				errors.map(({ scope, error }) => `Could not read ${scope} settings: ${error.message}`).join("; "),
			);
		if (options.command !== undefined && !prepared.commands.has(options.command))
			throw new Error(`durable command ${options.command} is not registered`);
		const scoped = await selectIndependentModel(pi, prepared.services, options.execution?.model);
		const { session, modelFallbackMessage } = await pi.createAgentSessionFromServices({
			services: prepared.services,
			sessionManager: pi.SessionManager.inMemory(options.cwd),
			noTools: "all",
			model: scoped?.model,
			thinkingLevel: options.execution?.thinkingLevel ?? scoped?.thinkingLevel,
		});
		try {
			// The SDK can return an Agent with a placeholder model when selection failed.
			if (modelFallbackMessage || !session.model || !modelRuntime.hasConfiguredAuth(session.model.provider))
				throw new Error("No configured model is available for independent work");
			return {
				model: { provider: session.model.provider, modelId: session.model.id },
				thinkingLevel: session.thinkingLevel,
				projectTrusted: settingsManager.isProjectTrusted(),
			};
		} finally {
			session.dispose();
		}
	} finally {
		await prepared.close();
	}
}

/** Read a required non-empty string field of a contribution record. */
function requiredString(record: Record<string, unknown>, key: string, message: string): string {
	const value = record[key];
	if (typeof value !== "string" || value === "") throw new Error(message);
	return value;
}

/** Read and validate the command list of one emitted contribution. */
function readCommandList(contribution: string, raw: unknown): DurableCommand[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error(`durable contribution "${contribution}" commands must be an array`);
	return raw.map((input) => {
		if (typeof input !== "object" || input === null)
			throw new Error(`durable contribution "${contribution}" has a malformed command`);
		const command = input as Record<string, unknown>;
		const name = requiredString(command, "name", `durable contribution "${contribution}" has a command without a name`);
		if (typeof command.description !== "string") throw new Error(`durable command "${name}" requires a description`);
		if (typeof command.run !== "function") throw new Error(`durable command "${name}" requires a run function`);
		return input as DurableCommand;
	});
}

/** Parse one emitted contribution, rejecting contract violations at the emitting factory. */
function readContribution(
	data: unknown,
	existing: readonly DurableContribution[],
	issues: Error[],
): DurableContribution {
	if (typeof data !== "object" || data === null) throw new Error("durable:contribution payload must be an object");
	const record = data as Record<string, unknown>;
	const name = requiredString(record, "name", "durable:contribution requires a non-empty name");
	const source = requiredString(record, "source", `durable contribution "${name}" requires an absolute source path`);
	if (!isAbsolute(source)) throw new Error(`durable contribution "${name}" requires an absolute source path`);
	if (typeof record.create !== "function") throw new Error(`durable contribution "${name}" requires a create function`);
	if (existing.some((contribution) => contribution.name === name))
		throw new Error(`durable contribution name "${name}" is already emitted`);
	if (existing.some((contribution) => contribution.source === source))
		throw new Error(`extension ${source} emitted more than one durable contribution`);
	const commands = readCommandList(name, record.commands);
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
	// A presentation fault never removes the operational contribution; cards and browsers fall back to their standard forms.
	const display =
		record.display === undefined
			? undefined
			: attempt(
					() => readDisplayDescriptor(record.display),
					(error) =>
						issues.push(new Error(`durable contribution "${name}" display descriptor refused: ${message(error)}`)),
				);
	const panel =
		record.panel === undefined
			? undefined
			: attempt(
					() => {
						const descriptor = readPanelDescriptor(record.panel);
						if (!(commands ?? []).some((command) => command.name === descriptor.command))
							throw new Error(`command ${descriptor.command} is not a command of this contribution`);
						return descriptor;
					},
					(error) =>
						issues.push(new Error(`durable contribution "${name}" panel descriptor refused: ${message(error)}`)),
				);
	return {
		name,
		source,
		create: record.create as DurableContribution["create"],
		...(commands === undefined ? {} : { commands }),
		...(typeof record.liveActivity === "function"
			? { liveActivity: record.liveActivity as NonNullable<DurableContribution["liveActivity"]> }
			: {}),
		...(display === undefined ? {} : { display }),
		...(panel === undefined ? {} : { panel }),
	};
}

/** Run a parser; a refusal reaches `refused` and yields undefined. */
function attempt<T>(parse: () => T, refused: (error: unknown) => void): T | undefined {
	try {
		return parse();
	} catch (error) {
		refused(error);
		return undefined;
	}
}

/** Advertise a descriptor only when its entry resolves to a file inside the admitted owner's directory. */
function admitDisplays(
	contributions: readonly DurableContribution[],
	report: (error: unknown) => void,
): DurableContribution[] {
	const refusal = (contribution: DurableContribution, kind: string, error: unknown) =>
		report(
			new Error(
				`durable contribution "${contribution.name}" ${kind} entry refused: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
	return contributions.map((contribution) => {
		const { display, panel, ...rest } = contribution;
		const admittedDisplay =
			display === undefined
				? undefined
				: attempt(
						() => {
							resolveDisplayEntry(contribution.source, display);
							return display;
						},
						(error) => refusal(contribution, "display", error),
					);
		const admittedPanel =
			panel === undefined
				? undefined
				: attempt(
						() => {
							resolvePanelEntry(contribution.source, panel);
							return panel;
						},
						(error) => refusal(contribution, "panel", error),
					);
		return {
			...rest,
			...(admittedDisplay === undefined ? {} : { display: admittedDisplay }),
			...(admittedPanel === undefined ? {} : { panel: admittedPanel }),
		};
	});
}

/** Local calendar date for the prompt preamble. */
function localDate(now = new Date()): string {
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Adapt a selected installation's read-only coding tool to the native task pipeline. */
function durableReadOnlyTool<Args>(
	tool: {
		name: string;
		description: string;
		parameters: Durable.ToolRegistration["parameters"];
		outputSchema?: Durable.ToolRegistration["structuredOutputSchema"];
		execute(
			callId: string,
			args: Args,
			signal: AbortSignal,
		): Promise<{
			content: Durable.ToolExecutionResult["output"];
			structuredContent?: unknown;
			details?: unknown;
			isError?: boolean;
		}>;
	},
	hostSignal: AbortSignal,
	guidelines: readonly string[] = [],
) {
	return Durable.defineTool({
		name: tool.name,
		description: [tool.description, ...guidelines].join("\n"),
		parameters: tool.parameters,
		structuredOutputSchema: tool.outputSchema,
		replay: "safe",
		async execute(args, api, context) {
			const signal =
				context.abortSignal === undefined ? hostSignal : AbortSignal.any([hostSignal, context.abortSignal]);
			const result = await tool.execute(api.callId, args as Args, signal);
			const truncation = (result.details as { truncation?: object } | undefined)?.truncation;
			const details: Record<string, JsonValue> = { ...truncation };
			return {
				output: result.content,
				...(result.structuredContent === undefined ? {} : { structuredOutput: result.structuredContent as JsonValue }),
				...(Object.keys(details).length === 0 ? {} : { details }),
				...(result.isError === undefined ? {} : { isError: result.isError }),
			};
		},
	});
}

/** The host built-in extension: coding tools and resource-derived prompt sections. */
function buildBuiltin(
	pi: PiRuntime,
	services: AgentSessionServices,
	inventory: DurableInventory,
	packageSources: readonly PackageSource[],
	window: NativePromptWindow,
	signal: AbortSignal,
): Durable.Extension {
	const { cwd, settingsManager } = services;
	const builtins = new Map<string, () => Durable.ToolRegistration>([
		[
			"read",
			() => durableReadOnlyTool(pi.createReadTool(cwd), signal, pi.createReadToolDefinition(cwd).promptGuidelines),
		],
		[
			"bash",
			() => ({ ...createBashTool({ commandPrefix: settingsManager.getShellCommandPrefix() }), replay: "unsafe" }),
		],
		["edit", () => ({ ...createEditTool(), replay: "unsafe" })],
		["write", () => ({ ...createWriteTool(), replay: "unsafe" })],
		["grep", () => durableReadOnlyTool(pi.createGrepTool(cwd), signal)],
		["find", () => durableReadOnlyTool(pi.createFindTool(cwd), signal)],
		["ls", () => durableReadOnlyTool(pi.createLsTool(cwd), signal)],
	]);
	const selected = [...new Set(settingsManager.getDefaultTools() ?? ["read", "bash", "edit", "write"])];
	return Durable.defineExtension({
		name: "pi.host",
		tasks: [CheckInTask, CheckInDeadlineTask, UnplacedWatchTask],
		tools: selected.flatMap((name) => {
			const create = builtins.get(name);
			return create === undefined ? [] : [create()];
		}),
		sections: [
			Durable.section(
				"preamble",
				async (input, context) => {
					if (await window.established(input, context)) return input.shown.preamble;
					return [
						"You are an expert coding assistant operating inside the Pi agent harness.",
						"Read files before you change them, keep changes focused on the task, and state what you changed.",
						`Local date at the start of this context window: ${localDate()}.`,
					].join("\n");
				},
				{ tag: false },
			),
			Durable.section("addendum", () => {
				const text = services.resourceLoader
					.getAppendSystemPrompt()
					.filter((prompt) => prompt.trim() !== "")
					.join("\n\n");
				return text === "" ? undefined : text;
			}),
			Durable.section("project_context", () => {
				const files = services.resourceLoader.getAgentsFiles().agentsFiles;
				if (files.length === 0) return undefined;
				return [
					"Project-specific instructions and guidelines:",
					...files.map(
						({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
					),
				].join("\n\n");
			}),
			Durable.section("skills", (input) => {
				const { skills } = services.resourceLoader.getSkills();
				if (skills.length === 0) return undefined;
				const reader = skillFileReader(input.agent, services.settingsManager.getSettings().codemode?.mode === "only");
				if (reader === undefined) return undefined;
				const text = pi.formatSkillsForPrompt(skills, reader).trim();
				return text === "" ? undefined : text;
			}),
			Durable.section("cwd", () => services.cwd.replaceAll("\\", "/")),
			Durable.section("ordinary_only", () => {
				const lines: string[] = [];
				if (inventory.ordinaryOnly.length > 0) {
					lines.push(
						"Configured extensions with no native Durable form in this conversation:",
						...inventory.ordinaryOnly.map((path) => `- ${path}`),
					);
				}
				if ((inventory.failed?.length ?? 0) > 0) {
					lines.push(
						"Pi extension loader diagnostics:",
						...(inventory.failed ?? []).map((item) => `- ${item.path}: ${item.error}`),
					);
				}
				return lines.length === 0 ? undefined : lines.join("\n");
			}),
			Durable.section("package_source", () =>
				packageSources.length === 0
					? undefined
					: [
							"Pi settings configure a package directory that this conversation's host did not load. The host loaded the copy of that package that its starting process runs:",
							...packageSources.map((item) => `- configured ${item.configured}; loaded ${item.loaded}`),
						].join("\n"),
			),
		],
	});
}

/** Keep only the contributions whose source is a configured extension entrypoint. */
function matchContributions(
	contributions: readonly DurableContribution[],
	loadedPaths: readonly string[],
): DurableContribution[] {
	// The loader imports the canonical entry path, while a configured resolved path keeps its given form;
	// both sides resolve through the filesystem before identity is compared.
	const loaded = new Set(loadedPaths.map(realpathOrExact));
	return contributions.filter((contribution) => loaded.has(realpathOrExact(contribution.source)));
}

/** Longest loader diagnostic the inventory and its prompt section retain. */
export const LOAD_DIAGNOSTIC_MAX_CHARS = 240;

/** Collapse one loader diagnostic into a single bounded line for inventory and prompt use. */
function boundedLoadDiagnostic(text: string): string {
	const collapsed = text
		.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return collapsed.length > LOAD_DIAGNOSTIC_MAX_CHARS
		? `${collapsed.slice(0, LOAD_DIAGNOSTIC_MAX_CHARS - 3)}...`
		: collapsed;
}

/** Build the inventory from emitted contributions, loaded extension paths, and loader errors. */
function buildInventory(
	contributions: readonly DurableContribution[],
	loadedPaths: readonly string[],
	loadErrors: LoadExtensionsResult["errors"],
): DurableInventory {
	const emitted = new Set(contributions.map((contribution) => realpathOrExact(contribution.source)));
	const failed = loadErrors.map((item) => ({ path: item.path, error: boundedLoadDiagnostic(item.error) }));
	return {
		contributions: contributions.map((contribution) => ({
			name: contribution.name,
			source: contribution.source,
			commands: (contribution.commands ?? []).map((command) => ({
				name: command.name,
				description: command.description,
			})),
			...(contribution.display === undefined ? {} : { display: contribution.display }),
			...(contribution.panel === undefined ? {} : { panel: contribution.panel }),
		})),
		ordinaryOnly: loadedPaths.filter((path) => !emitted.has(realpathOrExact(path))),
		...(failed.length === 0 ? {} : { failed }),
	};
}

/** Map command names to their run functions, rejecting duplicate names. */
function buildCommands(contributions: readonly DurableContribution[]): Map<string, DurableCommand> {
	const commands = new Map<string, DurableCommand>();
	for (const contribution of contributions) {
		for (const command of contribution.commands ?? []) {
			if (commands.has(command.name)) throw new Error(`durable command "${command.name}" is declared more than once`);
			commands.set(command.name, command);
		}
	}
	return commands;
}

/** Install each contribution's native extension after the built-ins, in emission order. */
async function installContributions(
	registry: Durable.Registry,
	contributions: readonly DurableContribution[],
	host: DurableContributionHost,
	installed: Set<string>,
	toolLimitMs: number,
): Promise<readonly Durable.Extension[]> {
	const contributed: Durable.Extension[] = [];
	for (const contribution of contributions) {
		let extension: Durable.Extension;
		try {
			extension = await contribution.create(host);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`durable contribution "${contribution.name}" failed to create its extension: ${detail}`, {
				cause: error,
			});
		}
		validateExtension(extension, installed, `durable contribution "${contribution.name}"`);
		installed.add(extension.name);
		registry.install(limitExtensionToolTime(extension, toolLimitMs));
		contributed.push(extension);
	}
	return contributed;
}

/** Install the extensions a native built-in hook returned, before every contribution. */
function installBuiltins(
	registry: Durable.Registry,
	built: Durable.Extension | readonly Durable.Extension[],
	installed: Set<string>,
	toolLimitMs: number,
): void {
	for (const extension of Array.isArray(built) ? built : [built]) {
		validateExtension(extension, installed, "durable built-in");
		installed.add(extension.name);
		registry.install(limitExtensionToolTime(extension, toolLimitMs));
	}
}

/** A built-in bundle carries a named extension collection instead of one extension. */
function isBuiltinExecution(
	built: Durable.Extension | readonly Durable.Extension[] | DurableBuiltinExecution,
): built is DurableBuiltinExecution {
	return typeof built === "object" && built !== null && !Array.isArray(built) && "extensions" in built;
}

/** Install a native built-in hook result and register its release on the host, when it carries one. */
async function installBuiltinHook(
	registry: Durable.Registry,
	hook: NonNullable<CreateDurableServicesOptions["buildBuiltin"]>,
	host: DurableContributionHost,
	installed: Set<string>,
	toolLimitMs: number,
): Promise<DurableBuiltinExecution | undefined> {
	const built = await hook(host);
	if (!isBuiltinExecution(built)) {
		installBuiltins(registry, built, installed, toolLimitMs);
		return;
	}
	if (built.close !== undefined) host.onClose(built.close.bind(built));
	installBuiltins(registry, built.extensions, installed, toolLimitMs);
	await built.ready;
	return built;
}

/** Await every registered close callback in reverse order; report and collect every failure. */
async function drainClosers(
	closers: Array<() => void | Promise<void>>,
	report: (error: unknown) => void,
): Promise<unknown[]> {
	const failures: unknown[] = [];
	while (closers.length > 0) {
		const dispose = closers.pop();
		if (dispose === undefined) break;
		try {
			await dispose();
		} catch (error) {
			failures.push(error);
			report(error);
		}
	}
	return failures;
}

/** Release every registered close callback and execution environment, reporting every failure. */
async function releaseServices(
	closers: Array<() => void | Promise<void>>,
	envs: Map<string, NodeExecutionEnv>,
	report: (error: unknown) => void,
): Promise<void> {
	const failures = await drainClosers(closers, report);
	const cleanup = await Promise.allSettled(
		[...envs.values()].map((environment) => environment.cleanup(BACKGROUND_CONTEXT)),
	);
	envs.clear();
	for (const result of cleanup)
		if (result.status === "rejected") {
			failures.push(result.reason);
			report(result.reason);
		}
	failures.push(...(await drainClosers(closers, report)));
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "durable services cleanup failed");
}

/** Reject a malformed or duplicate-name extension before it enters the registry. */
function validateExtension(extension: Durable.Extension, installed: ReadonlySet<string>, owner: string): void {
	if (extension === null || typeof extension !== "object" || typeof extension.name !== "string")
		throw new Error(`${owner} did not return an extension`);
	if (installed.has(extension.name))
		throw new Error(`${owner} installs the duplicate extension name "${extension.name}"`);
}

/** Report the non-fatal bootstrap failures named by the contract. */
function reportIssues(
	report: (error: unknown) => void,
	collection: readonly Error[],
	services: AgentSessionServices,
	loaded: LoadExtensionsResult,
	contributions: readonly DurableContribution[],
): void {
	for (const error of collection) report(error);
	for (const item of services.diagnostics) if (item.type === "error") report(new Error(item.message));
	for (const item of loaded.errors) report(new Error(`${item.path}: ${item.error}`));
	const matched = new Set(loaded.extensions.map((extension) => realpathOrExact(extension.resolvedPath)));
	for (const contribution of contributions) {
		if (!matched.has(realpathOrExact(contribution.source)))
			report(
				new Error(
					`durable contribution "${contribution.name}" from ${contribution.source} matches no loaded extension entrypoint`,
				),
			);
	}
}

/** Build the public trust resolver for one cwd and saved store. */
function projectTrustResolver(
	pi: PiRuntime,
	options: CreateDurableServicesOptions,
	cwd: string,
	settingsManager: SettingsManager,
	agentDir: string,
	report: (error: unknown) => void,
): (input: { extensionsResult: LoadExtensionsResult }) => Promise<boolean> {
	if (options.resolveProjectTrust !== undefined) return options.resolveProjectTrust;
	const trustStore = options.trustStore ?? new pi.ProjectTrustStore(agentDir);
	return createProjectTrustResolver({
		cwd,
		settingsManager,
		trustStore,
		requiresTrust: pi.hasTrustRequiringProjectResources,
		...(options.trusted === undefined ? {} : { trusted: options.trusted }),
		...(options.askPrimary === undefined ? {} : { askPrimary: options.askPrimary }),
		onReport: report,
	});
}

/** Select the runner's Agent before Pi executes configured extension factories. */
function selectAgentEntry(path: string, selected: string): string {
	return /(?:^|\/)extensions\/agent\/index\.ts$/u.test(path) ? selected : path;
}

const AGENT_ENTRY = join("extensions", "agent", "index.ts");

/** One configured package directory and the directory a host loaded in its place. */
interface PackageSource {
	readonly configured: string;
	readonly loaded: string;
}

/** The package that holds the selected Agent at `extensions/agent/index.ts`. */
interface AgentPackage {
	readonly root: string;
	readonly name: string;
}

/** The runner's Agent, its package when a manifest names one, and the package directories replaced so far. */
interface AgentSelection {
	readonly agent: string;
	readonly package: AgentPackage | undefined;
	readonly replaced: PackageSource[];
	readonly report: (error: unknown) => void;
}

function manifestName(directory: string): string | undefined {
	try {
		const name = (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name?: unknown }).name;
		return typeof name === "string" && name !== "" ? name : undefined;
	} catch {
		return undefined;
	}
}

function agentPackage(selected: string): AgentPackage | undefined {
	const root = resolve(dirname(selected), "..", "..");
	if (join(root, AGENT_ENTRY) !== selected) return undefined;
	const name = manifestName(root);
	return name === undefined ? undefined : { root, name };
}

/** Resolve a local package source against its settings scope, as Pi does; undefined unless it is an existing directory. */
function localPackageDirectory(source: string, baseDir: string): string | undefined {
	const trimmed = source.trim();
	const path =
		trimmed === "~"
			? homedir()
			: trimmed.startsWith("~/")
				? join(homedir(), trimmed.slice(2))
				: resolve(baseDir, trimmed);
	try {
		const directory = realpathSync(path);
		return statSync(directory).isDirectory() ? directory : undefined;
	} catch {
		return undefined;
	}
}

/** Another directory of the runner's package: the same manifest name and an Agent entrypoint at the same place. */
function otherPackageCopy(directory: string, own: AgentPackage): boolean {
	if (directory === own.root || manifestName(directory) !== own.name) return false;
	try {
		return statSync(join(directory, AGENT_ENTRY)).isFile();
	} catch {
		return false;
	}
}

/**
 * Keep one package copy per host. Pi settings can name another directory of
 * the runner's package, such as a release that became active after the
 * starting process loaded its own. Loading that directory would run its Agent
 * beside the selected one, so the host loads the runner's directory instead.
 */
function selectPackageSource(source: string, baseDir: string, selection: AgentSelection): string {
	const entry = selectAgentEntry(source, selection.agent);
	if (entry !== source || selection.package === undefined) return entry;
	const configured = localPackageDirectory(source, baseDir);
	if (configured === undefined || !otherPackageCopy(configured, selection.package)) return source;
	const loaded = selection.package.root;
	if (!selection.replaced.some((item) => item.configured === configured)) {
		selection.replaced.push({ configured, loaded });
		selection.report(
			`Pi settings configure the package directory ${configured}. The selected Agent belongs to another copy of the same package (${selection.package.name}), so ${loaded} was loaded in its place.`,
		);
	}
	return loaded;
}

function selectAgentSettings(
	settings: ReturnType<SettingsManager["getGlobalSettings"]>,
	baseDir: string,
	selection: AgentSelection,
): ReturnType<SettingsManager["getGlobalSettings"]> {
	return {
		...settings,
		...(settings.packages === undefined
			? {}
			: {
					packages: settings.packages.map((entry) =>
						typeof entry === "string"
							? selectPackageSource(entry, baseDir, selection)
							: { ...entry, source: selectPackageSource(entry.source, baseDir, selection) },
					),
				}),
		...(settings.extensions === undefined
			? {}
			: { extensions: settings.extensions.map((path) => selectAgentEntry(path, selection.agent)) }),
	};
}

/** Keep SDK saves local, and defer project reads until Pi grants project trust. */
function selectedAgentSettingsManager(
	pi: PiRuntime,
	source: SettingsManager,
	selection: AgentSelection,
	baseDirs: Readonly<Record<"global" | "project", string>>,
): SettingsManager {
	const report = selection.report;
	const writes = new Map<"global" | "project", string>();
	const errors = new Map<"global" | "project", Error>();
	const read = (scope: "global" | "project") => {
		if (scope === "project") source.setProjectTrusted(true);
		for (const item of source.drainErrors()) {
			const error = new Error(
				`${item.scope} settings${item.path === undefined ? "" : ` ${item.path}`}: ${item.error.message}`,
				{ cause: item.error },
			);
			errors.set(item.scope, error);
			report(error);
		}
		const error = errors.get(scope);
		if (error !== undefined) throw error;
		return scope === "global" ? source.getGlobalSettings() : source.getProjectSettings();
	};
	return pi.SettingsManager.fromStorage(
		{
			withLock(scope, update) {
				const current = writes.get(scope);
				const settings =
					current === undefined
						? read(scope)
						: (JSON.parse(current) as ReturnType<SettingsManager["getGlobalSettings"]>);
				const next = update(JSON.stringify(selectAgentSettings(settings, baseDirs[scope], selection)));
				if (next !== undefined) writes.set(scope, next);
			},
		},
		{ projectTrusted: source.isProjectTrusted() },
	);
}

function selectedAgentResources(
	pi: PiRuntime,
	options: CreateDurableServicesOptions,
	cwd: string,
	agentDir: string,
	report: (error: unknown) => void,
) {
	// The selected host loads project settings only after the resource loader grants trust.
	const sourceSettings =
		options.settingsManager ??
		pi.SettingsManager.create(
			cwd,
			agentDir,
			options.agentExtensionPath === undefined ? undefined : { projectTrusted: false },
		);
	if (options.agentExtensionPath === undefined)
		return {
			settingsManager: sourceSettings,
			extensionPaths: options.extensionPaths,
			selectedAgent: undefined,
			packageSources: [],
		};
	if (!isAbsolute(options.agentExtensionPath))
		throw new Error("The selected Agent entrypoint must be an absolute file path");
	const selectedAgent = realpathSync(options.agentExtensionPath);
	if (!statSync(selectedAgent).isFile()) throw new Error("The selected Agent entrypoint must be a file");
	const selection: AgentSelection = {
		agent: selectedAgent,
		package: agentPackage(selectedAgent),
		replaced: [],
		report,
	};
	const settingsManager = selectedAgentSettingsManager(pi, sourceSettings, selection, {
		global: agentDir,
		project: join(cwd, pi.CONFIG_DIR_NAME),
	});
	const extensionPaths = [
		...new Set([selectedAgent, ...(options.extensionPaths ?? []).map((path) => selectAgentEntry(path, selectedAgent))]),
	];
	return { settingsManager, extensionPaths, selectedAgent, packageSources: selection.replaced };
}

function unselectedAgentContribution(data: unknown, selected: string | undefined): Error | undefined {
	if (selected === undefined || typeof data !== "object" || data === null) return undefined;
	const contribution = data as Record<string, unknown>;
	if (contribution.name !== "agent" || contribution.source === selected) return undefined;
	const source = typeof contribution.source === "string" ? contribution.source : "<invalid source>";
	return new Error(`An unselected Agent contribution was emitted from ${source}`);
}

function requireSelectedAgent(
	selected: string | undefined,
	contributions: readonly DurableContribution[],
	selectionError: Error | undefined,
): void {
	if (selectionError !== undefined) throw selectionError;
	if (selected !== undefined && !contributions.some((item) => item.name === "agent" && item.source === selected))
		throw new Error("The selected Agent entrypoint did not supply its native contribution");
}

function providerStreamSettings(settings: SettingsManager): NonNullable<Durable.HarnessSettings["stream"]> {
	const provider = settings.getProviderRetrySettings();
	const idle = settings.getHttpIdleTimeoutMs();
	return {
		transport: settings.getTransport(),
		timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2147483647 : idle),
		websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
		thinkingBudgets: settings.getThinkingBudgets(),
		maxRetries: provider.maxRetries,
		maxRetryDelayMs: provider.maxRetryDelayMs,
	};
}

function nativeCompactionSettings(settings: SettingsManager): Durable.CompactionSettings {
	const defaults = settings.getCompactionSettings();
	const configured = settings.getSettings().compaction?.modelOverrides;
	if (configured === undefined) return defaults;
	const valid = (tokens: unknown): tokens is number =>
		typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0;
	const overrides = Object.entries(configured ?? {}).flatMap(([model, entry]) => {
		const reserveTokens = entry?.reserveTokens;
		const keepRecentTokens = entry?.keepRecentTokens;
		// Missing fields must stay absent so a harness override does not hide a conversation setting.
		const fields = {
			...(valid(reserveTokens) ? { reserveTokens } : {}),
			...(valid(keepRecentTokens) ? { keepRecentTokens } : {}),
		};
		return Object.keys(fields).length === 0 ? [] : [[model, fields] as const];
	});
	return overrides.length === 0 ? defaults : { ...defaults, modelOverrides: Object.fromEntries(overrides) };
}

const defaultAgentEntrypoint = realpathSync(fileURLToPath(new URL("./index.ts", import.meta.url)));

function realpathOrExact(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function activityProjection(
	contributions: readonly DurableContribution[],
	host: DurableContributionHost,
	ready: () => boolean,
): Pick<DurableServices, "liveActivityView"> {
	const providers = contributions.flatMap((contribution) => {
		const getter = contribution.liveActivity;
		return getter === undefined ? [] : [{ source: contribution.name, read: () => getter(host) }];
	});
	if (providers.length === 0) return {};
	return {
		liveActivityView: (view) => (ready() ? withLiveActivity(view, providers, Durable.ROOT_CONVERSATION_ID) : view),
	};
}

/**
 * Add the built-in search as a resource source so Pi resolves its selectors and trust. Only the native factory
 * supplies the tool.
 */
function withToolSearchSource(options: CreateDurableServicesOptions) {
	const extensionFactories = [...(options.extensionFactories ?? [])];
	const addToolSearchSource =
		options.buildBuiltin !== undefined &&
		!extensionFactories.some(
			(factory) =>
				typeof factory !== "function" && factory.builtin === true && `builtin:${factory.name}` === TOOL_SEARCH_BUILTIN,
		);
	if (addToolSearchSource)
		extensionFactories.push({ name: TOOL_SEARCH_BUILTIN.slice("builtin:".length), builtin: true, factory: () => {} });
	return { extensionFactories, addToolSearchSource };
}

/**
 * Create cwd-bound Pi services, collect native Durable contributions from the
 * loaded configured extensions, and install the Durable registry.
 */
export async function createDurableServices(options: CreateDurableServicesOptions): Promise<DurableServices> {
	const pi = await loadPiRuntime(options.packageDir);
	const cwd = resolve(options.cwd);
	const agentDir = options.agentDir === undefined ? pi.getAgentDir() : resolve(options.agentDir);
	const report = options.onReport ?? (() => {});
	const { settingsManager, extensionPaths, selectedAgent, packageSources } = selectedAgentResources(
		pi,
		options,
		cwd,
		agentDir,
		report,
	);
	const canonicalAgent = selectedAgent ?? defaultAgentEntrypoint;

	const bus = pi.createEventBus();
	const contributions: DurableContribution[] = [];
	const collectionErrors: Error[] = [];
	let selectionError: Error | undefined;
	/** Answer every Agent entry request with the native entry for the canonical source, or a rejection. */
	const bindAgentEntry = (): (() => void) =>
		bus.on(AGENT_ENTRY_CHANNEL, (data) => {
			if (typeof data !== "object" || data === null) return;
			const request = data as AgentEntryRequest;
			if (request.version !== 1 || typeof request.source !== "string" || request.source === "") return;
			const resolvedSource = realpathOrExact(request.source);
			const accepted =
				selectedAgent === undefined
					? resolvedSource === canonicalAgent
					: request.source === selectedAgent || resolvedSource === selectedAgent;
			if (!accepted) {
				const reason = `An unselected Agent contribution was emitted from ${request.source}`;
				selectionError ??= new Error(reason);
				request.result = { kind: "rejected", reason };
				return;
			}
			request.result = { kind: "native", register: createNativeAgentEntry(request.source) };
		});
	const unsubscribeEntry = bindAgentEntry();
	const unsubscribe = bus.on("durable:contribution", (data) => {
		try {
			selectionError ??= unselectedAgentContribution(data, selectedAgent);
			contributions.push(readContribution(data, contributions, collectionErrors));
		} catch (error) {
			collectionErrors.push(error instanceof Error ? error : new Error(String(error)));
		}
	});
	const controller = new AbortController();
	const forwardAbort = () => controller.abort(options.signal?.reason);
	if (options.signal?.aborted) controller.abort(options.signal.reason);
	else options.signal?.addEventListener("abort", forwardAbort, { once: true });

	const resolveTrust = projectTrustResolver(pi, options, cwd, settingsManager, agentDir, report);
	const { extensionFactories, addToolSearchSource } = withToolSearchSource(options);
	let services: AgentSessionServices;
	try {
		services = await pi.createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
			resourceLoaderOptions: {
				eventBus: bus,
				...(extensionPaths === undefined ? {} : { additionalExtensionPaths: [...extensionPaths] }),
				...(options.skillPaths === undefined ? {} : { additionalSkillPaths: [...options.skillPaths] }),
				extensionFactories,
			},
			resourceLoaderReloadOptions: { resolveProjectTrust: resolveTrust },
		});
	} catch (error) {
		unsubscribeEntry();
		unsubscribe();
		options.signal?.removeEventListener("abort", forwardAbort);
		throw error;
	}
	unsubscribeEntry();
	unsubscribe();

	const envs = new Map<string, NodeExecutionEnv>();
	const closers: Array<() => void | Promise<void>> = [];
	let closed = false;
	let harnessValue: Durable.Harness | undefined;
	let installed = false;
	let closePromise: Promise<void> | undefined;
	/** A registration after shutdown already drained the list runs immediately. */
	const onClose = (dispose: () => void | Promise<void>): void => {
		if (!closed) {
			closers.push(dispose);
			return;
		}
		void Promise.resolve().then(dispose).catch(report);
	};
	/** Abort the host signal, then release every registered callback and environment. Idempotent. */
	const closeNow = async (): Promise<void> => {
		if (closePromise) return closePromise;
		options.signal?.removeEventListener("abort", forwardAbort);
		controller.abort();
		closePromise = (async () => {
			try {
				await releaseServices(closers, envs, report);
			} finally {
				closed = true;
			}
		})();
		return closePromise;
	};
	const env: NonNullable<Durable.HarnessOptions["env"]> = (target) => {
		if (closed) throw new Error("durable services are closed");
		const targetCwd = target.cwd ?? services.cwd;
		let environment = envs.get(targetCwd);
		if (environment === undefined) {
			environment = new NodeExecutionEnv({ cwd: targetCwd, shellPath: services.settingsManager.getShellPath() });
			envs.set(targetCwd, environment);
		}
		return environment;
	};

	/** Reload resources with the Agent entry binding installed for the whole reload; a rejected entry fails it. */
	const reloadResources = async (): Promise<void> => {
		if (closed) throw new Error("durable services are closed");
		const priorError = selectionError;
		selectionError = undefined;
		const unbind = bindAgentEntry();
		try {
			await services.resourceLoader.reload();
			if (selectionError !== undefined) throw selectionError;
		} finally {
			unbind();
			selectionError = priorError;
		}
	};

	try {
		const loaded = services.resourceLoader.getExtensions();
		reportIssues(report, collectionErrors, services, loaded, contributions);
		const loadedPaths = loaded.extensions
			.map((extension) => extension.resolvedPath)
			.filter((path) => !addToolSearchSource || path !== TOOL_SEARCH_BUILTIN);
		const matched = admitDisplays(matchContributions(contributions, loadedPaths), report);
		requireSelectedAgent(selectedAgent, matched, selectionError);
		const inventory = buildInventory(matched, loadedPaths, loaded.errors);
		const commands = buildCommands(matched);
		const window = new NativePromptWindow(() => host.harness, onClose);
		const builtin = buildBuiltin(pi, services, inventory, packageSources, window, controller.signal);
		const toolLimitMs = readSettings({ agentDir }).values.toolCallMaxMinutes * 60_000;
		const registry = Durable.createRegistry();
		registry.install(limitExtensionToolTime(builtin, toolLimitMs));
		const host: DurableContributionHost = {
			durable: Durable,
			services,
			cwd: services.cwd,
			agentDir: services.agentDir,
			storageId: options.storageId,
			catalogRoot: options.catalogRoot,
			get harness() {
				if (harnessValue === undefined) throw new Error("the durable contribution host has no open Harness yet");
				return harnessValue;
			},
			signal: controller.signal,
			launchIndependent:
				options.launchIndependent ??
				(async () => {
					throw new Error("This host has no independent launch capability");
				}),
			ordinarySession: () => options.ordinarySession?.(),
			onClose,
			inventory,
		};
		/** Install every native contribution against the open Harness, before scheduling starts. */
		const install = async (harness: Durable.Harness): Promise<void> => {
			if (installed) throw new Error("durable contributions are already installed");
			if (closed) throw new Error("durable services are closed");
			installed = true;
			harnessValue = harness;
			try {
				const installedNames = new Set([builtin.name]);
				const built =
					options.buildBuiltin === undefined
						? undefined
						: await installBuiltinHook(registry, options.buildBuiltin, host, installedNames, toolLimitMs);
				const contributed = await installContributions(registry, matched, host, installedNames, toolLimitMs);
				const discovery = built?.afterContributions?.(contributed, registry.snapshot());
				if (discovery !== undefined) installBuiltins(registry, discovery, installedNames, toolLimitMs);
			} catch (error) {
				try {
					await closeNow();
				} catch (cleanup) {
					throw new AggregateError([error, cleanup], "durable bootstrap and cleanup failed");
				}
				throw error;
			}
		};

		const settings: Durable.HarnessSettings = {
			/** Match ordinary request options; each provider owns its timeout and retry semantics. */
			get stream() {
				return providerStreamSettings(services.settingsManager);
			},
			get retry() {
				return services.settingsManager.getRetrySettings();
			},
			get compaction() {
				return nativeCompactionSettings(services.settingsManager);
			},
			/** One tool boundary places every queued steer input; the Pi setting does not select this. */
			steeringMode: "all",
			get followUpMode() {
				return services.settingsManager.getFollowUpMode();
			},
		};

		return {
			durable: Durable,
			services,
			contributionHost: host,
			registry,
			inventory,
			commands,
			...activityProjection(matched, host, () => installed && !closed),
			settings,
			env,
			install,
			reloadResources,
			close: closeNow,
		};
	} catch (error) {
		try {
			await closeNow();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "durable bootstrap and cleanup failed");
		}
		throw error;
	}
}
