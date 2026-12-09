import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { toolDisplay } from "./display.ts";

test("native list cards preserve partial-page markers and expanded cursors", () => {
	const renderer = toolDisplay().tools.find((tool) => tool.name === "jobs")?.renderResult;
	assert.ok(renderer);
	const theme = { fg: (_name: string, value: string) => value, bold: (value: string) => value } as unknown as Theme;
	const cursor = { after: 41 };
	for (const expanded of [false, true]) {
		const context = {
			expanded,
			args: {},
			toolCallId: "list",
			state: {},
			cwd: "/work",
			argsComplete: true,
			executionStarted: true,
			isPartial: false,
			isError: false,
			showImages: false,
			outputPad: 0,
			invalidate() {},
			keyText: () => "",
			keyHint: () => "",
		} as unknown as Parameters<typeof renderer>[3];
		for (const jobs of [[], [{ id: "41", commandPreview: "fixture", status: "succeeded" }]]) {
			const component = renderer(
				{ content: [], details: { jobs, nextTaskCursor: cursor } },
				{ expanded, isPartial: false },
				theme,
				context,
			);
			const text = component?.render(120).join("\n") ?? "";
			assert.match(text, /on this page; another page is available/);
			if (expanded)
				assert.ok(text.includes(`Continue with jobs ${JSON.stringify({ action: "list", taskCursor: cursor })}`));
			else {
				assert.doesNotMatch(text, /taskCursor/);
				assert.match(text, /click to expand/);
			}
			const complete = renderer({ content: [], details: { jobs } }, { expanded, isPartial: false }, theme, context);
			assert.ok(complete);
			assert.doesNotMatch(complete.render(120).join("\n"), /another page|taskCursor/);
		}
	}
});
