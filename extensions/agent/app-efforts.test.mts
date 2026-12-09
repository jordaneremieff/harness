import assert from "node:assert/strict";
import { it } from "node:test";
import { AppEfforts, appEffortsView } from "./app-efforts.ts";
import type { EffortAwareness } from "./effort-awareness.ts";
import type { RelatedEffort } from "./effort-presence.ts";

const claim = {
	purpose: "Build the Agent app's Efforts. Then delete the terminal view.",
	integration: "Land step 5 on main",
	authority: "Build Threads and Efforts",
	scope: { paths: ["extensions/agent"], branches: ["zoom"], fullGate: true },
	contactThread: "store/contact",
	updatedAt: "2026-12-09T10:00:00.000Z",
};

function effort(patch: Partial<RelatedEffort> = {}): RelatedEffort {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		cwd: "/work/harness",
		startedAt: "2026-12-09T09:00:00.000Z",
		lastActivityAt: "2026-12-09T09:30:00.000Z",
		liveness: "live",
		relationship: "repository",
		intentClaim: claim,
		sharedWork: [{ kind: "handover", id: "steps-4-5", title: "Agent app steps" }],
		sharedTopics: ["efforts", "threads"],
		sharedSubstrates: ["repository"],
		...patch,
	};
}

function awareness(efforts: RelatedEffort[], complete = true): EffortAwareness {
	return {
		self: { id: "owner", cwd: "/work/harness", intentClaim: { ...claim, purpose: "Review the steps" } },
		presence: {
			efforts,
			coverage: {
				visited: 4,
				unreadable: 0,
				dead: 1,
				unrelated: 2,
				omitted: complete ? 0 : 3,
				complete,
				reasons: complete ? [] : ["visit-limit"],
			},
			limits: { visits: 256, results: 20, bytes: 16384 },
		},
		threads: {
			items: [
				{
					id: "store/contact",
					title: "Contact",
					purpose: "Overlap",
					updatedAt: 5,
					closed: false,
					members: 2,
					effort: efforts[0]?.id,
				},
			],
			coverage: {
				visited: 2,
				records: 2,
				unreadable: 0,
				missingHints: 0,
				omittedHints: 0,
				omittedResults: 0,
				unvisited: false,
				complete: true,
				reasons: [],
			},
			limits: { visits: 256, results: 12, bytes: 8192, hintsPerRecord: 8 },
		},
	};
}

it("shows a same-repository effort's declared intent, shared items and contact thread", () => {
	const view = appEffortsView(awareness([effort()]), 7);
	const [row] = view.efforts;
	assert.ok(row);
	assert.equal(row.title, "Build the Agent app's Efforts.", "the purpose's first sentence titles an unnamed session");
	assert.equal(row.relation, "Same repository");
	assert.equal(row.presence, "Pi open");
	assert.equal(row.live, true);
	assert.equal(row.activity, "Last activity");
	assert.equal(row.updatedAt, Date.parse(claim.updatedAt));
	assert.equal(row.contactThread, "store/contact");
	assert.deepEqual(
		row.groups.map((group) => group.label),
		[
			"Purpose",
			"Integration: next shared acts",
			"Operator direction, as the session quotes it",
			"Scope",
			"Shared work: items both sessions used",
			"Shared topics: words both purposes use",
		],
	);
	assert.equal(row.groups[3]?.text, "extensions/agent · zoom · full machine gates declared");
	assert.equal(row.groups[4]?.text, "handover steps-4-5 (Agent app steps)");
	assert.deepEqual(view.threads, [
		{ id: "store/contact", title: "Contact", purpose: "Overlap", updatedAt: 5, closed: false, effort: row.id },
	]);
	assert.equal(view.self, "This session declares: Review the steps");
	assert.equal(view.complete, true);
	assert.equal(view.observedAt, 7);
});

it("keeps a machine peer to its purpose, names unknown presence, and says where an incomplete read stopped", () => {
	const view = appEffortsView(
		awareness(
			[
				effort({
					relationship: "machine",
					liveness: "unknown",
					name: "Other project",
					purposeClaim: "Review another project",
					contactThreadClaim: "store/peer",
					lastActivityAt: undefined,
				}),
			],
			false,
		),
	);
	const [row] = view.efforts;
	assert.ok(row);
	assert.equal(row.title, "Other project");
	assert.equal(row.relation, "Shared work on this machine");
	assert.equal(row.presence, "Presence unknown");
	assert.equal(row.live, false);
	assert.equal(row.activity, "No activity recorded");
	assert.equal(row.contactThread, "store/peer");
	const text = JSON.stringify(row.groups);
	assert.doesNotMatch(
		text,
		/Land step 5|Build Threads and Efforts|Scope/,
		"a machine peer's full intent stays private",
	);
	assert.match(text, /Purpose-only view/);
	assert.equal(view.complete, false);
	assert.match(view.coverage[0] ?? "", /incomplete \(scan limit hit\)/);
	assert.match(view.coverage[1] ?? "", /not reached|did not reach/);
});

it("observes and messages through its services, and messages only an effort the last read listed as live", async () => {
	const calls: unknown[] = [];
	const efforts = new AppEfforts({
		awareness: async () =>
			awareness([effort(), effort({ id: "22222222-2222-4222-8222-222222222222", liveness: "unknown" })]),
		observe: async (id) => {
			calls.push(["observe", id]);
			return "Recorded activity";
		},
		submit: async (id, text) => {
			calls.push(["submit", id, text]);
			return {};
		},
	});
	await assert.rejects(efforts.message("11111111-1111-4111-8111-111111111111", "Hi"), /Pi session is open/);
	await efforts.read();
	assert.deepEqual(await efforts.observe("22222222-2222-4222-8222-222222222222"), { text: "Recorded activity" });
	await assert.rejects(efforts.message("22222222-2222-4222-8222-222222222222", "Hi"), /Pi session is open/);
	await assert.rejects(efforts.message("11111111-1111-4111-8111-111111111111", "  "), /Write a message first/);
	await assert.rejects(efforts.observe(""), /identity is missing/);
	assert.match(
		(await efforts.message("11111111-1111-4111-8111-111111111111", "Hi")).text,
		/Delivery does not prove action/,
	);
	assert.deepEqual(calls, [
		["observe", "22222222-2222-4222-8222-222222222222"],
		["submit", "11111111-1111-4111-8111-111111111111", "Hi"],
	]);
});
