/** Handover and checkpoint files: Markdown with one JSON value per frontmatter line. */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const MAX_BYTES = 256 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{32}$/;
const KEY_FILE = ".handover-key";

export type State = "open" | "active" | "closed";
export type Meta = Record<string, unknown> & { id: string; title: string; created: string; state?: unknown };
export type Artifact = { id: string; path: string; meta: Meta; body: string; content: string };
export type OperatorSource = { sessionId: string; snapshotId: string };
export type Link = { operatorSource: OperatorSource; threadId?: string };

export type Capsule = {
	title: string;
	summary: string;
	decisions?: string[];
	openLoops?: string[];
	nextActions?: string[];
	files?: string[];
	tags?: string[];
};
export type Provenance = { project?: string; branch?: string; sessionId?: string };

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
export const isThread = (value: unknown): value is string => typeof value === "string" && THREAD.test(value);

export function timestamp(now = new Date()): string {
	return now
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}/, "");
}

function slug(title: string): string {
	const text = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60)
		.replace(/-+$/g, "");
	return text || "untitled";
}

function section(heading: string, items: string[] | undefined): string[] {
	if (!items?.length) return [];
	return [`## ${heading}`, "", ...items.map((item) => `- ${item.replace(/\r?\n(?=.)/g, "\n  ")}`), ""];
}

function header(meta: Record<string, unknown>): string {
	const lines = Object.entries(meta)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
	return ["---", ...lines, "---"].join("\n");
}

export function render(meta: Record<string, unknown>, capsule: Capsule): string {
	const body = [
		`# ${capsule.title}`,
		"",
		capsule.summary,
		"",
		...section("Decisions", capsule.decisions),
		...section("Open loops", capsule.openLoops),
		...section("Next actions", capsule.nextActions),
		...section("Files", capsule.files),
	];
	return `${header(meta)}\n\n${body.join("\n").trimEnd()}\n`;
}

export function parse(content: string): { meta: Record<string, unknown>; body: string } {
	const lines = content.split("\n");
	const end = lines[0]?.trim() === "---" ? lines.indexOf("---", 1) : -1;
	if (end < 0) return { meta: {}, body: content };
	const meta: Record<string, unknown> = {};
	for (const line of lines.slice(1, end)) {
		const at = line.indexOf(":");
		if (at < 1) continue;
		try {
			meta[line.slice(0, at).trim()] = JSON.parse(line.slice(at + 1).trim());
		} catch {
			delete meta[line.slice(0, at).trim()];
		}
	}
	return { meta, body: lines.slice(end + 1).join("\n") };
}

function hasCode(error: unknown, code: string): boolean {
	return (error as NodeJS.ErrnoException)?.code === code;
}

async function storeDir(dir: string): Promise<string> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return dir;
}

async function bindingKey(dir: string, create: boolean): Promise<Buffer | undefined> {
	const path = join(dir, KEY_FILE);
	try {
		const text = (await readFile(path, "utf8")).trim();
		if (/^[0-9a-f]{64}$/.test(text)) return Buffer.from(text, "hex");
		return;
	} catch (error) {
		if (!hasCode(error, "ENOENT") || !create) return;
	}
	const temporary = join(dir, `${KEY_FILE}.${randomUUID()}.tmp`);
	await writeFile(temporary, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
	try {
		await link(temporary, path);
	} catch (error) {
		if (!hasCode(error, "EEXIST")) throw error;
	} finally {
		await unlink(temporary).catch(() => {});
	}
	return bindingKey(dir, false);
}

function tag(key: Buffer, id: string, { operatorSource, threadId }: Link): Buffer {
	return createHmac("sha256", key)
		.update(
			JSON.stringify(["stash-handover-v1", id, operatorSource.sessionId, operatorSource.snapshotId, threadId ?? null]),
		)
		.digest();
}

/** Publishes a new artifact under a fresh name; it never replaces an existing file. */
export async function write(
	dir: string,
	capsule: Capsule,
	provenance: Provenance,
	source?: Link,
	now = new Date(),
): Promise<Artifact> {
	await storeDir(dir);
	const created = timestamp(now);
	const key = source ? await bindingKey(dir, true) : undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		const id = `${created}-${slug(capsule.title)}${attempt ? `-${randomUUID()}` : ""}`;
		const meta: Meta = {
			id,
			title: capsule.title,
			created,
			...provenance,
			tags: capsule.tags ?? [],
			state: "open",
			...(source && key ? { ...source, handoverTag: tag(key, id, source).toString("hex") } : {}),
		};
		const content = render(meta, capsule);
		if (Buffer.byteLength(content) > MAX_BYTES) throw new Error(`The artifact exceeds ${MAX_BYTES} bytes.`);
		const path = join(dir, `${id}.md`);
		try {
			await writeFile(path, content, { flag: "wx", mode: 0o600 });
			return { id, path, meta, body: parse(content).body, content };
		} catch (error) {
			if (!hasCode(error, "EEXIST")) throw error;
		}
	}
	throw new Error("Could not choose a free artifact name.");
}

