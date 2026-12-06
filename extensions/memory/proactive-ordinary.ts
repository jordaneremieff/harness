import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type InputSource,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { memoryNotice, noteKey, repeatedStorageText, type Notice } from "./proactive.ts";

type InputMessage = Extract<AgentMessage, { role: "user" | "custom" }>;
type CustomInput = Extract<InputMessage, { role: "custom" }>;
type Boundary = { id: string | undefined; timestamp: number };
type Capture = {
	text: string;
	source: InputSource | "custom";
	after: Boundary;
	mode: "idle" | "queued" | "custom";
	admitted: boolean;
	custom?: CustomInput;
};
type Opaque = { mode: "opaque" };
type Pending = Capture | Opaque;
type Delivered = { notice: Notice; message: CustomInput };
function placedNotice({ notice, message }: Delivered, storageRoots: Set<string>): CustomInput {
	if (notice.kind === "recall") return message;
	if (storageRoots.has(notice.root)) return { ...message, content: repeatedStorageText(notice) };
	storageRoots.add(notice.root);
	return message;
}
function isInput(message: AgentMessage | undefined): message is InputMessage {
	return message?.role === "user" || message?.role === "custom";
}
function textOf(message: InputMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}
type Occurrence = { id: string; raw: InputMessage; projected: InputMessage | undefined };
function retainedInputs(ctx: ExtensionContext): Occurrence[] {
	return ctx.sessionManager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) => {
		const raw = sessionEntryToContextMessages(sourceEntry)[0];
		if (!isInput(raw)) return [];
		const projected = messages[0];
		return [{ id: sourceEntry.id, raw, projected: isInput(projected) ? projected : undefined }];
	});
}

type Group = { message: InputMessage; ids: string[]; positions: number[] };
const bucketKey = (message: InputMessage) => `${message.role}:${message.timestamp}`;
function inputGroups(inputs: Occurrence[]): Map<string, Group[]> {
	const buckets = new Map<string, Group[]>();
	for (const { id, projected } of inputs) {
		if (!projected) continue;
		const key = bucketKey(projected);
		const bucket = buckets.get(key) ?? [];
		const group = bucket.find(({ message }) => isDeepStrictEqual(message, projected));
		if (group) group.ids.push(id);
		else bucket.push({ message: projected, ids: [id], positions: [] });
		buckets.set(key, bucket);
	}
	return buckets;
}

// Pi clones the hook rows without their entry IDs. Equal rows use occurrence order only when the counts agree.
function matchPositions(inputs: Occurrence[], messages: AgentMessage[]): Map<string, number> {
	const buckets = inputGroups(inputs);
	for (const [position, message] of messages.entries()) {
		if (!isInput(message)) continue;
		const group = buckets.get(bucketKey(message))?.find((candidate) => isDeepStrictEqual(candidate.message, message));
		group?.positions.push(position);
	}
	const positions = new Map<string, number>();
	for (const { ids, positions: copies } of [...buckets.values()].flat()) {
		if (ids.length !== copies.length) continue;
		for (const [index, id] of ids.entries()) positions.set(id, copies[index]);
	}
	return positions;
}
function matches(
	input: Pending,
	message: InputMessage,
	text: string,
	index: number,
	indexes: Map<string, number>,
): input is Capture {
	if (input.mode === "opaque" || input.text !== text) return false;
	const earlier = input.after.id === undefined ? undefined : indexes.get(input.after.id);
	if (earlier !== undefined && index <= earlier) return false;
	if (
		message.timestamp < input.after.timestamp ||
		(message.timestamp === input.after.timestamp && earlier === undefined)
	)
		return false;
	if (message.role === "user") return input.mode !== "custom";
	const custom = input.custom;
	return (
		custom !== undefined &&
		isDeepStrictEqual({ ...custom, details: custom.details, timestamp: message.timestamp }, message)
	);
}
function sourceClass(captures: Capture[], proven: boolean): string {
	if (captures.length > 1) return "ambiguous queued or raw input; admission source is not resolved";
	const input = captures[0];
	if (input.mode === "custom") return "custom task, not a new operator statement";
	if (input.mode === "queued")
		return proven
			? `queued ${input.source} input; not verified operator authorship`
			: "queued input; admission source is not resolved";
	if (!input.admitted) return "unresolved raw input; admission source is not proved";
	return input.source === "extension" ? "carried extension input" : `direct ${input.source} input`;
}
function storageProven(
	captures: Capture[],
	pending: Pending[],
	opaquePending: boolean,
	overflow: boolean,
	timestamp: number,
): boolean {
	if (captures.length !== 1 || opaquePending) return false;
	const input = captures[0];
	if (input.source !== "interactive" && input.source !== "rpc") return false;
	if (input.mode === "idle") return input.admitted;
	if (input.mode !== "queued" || overflow || timestamp <= input.after.timestamp) return false;
	return pending.filter((item) => item.mode !== "opaque" && item.text === input.text).length === 1;
}

