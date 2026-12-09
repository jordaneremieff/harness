import { keyHint, keyText } from "@earendil-works/pi-coding-agent";
/** Host-injected keybinding hints, as Pi passes them to renderers. */
const cardKeys = { keyText, keyHint };
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { AgentConversationSummary } from "./dashboard-types.ts";
import { createAgentToolCards, type AgentCardContext } from "./tool-cards.ts";

initTheme("dark", false);
const theme = {
	fg: (_color: string, value: string) => value,
	bg: (_color: string, value: string) => value,
	getBgAnsi: () => "",
	bold: (value: string) => value,
} as unknown as Theme;
const screen = (component: { render(width: number): readonly string[] }, width = 240) =>
	component
		.render(width)
		.map((line) => stripVTControlCharacters(line).trimEnd())
		.join("\n");
const context = (overrides: Partial<AgentCardContext> = {}): AgentCardContext => ({
	...cardKeys,
	args: {},
	expanded: false,
	argsComplete: true,
	isError: false,
	...overrides,
});
const id = "12345678-1234-1234-1234-123456789abc";
const model = { provider: "provider", modelId: "model", thinkingLevel: "high" };
const row: AgentConversationSummary = {
	id,
	storageId: id,
	name: "Parser review",
	cwd: "/work",
	model,
	modifiedAt: 1,
	owner: "unknown",
	state: "idle",
	cost: 0,
	partial: false,
};
const details = { identity: id, conversationId: 1, submissionId: 405, deduped: false };
const receipt: AgentToolResult<unknown> = { content: [{ type: "text", text: JSON.stringify(details) }], details };
const hintCount = (value: string) => (value.match(/to expand|expand for full/gu) ?? []).length;

describe("human-readable agent targets", () => {
	it("uses observed names, model and provider on every targeted call, with full IDs expanded", () => {
		const cards = createAgentToolCards(() => [row]);
		for (const [name, card] of Object.entries(cards).filter(
			([name]) => name !== "agent_list" && name !== "agent_place" && name !== "agent_intent" && name !== "agent_work",
		)) {
			const args = {
				results: [{ sessionId: id, submissionId: 1 }],
				sessionId: id,
				name: "reload",
				message: "Task",
				action: "read",
			};
			const collapsed = screen(card.renderCall(args, theme, context({ executionStarted: true })));
			assert.match(collapsed, /Parser review/u, name);
			if (name !== "agent_collaborate") assert.match(collapsed, /provider\/model · high/u, name);
			assert.doesNotMatch(collapsed, new RegExp(id), name);
			assert.ok(screen(card.renderCall(args, theme, context({ ...cardKeys, expanded: true }))).includes(id), name);
		}
	});

	it("keeps declared work local and does not identify its dependency as the caller", () => {
		const card = createAgentToolCards(() => [row]).agent_work;
		const args = {
			action: "continue",
			request: "request-1",
			results: [{ sessionId: id, submissionId: 1 }],
			note: "Read the result",
		};
		const collapsed = screen(card.renderCall(args, theme, context({ executionStarted: true })));
		assert.match(collapsed, /^agent_work request request-1$/mu);
		assert.match(collapsed, /^continue · 1 result reference$/mu);
		assert.doesNotMatch(collapsed, /Parser review|provider\/model|high/u);
		assert.ok(!collapsed.includes(id), "a local work declaration does not target its dependency");
		const expanded = screen(card.renderCall(args, theme, context({ ...cardKeys, expanded: true })));
		assert.ok(expanded.includes(id));
		assert.match(expanded, /Read the result/u);
	});

	it("resolves handle targets and handle reuse on spawn", () => {
		const profile = {
			identity: id,
			handle: "@parser",
			role: "Review source",
			revision: "abc",
			hasExpertise: false,
			updatedAt: null,
		};
		const cards = createAgentToolCards(() => [{ ...row, profile }]);
		for (const name of ["agent_send", "agent_steer", "agent_status"]) {
			assert.match(
				screen(cards[name].renderCall({ sessionId: "@parser", message: "Task" }, theme, context())),
				/@parser\nprovider\/model · high/u,
			);
		}
		assert.match(
			screen(cards.agent_spawn.renderCall({ handle: "parser" }, theme, context())),
			/@parser\nprovider\/model · high/u,
		);
		assert.ok(
			screen(
				cards.agent_spawn.renderCall({ handle: "parser" }, theme, context({ ...cardKeys, expanded: true })),
			).includes(id),
		);
		assert.ok(
			screen(
				cards.agent_send.renderCall(
					{ sessionId: "@parser", message: "Task" },
					theme,
					context({ ...cardKeys, expanded: true }),
				),
			).includes(id),
		);
		assert.match(
			screen(
				cards.agent_send.renderResult(receipt, { ...cardKeys, expanded: false, isPartial: false }, theme, context()),
			),
			/Message admitted for @parser · submission 405/u,
		);
	});

	it("falls back to the full identity and retains unknown handles", () => {
		const cards = createAgentToolCards();
		assert.ok(
			screen(cards.agent_send.renderCall({ sessionId: id, message: "Task" }, theme, context())).includes(
				`agent_send ${id}`,
			),
		);
		assert.ok(screen(cards.agent_abort.renderCall({ sessionId: `${id}:7` }, theme, context())).includes(`${id}:7`));
		assert.match(
			screen(cards.agent_send.renderCall({ sessionId: "@unknown", message: "Task" }, theme, context())),
			/agent_send @unknown/u,
		);
		assert.ok(
			screen(
				cards.agent_send.renderCall(
					{ sessionId: id, message: "Task" },
					theme,
					context({ ...cardKeys, expanded: true }),
				),
			).includes(id),
		);
	});

	it("disambiguates repeated names only without distinct handles", () => {
		const other = { ...row, id: "87654321-1234-1234-1234-123456789abc" };
		const cards = createAgentToolCards(() => [row, other]);
		assert.ok(
			screen(cards.agent_status.renderCall({ sessionId: id }, theme, context())).includes(`Parser review [${id}]`),
		);
		assert.doesNotMatch(
			screen(createAgentToolCards(() => [row]).agent_status.renderCall({ sessionId: id }, theme, context())),
			/\[/u,
		);
		const differentModel = { ...other, model: { ...model, modelId: "other-model" } };
		assert.doesNotMatch(
			screen(
				createAgentToolCards(() => [row, differentModel]).agent_status.renderCall({ sessionId: id }, theme, context()),
			),
			/\[/u,
		);
	});

	it("shares hint ownership without execution flags and respects missing model facts", () => {
		const cards = createAgentToolCards(() => [{ ...row, model: undefined }]);
		const args = { sessionId: id, message: "Task\n".repeat(80) };
		const state = {};
		const ctx = context({ args, state });
		const callComponent = cards.agent_send.renderCall(args, theme, ctx);
		const resultComponent = cards.agent_send.renderResult(
			receipt,
			{ ...cardKeys, expanded: false, isPartial: false },
			theme,
			ctx,
		);
		const call = screen(callComponent);
		const output = screen(resultComponent);
		assert.match(call, /Parser review/u);
		assert.doesNotMatch(call, /unknown|unavailable/u);
		assert.equal(hintCount(call) + hintCount(output), 1);
		const off = createAgentToolCards(() => [{ ...row, model: { ...model, thinkingLevel: "off" } }]);
		assert.match(screen(off.agent_send.renderCall(args, theme, context())), /\nprovider\/model · off\n/u);
	});
});
