import { matchesSchema } from "./schema-check.ts";
import { EFFORT_UPDATE_TAG, effortRowKey, type EffortCoverage, type EffortPromptRow } from "./effort-update.ts";
import { textPrefix } from "./text-prefix.ts";
import { NativeIntentMetadataSchema } from "./effort-schema.ts";
import type { NativeIntentMetadata } from "./durable-controls.ts";
import { readRecentCollaboration, type RecentCollaborationPage } from "./collaboration-discovery.ts";
import { readEffortRecords, type EffortRecord } from "./effort-catalog.ts";
import type { CatalogIndexEntry } from "./catalog-index.ts";
import { threadStorageId } from "./identity.ts";
import type { EffortReadResources } from "./effort-presence.ts";
import { readLocalMain, type LocalMain } from "./effort-location.ts";
import {
	collectRelatedEfforts,
	finishRelatedEfforts,
	observedPurposeFallback,
	type EffortPresencePage,
	type EffortPresenceSelf,
	type EffortProjectScope,
	type PrimaryIntentClaim,
	type RelatedEffort,
} from "./effort-presence.ts";

type EffortSelf = EffortPresenceSelf & { omitted?: boolean };

/** Native identity comes from the invoking conversation, never from an intent argument. */
export function nativeIntentSelf(
	id: string,
	cwd: string,
	metadata: NativeIntentMetadata | null | undefined,
): EffortSelf {
	if (metadata === undefined) return { id, cwd, omitted: true };
	if (metadata === null) return { id, cwd };
	if (!matchesSchema(NativeIntentMetadataSchema, metadata) || metadata.cwd !== cwd) return { id, cwd, omitted: true };
	return {
		id,
		cwd,
		repositoryState: metadata.repositoryState,
		...(metadata.repository === null ? {} : { repository: metadata.repository }),
		...(metadata.claim === null ? {} : { intentClaim: metadata.claim }),
	};
}
export interface EffortAwareness {
	self: EffortSelf & { omitted?: boolean };
	presence: EffortPresencePage;
	threads: RecentCollaborationPage;
	/** A fact from the caller's worktree, read only for model context. */
	localMain?: LocalMain;
	/** Related efforts before prompt selection, for qualification of absent rows. */
	promptPresence?: ReadonlyMap<string, RelatedEffort["liveness"]>;
}
export const EFFORT_AWARENESS_SELF_BYTES = 16 * 1024;
export const EFFORT_AWARENESS_PROMPT_BYTES = 12 * 1024;

/** The caller's own row; an oversized claim is dropped, while location and work references stay for matching. */
function selfProjection(
	self: EffortSelf,
	location: Pick<EffortPresenceSelf, "cwd" | "repository" | "repositoryState">,
	cwdMode: "canonical" | "reported",
): EffortAwareness["self"] {
	const workRefs = self.workRefs?.length ? { workRefs: self.workRefs } : {};
	const projection: EffortAwareness["self"] = {
		id: self.id,
		...location,
		...(cwdMode === "reported" ? { cwd: self.cwd } : {}),
		...observedPurposeFallback(self),
		...(self.intentClaim === undefined ? {} : { intentClaim: self.intentClaim }),
		...workRefs,
		...(self.omitted ? { omitted: true } : {}),
	};
	if (Buffer.byteLength(JSON.stringify(projection)) <= EFFORT_AWARENESS_SELF_BYTES) return projection;
	return {
		id: textPrefix(self.id, 256),
		cwd: textPrefix(location.cwd, 512),
		...(location.repository === undefined ? {} : { repository: textPrefix(location.repository, 512) }),
		...(location.repositoryState === undefined ? {} : { repositoryState: location.repositoryState }),
		...workRefs,
		omitted: true,
	};
}

/** Bound on the creating-owner steps followed from one storage. */
const OWNER_CHAIN_STEPS = 32;

/** A native identity names its storage before the conversation suffix; an ordinary identity names itself. */
function storageOf(identity: string): string {
	return identity.split(":")[0] as string;
}

/**
 * The effort that each storage belongs to, among the reader and the related efforts, by exact identity: an
 * effort's thread storage, and every storage whose chain of creating owners reaches the effort, such as the
 * agents it started and their agents. A native storage hosts several conversations, so it belongs to none of
 * them here: its threads stay visible through the priority storages without a named effort. The chain follows
 * owners that the records hold, so it costs no read.
 */
