import { isolateMachineSettings } from "./settings-fixture.mts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { type JsonObject, type Tool, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import memory from "./index.ts";
import { memorySearchOutputSchema } from "./search-output.ts";

const searchOutput = compile(memorySearchOutputSchema);

isolateMachineSettings();

interface Registered {
	name: string;
	description: string;
	parameters: unknown;
	outputSchema?: unknown;
	promptGuidelines?: string[];
	execute(
		id: string,
		args: unknown,
		signal: AbortSignal,
	): Promise<{
		content: Array<{ type: string; text: string }>;
		details: Record<string, unknown>;
		structuredContent?: JsonObject;
		isError?: boolean;
	}>;
	renderCall: unknown;
	renderResult: unknown;
}
function tools() {
	const all = new Map<string, Registered>();
	memory({
		registerTool: (tool: Registered) => all.set(tool.name, tool),
		on: () => () => {},
		events: { emit: () => {}, on: () => () => {} },
	} as unknown as ExtensionAPI);
	return all;
}
function argumentsFor(tool: Registered, args: JsonObject) {
	return validateToolArguments(tool as unknown as Tool, {
		type: "toolCall",
		id: "test",
		name: tool.name,
		arguments: args,
	});
}
function call(tool: Registered, args: JsonObject, signal = new AbortController().signal) {
	return tool.execute("test", argumentsFor(tool, args), signal);
}
const input = {
	slug: "editor-choice",
	title: "Editor choice",
	tags: ["editor"],
	summary: "Use editor A.",
	details: "A confirmed durable preference.",
	sources: "- Operator statement today.",
	verified: true,
	reviewPolicy: "on-change",
};

test("factory registers only the memory jobs, with native cards", () => {
	const all = tools();
	assert.deepEqual(
		[...all.keys()],
		["memory_search", "memory_read", "memory_history", "memory_write", "memory_edit", "memory_review", "memory_retire"],
	);
	for (const tool of all.values()) {
		assert.equal(typeof tool.renderCall, "function");
		assert.equal(typeof tool.renderResult, "function");
	}
	assert.equal(all.get("memory_search")?.outputSchema, memorySearchOutputSchema);
	for (const tool of all.values()) {
		if (tool.name !== "memory_search") assert.equal(tool.outputSchema, undefined);
	}
});

test("adapter refuses all corpus operations on invalid configuration", async (t) => {
	const document = process.env.PI_HARNESS_FILE as string;
	const root = join(process.env.PI_CODING_AGENT_DIR as string, "memory");
	t.after(() => {
		delete process.env.PI_MEMORY_DIR;
		rmSync(document, { force: true });
		rmSync(root, { recursive: true, force: true });
	});
	const all = tools();
	const subject = { slug: input.slug, expectedDigest: "a".repeat(64) };
	const cases: Record<string, JsonObject> = {
		memory_search: {},
		memory_read: { slug: "README" },
		memory_history: { slug: input.slug },
		memory_write: input,
		memory_review: { ...subject, outcome: "confirmed", sources: "Current source." },
		memory_retire: { ...subject, reason: "Withdrawn.", sources: "Operator statement." },
		memory_edit: { ...subject, verified: false, edits: [{ oldText: "old", newText: "new" }] },
	};
	assert.deepEqual(Object.keys(cases).sort(), [...all.keys()].sort());
	const refuses = async (reason: RegExp) => {
		for (const [name, args] of Object.entries(cases))
			await assert.rejects(call(all.get(name) as Registered, args), reason);
		assert.equal(existsSync(root), false);
	};
	for (const value of ["", "relative"]) {
		process.env.PI_MEMORY_DIR = value;
		await refuses(/selected memory\.dir or PI_MEMORY_DIR is invalid/);
	}
	delete process.env.PI_MEMORY_DIR;
	writeFileSync(document, "{");
	await refuses(/machine settings document is invalid or unavailable/);
	writeFileSync(document, JSON.stringify({ version: 1, memory: "invalid" }));
	await refuses(/memory section of the machine settings document is invalid/);
	writeFileSync(document, JSON.stringify({ version: 1, memory: { dir: "relative" } }));
	await refuses(/selected memory\.dir or PI_MEMORY_DIR is invalid/);
	mkdirSync(root);
	writeFileSync(join(root, "README.md"), "# Memory corpus\n");
	process.env.PI_MEMORY_DIR = root;
	writeFileSync(document, JSON.stringify({ version: 1, memory: "invalid" }));
	assert.match(
		(await call(all.get("memory_read") as Registered, { slug: "README" })).content[0].text,
		/# Memory corpus/,
	);
	assert.equal(existsSync(join(root, "editor-choice.md")), false);
});

