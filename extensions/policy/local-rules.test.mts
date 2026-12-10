import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fsPromises, { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { PACKAGE_CATALOG } from "./catalog.ts";
import {
	type CatalogEvent,
	type CatalogImportEvent,
	MAX_GUIDANCE_TEXT_BYTES,
	MAX_PENDING_PROPOSALS,
	MAX_RULE_ID_LENGTH,
	MAX_RULES,
	makeRuleAudit,
	namedDataRevision,
	type ProposalEvent,
	proposalRevision,
	RULES_FILE,
	type RuleEvent,
	RuleRegistry,
	reduceRuleEvents,
	ruleStoreHealthLine,
	validateLocalCandidate,
	validatePackageDefinitionRow,
	validateRuleEvent,
} from "./local-rules.ts";
import { preparedPolicyFor } from "./prepared.ts";
import {
	contentRevision,
	effectiveState,
	type PackageDefinitionRow,
	packageRowRevision,
	type SessionRuleAudit,
} from "./rule.ts";

const sessionAudit = (surface: "agent-tool" | "command" | "panel" = "command"): SessionRuleAudit => ({
	at: "2026-09-01T10:00:00.000Z",
	session: "session-1",
	model: "provider/model",
	surface,
});
const agent = { ...sessionAudit(), surface: "agent-tool" as const };
const row = (id: string, note = "Bound this command."): PackageDefinitionRow => {
	const value = {
		id,
		purpose: "Keep output bounded.",
		authority: "steer-or-block" as const,
		matcher: { kind: "code" as const, key: "routing.cat-read" },
		effect: "block" as const,
		note,
	};
	return { ...value, revision: packageRowRevision(value) };
};
const catalog = (...rows: PackageDefinitionRow[]): CatalogEvent => ({
	kind: "catalog",
	rows,
	audit: { surface: "package" },
});
const candidate = (id = "operator.scan") => ({
	id,
	purpose: "Keep search output bounded.",
	authority: "steer-or-block" as const,
	matcher: { kind: "declarative" as const, language: "command-shape/v1" as const, spec: { command: "scan" } },
	note: "Prefer bounded search.",
	suggestion: { command: "scan", flags: ["--limit"] },
	scope: { models: ["provider/model"], cwdPrefixes: ["/work"] },
});
const proposal = (ruleId: string): ProposalEvent => {
	const { id: _id, ...value } = candidate(ruleId);
	return {
		kind: "proposal",
		id: randomUUID(),
		operation: "add",
		ruleId,
		candidate: value,
		reason: "Bound output.",
		audit: agent,
	};
};
async function directory(t: TestContext): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "policy-rules-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return join(root, "store");
}
const registry = (dir: string, rows: PackageDefinitionRow[] = []) =>
	new RuleRegistry(dir, { catalog: rows, onNotice: assert.fail });
async function events(dir: string): Promise<RuleEvent[]> {
	return (await readFile(join(dir, RULES_FILE), "utf8"))
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => validateRuleEvent(JSON.parse(line)));
}
async function _importRows(reg: RuleRegistry, selection = "--all") {
	return reg.importCatalog(selection, (await reg.planImport(selection)).revision, sessionAudit());
}

