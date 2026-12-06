import { str, int, lit, union, arr, opt, obj, type Static } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationDocToken, ConversationId, JsonObject, ToolExecutionApi } from "@earendil-works/pi-durable";

const MAX_CREATED_AGENTS = 20;
const MAX_NAME_LENGTH = 160;

/** Creation provenance is separate from current work and authority. */
export const CreatedAgentsSchema = obj({
	agents: arr(
		obj({
			identity: str(),
			name: opt(str({ maxLength: MAX_NAME_LENGTH + 1 })),
			kind: union([lit("conversation"), lit("storage")]),
		}),
		{ maxItems: MAX_CREATED_AGENTS },
	),
	omitted: int({ minimum: 0 }),
});
export type CreatedAgents = Static<typeof CreatedAgentsSchema>;

type LineageChild = {
	readonly name?: string;
	readonly conversationId?: ConversationId;
	readonly foreignSessionId?: string;
};

/** Read creation records newest first; retained names do not describe live state. */
export async function readCreatedAgents<T extends JsonObject & { children: LineageChild[] }>(
	api: Pick<ToolExecutionApi, "snapshot">,
	childrenDoc: ConversationDocToken<T>,
	caller: { readonly storageId: string; readonly conversationId: ConversationId },
	context: Context,
): Promise<CreatedAgents | undefined> {
	const state = await api.snapshot(childrenDoc, caller.conversationId, context);
	const children = state?.children ?? [];
	if (children.length === 0) return undefined;
	const rows = children
		.slice(-MAX_CREATED_AGENTS)
		.reverse()
		.map((child) => ({
			identity: child.foreignSessionId ?? `${caller.storageId}:${child.conversationId}`,
			kind: child.foreignSessionId === undefined ? ("conversation" as const) : ("storage" as const),
			...(child.name === undefined
				? {}
				: { name: child.name.length > MAX_NAME_LENGTH ? `${child.name.slice(0, MAX_NAME_LENGTH)}…` : child.name }),
		}));
	return { agents: rows, omitted: children.length - rows.length };
}
