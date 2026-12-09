import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ResourceItem, ResourcesView } from "../../../../protocol.ts";
import { resourceGroups, shortPath } from "./resources.ts";

const item = (kind: ResourceItem["kind"], name: string, group: string): ResourceItem => ({
	key: `${kind}:${name}`,
	kind,
	path: `/h/example/.pi/agent/${kind}/${name}`,
	name,
	enabled: true,
	group,
	scope: "global",
	setting: `pi:/${kind}`,
});
const group = (
	key: string,
	origin: "package" | "top-level",
	scope: "user" | "project",
	label = key,
): ResourcesView["groups"][number] => ({
	key,
	label,
	scope,
	origin,
	source: key,
});

describe("resource groups", () => {
	it("orders packages first, the user scope before the project scope, and kinds in Pi's order", () => {
		const view: ResourcesView = {
			items: [
				item("prompts", "b", "auto"),
				item("skills", "z", "auto"),
				item("extensions", "m", "kit"),
				item("skills", "a", "kit"),
				item("skills", "p", "proj"),
			],
			groups: [
				group("auto", "top-level", "user"),
				group("kit", "package", "user"),
				group("proj", "top-level", "project"),
			],
			home: "/h/example",
			notes: [],
			editor: { available: false, reason: "" },
		};
		const groups = resourceGroups(view).map(({ group, items }) => [group.key, items.map((item) => item.name)]);
		assert.deepEqual(groups, [
			["kit", ["m", "a"]],
			["auto", ["z", "b"]],
			["proj", ["p"]],
		]);
	});
	it("shows the home directory as a tilde", () => {
		assert.equal(
			shortPath("/h/example/.pi/agent/skills/one/SKILL.md", "/h/example"),
			"~/.pi/agent/skills/one/SKILL.md",
		);
		assert.equal(shortPath("builtin:mcp", "/h/example"), "builtin:mcp");
		assert.equal(shortPath("/h/example2/x", "/h/example"), "/h/example2/x");
	});
});
