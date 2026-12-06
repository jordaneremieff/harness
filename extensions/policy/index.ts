/** Policy registration and operator controls over the shared event interpreter. */
import { fileURLToPath } from "node:url";
import { publishSettings, readSettings } from "./settings.ts";
import { toolDisplayPublisher } from "./tool-display.ts";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { createPolicyDurableExtension, policyPanelCommand, type PolicyDurableContribution } from "./durable.ts";
import { RuleRegistry, ruleAbsenceMessage, type RuleSnapshot } from "./local-rules.ts";
import { POLICY_MODES, type PolicyMode, resolvePolicyModeValue } from "./mode.ts";
import {
	capText,
	formatPolicyList,
	formatPolicyShow,
	readFireSummary,
	readRecentActivity,
	terminalSafe,
} from "./panel.ts";
import type { PolicyOperations, PolicyViewState } from "./operator-view.ts";
import type { Frame, View, ViewHost } from "./frame.ts";
import { PolicyRuntime } from "./runtime.ts";
import { formatTelemetry, readTelemetryPage } from "./telemetry.ts";
import {
	boundedInspection,
	COMMAND_PAGE_BYTES,
	capabilitiesPage,
	formatCatalog,
	type PolicyCapabilities,
	policyDataInspection,
	registerRuleTools,
	validateInspectionParams,
} from "./tools.ts";

const POLICY_MODE_FLAG = "policy-mode";
/** Bounds notices raised before the first session context; settings diagnostics and one mode error fit. */
const HELD_NOTICE_LIMIT = 16;
/** This extension's entrypoint; the ordinary frame binds the published view to its /policy registration. */
const POLICY_USAGE = [
	"Usage:",
	"  /policy                                      Open the policy panel (TUI only)",
	"  /policy list                                 Print rules, proposals, and authority health",
	"  /policy show <id-or-proposal-id>              Show a rule or proposal",
	"  /policy catalog [id]                         Inspect bundled starter definitions",
	"  /policy capabilities [cursor]                Inspect capabilities and one page of tools",
	"  /policy health | state                       Inspect the runtime",
	"  /policy explain <rule-id|call:call-id>        Explain a rule or recorded call",
	"  /policy preview <JSON>                       Preview without simulated execution or state changes",
	"  /policy data list [cursor]|show <name> [cursor]",
	"  /policy telemetry <from> <to> [cursor]       Summarize retained segments (YYYY-MM-DD, inclusive)",
	"  /policy mode                                Report the session mode",
	"  /policy help                                Show this usage",
].join("\n");
const CHAT_CONTROLS = new Set(["approve", "reject", "disable", "enable", "effect", "retire", "import", "reset"]);
const CHAT_DATA_CONTROLS = new Set(["set", "set-file", "remove"]);
const CHAT_USAGE = "Usage: ask an agent in chat to change policy.";
const MODE_EFFECT: Readonly<Record<PolicyMode, string>> = {
	observe: "Records every tool call and applies no mechanism.",
	notice: "Records tool outcomes and shows candidate effects through terminal notices.",
	annotate: "Records tool outcomes and adds eligible model guidance without input or error changes.",
	enforce: "Applies approved denials, corrections, and guidance; records final tool outcomes.",
};
function failureText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
function noticeLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
function scope(ctx: ExtensionContext) {
	return {
		...(ctx.model ? { provider: ctx.model.provider, model: `${ctx.model.provider}/${ctx.model.id}` } : {}),
		cwd: ctx.cwd,
	};
}

function choiceText(text: string): string {
	return capText(terminalSafe(text).replace(/[\r\n]+/g, " "), 240);
}

function showCompletions(partial: string, snapshot: RuleSnapshot): AutocompleteItem[] {
	const records = [...snapshot.records.values()]
		.filter((record) => record.id.startsWith(partial))
		.map((record) => ({
			value: `show ${record.id}`,
			label: record.id,
			description: choiceText(record.definition.purpose),
		}));
	const pending = snapshot.pending
		.filter((proposal) => proposal.id.startsWith(partial) || proposal.ruleId.startsWith(partial))
		.map((proposal) => ({
			value: `show ${proposal.id}`,
			label: `${proposal.ruleId} · pending ${proposal.operation}`,
			description: choiceText(proposal.candidate?.purpose ?? proposal.reason),
		}));
	return [...records, ...pending];
}

type CommandLevel = "info" | "warning" | "error";

interface PolicyCommandEnv {
	output: (ctx: ExtensionContext, text: string, level?: CommandLevel) => Promise<void>;
	loadRegistry: (ctx?: ExtensionContext) => Promise<RuleSnapshot>;
	registry: RuleRegistry;
	runtime: PolicyRuntime;
	dir: string;
	modeText: () => { mode: PolicyMode; source: string };
}