function effortStorages(
	efforts: readonly string[],
	records: readonly CatalogIndexEntry<EffortRecord>[] | undefined,
	catalogRoot: string,
): Map<string, string> {
	const identities = new Set(efforts);
	const leads = new Map<string, string>();
	for (const id of efforts) {
		const thread = threadStorageId(id, catalogRoot);
		if (!leads.has(thread)) leads.set(thread, id);
	}
	const owners = new Map<string, string>();
	for (const { storageId, value } of records ?? [])
		if (value?.ownerId !== undefined) owners.set(storageId, value.ownerId);
	for (const storageId of owners.keys()) {
		if (leads.has(storageId)) continue;
		const effort = chainEffort(storageId, owners, identities);
		if (effort !== undefined) leads.set(storageId, effort);
	}
	return leads;
}

/**
 * The first effort in view along a storage's chain of creating owners, matched by exact identity. When an
 * owner is not in view, the chain continues with the creator of the storage that hosts that owner, never with
 * a sibling conversation of that storage.
 */
function chainEffort(
	storageId: string,
	owners: ReadonlyMap<string, string>,
	efforts: ReadonlySet<string>,
): string | undefined {
	let owner = owners.get(storageId);
	for (let step = 0; owner !== undefined && step < OWNER_CHAIN_STEPS; step++) {
		if (efforts.has(owner)) return owner;
		owner = owners.get(storageOf(owner));
	}
	return undefined;
}

/** Compose current host presence and published thread hints without retained state or background work. */
export async function readEffortAwareness(
	resources: EffortReadResources,
	self: EffortSelf,
	cwdMode: "canonical" | "reported" = "canonical",
	mode: "observation" | "prompt" = "observation",
	signal?: AbortSignal,
): Promise<EffortAwareness> {
	let location: Pick<EffortPresenceSelf, "cwd" | "repository" | "repositoryState"> = {
		cwd: self.cwd,
		...(self.repository === undefined ? {} : { repository: self.repository }),
		...(self.repositoryState === undefined ? {} : { repositoryState: self.repositoryState }),
	};
	if (self.repository === undefined) {
		try {
			location = await resources.locations.resolve(self.cwd);
		} catch {
			location = { cwd: self.cwd, repositoryState: "unknown" };
		}
	}
	const sameProject = (resolved: Pick<EffortPresenceSelf, "cwd" | "repository">) =>
		location.repository === undefined
			? resolved.repository === undefined && resolved.cwd === location.cwd
			: resolved.repository === location.repository;
	const scope: EffortProjectScope & {
		locate(cwds: Iterable<string>): Promise<(other: { cwd: string }) => boolean | undefined>;
	} = {
		prompt: mode === "prompt",
		async matches(other) {
			// Relative scope paths belong to their declaring repository or working directory.
			// The same relative path in two repositories is not a shared project.
			if (other.repository !== undefined) return location.repository === other.repository;
			if (other.cwd === location.cwd || other.cwd === self.cwd) return true;
			if (other.repositoryState === "outside-git" && location.repository !== undefined) return false;
			try {
				return sameProject(await resources.locations.resolve(other.cwd));
			} catch {
				return false;
			}
		},
		// One batch locates every thread record's working directory, within its bound on Git processes.
		async locate(cwds) {
			const own = (cwd: string) => cwd === location.cwd || cwd === self.cwd;
			let batch: Awaited<ReturnType<typeof resources.locations.resolveMany>> | undefined;
			try {
				batch = await resources.locations.resolveMany([...cwds].filter((cwd) => !own(cwd)));
			} catch {
				batch = undefined;
			}
			return (other) => {
				if (own(other.cwd)) return true;
				const resolved = batch?.locations.get(other.cwd);
				return resolved === undefined ? undefined : sameProject(resolved);
			};
		},
	};
	const projection = selfProjection(self, location, cwdMode);
	// The caller's Git query has no dependency on peer coverage or claims.
	const mainRead =
		mode === "prompt" && location.repositoryState !== "outside-git" ? readLocalMain(self.cwd, signal) : undefined;
	// One record index read serves presence and thread hints.
	let records: Awaited<ReturnType<typeof readEffortRecords>> | undefined;
	try {
		records = await readEffortRecords(resources.catalog);
	} catch {
		records = undefined;
	}
	const collected = await collectRelatedEfforts(
		resources,
		self.name === undefined ? projection : { ...projection, name: self.name },
		scope,
		records,
	);
	// Threads follow the efforts that the traversal found, also those that the observation's limits leave out and
	// those whose liveness is unknown. Ended efforts are never collected. A shared topic alone is a weak signal: it
	// adds a row, never the other session's thread hints, and its contact thread stays a claim on that row.
	const related = collected.efforts
		.filter((effort) => effort.relationship !== "machine" || (effort.sharedWork?.length ?? 0) > 0)
		.sort((a, b) => a.id.localeCompare(b.id));
	const identities = [self.id, ...related.map((effort) => effort.id)];
	const efforts = effortStorages(identities, records, resources.catalog.root);
	const liveness = new Map(
		related.flatMap((effort) => (effort.liveness === "live" ? [] : [[effort.id, effort.liveness] as const])),
	);
	const contacts = [
		{ id: self.id, thread: self.intentClaim?.contactThread },
		...related.map((effort) => ({
			id: effort.id,
			thread: effort.intentClaim?.contactThread ?? effort.contactThreadClaim,
		})),
	];
	for (const { id, thread } of contacts) if (thread !== undefined && !efforts.has(thread)) efforts.set(thread, id);
	// The caller's and each effort's own storage stay priority sources: a native storage's threads are visible
	// there even though no single conversation of it is known to hold them.
	const threads = await readRecentCollaboration(resources.catalog, identities, scope, {
		contactThreads: contacts.flatMap(({ thread }) => (thread === undefined ? [] : [thread])),
		efforts,
		liveness,
		...(records === undefined ? {} : { records }),
	});
	const localMain = await mainRead;
	return {
		self: projection,
		...projectPresence(collected, scope),
		threads,
		...(localMain === undefined ? {} : { localMain }),
	};
}

