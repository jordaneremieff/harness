import type { ContextUsage, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { UsageState } from "@earendil-works/pi-durable";

export type SessionBudget = {
	contextTokens: number;
	costUsd: number;
};

export const BUDGET_SELECTION = "stash-budget-selection";

export function readBudgetSelection(
	manager: Pick<ExtensionContext["sessionManager"], "getEntries" | "getSessionId">,
): SessionBudget | undefined {
	const id = manager.getSessionId();
	const entry = manager.getEntries().findLast((entry) => {
		if (entry.type !== "custom" || entry.customType !== BUDGET_SELECTION) return false;
		const data: unknown = entry.data;
		return data !== null && typeof data === "object" && "sessionId" in data && data.sessionId === id;
	});
	if (entry?.type !== "custom") return undefined;
	const data: unknown = entry.data;
	const budget = data !== null && typeof data === "object" && "budget" in data ? data.budget : undefined;
	if (!budget || typeof budget !== "object" || !("contextTokens" in budget) || !("costUsd" in budget)) return undefined;
	const { contextTokens, costUsd } = budget;
	if (typeof contextTokens !== "number" || typeof costUsd !== "number" || !validBudget(contextTokens, costUsd))
		return undefined;
	return { contextTokens, costUsd };
}

function validBudget(contextTokens: number, costUsd: number): boolean {
	return Number.isSafeInteger(contextTokens) && contextTokens > 0 && Number.isFinite(costUsd) && costUsd > 0;
}

type BudgetAction = { kind: "status" } | { kind: "off" } | { kind: "set"; budget: SessionBudget };
type BudgetContext = { kind: "unavailable" } | { kind: "host_estimate" | "request_estimate"; tokens: number };
export type BudgetCost = { kind: "unavailable"; reason: string } | { kind: "recorded"; usd: number };
const BUDGET_USAGE = "Usage: /stash budget [<context-tokens> <cost-usd>|off]";
export const BUDGET_NOTICE = "[stash-budget] Local budget notice, not a new operator request.";
export const ORDINARY_COST: BudgetCost = {
	kind: "unavailable",
	reason: "the ordinary extension API has no maintained conversation cost counter",
};

export function budgetAction(parts: readonly string[]): BudgetAction {
	if (!parts.length) return { kind: "status" };
	if (parts.length === 1 && parts[0] === "off") return { kind: "off" };
	if (parts.length !== 2 || !/^\d+$/.test(parts[0] ?? "") || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(parts[1] ?? ""))
		throw new Error(BUDGET_USAGE);
	const contextTokens = Number(parts[0]);
	const costUsd = Number(parts[1]);
	if (!validBudget(contextTokens, costUsd)) throw new Error(BUDGET_USAGE);
	return { kind: "set", budget: { contextTokens, costUsd } };
}

export function budgetContext(read: () => ContextUsage | undefined): BudgetContext {
	try {
		const tokens = read()?.tokens;
		if (typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0) return { kind: "host_estimate", tokens };
	} catch {
		/* An unavailable observation is not zero. */
	}
	return { kind: "unavailable" };
}

/** Read Pi's conversation aggregate, never a storage total or a transcript. */
export function conversationCost(state: Readonly<UsageState> | undefined): BudgetCost {
	if (!state) return { kind: "unavailable", reason: "the conversation usage counter is unavailable" };
	let usd = 0;
	for (const bucket of [state.models, state.tools]) {
		for (const usage of Object.values(bucket)) {
			const amount = usage.cost?.total;
			if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
				return { kind: "unavailable", reason: "a conversation usage bucket has no valid cost" };
			// Zero does not distinguish an unpriced response from free use.
			if (amount === 0)
				return { kind: "unavailable", reason: "a zero-cost usage bucket does not establish price coverage" };
			usd += amount;
		}
	}
	return Number.isFinite(usd)
		? { kind: "recorded", usd }
		: { kind: "unavailable", reason: "the conversation cost total is invalid" };
}

const reached = (value: number, limit: number) => (value >= limit ? "at or above budget" : "below budget");

export function budgetNotice(budget: SessionBudget, context: BudgetContext, cost: BudgetCost): string {
	return [
		BUDGET_NOTICE,
		context.kind === "unavailable"
			? `Absolute context tokens: unavailable; selected budget ${budget.contextTokens} tokens.`
			: `Absolute context ${context.kind === "host_estimate" ? "host estimate" : "request estimate"}: ${Math.round(context.tokens)} tokens / ${budget.contextTokens}-token budget (${reached(context.tokens, budget.contextTokens)}). Not a provider payload count.`,
		cost.kind === "unavailable"
			? `Current-conversation cumulative cost: unavailable (${cost.reason}); selected budget USD ${budget.costUsd}.`
			: `Current-conversation cumulative recorded cost: USD ${cost.usd.toFixed(6)} / USD ${budget.costUsd} budget (${reached(cost.usd, budget.costUsd)}). Price provenance and coverage are unverified; not a billing or quota measurement.`,
		...(cost.kind === "recorded"
			? ["Cost includes committed model and tool usage, including compaction, but no in-flight response."]
			: []),
		"Notices do not change percentage gates.",
	].join("\n");
}

export function budgetStatus(budget: SessionBudget | undefined, delivery: "turn" | "command" = "turn"): string {
	if (!budget)
		return "Stash budget: disabled for this conversation. Select budgets with /stash budget <context-tokens> <cost-usd>.";
	return [
		delivery === "turn"
			? "Stash budget notices: enabled for this conversation."
			: "Stash budget: selected for this conversation. Native automatic per-turn notices are unavailable; /stash budget reports a current snapshot.",
		`Context budget: ${budget.contextTokens} tokens; cost budget: USD ${budget.costUsd}. The same conversation retains the selection until /stash budget off; reset and compaction do not clear it.`,
	].join("\n");
}