test("the ordinary default stays absent until a valid first write and creates a private corpus", async (t) => {
	const root = join(process.env.PI_CODING_AGENT_DIR as string, "memory");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const all = tools();
	const writer = all.get("memory_write") as Registered;
	const searcher = all.get("memory_search") as Registered;
	assert.equal((await call(searcher, {})).details.corpusEmpty, true);
	await assert.rejects(call(all.get("memory_read") as Registered, { slug: "README" }), /no note exists yet/);
	assert.equal(existsSync(root), false);
	const invalid = await call(writer, { ...input, title: " " });
	assert.equal(invalid.isError, true);
	assert.equal(existsSync(root), false);
	const update = await call(writer, { ...input, expectedDigest: "a".repeat(64) });
	assert.equal(update.isError, true);
	assert.match(String(update.details.error), /Update target does not exist/);
	assert.equal(existsSync(root), false);
	const written = await call(writer, input);
	assert.deepEqual(written.details.written, ["README.md", "editor-choice.md"]);
	assert.equal(statSync(root).mode & 0o777, 0o700);
	assert.equal((await call(searcher, {})).details.totalNotes, 1);
});

test("registered jobs round-trip source evidence and serialize concurrent updates", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "memory-adapter-"));
	const old = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = root;
	t.after(() => {
		if (old === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = old;
		rmSync(root, { recursive: true, force: true });
	});
	const all = tools();
	const writer = all.get("memory_write") as Registered;
	const first = await call(writer, input);
	assert.match(first.content[0].text, /Memory updated: editor-choice.md/);
	assert.doesNotMatch(first.content[0].text, /Memory updated: README\.md/);
	for (const query of ["", " ", [""]])
		await assert.rejects(call(all.get("memory_search") as Registered, { query }), /omit query to browse/);
	await assert.rejects(call(all.get("memory_search") as Registered, { query: "editor", limit: 26 }), /limit/);
	const search = await call(all.get("memory_search") as Registered, {
		query: ["editor choice", "durable preference"],
		limit: 3,
	});
	assert.ok(JSON.stringify(search.details).includes("editor-choice"));
	const requests: JsonObject[] = [
		{},
		{ query: "editor" },
		{ query: ["editor choice", "durable preference"] },
		{ query: ["editor choice", "durable preference"], detail: true },
		{ query: "absenttoken" },
	];
	for (const args of requests) {
		const page = await call(all.get("memory_search") as Registered, args);
		assert.deepEqual(searchOutput.errors(page.structuredContent), []);
		assert.equal(page.structuredContent, page.details);
		assert.equal(JSON.parse(page.content[0].text).nextCursor, page.structuredContent?.nextCursor);
		assert.ok(Buffer.byteLength(JSON.stringify(page.structuredContent)) + 1 <= 48 * 1024);
		assert.deepEqual(Object.keys(page).sort(), ["content", "details", "structuredContent"]);
		assert.equal(page.details.detail, args.detail ?? false);
		const note = (page.details.notes as JsonObject[])[0];
		if (note && args.detail === true) {
			assert.ok(Array.isArray(note.formulations));
			assert.equal((note.freshness as JsonObject).policy, "on-change");
		} else if (note) {
			assert.equal(note.formulations, undefined);
			assert.equal(note.freshness, undefined);
			assert.equal(note.matched, undefined);
			if (args.query) {
				assert.equal(page.details.pageSize, 5);
				assert.match(String(note.digest), /^[a-f0-9]{64}$/);
				assert.ok(note.sourceMatch);
			}
		}
	}
	const structured = search.structuredContent;
	assert.ok(structured);
	assert.deepEqual(searchOutput.errors(structured), []);
	for (const invalid of [
		{ ...structured, nextCursor: 17 },
		{ ...structured, privateSource: "not public" },
		{ ...structured, notes: [{ slug: "incomplete" }] },
		{ ...structured, notes: [{ ...(structured.notes as JsonObject[])[0], digest: "not-a-digest" }] },
		{ ...structured, notes: [{ ...(structured.notes as JsonObject[])[0], sourceBuffer: "not public" }] },
	])
		assert.equal(searchOutput.check(invalid), false);
	await assert.rejects(
		call(all.get("memory_search") as Registered, {}, AbortSignal.abort()),
		/Memory retrieval cancelled/,
	);
	const read = await call(all.get("memory_read") as Registered, {
		slug: input.slug,
		digest: first.details.digest as string,
	});
	assert.ok(JSON.stringify(read.details).includes("Use editor A."));
	assert.equal(read.details.hasMore, false);
	assert.equal(read.details.nextOffset, null);
	const updates = await Promise.allSettled([
		call(writer, { ...input, summary: "Use editor B.", expectedDigest: first.details.digest as string }),
		call(writer, { ...input, summary: "Use editor C.", expectedDigest: first.details.digest as string }),
	]);
	const current = updates.find((result) => result.status === "fulfilled" && !result.value.isError);
	const failed = updates.find((result) => result.status === "fulfilled" && result.value.isError);
	assert.ok(current?.status === "fulfilled" && failed?.status === "fulfilled");
	assert.deepEqual(failed.value.details.written, []);
	assert.match(failed.value.content[0].text, /digest changed/);
	const replacement = await call(writer, {
		...input,
		slug: "new-editor",
		supersedes: [{ slug: input.slug, digest: current.value.details.digest as string }],
	});
	assert.match(replacement.content[0].text, /Memory updated: new-editor.md/);
	assert.match(replacement.content[0].text, /Memory updated: editor-choice.md/);
	assert.match(readFileSync(join(root, "editor-choice.md"), "utf8"), /superseded_by: "new-editor"/);
});

