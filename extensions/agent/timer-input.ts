export const TIMER_DEADLINE_DESCRIPTION =
	"ISO 8601 deadline. A pending timer keeps the live host from retiring; it cannot start an exited host.";
export const TIMER_HOST_BOUNDARY =
	"A pending timer keeps the live host from retiring; it cannot start an exited host. A host opened later admits a past deadline late.";

/** Parse one requested deadline: epoch milliseconds or an ISO 8601 date-time string. */
export function parseDeliverAt(value: unknown): number {
	const parsed =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim() !== ""
				? Date.parse(value)
				: Number.NaN;
	if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new Error("deliverAt must be an epoch-millisecond time or an ISO 8601 date-time string");
	}
	return parsed;
}
