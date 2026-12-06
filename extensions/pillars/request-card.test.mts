import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	CustomMessageComponent,
	initTheme,
	type EntryRenderOptions,
	type ExtensionAPI,
	type MessageRenderOptions,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { COMMAND_HELP, judgmentPrompt, type JudgmentRequest } from "./commands.ts";
import pillarsExtension from "./index.ts";
import {
	JUDGMENT_REQUEST_MESSAGE,
	renderJudgmentRequestMessage,
	renderViewEntry,
	VIEW_ENTRY,
	type ViewEntryData,
} from "./request-card.ts";

initTheme();

const theme = {
	fg: (_color: string, value: string) => value,
	bg: (_color: string, value: string) => value,
	bold: (value: string) => value,
	getBgAnsi: () => "",
} as unknown as Theme;

function options(expanded: boolean, key = "ctrl+o"): MessageRenderOptions {
	return {
		expanded,
		outputPad: 1,
		keyText: () => key,
		keyHint: (_binding: string, description: string) => `${key} ${description}`,
	} as unknown as MessageRenderOptions;
}

function render(request: JudgmentRequest, expanded = false, key = "ctrl+o", width = 80): string[] {
	const message = {
		role: "custom" as const,
		customType: JUDGMENT_REQUEST_MESSAGE,
		display: true,
		timestamp: 0,
		content: judgmentPrompt(request),
		details: request,
	};
	const component = renderJudgmentRequestMessage(message, options(expanded, key), theme);
	assert.ok(component);
	return component.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
}

function view(data: ViewEntryData, width = 80, raw = false): readonly string[] {
	const component = renderViewEntry(
		{ type: "custom", customType: VIEW_ENTRY, data, id: "e", parentId: null, timestamp: "" },
		{ expanded: false } as EntryRenderOptions,
		theme,
	);
	assert.ok(component);
	const rows = component.render(width);
	return raw ? rows : rows.map((line) => stripVTControlCharacters(line).trimEnd());
}

test("the ordinary entry registers the request and view renderers for the types it sends", () => {
	const renderers = new Map<string, unknown>();
	const entries = new Map<string, unknown>();
	pillarsExtension({
		registerTool() {},
		registerCommand() {},
		registerEntryRenderer: (type: string, renderer: unknown) => entries.set(type, renderer),
		registerMessageRenderer: (type: string, renderer: unknown) => renderers.set(type, renderer),
		events: { emit() {}, on: () => () => {} },
		on: () => () => {},
		getAllTools: () => [],
	} as unknown as ExtensionAPI);
	assert.deepEqual([...renderers], [[JUDGMENT_REQUEST_MESSAGE, renderJudgmentRequestMessage]]);
	assert.equal(entries.get(VIEW_ENTRY), renderViewEntry);
});

test("Pi renders the requested hint as a message and keeps instructions behind disclosure", () => {
	const request = { action: "review", hint: "Actual operator words." } as const;
	const stored = {
		role: "custom" as const,
		customType: JUDGMENT_REQUEST_MESSAGE,
		display: true,
		timestamp: 0,
		content: judgmentPrompt(request),
		details: request,
	};
	const card = new CustomMessageComponent(stored, renderJudgmentRequestMessage);
	const collapsed = stripVTControlCharacters(card.render(100).join("\n"));
	assert.match(collapsed, /\[pillars\] Guidance review requested/);
	assert.match(collapsed, /Actual operator words\./);
	assert.doesNotMatch(collapsed, /extension-provided task scaffolding|more lines/);
	card.setExpanded(true);
	assert.match(stripVTControlCharacters(card.render(100).join("\n")), /extension-provided task scaffolding/);
});