test("schema rejects empty payloads, excess formulations and unbounded pages", () => {
	const all = tools();
	assert.throws(() => call(all.get("memory_write") as Registered, { slug: "empty" }));
	assert.throws(() => call(all.get("memory_search") as Registered, { query: ["a", "b", "c", "d"] }));
	assert.throws(() => call(all.get("memory_search") as Registered, { limit: 513 }));
	assert.throws(() => call(all.get("memory_read") as Registered, { slug: "one", offset: -1 }));
	assert.throws(() => call(all.get("memory_read") as Registered, { slug: "one", digest: "A".repeat(64) }));
	const editor = all.get("memory_edit") as Registered;
	const edit = {
		slug: "one",
		expectedDigest: "a".repeat(64),
		verified: false,
		edits: [{ oldText: "old", newText: "" }],
	};
	for (const args of [
		{ slug: "one", edits: edit.edits },
		{ ...edit, edits: [] },
		{ ...edit, edits: Array.from({ length: 33 }, () => edit.edits[0]) },
		{ ...edit, edits: [{ oldText: "", newText: "new" }] },
		{ ...edit, expectedDigest: "bad" },
	])
		assert.throws(() => call(editor, args));
});

test("lifecycle schemas reject unsupported policies and unbounded metadata", () => {
	const all = tools();
	const reviewer = all.get("memory_review") as Registered;
	const retire = all.get("memory_retire") as Registered;
	const review = { slug: "one", expectedDigest: "a".repeat(64), outcome: "confirmed", sources: "Source." };
	for (const args of [
		{ ...review, expectedDigest: "bad" },
		{ ...review, outcome: "automatic" },
		{ ...review, sources: "" },
		{ ...review, sources: "s".repeat(1501) },
		{ ...review, reason: "r".repeat(601) },
		{ ...review, reactivate: false },
		{ ...review, reviewPolicy: "monthly" },
		{ ...review, reviewAfter: "tomorrow" },
	])
		assert.throws(() => argumentsFor(reviewer, args));
	const retireCases: JsonObject[] = [
		{ slug: "one", expectedDigest: "a".repeat(64), sources: "Source." },
		{ slug: "one", expectedDigest: "a".repeat(64), reason: "", sources: "Source." },
	];
	for (const args of retireCases) assert.throws(() => argumentsFor(retire, args));
	assert.throws(() => argumentsFor(all.get("memory_search") as Registered, { includeRetired: "yes" }));
	const writer = all.get("memory_write") as Registered;
	const { reviewPolicy, ...unclassified } = input;
	for (const args of [unclassified, { ...input, reviewPolicy: null }, { ...input, reviewPolicy: "monthly" }])
		assert.throws(() => argumentsFor(writer, args), /reviewPolicy/);
	assert.equal(argumentsFor(writer, input).reviewPolicy, reviewPolicy);
	const nullable = argumentsFor(reviewer, { ...review, reviewPolicy: null, reviewAfter: null });
	assert.equal(nullable.reviewPolicy, null);
	assert.equal(nullable.reviewAfter, null);
});

