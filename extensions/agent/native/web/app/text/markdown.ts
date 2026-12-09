/**
 * A Markdown subset for agent answers and thread posts, parsed into a tree of elements and text:
 * paragraphs, headings, lists, quotes, fenced code, tables, rules, and inline code, emphasis,
 * strikethrough and links. Source text only ever becomes text leaves, so whoever renders the tree
 * builds no markup from it. A link keeps its address as an attribute and is never followed.
 */

export interface MdElement {
	readonly tag: string;
	readonly attrs: Record<string, string>;
	readonly children: MdNode[];
}
export type MdNode = string | MdElement;

/** An element of the tree: the `el` of the page, without a document. */
function el(tag: string, text?: string, cls?: string): MdElement {
	return { tag, attrs: cls ? { class: cls } : {}, children: text === undefined ? [] : [text] };
}
const append = (parent: MdElement, ...nodes: MdNode[]) => parent.children.push(...nodes);

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/u;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/u;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/u;
const QUOTE = /^ {0,3}>\s?/u;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/u;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/u;

/** The block elements of Markdown text. */
export function parseMarkdown(text: string): MdNode[] {
	const root = el("div");
	blocks(root, text.replace(/\r\n?/gu, "\n").split("\n"));
	return root.children;
}

const indentOf = (line: string) => (/^\s*/u.exec(line)?.[0] ?? "").replace(/\t/gu, "    ").length;

function startsBlock(line: string, next: string | undefined): boolean {
	return (
		FENCE.test(line) ||
		HEADING.test(line) ||
		RULE.test(line) ||
		QUOTE.test(line) ||
		ITEM.test(line) ||
		(line.includes("|") && next !== undefined && TABLE_RULE.test(next) && next.includes("-"))
	);
}

function blocks(parent: MdElement, lines: string[]): void {
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (!line.trim()) i++;
		else i = block(parent, lines, i, line);
	}
}

/** Render the block that starts at `start`; the answer is the index after it. */
function block(parent: MdElement, lines: string[], start: number, line: string): number {
	const fence = FENCE.exec(line);
	if (fence) return code(parent, lines, start, fence[1] ?? "```", fence[2] ?? "");
	const heading = HEADING.exec(line);
	if (heading) {
		const level = Math.min(6, (heading[1] ?? "#").length);
		append(parent, inline(el(`h${level}`), heading[2] ?? ""));
		return start + 1;
	}
	if (RULE.test(line)) {
		append(parent, el("hr"));
		return start + 1;
	}
	if (QUOTE.test(line)) {
		let end = start;
		while (end < lines.length && QUOTE.test(lines[end] ?? "")) end++;
		const quote = el("blockquote");
		blocks(
			quote,
			lines.slice(start, end).map((part) => part.replace(QUOTE, "")),
		);
		append(parent, quote);
		return end;
	}
	if (ITEM.test(line)) return list(parent, lines, start);
	const next = lines[start + 1];
	if (line.includes("|") && next !== undefined && TABLE_RULE.test(next) && next.includes("-"))
		return table(parent, lines, start);
	return paragraph(parent, lines, start);
}

