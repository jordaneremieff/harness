import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const guides = ["../docs/agent-delivery.md", "../extensions/agent/README.md"];

function headingAnchors(markdown: string): Set<string> {
	const anchors = new Set<string>();
	for (const match of markdown.matchAll(/^#{1,6}\s+(.+)$/gm)) {
		anchors.add(
			match[1]
				.trim()
				.toLowerCase()
				.replace(/[^\p{L}\p{N}\s-]/gu, "")
				.replace(/\s/g, "-"),
		);
	}
	return anchors;
}

test("the delivery guide and Agent README link to reachable contracts", () => {
	for (const guide of guides) {
		const source = new URL(guide, import.meta.url);
		const markdown = readFileSync(source, "utf8");
		const links = [...markdown.matchAll(/\]\(((?!\w+:)[^)\s#]+)?(?:#([^)\s]+))?\)/g)];
		assert.ok(links.length > 0);
		for (const [, path, anchor] of links) {
			const target = path ? readFileSync(new URL(path, source), "utf8") : markdown;
			if (anchor) assert.ok(headingAnchors(target).has(anchor), `${guide}: ${path ?? ""}#${anchor}`);
		}
	}
});