test("a request without details gets its title from the message type, not its instructions", () => {
	const message = {
		role: "custom" as const,
		customType: JUDGMENT_REQUEST_MESSAGE,
		display: true,
		timestamp: 0,
		content: judgmentPrompt({ action: "derive", hint: "Hidden subject" }),
	};
	const card = new CustomMessageComponent(message, renderJudgmentRequestMessage);
	const collapsed = stripVTControlCharacters(card.render(100).join("\n"));
	assert.match(collapsed, /\[pillars\] Judgment requested/);
	assert.doesNotMatch(collapsed, /Alignment check|Candidate derivation|\/pillars |Hidden subject/);
	card.setExpanded(true);
	assert.match(stripVTControlCharacters(card.render(100).join("\n")), /Hidden subject/);
});

test("each request card identifies its action", () => {
	for (const [action, title] of [
		["check", "Alignment check requested"],
		["derive", "Candidate derivation requested"],
		["review", "Guidance review requested"],
	] as const) {
		const lines = render({ action, hint: "" }).map((line) => line.trim());
		assert.ok(lines.includes(`[pillars] ${title}`));
		assert.ok(lines.includes(`/pillars ${action}`));
	}
});

test("a collapsed request without a hint offers disclosure without a false line count", () => {
	const withoutHint = render({ action: "check", hint: "" }, false, "").join("\n");
	assert.match(withoutHint, /click to expand/u);
	assert.doesNotMatch(withoutHint, /Infer the subject|Operator hint|more lines/);
});

test("a long hint previews only three visual lines", () => {
	const hint = `Check ${"the message label convention ".repeat(8)}END`;
	const lines = render({ action: "check", hint }, false, "ctrl+o", 40);
	const first = lines.findIndex((line) => line.trimStart().startsWith("Check the"));
	assert.ok(first !== -1);
	assert.equal(lines.findIndex((line) => line.includes("to expand")) - first, 3);
	assert.doesNotMatch(lines.join("\n"), /END/u);
});

test("a command output entry shows the Markdown without disclosure", () => {
	const shown = view({ text: COMMAND_HELP, title: "Commands" }).join("\n");
	assert.match(shown, /\[pillars\] Commands/u);
	assert.match(shown, /\/pillars check \[hint\]/u);
	assert.doesNotMatch(shown, /to expand/u);
	assert.match(view({ text: "Body", title: "Source", subject: "governance" }).join("\n"), /Source · governance/u);
	assert.match(view({ text: "Body", title: "Source unavailable", facts: ["not_found"] }).join("\n"), /not_found/u);
});

test("a long header fits the terminal width and marks the clipped text", () => {
	const narrow = view({ text: "Body", title: "Source", subject: "a-very-long-resource-name-for-the-corpus" }, 30);
	assert.match(narrow.join("\n"), /\[pillars\] Source · .+…/u);
	assert.ok(narrow.every((row) => visibleWidth(row) <= 30));
});

