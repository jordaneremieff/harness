import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentConversationSummary } from "./dashboard-types.ts";
import { cleanDashboardText } from "./dashboard-conversation.ts";

type StateAppearance = { label: string; glyph: string; color: ThemeColor };
export const sessionAppearance: Record<AgentConversationSummary["state"], StateAppearance> = {
	starting: { label: "Starting", glyph: "◌", color: "accent" },
	working: { label: "Working", glyph: "●", color: "accent" },
	idle: { label: "Idle", glyph: "○", color: "muted" },
	done: { label: "Done", glyph: "✓", color: "success" },
	failed: { label: "Failed", glyph: "!", color: "error" },
	stopped: { label: "Stopped", glyph: "■", color: "warning" },
	interrupted: { label: "Interrupted", glyph: "↯", color: "warning" },
	new: { label: "New", glyph: "·", color: "muted" },
	unavailable: { label: "Unavailable", glyph: "?", color: "error" },
};
const oneLine = (text: string) => cleanDashboardText(text).replace(/\s+/g, " ").trim();

/**
 * A provider error in plain words: `429: {"code":"1308","message":"Usage limit reached"}` reads
 * as `429 Usage limit reached`. Text without a parseable JSON body stays as it is.
 */
export function readableError(text: string): string {
	// A provider prefix that repeats its status code reads once: `xai API error (403): 403 "No credits` is `xai API error 403: No credits`.
	const flat = oneLine(text).replace(/\((\d{3})\):\s*\1\s+"?/u, "$1: ");
	const start = flat.indexOf("{");
	if (start < 0 || !flat.endsWith("}")) return flat;
	try {
		const body = JSON.parse(flat.slice(start)) as Record<string, unknown>;
		const nested =
			body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>).message : undefined;
		const message =
			typeof body.message === "string"
				? body.message
				: typeof nested === "string"
					? nested
					: typeof body.error === "string"
						? body.error
						: undefined;
		if (!message) return flat;
		const prefix = flat.slice(0, start).replace(/[:\s]+$/u, "");
		return oneLine(prefix ? `${prefix} ${message}` : message);
	} catch {
		return flat;
	}
}
/** One label per agent: the display name, else the handle, else the quoted first input, else the full identity. */
export const titleOf = (row: AgentConversationSummary) =>
	oneLine(
		row.name?.trim() ||
			row.profile?.handle ||
			(row.firstMessage?.trim() ? `“${oneLine(row.firstMessage)}”` : "") ||
			row.id,
	);
function elapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return seconds < 60
		? `${seconds}s`
		: seconds < 3600
			? `${Math.floor(seconds / 60)}m${seconds % 60}s`
			: seconds < 86400
				? `${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60)}m`
				: `${Math.floor(seconds / 86400)}d`;
}
function retryActivity(row: AgentConversationSummary): string | undefined {
	const retry = row.health?.autoRetry;
	if (!retry) return undefined;
	const error = readableError(retry.errorMessage);
	return `Provider retry scheduled after ${elapsed(retry.delayMs)}${error ? `: ${error}` : ""}`;
}
function stateLabel(row: AgentConversationSummary): string {
	const owner =
		row.owner === "unavailable"
			? " · unavailable"
			: row.owner === "unknown" && row.state !== "starting"
				? " · stored"
				: "";
	return `${sessionAppearance[row.state].label}${owner}`;
}
/** Catalog rank orders observed rows; a just-created startup row uses its source time until the next catalog refresh. */
function compareRosterRows(left: AgentConversationSummary, right: AgentConversationSummary): number {
	return (
		Number(right.rosterOrder?.priority ?? false) - Number(left.rosterOrder?.priority ?? false) ||
		(right.rosterOrder?.modifiedAt ?? right.modifiedAt) - (left.rosterOrder?.modifiedAt ?? left.modifiedAt) ||
		left.id.localeCompare(right.id)
	);
}
/** A host fault or unavailable observation, not a retained failure or a scheduled retry. */
function currentFault(row: AgentConversationSummary): boolean {
	return row.owner === "unavailable" || row.state === "unavailable" || Boolean(row.health?.lastError);
}
/**
 * The supported way forward for a row with an error. Inspect blocked tasks without starting new work.
 * A provider block needs a model change; a failed run needs a new message; a host fault needs Reconnect.
 */
