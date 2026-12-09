import assert from "node:assert/strict";
import { it } from "node:test";
import { expectedExecution, newAgentRequest, type NewAgentDefaults } from "./new-agent.ts";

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
