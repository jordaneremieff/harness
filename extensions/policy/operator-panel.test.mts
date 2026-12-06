/** The attached-terminal policy view: the shared view over a host request route. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { setKeybindings, KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { JsonValue, View, PanelHost } from "./frame.ts";
import { operatorPanel } from "./operator-panel.ts";
import { readPanelRequest, serializeFireSummary, serializeSnapshot } from "./panel-protocol.ts";
import type { RuleSnapshot } from "./local-rules.ts";
import type { RuleRecord } from "./rule.ts";
import { viewTheme } from "./view-fixture.mts";

initTheme("dark");
setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));

const flush = async () => {
	for (let round = 0; round < 10; round++) await new Promise((resolve) => setImmediate(resolve));
};

function rule(id: string): RuleRecord {
	return {
		id,
		source: { kind: "package" },
		matcher: {
			kind: "declarative",
			language: "facts/v1",
			spec: {
				phase: "input",
				when: { op: "eq", path: ["tool"], value: "bash" },
				action: { kind: "guide", text: "Mind it." },
				onUnavailable: "skip",
			},
		},
		definition: {
			revision: "aaaaaaaaaaaa",
			state: "active",
			authority: "steer-or-block",
			effect: "steer",
			purpose: "Guide.",
			note: "Note.",
		},
		matcherAvailable: true,
		staleOverride: false,
	} as unknown as RuleRecord;
}

function snapshot(): RuleSnapshot {
	return {
		records: new Map([["local.scan", rule("local.scan")]]),
		pending: [],
		data: new Map(),
		health: { status: "ok", path: "/tmp/policy" },
	};
}

/** A panel host over a fake route, with the nested views a frame would keep. */
function hostFixture(answers: Partial<Record<string, (request: Record<string, unknown>) => unknown>> = {}) {
	const requests: Record<string, unknown>[] = [];
	const layers: Array<{ view: View; controller: AbortController }> = [];
	const answer = async (data: JsonValue) => {
		const request = data as Record<string, unknown>;
		requests.push(request);
		const custom = answers[String(request.op)];
		if (custom) return { text: "custom", data: custom(request) as JsonValue };
		if (request.op === "load")
			return {
				text: "load",
				data: {
					op: "load",
					snapshot: serializeSnapshot(snapshot()),
					fireSummary: serializeFireSummary({ fires: new Map(), firesByModel: new Map(), partial: false }),
					activity: { records: [], partial: false, byteLimited: false, recordLimited: false, bytesRead: 0 },
					scope: { cwd: "/work" },
				} as unknown as JsonValue,
			};
		if (request.op === "refresh")
			return { text: "ok", data: { op: "refresh", snapshot: serializeSnapshot(snapshot()) } as unknown as JsonValue };
		throw new Error(`unexpected ${String(request.op)}`);
	};
	const host = (controller: AbortController): PanelHost => ({
		theme: viewTheme,
		target: { id: "conversation-1", label: "Reviewer · work" },
		signal: controller.signal,
		requestRender: () => {},
		notify: () => {},
		push: (open) => {
			const child = new AbortController();
			layers.push({ view: open(host(child)), controller: child });
		},
		back: () => {
			const index = layers.findIndex((layer) => layer.controller === controller);
			for (const layer of layers.splice(Math.max(1, index))) layer.controller.abort();
		},
		close: () => {},
		request: answer,
	});
	const root = new AbortController();
	layers.push({ view: operatorPanel().open(host(root)), controller: root });
	const top = () => layers.at(-1)?.view;
	return {
		requests,
		screen: () => (top()?.render(120, 24) ?? []).map((line) => stripVTControlCharacters(line)).join("\n"),
	};
}

test("the view loads the registry through the host", async () => {
	const f = hostFixture();
	assert.match(f.screen(), /Reading the policy registry/);
	await flush();
	assert.match(f.screen(), /local\.scan/);
	assert.deepEqual(f.requests[0], { op: "load" });
});

test("an unreadable registry is reported and inspection validates call ids", async () => {
	const f = hostFixture({
		load: () => {
			throw new Error("store locked");
		},
	});
	await flush();
	assert.match(f.screen(), /store locked/);
	for (const id of ["call:parent/nested", "call:item|provider", `call:${"x".repeat(256)}`])
		assert.deepEqual(readPanelRequest({ op: "inspect", view: "explain", id }), { op: "inspect", view: "explain", id });
	for (const id of ["call:", "call:a\u0000b", "call:a\u0085b", `call:${"x".repeat(257)}`])
		assert.throws(() => readPanelRequest({ op: "inspect", view: "explain", id }), /rule or call id/);
});
