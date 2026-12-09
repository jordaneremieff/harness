/**
 * The Agent app's view of one conversation: committed entries and the live tail as plain items
 * the page renders as text. Bounded per item and per view, so a long transcript cannot flood the
 * line protocol; earlier entries arrive a page at a time on request. Thinking comes as its own item,
 * which the page hides until asked; tool calls and results show their name and a short excerpt.
 */
import type { AppAgentRow } from "./app-roster.ts";
import type { AgentConversationEntry } from "./dashboard-types.ts";
import type { ConversationFrame } from "./live-frames.ts";

export interface AppItem {
	readonly id: string;
	readonly role: "user" | "assistant" | "thinking" | "tool" | "result" | "note";
	readonly text: string;
	readonly name?: string;
	readonly error?: boolean;
	/** True for the uncommitted tail: a partial answer or running tool output. */
	readonly live?: boolean;
	/** The committed entry of a message, which Fork and Rewind start from. */
	readonly entry?: string;
}

export interface AppConversation {
	readonly sessionId: string;
	readonly items: readonly AppItem[];
	/** The entry before which earlier entries remain to read; null at the conversation's start. */
	readonly before: number | null;
	readonly busy?: boolean;
	readonly name?: string;
	readonly model?: string;
	readonly queued?: number;
	readonly blocked?: string;
	readonly availability: string;
	/** The agent's row in the roster, when the loaded pages hold it. */
	readonly facts?: AppAgentRow;
}

const ITEM_TEXT = 8000;
const EXCERPT = 600;
/** Committed entries one conversation event carries; the page reads the rest a page at a time. */
export const VIEW_ENTRIES = 120;

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

type Part = { type?: string; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };

function parts(content: unknown): Part[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? (content.filter((part) => part && typeof part === "object") as Part[]) : [];
}

function partText(content: unknown): string {
	return parts(content)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n")
		.trim();
}

function argumentText(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}

type Draft = Omit<AppItem, "id" | "live">;

function assistantItems(content: unknown): Draft[] {
	return parts(content).flatMap((part): Draft[] => {
		if (part.type === "text" && typeof part.text === "string" && part.text.trim())
			return [{ role: "assistant", text: clip(part.text.trim(), ITEM_TEXT) }];
		if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim())
			return [{ role: "thinking", text: clip(part.thinking.trim(), ITEM_TEXT) }];
		if (part.type === "toolCall" && typeof part.name === "string")
			return [{ role: "tool", name: part.name, text: clip(argumentText(part.arguments), EXCERPT) }];
		return [];
	});
}

function resultItem(message: { toolName?: unknown; isError?: unknown; content?: unknown }): Draft {
	return {
		role: "result",
		...(typeof message.toolName === "string" ? { name: message.toolName } : {}),
		text: clip(partText(message.content), EXCERPT),
		...(message.isError === true ? { error: true } : {}),
	};
}

function messageItems(message: unknown): Draft[] {
	const { role, content } = message as { role?: string; content?: unknown };
	if (role === "user") {
		const text = partText(content);
		return text ? [{ role: "user", text: clip(text, ITEM_TEXT) }] : [];
	}
	if (role === "assistant") return assistantItems(content);
	if (role === "toolResult") return [resultItem(message as Parameters<typeof resultItem>[0])];
	return [];
}

/** Items of one entry, in message order. */
export function entryItems(entry: AgentConversationEntry, live = false): AppItem[] {
	const drafts = (entry.model ?? []).flatMap(messageItems);
	if (!drafts.length && (entry.kind === "pi.compaction" || entry.kind === "pi.reset"))
		drafts.push({ role: "note", text: entry.kind === "pi.reset" ? "Context reset" : "Context compacted" });
	const committed = !live && /^\d+$/u.test(entry.id);
	return drafts.map((item, index) => ({
		...item,
		id: `${entry.id}:${index}`,
		...(live ? { live: true } : {}),
		...(committed && (item.role === "user" || item.role === "assistant") ? { entry: entry.id } : {}),
	}));
}

/**
 * The last committed entries and the live tail, with the frame's status. `before` names the first
 * entry left out, so the page can read earlier entries from there.
 */
export function appConversation(
	sessionId: string,
	page: { readonly entries: readonly AgentConversationEntry[]; readonly nextBefore?: number | null },
	frame: ConversationFrame | undefined,
	availability: string,
	facts?: AppAgentRow,
): AppConversation {
	const shown = page.entries.slice(-VIEW_ENTRIES);
	const first = Number(shown[0]?.id);
	const before = shown.length < page.entries.length && Number.isSafeInteger(first) ? first : (page.nextBefore ?? null);
	const committed = shown.flatMap((entry) => entryItems(entry));
	const tail = (frame?.live ?? []).flatMap((entry) => entryItems(entry, true));
	const status = frame?.status;
	return {
		sessionId,
		items: [...committed, ...tail],
		before,
		availability,
		...(facts ? { facts } : {}),
		...(status ? { busy: status.busy } : {}),
		...(status?.name ? { name: status.name } : {}),
		...(status?.agent?.model ? { model: `${status.agent.model.provider}/${status.agent.model.modelId}` } : {}),
		...(status?.unplaced ? { queued: status.unplaced } : {}),
		...(status?.providerBlock ? { blocked: "The provider refused the last call; the agent waits for recovery." } : {}),
	};
}
