import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	initTheme,
	ToolExecutionComponent,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";
import type { TUI } from "@earendil-works/pi-tui";
import { JOB_COMPLETION_MESSAGE } from "./completion.ts";
import { toolDisplay } from "./display.ts";
import {
	COMPLETE_ANSWER,
	COMPLETE_ANSWER_TYPE,
	registerYield,
	YIELD_ENDED_TEXT,
	YIELD_NOTE_CHARS,
	YIELD_REFUSED,
	YIELD_TOOL,
	YieldOutputSchema,
	YieldParams,
} from "./yield.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
const display = toolDisplay().tools.find((tool) => tool.name === YIELD_TOOL);

function fixture(mode = "tui", open: () => number = () => 0) {
	let tool: ToolDefinition | undefined;
	const handlers = new Map<string, Handler[]>();
	const pi = {
		registerTool: (definition: ToolDefinition) => {
			tool = definition;
		},
		on: (name: string, handler: Handler) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			return () => {};
		},
	};
	registerYield(pi as unknown as ExtensionAPI, {
		open,
		renderCall: display?.renderCall,
		renderResult: display?.renderResult,
		renderShell: display?.renderShell,
	});
	assert.ok(tool);
	const registered = tool;
	const ctx = { mode };
	const emit = (name: string, event: Record<string, unknown>) =>
		(handlers.get(name) ?? []).map((handler) => handler({ type: name, ...event }, ctx)).at(-1);
	return {
		tool: registered,
		run: (input: unknown) => registered.execute("call", input as never, undefined, undefined, ctx as never),
		deliver: (message: Record<string, unknown>) => emit("message_end", { message }),
		settle: () => emit("agent_before_settle", { entries: [], continue: false }),
		settled: () => emit("agent_settled", { aborted: false }),
		start: (selectedTools: string[]) => {
			emit("before_agent_start", { systemPromptOptions: { selectedTools } });
			return selectedTools;
		},
	};
}

const USER = { role: "user", content: [{ type: "text", text: "Run the checks." }] };
const COMPLETION = { role: "custom", customType: JOB_COMPLETION_MESSAGE, content: "Background job succeeded." };
const PEER = { role: "custom", customType: "fixture.note", content: "Another message." };
const text = (value: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: value }] });

