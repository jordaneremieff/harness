import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Computes the colours of the project page from its stylesheets and the shared palette, and checks
// that every text colour reads at 4.5:1 on every surface it sits on, tints included, in Latte and
// in the three dark flavours.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const palette = read("../../../../../../assets/themes/catppuccin.css"),
	tokens = read("../../styles/tokens.css"),
	project = read("../../styles/project.css");

type Values = Map<string, string>;
function blocks(css: string) {
	const out: { selector: string; values: Values }[] = [];
	for (const match of css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
		const values: Values = new Map();
		for (const declaration of match[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu))
			values.set(declaration[1], declaration[2].trim());
		out.push({ selector: match[1].trim(), values });
	}
	return out;
}
const paletteBlocks = blocks(palette);
function flavour(name: string): Values {
	const values: Values = new Map();
	const take = (test: (selector: string) => boolean) => {
		for (const block of paletteBlocks) if (test(block.selector)) for (const [k, v] of block.values) values.set(k, v);
	};
	take((s) => s === ":root" || s.includes('[data-ctp-dark="frappe"]'));
	if (name !== "frappe") take((s) => s.includes(`[data-ctp-dark="${name}"]`));
	take((s) => s.endsWith("[data-ctp-dark]"));
	return values;
}
const projectBlocks = blocks(project);
function scope(test: (selector: string) => boolean): Values {
	const values: Values = new Map();
	for (const block of projectBlocks) if (test(block.selector)) for (const [k, v] of block.values) values.set(k, v);
	return values;
}
const pageScope = scope((s) => s === "#app[data-project]"),
	codeScope = scope((s) => s === "#app[data-project]" || s.includes(":is(.code, .hunk-h)")),
	rowScope = scope(
		(s) => s === "#app[data-project]" || s.includes(":is(.code, .hunk-h)") || s.includes('.dl:is([data-kind="added"]'),
	),
	pickScope = scope(
		(s) =>
			s === "#app[data-project]" ||
			s.includes(":is(.code, .hunk-h)") ||
			s.includes('.dl:is([data-kind="added"]') ||
			s.includes("[data-comment-pick]"),
	);
const tokenValues: Values = new Map();
for (const block of blocks(tokens))
	for (const [k, v] of block.values) if (/^(var\(--ctp-[\w-]+\)|light-dark\(.+\))$/u.test(v)) tokenValues.set(k, v);

