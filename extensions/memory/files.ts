import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";

export const MAX_BYTES = 64 * 1024;
const LOCK = ".memory-write.lock";
const O_EXLOCK = 0x20;

export function memoryRoot(value: string | undefined): string {
	if (!value || !isAbsolute(value) || value.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(value)) {
		throw new Error("Memory unavailable: configure memory.dir or PI_MEMORY_DIR with an absolute corpus path");
	}
	return value;
}

export function sourceDigest(text: string | Buffer): string {
	return createHash("sha256").update(text).digest("hex");
}
export function errorCode(error: unknown): string {
	return error && typeof error === "object" && "code" in error && typeof error.code === "string"
		? error.code
		: "IO_ERROR";
}

export const LINKED_SOURCE_RECOVERY =
	"Stop corpus writers before repair. Remove only a confirmed writer stage (.memory-<uuid>.tmp) in the same directory. Without following symlinks, verify that both paths are regular files with the same device and inode and the stage is the sole extra hard link. Do not remove the source or any unrelated links.";

/** Open the inode itself, not a link target, and bound the read before allocation. */
export function readSource(path: string, maxBytes = MAX_BYTES, charge?: (bytes: number) => void): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = fstatSync(fd);
		if (before.isFile() && before.nlink > 1)
			throw new Error(`Mutation refuses multiply linked source ${basename(path)}. ${LINKED_SOURCE_RECOVERY}`);
		if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes)
			throw new Error("Mutation requires a regular, singly linked source within 64 KiB");
		charge?.(before.size);
		const buffer = Buffer.alloc(before.size + 1);
		let used = 0;
		while (used < buffer.length) {
			const n = readSync(fd, buffer, used, buffer.length - used, null);
			if (n === 0) break;
			used += n;
		}
		const after = fstatSync(fd);
		if (used !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
			throw new Error("Source changed during read");
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, used));
	} finally {
		closeSync(fd);
	}
}
export function exists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

export function stage(root: string, content: string): string {
	const file = `.memory-${randomUUID()}.tmp`;
	const path = join(root, file);
	let fd: number | undefined;
	const failures: string[] = [];
	try {
		fd = openSync(path, "wx", 0o600);
		writeFileSync(fd, content);
		fsyncSync(fd);
	} catch (error) {
		failures.push(`Temporary file staging failed (${errorCode(error)})`);
	}
	if (fd !== undefined) {
		try {
			closeSync(fd);
		} catch (error) {
			failures.push(`Temporary file close failed (${errorCode(error)})`);
		}
		if (failures.length) {
			const error = removeFile(path);
			if (error)
				failures.push(
					`Temporary file cleanup failed (${error}); retained artifact: ${file}. Confirm no writer remains before manual removal`,
				);
		}
	}
	if (failures.length) throw new Error(`${failures.join("; ")}; no notes were written`);
	return path;
}

export interface WriteLease {
	assertNamed(): void;
	release(): void;
}
export class MemoryWriterBusyError extends Error {
	constructor() {
		super("Memory writer is busy. Retry later. This writer never removes the lock file. Do not remove it.");
	}
}

class UnsafeLockError extends Error {
	constructor() {
		super(
			"Memory lock file attributes are unsafe; no notes were written. Inspect its type, owner, size and permissions; the owner must use chmod 0600 at a quiet-writer boundary.",
		);
	}
}
class LockIdentityError extends Error {
	constructor() {
		super(
			"Memory lock path changed during the write. Publication stopped. This writer never removes the lock file. Do not remove it.",
		);
	}
}
function heldLease(fd: number, path: string): WriteLease {
	let released = false,
		invalid = false;
	return {
		assertNamed() {
			if (released || invalid) throw new LockIdentityError();
			try {
				const held = fstatSync(fd),
					named = lstatSync(path);
				if (!named.isFile() || named.nlink !== 1 || held.dev !== named.dev || held.ino !== named.ino)
					throw new LockIdentityError();
			} catch {
				invalid = true;
				throw new LockIdentityError();
			}
		},
		release() {
			if (released) return;
			released = true;
			closeSync(fd);
		},
	};
}

/** The descriptor owns exclusion; the persistent name and its contents never signal liveness. */
export function acquire(root: string): WriteLease {
	if (process.platform !== "darwin") throw new Error("Memory mutations require macOS.");
	const path = join(root, LOCK);
	let fd: number | undefined;
	try {
		fd = openSync(
			path,
			constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW | O_EXLOCK,
			0o600,
		);
		const info = fstatSync(fd);
		if (
			!info.isFile() ||
			info.uid !== process.getuid?.() ||
			info.nlink !== 1 ||
			(info.mode & 0o077) !== 0 ||
			info.size > 4096
		)
			throw new UnsafeLockError();
		const lease = heldLease(fd, path);
		lease.assertNamed();
		return lease;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* Acquisition did not grant publication authority. */
			}
		}
		if (error instanceof LockIdentityError || error instanceof UnsafeLockError) throw error;
		const code = errorCode(error);
		if (code === "EAGAIN" || code === "EWOULDBLOCK") throw new MemoryWriterBusyError();
		throw new Error(`Memory lock acquisition failed (${code}); no notes were written.`);
	}
}

export function removeFile(path: string): string | undefined {
	try {
		unlinkSync(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") return errorCode(error);
	}
	return undefined;
}

/** The stage is consumed on publication unless exclusive creation leaves an extra link to clean up. */
export function publishMemoryFile(
	root: string,
	file: string,
	temp: string,
	lease: WriteLease,
	expected?: { digest: string; changed: (path: string) => Error },
): string | undefined {
	const path = join(root, file);
	if (expected === undefined) {
		lease.assertNamed();
		linkSync(temp, path);
		return removeFile(temp);
	}
	if (sourceDigest(readSource(path)) !== expected.digest) throw expected.changed(path);
	lease.assertNamed();
	renameSync(temp, path);
	return undefined;
}