function ordinaryOperations(env: PolicyCommandEnv, ctx: ExtensionContext): PolicyOperations {
	return {
		load: async () => {
			const [snapshot, fireSummary, activity] = await Promise.all([
				env.loadRegistry(ctx),
				readFireSummary(env.dir),
				readRecentActivity(env.dir),
			]);
			return { snapshot, fireSummary, activity, scope: scope(ctx) };
		},
		refresh: () => env.loadRegistry(ctx),
		inspect: async (view, id) => ({
			text: boundedInspection(await env.runtime.inspect(view, id === undefined ? {} : { id }, ctx)),
			snapshot: await env.loadRegistry(ctx),
		}),
		data: async (args) => ({
			outcome: await policyDataInspection(env.registry, args),
			snapshot: await env.loadRegistry(ctx),
		}),
	};
}

type PolicyVerbHandler = (
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	verb: string,
	parts: string[],
	trimmed: string,
	snapshot: RuleSnapshot,
) => void | Promise<void>;

async function policyTelemetryVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	parts: string[],
): Promise<void> {
	if (parts.length !== 2 && parts.length !== 3) {
		await env.output(
			ctx,
			"Usage: /policy telemetry <from YYYY-MM-DD> <to YYYY-MM-DD> [cursor] (inclusive, at most 31 days)",
			"warning",
		);
		return;
	}
	const request = { from: parts[0], to: parts[1], ...(parts[2] === undefined ? {} : { cursor: parts[2] }) };
	await env.output(
		ctx,
		formatTelemetry(await readTelemetryPage(env.dir, request, { health: env.runtime.telemetryHealth() })),
	);
}

async function policyHelpVerb(env: PolicyCommandEnv, ctx: ExtensionCommandContext): Promise<void> {
	await env.output(ctx, POLICY_USAGE);
}

async function policyModeVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	_verb: string,
	parts: string[],
	_trimmed: string,
	snapshot: RuleSnapshot,
): Promise<void> {
	if (parts.length) {
		await env.output(ctx, "Usage: /policy mode", "warning");
		return;
	}
	const { mode, source } = env.modeText();
	await env.output(
		ctx,
		`${mode} (${source})\n${MODE_EFFECT[mode]}\n${
			snapshot.health.status === "degraded"
				? "Rule-store degradation caps mechanisms at notice."
				: "Rule store healthy."
		}`,
	);
}

async function policyListVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	_verb: string,
	parts: string[],
	_trimmed: string,
	snapshot: RuleSnapshot,
): Promise<void> {
	if (parts.length) {
		await env.output(ctx, "Usage: /policy list", "warning");
		return;
	}
	await env.output(ctx, formatPolicyList({ snapshot, fireSummary: await readFireSummary(env.dir) }));
}

async function policyShowVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	_verb: string,
	parts: string[],
	_trimmed: string,
	snapshot: RuleSnapshot,
): Promise<void> {
	if (parts.length !== 1) {
		await env.output(ctx, "Usage: /policy show <id-or-proposal-id>", "warning");
		return;
	}
	const shown = formatPolicyShow({ snapshot, fireSummary: await readFireSummary(env.dir) }, parts[0], scope(ctx));
	if (shown) await env.output(ctx, shown);
	else
		await env.output(
			ctx,
			ruleAbsenceMessage(snapshot.health, `No rule or pending proposal named "${parts[0]}".`),
			"warning",
		);
}

async function policyInspectVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	verb: string,
	parts: string[],
	_trimmed: string,
	_snapshot: RuleSnapshot,
): Promise<void> {
	if (verb === "capabilities" && parts.length <= 1) {
		const capabilities = (await env.runtime.inspect(verb, {}, ctx)) as PolicyCapabilities;
		await env.output(ctx, capabilitiesPage(capabilities, parts[0], COMMAND_PAGE_BYTES).text);
		return;
	}
	if (parts.length) {
		await env.output(ctx, `Usage: /policy ${verb}${verb === "capabilities" ? " [cursor]" : ""}`, "warning");
		return;
	}
	await env.output(ctx, JSON.stringify(await env.runtime.inspect(verb, {}, ctx), null, 2));
}

async function policyExplainVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	_verb: string,
	parts: string[],
	_trimmed: string,
	_snapshot: RuleSnapshot,
): Promise<void> {
	if (parts.length !== 1) {
		await env.output(ctx, "Usage: /policy explain <rule-id|call:call-id>", "warning");
		return;
	}
	await env.output(ctx, JSON.stringify(await env.runtime.inspect("explain", { id: parts[0] }, ctx), null, 2));
}

