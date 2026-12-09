import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "./dashboard-test-fixture.mts";
import type { AgentConversationSummary } from "./dashboard-types.ts";
import { FooterProjection, sessionFooter } from "./footer.ts";
import { newAgentForm } from "./new-agent-form.ts";
import { expectedExecution, newAgentRequest, type NewAgentDefaults } from "./new-agent.ts";
import type { ViewHost } from "./view-model.ts";
import { workingLines } from "./working-widget.ts";

const defaults: NewAgentDefaults = {
	cwd: "/work",
	ownership: "The answer comes back to this session.",
	presets: [
		{ name: "worker", model: "codex/sol", thinkingLevel: "high" },
		{ name: "senior", model: "anthropic/opus", thinkingLevel: "high" },
	],
	preset: "worker",
	models: [
		{ identity: "anthropic/opus", name: "Opus", levels: ["off", "low", "high"] },
		{ identity: "codex/sol", levels: ["off", "high", "xhigh"] },
		{ identity: "router/cheap", excluded: "excluded provider" },
	],
	checkInMinutes: 0,
};

const plain = (lines: readonly string[]) => lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");

it("the New form's values become agent_spawn input with only the fields the operator set", () => {
	assert.deepEqual(newAgentRequest({ task: "", start: "message", cwd: "/work" }, defaults), { spawn: {} });
	assert.deepEqual(
		newAgentRequest(
			{
				task: "Fix the parser",
				start: "message",
				preset: "senior",
				model: "codex/sol",
				thinkingLevel: "xhigh",
				name: "Parser",
				handle: "@parser-fix",
				role: "Parser owner",
				cwd: "/work/parser",
				checkInMinutes: "15",
				trust: "no",
			},
			defaults,
		),
		{
			spawn: {
				prompt: "Fix the parser",
				preset: "senior",
				model: "codex/sol",
				thinkingLevel: "xhigh",
				name: "Parser",
				handle: "parser-fix",
				role: "Parser owner",
				cwd: "/work/parser",
				checkInMinutes: 15,
				trust: false,
			},
		},
	);
	assert.deepEqual(
		newAgentRequest({ task: "x", checkInMinutes: "15", trust: "yes" }, { ...defaults, unsupported: ["checkIn"] }),
		{ spawn: { prompt: "x", trust: true } },
		"a host that cannot apply check-ins leaves them out",
	);
});

it("the agent_spawn schema and the brief checks refuse what the tools refuse", () => {
	assert.throws(() => newAgentRequest({ task: "x", handle: "Not A Handle" }, defaults), /Handle: use lowercase/u);
	assert.throws(() => newAgentRequest({ task: "x", checkInMinutes: "soon" }, defaults), /Check-in/u);
	assert.throws(
		() => newAgentRequest({ task: "Review it", start: "review", endCondition: "" }, defaults),
		/Done when must not be blank[\s\S]*Report must not be blank/u,
	);
});

