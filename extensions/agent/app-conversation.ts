/**
 * The Agent app's view of one conversation: committed entries and the live tail as plain items
 * the page renders as text. Bounded per item and per view, so a long transcript cannot flood the
 * line protocol. Thinking stays out; tool calls and results show their name and a short excerpt.
 */
import type { AgentConversationEntry } from "./dashboard-types.ts";
import type { ConversationFrame } from "./live-frames.ts";

export interface AppItem {
	readonly id: string;
	readonly role: "user" | "assistant" | "tool" | "result" | "note";
	readonly text: string;
	readonly name?: string;
	readonly error?: boolean;
	/** True for the uncommitted tail: a partial answer or running tool output. */
	readonly live?: boolean;
}

export interface AppConversation {
	readonly sessionId: string;
	readonly items: readonly AppItem[];
	/** Earlier entries that this view leaves out. */
	readonly earlier: boolean;
	readonly busy?: boolean;
	readonly name?: string;
	readonly model?: string;
	readonly queued?: number;
	readonly blocked?: string;
	readonly availability: string;
}

const ITEM_TEXT = 8000;
const EXCERPT = 600;
export const VIEW_ITEMS = 200;

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

type Part = { type?: string; text?: unknown; name?: unknown; arguments?: unknown };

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
	return drafts.map((item, index) => ({ ...item, id: `${entry.id}:${index}`, ...(live ? { live: true } : {}) }));
}

/** The last items of the committed entries and the live tail, with the frame's status. */
export function appConversation(
	sessionId: string,
	page: { readonly entries: readonly AgentConversationEntry[]; readonly nextBefore?: number | null },
	frame: ConversationFrame | undefined,
	availability: string,
): AppConversation {
	const committed = page.entries.flatMap((entry) => entryItems(entry));
	const tail = (frame?.live ?? []).flatMap((entry) => entryItems(entry, true));
	const all = [...committed, ...tail];
	const items = all.slice(-VIEW_ITEMS);
	const status = frame?.status;
	return {
		sessionId,
		items,
		earlier: all.length > items.length || (page.nextBefore ?? null) !== null,
		availability,
		...(status ? { busy: status.busy } : {}),
		...(status?.name ? { name: status.name } : {}),
		...(status?.agent?.model ? { model: `${status.agent.model.provider}/${status.agent.model.modelId}` } : {}),
		...(status?.unplaced ? { queued: status.unplaced } : {}),
		...(status?.providerBlock ? { blocked: "The provider refused the last call; the agent waits for recovery." } : {}),
	};
}
