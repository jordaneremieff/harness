/**
 * Markdown as DOM nodes for agent answers and thread posts. Every text leaf of the parsed tree
 * becomes a text node and only the parser's own tags and attributes become elements, so the page
 * builds no markup from the source (its policy requires Trusted Types).
 */
import { parseMarkdown, type MdNode } from "./text/markdown.ts";

const ATTRIBUTES = new Set(["class", "title", "start", "data-language"]);

function node(value: MdNode): Node {
	if (typeof value === "string") return document.createTextNode(value);
	const element = document.createElement(value.tag);
	for (const [name, text] of Object.entries(value.attrs)) {
		if (name === "align") element.style.textAlign = text;
		else if (ATTRIBUTES.has(name)) element.setAttribute(name, text);
	}
	element.append(...value.children.map(node));
	return element;
}

/** Render Markdown text into one block element. */
export function markdown(text: string, cls = "md"): HTMLDivElement {
	const root = document.createElement("div");
	root.className = cls;
	root.append(...parseMarkdown(text).map(node));
	return root;
}
