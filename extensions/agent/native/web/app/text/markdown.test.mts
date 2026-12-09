import assert from "node:assert/strict";
import { it } from "node:test";
import { parseMarkdown, type MdNode } from "./markdown.ts";

/** A compact form of the tree: `tag[attr=value](children)` and quoted text. */
function shape(nodes: readonly MdNode[]): string {
	return nodes
		.map((node) => {
			if (typeof node === "string") return JSON.stringify(node);
			const attrs = Object.entries(node.attrs)
				.map(([name, value]) => `[${name}=${value}]`)
				.join("");
			return `${node.tag}${attrs}(${shape(node.children)})`;
		})
		.join(" ");
}

it("parses headings, paragraphs with their line breaks, rules and quotes", () => {
	assert.equal(
		shape(parseMarkdown("## Fix summary\n\nFirst line\nsecond line\n\n---\n> Quoted **note**\n> more")),
		'h2("Fix summary") p("First line\\nsecond line") hr() blockquote(p("Quoted " strong("note") "\\nmore"))',
	);
});

it("parses nested and numbered lists with continuation lines", () => {
	assert.equal(
		shape(parseMarkdown("3. Keep the stack\n   per level.\n4. Reset it:\n   - ordered\n   - blank\n\n- next list")),
		'ol[start=3](li(p("Keep the stack\\nper level.")) li(p("Reset it:") ul(li(p("ordered")) li(p("blank"))))) ul(li(p("next list")))',
	);
});

it("keeps fenced code verbatim, including Markdown and markup inside it", () => {
	assert.equal(
		shape(parseMarkdown("```ts\nconst a = `**x**`;\n<b>not markup</b>\n```\nafter")),
		'pre(code[data-language=ts]("const a = `**x**`;\\n<b>not markup</b>")) p("after")',
	);
	assert.equal(shape(parseMarkdown("```\nunclosed")), 'pre(code("unclosed"))');
});

it("parses tables with alignment and inline cells", () => {
	assert.equal(
		shape(parseMarkdown("| File | Lines |\n| --- | ---: |\n| `a.ts` | 12 |\n| b \\| c | 3 |")),
		'div[class=md-table](table(thead(tr(th("File") th[align=right]("Lines"))) tbody(tr(td(code("a.ts")) td[align=right]("12")) tr(td("b | c") td[align=right]("3")))))',
	);
});

it("parses inline code, emphasis, strikethrough, escapes and links without touching word underscores", () => {
	assert.equal(
		shape(
			parseMarkdown(
				"Use `x * y`, **bold**, *new*, _it_, ~~old~~, \\*star\\*, snake_case_name and [the issue](https://example.com/1).",
			),
		),
		'p("Use " code("x * y") ", " strong("bold") ", " em("new") ", " em("it") ", " del("old") ", " "*" "star" "*" ", snake_case_name and " span[class=md-link][title=https://example.com/1]("the issue") ".")',
	);
	assert.equal(shape(parseMarkdown("a * b * c")), 'p("a * b * c")');
});

it("leaves markup in the source as text", () => {
	assert.equal(shape(parseMarkdown('<img src=x onerror="alert(1)">')), 'p("<img src=x onerror=\\"alert(1)\\">")');
});
