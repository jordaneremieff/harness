import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { plain, scripts } from "../../test/load.mts";

class FakeText {
	data: string;
	constructor(data: string) {
		this.data = data;
	}
	get textContent() {
		return this.data;
	}
}

type Listener = (event: FakeEvent) => void;

interface FakeEvent {
	type: string;
	target: FakeElement | null;
	key?: string;
	button?: number;
	metaKey?: boolean;
	ctrlKey?: boolean;
	altKey?: boolean;
	shiftKey?: boolean;
	isComposing?: boolean;
	pointerId?: number;
	clientX?: number;
	defaultPrevented: boolean;
	propagationStopped: boolean;
	preventDefault(): void;
	stopPropagation(): void;
}

function makeEvent(type: string, fields: Partial<FakeEvent> = {}): FakeEvent {
	const ev: FakeEvent = {
		type,
		target: null,
		defaultPrevented: false,
		propagationStopped: false,
		preventDefault() {
			ev.defaultPrevented = true;
		},
		stopPropagation() {
			ev.propagationStopped = true;
		},
		...fields,
	};
	return ev;
}

class FakeClassList {
	private set = new Set<string>();
	add(...names: string[]) {
		for (const n of names) this.set.add(n);
	}
	remove(...names: string[]) {
		for (const n of names) this.set.delete(n);
	}
	contains(name: string) {
		return this.set.has(name);
	}
	toggle(name: string, force?: boolean) {
		if (force === undefined) force = !this.set.has(name);
		if (force) this.set.add(name);
		else this.set.delete(name);
		return force;
	}
	toString() {
		return [...this.set].join(" ");
	}
}

class FakeElement {
	tagName: string;
	attributes = new Map<string, string>();
	children: (FakeElement | FakeText)[] = [];
	parentElement: FakeElement | null = null;
	listeners = new Map<string, Listener[]>();
	classList = new FakeClassList();
	styleMap = new Map<string, string>();
	datasetObj: Record<string, string> = {};
	hidden = false;
	disabled = false;
	value = "";
	clientWidth = 800;
	clientHeight = 600;
	scrollTop = 0;
	focusedTarget?: { current: FakeElement | null };

