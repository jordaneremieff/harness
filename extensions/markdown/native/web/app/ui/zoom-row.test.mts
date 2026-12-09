import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { scripts } from "../../test/load.mts";

// Enough of the DOM for the zoom row: elements with attributes, children, text and clicks.
class FakeText {
	data: string;
	constructor(data: string) {
		this.data = data;
	}
	get textContent() {
		return this.data;
	}
}
const focused: { element: FakeElement | null } = { element: null };
class FakeElement {
	attributes = new Map<string, string>();
	children: (FakeElement | FakeText)[] = [];
	listeners = new Map<string, (() => void)[]>();
	disabled = false;
	tag: string;
	constructor(tag: string) {
		this.tag = tag;
	}
	setAttribute(name: string, value: string) {
		this.attributes.set(name, value);
	}
	getAttribute(name: string) {
		return this.attributes.get(name) ?? null;
	}
	append(...nodes: (FakeElement | FakeText | string)[]) {
		for (const node of nodes) this.children.push(typeof node === "string" ? new FakeText(node) : node);
	}
	get firstChild(): FakeElement | FakeText | null {
		return this.children[0] ?? null;
	}
	get lastChild(): FakeElement | FakeText | null {
		return this.children.at(-1) ?? null;
	}
	get textContent(): string {
		return this.children.map((child) => child.textContent).join("");
	}
	set textContent(value: string) {
		this.children = [new FakeText(value)];
	}
	focus() {
		focused.element = this;
	}
	addEventListener(type: string, run: () => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), run]);
	}
	click() {
		if (!this.disabled) for (const run of this.listeners.get("click") ?? []) run();
	}
	all(): FakeElement[] {
		return this.children.flatMap((child) => (child instanceof FakeElement ? [child, ...child.all()] : []));
	}
	querySelector(selector: string) {
		const role = /^\[data-role="([^"]+)"\]$/u.exec(selector)?.[1];
		assert.ok(role, `unsupported selector ${selector}`);
		return this.all().find((node) => node.getAttribute("data-role") === role) ?? null;
	}
}

function dom() {
	const document = {
		get activeElement() {
			return focused.element;
		},
		createElement: (tag: string) => new FakeElement(tag),
		createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
	};
	return scripts(["app/ui/dom.ts"], { document, Text: FakeText, reader: {} }).reader.uiDOM;
}

test("the zoom row shows the host's level and asks the host for one step", () => {
	const ui = dom(),
		steps: number[] = [];
	const row = ui.zoomRow({ level: 1.5, canIn: true, canOut: false }, (step) =>
		steps.push(step),
	) as unknown as FakeElement;
	const part = (role: string) => {
		const node = row.querySelector(`[data-role="${role}"]`);
		assert.ok(node, role);
		return node;
	};
	const smaller = part("zoom-out"),
		level = part("zoom-level"),
		bigger = part("zoom-in");
	assert.equal(level.tag, "button");
	assert.equal(level.textContent, "150%");
	assert.equal(smaller.getAttribute("title"), "Smaller Text (⌘−)");
	assert.equal(level.getAttribute("title"), "Default Text Size (⌘0)");
	assert.equal(bigger.getAttribute("title"), "Bigger Text (⌘=)");
	assert.equal(smaller.disabled, true);
	assert.equal(bigger.disabled, false);
	smaller.click();
	bigger.click();
	level.click();
	assert.deepEqual(steps, [1, 0], "a disabled control asks for nothing");

	// A new state from the host changes the row in place.
	ui.showZoom(row as unknown as ParentNode, { level: 3, canIn: false, canOut: true });
	assert.equal(level.textContent, "300%");
	assert.equal(smaller.disabled, false);
	assert.equal(bigger.disabled, true);
	ui.showZoom(row as unknown as ParentNode, { level: 0.75, canIn: true, canOut: true });
	assert.equal(level.textContent, "75%");

	// The button that reaches the end of the range hands the focus to the other one.
	bigger.focus();
	ui.showZoom(row as unknown as ParentNode, { level: 5, canIn: false, canOut: true });
	assert.equal(bigger.disabled, true);
	assert.equal(focused.element, smaller);
	ui.showZoom(row as unknown as ParentNode, { level: 0.25, canIn: true, canOut: false });
	assert.equal(focused.element, bigger);
});

test("both pages put the zoom row in their text and appearance panel and send the zoom command", () => {
	for (const file of ["../ui/views.ts", "../project/page.ts"]) {
		const source = readFileSync(new URL(file, import.meta.url), "utf8");
		assert.match(source, /uiDOM\.zoomRow\(zoom, \(step\) => void (ctx\.)?hostCommand\("zoom", \{ step \}\)\)/u, file);
		assert.match(source, /uiDOM\.showZoom\(/u, file);
	}
});

test("no page style or script keeps a text size of its own", () => {
	// Spelt in parts so that a search of the page source for these names finds only live uses.
	const retired = new RegExp(
		[`-${"-"}zoom`, `text${"Size"}`, ...["In", "Out", "Reset"].map((s) => `zoom${s}`)].join("|"),
		"u",
	);
	const root = new URL("../../", import.meta.url);
	const files = (dir: string): string[] =>
		readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? files(`${dir}${entry.name}/`) : [`${dir}${entry.name}`],
		);
	for (const file of [...files("styles/"), ...files("app/")].filter((name) => !name.endsWith(".test.mts"))) {
		const text = readFileSync(new URL(file, root), "utf8");
		assert.doesNotMatch(text, retired, file);
		if (file.endsWith(".css")) assert.doesNotMatch(text, /@container\b/u, `${file} uses a container query`);
	}
});
