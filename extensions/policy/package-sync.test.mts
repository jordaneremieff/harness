import assert from "node:assert/strict";
import { test } from "node:test";
import { PACKAGE_CATALOG } from "./catalog.ts";
import { reduceRuleEvents, syncPackageRows } from "./local-rules.ts";
import { packageRowRevision } from "./rule.ts";

test("starter rows follow the installed package and local rows stay", () => {
	const [kept, changed, dropped] = PACKAGE_CATALOG;
	const { records } = reduceRuleEvents([
		{ kind: "catalog", rows: [kept, changed, dropped], audit: { surface: "package" } },
	]);
	const local = { ...records.get(kept.id), id: "local.rule", source: { kind: "local" } } as never;
	records.set("local.rule", local);
	const note = `${changed.note} Updated.`;
	const update = { ...changed, note, revision: packageRowRevision({ ...changed, note }) };
	const synced = syncPackageRows(records, [kept, update], () => true);
	assert.deepEqual([...synced.keys()].sort(), [kept.id, changed.id, "local.rule"].sort());
	assert.equal(synced.get(kept.id), records.get(kept.id));
	assert.equal(synced.get(changed.id)?.definition.note, note);
	assert.equal(synced.get(changed.id)?.definition.revision, update.revision);
	assert.equal(synced.get("local.rule"), local);
});
