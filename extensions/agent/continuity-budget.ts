import { createHash } from "node:crypto";

const validTokens = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

function budgetBelowWindow(budget: number | undefined, window: number | undefined): budget is number {
	return validTokens(budget) && budget > 0 && validTokens(window) && budget < window;
}

/** An initial sample above the budget is not a crossing. */
export function planningBudgetCrossed(
	previousTokens: number | undefined,
	tokens: number,
	budget: number | undefined,
	window: number | undefined,
): boolean {
	return (
		validTokens(previousTokens) &&
		validTokens(tokens) &&
		budgetBelowWindow(budget, window) &&
		previousTokens < budget &&
		tokens >= budget
	);
}

export function planningBudgetOverrun(tokens: number, budget: number, window: number | undefined): boolean {
	return budgetBelowWindow(budget, window) && validTokens(tokens) && tokens * 10 >= budget * 11;
}
export function planningBudgetSourceId(ownerId: string, producerIdentity: string, producerRunId: number): string {
	return `child-budget:${createHash("sha256")
		.update(JSON.stringify([ownerId, producerIdentity, producerRunId]))
		.digest("hex")}`;
}
export function planningBudgetBody(identity: string, tokens: number, budget: number, model: string): string {
	return `Conversation ${identity} reached ${tokens} context tokens, at or above its planning budget of ${budget} for ${model}. The conversation receives a separate notice when eligible. The budget is a planning preference, not a limit.`;
}
export function planningBudgetEscalationId(
	ownerId: string,
	producerIdentity: string,
	producerRunId: number,
	headId: number,
): string {
	return `child-budget-escalation:${createHash("sha256")
		.update(JSON.stringify([ownerId, producerIdentity, producerRunId, headId]))
		.digest("hex")}`;
}
export function planningBudgetEscalationBody(identity: string, tokens: number, budget: number, model: string): string {
	return `Conversation ${identity} reached ${tokens} context tokens for ${model}, at least 10% above its planning budget of ${budget} in a sample after its own notice. Inspect its recent activity before you intervene. If it still needs room, use agent_compact with instructions or agent_reset with a handoff.`;
}
export function planningBudgetSelfId(headId: number): string {
	return `agent.budget:${headId}`;
}
/** The caller retains this text once; it does not replace a per-request suffix. */
export function planningBudgetSelfBody(tokens: number, budget: number, model: string, observedAt: number): string {
	return `Context use reached ${tokens} tokens at ${new Date(observedAt).toISOString()} (planning budget: ${budget} for ${model}). If work remains, compact before the next large read or tool batch; use agent_compact if available. Otherwise finish.`;
}
