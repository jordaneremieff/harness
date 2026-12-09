/**
 * The Agent app's list of agents: the roster pages the Agent extension's own observation source
 * reads, each row reduced to the facts the page shows, and which rows relate to the session that
 * opened the app. Relations use the same evidence as before: creation ancestry, task targets and
 * shared thread membership. Reading never starts a host.
 */
import { basename } from "node:path";
import type { AgentObservationSource } from "./agent-observation.ts";
import { DashboardRelations, relationIdentity, type ReadRelationLineage } from "./dashboard-relations.ts";
import { activityOf, dashboardRecords, groupRows, listReason, sessionAppearance, titleOf } from "./dashboard-roster.ts";
import { mergeAgentCoverage, type AgentConversationPage, type AgentConversationSummary } from "./dashboard-types.ts";
import type { Collaborate } from "./thread-data.ts";

export interface AppAgentRow {
	readonly id: string;
	readonly title: string;
	readonly handle?: string;
	readonly state: AgentConversationSummary["state"];
	readonly stateLabel: string;
	readonly model?: string;
	readonly level?: string;
	/** What the agent does now, its latest reply, or its fault. */
	readonly activity: string;
	/** The reason the agent needs the operator: a failure, a block or an unreadable host. */
	readonly fault?: string;
	readonly working: boolean;
	readonly cwd: string;
	readonly place: string;
	readonly modifiedAt: number;
	readonly openWork?: number;
	readonly unplaced?: number;
	/** Background work the agent's host reports, such as a job, by its owner's label. */
	readonly running?: readonly string[];
	readonly related: boolean;
	/** Lower-case text that Find matches. */
	readonly search: string;
}

export interface AppRosterView {
	readonly rows: readonly AppAgentRow[];
	/** More agents than the loaded pages hold. */
	readonly more: boolean;
	readonly related: "reading" | "ready" | "failed";
	readonly error?: string;
}

export interface AppRosterOptions {
	readonly source: Pick<AgentObservationSource, "list" | "subscribeRoster">;
	/** The session that opened the app: its own work is the Related scope. */
	readonly owner: string;
	readonly taskTargets: () => readonly string[];
	readonly collaborate: Collaborate;
	readonly readLineage: ReadRelationLineage;
	readonly emit: (view: AppRosterView) => void;
}

/** A burst of roster notices reads the roster once. */
const REFRESH_MS = 250;

export function appAgentRow(row: AgentConversationSummary, related: boolean): AppAgentRow {
	const fault = listReason(row);
	const model = row.model ? `${row.model.provider}/${row.model.modelId}` : undefined;
	const title = titleOf(row);
	const handle = row.profile?.handle;
	const stateLabel = sessionAppearance[row.state].label;
	return {
		id: row.id,
		title,
		...(handle ? { handle } : {}),
		state: row.state,
		stateLabel,
		...(model ? { model } : {}),
		...(row.model?.thinkingLevel ? { level: row.model.thinkingLevel } : {}),
		activity: activityOf(row),
		...(fault ? { fault } : {}),
		working: row.state === "working" || row.state === "starting",
		cwd: row.cwd,
		place: basename(row.cwd) || row.cwd,
		modifiedAt: row.modifiedAt,
		...(row.openWorkCount ? { openWork: row.openWorkCount } : {}),
		...(row.unplaced ? { unplaced: row.unplaced } : {}),
		...(row.activity?.length ? { running: row.activity.map((item) => item.label) } : {}),
		related,
		search:
			`${title} ${handle ?? ""} ${row.profile?.role ?? ""} ${row.cwd} ${row.id} ${stateLabel} ${model ?? ""}`.toLowerCase(),
	};
}

export class AppRoster {
	private page?: AgentConversationPage;
	private pages = 1;
	private reading = false;
	private again = false;
	private timer?: ReturnType<typeof setTimeout>;
	private off?: () => void;
	private closed = false;
	private error?: string;
	private readonly relations: DashboardRelations;
	private readonly options: AppRosterOptions;

	constructor(options: AppRosterOptions) {
		this.options = options;
		this.relations = new DashboardRelations(options.collaborate, () => this.emit(), options.readLineage);
	}

	/** Start following the roster; the first read answers. */
	async start(): Promise<AppRosterView> {
		this.off ??= this.options.source.subscribeRoster(() => {
			this.relations.invalidate();
			this.queue();
		});
		await this.read();
		return this.view();
	}

	/** Read one more page of agents. */
	async more(): Promise<AppRosterView> {
		if (this.page?.coverage.nextCursor) this.pages++;
		await this.read();
		return this.view();
	}

	/** The latest published row of one agent, when the loaded pages hold it. */
	row(id: string): AgentConversationSummary | undefined {
		return this.page?.rows.find((row) => row.id === id);
	}

	/** The title of the agent an identity names, for a storage or one of its conversations. */
	titleFor(id: string): string | undefined {
		const identity = relationIdentity(id);
		const row = this.page?.rows.find((candidate) => relationIdentity(candidate.id) === identity);
		return row ? titleOf(row) : undefined;
	}

	/** The latest row of one agent as the page shows it. */
	listed(id: string): AppAgentRow | undefined {
		const row = this.row(id);
		return row ? appAgentRow(row, this.relations.view().identities.has(relationIdentity(row.id))) : undefined;
	}

	view(): AppRosterView {
		const related = this.relations.view();
		const rows = groupRows(dashboardRecords(this.page?.rows, "")).map((row) =>
			appAgentRow(row, related.identities.has(relationIdentity(row.id))),
		);
		return {
			rows,
			more: Boolean(this.page?.coverage.nextCursor),
			related: related.pending && !related.loaded ? "reading" : related.failed ? "failed" : "ready",
			...(this.error ? { error: this.error } : {}),
		};
	}

	close(): void {
		this.closed = true;
		this.off?.();
		this.off = undefined;
		clearTimeout(this.timer);
		this.relations.dispose();
	}

	private queue(): void {
		if (this.closed || this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.read().then(() => this.emit());
		}, REFRESH_MS);
		this.timer.unref?.();
	}

	private emit(): void {
		if (!this.closed && (this.page || this.error)) this.options.emit(this.view());
	}

	private async read(): Promise<void> {
		if (this.reading) {
			this.again = true;
			return;
		}
		this.reading = true;
		try {
			const list = (cursor?: string) =>
				this.options.source.list({ ownerId: this.options.owner, activity: true, ...(cursor ? { cursor } : {}) });
			let page = await list();
			for (let index = 1; index < this.pages && page.coverage.nextCursor; index++) {
				const next = await list(page.coverage.nextCursor);
				page = {
					...next,
					rows: [...new Map([...page.rows, ...next.rows].map((row) => [row.id, row])).values()],
					coverage: mergeAgentCoverage(page.coverage, next.coverage),
				};
			}
			if (this.closed) return;
			this.page = page;
			this.error = undefined;
			this.relations.set(page.rows, this.options.owner, this.options.taskTargets());
			void this.relations.refresh();
		} catch (error) {
			this.error = `Agents could not be read: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			this.reading = false;
			if (this.again && !this.closed) {
				this.again = false;
				this.queue();
			}
		}
	}
}
