import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { sourceFreshness } from "./lifecycle.ts";

const HEADER = '---\nstatus: active\nsuperseded_by: null\nverified: true\nverified_date: "2026-01-01"\n---\n';

function freshness(header: string) {
	return sourceFreshness(parseFrontmatter<Record<string, unknown>>(header).frontmatter, header, "2026-01-02");
}

test("freshness exposes policy, deadline and declared verification without inferred renewal", () => {
	const unclassified = freshness(HEADER);
	assert.equal(unclassified.policy, "unclassified");
	assert.equal(unclassified.deadline, "unscheduled");
	for (const [reviewAfter, expected] of [
		["2026-01-01", "due"],
		["2026-01-02", "due"],
		["2026-01-03", "not-due"],
	]) {
		const header = HEADER.replace("\n---\n", `\nreview_policy: before-use\nreview_after: "${reviewAfter}"\n---\n`);
		const view = freshness(header);
		assert.equal(view.policy, "before-use");
		assert.equal(view.deadline, expected);
		assert.equal(view.evaluatedOn, "2026-01-02");
		assert.equal(view.verified, true);
		assert.equal(view.verifiedDate, "2026-01-01");
	}
	const bad = HEADER.replace("2026-01-01", "2099-01-01").replace(
		"\n---\n",
		'\nreview_policy: daily\nreview_after: "2026-02-30"\n---\n',
	);
	const invalid = freshness(bad);
	assert.equal(invalid.policy, "unknown");
	assert.equal(invalid.deadline, "unknown");
	assert.ok(invalid.problems.includes("Verification date is in the future"));
	assert.equal(sourceFreshness(undefined, "").policy, "unknown");
});