test("review and retirement adapters share receipts, preserve signals, and serialize with writers", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "memory-lifecycle-adapter-"));
	const old = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = root;
	t.after(() => {
		if (old === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = old;
		rmSync(root, { recursive: true, force: true });
	});
	const all = tools();
	const writer = all.get("memory_write") as Registered;
	const reviewer = all.get("memory_review") as Registered;
	const retire = all.get("memory_retire") as Registered;
	const first = await call(writer, { ...input, reviewPolicy: "before-use", reviewAfter: "2000-01-01" });
	const review = {
		slug: input.slug,
		expectedDigest: first.details.digest as string,
		outcome: "unresolved",
		reason: "The current source differs.",
		sources: "Synthetic source comparison.",
	};
	const reviewResults = await Promise.allSettled([
		call(reviewer, review),
		call(all.get("memory_edit") as Registered, {
			slug: input.slug,
			expectedDigest: first.details.digest as string,
			verified: false,
			edits: [{ oldText: "Use editor A.", newText: "Use editor B." }],
		}),
	]);
	assert.equal(reviewResults[0].status, "fulfilled");
	assert.ok(reviewResults[1].status === "fulfilled" && reviewResults[1].value.isError);
	assert.deepEqual(reviewResults[1].value.details.written, []);
	assert.ok(reviewResults[0].status === "fulfilled" && !reviewResults[0].value.isError);
	const reviewed = reviewResults[0].value;
	assert.match(reviewed.content[0].text, /^Memory updated: editor-choice.md\n/);
	assert.deepEqual(reviewed.details.written, ["editor-choice.md"]);
	assert.deepEqual(reviewed.details.notWritten, []);
	assert.equal(reviewed.details.initialized, false);
	assert.equal((reviewed.details.captured as unknown[]).length, 1);
	const confirmed = await call(reviewer, {
		slug: input.slug,
		expectedDigest: reviewed.details.digest as string,
		outcome: "confirmed",
		sources: "Complete current source check.",
		reviewPolicy: null,
		reviewAfter: null,
	});
	const current = readFileSync(join(root, `${input.slug}.md`), "utf8");
	assert.match(current, /last_review:/);
	assert.doesNotMatch(current, /review_flag:|review_policy:|review_after:/);
	await call(writer, { ...input, slug: "editor-notes", summary: "See `editor-choice`." });
	const retirement = {
		slug: input.slug,
		expectedDigest: confirmed.details.digest as string,
		reason: "The operator withdrew the preference.",
		sources: "Synthetic operator withdrawal.",
	};
	const retireResults = await Promise.allSettled([
		call(retire, retirement),
		call(writer, { ...input, expectedDigest: confirmed.details.digest as string }),
	]);
	assert.equal(retireResults[0].status, "fulfilled");
	assert.ok(retireResults[1].status === "fulfilled" && retireResults[1].value.isError);
	assert.deepEqual(retireResults[1].value.details.written, []);
	assert.ok(retireResults[0].status === "fulfilled" && !retireResults[0].value.isError);
	const retired = retireResults[0].value;
	assert.match(retired.content[0].text, /^Memory updated: editor-choice.md\n/);
	assert.deepEqual(retired.details.written, ["editor-choice.md"]);
	assert.equal(retired.details.initialized, false);
	assert.deepEqual((retired.details.affectedReferences as { notes: string[] }).notes, ["editor-notes"]);
	assert.match(retired.content[0].text, /Review affected statements in this pass/);
	assert.deepEqual(JSON.parse(retired.content[0].text.split("\n").at(-1) as string).written, retired.details.written);
	const read = await call(all.get("memory_read") as Registered, { slug: "editor-notes" });
	assert.deepEqual(read.details.staleReferences, [{ slug: "editor-choice", status: "retired", supersededBy: null }]);
	assert.deepEqual(JSON.parse(read.content[0].text).staleReferences, read.details.staleReferences);
	const reactivation = {
		slug: input.slug,
		expectedDigest: retired.details.digest as string,
		outcome: "confirmed",
		sources: "Synthetic restored operator preference.",
		reactivate: true,
	};
	const abort = new AbortController();
	abort.abort();
	await assert.rejects(call(reviewer, reactivation, abort.signal), /abort|cancel/i);
	const restored = await call(reviewer, reactivation);
	await assert.rejects(
		call(retire, { ...retirement, expectedDigest: restored.details.digest as string }, abort.signal),
		/abort|cancel/i,
	);
	assert.match(readFileSync(join(root, `${input.slug}.md`), "utf8"), /status: "active"/);
});

