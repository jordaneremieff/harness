import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { describe, it } from "node:test";
import { setKeybindings, KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { RuleSnapshot } from "./local-rules.ts";
import { type PolicyOperations, policyView } from "./operator-view.ts";
import {
	data,
	localRule,
	operatorAudit,
	packageRule,
	scopeContext,
	snapshot,
	viewStack as stack,
	viewTheme,
} from "./view-fixture.mts";
import { Frame } from "./frame.ts";

initTheme("dark");
setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

type Call = readonly [string, ...unknown[]];

function operations(current: RuleSnapshot) {
	const calls: Call[] = [];
	const shown = current;
	const ops: PolicyOperations = {
		load: async () => {
			calls.push(["load"]);
			return { snapshot: shown, fireSummary: data().fireSummary, activity: data().activity, scope: scopeContext };
		},
		refresh: async () => {
			calls.push(["refresh"]);
			return shown;
		},
		inspect: async (view, id) => {
			calls.push(["inspect", view, id]);
			return { text: `${view} evidence`, snapshot: shown };
		},
		data: async (args) => {
			calls.push(["data", args]);
			return { outcome: "binding text", snapshot: shown };
		},
	};
	return { ops, calls };
}

async function opened(ops: PolicyOperations) {
	const frame = stack();
	frame.mount((host) => policyView(host, ops));
	await turn();
	return frame;
}

describe("policy view", () => {
	it("lists rule titles first with their identities, and selection only reads", async () => {
		const { ops, calls } = operations(
			snapshot({
				records: new Map([
					["routing.cat-read", packageRule()],
					["local.scan", localRule()],
					["local.other", localRule({ id: "local.other" })],
				]),
			}),
		);
		const frame = await opened(ops);
		const screen = frame.screen();
		assert.ok(screen.includes("Read complete file content."));
		assert.ok(screen.includes("routing.cat-read"));
		assert.ok(screen.includes("local.other"), "rules that share a purpose stay distinguishable");
		for (const scope of ["Rules", "Proposals", "Activity", "Data", "State"])
			assert.ok(screen.includes(scope), `${scope} scope missing`);
		frame.top()?.handleInput("\u001b[B");
		frame.screen();
		assert.deepEqual(
			calls.map(([name]) => name),
			["load"],
			"moving the selection calls no owner change",
		);
	});
});

/** Owner operations over one replaceable registry fixture, as a store read would return it. */
function replaceableOperations() {
	let shown = snapshot();
	const calls: Call[] = [];
	const refused = async (): Promise<never> => {
		throw new Error("unexpected policy change");
	};
	const ops: PolicyOperations = {
		load: async () => {
			calls.push(["load"]);
			return { snapshot: shown, fireSummary: data().fireSummary, activity: data().activity, scope: scopeContext };
		},
		refresh: async () => {
			calls.push(["refresh"]);
			return shown;
		},
		inspect: async (view) => ({ text: `${view} evidence`, snapshot: shown }),
		data: refused,
	};
	return {
		ops,
		calls,
		replace(next: RuleSnapshot) {
			shown = next;
		},
	};
}

/** The real frame at 80 columns: below the split width, with the rows an ordinary 24-row terminal leaves. */
function narrowFrame(ops: PolicyOperations) {
	return new Frame({
		theme: viewTheme,
		target: { id: "session", label: "This session · work" },
		expandKey: "ctrl+o",
		open: (host) => policyView(host, ops),
		rows: () => 14,
		requestRender: () => {},
		close: () => {},
	});
}

const drawn = (frame: Frame) =>
	frame
		.render(80)
		.map((line) => stripVTControlCharacters(line).trimEnd())
		.join("\n");

/** Wait for the loaded list, open the selected rule's narrow detail, and return the screen. */
async function openNarrowDetail(frame: Frame): Promise<string> {
	for (let attempt = 0; attempt < 400 && !/Read complete file content/.test(drawn(frame)); attempt++) await turn();
	frame.render(80);
	frame.handleInput(RIGHT_KEY);
	for (let attempt = 0; attempt < 400 && !/id: routing\.cat-read/.test(drawn(frame)); attempt++) await turn();
	frame.render(80);
	return drawn(frame);
}

/** Page the open detail until the pattern is on screen, as an operator reading to it. */
async function pageTo(frame: Frame, pattern: RegExp): Promise<string> {
	const pageDown = "\u001b[6~";
	for (let page = 0; page < 60; page++) {
		const screen = drawn(frame);
		if (pattern.test(screen)) return screen;
		frame.handleInput(pageDown);
		await turn();
	}
	return drawn(frame);
}

const RIGHT_KEY = "\u001b[C";

describe("narrow policy detail", () => {
	it("shows the current state after a refresh changes the selected rule", async () => {
		const { ops, calls, replace } = replaceableOperations();
		const frame = narrowFrame(ops);
		await openNarrowDetail(frame);
		const changed = snapshot();
		const record = changed.records.get("routing.cat-read");
		assert.ok(record);
		replace({
			...changed,
			records: new Map([
				[
					"routing.cat-read",
					{
						...record,
						override: {
							state: "disabled",
							effect: "block",
							reason: "Paused elsewhere",
							audit: operatorAudit,
							againstDefinitionRevision: "000000000000",
						},
					},
				],
				["local.scan", changed.records.get("local.scan") ?? record],
			]),
		});
		const loads = calls.filter(([name]) => name === "load").length;
		frame.handleInput("r");
		for (let attempt = 0; attempt < 400 && calls.filter(([name]) => name === "load").length === loads; attempt++)
			await turn();
		assert.equal(calls.filter(([name]) => name === "load").length, loads + 1, "Refresh asks the owner again");
		const screen = await pageTo(frame, /effective state: disabled/);
		assert.match(screen, /effective state: disabled/, "the detail shows the current state");
		assert.match(frame.viewTitle ?? "", /routing\.cat-read/, "the same rule stays selected");
	});
});
