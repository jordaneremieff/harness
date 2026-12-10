import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type AgentTool, runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { compile } from "@earendil-works/pi-schema";
import { type PublishOutcome, publish } from "./publish.ts";
import {
	createReadTool,
	READ_PAGE_BYTES,
	type ReadOutcome,
	ReadOutcomeSchema,
	readStored,
	readText,
	SEARCH_LIMITS,
} from "./read.ts";
import { digest, LIMITS, MarkdownStore, SAVED_PROOF_LIMITS } from "./store.ts";

async function fixture(run: (root: string, store: MarkdownStore) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "markdown-read-"));
	try {
		await run(root, new MarkdownStore(join(root, "store")));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
function saved(outcome: PublishOutcome) {
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	if (!outcome.ok) throw new Error("Expected success");
	return outcome;
}
function found(outcome: ReadOutcome) {
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	if (!outcome.ok || outcome.op !== "find") throw new Error("Expected a listing");
	return outcome;
}
function read(outcome: ReadOutcome) {
	assert.equal(outcome.ok, true, JSON.stringify(outcome));
	if (!outcome.ok || outcome.op !== "read") throw new Error("Expected a page");
	return outcome;
}
function failed(outcome: ReadOutcome, code: string) {
	assert.equal(outcome.ok, false);
	if (!outcome.ok) assert.equal(outcome.error.code, code);
}

test("finding lists the newest matching documents with honest coverage", () =>
	fixture(async (root, store) => {
		assert.deepEqual(found(await readStored(store, {})), {
			ok: true,
			op: "find",
			kind: "published",
			rows: [],
			matched: 0,
			scanned: 0,
			unreadable: 0,
			bounded: false,
			nextCursor: null,
		});
		const options = { cwd: root, store };
		const report = saved(await publish({ title: "Quarterly Report", text: "# Report" }, options));
		const notes = saved(await publish({ title: "Meeting notes", text: "# Notes" }, options));
		saved(await publish({ title: "Report appendix", text: "# Appendix" }, options));
		const all = found(await readStored(store, {}));
		assert.equal(all.matched, 3);
		assert.equal(all.rows.length, 3);
		assert.equal(all.rows[0]?.title, "Report appendix");
		const matching = found(await readStored(store, { query: "REPORT" }));
		assert.deepEqual(
			matching.rows.map((row) => row.title),
			["Report appendix", "Quarterly Report"],
		);
		assert.deepEqual(
			found(await readStored(store, { query: notes.documentId.slice(0, 10) })).rows.map((row) => row.id),
			[notes.documentId],
		);
		assert.equal(found(await readStored(store, { kind: "response" })).rows.length, 0);
		await mkdir(join(store.root, "documents", "md-ffffffffffffffffffff"));
		await writeFile(join(store.root, "documents", report.documentId, "document.json"), "{");
		const damaged = found(await readStored(store, {}));
		assert.equal(damaged.unreadable, 2);
		assert.equal(damaged.matched, 2);
		assert.equal(damaged.scanned, 4);
		assert.match(readText(damaged).header, /2 document directories are unreadable and not listed\./u);
		failed(await readStored(store, { revision: 1 }), "invalid");
		failed(await readStored(store, { document: notes.documentId, query: "x" }), "invalid");
	}));

test("snapshot listings skip healthy snapshots of the other kind", () =>
	fixture(async (_root, store) => {
		const input = {
			title: "Snapshot",
			source: "Exact source",
			contentOrigin: { kind: "tool" as const, capturedAt: new Date().toISOString() },
		};
		const response = await store.snapshot("response", "response", input);
		const file = await store.snapshot("file", "file", input);
		await mkdir(join(store.root, "snapshots", "md-ffffffffffffffffffff"));
		for (const snapshot of [response, file]) {
			const listing = found(await readStored(store, { kind: snapshot.document.kind }));
			assert.deepEqual(
				listing.rows.map((row) => row.id),
				[snapshot.document.id],
			);
			assert.equal(listing.unreadable, 1, "only the missing pointer is unreadable");
			assert.equal(listing.scanned, 3);
		}
	}));

test("literal title and source search preserve significant spaces and source line numbers", () =>
	fixture(async (_root, store) => {
		const input = {
			title: "A CAT publication",
			source: "first\ronly catfish here\r\nnow a CAT sleeps",
			contentOrigin: { kind: "tool" as const, capturedAt: new Date().toISOString() },
		};
		const yes = await store.create(input);
		await store.create({ ...input, title: "A catfish publication", source: "only catfish here" });
		assert.deepEqual(
			found(await readStored(store, { query: " Cat " })).rows.map((row) => row.id),
			[yes.document.id],
		);
		const matches = found(await readStored(store, { contains: " cAt " }));
		assert.deepEqual(
			matches.rows.map((row) => [row.id, row.excerpt]),
			[[yes.document.id, { line: 3, text: "now a CAT sleeps" }]],
		);
		assert.deepEqual(
			found(await readStored(store, { contains: "catfish" })).rows.find((row) => row.id === yes.document.id)?.excerpt,
			{ line: 2, text: "only catfish here" },
		);
	}));

test("a source search finds text in current revisions within stated bounds", () =>
	fixture(async (root, store) => {
		const options = { cwd: root, store };
		const alpha = saved(
			await publish({ title: "Alpha", text: "# Alpha\n\nThe migration plan uses ÄRGER as a code word.\n" }, options),
		);
		saved(await publish({ title: "Beta", text: "# Beta\n\nNothing relevant.\n" }, options));
		const gamma = saved(await publish({ title: "Gamma report", text: "# Gamma\n\nFirst.\n" }, options));
		saved(
			await publish(
				{
					title: "Gamma report",
					text: "# Gamma\n\nNow the migration is done.\n",
					document: gamma.documentId,
					expectedRevision: 1,
				},
				options,
			),
		);
		const hits = found(await readStored(store, { contains: "MIGRATION" }));
		assert.deepEqual(
			hits.rows.map((row) => [row.id, row.excerpt]),
			[
				[gamma.documentId, { line: 3, text: "Now the migration is done." }],
				[alpha.documentId, { line: 3, text: "The migration plan uses ÄRGER as a code word." }],
			],
		);
		assert.deepEqual(hits.search, {
			contains: "MIGRATION",
			candidates: 3,
			searched: 3,
			bytes: hits.search?.bytes ?? -1,
			complete: true,
			unreadable: 0,
		});
		assert.equal(hits.matched, 2);
		assert.deepEqual(
			found(await readStored(store, { contains: "ärger" })).rows.map((row) => row.id),
			[alpha.documentId],
		);
		assert.deepEqual(
			found(await readStored(store, { contains: "migration", query: "gamma" })).rows.map((row) => row.id),
			[gamma.documentId],
		);
		assert.equal(
			found(await readStored(store, { contains: "First." })).rows.length,
			0,
			"only the current revision is searched",
		);
		assert.match(readText(hits).header, /^Published documents contain "MIGRATION"\.\n/u);
		assert.match(
			readText(hits).header,
			/\nmd-[a-f0-9]{20} · revision 2 · .* · Gamma report\n {2}line 3: Now the migration is done\.\n/u,
		);
		await writeFile(join(store.root, "documents", alpha.documentId, "revisions", "1", "source.md"), "changed bytes");
		const damaged = found(await readStored(store, { contains: "migration" }));
		assert.equal(damaged.search?.unreadable, 1);
		assert.deepEqual(
			damaged.rows.map((row) => row.id),
			[gamma.documentId],
		);
		assert.match(readText(damaged).header, /1 document could not be read and was not searched\./u);
		failed(await readStored(store, { document: alpha.documentId, contains: "x" }), "invalid");
		failed(await readStored(store, { contains: " " }), "invalid");
		assert.equal(SEARCH_LIMITS.documents, 200);
	}));

test("source search pins candidate revisions across a concurrent publication", (t) =>
	fixture(async (root, store) => {
		const options = { cwd: root, store };
		const first = saved(await publish({ title: "Search document", text: "# Original\n\nneedle original.\n" }, options));
		const list = store.list.bind(store);
		t.mock.method(store, "list", async (params: Parameters<MarkdownStore["list"]>[0]) => {
			const candidates = await list(params);
			saved(
				await publish(
					{
						title: "Replacement title",
						text: `# Replacement\n\nneedle replacement.\n${"x".repeat(READ_PAGE_BYTES)}`,
						document: first.documentId,
						expectedRevision: 1,
					},
					options,
				),
			);
			return candidates;
		});
		const outcome = found(await readStored(store, { contains: "needle" }));
		assert.equal(outcome.matched, 1);
		assert.equal(outcome.search?.bytes, first.bytes);
		assert.deepEqual(
			outcome.rows.map(({ id, title, revision, bytes, digest, excerpt }) => ({
				id,
				title,
				revision,
				bytes,
				digest,
				excerpt,
			})),
			[
				{
					id: first.documentId,
					title: first.title,
					revision: 1,
					bytes: first.bytes,
					digest: first.digest,
					excerpt: { line: 3, text: "needle original." },
				},
			],
		);
		assert.equal(outcome.search?.complete, true);
		assert.equal(outcome.search?.unreadable, 0);
		assert.equal((await store.get(first.documentId)).document.revision, 2);
	}));

test("continued searches cover each matching document once across draft revisions", (t) =>
	fixture(async (_root, store) => {
		const input = {
			title: "Note",
			source: "shared phrase",
			contentOrigin: { kind: "tool" as const, capturedAt: new Date().toISOString() },
		};
		const ids: string[] = [];
		for (let index = 0; index < 23; index++)
			ids.push((await store.create({ ...input, title: `Note ${index}` })).document.id);

		await t.test("a title search continues in recent-update order even when an unseen draft moves", async () => {
			const params = { query: "Note" };
			const first = found(await readStored(store, params));
			assert.equal(first.rows.length, 20);
			assert.ok(first.nextCursor);
			const visited = first.rows.map(({ id }) => id);
			const pending = ids.find((id) => !visited.includes(id));
			assert.ok(pending);
			await store.update(visited[0], 1, { ...input, title: "Changed title" });
			await store.update(pending, 1, { ...input, title: "Revised note" });
			const args = { ...params, cursor: first.nextCursor };
			assert.ok(readText(first).header.includes(JSON.stringify(args)));
			const next = found(await readStored(store, args));
			assert.equal(next.nextCursor, null);
			assert.equal(next.earlierRevisionsChanged, true);
			assert.match(readText(next).header, /already examined.*changed/iu);
			assert.deepEqual(
				next.rows
					.map(({ id }) => id)
					.concat(visited)
					.sort(),
				[...ids].sort(),
			);
			assert.equal(next.rows[0]?.id, pending);
			assert.equal(next.rows[0]?.revision, 2);
		});

		await t.test("source matches continue past the row limit with the same literal filters", async () => {
			const params = { contains: "shared phrase" };
			const first = found(await readStored(store, params));
			assert.equal(first.rows.length, 20);
			assert.ok(first.nextCursor);
			for (const other of [
				{},
				{ ...params, query: "shared" },
				{ contains: "other" },
				{ ...params, kind: "file" as const },
				{ document: ids[0] },
			]) {
				failed(await readStored(store, { ...other, cursor: first.nextCursor }), "invalid");
			}
			const pending = ids.find((id) => first.rows.every((doc) => doc.id !== id));
			assert.ok(pending);
			const { document } = await store.get(pending);
			const updated = await store.update(pending, document.revision, { ...input, source: "A new shared phrase." });
			const next = found(await readStored(store, { ...params, cursor: first.nextCursor }));
			assert.equal(next.nextCursor, null);
			assert.equal(next.search?.searched, 3);
			assert.equal(next.rows[0]?.id, pending);
			assert.equal(next.rows[0]?.revision, updated.document.revision);
			assert.deepEqual(next.rows[0]?.excerpt, { line: 1, text: "A new shared phrase." });
			assert.deepEqual(
				first.rows
					.concat(next.rows)
					.map(({ id }) => id)
					.sort(),
				[...ids].sort(),
			);
		});

		await t.test("an equal-size inventory replacement invalidates the continuation", async () => {
			const params = { query: "Note" };
			const first = found(await readStored(store, params));
			assert.ok(first.nextCursor);
			await rm(join(store.root, "documents", ids[0]), { recursive: true });
			await store.create({ ...input, title: "Replacement note" });
			const changed = await readStored(store, { ...params, cursor: first.nextCursor });
			failed(changed, "inventory-changed");
			assert.match(readText(changed).header, /restart.*without.*cursor/iu);
		});
	}));

for (const [bound, count, size] of [
	["document", SEARCH_LIMITS.documents, 1],
	["byte", SEARCH_LIMITS.bytes / LIMITS.sourceBytes, LIMITS.sourceBytes],
] as const) {
	test(`an empty source page continues past its ${bound} limit`, (t) =>
		fixture(async (_root, store) => {
			const input = { title: "Note", contentOrigin: { kind: "tool" as const, capturedAt: new Date().toISOString() } };
			const miss = await store.create({ ...input, source: "x".repeat(size) });
			const hit = await store.create({ ...input, source: "needle" });
			const listing = await store.list();
			const documents = Array.from({ length: count }, (_, i) => ({
				...miss.document,
				id: `md-${i.toString(16).padStart(20, "0")}`,
			})).concat(hit.document);
			t.mock.method(store, "list", async () => ({
				...listing,
				documents,
				scanned: documents.length,
				matched: documents.length,
			}));
			const reads: string[] = [];
			t.mock.method(store, "get", async (id: string) => {
				reads.push(id);
				return id === hit.document.id
					? hit
					: { ...miss, document: { ...miss.document, id }, revision: { ...miss.revision, document: id } };
			});
			const first = found(await readStored(store, { contains: "needle" }));
			assert.deepEqual(first.rows, []);
			assert.equal(first.search?.searched, count);
			assert.equal(first.search?.bytes, count * size);
			assert.equal(first.search?.complete, false);
			assert.ok(first.nextCursor);
			const next = found(await readStored(store, { contains: "needle", cursor: first.nextCursor }));
			assert.deepEqual(
				next.rows.map(({ id }) => id),
				[hit.document.id],
			);
			assert.equal(next.search?.complete, true);
			assert.equal(next.nextCursor, null);
			assert.deepEqual(
				reads,
				documents.map(({ id }) => id),
			);
		}));
}

test("first-page show requests resolve the full identity and preserve explicit revisions without a launch", () =>
	fixture(async (root, store) => {
		const options = { cwd: root, store };
		const first = saved(await publish({ title: "Plan", text: "# First\n" }, options));
		saved(
			await publish({ title: "Plan", text: "# Second\n", document: first.documentId, expectedRevision: 1 }, options),
		);
		const before = await readdir(store.root);
		for (const revision of [undefined, 1, 2]) {
			const exact = read(await readStored(store, { document: first.documentId.slice(0, 9), revision }));
			assert.deepEqual(exact.show, {
				op: "show",
				document: first.documentId,
				...(revision === undefined ? {} : { revision }),
			});
			assert.ok(readText(exact).header.includes(`call markdown_live ${JSON.stringify(exact.show)}`));
		}
		assert.deepEqual(await readdir(store.root), before);
	}));

test("reading returns exact pages of a named revision and the steps to correct it", () =>
	fixture(async (root, store) => {
		const options = { cwd: root, store };
		const emoji = "\u{1F998}";
		const long = `# Long\n\n${"a".repeat(READ_PAGE_BYTES - 10)}${emoji}${"b".repeat(READ_PAGE_BYTES)}\r\nend`;
		const first = saved(await publish({ title: "Long document", text: long }, options));
		const page = read(await readStored(store, { document: first.documentId.slice(0, 9) }));
		assert.equal(page.documentId, first.documentId);
		assert.equal(page.revision, 1);
		assert.equal(page.currentRevision, 1);
		assert.equal(page.digest, first.digest);
		assert.equal(page.status, "page");
		assert.ok(!("text" in page));
		assert.doesNotMatch(readText(page).header, /expectedRevision/u);
		assert.ok(Buffer.byteLength(page.fragment) <= READ_PAGE_BYTES);
		assert.ok(page.nextOffset);
		assert.equal(page.fragment.length, READ_PAGE_BYTES - 2);
		assert.equal(page.nextOffset, READ_PAGE_BYTES - 2, "a page never splits a surrogate pair");
		let text = page.fragment;
		let offset: number | null = page.nextOffset;
		while (offset !== null) {
			const next = read(await readStored(store, { document: first.documentId, revision: 1, offset }));
			assert.equal(next.status, "page");
			assert.ok(!("text" in next));
			assert.equal(next.show, undefined);
			assert.equal(next.digest, page.digest);
			assert.equal(readText(next).source, next.fragment);
			assert.ok(
				readText(next).header.includes(`Source fragment at UTF-16 offset ${next.offset} of ${next.chars} code units.`),
			);
			if (next.nextOffset === null) assert.match(readText(next).header, /final fragment/u);
			text += next.fragment;
			offset = next.nextOffset;
		}
		assert.equal(text, long);
		failed(
			await readStored(store, { document: first.documentId, revision: 1, offset: page.fragment.length + 1 }),
			"invalid",
		);
		failed(await readStored(store, { document: first.documentId, offset: page.fragment.length }), "invalid");
		assert.match(readText(page).header, /Continue with \{"document":"md-[a-f0-9]{20}","revision":1,"offset":\d+\}\./u);

		const update = saved(
			await publish(
				{ title: "Long document", text: "# Short\n", document: first.documentId, expectedRevision: 1 },
				options,
			),
		);
		const current = read(await readStored(store, { document: first.documentId, revision: 2 }));
		assert.equal(current.status, "complete");
		assert.ok(!("fragment" in current));
		assert.equal(current.text, "# Short\n");
		assert.equal(current.nextOffset, null);
		assert.equal(current.digest, update.digest);
		assert.match(
			readText(current).header,
			/^md-[a-f0-9]{20} revision 2 of 2 · published · inbox · "Long document" · sha256:[a-f0-9]{64}\. To correct it, publish with document md-[a-f0-9]{20} and expectedRevision 2\.\nReferences not inspected: the reader app is not installed; build it with node extensions\/markdown\/native\/build\.mts\.\nTo show it, call markdown_live .*\nComplete stored source follows\.$/u,
		);
		const old = read(await readStored(store, { document: first.documentId, revision: 1, offset: 0 }));
		assert.equal(old.currentRevision, 2);
		assert.equal(old.status, "page");
		assert.equal(old.fragment, page.fragment);
		const historicalHeader = readText(old).header;
		assert.match(historicalHeader, /Revision 2 is current\./u);
		assert.doesNotMatch(historicalHeader, /expectedRevision/u);
		assert.ok(
			historicalHeader.includes(`markdown_read ${JSON.stringify({ document: first.documentId, revision: 2 })}`),
		);
		assert.match(historicalHeader, /This historical text is not the update base/u);
		const eof = read(await readStored(store, { document: first.documentId, revision: 1, offset: long.length }));
		assert.equal(eof.status, "page");
		assert.equal(eof.fragment, "");
		assert.equal(eof.nextOffset, null);
		failed(await readStored(store, { document: first.documentId, revision: 9 }), "not-found");
		failed(await readStored(store, { document: "md-000000" }), "not-found");
	}));

test("a read lists retained and unavailable images on its first page", () =>
	fixture(async (root, store) => {
		await writeFile(join(root, "diagram.svg"), "<svg/>");
		const path = join(root, "report.md");
		await writeFile(path, "![diagram](diagram.svg)\n![gone](gone.png)\n");
		const app = join(root, "Reader.app");
		await mkdir(join(app, "Contents/Resources"), { recursive: true });
		await writeFile(join(app, "Contents/Resources/build.json"), JSON.stringify({ contract: 1 }));
		const runner = async () =>
			JSON.stringify({ version: 1, images: ["diagram.svg", "gone.png"], links: [], truncated: false });
		const outcome = saved(await publish({ title: "Diagram", file: path }, { cwd: root, store, app, runner }));
		const page = read(await readStored(store, { document: outcome.documentId }));
		assert.deepEqual(
			page.images?.map((image) => [image.reference, image.state, image.reason ?? image.mediaType]),
			[
				["diagram.svg", "retained", "image/svg+xml"],
				["gone.png", "unavailable", "missing"],
			],
		);
		assert.equal(page.imagesOmitted, 0);
		assert.match(readText(page).header, /References: 1 image retained; 1 unavailable \("gone\.png": missing\)\./u);
		assert.deepEqual(page.show, { op: "show", document: outcome.documentId });
		const tool = createReadTool({ store });
		const result = await tool.execute("call", { document: outcome.documentId }, undefined, undefined, {} as never);
		assert.equal(result.content.length, 2);
		assert.equal(
			result.content[1]?.type === "text" ? result.content[1].text : "",
			"![diagram](diagram.svg)\n![gone](gone.png)\n",
		);
		assert.deepEqual(result.structuredContent, result.details);
	}));

test("the ordinary tool reports a read document for its session and nothing for a find", () =>
	fixture(async (_root, store) => {
		const saved = await store.create({
			title: "Shared design",
			source: "# Design\n",
			contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
		});
		const reports: unknown[] = [];
		const tool = createReadTool({ store, workReference: (sessionId, document) => reports.push([sessionId, document]) });
		const context = { sessionManager: { getSessionId: () => "session-a" } } as never;
		await tool.execute("call", { query: "Shared" }, undefined, undefined, context);
		assert.deepEqual(reports, []);
		await tool.execute("call", { document: "md-00000000000000000000" }, undefined, undefined, context);
		assert.deepEqual(reports, [], "a failed read reports nothing");
		await tool.execute("call", { document: saved.document.id }, undefined, undefined, context);
		assert.deepEqual(reports, [["session-a", { id: saved.document.id, title: "Shared design" }]]);
	}));

const proofWrite = (source: string) => ({
	title: "Published draft",
	source,
	contentOrigin: { kind: "editor" as const, capturedAt: new Date().toISOString() },
});
async function proofFor(store: MarkdownStore, applied: string) {
	const saved = await store.create(proofWrite("base"));
	const identity = await store.identity();
	assert.ok(identity);
	return {
		base: {
			storeId: identity.storeId,
			document: saved.document.id,
			revision: saved.revision.revision,
			digest: saved.revision.digest,
		},
		appliedDigest: digest(applied),
	};
}

test("proof rejects malformed or mismatched identities and does not initialise an absent store", () =>
	fixture(async (root, store) => {
		const proof = await proofFor(store, "exact edit");
		await store.update(proof.base.document, 1, proofWrite("exact edit"));
		const empty = new MarkdownStore(join(root, "empty"));
		assert.deepEqual(await readStored(empty, { proof }), {
			ok: true,
			op: "proof",
			status: "incomplete",
			reason: "unavailable",
		});
		assert.deepEqual((await readdir(root)).sort(), ["store"]);
		for (const base of [
			{ ...proof.base, storeId: "0".repeat(32) },
			{ ...proof.base, document: `md-${"0".repeat(20)}` },
			{ ...proof.base, revision: 3 },
			{ ...proof.base, digest: digest("wrong base") },
		])
			failed(await readStored(store, { proof: { ...proof, base } }), "target-mismatch");
		for (const input of [
			{ proof, document: proof.base.document },
			{ proof: { ...proof, base: { ...proof.base, document: proof.base.document.slice(0, 10) } } },
			{ proof: { ...proof, base: { ...proof.base, revision: Number.MAX_SAFE_INTEGER + 1 } } },
			{ proof: { ...proof, appliedDigest: "not a digest" } },
		])
			failed(await readStored(store, input), "invalid");
		const { base } = proof;
		assert.equal(
			read(await readStored(store, { document: base.document, revision: base.revision })).digest,
			base.digest,
		);
	}));

test("registered ordinary proof does not confirm coalesced text or treat the base as a save", () =>
	fixture(async (_root, store) => {
		const proof = await proofFor(store, "exact edit");
		await store.update(proof.base.document, 1, proofWrite("exact edit and more"));
		const tool = createReadTool({ store, workReference: () => assert.fail("Proof reads no document into the caller") });
		for (const appliedDigest of [proof.appliedDigest, proof.base.digest]) {
			const args = { proof: { ...proof, appliedDigest } };
			assert.ok(compile(tool.parameters).check(args));
			const outcome = await tool.execute("proof", args, undefined, undefined, {} as never);
			assert.equal(outcome.isError, false);
			assert.deepEqual(outcome.structuredContent, { ok: true, op: "proof", status: "not-confirmed", observedHead: 2 });
			assert.deepEqual(outcome.details, outcome.structuredContent);
			assert.equal(outcome.content.length, 1);
		}
	}));

test("proof checks actual source bytes, revision identity and head agreement", () =>
	fixture(async (_root, store) => {
		const proof = await proofFor(store, "exact edit");
		const saved = await store.update(proof.base.document, 1, proofWrite("exact edit"));
		const path = join(store.root, "documents", proof.base.document);
		const sourceFile = join(path, "revisions", "2", "source.md");
		const metaFile = join(path, "revisions", "2", "revision.json");
		const pointerFile = join(path, "document.json");
		const unavailable = { ok: true, op: "proof", status: "incomplete", reason: "unavailable", observedHead: 2 };
		await writeFile(sourceFile, "wrong text");
		assert.deepEqual(await readStored(store, { proof }), unavailable);
		await writeFile(sourceFile, "x".repeat(LIMITS.sourceBytes + 1));
		assert.deepEqual(await readStored(store, { proof }), unavailable);
		await writeFile(sourceFile, saved.source);
		await writeFile(metaFile, JSON.stringify({ ...saved.revision, revision: 3 }));
		assert.deepEqual(await readStored(store, { proof }), unavailable);
		await writeFile(metaFile, JSON.stringify(saved.revision));
		const previous = await readFile(pointerFile);
		await writeFile(pointerFile, JSON.stringify({ ...saved.document, digest: digest("wrong text") }));
		assert.deepEqual(await readStored(store, { proof }), unavailable);
		await writeFile(pointerFile, previous);
		assert.deepEqual(await readStored(store, { proof }), {
			ok: true,
			op: "proof",
			status: "confirmed",
			observedHead: 2,
			digest: proof.appliedDigest,
			read: { document: proof.base.document, revision: 2 },
		});
	}));

test("proof reports its cap instead of claiming absence past the checked range", () =>
	fixture(async (_root, store) => {
		const proof = await proofFor(store, "exact edit");
		for (let revision = 1; revision <= SAVED_PROOF_LIMITS.revisions; revision++)
			await store.update(proof.base.document, revision, proofWrite(`other text ${revision}`));
		assert.deepEqual(await readStored(store, { proof }), {
			ok: true,
			op: "proof",
			status: "not-confirmed",
			observedHead: SAVED_PROOF_LIMITS.revisions + 1,
		});
		await store.update(proof.base.document, SAVED_PROOF_LIMITS.revisions + 1, proofWrite("exact edit"));
		assert.deepEqual(await readStored(store, { proof: { ...proof, wait: true } }), {
			ok: true,
			op: "proof",
			status: "incomplete",
			reason: "limit",
			observedHead: SAVED_PROOF_LIMITS.revisions + 2,
		});
	}));

test("proof waits only until the save deadline if no commit arrives", { timeout: 10000 }, () =>
	fixture(async (_root, store) => {
		const proof = await proofFor(store, "not saved");
		assert.deepEqual(await readStored(store, { proof: { ...proof, wait: true } }), {
			ok: true,
			op: "proof",
			status: "not-confirmed",
			observedHead: 1,
		});
	}),
);

test("pointer notifications do not spend the proof's revision budget", { timeout: 6000 }, (t) =>
	fixture(async (_root, store) => {
		const proof = await proofFor(store, "exact edit");
		const controller = new AbortController();
		let watching!: () => void;
		const subscribed = new Promise<void>((resolve) => {
			watching = resolve;
		});
		const addListener = controller.signal.addEventListener.bind(controller.signal);
		t.mock.method(controller.signal, "addEventListener", (...args: Parameters<AbortSignal["addEventListener"]>) => {
			addListener(...args);
			watching();
		});
		const pending = readStored(store, { proof: { ...proof, wait: true } }, controller.signal);
		try {
			await Promise.race([subscribed, pending.then(() => assert.fail("Proof did not wait"))]);
			const pointer = join(store.root, "documents", proof.base.document, "document.json");
			for (let i = 0; i <= SAVED_PROOF_LIMITS.revisions; i++) {
				const time = new Date(1_600_000_000_000 + i * 1000);
				await utimes(pointer, time, time);
				await delay(70);
			}
			await store.update(proof.base.document, 1, proofWrite("exact edit"));
			assert.deepEqual(await pending, {
				ok: true,
				op: "proof",
				status: "confirmed",
				observedHead: 2,
				digest: proof.appliedDigest,
				read: { document: proof.base.document, revision: 2 },
			});
		} finally {
			controller.abort();
			await pending.catch(() => {});
		}
	}),
);

test("ordinary proof cancels a pending wait and removes its abort listener", (t) =>
	fixture(async (_root, store) => {
		const proof = await proofFor(store, "not saved");
		const tool = createReadTool({ store });
		const controller = new AbortController();
		let watching!: () => void;
		const subscribed = new Promise<void>((resolve) => {
			watching = resolve;
		});
		const addListener = controller.signal.addEventListener.bind(controller.signal);
		t.mock.method(controller.signal, "addEventListener", (...args: Parameters<AbortSignal["addEventListener"]>) => {
			addListener(...args);
			watching();
		});
		const pending = tool.execute(
			"proof",
			{ proof: { ...proof, wait: true } },
			controller.signal,
			undefined,
			{} as never,
		);
		await Promise.race([subscribed, pending.then(() => assert.fail("Proof did not wait"))]);
		const reason = new Error("stop proof");
		controller.abort(reason);
		await assert.rejects(pending, reason);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
		assert.equal((await store.get(proof.base.document)).document.revision, 1);
	}));

test("the ordinary tool pipeline retains long lines and paged source exactly", () =>
	fixture(async (_root, store) => {
		const source = `${"x".repeat(60000)}\n${"y\n".repeat(5000)}🦘end`;
		const saved = await store.create({
			title: "Exact source",
			source,
			contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
		});
		const tool = createReadTool({ store });
		const adapted: AgentTool<typeof tool.parameters, ReadOutcome> = {
			name: tool.name,
			label: tool.label,
			description: tool.description,
			parameters: tool.parameters,
			outputSchema: tool.outputSchema,
			execute: (id, params, signal, update) => tool.execute(id, params, signal, update, {} as never),
		};
		let offset: number | null = 0;
		let acquired = "";
		do {
			const args = { document: saved.document.id, revision: 1, offset };
			const call = fauxToolCall("markdown_read", args);
			const assistantMessage = fauxAssistantMessage(call, { stopReason: "toolUse" });
			const outcome = await runToolCall(call, {
				tools: [adapted],
				assistantMessage,
				context: { messages: [assistantMessage], tools: [adapted] },
			});
			assert.equal(outcome.isError, false);
			const page = read(outcome.result.details);
			const text = readText(page);
			assert.deepEqual(outcome.result.content, [
				{ type: "text", text: text.header },
				{ type: "text", text: text.source },
			]);
			assert.equal(page.status, "page");
			assert.ok(!("text" in page));
			acquired += page.fragment;
			offset = page.nextOffset;
		} while (offset !== null);
		assert.ok(acquired === source, "the ordinary pipeline retains every source code unit");
	}));

test("a complete stored source does not imply that the original response finished", () =>
	fixture(async (_root, store) => {
		const origin = { kind: "native-response" as const, capturedAt: new Date().toISOString() };
		const snapshot = await store.snapshot("interrupted", "response", {
			title: "Interrupted response",
			source: "Partial response.",
			completeness: { state: "partial", reason: "length" },
			contentOrigin: origin,
		});
		const result = read(await readStored(store, { document: snapshot.document.id }));
		assert.equal(result.status, "complete");
		assert.deepEqual(result.provenance, origin);
		assert.deepEqual(result.completeness, { state: "partial", reason: "length" });
		assert.match(readText(result).header, /captured response is partial \(length\)/u);
		assert.equal(readText(result).source, "Partial response.");
	}));

const comparisonOutcome = compile(ReadOutcomeSchema);
function compared(outcome: ReadOutcome) {
	assert.ok(comparisonOutcome.check(outcome), JSON.stringify(outcome));
	if (!outcome.ok || outcome.op !== "compare") throw new Error(`Expected comparison: ${JSON.stringify(outcome)}`);
	return outcome;
}
const comparisonInput = (source: string, title = "Saved report") => ({
	source,
	title,
	contentOrigin: { kind: "tool" as const, capturedAt: "2026-01-01T00:00:00.000Z" },
});

test("compares two exact saved revisions and names their digests without changing the head", () =>
	fixture(async (_root, store) => {
		const original = "lead\nrepeat\nalpha\nrepeat\noméga🌱\r\nlast";
		const changed = "lead\nrepeat\nrepeat\nalpha\noméga🌿\nlast\n";
		const { document } = await store.create(comparisonInput(original));
		await store.update(document.id, 1, comparisonInput("Not a comparison endpoint"));
		await store.update(document.id, 2, comparisonInput(changed));
		await store.update(document.id, 3, comparisonInput(changed, "Later title"));
		const request = { document: document.id.slice(0, 14), compare: { fromRevision: 1, toRevision: 3 } };
		const outcome = compared(await readStored(store, request));
		assert.equal(outcome.status, "changed");
		assert.equal(outcome.documentId, document.id);
		assert.deepEqual(outcome.from, { revision: 1, digest: digest(original) });
		assert.deepEqual(outcome.to, { revision: 3, digest: digest(changed) });
		const { header, source } = readText(outcome);
		assert.match(header, /All changed lines are listed.*Source only/su);
		assert.match(source ?? "", /- "oméga🌱" \[CRLF\]/u);
		assert.match(source ?? "", /- "last" \[no newline\]/u);
		assert.match(source ?? "", /\+ "oméga🌿"\n\+ "last"/u);
		assert.doesNotMatch(source ?? "", /Not a comparison endpoint/u);
		const back = compared(await readStored(store, { ...request, compare: { fromRevision: 3, toRevision: 1 } }));
		assert.deepEqual(back.to, outcome.from);
		assert.match(readText(back).source ?? "", /\+ "last" \[no newline\]/u);
		const same = compared(await readStored(store, { ...request, compare: { fromRevision: 3, toRevision: 4 } }));
		assert.equal(same.status, "same");
		assert.deepEqual(same.hunks, []);
		assert.equal((await store.get(document.id)).revision.revision, 4);
	}));

test("comparison rejects mixed arguments, absent pins and a damaged revision", () =>
	fixture(async (_root, store) => {
		const {
			document: { id: document },
		} = await store.create(comparisonInput("Original"));
		await store.update(document, 1, comparisonInput("Changed"));
		const compare = { fromRevision: 1, toRevision: 2 };
		for (const other of [
			{ revision: 1 },
			{ offset: 0 },
			{ query: "x" },
			{ contains: "x" },
			{ cursor: "x" },
			{ kind: "published" as const },
		])
			failed(await readStored(store, { document, compare, ...other }), "invalid");
		failed(await readStored(store, { compare }), "invalid");
		failed(await readStored(store, { document, compare: { ...compare, toRevision: 0 } }), "invalid");
		failed(await readStored(store, { document, compare: { ...compare, toRevision: 3 } }), "not-found");
		await writeFile(join(store.root, "documents", document, "revisions", "1", "source.md"), "Damaged!");
		failed(await readStored(store, { document, compare }), "store-failure");
	}));

test("comparison limits line count, alignment and excerpts without confusing them with equality", () =>
	fixture(async (_root, store) => {
		const cases = [
			["lines", "a\n".repeat(16_001), "b\n"],
			["work", "a\n".repeat(1_001), "b\n".repeat(1_001)],
			["output", `${"á\u001b".repeat(500)}🌱\n`, "🌿\n"],
			["output", "old line\n".repeat(300), "new line\n".repeat(300)],
		] as const;
		for (const [limit, from, to] of cases) {
			const {
				document: { id: document },
			} = await store.create(comparisonInput(from));
			await store.update(document, 1, comparisonInput(to));
			const result = compared(await readStored(store, { document, compare: { fromRevision: 1, toRevision: 2 } }));
			assert.equal(result.status, "limited");
			assert.equal(result.limit, limit);
			assert.notEqual(result.from.digest, result.to.digest);
			const { header, source } = readText(result);
			assert.match(header, /bytes differ.*incomplete/su);
			assert.ok(Buffer.byteLength(source ?? "") < 9_000);
			assert.ok(!source?.includes("\u001b"));
			if (limit !== "output") assert.equal(source, undefined);
		}
	}));
test("listings leave out Trash unless asked, an exact read still names it, and a standing change ends a cursor", () =>
	fixture(async (root, store) => {
		const options = { cwd: root, store };
		const ids: string[] = [];
		for (let index = 0; index < 25; index++)
			ids.push(saved(await publish({ title: `Note ${index}`, text: `# Note ${index}` }, options)).documentId);
		const [kept, trashed] = [ids[24], ids[23]];
		await store.setStanding([kept], "keep");
		await store.setStanding([trashed], "trash");
		const all = found(await readStored(store, { query: "Note" }));
		assert.equal(all.matched, 24);
		assert.equal(all.rows.find((row) => row.id === kept)?.standing, "kept");
		assert.ok(all.rows.every((row) => row.id !== trashed));
		assert.match(readText(all).header, new RegExp(`${kept} · revision 1 · kept · `, "u"));
		const trash = found(await readStored(store, { standing: "trash" }));
		assert.deepEqual(
			trash.rows.map((row) => [row.id, row.standing]),
			[[trashed, "trash"]],
		);
		assert.equal(trash.standing, "trash");
		const page = read(await readStored(store, { document: trashed }));
		assert.equal(page.standing, "trash");
		assert.match(readText(page).header, / · published · trash · /u);
		failed(await readStored(store, { document: trashed, standing: "trash" }), "invalid");
		const revised = saved(
			await publish({ document: trashed, expectedRevision: 1, title: "Note 23", text: "# Note 23, revised" }, options),
		);
		assert.equal(revised.standing, "trash", "a revision does not restore a trashed document");
		assert.equal(compile(ReadOutcomeSchema).check(page), true);
		assert.ok(all.nextCursor);
		await store.setStanding([ids[0]], "trash");
		failed(await readStored(store, { query: "Note", cursor: all.nextCursor }), "inventory-changed");
	}));