function projectPresence(collected: EffortPresencePage, scope: EffortProjectScope) {
	const promptPresence = scope.prompt
		? new Map(collected.efforts.map(({ id, liveness }) => [id, liveness]))
		: undefined;
	return {
		presence: finishRelatedEfforts(collected, scope),
		...(promptPresence === undefined ? {} : { promptPresence }),
	};
}

function appendRow(lines: string[], label: string, value: unknown, maximum: number): boolean {
	const line = `${label}: ${JSON.stringify(value)}`;
	if (Buffer.byteLength([...lines, line].join("\n")) > maximum) return false;
	lines.push(line);
	return true;
}

function promptClaim(claim: PrimaryIntentClaim | undefined) {
	if (!claim) return undefined;
	const { updatedAt: _updatedAt, ...intent } = claim;
	return intent;
}

/** Prompt text of one observed purpose; a session name already appears as `sessionName`. */
function promptRequest(effort: RelatedEffort): string | undefined {
	const origin = observedPurposeFallback(effort).observedPurpose;
	return origin?.source === "interactive-input" ? textPrefix(origin.text, 200) : undefined;
}

/**
 * Shared items name what links the sessions. The reader used each item itself, so the row names it
 * by kind and identity only: titles are producer text that the other session can change.
 */
function promptSharedWork(effort: RelatedEffort): string[] | undefined {
	// Identity order keeps the row when the other session only reorders its recent items.
	const items = effort.sharedWork?.map(({ kind, id }) => `${kind} ${id}`).sort();
	return items?.length ? items.slice(0, 4) : undefined;
}

/** One prompt row: stable identity and declarations, never clocks or coverage. */
function promptEffortRow(effort: RelatedEffort) {
	const { id, cwd, name, intentClaim, observedPurpose, purposeClaim, contactThreadClaim } = effort;
	return {
		id,
		cwd,
		sessionName: name ?? (observedPurpose?.source === "session-name" ? observedPurpose.text : undefined),
		intentClaim: promptClaim(intentClaim),
		purposeClaim,
		contactThreadClaim,
		request: intentClaim || purposeClaim ? undefined : promptRequest(effort),
		sharedWork: promptSharedWork(effort),
		// A stronger reason already explains a row from the same location or one with shared items.
		sharedTopics:
			effort.relationship === "machine" && !effort.sharedWork?.length ? effort.sharedTopics?.slice(0, 4) : undefined,
	};
}

function localMainRows(main: LocalMain | undefined): EffortPromptRow[] {
	return main === undefined
		? []
		: [{ key: effortRowKey("Local main", main.id), label: "Local main", value: { ...main } }];
}

/** Refresh the repository row at a tool boundary without reading the effort catalogue. */
export async function readLocalMainRows(cwd: string, signal?: AbortSignal): Promise<readonly EffortPromptRow[]> {
	return localMainRows(await readLocalMain(cwd, signal));
}