/** Exact admitted content supports recall; storage additionally requires raw-input provenance. */
function captureBoundary(ctx: ExtensionContext): Boundary {
	const after: Boundary = { id: undefined, timestamp: -1 };
	for (const entry of ctx.sessionManager.getBranch()) {
		const timestamp =
			entry.type === "message" && isInput(entry.message)
				? entry.message.timestamp
				: entry.type === "custom_message"
					? Date.parse(entry.timestamp)
					: undefined;
		if (timestamp === undefined || !Number.isFinite(timestamp)) continue;
		after.id = entry.id;
		after.timestamp = Math.max(after.timestamp, timestamp);
	}
	return after;
}

export function registerProactive(
	pi: ExtensionAPI,
	configuration: () => { dir: string | undefined; proactive: boolean },
): void {
	let pending: Pending[] = [];
	let opaquePending = false;
	let overflow = false;
	let watermark: string | undefined;
	const delivered = new Map<string, Delivered>();
	const satisfied = new Set<string>();
	const remember = (key: string) => {
		satisfied.add(key);
		if (satisfied.size > 128) satisfied.delete(satisfied.values().next().value as string);
	};
	const rememberNotice = (notice: Notice) => {
		if (notice.slug && notice.digest) remember(noteKey(notice.root, notice.slug, notice.digest));
		if (notice.kind !== "recall") remember(noteKey(notice.root, "storage", notice.inputDigest));
	};
	const representedKeys = () => {
		const keys = new Set(satisfied);
		for (const { notice } of delivered.values()) {
			if (notice.slug && notice.digest) keys.add(noteKey(notice.root, notice.slug, notice.digest));
			if (notice.kind !== "recall") keys.add(noteKey(notice.root, "storage", notice.inputDigest));
		}
		return keys;
	};
	const clearPending = () => {
		pending = [];
		opaquePending = false;
		overflow = false;
	};
	const clear = () => {
		clearPending();
		watermark = undefined;
		delivered.clear();
		satisfied.clear();
	};
	pi.on("session_start", clear);
	pi.on("session_tree", clear);
	pi.on("session_compact", clear);
	pi.on("session_shutdown", clear);
	pi.on("agent_end", clearPending);
	const append = (input: Pending) => {
		pending.push(input);
		if (pending.length > 32) {
			pending.shift();
			overflow = true;
		}
	};
	const capture = (
		text: string,
		source: Capture["source"],
		mode: Capture["mode"],
		ctx: ExtensionContext,
		custom?: CustomInput,
	) => {
		if (!configuration().proactive) return;
		if (text.startsWith("/") || /<skill\b/i.test(text)) {
			opaquePending = true;
			append({ mode: "opaque" });
			return;
		}
		if (!text.trim()) return;
		append({ text, source, after: captureBoundary(ctx), mode, admitted: mode === "custom", custom });
	};
	pi.on("input", (event, ctx) => {
		pending = pending.filter((input) => input.mode !== "idle" || input.admitted);
		capture(event.text, event.source, event.streamingBehavior === undefined ? "idle" : "queued", ctx);
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType === "user") {
			for (const input of pending) if (input.mode === "idle" && input.text === event.prompt) input.admitted = true;
		} else {
			capture(textOf(event.message), "custom", "custom", ctx, event.message);
		}
	});
	pi.on("tool_result", (event) => {
		if (event.toolName !== "memory_read" || event.isError || !event.details || typeof event.details !== "object")
			return;
		const details = event.details as Record<string, unknown>;
		const config = configuration();
		if (config.dir && typeof details.slug === "string" && typeof details.digest === "string")
			remember(noteKey(config.dir, details.slug, details.digest));
	});
	const admit = async (
		message: InputMessage,
		key: string,
		ctx: ExtensionContext,
		dir: string | undefined,
		text: string,
		source: string,
		allowStorage: boolean,
	): Promise<Delivered | undefined> => {
		if (delivered.size >= 128 || ctx.signal?.aborted) return undefined;
		const notice = await memoryNotice(dir, text, source, allowStorage, representedKeys(), ctx.signal);
		if (!notice || ctx.signal?.aborted) return undefined;
		const result: Delivered = {
			notice,
			message: {
				role: "custom",
				customType: "memory_notice",
				content: notice.text,
				display: false,
				timestamp: message.timestamp,
			},
		};
		pi.appendEntry("memory_notice", {
			slug: notice.slug,
			digest: notice.digest,
			kind: notice.kind,
			inputDigest: notice.inputDigest,
		});
		delivered.set(key, result);
		rememberNotice(notice);
		return result;
	};
	const prepareAdmission = async (
		{ id, raw }: Occurrence,
		index: number,
		indexes: Map<string, number>,
		visible: boolean,
		ctx: ExtensionContext,
		dir: string | undefined,
	) => {
		if (!pending.length) return undefined;
		const text = textOf(raw);
		const captures = pending.filter((input) => matches(input, raw, text, index, indexes));
		if (!captures.length) return undefined;
		const allowStorage = storageProven(captures, pending, opaquePending, overflow, raw.timestamp);
		// Hidden or edited sources still consume an exact capture; another input must not borrow it.
		// Ambiguous captures remain evidence until queue drain.
		if (captures.length === 1) pending = pending.filter((input) => input !== captures[0]);
		if (!visible) return undefined;
		try {
			return await admit(raw, id, ctx, dir, text, sourceClass(captures, allowStorage), allowStorage);
		} catch (error) {
			if (ctx.signal?.aborted) throw error;
			return undefined;
		}
	};
	const noticePositions = async (
		inputs: Occurrence[],
		indexes: Map<string, number>,
		previous: number,
		positions: Map<string, number>,
		ctx: ExtensionContext,
		dir: string | undefined,
	) => {
		const insertions = new Map<number, Delivered>();
		for (const [index, input] of inputs.entries()) {
			const position = positions.get(input.id);
			const visible = position !== undefined && isDeepStrictEqual(input.raw, input.projected);
			let notice = delivered.get(input.id);
			if (!notice && index > previous) notice = await prepareAdmission(input, index, indexes, visible, ctx, dir);
			if (visible && notice) insertions.set(position, notice);
		}
		return insertions;
	};
	pi.on("context_with_system", async (event, ctx) => {
		const config = configuration();
		if (!config.proactive) return;
		const inputs = retainedInputs(ctx);
		const indexes = new Map(inputs.map(({ id }, index) => [id, index]));
		const previous = watermark === undefined ? -1 : (indexes.get(watermark) ?? -1);
		for (const id of delivered.keys()) if (!indexes.has(id)) delivered.delete(id);
		watermark = inputs.at(-1)?.id;
		if (!pending.length && !delivered.size) return;
		const positions = matchPositions(inputs, event.messages);
		const insertions = await noticePositions(inputs, indexes, previous, positions, ctx, config.dir);
		if (!insertions.size) return;
		const storageRoots = new Set<string>();
		return {
			messages: event.messages.flatMap((message, index) => {
				const notice = insertions.get(index);
				return notice ? [message, placedNotice(notice, storageRoots)] : [message];
			}),
		};
	});
}
