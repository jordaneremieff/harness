/**
 * agent/host-protocol: host metadata, identities, and method policy.
 *
 * The wire transport uses the package-level Chord Unix endpoint. This
 * module keeps the validated host metadata, the per-storage directory, claim
 * identity and socket path, the process readiness line, and the method policy
 * the client applies across link recovery. Peer authentication is the Unix
 * socket boundary: a private directory and a socket created owner-only (0600)
 * by the public listener.
 */
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { unixSocketPath } from "../../transport/index.ts";
import { type ClaimIdentity, claimPath } from "./claims.ts";
import { parseRuntimeContract, contractRefusal, type RuntimeContract } from "./version-contract.ts";

/** Operation that advertises current contracts before runtime requests. */
export const HOST_CONTRACT_MEMBER = "runtime-contract";
/** Readiness line the host prints after it starts listening. */
export const HOST_READY_PREFIX = "PI_AGENT_HOST_READY ";
/** A losing runner reports exclusion without constructing a native runtime. */
export const HOST_BUSY_PREFIX = "PI_AGENT_HOST_BUSY ";
/** Largest Unix socket path length that works on every supported host (macOS sun_path is 104 bytes). */
export const HOST_SOCKET_PATH_LIMIT_BYTES = 100;

const PATH_LIMIT = 4096;
const IDENTITY_LIMIT = 512;
const NAME_LIMIT = 256;
const INVALID_TEXT = /[\u0000-\u001f\u007f-\u009f]/u;

/** Stable model selection stored with a host; the runtime maps it to a provider model. */
export interface HostModel {
	readonly provider: string;
	readonly modelId: string;
}

/** Serializable description of one durable host. Exactly these fields cross the process boundary. */
export interface HostMetadata {
	readonly storageId: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly packageDir: string;
	readonly storagePath: string;
	readonly model: HostModel;
	readonly thinkingLevel: string;
	readonly name?: string;
	readonly trust?: boolean;
	readonly ownerId?: string;
	/** Evaluated launch inputs, not a new trust decision or a delivery destination. */
	readonly independent?: { readonly inputDigest: string; readonly projectTrusted: boolean };
}

/** Arguments for a serving runner, in the order consumed by the process entry. */
export function servingRunnerArgs(
	runner: string,
	metadata: HostMetadata,
	runnerArgs: readonly string[] = [],
	sponsor?: string,
): string[] {
	return [runner, ...runnerArgs, JSON.stringify(metadata), ...(sponsor === undefined ? [] : ["recover", sponsor])];
}

/** An error from a runtime or a remote host. The public protocol carries its message and a generic code. */
export class HostError extends Error {
	readonly code: string;
	constructor(message: string, code: string = "internal", options?: ErrorOptions) {
		super(message, options);
		this.name = "HostError";
		this.code = code;
	}
}

/** Private directory, socket, and claim paths for one host identity. */
export interface HostPaths {
	readonly directory: string;
	/** Canonical v4 identity the endpoint expects in its adapter prelude. */
	readonly serverId: string;
	readonly socket: string;
	readonly claim: string;
	readonly identity: ClaimIdentity;
}

export interface HostHello {
	readonly format: "pi.agent.host-hello/1";
	readonly writerId: string;
	readonly contract: RuntimeContract;
}

export interface HostReady {
	readonly writerId: string;
	readonly pid: number;
	readonly socketPath: string;
	/** Current operation contracts of this process. */
	readonly contract: RuntimeContract;
}

export interface HostBusy {
	readonly storageId: string;
	readonly socketPath: string;
}

export class HostLeaseBusyError extends HostError {
	readonly target: HostBusy;
	constructor(target: HostBusy) {
		super("Native writer lease is busy; attachment requires a verified endpoint", "claim");
		this.name = "HostLeaseBusyError";
		this.target = target;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, field: string, limit: number, allowEmpty = false): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	if (value.length > limit) throw new Error(`${field} exceeds its ${limit}-character bound`);
	if (!allowEmpty && value.length === 0) throw new Error(`${field} must not be empty`);
	if (INVALID_TEXT.test(value)) throw new Error(`${field} contains control characters`);
	return value;
}

function absolutePath(value: unknown, field: string): string {
	const text = boundedText(value, field, PATH_LIMIT);
	if (!isAbsolute(text)) throw new Error(`${field} must be an absolute path`);
	return text;
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new Error(`${field} has unsupported field ${key}`);
	}
}

