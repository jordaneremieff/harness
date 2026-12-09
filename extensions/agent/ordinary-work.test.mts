import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	initTheme,
	ToolExecutionComponent,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
	ORDINARY_COMPLETE_ANSWER,
	ORDINARY_COMPLETE_ANSWER_TYPE,
	ORDINARY_CONTINUE_TEXT,
	ORDINARY_NOTE_CHARS,
	ORDINARY_TEXT_ANSWER,
	ORDINARY_TEXT_REFUSED,
	ORDINARY_YIELD_TOOL,
	OrdinaryWorkOutputSchema,
	OrdinaryWorkParams,
	registerOrdinaryWork,
	type OrdinaryWorkOptions,
} from "./ordinary-work.ts";
import { matchesSchema } from "./schema-check.ts";
import { ordinaryWorkCard } from "./tool-cards.ts";

/** An object whose every member except the named ones throws, so a test shows what the code does not use. */
function only<T extends object>(members: T, name: string): T {
	return new Proxy(members, {
		get: (target, key) => {
			if (key in target) return target[key as keyof T];
			throw new Error(`${name} must not use ${String(key)}`);
		},
	});
}

type Handler = (event: unknown, ctx: unknown) => unknown;

function fixture(mode = "tui", options: OrdinaryWorkOptions = {}) {
	let tool: ToolDefinition | undefined;
	const handlers = new Map<string, Handler>();
	const card = ordinaryWorkCard();
	const registration = {
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => {};
		},
	};
	registerOrdinaryWork(only(registration, "the registration") as unknown as ExtensionAPI, card, options);
	assert.ok(tool);
	const registered = tool;
	assert.equal(registered.renderShell, "self", "the note draws no tool box");
	let aborts = 0;
	const members: Record<string, unknown> = {
		mode,
		abort: () => {
			aborts++;
		},
	};
	if (options.endedQuestions) members.sessionManager = { getSessionId: () => "primary-session" };
	const context = only(members, "the tool") as unknown as ExtensionContext;
	return {
		tool: registered,
		aborts: () => aborts,
		run: (input: unknown) => registered.execute("call", input as never, undefined, undefined, context as never),
		/** A message that the agent loop delivers. */
		deliver: (message: Record<string, unknown>) =>
			handlers.get("message_end")?.({ type: "message_end", message }, context),
		settle: () =>
			handlers.get("agent_before_settle")?.({ type: "agent_before_settle", entries: [], continue: false }, context),
		/** The run has fully settled. */
		settled: () => handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, context),
	};
}

const USER = { role: "user", content: [{ type: "text", text: "Review it." }] };
const FOLLOW_UP = { role: "custom", customType: "fixture.completion", content: "The background check finished." };
const PEER = { role: "custom", customType: "agent.peer", content: "The reviewer finished." };
const text = (value: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: value }] });

it("never ends a print run in the call, and stops a run that calls it again after two reminders since the latest input", async () => {
	const note = "Nothing remains.";
	const reminder = [{ type: "text", text: ORDINARY_TEXT_ANSWER }];
	for (const mode of ["print", "json"]) {
		const f = fixture(mode);
		f.deliver(USER);
		const first = await f.run({ note });
		assert.notEqual(first.terminate, true, mode);
		assert.deepEqual(first.details, { note }, mode);
		assert.deepEqual(first.content, reminder, `${mode}: the first reminder`);
		assert.deepEqual((await f.run({ note })).content, reminder, `${mode}: a second reminder`);
		await assert.rejects(f.run({ note }), (error: Error) => error.message === ORDINARY_TEXT_REFUSED, mode);
		assert.equal(f.aborts(), 1, `${mode}: a further call aborts the run`);
	}

	const f = fixture("print");
	f.deliver(USER);
	await f.run({ note });
	await f.run({ note });
	f.deliver(USER);
	assert.deepEqual((await f.run({ note })).content, reminder, "a user message starts a new count");
	await f.run({ note });
	f.deliver(FOLLOW_UP);
	assert.deepEqual(
		(await f.run({ note })).content,
		reminder,
		"a delivered custom message of any extension starts a new count",
	);
	await f.run({ note });
	f.deliver({ role: "custom", customType: ORDINARY_COMPLETE_ANSWER_TYPE, content: ORDINARY_COMPLETE_ANSWER });
	await assert.rejects(
		f.run({ note }),
		(error: Error) => error.message === ORDINARY_TEXT_REFUSED,
		"the extension's own request is not an input",
	);
	assert.equal(f.aborts(), 1);
});