test("terminal control sequences in the hint and the entry never reach the card", () => {
	const request = { action: "check", hint: "focus \x1b[31mred\x1b[0m \x1b]0;title\x07 here" } as const;
	for (const expanded of [false, true]) {
		const component = renderJudgmentRequestMessage(
			{
				role: "custom",
				customType: JUDGMENT_REQUEST_MESSAGE,
				display: true,
				timestamp: 0,
				content: judgmentPrompt(request),
				details: request,
			},
			options(expanded),
			theme,
		);
		assert.ok(component);
		assert.doesNotMatch(component.render(80).join("\n"), /\x1b|\x07/u);
	}
	assert.match(render(request)[4] ?? "", /^ focus red\s+here$/u);
	assert.doesNotMatch(
		view({ text: "a \x1b[2J b", title: "Source \x1b]0;x\x07", subject: "gov\x1b[31m" }, 80, true).join("\n"),
		/\x1b(?:\[2J|\]0;|\[31m)|\x07/u,
	);
});

test("the disclosure hint uses the key hint from Pi", () => {
	const request = { action: "check", hint: "focus" } as const;
	const component = renderJudgmentRequestMessage(
		{
			role: "custom",
			customType: JUDGMENT_REQUEST_MESSAGE,
			display: true,
			timestamp: 0,
			content: judgmentPrompt(request),
			details: request,
		},
		{
			...options(false),
			keyHint: (_binding: string, description: string) => `ctrl+p ${description}`,
		},
		theme,
	);
	assert.ok(component);
	assert.match(component.render(80).join("\n"), /ctrl\+p to expand/u);
});

test("display text keeps tabs and removes control sequences", () => {
	const text = view({ text: "col\tvalue \x1b[31mred\x1b[0m \u202ebidi", title: "Commands" }).join("\n");
	assert.match(text, /col\s+value red bidi/u, "the tab stays whitespace; Pi's Markdown draws it as spaces");
	assert.doesNotMatch(text, /\\t|\\u|\u202e/u);
});

test("a left click anywhere on the card toggles it, as on Pi's cards, and Pi's global expansion resets the choice", () => {
	const stored = {
		role: "custom" as const,
		customType: JUDGMENT_REQUEST_MESSAGE,
		display: true,
		timestamp: 0,
		content: judgmentPrompt({ action: "check", hint: "focus" }),
		details: { action: "check", hint: "focus" },
	};
	const card = (expanded: boolean) => {
		const component = renderJudgmentRequestMessage(stored, options(expanded), theme);
		assert.ok(component);
		return component;
	};
	const at = (component: { handleMouse?(event: never): unknown }, y: number, patch: Record<string, unknown> = {}) =>
		component.handleMouse?.({
			type: "click",
			button: "left",
			x: 2,
			y,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
			...patch,
		} as never) as { handled?: boolean } | undefined;
	const text = (component: { render(width: number): readonly string[] }) =>
		component
			.render(80)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
	const collapsed = card(false);
	const body = collapsed
		.render(80)
		.findIndex((line, index) => index > 2 && stripVTControlCharacters(line).trim() !== "");
	assert.match(text(collapsed), /to expand\)/u);
	assert.equal(at(collapsed, 0), undefined, "a click on the padding row passes through");
	assert.equal(at(collapsed, body, { button: "right" }), undefined, "a right click passes through");
	assert.equal(
		at(collapsed, body, { type: "press" }),
		undefined,
		"a press or a drag passes through, so text selection works",
	);
	assert.equal(at(collapsed, body)?.handled, true, "a click on the body toggles, as Pi's MouseRegion does");
	assert.doesNotMatch(text(collapsed), /to expand\)/u);
	assert.equal(
		at(collapsed, 1, { shift: true })?.handled,
		true,
		"a modified click on the header toggles too; Pi does not filter modifiers",
	);
	assert.match(text(collapsed), /to expand\)/u);
	assert.equal(
		at(collapsed, body, { clickCount: 2 })?.handled,
		true,
		"each click of a multi-click toggles; Pi does not filter the click count",
	);
	assert.doesNotMatch(
		text(card(false)),
		/to expand\)/u,
		"a rebuild over the same stored message keeps the local choice",
	);
	assert.doesNotMatch(text(card(true)), /to expand\)/u);
	assert.match(text(card(false)), /to expand\)/u, "a change of Pi's global expansion discards the local choice");
});

test("the operator entry renders an export receipt without showing the exact machine JSON as prose", () => {
	const receipt = {
		code: "export_published_sync_failed",
		published: true,
		durability: "unconfirmed",
		message: "The export file exists, but durability is not confirmed.",
	} as const;
	const data = {
		title: "Access evidence export published without durability confirmation",
		text: JSON.stringify(receipt),
		receipt,
	};
	const shown = view(data, 100).join("\n");
	assert.match(shown, /The export file exists/);
	assert.match(shown, /Code: export_published_sync_failed/);
	assert.match(shown, /Published: Yes/);
	assert.match(shown, /Durability: Unconfirmed/);
	assert.doesNotMatch(shown, /\{"code"/);
});