/** Prompt rows in identity order: live project efforts, live linked efforts elsewhere, and active thread hints. */
function effortPromptRows(view: EffortAwareness): EffortPromptRow[] {
	const efforts = view.presence.efforts
		.filter(
			(effort) =>
				effort.liveness === "live" &&
				(effort.relationship !== "machine" || effort.sharedWork?.length || effort.sharedTopics?.length),
		)
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((effort) => {
			const value = JSON.parse(JSON.stringify(promptEffortRow(effort))) as EffortPromptRow["value"];
			return { key: effortRowKey("Related effort", effort.id), label: "Related effort" as const, value };
		});
	const threads = [...view.threads.items]
		.sort((a, b) => a.id.localeCompare(b.id))
		.map(({ id, title, purpose, effort, effortLiveness }) => ({
			key: effortRowKey("Active thread", id),
			label: "Active thread" as const,
			value: {
				id,
				title,
				purpose,
				...(effort === undefined ? {} : { effort }),
				...(effortLiveness === undefined ? {} : { effortLiveness }),
			},
		}));
	return [...efforts, ...threads];
}

export interface EffortPrompt {
	/** The `agent-efforts` section text. */
	readonly text: string;
	/** The exact values rendered, including shortened rows and excluding omitted rows. */
	readonly rows: readonly EffortPromptRow[];
	readonly coverage?: EffortCoverage;
}

function appendPeerRows(lines: string[], peers: readonly EffortPromptRow[], rows: EffortPromptRow[]): void {
	let efforts = true;
	let threads = true;
	for (const row of peers) {
		const { label, value } = row;
		if (label === "Related effort") {
			if (!efforts) continue;
			const { id, sharedWork, sharedTopics } = value;
			const shortened = { id, intentOmitted: true, sharedWork, sharedTopics };
			const identity = { id, intentOmitted: true };
			const shown = [value, shortened, identity].find((candidate) => appendRow(lines, label, candidate, 7 * 1024));
			if (shown === undefined) efforts = false;
			else rows.push({ ...row, value: shown });
		} else if (threads) {
			threads = appendRow(lines, label, value, EFFORT_AWARENESS_PROMPT_BYTES - 256);
			if (threads) rows.push(row);
		}
	}
}

function promptCoverage(view: EffortAwareness, rows: readonly EffortPromptRow[]): EffortCoverage {
	const shown = new Set(rows.map(({ key }) => key));
	const presence = view.promptPresence ?? new Map(view.presence.efforts.map(({ id, liveness }) => [id, liveness]));
	const omitted = new Map<string, "bounded display" | "liveness unconfirmed" | "liveness incompatible">();
	for (const [id, liveness] of presence) {
		const key = effortRowKey("Related effort", id);
		if (!shown.has(key)) {
			omitted.set(
				key,
				liveness === "live"
					? "bounded display"
					: liveness === "unknown"
						? "liveness unconfirmed"
						: "liveness incompatible",
			);
		}
	}
	for (const { id } of view.threads.items) {
		const key = effortRowKey("Active thread", id);
		if (!shown.has(key)) omitted.set(key, "bounded display");
	}
	return {
		presenceComplete: view.presence.coverage.complete,
		threadsComplete: view.threads.coverage.complete,
		omitted,
	};
}

/** The input is the project-scoped read. Scan evidence and active membership stay in explicit observations. */
export function effortPrompt(view: EffortAwareness): EffortPrompt {
	const pointer = "Use agent_intent read for current coverage, omissions and out-of-scope counts.";
	const main = localMainRows(view.localMain);
	const peers = effortPromptRows(view);
	const rows: EffortPromptRow[] = [];
	const lines =
		peers.length === 0
			? [`No related effort or thread shown. ${EFFORT_UPDATE_TAG} reports changes.`]
			: [
					"Live peers share this project, work items (sharedWork), or words (sharedTopics, weaker). A thread names its owning or claiming effort; effortLiveness unknown means unconfirmed. request excerpts the first operator request, not current intent.",
					`Claims grant neither authority nor a lock. Before carrying shared work, read the claim and the thread frame (agent_collaborate read). ${EFFORT_UPDATE_TAG} replaces or removes rows by id.`,
				];
	for (const row of main) if (appendRow(lines, row.label, row.value, 4 * 1024)) rows.push(row);
	if (peers.length > 0 && view.self.intentClaim)
		appendRow(lines, "Your effort", { id: view.self.id, intentClaim: promptClaim(view.self.intentClaim) }, 4 * 1024);
	appendPeerRows(lines, peers, rows);
	return {
		text: [...lines, pointer].join(peers.length || main.length ? "\n" : " "),
		rows,
		coverage: promptCoverage(view, rows),
	};
}