async function ids(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir))
			.filter((name) => name.endsWith(".md") && !name.startsWith("."))
			.map((name) => name.slice(0, -3))
			.filter((id) => ID.test(id))
			.sort()
			.reverse();
	} catch (error) {
		if (hasCode(error, "ENOENT")) return [];
		throw error;
	}
}

async function load(dir: string, id: string): Promise<Artifact> {
	const path = join(dir, `${id}.md`);
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error(`${id} is not a regular file.`);
		if (info.size > MAX_BYTES) throw new Error(`${id} exceeds ${MAX_BYTES} bytes.`);
		const content = await handle.readFile("utf8");
		const { meta, body } = parse(content);
		return {
			id,
			path,
			body,
			content,
			meta: { ...meta, id, title: String(meta.title ?? id), created: String(meta.created ?? "") },
		};
	} finally {
		await handle.close();
	}
}

/** Resolves a full ID or a unique prefix. */
export async function read(dir: string, id: string): Promise<Artifact> {
	const all = await ids(dir);
	if (all.includes(id)) return load(dir, id);
	const matches = all.filter((candidate) => candidate.startsWith(id));
	if (matches.length === 1) return load(dir, matches[0]);
	throw new Error(
		matches.length ? `${id} matches ${matches.length} artifacts; give more of the ID.` : `No artifact matches ${id}.`,
	);
}

export type Row = { id: string; title: string; state: string; created: string; tags: string[]; match?: string };

function row(artifact: Artifact, match?: string): Row {
	const { meta } = artifact;
	return {
		id: artifact.id,
		title: meta.title,
		state: typeof meta.state === "string" ? meta.state : "unknown",
		created: meta.created,
		tags: Array.isArray(meta.tags) ? meta.tags.filter((item): item is string => typeof item === "string") : [],
		...(match ? { match } : {}),
	};
}

function excerpt(content: string, query: string): string | undefined {
	const at = content.toLowerCase().indexOf(query.toLowerCase());
	if (at < 0) return;
	return content
		.slice(Math.max(0, at - 80), at + query.length + 80)
		.replace(/\s+/g, " ")
		.trim();
}

/** Newest first. With a query, a literal case-insensitive match in the whole file. */
export async function list(
	dir: string,
	options: { query?: string; state?: string; limit?: number; offset?: number } = {},
): Promise<{ rows: Row[]; nextOffset: number | null }> {
	const limit = Math.min(Math.max(options.limit ?? 10, 1), 50);
	const rows: Row[] = [];
	const all = await ids(dir);
	let index = options.offset ?? 0;
	for (; index < all.length && rows.length < limit; index++) {
		const artifact = await load(dir, all[index]).catch(() => undefined);
		if (!artifact) continue;
		const match = options.query ? excerpt(artifact.content, options.query) : undefined;
		if (options.query && match === undefined) continue;
		const item = row(artifact, match);
		if (options.state && item.state !== options.state) continue;
		rows.push(item);
	}
	return { rows, nextOffset: index < all.length ? index : null };
}

function patch(content: string, changes: Record<string, unknown>): string {
	const { meta, body } = parse(content);
	for (const [key, value] of Object.entries(changes)) {
		if (value === undefined) delete meta[key];
		else meta[key] = value;
	}
	return `${header(meta)}\n${body}`;
}

/** Replaces the artifact's frontmatter fields atomically, if its bytes did not change since the read. */
export async function update(artifact: Artifact, changes: Record<string, unknown>): Promise<Artifact> {
	const current = await readFile(artifact.path, "utf8");
	if (current !== artifact.content) throw new Error(`${artifact.id} changed while it was in use; read it again.`);
	const content = patch(current, changes);
	const temporary = `${artifact.path}.${randomUUID()}.tmp`;
	await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
	await rename(temporary, artifact.path);
	const { meta, body } = parse(content);
	return { ...artifact, content, body, meta: { ...artifact.meta, ...meta } as Meta };
}

/** The operator-source link, when its tag verifies against this store's key. */
export async function verifiedLink(dir: string, artifact: Artifact): Promise<Link | undefined> {
	const { operatorSource, threadId, handoverTag } = artifact.meta as Record<string, unknown>;
	if (typeof handoverTag !== "string" || !/^[0-9a-f]{64}$/.test(handoverTag)) return;
	const source = operatorSource as OperatorSource | undefined;
	if (!isUuid(source?.sessionId) || !isUuid(source?.snapshotId)) return;
	if (threadId !== undefined && !isThread(threadId)) return;
	const key = await bindingKey(dir, false);
	if (!key) return;
	const value: Link = { operatorSource: { sessionId: source.sessionId, snapshotId: source.snapshotId } };
	if (threadId) value.threadId = threadId as string;
	return timingSafeEqual(Buffer.from(handoverTag, "hex"), tag(key, artifact.id, value)) ? value : undefined;
}
