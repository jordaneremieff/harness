import assert from "node:assert/strict";
import { test } from "node:test";
import { scripts } from "../../test/load.mts";
import { plain } from "../../test/load.mts";

const api = () =>
	scripts([
		"app/host/native.ts",
		"app/core/exact.ts",
		"app/core/source-model.ts",
		"app/ui/highlight.ts",
		"app/editor/source-editor.ts",
	]).reader as ReaderNamespace & {
		sourceLayout: ReaderCoreAPI["sourceLayout"];
	};
const text = (tokens: { text: string; kind: string }[]) => tokens.map((t) => t.text).join("");

test("chunk starts follow blank lines and fences, and the chunks keep the exact text", () => {
	const { sourceLayout } = api();
	const source = "# Title\n\npara *a*\nline\n\n```js\nconst a = 1\n```\n\nafter `x`\n";
	const at = (needle: string) => source.indexOf(needle);
	const points = sourceLayout.boundaries(source);
	const kinds = new Map(points.map((p) => [p.start, p.code]));
	assert.equal(points[0].start, 0);
	assert.equal(kinds.get(at("para")), false, "the paragraph after a blank line starts a chunk");
	assert.equal(kinds.get(at("```js")), false, "the opening fence starts a prose chunk");
	assert.equal(kinds.get(at("const a")), true, "the body of the fence is code");
	assert.equal(kinds.get(at("after")), false, "the text after the closing fence is prose");
	const whole = points.map((p, i) =>
		text(sourceLayout.tokenize(source.slice(p.start, points[i + 1]?.start ?? source.length), p.code)),
	);
	assert.equal(whole.join(""), source, "the tokens keep every character");
	assert.deepEqual(
		plain(points.map((p) => p.start)),
		[...points.map((p) => p.start)].sort((a, b) => a - b),
	);
	const code = sourceLayout.tokenize("```js\nconst a = 1\n```", false);
	assert.equal(text(code), "```js\nconst a = 1\n```", "the tokens keep the exact text");
	assert.equal(
		code
			.filter((t) => t.kind === "fence" || t.kind === "fence-lang")
			.map((t) => t.text)
			.join(""),
		"```js\n```",
		"both fence lines are marks",
	);
	assert.equal(
		code
			.filter((t) => t.kind.split(" ")[0] === "code-block")
			.map((t) => t.text)
			.join(""),
		"const a = 1\n",
		"the body is a code block, not inline code",
	);
	const inline = sourceLayout.tokenize("A `span` here.\n", false);
	assert.equal(
		inline
			.filter((t) => t.kind === "code")
			.map((t) => t.text)
			.join("|"),
		"span",
		"an inline span keeps the inline code kind",
	);
	assert.ok(
		code.some((t) => t.kind.includes("syn-")),
		"the labelled language colours tokens inside the fence",
	);
	// No kind may change glyph advances: every kind is a colour class of the stylesheet.
	const doc = sourceLayout.tokenize(
		"---\ntitle: x\n---\n\n# Head\n\n> quote\n\n- item\n\n| a | b |\n|---|---|\n",
		false,
		true,
	);
	const docKinds = new Set(doc.map((t) => t.kind));
	for (const kind of ["fence", "heading", "quote", "marker", "mark"]) assert.ok(docKinds.has(kind), `kind ${kind}`);
	assert.equal(text(doc).length, 63);
});

test("a long stretch between starts splits at line starts, inside or outside a fence", () => {
	const { sourceLayout } = api();
	const lines = Array.from({ length: 900 }, (_, i) => `line ${i} of a long paragraph`).join("\n");
	const points = sourceLayout.boundaries(lines);
	assert.ok(points.length > 1, "the stretch is split");
	for (const p of points) assert.ok(p.start === 0 || lines[p.start - 1] === "\n", "a chunk starts at a line");
	assert.ok(
		points.every((p) => !p.code),
		"prose stays prose",
	);
	const code = ["```txt", lines, "```"].join("\n");
	const inside = sourceLayout.boundaries(code);
	assert.ok(inside.length > 2, "the fence body is split too");
	assert.ok(
		inside.slice(1).every((p) => p.code),
		"each split inside the fence is code",
	);
	assert.equal(inside[1].start, "```txt\n".length, "the body starts after the opening fence");
});

test("a grapheme with a surrogate pair and a combining mark stays one character of one token", () => {
	const { sourceLayout } = api();
	const source = "a 😀e\u0301 **b**";
	const tokens = sourceLayout.tokenize(source, false);
	assert.equal(text(tokens), source);
	assert.ok(tokens.some((t) => t.kind === "bold" && t.text === "b"));
	assert.equal(api().exact.diff("a😀", "a😀x").start, 3, "a diff never splits a surrogate pair");
});

test("a chunk that starts inside a fenced block colours by the block's language", () => {
	const { sourceLayout } = api();
	const tokensOf = (source: string) => {
		const points = sourceLayout.boundaries(source);
		return points.flatMap((p, i) =>
			sourceLayout.tokenize(
				source.slice(p.start, points[i + 1]?.start ?? source.length),
				p.code,
				p.start === 0,
				p.lang,
			),
		);
	};
	const coloured = (source: string, word: string) =>
		tokensOf(source).some((t) => t.text.includes(word) && t.kind.includes("syn-"));
	// A labelled fence after a blank line, and a blank line inside the block.
	const labelled = "Intro.\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\nAfter.\n";
	assert.equal(text(tokensOf(labelled)), labelled, "the tokens keep the exact text");
	assert.ok(coloured(labelled, "const"), "the first line of the body has the language colours");
	const keywords = tokensOf(labelled).filter((t) => t.text === "const");
	assert.equal(keywords.length, 2);
	assert.ok(
		keywords.every((t) => t.kind.includes("syn-")),
		"the body after a blank line keeps the language colours",
	);
	assert.ok(
		tokensOf(labelled).some((t) => t.text === "js" && t.kind === "fence-lang"),
		"the language word of the fence is distinct",
	);
	// An unlabelled block takes the language that Read detects for it.
	const unlabelled = 'Intro.\n\n```\n{"name": "reader", "count": 2}\n```\n';
	assert.ok(coloured(unlabelled, "2") || coloured(unlabelled, '"name"'), "detection colours an unlabelled block");
});
