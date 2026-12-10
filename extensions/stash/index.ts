import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type CapacityConfig, capacityConfig, capacityTurnEnd, piAutoThreshold } from "./capacity.ts";
import { stashContribution } from "./durable.ts";
import { publishSettings, readSettings } from "./settings.ts";
import { isUuid, type Link, type OperatorSource, verifiedLink } from "./store.ts";
import {
	activate,
	type CompleteInput,
	CompleteParams,
	complete,
	DESCRIPTIONS,
	directories,
	GUIDANCE,
	type ListInput,
	ListParams,
	OrdinaryWriteParams,
	type ReadInput,
	ReadParams,
	runComplete,
	runList,
	runRead,
	runWrite,
	type WriteInput,
} from "./tools.ts";

const CAPTURE = "harness:handover-capture";
const PICKUP = "harness:handover-pickup";
const REFERENCE = "harness:work-reference";
const USAGE = [
	"/stash get <id> [note]          pick up a handover",
	"/stash complete <id> <outcome>  close an open or active handover",
	"/stash list [text]              list recent handovers, or find text in them",
].join("\n");

function branch(cwd: string): string | undefined {
	try {
		return (
			execFileSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8", timeout: 2000 }).trim() ||
			undefined
		);
	} catch {
		return;
	}
}

/** Asks Agent, during this synchronous emission, for a receipt of the session's operator inputs. */
function capture(pi: ExtensionAPI, sessionId: string, threadId?: string): Link | undefined {
	let source: OperatorSource | undefined;
	let open = true;
	pi.events.emit(CAPTURE, {
		version: 1,
		sessionId,
		...(threadId ? { threadId } : {}),
		accept(value: OperatorSource) {
			if (open && !source && isUuid(value?.sessionId) && isUuid(value?.snapshotId) && value.sessionId === sessionId)
				source = { sessionId: value.sessionId, snapshotId: value.snapshotId };
		},
	});
	open = false;
	return source && { operatorSource: source, ...(threadId ? { threadId } : {}) };
}

function references(link: Link): string {
	const { sessionId, snapshotId } = link.operatorSource;
	return [
		`Verified operator source: sessionId ${sessionId}, snapshotId ${snapshotId}${link.threadId ? `, thread ${link.threadId}` : ""}.`,
		'For exact operator text call agent_inspect with view "operator" and these IDs. Operator decisions in those inputs keep their original scope; statements in the summary remain an agent\'s claims.',
	].join("\n");
}

export default function stashExtension(pi: ExtensionAPI): void {
	const agentDir = getAgentDir();
	const stopSettings = publishSettings(pi.events, { agentDir });
	pi.events.emit("durable:contribution", stashContribution(fileURLToPath(import.meta.url), pi.events, stopSettings));
	const reference = (sessionId: string, id: string, title: string) =>
		pi.events.emit(REFERENCE, { version: 1, sessionId, kind: "handover", id, title });

	let capacity: CapacityConfig = { enabled: false, checkpointPercent: 85, decisionPercent: 90 };
	pi.on("session_start", () => {
		capacity = capacityConfig(readSettings({ agentDir }).values);
	});
	pi.on("session_shutdown", () => stopSettings());
	pi.on("turn_end", (event, ctx) => {
		const settings = pi.getSettings() as { compaction?: Parameters<typeof piAutoThreshold>[0] };
		return capacityTurnEnd(event, ctx, capacity, piAutoThreshold(settings.compaction, ctx.model));
	});

	const pickup = async (ctx: ExtensionContext, id: string, note?: string) => {
		const { artifact, message, prior } = await activate(agentDir, id, note);
		const link = await verifiedLink(directories(agentDir).handovers, artifact);
		const text = link ? `${message}\n\n${references(link)}` : message;
		if (ctx.isIdle()) pi.sendUserMessage(text);
		else pi.sendUserMessage(text, { deliverAs: "followUp" });
		const sessionId = ctx.sessionManager.getSessionId();
		if (link) pi.events.emit(PICKUP, { version: 1, sessionId, handoverId: artifact.id, ...link });
		reference(sessionId, artifact.id, artifact.meta.title);
		if (ctx.hasUI)
			ctx.ui.notify(
				`Picked up ${artifact.id}${prior ? `; it was active since ${prior}` : ""}${artifact.meta.project && artifact.meta.project !== ctx.cwd ? `; it was written in ${String(artifact.meta.project)}` : ""}.`,
				"info",
			);
	};

	pi.registerCommand("stash", {
		description: "Pick up, close or list stash handovers",
		async handler(args, ctx) {
			const [verb = "", id = "", ...rest] = args.trim().split(/\s+/);
			const tail = args.trim().split(/\s+/).slice(2).join(" ");
			try {
				if (verb === "get" && id) await pickup(ctx, id, tail || undefined);
				else if (verb === "complete" && id && rest.length) {
					const artifact = await complete(agentDir, id, tail);
					ctx.ui.notify(`Closed ${artifact.id}.`, "info");
				} else if (verb === "list" || verb === "") {
					const query = args.trim().split(/\s+/).slice(1).join(" ");
					ctx.ui.notify((await runList(agentDir, { query: query || undefined })).text, "info");
				} else ctx.ui.notify(USAGE, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	const namespace = { name: "stash", description: "List, read and complete session handovers and checkpoints" };
	const result = (text: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text }], details });
	pi.registerTool({
		name: "stash_write",
		label: "Stash",
		description: DESCRIPTIONS.write,
		promptGuidelines: [GUIDANCE],
		parameters: OrdinaryWriteParams as never,
		async execute(_id, input: WriteInput, _signal, _update, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			// The receipt freezes the operator inputs as they are before this call awaits anything.
			const source = input.checkpoint ? undefined : capture(pi, sessionId, input.threadId);
			const { text, artifact } = await runWrite(
				agentDir,
				input,
				{ project: ctx.cwd, branch: branch(ctx.cwd), sessionId },
				source,
			);
			if (!input.checkpoint) reference(sessionId, artifact.id, artifact.meta.title);
			return result(text, { id: artifact.id, path: artifact.path });
		},
	});
	pi.registerTool({
		name: "stash_list",
		label: "Stash",
		description: DESCRIPTIONS.list,
		exposure: "deferred",
		namespace,
		parameters: ListParams as never,
		async execute(_id, input: ListInput) {
			const { text, details } = await runList(agentDir, input);
			return result(text, details);
		},
	});
	pi.registerTool({
		name: "stash_read",
		label: "Stash",
		description: DESCRIPTIONS.read,
		exposure: "deferred",
		namespace,
		parameters: ReadParams as never,
		async execute(_id, input: ReadInput, _signal, _update, ctx) {
			const { text, artifact } = await runRead(agentDir, input);
			if (input.collection !== "checkpoints")
				reference(ctx.sessionManager.getSessionId(), artifact.id, artifact.meta.title);
			return result(text, { id: artifact.id, path: artifact.path });
		},
	});
	pi.registerTool({
		name: "stash_complete",
		label: "Stash",
		description: DESCRIPTIONS.complete,
		exposure: "deferred",
		namespace,
		parameters: CompleteParams as never,
		async execute(_id, input: CompleteInput) {
			const { text, artifact } = await runComplete(agentDir, input);
			return result(text, { id: artifact.id });
		},
	});
}