/** Strict metadata validation for spawn arguments and for the host process. */
export function parseHostMetadata(value: unknown): HostMetadata {
	if (!isRecord(value)) throw new Error("host metadata must be an object");
	rejectUnknownFields(
		value,
		[
			"storageId",
			"cwd",
			"agentDir",
			"packageDir",
			"storagePath",
			"model",
			"thinkingLevel",
			"name",
			"trust",
			"ownerId",
			"independent",
		],
		"host metadata",
	);
	if (!isRecord(value.model)) throw new Error("host metadata model must be an object");
	rejectUnknownFields(value.model, ["provider", "modelId"], "host metadata model");
	if (value.trust !== undefined && typeof value.trust !== "boolean")
		throw new Error("host metadata trust must be a boolean");
	if (value.independent !== undefined) {
		if (!isRecord(value.independent)) throw new Error("host metadata independent must be an object");
		rejectUnknownFields(value.independent, ["inputDigest", "projectTrusted"], "host metadata independent");
		if (
			typeof value.independent.inputDigest !== "string" ||
			!/^[a-f0-9]{64}$/u.test(value.independent.inputDigest) ||
			typeof value.independent.projectTrusted !== "boolean"
		)
			throw new Error("host metadata independent is malformed");
	}
	return {
		storageId: boundedText(value.storageId, "host metadata storageId", IDENTITY_LIMIT),
		cwd: absolutePath(value.cwd, "host metadata cwd"),
		agentDir: absolutePath(value.agentDir, "host metadata agentDir"),
		packageDir: absolutePath(value.packageDir, "host metadata packageDir"),
		storagePath: absolutePath(value.storagePath, "host metadata storagePath"),
		model: {
			provider: boundedText(value.model.provider, "host metadata model.provider", IDENTITY_LIMIT),
			modelId: boundedText(value.model.modelId, "host metadata model.modelId", IDENTITY_LIMIT),
		},
		thinkingLevel: boundedText(value.thinkingLevel, "host metadata thinkingLevel", NAME_LIMIT),
		...(value.name === undefined ? {} : { name: boundedText(value.name, "host metadata name", NAME_LIMIT, true) }),
		...(value.trust === undefined ? {} : { trust: value.trust }),
		...(value.ownerId === undefined
			? {}
			: { ownerId: boundedText(value.ownerId, "host metadata ownerId", IDENTITY_LIMIT) }),
		...(value.independent === undefined
			? {}
			: {
					independent: {
						inputDigest: (value.independent as Record<string, unknown>).inputDigest as string,
						projectTrusted: (value.independent as Record<string, unknown>).projectTrusted as boolean,
					},
				}),
	};
}

/**
 * Derive the canonical v4 server identity a public Unix endpoint requires from
 * the harness storage identity. The harness storage ID stays free-form.
 */
