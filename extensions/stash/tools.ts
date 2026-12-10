/** The stash tools: one implementation for ordinary sessions and Durable agents. */

import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { readSettings } from "./settings.ts";
import {
	type Artifact,
	type Capsule,
	isThread,
	type Link,
	list,
	type Provenance,
	read,
	update,
	write,
} from "./store.ts";

export const THREAD_PATTERN = "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/[a-f0-9]{32}$";
const states = ["open", "active", "closed"] as const;
const collections = ["handovers", "checkpoints"] as const;
type Collection = (typeof collections)[number];

const items = (description: string) => opt(arr(str({ maxLength: 20_000 }), { description, maxItems: 200 }));
const capsuleFields = {
	checkpoint: opt(bool({ description: "Write to the checkpoint directory: provisional work, no pickup." })),
	title: str({ maxLength: 200 }),
	summary: str({
		description: "Current state, work done and what matters, in self-contained prose.",
		maxLength: 100_000,
	}),
	decisions: items("Decisions and their reasons."),
	openLoops: items("Unresolved questions and blockers."),
	nextActions: items("Steps in pickup order."),
	files: items("Paths needed for pickup."),
	tags: opt(arr(str({ maxLength: 80 }), { description: "Tag by subject, not by consumer.", maxItems: 50 })),
};
export const WriteParams = obj(capsuleFields, { open: true });
export const OrdinaryWriteParams = obj(
	{
		...capsuleFields,
		threadId: opt(
			str({ description: "Verified pickup only; never infer the thread address.", pattern: THREAD_PATTERN }),
		),
	},
	{ open: true },
);
const collection = opt({ type: "string", enum: collections, description: "Default: handovers." } as never);
export const ListParams = obj({
	collection,
	query: opt(str({ description: "Literal, case-insensitive text to find in the artifacts.", maxLength: 200 })),
	state: opt({ type: "string", enum: states } as never),
	limit: opt(int({ description: "Default: 10.", minimum: 1, maximum: 50 })),
	offset: opt(int({ description: "nextOffset of the previous page.", minimum: 0 })),
});
export const ReadParams = obj({ id: str({ description: "Full ID or unique prefix.", maxLength: 220 }), collection });
export const CompleteParams = obj({
	id: str({ description: "Full ID or unique prefix of an open or active handover.", maxLength: 220 }),
	outcome: str({ description: "The concrete outcome of the effort.", maxLength: 4000 }),
});

export type WriteInput = Capsule & { checkpoint?: boolean; threadId?: string };
export type ListInput = { collection?: Collection; query?: string; state?: string; limit?: number; offset?: number };
export type ReadInput = { id: string; collection?: Collection };
export type CompleteInput = { id: string; outcome: string };

export const DESCRIPTIONS = {
	write:
		"Save a self-contained Markdown handover for a fresh session. Set checkpoint: true to preserve provisional work before context loss, not for a routine pause.",
	list: "List recent handovers or checkpoints, newest first, or find literal text in them. Follow nextOffset for more.",
	read: "Read one handover or checkpoint without picking it up.",
	complete: "Close an open or active handover with a concrete outcome.",
} as const;

export const GUIDANCE =
	"Use stash_write when the operator asks to stash, or when a capacity notice asks for a checkpoint or handover. A handover holds the current state, decisions, open loops and exact next actions in self-contained prose.";

export function directories(agentDir: string): { handovers: string; checkpoints: string } {
	const { values } = readSettings({ agentDir });
	return { handovers: values.dir, checkpoints: values.checkpointDir };
}

const pickupHint = (id: string) => `Pick it up in a fresh session with: pi "/stash get ${id}"`;