describe("byte-identified rule reductions", () => {
	it("refreshes availability and isolates nested records, pending proposals, and data", async (t) => {
		const dir = await directory(t);
		let available = true;
		const reg = new RuleRegistry(dir, {
			catalog: [row("sample.rule")],
			matcherAvailable: () => available,
			onNotice: assert.fail,
		});
		await reg.proposeAdd(candidate(), "Bound output.", agent);
		const data = {
			name: "sample",
			kind: "table" as const,
			source: "test",
			capturedAt: 1,
			rows: [{ key: "key", value: "original" }],
		};
		await reg.setData({ ...data, revision: namedDataRevision(data) }, null, sessionAudit());
		const original = await reg.snapshot();
		const returned = await reg.snapshot();
		const record = returned.records.get("sample.rule");
		assert.ok(record);
		record.definition.note = "changed by caller";
		returned.records.clear();
		const pending = returned.pending[0];
		assert.ok(pending.candidate?.suggestion);
		pending.candidate.suggestion.flags?.push("--changed");
		returned.pending.length = 0;
		const binding = returned.data.get("sample");
		assert.ok(binding?.kind === "table");
		binding.rows[0].value = "changed by caller";
		returned.data.clear();
		assert.deepEqual(await reg.snapshot(), original);
		available = false;
		assert.equal((await reg.snapshot()).records.get("sample.rule")?.matcherAvailable, false);
		available = true;
		assert.equal((await reg.snapshot()).records.get("sample.rule")?.matcherAvailable, true);
	});
	it("copies proposals and data only when inspected, once per snapshot", async (t) => {
		const reg = registry(await directory(t));
		await reg.proposeAdd(candidate(), "Bound output.", agent);
		const data = {
			name: "sample",
			kind: "table" as const,
			source: "test",
			capturedAt: 1,
			rows: [{ key: "key", value: "original" }],
		};
		await reg.setData({ ...data, revision: namedDataRevision(data) }, null, sessionAudit());
		await reg.snapshot();
		const copy = t.mock.method(globalThis, "structuredClone");
		const snapshot = await reg.snapshot();
		preparedPolicyFor(snapshot);
		assert.equal(copy.mock.callCount(), 0);
		assert.equal(snapshot.pending.length, 1);
		assert.equal(snapshot.pending, snapshot.pending);
		assert.equal(snapshot.data.get("sample")?.rows[0].value, "original");
		assert.equal(snapshot.data, snapshot.data);
		assert.equal(copy.mock.callCount(), 2);
	});
	it("keeps uninspected snapshot fields bound to their captured store bytes", async (t) => {
		const reg = registry(await directory(t));
		const first = await reg.proposeAdd(candidate(), "Bound output.", agent);
		const data = {
			name: "sample",
			kind: "table" as const,
			source: "test",
			capturedAt: 1,
			rows: [{ key: "key", value: "original" }],
		};
		const originalData = { ...data, revision: namedDataRevision(data) };
		await reg.setData(originalData, null, sessionAudit());
		const before = await reg.snapshot();
		await reg.proposeAdd(candidate("operator.other"), "Bound output.", agent);
		const changed = { ...data, rows: [{ key: "key", value: "replacement" }] };
		await reg.setData({ ...changed, revision: namedDataRevision(changed) }, originalData.revision, sessionAudit());
		const after = await reg.snapshot();
		assert.equal(after.pending.length, 2);
		assert.equal(after.data.get("sample")?.rows[0].value, "replacement");
		assert.deepEqual(
			before.pending.map(({ id }) => id),
			[first.id],
		);
		const binding = before.data.get("sample");
		assert.ok(binding);
		assert.equal(binding.rows[0].value, "original");
		binding.rows[0].value = "caller change";
		assert.equal((await reg.snapshot()).data.get("sample")?.rows[0].value, "replacement");
	});
	it("reuses one prepared generation until bytes or matcher availability change", async (t) => {
		const dir = await directory(t);
		let available = true;
		const reg = new RuleRegistry(dir, {
			catalog: [row("sample.rule")],
			matcherAvailable: () => available,
			onNotice: assert.fail,
		});
		const first = preparedPolicyFor(await reg.snapshot());
		assert.ok(first.revision);
		assert.equal(first.rules.length, 1);
		assert.equal(preparedPolicyFor(await reg.snapshot()), first);
		available = false;
		const unavailable = preparedPolicyFor(await reg.snapshot());
		assert.notEqual(unavailable, first);
		assert.equal(unavailable.rules.length, 0);
		assert.equal(unavailable.records.get("sample.rule")?.matcherAvailable, false);
		available = true;
		const restored = preparedPolicyFor(await reg.snapshot());
		assert.notEqual(restored, unavailable);
		assert.equal(restored.rules.length, 1);
	});
	it("keeps the prepared generation apart from mutable public snapshot copies", async (t) => {
		const dir = await directory(t);
		const reg = registry(dir, [row("sample.rule", "Bound note.")]);
		const snapshot = await reg.snapshot();
		const policy = preparedPolicyFor(snapshot);
		const record = snapshot.records.get("sample.rule");
		assert.ok(record);
		record.definition.note = "changed by caller";
		snapshot.records.clear();
		assert.equal(policy.records.get("sample.rule")?.definition.note, "Bound note.");
		assert.match(JSON.stringify(policy.compiled.get("sample.rule")?.program.action), /Bound note/);
	});
	it("checks private file permissions again for identical cached bytes", async (t) => {
		const dir = await directory(t);
		const reg = registry(dir, [row("sample.rule")]);
		await reg.snapshot();
		await reg.snapshot();
		await chmod(reg.path, 0o644);
		assert.equal((await reg.snapshot()).health.status, "degraded");
	});
});

