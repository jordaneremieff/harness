/** Read-only Policy browser for ordinary and attached terminals. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Browser } from "./browser.ts";
import { type Action, plainLine, type View, type ViewHost } from "./frame.ts";
import { clip, ReaderView } from "./reader.ts";
import { type PendingProposal, type RuleSnapshot, ruleStoreHealthLine } from "./local-rules.ts";
import {
	type ActivityReadResult,
	activityDetailLines,
	activityKey,
	filteredProposals,
	filteredRecords,
	type PolicyActivityRecord,
	proposalDetailLines,
	type RuleFireSummary,
	ruleDetailLines,
	terminalSafe,
} from "./panel.ts";
import { effectiveEffect, effectiveState, type RuleMatchContext, type RuleRecord } from "./rule.ts";

export interface PolicyLoad {
	readonly snapshot: RuleSnapshot;
	readonly fireSummary: RuleFireSummary;
	readonly activity: ActivityReadResult;
	readonly scope: RuleMatchContext;
}

export interface PolicyOperations {
	load(signal: AbortSignal): Promise<PolicyLoad>;
	refresh(): Promise<RuleSnapshot>;
	inspect(view: "state" | "explain", id: string | undefined): Promise<{ text: string; snapshot: RuleSnapshot }>;
	data(args: string): Promise<{ outcome: string; snapshot: RuleSnapshot }>;
}

type Scope = "rules" | "proposals" | "activity" | "data" | "state";

/** Browsing position that survives leaving and reopening the view. */
export interface PolicyViewState {
	scope: Scope;
	filter: string;
	selected: Partial<Record<Scope, string>>;
}

export function createPolicyViewState(): PolicyViewState {
	return { scope: "rules", filter: "", selected: {} };
}

type Item =
	| { readonly kind: "rule"; readonly key: string; readonly record: RuleRecord }
	| { readonly kind: "proposal"; readonly key: string; readonly proposal: PendingProposal }
	| { readonly kind: "activity"; readonly key: string; readonly record: PolicyActivityRecord }
	| { readonly kind: "data"; readonly key: string; readonly name: string; readonly revision: string }
	| { readonly kind: "state"; readonly key: string };

const SCOPES: ReadonlyArray<{ id: Scope; label: string }> = [
	{ id: "rules", label: "Rules" },
	{ id: "proposals", label: "Proposals" },
	{ id: "activity", label: "Activity" },
	{ id: "data", label: "Data" },
	{ id: "state", label: "State" },
];

const message = (error: unknown) => plainLine(terminalSafe(error instanceof Error ? error.message : String(error)));
const safeLine = (text: string) => plainLine(terminalSafe(text));

function proposalTitle(proposal: PendingProposal): string {
	return safeLine(proposal.candidate?.purpose ?? proposal.reason);
}

class PolicyView {
	readonly browser: Browser<Item>;
	private readonly host: ViewHost;
	private readonly ops: PolicyOperations;
	private readonly state: PolicyViewState;
	private loaded?: PolicyLoad;
	private failure?: string;
	private readonly reads = new Map<string, { text?: string; error?: string }>();

	constructor(host: ViewHost, ops: PolicyOperations, state: PolicyViewState) {
		this.host = host;
		this.ops = ops;
		this.state = state;
		this.browser = new Browser<Item>({
			title: "Policy",
			host,
			key: (item) => item.key,
			line: (item, width, theme) => this.line(item, width, theme),
			detail: (item) => this.detail(item),
			detailKey: (item) => `${item.key}:${this.reads.has(item.key) ? "read" : "listed"}`,
			actions: (item) => this.actions(item),
			scopes: SCOPES,
			scope: () => this.state.scope,
			onScope: (scope) => this.switchScope(scope as Scope),
			search: {
				value: state.filter,
				placeholder: "filter by title, id, state or effect",
				change: (query) => this.filter(query),
			},
			status: () => this.status(),
			empty: () => this.empty(),
			onSelect: (item) => this.selected(item),
		});
		void this.load();
	}

	private async load(): Promise<void> {
		try {
			this.loaded = await this.ops.load(this.host.signal);
			if (this.host.signal.aborted) return;
			this.failure = undefined;
		} catch (error) {
			if (this.host.signal.aborted) return;
			this.failure = message(error);
		}
		this.refreshItems();
	}