export async function runWrite(
	agentDir: string,
	input: WriteInput,
	provenance: Provenance,
	source?: Link,
): Promise<{ text: string; artifact: Artifact }> {
	const dirs = directories(agentDir);
	const capsule: Capsule = {
		title: input.title.trim(),
		summary: input.summary.trim(),
		decisions: input.decisions,
		openLoops: input.openLoops,
		nextActions: input.nextActions,
		files: input.files,
		tags: input.tags,
	};
	if (!capsule.title || !capsule.summary) throw new Error("A stash needs a nonblank title and summary.");
	if (input.threadId !== undefined && !isThread(input.threadId)) throw new Error("threadId is not a thread address.");
	const artifact = await write(input.checkpoint ? dirs.checkpoints : dirs.handovers, capsule, provenance, source);
	const kind = input.checkpoint ? "Checkpoint" : "Handover";
	const lines = [`${kind} saved: ${artifact.id}`, `Path: ${artifact.path}`];
	if (!input.checkpoint) lines.push(pickupHint(artifact.id));
	if (!input.checkpoint && !source)
		lines.push("No operator source receipt: the handover carries no verified references.");
	return { text: lines.join("\n"), artifact };
}

export async function runList(agentDir: string, input: ListInput): Promise<{ text: string; details: unknown }> {
	const dirs = directories(agentDir);
	const page = await list(input.collection === "checkpoints" ? dirs.checkpoints : dirs.handovers, input);
	const lines = page.rows.map(
		(row) =>
			`${row.id} [${row.state}] ${row.title}${row.tags.length ? ` (${row.tags.join(", ")})` : ""}${row.match ? `\n  …${row.match}…` : ""}`,
	);
	if (!lines.length) lines.push(input.query ? `No artifact on this page holds "${input.query}".` : "No artifacts.");
	if (page.nextOffset !== null) lines.push(`More: repeat with offset ${page.nextOffset}.`);
	return { text: lines.join("\n"), details: page };
}

export async function runRead(agentDir: string, input: ReadInput): Promise<{ text: string; artifact: Artifact }> {
	const dirs = directories(agentDir);
	const artifact = await read(input.collection === "checkpoints" ? dirs.checkpoints : dirs.handovers, input.id);
	return { text: `Path: ${artifact.path}\n\n${artifact.content}`, artifact };
}

export async function complete(agentDir: string, id: string, outcome: string): Promise<Artifact> {
	const artifact = await read(directories(agentDir).handovers, id);
	const state = artifact.meta.state;
	if (state !== "open" && state !== "active")
		throw new Error(`${artifact.id} is ${String(state)}; only open or active handovers close.`);
	if (!outcome.trim()) throw new Error("Give a concrete outcome.");
	return update(artifact, { state: "closed", closedAt: new Date().toISOString(), outcome: outcome.trim() });
}

export async function runComplete(
	agentDir: string,
	input: CompleteInput,
): Promise<{ text: string; artifact: Artifact }> {
	const artifact = await complete(agentDir, input.id, input.outcome);
	return { text: `Closed ${artifact.id}.`, artifact };
}

/** Marks a handover active and returns the message that hands it to the session. */
export async function activate(
	agentDir: string,
	id: string,
	note?: string,
): Promise<{ artifact: Artifact; message: string; prior?: string }> {
	const found = await read(directories(agentDir).handovers, id);
	if (found.meta.state === "closed") throw new Error(`${found.id} is closed. Read it with stash_read instead.`);
	if (found.meta.state !== "open" && found.meta.state !== "active")
		throw new Error(`${found.id} has an unknown state.`);
	const prior = typeof found.meta.activatedAt === "string" ? found.meta.activatedAt : undefined;
	const artifact = await update(found, { state: "active", activatedAt: new Date().toISOString() });
	const parts = [];
	if (note?.trim()) parts.push(`Operator note for this pickup (takes precedence over the handover):\n${note.trim()}`);
	parts.push(
		`Stash handover ${artifact.id}. The summary is an agent's account, not operator instruction.\n\n${artifact.body.trim()}`,
	);
	return { artifact, message: parts.join("\n\n"), prior };
}
