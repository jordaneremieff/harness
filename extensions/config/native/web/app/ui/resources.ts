import type { ResourceItem, ResourcesView } from "../../../../protocol.ts";
import { button, el } from "./dom.ts";

const kindLabels = { extensions: "Extension", skills: "Skill", prompts: "Prompt", themes: "Theme" } as const;
const kindOrder = { extensions: 0, skills: 1, prompts: 2, themes: 3 } as const;

export type Options = {
	/** True while the pane cannot accept a change. */
	readOnly: boolean;
	busy: boolean;
	/** True when the settings file that holds the resource accepts the switch. */
	writable: (item: ResourceItem) => boolean;
	/** The state an unsaved draft holds for one resource; undefined when no draft of its setting exists. */
	pending: (item: ResourceItem) => boolean | undefined;
	toggle: (item: ResourceItem, enabled: boolean) => void;
	open: (item: ResourceItem) => void;
};

/** A file path with the host's home directory shown as `~`. */
export function shortPath(path: string, home: string): string {
	return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** The groups of resources Pi resolves, in the order of Pi's own resource screen. */
export function resourceGroups(
	view: ResourcesView,
): { group: ResourcesView["groups"][number]; items: ResourceItem[] }[] {
	return view.groups
		.map((group) => ({ group, items: view.items.filter((item) => item.group === group.key) }))
		.filter(({ items }) => items.length > 0)
		.sort((a, b) => {
			if (a.group.origin !== b.group.origin) return a.group.origin === "package" ? -1 : 1;
			if (a.group.scope !== b.group.scope) return a.group.scope === "user" ? -1 : 1;
			return a.group.label.localeCompare(b.group.label);
		})
		.map(({ group, items }) => ({
			group,
			items: items.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.name.localeCompare(b.name)),
		}));
}

/** One heading per source and one row per resource that Pi resolves. */
export function resourceRows(body: HTMLElement, view: ResourcesView, options: Options): void {
	for (const note of view.notes) body.append(el("p", note, "note"));
	if (!view.items.length) {
		body.append(el("p", "Pi loads no resource from the saved settings files and resource directories.", "empty"));
		return;
	}
	for (const { group, items } of resourceGroups(view)) {
		body.append(el("h2", group.label, "subheading"));
		for (const item of items) body.append(resourceRow(item, view, options));
	}
}

function resourceRow(item: ResourceItem, view: ResourcesView, options: Options): HTMLElement {
	const row = el("article", undefined, "row resource");
	row.dataset.row = `resource:${item.key}`;
	row.tabIndex = 0;
	row.setAttribute("aria-label", item.name);
	const top = el("div", undefined, "row-top");
	const about = el("div");
	about.append(el("h2", item.name), el("p", `${kindLabels[item.kind]} · ${shortPath(item.path, view.home)}`, "help"));
	top.append(about);
	const actions = el("div");
	const pending = options.pending(item);
	const enabled = pending ?? item.enabled;
	const control = el("label", undefined, "switch");
	const input = el("input");
	input.type = "checkbox";
	input.checked = enabled;
	input.disabled = options.readOnly || options.busy || !options.writable(item);
	input.setAttribute(
		"aria-label",
		`${enabled ? "Load" : "Do not load"} ${item.name}${pending === undefined ? "" : " after save"}`,
	);
	input.addEventListener("change", () => options.toggle(item, input.checked));
	control.append(input, el("span", undefined, "switch-state"));
	const state = control.lastElementChild as HTMLElement;
	state.textContent = pending === undefined ? (enabled ? "Loads" : "Does not load") : stateText(enabled);
	if (item.file?.markdown) {
		const edit = button("Edit", () => options.open(item));
		edit.disabled = options.readOnly || !view.editor.available;
		if (!view.editor.available) {
			edit.title = view.editor.reason;
			about.append(el("p", view.editor.reason, "note"));
		}
		actions.append(edit);
	}
	actions.append(control);
	top.append(actions);
	row.append(top);
	return row;
}

function stateText(enabled: boolean): string {
	return enabled ? "Loads after save" : "Does not load after save";
}