describe("jobs_yield", () => {
	it("ends the turn and keeps the note in the call", async () => {
		const result = await fixture("tui", () => 2).run({ note: "The suite and the lint run; their results follow." });
		assert.equal(result.terminate, true);
		assert.deepEqual(result.content, [{ type: "text", text: YIELD_ENDED_TEXT }]);
		assert.deepEqual(result.details, { note: "The suite and the lint run; their results follow." });
		assert.deepEqual((result as { structuredContent?: unknown }).structuredContent, result.details);
		assert.equal(compile(YieldOutputSchema).check(result.details), true);
	});

	it("fails without terminating when no job completion is coming", async () => {
		await assert.rejects(fixture().run({ note: "Done." }), (error: Error) => error.message === YIELD_REFUSED);
		for (const input of [{}, { note: "" }, { note: "  " }, { note: "x".repeat(YIELD_NOTE_CHARS + 1) }])
			await assert.rejects(fixture("tui", () => 1).run(input), /takes a note/u, JSON.stringify(input));
		const params = compile(YieldParams);
		assert.equal(params.check({ note: "x".repeat(YIELD_NOTE_CHARS) }), true);
		assert.equal(params.check({ note: "x".repeat(YIELD_NOTE_CHARS + 1) }), false);
		assert.equal(params.check({ note: "x", extra: true }), false);
	});

	it("is available only to the model so the tool batch receives its termination result", () => {
		assert.equal(fixture().tool.exposure, "model-only");
	});

	it("is not offered in print and JSON runs", () => {
		for (const mode of ["print", "json"])
			assert.deepEqual(fixture(mode).start(["bash", "jobs", YIELD_TOOL, "read"]), ["bash", "jobs", "read"], mode);
		for (const mode of ["tui", "rpc"])
			assert.deepEqual(fixture(mode).start(["bash", YIELD_TOOL]), ["bash", YIELD_TOOL], mode);
	});

	it("asks print and JSON runs once for the complete answer after a job completion that follows their answer", () => {
		const request = {
			entries: [{ type: "custom_message", customType: COMPLETE_ANSWER_TYPE, content: COMPLETE_ANSWER, display: false }],
			continue: true,
		};
		for (const mode of ["print", "json"]) {
			const f = fixture(mode);
			f.deliver(USER);
			f.deliver(text("Report: the suite runs."));
			f.deliver(COMPLETION);
			f.deliver(text("The suite passed."));
			assert.deepEqual(f.settle(), request, mode);
			f.deliver(text("Report: the suite passed."));
			assert.equal(f.settle(), undefined, `${mode}: once for each late completion`);
		}

		const early = fixture("print");
		early.deliver(USER);
		early.deliver(COMPLETION);
		early.deliver(text("The suite passed."));
		assert.equal(early.settle(), undefined, "a completion before the first answer needs no restatement");

		const other = fixture("print");
		other.deliver(USER);
		other.deliver(text("Report."));
		other.deliver(PEER);
		other.deliver(text("Noted."));
		assert.equal(other.settle(), undefined, "only a job completion is this extension's input");

		const failed = fixture("print");
		failed.deliver(USER);
		failed.deliver({ role: "assistant", stopReason: "error", content: [{ type: "text", text: "partial" }] });
		failed.deliver(COMPLETION);
		assert.equal(failed.settle(), undefined, "an error is no answer");

		const nextRun = fixture("print");
		nextRun.deliver(USER);
		nextRun.deliver(text("Report."));
		nextRun.settled();
		nextRun.deliver(COMPLETION);
		nextRun.deliver(text("The suite passed."));
		assert.equal(nextRun.settle(), undefined, "a completion that starts a new run follows no answer of that run");

		const interactive = fixture("tui");
		interactive.deliver(USER);
		interactive.deliver(text("Report."));
		interactive.deliver(COMPLETION);
		assert.equal(interactive.settle(), undefined, "an operator reads the whole interactive transcript");

		const toolWithProse = fixture("print");
		toolWithProse.deliver(USER);
		toolWithProse.deliver({
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{ type: "text", text: "Starting the build." },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test", background: true } },
			],
		});
		toolWithProse.deliver(COMPLETION);
		toolWithProse.deliver(text("The build succeeded."));
		assert.equal(toolWithProse.settle(), undefined, "prose before a tool call is not an answer");
	});
});

describe("the jobs_yield note in the transcript", () => {
	const note = "The suite and **the lint** run; each result follows as it settles.\n\n- npm test\n- npm run lint";

	function rows(args: unknown, result?: { text: string; isError: boolean; details?: unknown }, outputPad?: number) {
		initTheme("dark", false);
		const component = new ToolExecutionComponent(
			YIELD_TOOL,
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
				details: result.details ?? { note: (args as { note?: string } | undefined)?.note },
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

	it("is published by the jobs display and draws its own shell", () => {
		assert.equal(display?.renderShell, "self");
		assert.equal(fixture().tool.renderShell, "self");
	});

	it("draws the note exactly as Pi draws the same assistant text, with nothing to expand", () => {
		const settled = rows({ note }, { text: YIELD_ENDED_TEXT, isError: false });
		assert.deepEqual(settled, assistant(note), "the settled call reads as the assistant's own message");
		assert.deepEqual(rows({ note }), assistant(note), "the pending call draws the same message");
		const plain = settled.map((line) => stripVTControlCharacters(line)).join("\n");
		assert.doesNotMatch(
			plain,
			/jobs_yield|Turn ended|to expand|\*\*/u,
			"no tool title, outcome, hint or Markdown markup",
		);
		assert.deepEqual(rows({ note }, undefined, 3), assistant(note, 3), "the configured output padding applies");
	});

	it("draws the note from the result when a replay retained only the result", () => {
		assert.deepEqual(rows(undefined, { text: YIELD_ENDED_TEXT, isError: false, details: { note } }), assistant(note));
		assert.deepEqual(rows({}), [], "nothing before the note arrives");
	});

	it("adds the refusal after the note", () => {
		const plain = rows({ note: "Short note." }, { text: YIELD_REFUSED, isError: true }).map((line) =>
			stripVTControlCharacters(line).trimEnd(),
		);
		assert.deepEqual(plain.slice(0, 3), ["", " Short note.", ""]);
		assert.ok(plain.slice(3).join(" ").replace(/\s+/gu, " ").includes(YIELD_REFUSED));
	});
});