test("edit adapter reports the receipt and notice and shares the write queue", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "memory-edit-adapter-"));
	const old = process.env.PI_MEMORY_DIR;
	process.env.PI_MEMORY_DIR = root;
	t.after(() => {
		if (old === undefined) delete process.env.PI_MEMORY_DIR;
		else process.env.PI_MEMORY_DIR = old;
		rmSync(root, { recursive: true, force: true });
	});
	const all = tools();
	const writer = all.get("memory_write") as Registered;
	const editor = all.get("memory_edit") as Registered;
	const first = await call(writer, input);
	const edit = {
		slug: input.slug,
		expectedDigest: first.details.digest as string,
		verified: false,
		edits: [{ oldText: "Use editor A.", newText: "Use editor B." }],
	};
	const results = await Promise.allSettled([
		call(editor, edit),
		call(writer, { ...input, summary: "Use editor C.", expectedDigest: first.details.digest as string }),
	]);
	assert.equal(results[0].status, "fulfilled");
	assert.ok(results[1].status === "fulfilled" && results[1].value.isError);
	assert.deepEqual(results[1].value.details.written, []);
	assert.ok(results[0].status === "fulfilled" && !results[0].value.isError);
	const result = results[0].value;
	assert.match(result.content[0].text, /^Memory updated: editor-choice.md\n/);
	assert.deepEqual(result.details.written, ["editor-choice.md"]);
	assert.deepEqual(result.details.notWritten, []);
	assert.equal(result.details.initialized, false);
	assert.equal(typeof result.details.digest, "string");
	assert.match(readFileSync(join(root, "editor-choice.md"), "utf8"), /Use editor B\./);
	const stale = await call(editor, edit);
	assert.equal(stale.isError, true);
	assert.match(stale.content[0].text, /digest changed/);
	assert.deepEqual(stale.details.written, []);
});
