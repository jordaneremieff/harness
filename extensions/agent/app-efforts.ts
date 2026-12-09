/**
 * Related efforts for the Agent app: the bounded presence read of the session that opened the app,
 * with its coverage in plain words, one effort's recorded activity, and an operator message to a
 * live effort. Reads use the manager's own awareness and primary observation; a message goes
 * through the manager's submit control as operator input from the opening session.
 */
import { homedir } from "node:os";
import { basename } from "node:path";
import type { EffortAwareness } from "./effort-awareness.ts";
import type { RelatedEffort } from "./effort-presence.ts";

/** Recorded activity this close to the start is the registration itself, not activity. */
const START_SLACK_MS = 5_000;
const SCAN_REASONS: Record<string, string> = {
	"visit-limit": "scan limit hit",
	"result-limit": "row limit hit",
	"byte-limit": "size limit hit",
	"status-byte-limit": "size limit hit",
	unreadable: "unreadable records",
	"repository-unknown": "unknown repository",
	"directory-unreadable": "unreadable folder",
	"native-record-unreadable": "unreadable agent records",
	"native-intent-incomplete": "incomplete agent intent",
};

/** One labelled group of an effort's detail; an empty label leads the detail. */
export interface AppEffortGroup {
	readonly label: string;
	readonly text: string;
}

export interface AppEffort {
	readonly id: string;
	readonly title: string;
	/** How the effort relates to this session: same folder, same repository, shared work or topics. */
	readonly relation: string;
	/** Whether its Pi session runs, in words; `live` alone admits a message. */
	readonly presence: string;
	readonly live: boolean;
	readonly activity: string;
	/** Milliseconds of the latest declared or recorded change, for the age. */
	readonly updatedAt: number;
	readonly cwd: string;
	/** The declared purpose, integration, operator direction, scope, shared items and contact. */
	readonly groups: AppEffortGroup[];
	/** Host and identity facts. */
	readonly facts: AppEffortGroup[];
	readonly contactThread?: string;
}

export interface AppEffortThread {
	readonly id: string;
	readonly title: string;
	readonly purpose: string;
	readonly updatedAt: number;
	readonly closed: boolean;
	/** The related effort the thread belongs to, when the read named one. */
	readonly effort?: string;
}

export interface AppEffortsView {
	readonly efforts: AppEffort[];
	/** Active threads of the related efforts, from the same bounded read. */
	readonly threads: AppEffortThread[];
	/** What the read covered and where it stopped, in sentences. */
	readonly coverage: string[];
	readonly complete: boolean;
	readonly observedAt: number;
	/** What this session declares of its own work, which decides what counts as related. */
	readonly self: string;
}

const folderLabel = (cwd: string) => (cwd === homedir() ? "~" : basename(cwd) || cwd);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const time = (value: string | undefined) => {
	const at = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
};

function firstSentence(text: string): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	const end = flat.search(/[.!?]\s/u);
	return end > 0 ? flat.slice(0, end + 1) : flat;
}

function declaredPurpose(row: RelatedEffort): string | undefined {
	return row.relationship === "machine" ? row.purposeClaim : (row.intentClaim?.purpose ?? row.purposeClaim);
}

/** The session's own name, then its declared purpose's first sentence, then its observed first input. */
function effortTitle(row: RelatedEffort): string {
	if (row.name?.trim()) return row.name.trim();
	const purpose = declaredPurpose(row);
	if (purpose) return firstSentence(purpose);
	if (row.observedPurpose?.text.trim()) return `“${row.observedPurpose.text.trim()}”`;
	return `Untitled session in ${folderLabel(row.cwd)}`;
}

function relationOf(row: RelatedEffort): string {
	if (row.relationship === "machine" && row.sharedWork?.length) return "Shared work on this machine";
	if (row.relationship === "machine" && row.sharedTopics?.length) return "Similar purpose on this machine";
	return { cwd: "Same folder", repository: "Same repository", machine: "This machine" }[row.relationship];
}