function serverIdFor(storageId: string, cwd: string): string {
	const digest = createHash("sha256")
		.update(`pi.agent.host\u0000${storageId}\u0000${resolve(cwd)}`)
		.digest("hex");
	const variant = ((Number.parseInt(digest[16], 16) & 0x3) | 0x8).toString(16);
	return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/**
 * Choose a short socket directory. The public server binds
 * `<directory>/<serverId>.sock`, so the directory must keep the socket path
 * inside the platform limit. The private per-account paths come first.
 */
function socketDirectory(agentDir: string, serverId: string): string {
	const candidates = [join(agentDir, "durable-hosts"), join(tmpdir(), "pi-hosts"), join("/tmp", "pi-hosts")];
	for (const directory of candidates) {
		if (Buffer.byteLength(unixSocketPath(serverId, directory), "utf8") <= HOST_SOCKET_PATH_LIMIT_BYTES)
			return directory;
	}
	throw new Error(`no Unix socket path within ${HOST_SOCKET_PATH_LIMIT_BYTES} bytes for durable host ${serverId}`);
}

/**
 * Derive the private host directory from the agent directory and the storage
 * identity. The key is stable for one storage and separate for a different
 * storage or working directory.
 */
export function hostPaths(metadata: Pick<HostMetadata, "agentDir" | "storageId" | "cwd">): HostPaths {
	const key = createHash("sha256")
		.update(`${metadata.storageId}\u0000${resolve(metadata.cwd)}`)
		.digest("hex");
	const directory = join(metadata.agentDir, "durable-hosts", key);
	const identity: ClaimIdentity = { sessionId: metadata.storageId, cwd: metadata.cwd };
	const serverId = serverIdFor(metadata.storageId, metadata.cwd);
	return {
		directory,
		serverId,
		socket: unixSocketPath(serverId, socketDirectory(metadata.agentDir, serverId)),
		claim: claimPath(directory, identity),
		identity,
	};
}

/**
 * The writer lease and start gate of each storage sit in a hidden directory of the storage's own directory, so the
 * catalog listing does not grow with them and a removal of the host directory leaves them in place.
 */
function storageLockPath(storagePath: string, suffix: string): string {
	return join(dirname(storagePath), ".leases", `${basename(storagePath)}.${suffix}`);
}

/**
 * Every writer of one storage holds both leases, in this order: the lease under the host directory, which earlier
 * hosts also take, and the lease beside the storage.
 */
export function writerLeasePaths(
	metadata: Pick<HostMetadata, "agentDir" | "storageId" | "cwd" | "storagePath">,
): string[] {
	return [hostPaths(metadata).claim, storageLockPath(metadata.storagePath, "writer")];
}

/**
 * A launcher holds this lease from before it spawns a runner until that runner is ready or has exited, so
 * launchers in different processes start one runner of a storage. The file is never removed.
 */
export function launchReservationPath(metadata: Pick<HostMetadata, "storagePath">): string {
	return storageLockPath(metadata.storagePath, "launching");
}

/** Runners of one storage queue here until the winner's endpoint listens; the file is never removed. */
export function startGatePath(metadata: Pick<HostMetadata, "storagePath">): string {
	return storageLockPath(metadata.storagePath, "starting");
}

export function formatHostReady(ready: HostReady): string {
	return `${HOST_READY_PREFIX}${JSON.stringify({ pid: ready.pid, socketPath: ready.socketPath, writerId: ready.writerId, contract: ready.contract })}\n`;
}

export function formatHostBusy(target: HostBusy): string {
	return `${HOST_BUSY_PREFIX}${JSON.stringify(target)}\n`;
}

export function parseHostBusyLine(line: string): HostBusy | undefined {
	if (!line.startsWith(HOST_BUSY_PREFIX)) return undefined;
	const value: unknown = JSON.parse(line.slice(HOST_BUSY_PREFIX.length));
	if (!isRecord(value)) throw new Error("host busy line is not an object");
	rejectUnknownFields(value, ["storageId", "socketPath"], "host busy line");
	return {
		storageId: boundedText(value.storageId, "host busy storageId", IDENTITY_LIMIT),
		socketPath: absolutePath(value.socketPath, "host busy socketPath"),
	};
}

/** The current endpoint identifies its own writer separately from its static operation contracts. */
export function parseHostHello(value: unknown): HostHello {
	if (!isRecord(value) || value.format !== "pi.agent.host-hello/1")
		throw new Error("host writer hello must use pi.agent.host-hello/1");
	return {
		format: "pi.agent.host-hello/1",
		writerId: boundedText(value.writerId, "host writerId", IDENTITY_LIMIT),
		contract: parseRuntimeContract(value.contract),
	};
}

/** Parse one readiness line. A non-matching line yields undefined; a matching line with a bad body throws. */
export function parseHostReadyLine(line: string): HostReady | undefined {
	if (!line.startsWith(HOST_READY_PREFIX)) return undefined;
	const value: unknown = JSON.parse(line.slice(HOST_READY_PREFIX.length));
	if (!isRecord(value)) throw new Error("host readiness line is not an object");
	if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0)
		throw new Error("host readiness pid must be a positive integer");
	return {
		pid: value.pid,
		socketPath: boundedText(value.socketPath, "host readiness socketPath", PATH_LIMIT),
		contract: parseRuntimeContract(value.contract),
		writerId: boundedText(value.writerId, "host writerId", IDENTITY_LIMIT),
	};
}

/**
 * Methods a client may resend after a link failure. A safe method must be
 * idempotent for its parameters. `submit`, `report`, and `acknowledge` dedupe
 * by request ID or acknowledgement state; read methods are naturally safe.
 * Unknown methods are never retried.
 */
const HOST_RETRY_SAFE_METHODS: ReadonlySet<string> = new Set([
	"profile-read",
	"profile-list",
	"profile-update",
	"task-submit",
	"resolve-agent",
	"collaboration-list",
	"collaboration-read",
	"collaboration-accept-handover",
	"collaboration-mutate",
	"collaboration-message-parts",
	"passive-submit",
	"submit",
	"report",
	"acknowledge",
	"inspect",
	"status",
	"list",
	"receipts",
	"dashboard",
	"snapshot",
	"observe-open",
	"observe-frame",
	"observe-close",
	"timer-list",
	"models",
]);

export function isRetrySafeHostMethod(method: string): boolean {
	return HOST_RETRY_SAFE_METHODS.has(method);
}

/** Refuse only an operation whose current contracts differ. */
export function hostRequestVersionError(method: string, contract: RuntimeContract): HostError | undefined {
	const refusal = contractRefusal(method, contract);
	return refusal ? new HostError(refusal.message, "unavailable") : undefined;
}