export function recoveryHint(row: AgentConversationSummary): string | undefined {
	if (row.attention === "task-blocked") return "Open Tasks to inspect the blocked task";
	if (row.state === "working") return undefined;
	if (row.attention === "provider-blocked") return "Configure another model, then send a message";
	if (row.owner === "unavailable" || row.state === "unavailable")
		return "Reconnect starts the host when the storage is readable";
	if (currentFault(row)) return "Reconnect starts the host; unfinished work resumes";
	if (row.state === "failed") return "A new message runs the work again";
	return undefined;
}
/** One governing failure reason; full recovery records belong in Details. */
export function attentionReason(row: AgentConversationSummary): string | undefined {
	if (row.attention === "provider-blocked")
		return row.error ? `Provider blocked: ${readableError(row.error)}` : "Provider blocked";
	if (row.attention === "task-blocked")
		return row.health?.lastError ? `Blocked task: ${readableError(row.health.lastError)}` : "Blocked task";
	if (row.health?.lastError) return `Host error: ${readableError(row.health.lastError)}`;
	if (row.owner === "unavailable" || row.state === "unavailable")
		return `Unavailable: ${oneLine(row.error || row.ownerLabel || "Storage cannot be read")}`;
	const failure = row.health?.compactionFailure;
	if (failure)
		return `Compaction failed (${failure.trigger}): ${readableError(failure.errorMessage || "No error text")}`;
	if (row.state === "failed") return row.error ? readableError(row.error) : "The last turn failed";
	return undefined;
}
export function dashboardRecords(
	rows: readonly AgentConversationSummary[] | undefined,
	filter: string,
): AgentConversationSummary[] {
	const terms = oneLine(filter).toLocaleLowerCase().split(" ").filter(Boolean);
	return (rows ?? [])
		.filter((row) => {
			const text =
				`${titleOf(row)} ${row.profile?.handle ?? ""} ${row.profile?.role ?? ""} ${row.firstMessage ?? ""} ${row.cwd} ${row.id} ${stateLabel(row)} ${row.model?.provider ?? ""} ${row.model?.modelId ?? ""} ${row.model?.thinkingLevel ?? ""}`.toLocaleLowerCase();
			return terms.every((term) => text.includes(term));
		})
		.sort(compareRosterRows);
}
/** Published arguments can end mid-JSON; extract a string value without displaying the serialized object. */
export function argumentSummary(argument: string): string {
	let value: unknown;
	try {
		const parsed = JSON.parse(argument);
		value =
			typeof parsed === "string"
				? parsed
				: parsed && typeof parsed === "object"
					? Object.values(parsed).find((item) => typeof item === "string")
					: undefined;
	} catch {
		const match = argument.match(/"(?:\\.|[^"\\])*"\s*:\s*"((?:\\.|[^"\\])*)/);
		if (match) {
			try {
				value = JSON.parse(`"${match[1].replace(/\\$/, "")}"`);
			} catch {
				value = undefined;
			}
		} else if (!argument.trim().startsWith("{") && !argument.trim().startsWith("[")) value = argument;
	}
	return typeof value === "string" ? truncateToWidth(oneLine(value), 60, "…") : "";
}
export function activityOf(row: AgentConversationSummary): string {
	const reason = attentionReason(row);
	if (reason) return reason;
	if (row.state === "working")
		return (
			retryActivity(row) ??
			(row.currentTool ? oneLine(`${row.currentTool.name} ${argumentSummary(row.currentTool.argument)}`) : "Responding")
		);
	return row.latestReply ? oneLine(row.latestReply) : row.state === "starting" ? "Starting agent" : "No reply yet";
}

/**
 * The reason the list shows. An unreadable host of an agent that is not at work matters only when
 * the operator writes to it, so the list keeps that agent's own outcome; the header still names it.
 */
export function listReason(row: AgentConversationSummary): string | undefined {
	return attentionReason(listedRow(row));
}
/** The row as the list judges it: a settled agent's unreadable host is not its outcome. */
function listedRow(row: AgentConversationSummary): AgentConversationSummary {
	const settled = row.state !== "working" && row.state !== "starting" && row.state !== "unavailable";
	return settled && row.owner === "unavailable" ? { ...row, owner: "unknown" } : row;
}

/** The list's sections: agents at work, agents active in the last day, and the rest. */
type RosterGroup = "working" | "recent" | "earlier";
const RECENT_MS = 24 * 60 * 60 * 1000;
export function rosterGroup(row: AgentConversationSummary, now = Date.now()): RosterGroup {
	if (row.state === "working" || row.state === "starting") return "working";
	return now - row.modifiedAt < RECENT_MS ? "recent" : "earlier";
}
/** A stable partition: each section keeps the incoming roster order. */
export function groupRows(rows: readonly AgentConversationSummary[], now = Date.now()): AgentConversationSummary[] {
	const order: RosterGroup[] = ["working", "recent", "earlier"];
	return order.flatMap((group) => rows.filter((row) => rosterGroup(row, now) === group));
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/**
 * The model as the main session's status line writes it: `provider/model` in the accent colour, then
 * `[level]` in that level's colour for a model that reasons. A long identity shortens before the level.
 */
export function modelLabel(
	row: Pick<AgentConversationSummary, "model">,
	theme: Pick<Theme, "fg">,
	width: number,
	reasons?: (row: Pick<AgentConversationSummary, "model">) => boolean | undefined,
): string {
	const model = row.model;
	if (!model) return theme.fg("dim", "model unknown");
	const level = oneLine(model.thinkingLevel);
	const bracket = level && THINKING_LEVELS.includes(level) && reasons?.(row) !== false ? ` [${level}]` : "";
	const identity = truncateToWidth(
		oneLine(`${model.provider}/${model.modelId}`),
		Math.max(1, width - visibleWidth(bracket)),
		"…",
	);
	return `${theme.fg("accent", identity)}${bracket ? theme.fg(`thinking${level.charAt(0).toUpperCase()}${level.slice(1)}` as ThemeColor, bracket) : ""}`;
}