function code(parent: MdElement, lines: string[], start: number, marker: string, language: string): number {
	const close = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`, "u");
	let end = start + 1;
	while (end < lines.length && !close.test(lines[end] ?? "")) end++;
	const pre = el("pre");
	const body = el("code", lines.slice(start + 1, end).join("\n"));
	if (language) body.attrs["data-language"] = language;
	append(pre, body);
	append(parent, pre);
	return Math.min(lines.length, end + 1);
}

function paragraph(parent: MdElement, lines: string[], start: number): number {
	let end = start + 1;
	while (end < lines.length) {
		const line = lines[end] ?? "";
		if (!line.trim() || startsBlock(line, lines[end + 1])) break;
		end++;
	}
	const text = lines
		.slice(start, end)
		.map((line) => line.trim())
		.join("\n");
	append(parent, inline(el("p"), text));
	return end;
}

/** How one line continues a list item: its text inside the item, or undefined when the item ends. */
function itemLine(
	lines: string[],
	i: number,
	base: number,
	content: number,
	last: string | undefined,
): string | undefined {
	const line = lines[i] ?? "";
	const indent = indentOf(line);
	if (!line.trim()) {
		// A blank line ends the item unless the next line is indented into it.
		const next = lines[i + 1] ?? "";
		return next.trim() && indentOf(next) >= content ? "" : undefined;
	}
	if (indent >= content) return line.slice(content);
	if (indent > base && ITEM.test(line)) return line.trimStart();
	const lazy = !ITEM.test(line) && !startsBlock(line, lines[i + 1]) && Boolean(last?.trim());
	return lazy ? line.trim() : undefined;
}

/** Collect one list item's lines into `body`; the answer is the index after them. */
function itemLines(lines: string[], start: number, base: number, content: number, body: string[]): number {
	let i = start;
	for (; i < lines.length; i++) {
		const text = itemLine(lines, i, base, content, body.at(-1));
		if (text === undefined) break;
		body.push(text);
	}
	return i;
}

/** The index of the next item of the same list after blank lines, or `at` when the list ends there. */
function nextItem(lines: string[], at: number, base: number): number {
	let i = at;
	while (i < lines.length && !(lines[i] ?? "").trim()) i++;
	const line = lines[i] ?? "";
	return i > at && ITEM.test(line) && indentOf(line) === base ? i : at;
}

/** The list item that starts at line `i`, with its content column, or undefined when the list ends there. */
function listItem(lines: string[], i: number, base: number, ordered: boolean) {
	const match = ITEM.exec(lines[i] ?? "");
	if (!match || indentOf(lines[i] ?? "") !== base || /\d/u.test(match[2] ?? "") !== ordered) return undefined;
	return { content: base + (match[2] ?? "").length + Math.max(1, (match[3] ?? " ").length), text: match[4] ?? "" };
}

/** One list: items at the first item's indent, each with its own nested blocks. */
function list(parent: MdElement, lines: string[], start: number): number {
	const first = ITEM.exec(lines[start] ?? "");
	const ordered = /\d/u.test(first?.[2] ?? "");
	const base = indentOf(lines[start] ?? "");
	const node = el(ordered ? "ol" : "ul");
	const number = Number.parseInt(first?.[2] ?? "1", 10);
	if (ordered && number !== 1) node.attrs.start = String(number);
	let i = start;
	for (let item = listItem(lines, i, base, ordered); item; item = listItem(lines, i, base, ordered)) {
		const body = [item.text];
		i = itemLines(lines, i + 1, base, item.content, body);
		const li = el("li");
		blocks(li, body);
		append(node, li);
		i = nextItem(lines, i, base);
	}
	append(parent, node);
	return i;
}

function cells(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
	return trimmed.split(/(?<!\\)\|/u).map((cell) => cell.trim().replace(/\\\|/gu, "|"));
}

function table(parent: MdElement, lines: string[], start: number): number {
	const head = cells(lines[start] ?? "");
	const align = cells(lines[start + 1] ?? "").map((cell) =>
		cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "",
	);
	const node = el("table");
	const headRow = el("tr");
	head.forEach((cell, index) => {
		const th = inline(el("th"), cell);
		if (align[index]) th.attrs.align = align[index] as string;
		append(headRow, th);
	});
	const thead = el("thead");
	append(thead, headRow);
	const tbody = el("tbody");
	let end = start + 2;
	while (end < lines.length && (lines[end] ?? "").includes("|") && (lines[end] ?? "").trim()) {
		const row = el("tr");
		cells(lines[end] ?? "").forEach((cell, index) => {
			const td = inline(el("td"), cell);
			if (align[index]) td.attrs.align = align[index] as string;
			append(row, td);
		});
		append(tbody, row);
		end++;
	}
	append(node, thead, tbody);
	const wrap = el("div", undefined, "md-table");
	append(wrap, node);
	append(parent, wrap);
	return end;
}

/** Code spans, escapes, links, strong, emphasis and strikethrough; `_` marks only at word edges. */
const INLINE =
	/(`+)([\s\S]*?[^`])\1(?!`)|\\([!-/:-@[-`{-~])|\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w])__(?=\S)([\s\S]*?\S)__(?!\w)|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(?<![\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)|~~(?=\S)([\s\S]*?\S)~~/gu;

/** The element of one inline match, by the group that matched. */
function inlineNode(match: RegExpMatchArray): MdNode {
	if (match[1] !== undefined) {
		const body = match[2] ?? "";
		return el("code", body.length > 2 && body.startsWith(" ") && body.endsWith(" ") ? body.slice(1, -1) : body);
	}
	if (match[3] !== undefined) return match[3];
	if (match[4] !== undefined) {
		const link = inline(el("span", undefined, "md-link"), match[4]);
		link.attrs.title = match[5] ?? "";
		return link;
	}
	const strong = match[6] ?? match[7];
	if (strong !== undefined) return inline(el("strong"), strong);
	const em = match[8] ?? match[9];
	if (em !== undefined) return inline(el("em"), em);
	return inline(el("del"), match[10] ?? "");
}

function inline(node: MdElement, text: string): MdElement {
	let at = 0;
	for (const match of text.matchAll(INLINE)) {
		const index = match.index ?? 0;
		if (index > at) append(node, text.slice(at, index));
		at = index + match[0].length;
		append(node, inlineNode(match));
	}
	if (at < text.length) append(node, text.slice(at));
	return node;
}