	private items(): Item[] {
		const loaded = this.loaded;
		if (!loaded) return [];
		const filter = this.state.filter.trim();
		switch (this.state.scope) {
			case "rules":
				return filteredRecords(loaded.snapshot, filter).map((record) => ({
					kind: "rule",
					key: `rule:${record.id}`,
					record,
				}));
			case "proposals":
				return filteredProposals(loaded.snapshot, filter).map((proposal) => ({
					kind: "proposal",
					key: `proposal:${proposal.id}`,
					proposal,
				}));
			case "activity":
				return loaded.activity.records
					.filter(
						(record) =>
							!filter ||
							`${record.tool} ${record.classes.join(" ")} ${record.model ?? ""}`
								.toLocaleLowerCase()
								.includes(filter.toLocaleLowerCase()),
					)
					.map((record) => ({ kind: "activity", key: `activity:${activityKey(record)}`, record }));
			case "data":
				return [...loaded.snapshot.data.values()]
					.filter((binding) => !filter || binding.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase()))
					.map((binding) => ({
						kind: "data",
						key: `data:${binding.name}`,
						name: binding.name,
						revision: binding.revision,
					}));
			case "state":
				return [{ kind: "state", key: "state" }];
		}
	}

	private refreshItems(): void {
		this.browser.setItems(this.items(), this.state.selected[this.state.scope]);
		// A kept selection whose read was dropped reads again.
		const selected = this.browser.selected;
		if (selected && !this.reads.has(selected.key)) this.selected(selected);
		this.host.requestRender();
	}

	private filter(query: string): void {
		this.state.filter = query;
		this.refreshItems();
	}

	private switchScope(scope: Scope): void {
		if (scope === this.state.scope) return;
		this.state.scope = scope;
		this.browser.setItems([]);
		this.refreshItems();
	}

	/** Title first; the identity stays visible when the title is shortened, because several rules can share a purpose. */
	private titled(mark: string, title: string, suffix: string, width: number, theme: Theme): string {
		const room = Math.max(12, width - 2 - visibleWidth(suffix) - 1);
		return `${mark} ${clip(title, room)} ${theme.fg("dim", suffix)}`;
	}

	private line(item: Item, width: number, theme: Theme): string {
		switch (item.kind) {
			case "rule": {
				const state = effectiveState(item.record);
				const mark = theme.fg(
					state === "active" ? (effectiveEffect(item.record) === "block" ? "error" : "accent") : "dim",
					state === "active" ? "●" : "○",
				);
				const standing = state === "active" ? effectiveEffect(item.record) : state;
				return this.titled(
					mark,
					safeLine(item.record.definition.purpose),
					`· ${item.record.id} · ${standing}`,
					width,
					theme,
				);
			}
			case "proposal":
				return this.titled(
					theme.fg("warning", "◆"),
					proposalTitle(item.proposal),
					`· ${item.proposal.operation} ${item.proposal.ruleId}`,
					width,
					theme,
				);
			case "activity": {
				const record = item.record;
				const outcome = record.blocked
					? theme.fg("error", "blocked")
					: record.error
						? theme.fg("warning", "error")
						: theme.fg("dim", "allowed");
				return `${theme.fg("dim", record.at.slice(5, 16).replace("T", " "))} ${safeLine(record.tool)} ${outcome} ${theme.fg("dim", safeLine(record.classes.join(", ")))}`;
			}
			case "data":
				return `${safeLine(item.name)} ${theme.fg("dim", `· revision ${item.revision}`)}`;
			case "state":
				return "Observation state";
		}
	}

	/** Data and state details read once on selection; rules, proposals and activity come from the loaded registry. */
	private selected(item: Item | undefined): void {
		this.state.selected[this.state.scope] = item?.key;
		if (!item || this.reads.has(item.key)) return;
		if (item.kind === "data") this.read(item.key, async () => (await this.ops.data(`show ${item.name}`)).outcome);
		else if (item.kind === "state") this.read(item.key, async () => (await this.ops.inspect("state", undefined)).text);
	}

	private read(key: string, run: () => Promise<string>): void {
		this.reads.set(key, {});
		run().then(
			(text) => {
				if (this.host.signal.aborted) return;
				this.reads.set(key, { text });
				this.host.requestRender();
			},
			(error: unknown) => {
				if (this.host.signal.aborted) return;
				this.reads.set(key, { error: message(error) });
				this.host.requestRender();
			},
		);
	}

	private detail(item: Item | undefined): string {
		const loaded = this.loaded;
		if (!loaded)
			return this.failure ? `The policy registry could not be read: ${this.failure}` : "Reading the policy registry…";
		const health = ruleStoreHealthLine(loaded.snapshot.health);
		if (!item) return `${health}\n\nSelect an entry to read it.`;
		const lines = this.detailLines(item, loaded);
		return [health, "", ...lines].map(terminalSafe).join("\n");
	}

	private detailLines(item: Item, loaded: PolicyLoad): string[] {
		switch (item.kind) {
			case "rule":
				return [
					safeLine(item.record.definition.purpose),
					"",
					...ruleDetailLines(item.record, loaded.scope, loaded.fireSummary),
				];
			case "proposal":
				return [proposalTitle(item.proposal), "", ...proposalDetailLines(item.proposal)];
			case "activity":
				return activityDetailLines(item.record, loaded.activity);
			default: {
				const read = this.reads.get(item.key);
				if (read?.error) return [`The read failed: ${read.error}`, "Refresh reads it again."];
				return [read?.text ?? "Reading…"];
			}
		}
	}

	private actions(item: Item | undefined): Action[] {
		const actions = item ? this.itemActions(item) : [];
		actions.push({
			id: "refresh",
			label: "Refresh",
			key: "r",
			short: "refresh",
			primary: true,
			description: "Read the registry, fire counts and activity again",
			run: () => void this.reload(),
		});
		return actions;
	}

	private async reload(): Promise<void> {
		this.reads.clear();
		this.loaded = undefined;
		this.host.requestRender();
		await this.load();
	}

	private itemActions(item: Item): Action[] {
		const call = item.kind === "activity" ? item.record.callId : undefined;
		const id = item.kind === "rule" ? item.record.id : call === undefined ? undefined : `call:${call}`;
		return id === undefined
			? []
			: [
					{
						id: "explain",
						label: item.kind === "rule" ? "Explain" : "Explain call",
						key: "e",
						short: "explain",
						primary: true,
						run: () => this.browser.push((next) => this.explainView(next, id)),
					},
				];
	}

	private explainView(host: ViewHost, id: string): View {
		let text = "Reading the decision evidence…";
		this.ops.inspect("explain", id).then(
			(answer) => {
				if (host.signal.aborted) return;
				text = answer.text;
				host.requestRender();
			},
			(error: unknown) => {
				if (host.signal.aborted) return;
				text = `The explanation could not be read: ${message(error)}`;
				host.requestRender();
			},
		);
		return new ReaderView(`Explain ${id}`, host, () => terminalSafe(text));
	}

	private status(): string {
		const loaded = this.loaded;
		if (!loaded)
			return this.failure
				? `The policy registry could not be read; Refresh retries: ${this.failure}`
				: "Reading the policy registry…";
		const snapshot = loaded.snapshot;
		const degraded = snapshot.health.status === "degraded" ? " · rule store degraded" : "";
		const partial = loaded.fireSummary.partial ? " · fire counts partial" : "";
		const counts: Record<Scope, string> = {
			rules: `${snapshot.records.size} rules`,
			proposals: `${snapshot.pending.length} pending proposals`,
			activity: `${loaded.activity.records.length} recent matched calls${loaded.activity.partial ? " (partial)" : ""}`,
			data: `${snapshot.data.size} named data`,
			state: "Observation state of this session",
		};
		return `${counts[this.state.scope]}${degraded}${partial}`;
	}

	private empty(): string {
		if (!this.loaded) return this.failure ? "Unavailable: the registry could not be read." : "Reading…";
		const filtered = this.state.filter.trim() ? " match the filter" : "";
		const empty: Record<Scope, string> = {
			rules: `No rules${filtered}.`,
			proposals: `No pending proposals${filtered}.`,
			activity: `No matched policy activity${filtered}.`,
			data: `No named policy data${filtered}. Ask an agent in chat to add data.`,
			state: "",
		};
		return empty[this.state.scope];
	}
}

/** Open the policy view inside a frame. */
export function policyView(
	host: ViewHost,
	ops: PolicyOperations,
	state: PolicyViewState = createPolicyViewState(),
): View {
	return new PolicyView(host, ops, state).browser;
}
