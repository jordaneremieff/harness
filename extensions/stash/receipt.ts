/** The outcome of one `/stash new` writer, left in the store for the session that started it. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openRegular, validateStore } from "./store.ts";
import { sanitizeTerminalText } from "./text.ts";

const STATUSES = ["completed", "failed", "skipped", "invalid", "aborted"] as const;

export type CreationReceipt = {
	status: (typeof STATUSES)[number];
	id?: string;
	title?: string;
	message?: string;
};

/** A receipt that no session showed, and the session record that waits for it, expire together. */
export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RECEIPT_MAX_BYTES = 16 * 1024;

function receiptDir(storeDir: string): string {
	return join(storeDir, ".receipts");
}

/** The invocation identity is caller text; its digest is a safe file name. */
function receiptPath(storeDir: string, invocationId: string): string {
	return join(receiptDir(storeDir), `${createHash("sha256").update(invocationId).digest("hex")}.json`);
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Publish one receipt atomically, then remove the receipts that outlived the retention period. */
export async function leaveReceipt(storeDir: string, invocationId: string, receipt: CreationReceipt): Promise<void> {
	await validateStore(storeDir, true);
	const dir = receiptDir(storeDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = receiptPath(storeDir, invocationId);
	const staged = `${path}.${randomUUID()}.tmp`;
	const { status, id, title, message } = receipt;
	try {
		await writeFile(staged, JSON.stringify({ status, id, title, message }), { flag: "wx", mode: 0o600 });
		await rename(staged, path);
	} catch (error) {
		await unlink(staged).catch(() => {});
		throw error;
	}
	// The receipt above is published; a file that this sweep cannot remove waits for the next one.
	const expired = Date.now() - RECEIPT_RETENTION_MS;
	await Promise.allSettled(
		(await readdir(dir)).map(async (name) => {
			const file = join(dir, name);
			if ((await stat(file)).mtimeMs < expired) await unlink(file);
		}),
	);
}

/** Remove a receipt after its session showed it. */
export async function dropReceipt(storeDir: string, invocationId: string): Promise<void> {
	await unlink(receiptPath(storeDir, invocationId)).catch((error: unknown) => {
		if (!missing(error)) throw error;
	});
}

/** Read the receipt of one invocation. Undefined means the writer has left none. */
export async function readReceipt(storeDir: string, invocationId: string): Promise<CreationReceipt | undefined> {
	const path = receiptPath(storeDir, invocationId);
	let text: string;
	try {
		const { handle, info } = await openRegular(path);
		try {
			if (info.size > RECEIPT_MAX_BYTES) throw new Error("The stash creation receipt exceeds its size limit.");
			text = await handle.readFile("utf8");
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
	const value: unknown = JSON.parse(text);
	if (value === null || typeof value !== "object") throw new Error("The stash creation receipt is not an object.");
	const { status, id, title, message } = value as Record<string, unknown>;
	const known = STATUSES.find((candidate) => candidate === status);
	if (!known) throw new Error("The stash creation receipt has no known status.");
	const present = (field: unknown) => (typeof field === "string" && field ? field : undefined);
	return { status: known, id: present(id), title: present(title), message: present(message) };
}

const line = (value: string) => sanitizeTerminalText(value).text.replace(/\n/g, "↵");

/** The one notice that the calling session shows for a receipt. */
export function receiptNotice(receipt: CreationReceipt): { text: string; level: "info" | "warning" | "error" } {
	const message = receipt.message ? sanitizeTerminalText(receipt.message).text : undefined;
	switch (receipt.status) {
		case "completed":
			return {
				text: `Stashed "${line(receipt.title ?? "")}" as ${line(receipt.id ?? "")}${message ? `\n${message}` : ""}`,
				level: "info",
			};
		case "skipped":
			return { text: `Stash creation skipped: ${message ?? "No content to preserve."}`, level: "warning" };
		case "aborted":
			return { text: `Stash creation was stopped.${message ? `\n${message}` : ""}`, level: "warning" };
		default:
			return { text: `Stash creation failed: ${message ?? "The writer gave no reason."}`, level: "error" };
	}
}
