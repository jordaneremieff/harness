import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const THREAD_ID_PATTERN = "^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/[a-f0-9]{32}$";
const THREAD_ID = new RegExp(THREAD_ID_PATTERN, "u");

type Bus = Pick<ExtensionAPI["events"], "emit">;
export type OperatorSource = { sessionId: string; snapshotId: string };
export type HandoverLink = { operatorSource: OperatorSource; threadId?: string };

export function validThreadId(value: unknown): value is string {
	return typeof value === "string" && THREAD_ID.exec(value)?.[0] === value;
}

export function readHandoverLink(source: unknown, threadId: unknown): HandoverLink | undefined {
	if (typeof source !== "object" || source === null || Array.isArray(source) || Object.keys(source).length !== 2)
		return;
	const { sessionId, snapshotId } = source as Record<string, unknown>;
	if (typeof sessionId !== "string" || UUID.exec(sessionId)?.[0] !== sessionId) return;
	if (typeof snapshotId !== "string" || UUID.exec(snapshotId)?.[0] !== snapshotId) return;
	if (threadId !== undefined && !validThreadId(threadId)) return;
	return { operatorSource: { sessionId, snapshotId }, ...(threadId === undefined ? {} : { threadId }) };
}

/** The callback is valid only during emission, and the caller owns the returned copy. */
export function captureHandoverLink(
	bus: Bus,
	sessionId: string | undefined,
	threadId?: string,
): HandoverLink | undefined {
	if (threadId !== undefined && !validThreadId(threadId)) throw new Error("Invalid stash thread address.");
	if (sessionId === undefined) return;
	let link: HandoverLink | undefined;
	let accepting = true;
	try {
		bus.emit("harness:handover-capture", {
			version: 1,
			sessionId,
			...(threadId === undefined ? {} : { threadId }),
			accept: (source: OperatorSource) => {
				if (!accepting || link) return;
				const candidate = readHandoverLink(source, threadId);
				if (candidate?.operatorSource.sessionId === sessionId) link = candidate;
			},
		});
		return link;
	} catch {
		return undefined;
	} finally {
		accepting = false;
	}
}

export function reportHandoverPickup(
	bus: Bus | undefined,
	sessionId: string | undefined,
	handoverId: string,
	link: HandoverLink | undefined,
): void {
	if (!bus || !sessionId || !link) return;
	try {
		bus.emit("harness:handover-pickup", { version: 1, sessionId, handoverId, ...link });
	} catch {
		// An optional consumer cannot undo an admitted pickup.
	}
}
