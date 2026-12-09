type Reply = { ok: boolean; result?: unknown; error?: string };
type Handler = { postMessage: (value: unknown) => Promise<unknown> };

export const host = window as Window & {
	webkit?: { messageHandlers?: { agent?: Handler } };
	agentEvent?: (
		event: { type: "backend"; json: string } | { type: "disconnected"; reason: string } | { type: "cancel" },
	) => void;
	__agentCheck?: unknown;
};

/** True in the off-screen check, where a script drives the page. */
export const check = new URLSearchParams(location.search).has("check");

export function id<T extends HTMLElement>(name: string): T {
	const node = document.getElementById(name);
	if (!node) throw new Error(`Missing page element: ${name}`);
	return node as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text?: string,
	cls?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (cls) node.className = cls;
	return node;
}

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function call(op: string, payload: Record<string, unknown> = {}): Promise<unknown> {
	const handler = host.webkit?.messageHandlers?.agent;
	if (!handler) throw new Error("Open this window with /agent in Pi.");
	const reply = await handler.postMessage({ op, body: JSON.stringify(payload) });
	const parsed = JSON.parse(String(reply)) as Reply;
	if (!parsed.ok) throw new Error(parsed.error ?? "The request failed.");
	return parsed.result;
}

/** A short age: 40s, 12m, 3h, 2d. */
export function age(at: number, now = Date.now()): string {
	const seconds = Math.max(0, Math.floor((now - at) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86400)}d`;
}