it("asks once more for the complete answer when a message from another session arrives after the answer of a print or JSON run", async () => {
	const request = {
		entries: [
			{
				type: "custom_message",
				customType: ORDINARY_COMPLETE_ANSWER_TYPE,
				content: ORDINARY_COMPLETE_ANSWER,
				display: false,
			},
		],
		continue: true,
	};
	for (const mode of ["print", "json"]) {
		const f = fixture(mode);
		f.deliver(USER);
		f.deliver(text("Report: three findings."));
		f.deliver(PEER);
		f.deliver(text("The reviewer agrees."));
		assert.deepEqual(f.settle(), request, `${mode}: the reply to the message alone would be printed`);
		f.deliver(text("Report: three findings. The reviewer agrees."));
		assert.equal(f.settle(), undefined, `${mode}: one request for each later message`);
	}

	const other = fixture("print");
	other.deliver(USER);
	other.deliver(text("Report: three findings."));
	other.deliver(FOLLOW_UP);
	other.deliver(text("The check passed."));
	assert.equal(other.settle(), undefined, "a follow-up of another extension is that extension's to answer");

	const first = fixture("print");
	first.deliver(USER);
	first.deliver(PEER);
	first.deliver(text("The reviewer agrees."));
	assert.equal(first.settle(), undefined, "a message before the first answer needs no restatement");

	const reminded = fixture("print");
	reminded.deliver(USER);
	reminded.deliver(text("Report."));
	reminded.deliver(PEER);
	await reminded.run({ note: "Done." });
	reminded.deliver(text("Report. The reviewer agrees."));
	assert.equal(reminded.settle(), undefined, "the reminder already asked for the complete answer");

	const failed = fixture("print");
	failed.deliver(USER);
	failed.deliver({ role: "assistant", stopReason: "error", content: [{ type: "text", text: "partial" }] });
	failed.deliver(PEER);
	assert.equal(failed.settle(), undefined, "an error is no answer");

	const nextRun = fixture("print");
	nextRun.deliver(USER);
	nextRun.deliver(text("Report."));
	assert.equal(nextRun.settle(), undefined);
	nextRun.settled();
	nextRun.deliver(PEER);
	nextRun.deliver(text("Noted."));
	assert.equal(nextRun.settle(), undefined, "a custom message that starts a new run follows no answer of that run");

	const interactive = fixture("tui");
	interactive.deliver(USER);
	interactive.deliver(text("Report."));
	interactive.deliver(PEER);
	assert.equal(interactive.settle(), undefined, "an operator reads the whole interactive transcript");
});

it("ends the turn in the call, takes only a note, and keeps the note nowhere outside the call", async () => {
	const f = fixture("tui");
	const note = "Two workers review the parser. Their results arrive as events and start the next turn.";
	const result = await f.run({ note });
	assert.equal(result.terminate, true, "no model request follows the only call of its batch");
	assert.deepEqual(
		result.content,
		[{ type: "text", text: ORDINARY_CONTINUE_TEXT }],
		"the model receives only the instruction",
	);
	assert.deepEqual(result.details, { note }, "no widget and no session entry: the note lives in the call");
	assert.deepEqual((result as { structuredContent?: unknown }).structuredContent, result.details);
	assert.equal(matchesSchema(OrdinaryWorkOutputSchema, result.details), true);
	assert.equal((await f.run({ note: "Another result remains due." })).terminate, true, "each call stands alone");
	assert.equal((await fixture("rpc").run({ note })).terminate, true);

	for (const input of [{}, { note: "" }, { note, results: [] }, { action: "continue", note }, { action: "complete" }]) {
		await assert.rejects(
			f.run(input),
			(error: Error) => error.message === "agent_yield takes a note",
			JSON.stringify(input),
		);
	}
	assert.equal(matchesSchema(OrdinaryWorkParams, { note: "x".repeat(ORDINARY_NOTE_CHARS) }), true);
	assert.equal(matchesSchema(OrdinaryWorkParams, { note: "x".repeat(ORDINARY_NOTE_CHARS + 1) }), false);
});

