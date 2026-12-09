/** A fixed local time for retained records: the clock time today, the date and time on other days. */
export function dashboardClock(at: number, now = Date.now()): string {
	const date = new Date(at);
	if (!Number.isFinite(date.getTime())) return "";
	const clock = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
	if (date.toDateString() === new Date(now).toDateString()) return clock;
	const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
	return `${day} ${clock}`;
}
