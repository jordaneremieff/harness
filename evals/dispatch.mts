interface Limits {
	maxExecutions: number;
	maxUsd: number;
	timeoutMs: number;
	unknownCost: "stop" | "continue";
}

function limitReached(limits: Limits, ms: number, executions: number, cost: number): string | null {
	if (ms < 1) return "deadline";
	if (executions >= limits.maxExecutions) return "executions";
	return limits.maxUsd > 0 && cost >= limits.maxUsd ? "cost" : null;
}

/** Dispatch receipts in plan order. An observed charge stops later work, never a request already sent. */
export async function dispatch<T>(
	items: Iterable<T>,
	limits: Limits,
	perform: (item: T, remainingMs: number, prior: { cost: number }) => Promise<{ cost: number | null; stop?: string }>,
) {
	const deadline = Date.now() + limits.timeoutMs;
	let executions = 0;
	let cost = 0;
	let unknownCharges = 0;
	let stopped: string | null = null;
	for (const item of items) {
		const remainingMs = Math.floor(deadline - Date.now());
		stopped = limitReached(limits, remainingMs, executions, cost);
		if (stopped) break;
		executions++;
		const receipt = await perform(item, remainingMs, { cost });
		if (receipt.cost === null || !Number.isFinite(receipt.cost) || receipt.cost < 0) unknownCharges++;
		else cost += receipt.cost;
		if (receipt.stop) stopped = receipt.stop;
		else if (cost > limits.maxUsd) stopped = "cost";
		else if (unknownCharges && limits.unknownCost === "stop") stopped = "unknown-cost";
		if (stopped) break;
	}
	return { executions, cost, unknownCharges, stopped };
}