it("a brief kind renders the agent_brief structure and names the agent from its task", () => {
	const request = newAgentRequest(
		{ task: "Ship the form\nwith detail", start: "lead", endCondition: "Merged", result: "One line" },
		defaults,
	);
	const prompt = String(request.spawn.prompt);
	assert.equal(request.brief, "lead");
	assert.match(prompt, /^# Lead brief/u);
	assert.match(prompt, /## Objective\nShip the form\nwith detail/u);
	assert.match(prompt, /## End condition\nMerged/u);
	assert.equal(request.spawn.name, "Ship the form");
});

it("an excluded model is advice, and carries the operator's own choice only under an enforced roster", () => {
	assert.equal(newAgentRequest({ model: "router/cheap" }, defaults).spawn.rosterOverride, undefined);
	assert.match(
		String(newAgentRequest({ model: "router/cheap" }, { ...defaults, enforceRoster: true }).spawn.rosterOverride),
		/operator chose this model/u,
	);
	assert.match(expectedExecution({ model: "router/cheap" }, defaults), /advice: excluded provider/u);
	assert.equal(expectedExecution({}, defaults), "codex/sol · high reasoning · preset worker");
	const checkIn = { ...defaults, presets: [{ name: "worker", model: "codex/sol", checkInMinutes: 30 }] };
	assert.match(expectedExecution({ task: "x" }, checkIn), /check-in 30 min/u);
	assert.doesNotMatch(
		expectedExecution({ task: "x" }, { ...checkIn, unsupported: ["checkIn"] }),
		/check-in/u,
		"a host that applies no check-in does not announce one",
	);
	assert.equal(
		expectedExecution({ model: "anthropic/opus" }, defaults),
		"anthropic/opus · off reasoning · chosen",
		"an explicit model without a preset leaves reasoning off, as agent_spawn does",
	);
});

function viewHost(): ViewHost & { closed: number } {
	const host = {
		theme,
		target: { id: "new", label: "New conversation" },
		signal: new AbortController().signal,
		requestRender() {},
		notify() {},
		back() {
			host.closed++;
		},
		push() {},
		closed: 0,
	};
	return host as unknown as ViewHost & { closed: number };
}

it("the form fits a phone-width terminal, starts by Ctrl+S from the task, and shows brief fields only for a brief", async () => {
	const submitted: unknown[] = [];
	const host = viewHost();
	const draft: Record<string, string> = {};
	const form = newAgentForm({
		defaults,
		draft,
		host,
		submit: async (request) => {
			submitted.push(request);
			return { close: true };
		},
	});
	form.focused = true;
	const screen = plain(form.render(40, 30));
	assert.match(screen, /Start a Durable agent/u);
	assert.match(screen, /Task/u);
	assert.doesNotMatch(screen, /Done when/u, "a plain message has no brief fields");
	for (const line of form.render(40, 30)) assert.ok(visibleWidth(line) <= 40, line);
	assert.ok(form.keys().some((hint) => hint.keys.includes("ctrl+s")));
	for (const key of "Plan it") form.handleInput(key);
	assert.equal(draft.task, "Plan it", "the draft follows the staged values");
	form.handleInput("\t");
	form.focusNext(false);
	form.handleInput("\u001b[B");
	assert.equal(draft.start, "task");
	assert.match(plain(form.render(40, 60)), /Done when[\s\S]*Report/u);
	form.handleInput("\u0013");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(submitted, [], "a brief without its sections does not start");
	assert.match(plain(form.render(40, 60)), /Done when must not be blank/u);
});

it("the working widget lists nested agents under their creators and summarises the rest", () => {
	const agents = [
		{ id: "a", name: "Partner", model: "astra", depth: 1, path: ["a"] },
		{ id: "b", name: "Build lead", model: "opus", tool: "bash", depth: 2, path: ["a", "b"] },
		{ id: "c", firstMessage: "Write the web form", model: "glm-5.4", tool: "edit", depth: 3, path: ["a", "b", "c"] },
		{ id: "d", name: "Reviewer", depth: 1, path: ["d"] },
		{ id: "e", name: "Another", depth: 1, path: ["e"] },
	];
	assert.deepEqual(workingLines([], 40, theme), []);
	const lines = workingLines(agents, 48, theme).map((line) => stripVTControlCharacters(line));
	assert.deepEqual(lines, [
		"● Partner · astra",
		"↳ ● Build lead · opus · bash",
		"  ↳ ● Write the web form · glm-5.4 · edit",
		"+2 more working · /agent shows all",
	]);
	for (const line of workingLines(agents, 24, theme)) assert.ok(visibleWidth(line) <= 24);
});

function row(id: string, storageId: string, patch: Partial<AgentConversationSummary> = {}): AgentConversationSummary {
	return {
		id,
		storageId,
		cwd: "/work",
		owner: "here",
		modifiedAt: 1,
		state: "idle",
		cost: 0,
		partial: false,
		...patch,
	};
}

it("the session's working agents include agents that its agents created, with their depth", () => {
	const owners = new Map([
		["child", "primary"],
		["grandchild", "child"],
		["other", "someone-else"],
	]);
	const rows = [
		row("child", "child", { state: "working", name: "Partner" }),
		row("grandchild", "grandchild", {
			state: "working",
			name: "Builder",
			model: { provider: "p", modelId: "m", thinkingLevel: "high" },
			currentTool: { name: "bash", argument: "npm test" },
		}),
		row("idle", "grandchild-idle", { state: "idle" }),
		row("other", "other", { state: "working" }),
	];
	owners.set("grandchild-idle", "child");
	const footer = sessionFooter(rows, "primary", (id) => owners.get(id));
	assert.deepEqual(footer.working, [
		{ id: "child", name: "Partner", depth: 1, path: ["child"] },
		{ id: "grandchild", name: "Builder", model: "m", tool: "bash", depth: 2, path: ["child", "grandchild"] },
	]);
	const projection = new FooterProjection();
	projection.updateOwner("primary");
	projection.apply(
		new Map(rows.map((item) => [item.storageId, { rows: [item], incomplete: false, blocked: false }])),
		(id) => owners.get(id),
	);
	assert.deepEqual(projection.figures("primary").working, footer.working, "the notice projection agrees");
	assert.match(projection.figures("primary").text, /^agents: 2\/3/u);
});

it("working agents nest under the agent the session sent work to, in tree order", () => {
	const owners = new Map([
		["a-sent", "elsewhere"],
		["b-child", "a-sent"],
		["a0-own", "primary"],
		["z-own", "primary"],
		["a0-grandchild", "a0-own"],
	]);
	const rows = ["a-sent", "b-child", "a0-own", "z-own", "a0-grandchild"].map((id) => row(id, id, { state: "working" }));
	const working = sessionFooter(rows, "primary", (id) => owners.get(id), new Set(["a-sent"])).working;
	assert.deepEqual(
		working.map((agent) => [agent.id, agent.depth]),
		[
			["a-sent", 1],
			["b-child", 2],
			["a0-own", 1],
			["a0-grandchild", 2],
			["z-own", 1],
		],
	);
});

it("an enforced roster carries the operator's pick of an excluded preset or an outside model, never a default", () => {
	const enforced = {
		...defaults,
		enforceRoster: true,
		presets: [...defaults.presets, { name: "cheap", model: "router/cheap" }],
	};
	assert.deepEqual(newAgentRequest({ preset: "cheap" }, enforced).spawn, {
		preset: "cheap",
		model: "router/cheap",
		rosterOverride: "The operator chose this model in the /agent new form.",
	});
	assert.equal(newAgentRequest({ model: "anthropic/opus" }, enforced).spawn.rosterOverride, undefined);
	assert.ok(newAgentRequest({ model: "codex/other" }, enforced).spawn.rosterOverride);
	assert.equal(newAgentRequest({}, enforced).spawn.rosterOverride, undefined);
	assert.throws(() => newAgentRequest({ handle: "@" }, defaults), /Handle/u, "a bare @ is refused, not dropped");
});