interface Context {
	palette: Values;
	page: Values;
	side: "latte" | "dark";
}
/** Splits the arguments of a function at its top-level commas. */
function args(text: string) {
	const out: string[] = [];
	let depth = 0,
		start = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "(") depth++;
		else if (text[i] === ")") depth--;
		else if (text[i] === "," && depth === 0) {
			out.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	out.push(text.slice(start).trim());
	return out;
}
/** The value of a custom property for one side, following var(), light-dark() and color-mix(). */
function resolve(name: string, ctx: Context, depth = 0): string {
	assert.ok(depth < 30, `cycle at ${name}`);
	const local = ctx.page.get(name) ?? tokenValues.get(name) ?? ctx.palette.get(name);
	assert.ok(local, `no value for ${name}`);
	return evaluate(local, ctx, depth);
}
function evaluate(value: string, ctx: Context, depth: number): string {
	const call = /^([\w-]+)\((.*)\)$/u.exec(value);
	if (call?.[1] === "var") return resolve(call[2], ctx, depth + 1);
	if (call?.[1] === "light-dark") return evaluate(args(call[2])[ctx.side === "latte" ? 0 : 1], ctx, depth + 1);
	if (call?.[1] === "color-mix") {
		const [space, first, second] = args(call[2]);
		assert.equal(space, "in srgb");
		const split = /^(.+) (\S+)$/u.exec(first) as RegExpExecArray;
		const weight = Number.parseFloat(evaluate(split[2], ctx, depth + 1)) / 100;
		return mixSrgb(evaluate(split[1], ctx, depth + 1), evaluate(second, ctx, depth + 1), weight);
	}
	assert.match(value, /^(#[0-9a-f]{6}|\d+%)$/u, `unsupported value ${value}`);
	return value;
}
const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const hex = (channels: number[]) => `#${channels.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
function mixSrgb(a: string, b: string, weight: number) {
	const x = rgb(a),
		y = rgb(b);
	return hex(x.map((c, i) => c * weight + y[i] * (1 - weight)));
}
function luminance(colour: string) {
	const [r, g, b] = rgb(colour).map((c) => {
		const s = c / 255;
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) {
	const [hi, lo] = [luminance(a), luminance(b)].sort((m, n) => n - m);
	return (hi + 0.05) / (lo + 0.05);
}

const SYNTAX = [...codeScope.keys()].filter((key) => key.startsWith("--syn-"));
const SIDES: [string, "latte" | "dark"][] = [
	["latte", "latte"],
	["frappe", "dark"],
	["macchiato", "dark"],
	["mocha", "dark"],
];
function each(check: (at: (scope: Values) => Context, name: string) => void) {
	for (const [name, side] of SIDES) {
		const palette = flavour(name);
		check((page) => ({ palette, page, side }), name);
	}
}
function audit(pairs: [string, string, Values][], at: (scope: Values) => Context, name: string, failures: string[]) {
	for (const [ink, surface, values] of pairs) {
		const ctx = at(values),
			ratio = contrast(resolve(ink, ctx), resolve(surface, ctx));
		if (ratio < 4.5) failures.push(`${name} ${ink} on ${surface}: ${ratio.toFixed(2)}`);
	}
}

test("the stylesheet maps the syntax colours to the palette's code roles and mixes tints in sRGB", () => {
	assert.equal(SYNTAX.length, 15);
	for (const key of SYNTAX) assert.match(codeScope.get(key) ?? "", /^var\(--ctp-[\w-]+\)$/u, key);
	assert.match(pageScope.get("--diff-add") ?? "", /color-mix\(in srgb, var\(--ok\)/u);
});

test("code and diff text read at 4.5:1 on the page and on every tint in every flavour, chosen lines included", () => {
	const failures: string[] = [];
	const plainInks = ["--ink", "--ink-3", ...SYNTAX],
		rowInks = ["--row-ink", "--row-ink-3", "--row-sign-add", "--row-sign-del", ...SYNTAX];
	const pairs: [string, string, Values][] = [];
	for (const ink of plainInks) pairs.push([ink, "--paper", codeScope]);
	for (const surface of ["--diff-add", "--diff-del", "--diff-add-word", "--diff-del-word"])
		for (const ink of rowInks) pairs.push([ink, surface, rowScope]);
	// A chosen line, changed or not, takes the inks of a changed row moved further to the neutral;
	// its changed words keep their own tint.
	for (const surface of ["--pick", "--pick-add", "--pick-del", "--diff-add-word", "--diff-del-word"])
		for (const ink of rowInks) pairs.push([ink, surface, pickScope]);
	each((at, name) => audit(pairs, at, name, failures));
	assert.deepEqual(failures, []);
});

test("status tiles, counts, paths and the gap row read at 4.5:1", () => {
	const failures: string[] = [];
	each((at, name) => {
		const ctx = at(pageScope),
			panel = resolve("--panel", ctx),
			tint = Number.parseFloat(resolve("--tile-tint", ctx)) / 100,
			mix = Number.parseFloat(resolve("--tint-ink", ctx)) / 100,
			end = resolve("--ink-end", ctx);
		for (const status of [
			"--ctp-green-text",
			"--accent-text",
			"--err",
			"--agent-text",
			"--ctp-peach-text",
			"--ink-3",
		]) {
			const colour = resolve(status, ctx),
				ratio = contrast(mixSrgb(colour, end, mix), mixSrgb(colour, panel, tint));
			if (ratio < 4.5) failures.push(`${name} ${status} tile: ${ratio.toFixed(2)}`);
		}
		// A chosen row is the accent at 14% over the panel; hover is its own surface.
		const chosen = mixSrgb(resolve("--accent", ctx), panel, 0.14),
			hover = resolve("--hover", ctx);
		for (const ink of ["--ink", "--heading", "--count-add", "--count-del", "--path-dim", "--changed-ink"])
			for (const [label, surface] of [
				["panel", panel],
				["chosen row", chosen],
				["hover", hover],
			]) {
				const ratio = contrast(resolve(ink, ctx), surface);
				if (ratio < 4.5) failures.push(`${name} ${ink} on ${label}: ${ratio.toFixed(2)}`);
			}
		audit(
			[
				["--accent-text", "--sunk", pageScope],
				["--accent-text", "--paper", pageScope],
			],
			at,
			name,
			failures,
		);
		audit([["--syn-meta", "--sunk", codeScope]], at, name, failures);
	});
	assert.deepEqual(failures, []);
});
