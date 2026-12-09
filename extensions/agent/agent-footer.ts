import type { Theme } from "@earendil-works/pi-coding-agent";
import type { UsageState } from "@earendil-works/pi-durable";
export function formatCost(cost: number | undefined, partial = false): string {
	return cost === undefined || !Number.isFinite(cost) ? "$?" : `$${cost.toFixed(2)}${partial ? "+" : ""}`;
}
export function agentCacheShare(usage?: UsageState): { percent: number; read: boolean } | undefined {
	if (!usage) return undefined;
	let input = 0,
		read = 0,
		write = 0;
	for (const value of Object.values(usage.models)) {
		input += value.input;
		read += value.cacheRead;
		write += value.cacheWrite;
	}
	const total = input + read + write;
	if (
		![input, read, write, total].every((value) => Number.isFinite(value) && value >= 0) ||
		total <= 0 ||
		read + write === 0
	)
		return undefined;
	return { percent: Math.round((read / total) * 100), read: read > 0 };
}
export function agentContextBar(percent: number, theme: Pick<Theme, "fg">): string {
	const value = Math.max(0, Math.round(percent));
	const cells = Math.round(Math.min(100, value) / 10);
	const tone = value > 80 ? "error" : value > 60 ? "warning" : "success";
	return `${theme.fg(tone, "█".repeat(cells))}${theme.fg("dim", "░".repeat(10 - cells))} ${theme.fg(tone, `${value}%`)}`;
}