	constructor(tag: string) {
		this.tagName = tag.toUpperCase();
	}
	get style() {
		return {
			setProperty: (k: string, v: string) => this.styleMap.set(k, v),
			getPropertyValue: (k: string) => this.styleMap.get(k) ?? "",
		};
	}
	get dataset() {
		return this.datasetObj;
	}
	get id() {
		return this.attributes.get("id") ?? "";
	}
	set id(v: string) {
		this.attributes.set("id", v);
	}
	setAttribute(name: string, value: string) {
		this.attributes.set(name, value);
		if (name === "class") {
			this.classList = new FakeClassList();
			for (const part of value.split(/\s+/u).filter(Boolean)) this.classList.add(part);
		}
		if (name.startsWith("data-")) {
			const prop = name.slice(5).replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase());
			this.datasetObj[prop] = value;
		}
	}
	getAttribute(name: string) {
		if (name.startsWith("data-")) {
			const prop = name.slice(5).replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase());
			return prop in this.datasetObj ? this.datasetObj[prop] : (this.attributes.get(name) ?? null);
		}
		return this.attributes.get(name) ?? null;
	}
	removeAttribute(name: string) {
		this.attributes.delete(name);
		if (name.startsWith("data-")) {
			const prop = name.slice(5).replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase());
			delete this.datasetObj[prop];
		}
	}
	toggleAttribute(name: string, force?: boolean) {
		const present = this.getAttribute(name) !== null;
		const next = force ?? !present;
		if (next) this.setAttribute(name, "");
		else this.removeAttribute(name);
		return next;
	}
	append(...nodes: (FakeElement | FakeText | string)[]) {
		for (const node of nodes) {
			if (typeof node === "string") {
				this.children.push(new FakeText(node));
			} else {
				if (node instanceof FakeElement) node.parentElement = this;
				this.children.push(node);
			}
		}
	}
	replaceChildren(...nodes: (FakeElement | FakeText | string)[]) {
		this.children = [];
		this.append(...nodes);
	}
	remove() {
		if (!this.parentElement) return;
		this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
		this.parentElement = null;
	}
	get firstChild(): FakeElement | FakeText | null {
		return this.children[0] ?? null;
	}
	get lastChild(): FakeElement | FakeText | null {
		return this.children.at(-1) ?? null;
	}
	get textContent(): string {
		return this.children.map((c) => c.textContent).join("");
	}
	set textContent(v: string) {
		this.children = [new FakeText(v)];
	}
	focus() {
		if (this.focusedTarget) this.focusedTarget.current = this;
	}
	select() {}
	getBoundingClientRect() {
		return { left: 0, top: 0, right: 200, bottom: 28, width: 200, height: 28 };
	}
	setPointerCapture() {}
	togglePopover() {}
	hidePopover() {}
	addEventListener(type: string, fn: Listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	removeEventListener(type: string, fn: Listener) {
		this.listeners.set(
			type,
			(this.listeners.get(type) ?? []).filter((f) => f !== fn),
		);
	}
	dispatchEvent(event: FakeEvent) {
		event.target ??= this;
		let cur: FakeElement | null = this;
		while (cur && !event.propagationStopped) {
			for (const fn of cur.listeners.get(event.type) ?? []) fn(event);
			cur = cur.parentElement;
		}
	}
	click() {
		if (!this.disabled) this.dispatchEvent(makeEvent("click"));
	}
	all(): FakeElement[] {
		return this.children.flatMap((c) => (c instanceof FakeElement ? [c, ...c.all()] : []));
	}
	matchesSelector(sel: string): boolean {
		const parts = sel.split(/(?=[.#[])/u).filter(Boolean);
		return parts.every((part) => this.matchesAtom(part));
	}
	matchesAtom(sel: string): boolean {
		if (sel.startsWith("#")) return this.id === sel.slice(1);
		if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
		const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(sel);
		if (attr)
			return attr[2] === undefined ? this.getAttribute(attr[1]) !== null : this.getAttribute(attr[1]) === attr[2];
		return false;
	}
	matches(selector: string) {
		return selector.split(/\s+/u).every((part) => this.matchesSelector(part));
	}
	closest(selector: string): FakeElement | null {
		let cur: FakeElement | null = this;
		while (cur) {
			if (cur.matchesSelector(selector)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}
	querySelector(selector: string): FakeElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
	querySelectorAll(selector: string): FakeElement[] {
		const parts = selector.trim().split(/\s+/u);
		return this.all().filter((node) => {
			if (parts.length === 1) return node.matchesSelector(parts[0]);
			const last = parts.at(-1);
			if (!last || !node.matchesSelector(last)) return false;
			let cur = node.parentElement;
			for (let i = parts.length - 2; i >= 0; i--) {
				while (cur && !cur.matchesSelector(parts[i])) cur = cur.parentElement;
				if (!cur) return false;
				cur = cur.parentElement;
			}
			return true;
		});
	}
}

function makeDom() {
	const focused = { current: null as FakeElement | null };
	const docEl = new FakeElement("html");
	const root = new FakeElement("div");
	root.id = "app";
	const el = (tag: string, id?: string, attrs: Record<string, string> = {}) => {
		const node = new FakeElement(tag);
		node.focusedTarget = focused;
		if (id) node.id = id;
		for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
		return node;
	};
	const explorerTabs = el("div", "explorer-tabs");
	for (const sec of ["files", "changes", "library", "contents"]) {
		const b = el("button", undefined, { class: "exp-tab", "data-section": sec });
		explorerTabs.append(b);
	}
	const explorer = el("aside", "explorer");
	explorer.append(explorerTabs);
	const sections: [string, FakeElement[]][] = [
		["files", [el("input", "tree-filter"), el("p", "tree-note"), el("div", "tree")]],
		[
			"changes",
			[el("button", "compare-pick"), el("input", "changes-filter"), el("p", "changes-note"), el("div", "changes-list")],
		],
		[
			"library",
			[
				el("input", "library-filter"),
				el("div", "scopes"),
				el("button", "b-sort"),
				el("p", "library-note"),
				el("div", "library-list"),
			],
		],
		["contents", [el("nav", "outline")]],
	];
	for (const [sec, children] of sections) {
		const part = el("section", undefined, { class: "explorer-part", "data-section": sec });
		part.append(...children);
		explorer.append(part);
	}
	root.append(
		el("header", "tabs"),
		explorer,
		el("div", "grip"),
		el("div", "scrim"),
		el("div", "tabsmenu"),
		el("div", "comparemenu"),
	);
	const docListeners = new Map<string, Listener[]>();
	const winListeners = new Map<string, Listener[]>();
	const document = {
		visibilityState: "visible",
		documentElement: docEl,
		get activeElement() {
			return focused.current;
		},
		createElement(tag: string) {
			const node = new FakeElement(tag);
			node.focusedTarget = focused;
			return node;
		},
		createElementNS(_ns: string, tag: string) {
			const node = new FakeElement(tag);
			node.focusedTarget = focused;
			return node;
		},
		querySelector(selector: string) {
			return root.matchesSelector(selector) ? root : root.querySelector(selector);
		},
		getElementById(id: string) {
			return root.id === id ? root : root.querySelector(`#${id}`);
		},
		addEventListener(type: string, fn: Listener) {
			docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
		},
		removeEventListener(type: string, fn: Listener) {
			docListeners.set(
				type,
				(docListeners.get(type) ?? []).filter((f) => f !== fn),
			);
		},
	};
	const window = {
		addEventListener(type: string, fn: Listener) {
			winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
		},
		removeEventListener(type: string, fn: Listener) {
			winListeners.set(
				type,
				(winListeners.get(type) ?? []).filter((f) => f !== fn),
			);
		},
		setTimeout,
	};
	class FakeResizeObserver {
		observe() {}
		disconnect() {}
	}
	return { document, window, root, ResizeObserver: FakeResizeObserver, focused };
}

test("HTML pages reference valid scripts and delete retired Library page files", () => {
	const webRoot = new URL("../../", import.meta.url);
	for (const retired of ["library.html", "app/library/page.ts", "styles/library.css"])
		assert.equal(existsSync(new URL(retired, webRoot)), false, `${retired} must be deleted`);
	for (const htmlFile of ["index.html", "project.html"]) {
		const html = readFileSync(new URL(htmlFile, webRoot), "utf8");
		assert.match(html, /styles\/explorer\.css/u, htmlFile);
		assert.match(html, /<header class="tabs" id="tabs"/u, htmlFile);
		assert.match(html, /<aside class="explorer" id="explorer"/u, htmlFile);
		for (const match of html.matchAll(/<script defer src="([^"]+)"><\/script>/gu)) {
			const tsPath = match[1].replace(/\.js$/u, ".ts");
			assert.equal(existsSync(new URL(tsPath, webRoot)), true, `${htmlFile}: missing ${tsPath}`);
		}
	}
});

test("tabs render kind, preview italic, dirty dot, close, All tabs menu, and commands", () => {
	const env = makeDom();
	const commands: { name: string; args: Record<string, unknown> }[] = [];
	const sent: unknown[] = [];
	const ctx = scripts(["app/host/native.ts", "app/ui/dom.ts", "app/ui/tabs.ts"], {
		...env,
		getComputedStyle: () => ({ getPropertyValue: () => "280px" }),
		reader: {},
	});
	const api = ctx.reader as ReaderNamespace;
	const host = api.createNativeHost((m) => sent.push(m));
	let toggled = 0;
	const tabs = ctx.reader.createTabs({
		host,
		hostCommand: async (name, args = {}) => {
			commands.push({ name, args });
			return {};
		},
		onToggleExplorer: () => toggled++,
	});

	const items: PaneTabPayload[] = [
		{ id: "t1", kind: "published", title: "Alpha", dirty: false, active: false, preview: true },
		{ id: "t2", kind: "scratchpad", title: "Draft", dirty: true, active: true, preview: false },
	];
	tabs.update(items, true);
	const rendered = env.root.querySelectorAll(".tab");
	assert.equal(rendered.length, 2);
	assert.equal(rendered[0].getAttribute("data-preview"), "true");
	assert.equal(rendered[0].getAttribute("aria-selected"), "false");
	assert.equal(rendered[1].getAttribute("data-dirty"), "true");
	assert.equal(rendered[1].getAttribute("aria-selected"), "true");

	rendered[0].click();
	rendered[0].dispatchEvent(makeEvent("dblclick"));
	rendered[0].dispatchEvent(makeEvent("auxclick", { button: 1 }));
	rendered[1].querySelector(".tab-close")?.click();
	env.root.querySelector("#b-new-tab")?.click();
	env.root.querySelector("#b-explorer")?.click();
	env.root.querySelector("#b-all-tabs")?.click();
	const menuItems = env.root.querySelectorAll("#tabsmenu .tab-menu-item");
	assert.equal(menuItems.length, 2);
	menuItems[0].click();

	assert.deepEqual(plain(commands), [
		{ name: "tabActivate", args: { id: "t1" } },
		{ name: "tabKeep", args: { id: "t1" } },
		{ name: "tabClose", args: { id: "t1" } },
		{ name: "tabClose", args: { id: "t2" } },
		{ name: "tabNew", args: {} },
		{ name: "tabActivate", args: { id: "t1" } },
	]);
	assert.equal(toggled, 1);
	tabs.syncExplorer(false, false);
	assert.equal(env.root.querySelector("#b-explorer")?.hidden, true);
	tabs.dispose();
	host.dispose();
});

test("explorer mirrors state without echo, handles project contents fallback, and refuses Repository standing", async () => {
	const env = makeDom();
	const sent: Record<string, unknown>[] = [];
	const commands: { name: string; args: Record<string, unknown> }[] = [];
	const toasts: string[] = [];
	const ctx = scripts(
		[
			"app/host/native.ts",
			"app/ui/dom.ts",
			"app/project/model.ts",
			"app/project/list.ts",
			"app/library/model.ts",
			"app/explorer/files.ts",
			"app/explorer/changes.ts",
			"app/explorer/library.ts",
			"app/explorer/explorer.ts",
		],
		{
			...env,
			getComputedStyle: () => ({ getPropertyValue: () => "280px" }),
			matchMedia: () => ({ matches: false }),
			reader: {},
		},
	);
	const api = ctx.reader as ReaderNamespace;
	const host = api.createNativeHost((m) => {
		sent.push(m as Record<string, unknown>);
		if (m.type === "projectTree") {
			if (m.path === "vendor")
				return {
					v: 7,
					type: "reply",
					id: m.id,
					ok: true,
					entries: [{ path: "vendor/a.js", kind: "file" }],
					truncated: false,
				};
			return {
				v: 7,
				type: "reply",
				id: m.id,
				ok: true,
				entries: [{ path: "vendor", kind: "dir", status: "ignored", lazy: true }],
				truncated: false,
			};
		}
		if (m.type === "query" && m.kind === "library") {
			const rows =
				m.scope === "repository"
					? [
							{
								ref: "repo:1",
								kind: "repository",
								path: "plans/v2.md",
								title: "V2",
								updatedAt: "2026-12-10T00:00:00Z",
								readAt: null,
							},
						]
					: m.scope === "drafts"
						? [{ ref: "draft:1", kind: "draft", title: "D", subtitle: "Draft", age: "2026-12-10T00:00:00Z" }]
						: [];
			return {
				v: 7,
				type: "reply",
				id: m.id,
				ok: true,
				rows,
				counts: { inbox: 0, kept: 0, drafts: 1, repository: 1, trash: 0 },
				shown: rows.length,
				total: rows.length,
				bounded: false,
				store: { label: "store" },
			};
		}
		return undefined;
	});

	const explorer = ctx.reader.createExplorer({
		host,
		app: env.root as unknown as HTMLElement,
		hasContents: false,
		toast: (t) => toasts.push(t),
		notice: () => {},
		hostCommand: async (name, args = {}) => {
			commands.push({ name, args });
			return {};
		},
	});

	host.receive({
		v: 7,
		type: "pane",
		tabs: [],
		root: { path: "/srv/repo", display: "/srv/repo", git: true },
		explorerAvailable: true,
	});
	await new Promise((r) => setTimeout(r, 20));
	const beforeRemote = sent.filter((m) => m.type === "explorer").length;
	assert.equal(beforeRemote, 0);

	// Receiving explorer state with section "contents" on project page shows "files" without echoing.
	host.receive({
		v: 7,
		type: "explorer",
		state: {
			open: true,
			width: 300,
			section: "contents",
			files: { filter: "", toggled: [], collapsed: [], loaded: ["vendor"] },
			changes: { compare: null, filter: "", toggled: [], collapsed: [] },
			library: { scope: "repository", sort: "updated", filter: "", selected: [] },
		},
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(sent.filter((m) => m.type === "explorer").length, 0, "inbound explorer state must not echo");
	assert.equal(explorer.state.section, "contents");
	assert.equal(env.root.querySelector('.exp-tab[data-section="files"]')?.getAttribute("aria-selected"), "true");
	assert.deepEqual(plain(explorer.state.files.loaded), ["vendor"]);

	// Switching to Library and clicking Repository row previews it; Cmd-K refuses on Repository.
	env.root.querySelector('.exp-tab[data-section="library"]')?.click();
	await new Promise((r) => setTimeout(r, 20));
	const repoRow = env.root.querySelector('.library-row[data-kind="repository"]');
	assert.ok(repoRow);
	repoRow.click();
	assert.deepEqual(plain(commands.at(-1)), { name: "explorerOpenLibrary", args: { ref: "repo:1", preview: true } });

	explorer.library.keepSelected();
	assert.equal(toasts.at(-1), "Repository documents are files. Move or delete them in the folder.");

	// Filter typing debounces 150ms before sending explorer mirror.
	const filterInput = env.root.querySelector("#library-filter");
	assert.ok(filterInput);
	const countBeforeFilter = sent.filter((m) => m.type === "explorer").length;
	filterInput.value = "v2";
	filterInput.dispatchEvent(makeEvent("input"));
	assert.equal(sent.filter((m) => m.type === "explorer").length, countBeforeFilter);
	await new Promise((r) => setTimeout(r, 175));
	assert.equal(sent.filter((m) => m.type === "explorer").length, countBeforeFilter + 1);

	explorer.dispose();
	host.dispose();
});

test("explorer changes recovers from pre-root setCompare and same-path git false-to-true transitions", async () => {
	const env = makeDom();
	const compareCalls: Record<string, unknown>[] = [];
	const ctx = scripts(
		[
			"app/host/native.ts",
			"app/ui/dom.ts",
			"app/project/model.ts",
			"app/project/list.ts",
			"app/library/model.ts",
			"app/explorer/files.ts",
			"app/explorer/changes.ts",
			"app/explorer/library.ts",
			"app/explorer/explorer.ts",
		],
		{
			...env,
			getComputedStyle: () => ({ getPropertyValue: () => "280px" }),
			matchMedia: () => ({ matches: false }),
			reader: {},
		},
	);
	const api = ctx.reader as ReaderNamespace;
	const host = api.createNativeHost((m) => {
		if (m.type === "projectTree") {
			return { v: 7, type: "reply", id: m.id, ok: true, entries: [], truncated: false };
		}
		if (m.type === "projectCompare") {
			compareCalls.push(m as Record<string, unknown>);
			return {
				v: 7,
				type: "reply",
				id: m.id,
				ok: true,
				resolved: { base: { kind: "head", label: "HEAD" }, head: { kind: "worktree", label: "Working tree" } },
				token: "tok-1",
				files: [
					{ path: "src/app.ts", status: "M", added: 3, removed: 1 },
					{ path: "README.md", status: "M", added: 1, removed: 0 },
				],
				truncated: false,
			};
		}
		if (m.type === "projectReviewed") {
			return { v: 7, type: "reply", id: m.id, ok: true, items: [] };
		}
		return undefined;
	});

	const explorer = ctx.reader.createExplorer({
		host,
		app: env.root as unknown as HTMLElement,
		hasContents: false,
		toast: () => {},
		notice: () => {},
		hostCommand: async () => ({}),
	});

	const changesNote = env.root.querySelector("#changes-note");
	assert.ok(changesNote);

	// 1. project envelope arrives before pane (root === null) and calls setCompare.
	explorer.changes.setCompare({ kind: "uncommitted" });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(compareCalls.length, 0, "must not query projectCompare before root metadata arrives");
	assert.equal(changesNote.hidden, true, "must not show non-git error while root is null");
	assert.equal(changesNote.textContent, "");

	// 2. pane arrives with git: true while storedSection is still "files".
	host.receive({
		v: 7,
		type: "pane",
		tabs: [
			{
				id: "c1",
				kind: "comparison",
				title: "Uncommitted",
				active: true,
				dirty: false,
				preview: false,
				compare: { kind: "uncommitted" },
			},
		],
		root: { path: "/srv/repo", display: "/srv/repo", git: true },
		explorerAvailable: true,
	});
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(compareCalls.length, 1, "pending comparison loads once root with git:true arrives");
	assert.deepEqual([...explorer.changes.changedPaths()].sort(), ["README.md", "src/app.ts"]);
	assert.equal(changesNote.hidden, true);

	// Clicking Changes tab keeps populated files without wedging.
	env.root.querySelector('.exp-tab[data-section="changes"]')?.click();
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual([...explorer.changes.changedPaths()].sort(), ["README.md", "src/app.ts"]);
	assert.equal(changesNote.hidden, true);

	// 3. Same-path git: true -> false clears files and shows non-git note.
	host.receive({
		v: 7,
		type: "pane",
		tabs: [],
		root: { path: "/srv/repo", display: "/srv/repo", git: false },
		explorerAvailable: true,
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual([...explorer.changes.changedPaths()], []);
	assert.equal(changesNote.hidden, false);
	assert.equal(changesNote.textContent, "This folder is not a git repository.");

	// 4. Same-path git: false -> true (startup prepareRoot transition) clears note and reloads changed files.
	host.receive({
		v: 7,
		type: "pane",
		tabs: [],
		root: { path: "/srv/repo", display: "/srv/repo", git: true },
		explorerAvailable: true,
	});
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(compareCalls.length, 2, "git false -> true transition reloads changed files");
	assert.deepEqual([...explorer.changes.changedPaths()].sort(), ["README.md", "src/app.ts"]);
	assert.equal(changesNote.hidden, true);

	explorer.dispose();
	host.dispose();
});