async function policyPreviewVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	verb: string,
	_parts: string[],
	trimmed: string,
	_snapshot: RuleSnapshot,
): Promise<void> {
	const text = trimmed.slice(verb.length).trim();
	if (Buffer.byteLength(text) > 262144) throw new Error("Preview exceeds the input bound");
	const params = JSON.parse(text);
	if (!params || typeof params !== "object" || Array.isArray(params))
		throw new Error("Preview requires an inspection object");
	if (params.view !== undefined && params.view !== "preview")
		throw new Error("The preview command requires view preview");
	validateInspectionParams({ ...params, view: "preview" });
	await env.output(ctx, JSON.stringify(await env.runtime.inspect("preview", params, ctx), null, 2));
}

async function policyCatalogVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	_verb: string,
	parts: string[],
	_trimmed: string,
	_snapshot: RuleSnapshot,
): Promise<void> {
	if (parts.length > 1) {
		await env.output(ctx, "Usage: /policy catalog [id]", "warning");
		return;
	}
	await env.output(ctx, formatCatalog(env.registry, parts[0]));
}

async function policyDataVerb(
	env: PolicyCommandEnv,
	ctx: ExtensionCommandContext,
	_verb: string,
	parts: string[],
	_trimmed: string,
	snapshot: RuleSnapshot,
): Promise<void> {
	if (ctx.mode === "tui" && ctx.hasUI) {
		const verb = parts[0] ?? (await ctx.ui.select("Inspect policy data", ["list", "show"]));
		if (!verb) return;
		if (!parts.length) parts = [verb];
		if (verb === "show" && parts.length === 1 && snapshot.data.size) {
			const name = await ctx.ui.select("Select policy data", [...snapshot.data.keys()]);
			if (!name) return;
			parts.push(name);
		}
	}
	await env.output(ctx, await policyDataInspection(env.registry, parts.join(" ")));
}