it("tells the model about questions of the calling session that closed because their asked session ended", async () => {
	const asked: string[] = [];
	const f = fixture("tui", {
		endedQuestions: async (sessionId) => {
			asked.push(sessionId);
			return "Question q-1 to session primary-c closed unanswered.";
		},
	});
	const result = await f.run({ note: "A question is open." });
	assert.deepEqual(asked, ["primary-session"]);
	assert.deepEqual(result.details, { note: "A question is open." });
	assert.deepEqual(result.content, [
		{ type: "text", text: `${ORDINARY_CONTINUE_TEXT}\nQuestion q-1 to session primary-c closed unanswered.` },
	]);
	const quiet = await fixture("tui", { endedQuestions: async () => undefined }).run({ note: "Done." });
	assert.deepEqual(quiet.content, [{ type: "text", text: ORDINARY_CONTINUE_TEXT }]);
});

describe("the note in the transcript", () => {
	const note = "Two workers review the parser; **their results** start the next turn.\n\n- lint\n- tests";

	function rows(args: unknown, result?: { text: string; isError: boolean }, outputPad?: number): readonly string[] {
		initTheme("dark", false);
		const component = new ToolExecutionComponent(
			ORDINARY_YIELD_TOOL,
			"call-yield",
			args,
			outputPad === undefined ? undefined : { outputPad },
			fixture().tool,
			{ requestRender() {} } as unknown as TUI,
			".",
		);
		if (result)
			component.updateResult({
				content: [{ type: "text", text: result.text }],
				details: { note: (args as { note?: string }).note },
				isError: result.isError,
			});
		return component.render(80);
	}

	function assistant(text: string, outputPad = 1): readonly string[] {
		initTheme("dark", false);
		const message = {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
		} as unknown as ConstructorParameters<typeof AssistantMessageComponent>[0];
		// Pi marks a whole assistant message for terminal shell integration; the marks draw nothing.
		return new AssistantMessageComponent(message, false, getMarkdownTheme(), undefined, outputPad)
			.render(80)
			.map((line) => line.replace(/\x1b\]133;[A-Z]\x07/gu, ""));
	}

	it("draws the note exactly as Pi draws the same assistant text, with nothing to expand", () => {
		const settled = rows({ note }, { text: ORDINARY_CONTINUE_TEXT, isError: false });
		assert.deepEqual(settled, assistant(note), "the settled call reads as the assistant's own message");
		assert.deepEqual(rows({ note }), assistant(note), "the pending call draws the same message");
		const plain = settled.map((line) => stripVTControlCharacters(line)).join("\n");
		assert.doesNotMatch(
			plain,
			/agent_yield|Turn ended|to expand|\*\*/u,
			"no tool title, outcome, hint or Markdown markup",
		);
		assert.deepEqual(rows({ note }, undefined, 3), assistant(note, 3), "the configured output padding applies");
	});

	it("draws nothing while the note has not arrived", () => {
		assert.deepEqual(rows({}), []);
	});

	it("adds the diagnostic of a failed call after the note", () => {
		const failed = rows({ note: "Short note." }, { text: "First cause\nLast cause", isError: true });
		const plain = failed.map((line) => stripVTControlCharacters(line).trimEnd());
		assert.deepEqual(plain, ["", " Short note.", "", " First cause", " Last cause"]);
	});
});