describe("strict rule events", () => {
	it("validates closed candidates, ids, scope, reasons, and guidance bytes", () => {
		assert.equal(validateLocalCandidate(candidate()).id, "operator.scan");
		const max = `a${"b".repeat(MAX_RULE_ID_LENGTH - 1)}`;
		assert.equal(validateLocalCandidate(candidate(max)).id, max);
		assert.throws(() => validateLocalCandidate(candidate(`${max}b`)), /between 1 and 80/);
		assert.throws(() => validateLocalCandidate({ ...candidate(), extra: true }), /unknown field/);
		assert.throws(
			() => validateLocalCandidate({ ...candidate(), matcher: { kind: "code", key: "../predicate" } }),
			/rule id/,
		);
		assert.throws(
			() => validateLocalCandidate({ ...candidate(), note: "x".repeat(MAX_GUIDANCE_TEXT_BYTES + 1) }),
			/guidance/,
		);
		assert.throws(() => validateLocalCandidate({ ...candidate(), scope: { cwdPrefixes: ["relative"] } }), /absolute/);
		assert.throws(() => validateRuleEvent({ ...proposal("operator.one"), reason: "" }), /reason/);
		assert.throws(() => validateRuleEvent({ ...proposal("operator.one"), surprise: true }), /unknown field/);
	});
	it("permits separate rule and predicate identities without arbitrary matcher fields", () => {
		const value = row("operator.read-file");
		assert.equal(validatePackageDefinitionRow(value).matcher.kind, "code");
		assert.equal(validateLocalCandidate({ ...candidate(), matcher: value.matcher }).matcher.kind, "code");
		assert.throws(
			() => validateLocalCandidate({ ...candidate(), matcher: { ...value.matcher, path: "/code" } }),
			/unknown field/,
		);
		for (const installed of PACKAGE_CATALOG) validatePackageDefinitionRow(installed);
	});
	it("retains the current initial catalog shape and rejects repeated package authority", () => {
		assert.deepEqual(validateRuleEvent(catalog()), catalog());
		assert.throws(() => validateRuleEvent(catalog(row("operator.a"), row("operator.a"))), /unique/);
		assert.throws(() => reduceRuleEvents([catalog(), catalog(row("operator.a"))]), /first event/);
	});
	it("ignores agent approvals, overrides, and direct retirement", () => {
		const add = proposal("operator.one");
		const initial = row("operator.initial");
		const reduced = reduceRuleEvents([
			catalog(initial),
			add,
			{ kind: "decision", id: randomUUID(), proposalId: add.id, decision: "approved", effect: "block", audit: agent },
			{
				kind: "override",
				id: randomUUID(),
				ruleId: initial.id,
				operation: "set",
				override: { state: "disabled", reason: "Pause.", audit: agent, againstDefinitionRevision: initial.revision },
			},
			{ kind: "definition", id: randomUUID(), ruleId: initial.id, state: "retired", reason: "Retire.", audit: agent },
		]);
		assert.equal(reduced.records.has(add.ruleId), false);
		assert.equal(reduced.pending.length, 1);
		const active = reduced.records.get(initial.id);
		assert.ok(active);
		assert.equal(effectiveState(active), "active");
	});
	it("retains the explicit audit source and exact time", () => {
		assert.deepEqual(
			makeRuleAudit(
				{ sessionManager: { getSessionId: () => "s2" }, model: { provider: "provider", id: "model" } },
				"panel",
				new Date("2026-10-01T00:00:00Z"),
			),
			{ at: "2026-10-01T00:00:00.000Z", session: "s2", model: "provider/model", surface: "panel" },
		);
	});
});

