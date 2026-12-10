import assert from "node:assert/strict";
import { test } from "node:test";
import { doctor, doctorReport } from "./doctor.ts";
import type { Catalogue, Entry } from "./protocol.ts";

const entry = (id: string, fields: Partial<Entry>): Entry =>
	({
		id,
		group: id.startsWith("pi:") ? "pi" : "harness",
		kind: "setting",
		saved: {},
		diagnostics: [],
		...fields,
	}) as Entry;

const catalogue = (entries: Entry[], extra: Partial<Catalogue> = {}): Catalogue =>
	({ entries, owners: [], coverage: [], models: [{ id: "alpha/one" }, { id: "alpha/two" }], ...extra }) as Catalogue;

test("reports nothing for settings that match what this process loads", () => {
	const findings = doctor(
		catalogue([
			entry("pi:/theme", { saved: { global: { present: true, value: "dark" } } }),
			entry("harness:/team/model", { saved: { machine: { present: true, value: "alpha/two:high" } } }),
			entry("harness:/files/root", { saved: { machine: { present: true, value: "skills/dig" } } }),
		]),
	);
	assert.deepEqual(findings, []);
	assert.equal(doctorReport(findings), "Doctor found no settings drift.");
});

test("reports rejected, unowned, masked and unknown-model settings", () => {
	const findings = doctor(
		catalogue(
			[
				entry("pi:/stray", { kind: "unregistered", saved: { global: { present: true, value: 1 } } }),
				entry("harness:/team/limit", {
					diagnostics: ["The owner rejects the saved value."],
					env: { name: "PI_TEAM_LIMIT", set: true, secret: false },
					saved: { machine: { present: true, value: 99 } },
				}),
				entry("harness:/team/model", { saved: { machine: { present: true, value: { main: "alpha/gone" } } } }),
				entry("pi:/enabledModels", { saved: { global: { present: true, value: ["beta/x", "alpha/*"] } } }),
				entry("harness:/team/unset", { env: { name: "PI_TEAM_UNSET", set: true, secret: false } }),
			],
			{
				owners: [
					{ owner: "gone", group: "harness", state: "absent", section: true, detail: "No loaded extension owns gone." },
				],
			},
		),
	);
	assert.deepEqual(
		findings.map((finding) => `${finding.where}: ${finding.problem}`),
		[
			"pi:/stray: Pi's settings schema does not declare this key.",
			"harness:/team/limit: The owner rejects the saved value.",
			"harness:/team/limit: PI_TEAM_LIMIT is set, so the saved value has no effect here.",
			"harness:/team/model: No authenticated model matches alpha/gone.",
			"pi:/enabledModels: No authenticated model matches beta/x.",
			"harness:/gone: No loaded extension owns gone.",
		],
	);
	assert.match(doctorReport(findings), /^Doctor found 6 settings problems:\n- pi:\/stray/);
});