export default function registerPolicy(pi: ExtensionAPI): void {
	const { registerTool, publish } = toolDisplayPublisher(pi);
	const eventBus = pi.events;
	const agentDir = getAgentDir();
	const configured = readSettings({ agentDir });
	/**
	 * A reload or an in-process services copy runs this factory while a TUI owns the terminal,
	 * and a direct console write there paints over the editor at the hardware cursor. Notices
	 * wait for a session context, then use its UI, or stderr when the session has none.
	 */
	let noticeContext: ExtensionContext | undefined;
	type StartupNotice = { text: string; level: "warning" | "error"; tuiText?: string };
	const heldNotices: StartupNotice[] = [];
	const report = ({ text, level, tuiText = text }: StartupNotice): void => {
		try {
			if (!noticeContext) {
				if (heldNotices.length < HELD_NOTICE_LIMIT) heldNotices.push({ text, level, tuiText });
				return;
			}
			const safe = terminalSafe(text);
			if (noticeContext.hasUI) {
				const message = noticeContext.mode === "tui" ? noticeLine(terminalSafe(tuiText)) : safe;
				noticeContext.ui.notify(message, level);
			} else process.stderr.write(`${safe}\n`);
		} catch {
			/* Reporting has no authority. */
		}
	};
	const bindNotices = (ctx: ExtensionContext): void => {
		noticeContext = ctx;
		for (const held of heldNotices.splice(0)) report(held);
	};
	pi.on("session_start", (_event, ctx) => bindNotices(ctx));
	for (const diagnostic of configured.diagnostics) {
		const detail = `${diagnostic.field} (${diagnostic.source}): ${diagnostic.message}`;
		report({ text: `[policy] ${detail}`, level: "warning", tuiText: `Policy setting ${detail}` });
	}
	const disposeSettings = publishSettings(eventBus, { agentDir });
	let frame: Frame | undefined;
	let opening: { controller: AbortController; closed: Promise<void> } | undefined;
	pi.on("session_shutdown", () => {
		opening?.controller.abort();
		frame?.close();
		disposeSettings();
	});
	eventBus.emit("durable:contribution", {
		name: "policy",
		source: fileURLToPath(import.meta.url),
		display: { version: 1, entry: "./display.ts", export: "toolDisplay" },
		panel: { version: 1, entry: "./operator-panel.ts", export: "operatorPanel", command: "policy" },
		commands: [policyPanelCommand],
		create: (host) => {
			disposeSettings();
			const disposeNativeSettings = publishSettings(eventBus, { agentDir: host.agentDir });
			host.onClose(disposeNativeSettings);
			return createPolicyDurableExtension(host);
		},
	} satisfies PolicyDurableContribution);
	pi.registerFlag(POLICY_MODE_FLAG, {
		type: "string",
		description: `Policy mode (${POLICY_MODES.join(", ")}); overrides configured machine mode`,
	});
	const dir = configured.values.dir;
	const retention = {
		maxBytes: configured.values.telemetryMaxBytes,
		maxAgeDays: configured.values.telemetryMaxAgeDays,
	};
	const registry = new RuleRegistry(dir, {
		onNotice(message) {
			report({ text: message, level: "error" });
		},
	});
	let runtime: PolicyRuntime;
	const loadRegistry = async (ctx?: ExtensionContext): Promise<RuleSnapshot> => {
		if (ctx) bindNotices(ctx);
		const snapshot = await registry.snapshot();
		runtime?.sync(snapshot);
		return snapshot;
	};
	let mode: PolicyMode = configured.values.mode;
	let resolved = false;
	let valid = true;
	const modeRecord = configured.records.find((record) => record.key === "mode");
	if (!modeRecord) throw new Error("Policy mode declaration is missing");
	let modeSource =
		modeRecord.origin === "env"
			? modeRecord.env
			: modeRecord.origin === "file"
				? `${configured.source.path}: policy.mode`
				: "default";
	if (modeRecord.status === "invalid") modeSource += "; invalid configured input, safe default";
	const ensureMode = (): boolean => {
		if (resolved) return valid;
		resolved = true;
		try {
			const flag = pi.getFlag(POLICY_MODE_FLAG);
			if (typeof flag === "string") {
				mode = resolvePolicyModeValue(flag, `--${POLICY_MODE_FLAG}`);
				modeSource = `--${POLICY_MODE_FLAG}`;
			}
		} catch (error) {
			valid = false;
			report({
				text: `[policy] Invalid mode configuration: ${failureText(error)}`,
				level: "error",
				tuiText: `Policy mode configuration is invalid: ${failureText(error)}`,
			});
		}
		return valid;
	};
	runtime = new PolicyRuntime(
		pi,
		loadRegistry,
		() => mode,
		dir,
		ensureMode,
		undefined,
		undefined,
		undefined,
		true,
		retention,
	);
	registerRuleTools(
		pi,
		{
			registry,
			loadRegistry,
			getMode: () => (ensureMode() ? mode : "unavailable"),
			actionControl: (params, ctx) => runtime.actionControl(params, ctx as ExtensionContext),
			resetRevision: (id) => runtime.resetRevision(id),
			reset: (id, reason, revision) => runtime.reset(id === "--all" ? undefined : [id], reason, revision),
			telemetry: (request) => readTelemetryPage(dir, request, { health: runtime.telemetryHealth() }),
			inspect: (view, params, ctx) => runtime.inspect(view, params, ctx as ExtensionContext),
		},
		registerTool,
	);
	publish();
	runtime.attach();
	const viewStates = new Map<string, PolicyViewState>();
	/** One editor slot for Policy. Hold it during the imports as well as while the view is open. */
	const openPolicyFrame = async (
		ctx: ExtensionContext,
		makeView: () => Promise<(host: ViewHost) => View>,
	): Promise<void> => {
		if (opening) return;
		const controller = new AbortController();
		let close!: () => void;
		const closed = new Promise<void>((resolve) => {
			close = resolve;
		});
		opening = { controller, closed };
		try {
			const [{ openFrame }, view] = await Promise.all([import("./frame.ts"), makeView()]);
			if (!controller.signal.aborted)
				await openFrame(ctx, view, (current) => {
					frame = current;
				});
		} finally {
			opening = undefined;
			close();
		}
	};
	const browse = (ctx: ExtensionContext) =>
		openPolicyFrame(ctx, async () => {
			const module = await import("./operator-view.ts");
			const id = ctx.sessionManager.getSessionId();
			const state = viewStates.get(id) ?? module.createPolicyViewState();
			viewStates.set(id, state);
			return (host) => module.policyView(host, ordinaryOperations(commandEnv, ctx), state);
		});
	const showReport = async (ctx: ExtensionContext, text: string, verb?: string): Promise<void> => {
		try {
			while (opening) {
				const previous = opening;
				await previous.closed;
				if (previous.controller.signal.aborted) return;
			}
			const title = verb ? `Policy report: /policy ${verb}` : "Policy report";
			await openPolicyFrame(ctx, async () => {
				const { CommandReport } = await import("./reader.ts");
				return (host) => new CommandReport(title, host, text);
			});
		} catch (error) {
			ctx.ui.notify(noticeLine(`Policy report did not open: ${terminalSafe(failureText(error))}`), "error");
		}
	};
	const output = async (
		ctx: ExtensionContext,
		text: string,
		level: CommandLevel = "info",
		verb?: string,
	): Promise<void> => {
		const safe = capText(terminalSafe(text), 32768);
		if (ctx.mode === "tui" && ctx.hasUI) {
			if (/[\r\n]/.test(safe)) return showReport(ctx, safe, verb);
			ctx.ui.notify(noticeLine(safe), level);
			return;
		}
		// RPC and print retain their existing failure channel for usage and refused requests.
		const error = level !== "info";
		if (ctx.hasUI) {
			ctx.ui.notify(safe, error ? "error" : "info");
			return;
		}
		if (ctx.mode === "json") {
			pi.appendEntry("policy_command", { text: safe });
			return;
		}
		(error ? process.stderr : process.stdout).write(`${safe}\n`);
	};
	const openPanel = async (ctx: ExtensionContext): Promise<void> => {
		try {
			if (!ensureMode()) return output(ctx, "Policy is stopped because its mode configuration is invalid.", "error");
			if (ctx.mode !== "tui" || !ctx.hasUI)
				return output(ctx, "The policy view requires TUI mode. Run: /policy list", "warning");
			await browse(ctx);
		} catch (error) {
			return output(ctx, `Policy registry action failed: ${failureText(error)}`, "error");
		}
	};
	pi.registerShortcut("ctrl+alt+p", {
		description: "Open the policy view",
		handler: openPanel,
	});

	const commandEnv: PolicyCommandEnv = {
		output,
		loadRegistry,
		registry,
		runtime,
		dir,
		modeText: () => ({ mode, source: modeSource }),
	};
	const POLICY_VERB_HANDLERS: Readonly<Record<string, PolicyVerbHandler>> = {
		help: policyHelpVerb,
		mode: policyModeVerb,
		list: policyListVerb,
		show: policyShowVerb,
		capabilities: policyInspectVerb,
		state: policyInspectVerb,
		health: policyInspectVerb,
		explain: policyExplainVerb,
		preview: policyPreviewVerb,
		catalog: policyCatalogVerb,
		data: policyDataVerb,
	};
	pi.registerCommand("policy", {
		description: "Inspect policy behavior, data, observation periods, and operator gates",
		async getArgumentCompletions(prefix: string): Promise<AutocompleteItem[]> {
			const [verb, ...parts] = prefix.trimStart().split(/\s+/);
			const partial = parts.at(-1) ?? verb;
			if (!parts.length)
				return [...Object.keys(POLICY_VERB_HANDLERS), "telemetry"]
					.filter((value) => value.startsWith(partial))
					.map((value) => ({ value, label: value }));
			const complete = (choices: Iterable<string>): AutocompleteItem[] =>
				[...choices]
					.filter((value) => value.startsWith(partial))
					.map((value) => ({
						value: [verb, ...parts.slice(0, -1), value].join(" "),
						label: value,
					}));
			const position = [verb, ...parts.slice(0, -1)].join(" ");
			try {
				switch (position) {
					case "catalog":
						return complete(registry.catalogRows().map((row) => row.id));
					case "data":
						return complete(["list", "show"]);
					case "show":
						return showCompletions(partial, await loadRegistry());
					case "explain":
						return complete((await loadRegistry()).records.keys());
					case "data show":
						return complete((await loadRegistry()).data.keys());
					default:
						return [];
				}
			} catch {
				return [];
			}
		},
		async handler(args, ctx) {
			const trimmed = args.trim();
			if (!trimmed) return openPanel(ctx);
			const [verb, ...parts] = trimmed.split(/\s+/);
			if (CHAT_CONTROLS.has(verb) || (verb === "data" && CHAT_DATA_CONTROLS.has(parts[0])))
				return output(ctx, CHAT_USAGE, "warning");
			if (!ensureMode()) return output(ctx, "Policy is stopped because its mode configuration is invalid.", "error");
			const env: PolicyCommandEnv = {
				...commandEnv,
				output: (context, text, level) => output(context, text, level, verb),
			};
			try {
				if (verb === "telemetry") return await policyTelemetryVerb(env, ctx, parts);
				if (!Object.hasOwn(POLICY_VERB_HANDLERS, verb))
					return output(ctx, `Unknown /policy action "${verb}". Use /policy help.`, "warning");
				return await POLICY_VERB_HANDLERS[verb](env, ctx, verb, parts, trimmed, await loadRegistry(ctx));
			} catch (error) {
				return output(ctx, `Policy registry action failed: ${failureText(error)}`, "error");
			}
		},
	});
}