describe("starter catalog ownership", () => {
	it("performs no filesystem work in the constructor", async (t) => {
		const dir = await directory(t);
		registry(dir, [row("operator.a")]);
		await assert.rejects(stat(dir), /ENOENT/);
	});
	it("publishes exactly one complete private seed under concurrent starters", async (t) => {
		const dir = await directory(t);
		const a = row("operator.a");
		const b = row("operator.b");
		const snapshots = await Promise.all(
			Array.from({ length: 24 }, (_, index) => registry(dir, index % 2 ? [a, b] : [b, a]).snapshot()),
		);
		for (const snapshot of snapshots) {
			assert.equal(snapshot.records.size, 2);
			assert.equal(snapshot.health.incompleteFinalLine, undefined);
		}
		assert.deepEqual(await events(dir), [catalog(a, b)]);
		assert.deepEqual(await readdir(dir), [RULES_FILE]);
		assert.equal((await stat(join(dir, RULES_FILE))).mode & 0o777, 0o600);
		assert.equal((await stat(dir)).mode & 0o777, 0o700);
	});
	it("preserves intentionally empty existing files and empty seed events", async (t) => {
		for (const content of ["", `${JSON.stringify(catalog())}\n`]) {
			const dir = await directory(t);
			await mkdir(dir, { mode: 0o700 });
			await writeFile(join(dir, RULES_FILE), content, { mode: 0o600 });
			assert.equal((await registry(dir, [row("operator.a")]).snapshot()).records.size, 0);
			assert.equal(await readFile(join(dir, RULES_FILE), "utf8"), content);
		}
	});
});

describe("atomic explicit catalog import", () => {
	it("binds selected source rows and target identity, rejecting stale or agent authority", async (t) => {
		const dir = await directory(t);
		const a = row("operator.a");
		const reg = registry(dir, [a]);
		const plan = await reg.planImport(a.id);
		await reg.disable(a.id, "Target changed.", sessionAudit());
		await assert.rejects(reg.importCatalog(a.id, plan.revision, sessionAudit()), /revision changed/);
		const fresh = await reg.planImport(a.id);
		await assert.rejects(reg.importCatalog(a.id, fresh.revision, agent), /operator surface/);
		const changed = registry(dir, [row(a.id, "New source.")]);
		await assert.rejects(changed.importCatalog(a.id, fresh.revision, sessionAudit()), /revision changed/);
		const forged: CatalogImportEvent = {
			kind: "import",
			id: randomUUID(),
			rows: fresh.rows,
			targets: fresh.targets,
			revision: fresh.revision,
			audit: agent,
		};
		assert.equal(reduceRuleEvents([...(await events(dir)), forged]).records.get(a.id)?.source.kind, "package");
		await assert.rejects(changed.writeEvent({ ...forged, audit: sessionAudit() }), /import source/);
		assert.throws(() => validateRuleEvent({ ...forged, revision: "000000000000" }), /complete plan/);
		assert.throws(() => validateRuleEvent({ ...forged, extra: true }), /unknown field/);
	});
	it("binds retirement even though the behavior revision remains unchanged", async (t) => {
		const dir = await directory(t);
		const a = row("operator.a");
		const reg = registry(dir, [a]);
		const plan = await reg.planImport(a.id);
		await reg.retire(a.id, "Retire.", sessionAudit());
		assert.equal((await reg.snapshot()).records.get(a.id)?.definition.revision, a.revision);
		await assert.rejects(reg.importCatalog(a.id, plan.revision, sessionAudit()), /revision changed/);
	});
	it("allows a seeded rule edit at full capacity without a separate origin quota", async (t) => {
		const dir = await directory(t);
		const rows = Array.from({ length: MAX_RULES }, (_, index) => row(`rule.n-${index}`));
		const reg = registry(dir, rows);
		const edit = await reg.proposeReplace(candidate(rows[0].id), rows[0].revision, "Edit one rule.", agent);
		await reg.decide(edit.id, "approved", "steer", sessionAudit(), proposalRevision(edit));
		assert.equal((await reg.snapshot()).records.size, MAX_RULES);
		await assert.rejects(reg.proposeAdd(candidate("rule.additional"), "Add another.", agent), /already contains/);
	});
});