function presenceOf(row: RelatedEffort): string {
	return row.liveness === "live"
		? "Pi open"
		: row.liveness === "incompatible"
			? "Pi open, other version"
			: "Presence unknown";
}

function activityOf(row: RelatedEffort): { text: string; at?: number } {
	const started = time(row.startedAt);
	const last = time(row.lastActivityAt);
	if (last === undefined || (started !== undefined && Math.abs(last - started) < START_SLACK_MS))
		return { text: "No activity recorded", ...(started === undefined ? {} : { at: started }) };
	return { text: "Last activity", at: last };
}

function sharedWorkText(row: RelatedEffort): string | undefined {
	return row.sharedWork?.length
		? row.sharedWork.map(({ kind, id, title }) => `${kind} ${id}${title ? ` (${title})` : ""}`).join("\n")
		: undefined;
}

function purposeOnlyReason(row: RelatedEffort): string {
	if (row.relationship !== "machine") return "This session states no integration plan.";
	if (row.sharedWork?.length) return "Shared work in another repository or folder shows its purpose only.";
	if (row.sharedTopics?.length) return "A similar purpose in another repository or folder shows its purpose only.";
	return "No shared repository or folder; its purpose only.";
}

/** The detail in reading order. A machine peer keeps its purpose-only view; its full intent stays private. */
function effortGroups(row: RelatedEffort): AppEffortGroup[] {
	const groups: AppEffortGroup[] = [];
	const purpose = declaredPurpose(row);
	if (purpose) groups.push({ label: "Purpose", text: purpose });
	else if (row.observedPurpose?.source === "interactive-input" && row.observedPurpose.text.trim())
		groups.push({ label: "First input (observed, not a declared purpose)", text: row.observedPurpose.text });
	else groups.push({ label: "", text: "This session declares no purpose or integration plan." });
	const claim = row.relationship === "machine" ? undefined : row.intentClaim;
	if (claim) {
		if (claim.integration) groups.push({ label: "Integration: next shared acts", text: claim.integration });
		groups.push({ label: "Operator direction, as the session quotes it", text: claim.authority });
		groups.push({
			label: "Scope",
			text: [
				claim.scope.paths.join(", ") || "No paths",
				claim.scope.branches.join(", ") || "no branches",
				`full machine gates ${claim.scope.fullGate ? "declared" : "not declared"}`,
			].join(" · "),
		});
	} else groups.push({ label: "Purpose-only view", text: purposeOnlyReason(row) });
	const shared = sharedWorkText(row);
	if (shared) groups.push({ label: "Shared work: items both sessions used", text: shared });
	if (row.sharedTopics?.length)
		groups.push({ label: "Shared topics: words both purposes use", text: row.sharedTopics.join(", ") });
	return groups;
}

function effortFacts(row: RelatedEffort): AppEffortGroup[] {
	return [
		{ label: "Identity", text: row.id },
		...(row.name?.trim() ? [{ label: "Session name", text: row.name.trim() }] : []),
		{ label: "Directory", text: row.cwd },
		{ label: "Shared substrates", text: row.sharedSubstrates?.join(", ") || "None declared" },
		{ label: "Started", text: row.startedAt },
		...(row.lastActivityAt ? [{ label: "Last recorded activity", text: row.lastActivityAt }] : []),
	];
}

export function appEffort(row: RelatedEffort): AppEffort {
	const activity = activityOf(row);
	const contactThread = row.relationship === "machine" ? row.contactThreadClaim : row.intentClaim?.contactThread;
	const updated =
		(row.relationship !== "machine" ? time(row.intentClaim?.updatedAt) : undefined) ??
		time(row.intentUpdatedAt) ??
		activity.at ??
		Date.now();
	return {
		id: row.id,
		title: effortTitle(row),
		relation: relationOf(row),
		presence: presenceOf(row),
		live: row.liveness === "live",
		activity: activity.text,
		updatedAt: updated,
		cwd: row.cwd,
		groups: effortGroups(row),
		facts: effortFacts(row),
		...(contactThread ? { contactThread } : {}),
	};
}