describe("unreadable and partial stores", () => {
	it("leaves incompatible stores unchanged without fallback rules or writes", async (t) => {
		for (const bytes of [
			'{"kind":"broken"}\n',
			`${JSON.stringify(catalog())}\n${JSON.stringify(catalog(row("operator.a")))}\n`,
			`${JSON.stringify({ kind: "catalog", rows: [{ id: "operator.a", domain: "shell" }], audit: { surface: "package" } })}\n`,
		]) {
			const dir = await directory(t);
			await mkdir(dir, { mode: 0o700 });
			await writeFile(join(dir, RULES_FILE), bytes, { mode: 0o600 });
			const notices: string[] = [];
			const reg = new RuleRegistry(dir, { catalog: [row("operator.a")], onNotice: (notice) => notices.push(notice) });
			const snapshot = await reg.snapshot();
			assert.equal(snapshot.health.status, "degraded");
			assert.equal(snapshot.records.size, 0);
			assert.match(ruleStoreHealthLine(snapshot.health), /No rules are active/);
			await assert.rejects(reg.proposeAdd(candidate(), "Add rule.", agent), /writes are refused/);
			assert.equal(await readFile(reg.path, "utf8"), bytes);
			await reg.snapshot();
			assert.equal(notices.length, 1);
		}
	});
	it("rejects retired facts shapes during replay without fallback rules or writes", async (t) => {
		const dir = await directory(t);
		await mkdir(dir, { mode: 0o700 });
		const invalid = {
			kind: "proposal",
			id: randomUUID(),
			operation: "add",
			ruleId: "operator.retired",
			reason: "Bound output.",
			audit: agent,
			candidate: {
				purpose: "Keep search output bounded.",
				authority: "steer-or-block",
				matcher: {
					kind: "declarative",
					language: "facts/v1",
					spec: {
						phase: "input",
						when: { op: "matches-schema", path: ["input"], schemaData: "shape" },
						action: { kind: "deny" },
						onUnavailable: "skip",
					},
				},
				note: "Prefer bounded search.",
			},
		};
		const bytes = `${JSON.stringify(catalog())}\n${JSON.stringify(invalid)}\n`;
		await writeFile(join(dir, RULES_FILE), bytes, { mode: 0o600 });
		const notices: string[] = [];
		const reg = new RuleRegistry(dir, { catalog: [], onNotice: (notice) => notices.push(notice) });
		const snapshot = await reg.snapshot();
		assert.equal(snapshot.health.status, "degraded");
		assert.equal(snapshot.records.size, 0);
		assert.equal(snapshot.pending.length, 0);
		assert.match(snapshot.health.repair ?? "", /Use the harness skill for repair guidance\./);
		assert.match(notices[0], /Use the harness skill for repair guidance\./);
		assert.match(ruleStoreHealthLine(snapshot.health), /No rules are active/);
		await assert.rejects(reg.proposeAdd(candidate(), "Add rule.", agent), /writes are refused/);
		assert.equal(await readFile(reg.path, "utf8"), bytes);
		await reg.snapshot();
		assert.equal(notices.length, 1);
	});
	it("reports a seed directory failure without publishing a store", async (t) => {
		const dir = await directory(t);
		await writeFile(dir, "not a directory", { mode: 0o600 });
		const reg = new RuleRegistry(dir, { catalog: [row("operator.a")], onNotice() {} });
		const snapshot = await reg.snapshot();
		assert.equal(snapshot.health.status, "degraded");
		assert.equal(snapshot.records.size, 0);
		assert.equal(snapshot.health.property, "directory type");
		assert.match(snapshot.health.repair ?? "", /Use the harness skill for repair guidance\./);
		assert.match(ruleStoreHealthLine(snapshot.health), /Use the harness skill for repair guidance\./);
		assert.equal(await readFile(dir, "utf8"), "not a directory");
		assert.deepEqual(await readdir(dirname(dir)), ["store"]);
	});
	it("cleans only its staged seed after publication failure and leaves the final path absent", async (t) => {
		const dir = await directory(t);
		await mkdir(dir, { mode: 0o700 });
		const retained = ".rules-seed-another-owner";
		await writeFile(join(dir, retained), "Retain another starter's file.", { mode: 0o600 });
		const failure = t.mock.method(fsPromises, "link", async () => {
			throw Object.assign(new Error("Seed publication refused"), { code: "EACCES" });
		});
		syncBuiltinESMExports();
		try {
			const snapshot = await new RuleRegistry(dir, { catalog: [row("operator.a")], onNotice() {} }).snapshot();
			assert.equal(snapshot.health.status, "degraded");
			assert.equal(snapshot.records.size, 0);
			assert.match(snapshot.health.message ?? "", /Seed publication refused/);
			await assert.rejects(stat(join(dir, RULES_FILE)), /ENOENT/);
			assert.deepEqual(await readdir(dir), [retained]);
		} finally {
			failure.mock.restore();
			syncBuiltinESMExports();
		}
	});

	it("attributes pending-capacity failure to the concrete event line", async (t) => {
		const dir = await directory(t);
		await mkdir(dir, { mode: 0o700 });
		const values = Array.from({ length: MAX_PENDING_PROPOSALS + 1 }, (_, index) => proposal(`operator.n-${index}`));
		await writeFile(join(dir, RULES_FILE), `${values.map((value) => JSON.stringify(value)).join("\n")}\n`, {
			mode: 0o600,
		});
		const snapshot = await new RuleRegistry(dir, { catalog: [], onNotice() {} }).snapshot();
		assert.equal(snapshot.health.line, MAX_PENDING_PROPOSALS + 1);
		assert.match(snapshot.health.repair ?? "", new RegExp(`remove line ${MAX_PENDING_PROPOSALS + 1}`));
	});
	it("refuses nonprivate existing files without permission repair or seeding", async (t) => {
		const dir = await directory(t);
		await mkdir(dir, { mode: 0o700 });
		await writeFile(join(dir, RULES_FILE), "", { mode: 0o600 });
		await chmod(join(dir, RULES_FILE), 0o644);
		const snapshot = await new RuleRegistry(dir, { catalog: [row("operator.a")], onNotice() {} }).snapshot();
		assert.equal(snapshot.health.property, "file mode");
		assert.equal(snapshot.records.size, 0);
		assert.equal((await stat(join(dir, RULES_FILE))).mode & 0o777, 0o644);
	});
	it("rejects malformed import identity lists and nonmatching content revisions", () => {
		const rows = [row("operator.a")];
		const targets = [{ id: rows[0].id, identity: null }];
		const event = {
			kind: "import",
			id: randomUUID(),
			rows,
			targets,
			revision: contentRevision({ rows, targets }),
			audit: sessionAudit(),
		};
		assert.equal(validateRuleEvent(event).kind, "import");
		assert.throws(() => validateRuleEvent({ ...event, targets: [] }), /targets/);
		assert.throws(
			() => validateRuleEvent({ ...event, targets: [{ id: "operator.other", identity: null }] }),
			/target ids/,
		);
		assert.throws(() => validateRuleEvent({ ...event, targets: [{ ...targets[0], identity: "bad" }] }), /identity/);
	});
});