function reasons(list: readonly string[]): string {
	return [...new Set(list.map((reason) => SCAN_REASONS[reason] ?? reason))].join(", ") || "reason not reported";
}

/** The presence and thread reads' coverage, so an omission never reads as absence. */
function coverageLines(view: EffortAwareness): string[] {
	const p = view.presence.coverage;
	const t = view.threads.coverage;
	return [
		`Presence: ${p.complete ? "complete" : `incomplete (${reasons(p.reasons)})`}. The scan visited ${p.visited} of at most ${view.presence.limits.visits} session entries and lists ${view.presence.efforts.length} of at most ${view.presence.limits.results} efforts. It skipped ${plural(p.dead, "ended session", "ended sessions")} and ${plural(p.unrelated, "unrelated entry", "unrelated entries")}; ${p.unreadable} unreadable, ${p.omitted} omitted by the row or size limit.`,
		...(p.complete
			? []
			: ["Efforts the scan did not reach are not listed. Refresh reads presence again; the bounds stay the same."]),
		`Active threads: ${t.complete ? "complete" : `incomplete (${reasons(t.reasons)})`}. The read visited ${t.visited} of at most ${view.threads.limits.visits} records and lists ${view.threads.items.length} of at most ${view.threads.limits.results} threads. Threads lists every thread.`,
	];
}

function selfText(view: EffortAwareness): string {
	const self = view.self;
	if (self.omitted)
		return "This session's own claim is too large or not yet observed, so only its location decides what is related.";
	if (self.intentClaim) return `This session declares: ${self.intentClaim.purpose}`;
	if (self.observedPurpose?.text)
		return `This session has no declared intent; its observed purpose is “${self.observedPurpose.text}”.`;
	return "This session declares no intent; efforts relate by folder, repository, shared work and topics.";
}

export function appEffortsView(view: EffortAwareness, observedAt = Date.now()): AppEffortsView {
	return {
		efforts: view.presence.efforts.map(appEffort),
		threads: view.threads.items.map((item) => ({
			id: item.id,
			title: item.title,
			purpose: item.purpose,
			updatedAt: item.updatedAt,
			closed: item.closed,
			...(item.effort ? { effort: item.effort } : {}),
		})),
		coverage: coverageLines(view),
		complete: view.presence.coverage.complete && view.threads.coverage.complete,
		observedAt,
		self: selfText(view),
	};
}

export interface AppEffortsServices {
	awareness(): Promise<EffortAwareness>;
	observe(id: string): Promise<string>;
	submit(id: string, text: string): Promise<unknown>;
}

function identity(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 512) throw new Error("The effort identity is missing.");
	return value;
}

export class AppEfforts {
	private readonly services: AppEffortsServices;
	/** The efforts of the last read; a message goes only to one it listed as live. */
	private live = new Set<string>();

	constructor(services: AppEffortsServices) {
		this.services = services;
	}

	async read(): Promise<AppEffortsView> {
		const view = appEffortsView(await this.services.awareness());
		this.live = new Set(view.efforts.filter((effort) => effort.live).map((effort) => effort.id));
		return view;
	}

	/** The effort's recorded activity, as text. */
	async observe(id: unknown): Promise<{ text: string }> {
		return { text: await this.services.observe(identity(id)) };
	}

	/** An operator message to a live effort's Pi session. */
	async message(id: unknown, text: unknown): Promise<{ text: string }> {
		const target = identity(id);
		if (typeof text !== "string" || !text.trim()) throw new Error("Write a message first.");
		if (!this.live.has(target))
			throw new Error("Messages go only to an effort whose Pi session is open. Refresh to read presence again.");
		await this.services.submit(target, text);
		return { text: "Message delivered to the effort's session. Delivery does not prove action." };
	}
}
