import assert from "node:assert/strict";
import { test } from "node:test";
import { scripts } from "../../test/load.mts";

function bridge() {
	return scripts(["app/host/native.ts"]).reader as ReaderNamespace;
}
test("classic host sends exact versioned envelopes and matches reply IDs", async () => {
	const api = bridge();
	const host = api.createNativeHost((m) => ({ v: 7, type: "reply", id: m.id, ok: true, generation: 0, blocks: [] }));
	const reply = (await host.request("render", { generation: 0 })) as Record<string, unknown>;
	assert.equal(reply.generation, 0);
	host.dispose();
});
test("unknown types and commands refuse without dispatch", () => {
	const api = bridge(),
		host = api.createNativeHost(() => undefined);
	let count = 0;
	host.on("command", () => count++);
	assert.equal(api.receive({ v: 7, type: "invented" }), false);
	assert.equal(api.receive({ v: 7, type: "invented" }), false);
	for (const type of ["toString", "constructor", "__proto__"]) {
		assert.equal(api.receive({ v: 7, type }), false);
		assert.throws(() => api.bridge.page({ v: 7, type }));
	}
	assert.equal(api.receive({ v: 7, type: "command", name: "invented" }), false);
	assert.equal(count, 0);
	host.dispose();
});
test("malformed and mismatched replies reject requests", async () => {
	const api = bridge(),
		host = api.createNativeHost(() => ({ v: 7, type: "reply", id: "wrong", ok: true }));
	await assert.rejects(host.request("render", { generation: 0 }), /Unexpected reader reply/);
	host.dispose();
});
test("disposal rejects pending requests", async () => {
	const api = bridge(),
		host = api.createNativeHost(() => new Promise(() => {}));
	const pending = host.request("render", { generation: 0 });
	host.dispose();
	await assert.rejects(pending, /disposed/);
});
test("ready and the Source command use the current command vocabulary", () => {
	const api = bridge();
	assert.equal(api.bridge.page({ v: 7, type: "ready" }).v, 7);
	assert.equal(api.bridge.native({ v: 7, type: "command", name: "showSource", args: { shown: true } }).type, "command");
	assert.throws(() => api.bridge.native({ v: 7, type: "command", name: "showSource", args: { shown: "yes" } }));
	for (const name of ["format", "toggleLock", "toggleOutline"])
		assert.throws(() => api.bridge.native({ v: 7, type: "command", name }));
	assert.throws(() => api.bridge.page({ v: 7, type: "lock", lock: "writing", copy: false }));
	assert.equal(api.bridge.page({ v: 7, type: "lock", lock: "writing" }).lock, "writing");
});
test("an envelope of another version ends the page and says that the reader was updated", async () => {
	const api = bridge();
	const posted: unknown[] = [];
	const host = api.createNativeHost((m) => {
		posted.push(m);
		return { v: 2, type: "reply", ok: false, error: "v" };
	});
	let refusals = 0,
		commands = 0;
	host.on("versionRefused", () => refusals++);
	host.on("command", () => commands++);
	assert.equal(api.receive({ v: 7, type: "command", name: "undo" }), true);
	assert.equal(commands, 1);
	host.send("ready");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(refusals, 1, "a reply of an older executable refuses the page");
	assert.equal(api.receive({ v: 7, type: "command", name: "undo" }), false, "a refused page takes no message");
	assert.equal(commands, 1);
	host.send("ready");
	assert.equal(posted.length, 1, "a refused page sends nothing");
	await assert.rejects(host.request("render", { generation: 0 }), /updated/);
	host.dispose();
	const next = bridge(),
		other = next.createNativeHost(() => undefined);
	let refused = 0;
	other.on("versionRefused", () => refused++);
	for (const v of [2, 4]) assert.equal(next.receive({ v, type: "command", name: "undo" }), false);
	assert.equal(refused, 1, "an older or newer native envelope refuses the page once");
	other.dispose();
});
test("the page sends a batch as one prompt and refuses mixed or invalid shapes", async () => {
	const api = bridge(),
		calls: unknown[] = [];
	const host = api.createNativeHost((m) => {
		calls.push(m);
		return { v: 7, type: "reply", id: m.id, ok: true, accepted: false, detail: "Batch too long." };
	});
	const header = {
		documentKey: "document",
		presentation: "view",
		requestId: "request",
		threadId: "thread",
		generation: 1,
	};
	const annotations = [
		{ text: "Change this.", quote: "😀\n", quoteRange: { start: 0, end: 3 } },
		{ text: "Reduce repetition." },
	];
	const receipt = (await host.request("prompt", { ...header, annotations })) as { accepted: boolean; detail: string };
	assert.equal(receipt.accepted, false);
	assert.equal(receipt.detail, "Batch too long.");
	assert.equal((calls[0] as { annotations: unknown }).annotations, annotations);
	await host.request("prompt", { ...header, annotations, overall: "Keep the tone direct." });
	assert.equal((calls[1] as { overall: unknown }).overall, "Keep the tone direct.");
	for (const fields of [
		{ annotations, overall: " \n" },
		{ annotations, overall: "\u0085" },
		{ annotations, overall: "x".repeat(64 * 1024 + 1) },
		{ annotations, overall: 3 },
		{ text: "A single comment.", overall: "Only batches carry one." },
		{ annotations: [] },
		{ annotations, text: "Mixed" },
		{ annotations: [{ text: " \n" }] },
		{ annotations: Array.from({ length: 51 }, () => annotations[0]) },
		{ annotations: [{ text: "Change this.", quoteRange: { start: 4, end: 1 } }] },
	]) {
		await assert.rejects(host.request("prompt", { ...header, ...fields }));
	}
	assert.equal(calls.length, 2);
	host.dispose();
});
test("authored revisions belong to individual comments and the optional overall comment", () => {
	const { page } = bridge().bridge;
	const header = {
		v: 7,
		type: "prompt",
		requestId: "r",
		threadId: "t",
		documentKey: "d",
		presentation: "p",
		generation: 4,
	};
	const single = { ...header, text: "Review this.", authoredRevision: 3 };
	assert.equal(page(single).authoredRevision, 3);
	const annotations = [
		{ text: "One", authoredRevision: 1 },
		{ text: "Two", authoredRevision: 2 },
	];
	assert.equal(page({ ...header, annotations, overall: "Summarise.", authoredRevision: 3 }).authoredRevision, 3);
	assert.throws(() => page({ ...header, annotations, authoredRevision: 3 }));
	for (const value of [0, -1, 1.5, "3"]) {
		assert.throws(() => page({ ...single, authoredRevision: value }));
		assert.throws(() => page({ ...header, annotations: [{ text: "One", authoredRevision: value }] }));
		assert.throws(() => page({ ...header, annotations, overall: "Summarise.", authoredRevision: value }));
	}
});
test("connection state belongs to the pane and save state requires a presentation", () => {
	const { native } = bridge().bridge;
	const connection = { v: 7, type: "connectionState", detail: "Disconnected" };
	assert.equal(native(connection).detail, "Disconnected");
	assert.throws(() => native({ ...connection, detail: "" }));
	const save = { v: 7, type: "saveState", state: "saved", presentation: "p", revision: 5, dirty: false };
	assert.equal(native(save).revision, 5);
	assert.throws(() => native({ ...save, presentation: undefined }));
	assert.throws(() => native({ ...save, revision: 0 }));
});
test("a long Ask reply reaches its thread with its final paragraph intact", () => {
	const api = bridge(),
		host = api.createNativeHost(() => undefined);
	const detail = `${"A paragraph for this document.\n\n".repeat(1000)}Last paragraph.`;
	let received: unknown;
	host.on("promptState", (message) => {
		received = (message as { detail: string }).detail;
	});
	assert.equal(
		api.receive({ v: 7, type: "promptState", requestId: "question", threadId: "thread", state: "answered", detail }),
		true,
	);
	assert.equal(received, detail);
	host.dispose();
});
test("the copy command accepts text as its only argument", () => {
	const api = bridge();
	const copy = { v: 7, type: "command", name: "copy", args: { text: "" } };
	assert.equal(api.bridge.page(copy).type, "command");
	assert.throws(() => api.bridge.page({ ...copy, args: { text: "exact", markdown: "unused" } }));
});
test("only the private draft command and its matching query reply accept a 4 MiB recovery group", () => {
	const { page, reply } = bridge().bridge;
	const documentKey = "doc",
		query = { kind: "reviewDraft", documentKey },
		set = { v: 7, type: "command", name: "setReviewDraft" },
		header = { v: 7, type: "reply", id: "q", ok: true };
	const comments = Array.from({ length: 64 }, () => ({ text: "x".repeat(65536) }));
	const draft = { comments, overall: "", parked: [{ text: "saved direction", index: -1, authoredRevision: 2 }] };
	const excess = Buffer.byteLength(JSON.stringify(draft)) - 4 * 1024 * 1024;
	comments[0].text = comments[0].text.slice(excess);
	const args = { documentKey, expectedVersion: 0, draft };
	const snapshot = { ...header, available: true, version: 1, draft };
	assert.equal(page({ ...set, args }).type, "command");
	assert.equal(reply(snapshot, "q", "query", query).version, 1);
	assert.throws(() => reply(snapshot, "q", "query", { kind: "details" }), /byte limit/);
	assert.throws(() => reply({ ...snapshot, ok: false }, "q", "query", query), /byte limit/);
	assert.throws(() => page({ ...set, name: "copy", args }), /byte limit/);
	assert.throws(() => page({ ...set, args, padding: "x".repeat(256 * 1024) }), /byte limit/);
	comments[0].text += "x";
	assert.throws(() => page({ ...set, args }), /byte limit/);
	assert.throws(() => reply(snapshot, "q", "query", query), /byte limit/);
	assert.equal(reply({ ...header, available: false, version: 0 }, "q", "query", query).available, false);
	assert.throws(() => reply({ ...header, available: false, version: 1 }, "q", "query", query));
	const clear = { ...set, args: { documentKey, expectedVersion: 3 } };
	assert.equal(page(clear).name, "setReviewDraft");
	assert.equal(reply({ ...header, status: "stored", version: 4 }, "q", "command", clear).status, "stored");
	assert.throws(() => reply({ ...header, status: "stored", version: 3 }, "q", "command", clear));
});
test("the recovery boundary refuses thread state and validates passage evidence before either direction", () => {
	const { page, reply } = bridge().bridge;
	const proof = {
		text: "**hi**",
		contexts: [{ before: "In ", after: "" }],
		headings: ["A"],
		rendered: { before: "", text: "hi", after: "." },
	};
	const item = {
		text: "explain",
		quote: "hi",
		sourceAnchor: proof,
		range: { start: 0, end: 6 },
		anchorDigest: `sha256:${"0".repeat(64)}`,
		authoredRevision: 1,
	};
	const draft = { comments: [item], overall: "reader notes", parked: [{ comment: item, text: item.text, index: 0 }] };
	const command = (draft: unknown) =>
		page({ v: 7, type: "command", name: "setReviewDraft", args: { documentKey: "doc", expectedVersion: 1, draft } });
	const snapshot = (draft: unknown) =>
		reply({ v: 7, type: "reply", id: "q", ok: true, available: true, version: 2, draft }, "q", "query", {
			kind: "reviewDraft",
		});
	command(draft);
	snapshot(draft);
	for (const bad of [
		{ ...draft, threadId: "private" },
		{ ...draft, comments: [{ ...item, requestId: "private" }] },
		{ ...draft, comments: [{ ...item, sourceAnchor: { ...proof, token: "private" } }] },
		{ ...draft, comments: [{ ...item, sourceAnchor: { ...proof, contexts: [{ before: " ", after: "" }] } }] },
		{
			...draft,
			comments: [{ ...item, sourceAnchor: { ...proof, rendered: { before: "", text: "else", after: "" } } }],
		},
		{ ...draft, comments: [{ ...item, range: { start: 0, end: 6, html: "unbound" } }] },
		{ ...draft, parked: [{ comment: item, text: "other", index: 0 }] },
		{ ...draft, comments: Array.from({ length: 513 }, () => ({ text: "x" })) },
		{ ...draft, parked: [{ index: -1, text: "a", authoredRevision: false }] },
	]) {
		assert.throws(() => command(bad));
		assert.throws(() => snapshot(bad));
	}
	const prompt = {
		v: 7,
		type: "prompt",
		documentKey: "doc",
		presentation: "shown",
		generation: 0,
		requestId: "r",
		threadId: "t",
		text: item.text,
		quote: item.quote,
		quoteRange: item.range,
		passageAnchor: proof,
	};
	assert.equal(page(prompt).type, "prompt");
	assert.throws(() => page({ ...prompt, passageAnchor: { ...proof, token: "private" } }));
	const threadId = "92ad1af3-be1a-4585-bdef-64926112c3bc";
	const row = {
		threadId,
		commentId: `${threadId}:0`,
		kind: "question",
		ordinal: 0,
		text: item.text,
		commentState: "closed",
		version: 2,
		quote: item.quote,
		sourceAnchor: proof.text,
		start: 0,
		end: 6,
	};
	const retained = (passageAnchor: unknown) =>
		reply(
			{ v: 7, type: "reply", id: "q", ok: true, available: true, revision: 2, comments: [{ ...row, passageAnchor }] },
			"q",
			"query",
			{ kind: "reviewComments" },
		);
	assert.equal(retained(proof).revision, 2);
	assert.throws(() => retained({ ...proof, text: "**no**" }));
});
test("a pending saved-comment read makes no claim about availability or rows", () => {
	const { reply } = bridge().bridge;
	const pending = { v: 7, id: "q", type: "reply", ok: true, pending: true };
	const check = (value: unknown) => reply(value, "q", "query", { kind: "reviewComments" });
	assert.equal(check(pending).pending, true);
	assert.throws(() => check({ ...pending, pending: false }));
	assert.throws(() => check({ ...pending, available: false, revision: 0, comments: [] }));
});

test("ordinary messages enforce their exact byte bound", () => {
	const api = bridge(),
		base = { v: 7, type: "command", name: "copy", args: { text: "" } };
	const overhead = Buffer.byteLength(JSON.stringify(base));
	base.args.text = "a".repeat(256 * 1024 - overhead);
	assert.equal(api.bridge.page(base).type, "command");
	base.args.text += "a";
	assert.throws(() => api.bridge.page(base), /byte limit/);
});
function documentMessage(source = "") {
	return {
		v: 7,
		type: "document",
		source,
		generation: 0,
		presentation: "view",
		meta: {
			documentKey: "document",
			documentId: "fixture",
			kind: "published",
			title: "Fixture",
			shortId: "fixture",
			revision: 1,
			revisions: [],
			digest: "fixture",
			provenance: {},
			capturedSource: false,
			standing: "inbox",
		},
		settings: {
			lock: "reading",
			zoom: { level: 1, canIn: true, canOut: true },
			codeWrap: true,
			appearance: "system",
			explorerWidth: 280,
			explorerOpen: true,
		},
		blocks: [] as ReaderBlock[],
		headings: [],
		live: true,
	};
}
test("a refused document leaves installed content untouched", () => {
	const api = bridge(),
		host = api.createNativeHost();
	const candidate = documentMessage("replacement");
	let source = "original";
	host.on("document", (value) => {
		source = (value as ReaderDocument).source;
	});
	assert.equal(api.receive({ ...candidate, presentation: null }), false);
	host.on("beforeDocument", () => false);
	assert.equal(api.receive(candidate), false);
	assert.equal(source, "original");
	host.dispose();
});
test("document settings accept only a Catppuccin dark flavour", () => {
	for (const [darkTheme, accepted] of [
		["mocha", true],
		["latte", false],
		[1, false],
	] as const) {
		const api = bridge(),
			host = api.createNativeHost();
		const message = documentMessage("themed");
		assert.equal(api.receive({ ...message, settings: { ...message.settings, darkTheme } }), accepted);
		host.dispose();
	}
});
test("the native entry propagates an exception after document installation begins", () => {
	const api = bridge(),
		host = api.createNativeHost();
	const failure = new Error("Document display failed.");
	let source = "original";
	host.on("document", (value) => {
		source = (value as ReaderDocument).source;
	});
	host.on("document", () => {
		throw failure;
	});
	assert.throws(
		() => api.receive(documentMessage("replacement")),
		(error) => error === failure,
	);
	assert.equal(source, "replacement");
	host.dispose();
});
test("invalid agent delivery returns false before a listener can mutate the page", () => {
	const api = bridge(),
		host = api.createNativeHost();
	let deliveries = 0;
	const failure = new Error("The page lost the edit receipt.");
	host.on("agentApply", () => {
		deliveries++;
		throw failure;
	});
	const edit = { start: 0, end: 1, expected: "a", text: "b" };
	const message = { v: 7, type: "agentApply", operationId: "op", baseGeneration: 0, basePresentation: "shown" };
	assert.equal(api.receive({ ...message, edits: new Array(1025).fill(edit) }), false);
	assert.equal(deliveries, 0);
	assert.throws(
		() => api.receive({ ...message, edits: [edit] }),
		(error) => error === failure,
	);
	assert.equal(deliveries, 1);
	host.dispose();
});
test("documents and page writes require the identity of their source", () => {
	const { native, page } = bridge().bridge;
	const doc = documentMessage();
	assert.throws(() => native({ ...doc, presentation: undefined }));
	assert.throws(() => native({ ...doc, meta: { ...doc.meta, documentKey: undefined } }));
	const prompt = {
		v: 7,
		type: "prompt",
		requestId: "r",
		threadId: "t",
		generation: 0,
		text: "Why?",
		documentKey: doc.meta.documentKey,
		presentation: doc.presentation,
	};
	assert.equal(page(prompt).type, "prompt");
	assert.throws(() => page({ ...prompt, documentKey: undefined }));
	assert.throws(() => page({ ...prompt, presentation: "" }));
	assert.throws(() =>
		page({
			v: 7,
			type: "edits",
			baseGeneration: 0,
			generation: 1,
			origin: "person",
			edits: [{ start: 0, end: 0, expected: "", text: "a" }],
		}),
	);
});
test("a fresh prompt refusal distinguishes a known non-delivery from an uncertain receipt", () => {
	const { reply } = bridge().bridge;
	const response = {
		v: 7,
		type: "reply",
		id: "r",
		ok: true,
		accepted: false,
		fresh: true,
		detail: "The document changed.",
	};
	assert.equal(reply(response, "r", "prompt", {}).fresh, true);
	assert.equal(reply({ ...response, fresh: false }, "r", "prompt", {}).fresh, false);
	for (const patch of [
		{ accepted: true },
		{ detail: undefined },
		{ uncertain: true, retryable: true },
		{ fresh: "yes" },
	])
		assert.throws(() => reply({ ...response, ...patch }, "r", "prompt", {}));
});
test("document source uses raw UTF-8 rather than escaped JSON bytes", () => {
	const api = bridge(),
		message = documentMessage("é".repeat(1024 * 1024));
	assert.equal(api.bridge.native(message).type, "document");
	message.source += "é";
	assert.throws(() => api.bridge.native(message), /byte limit/);
	const escaped = documentMessage('"'.repeat(2 * 1024 * 1024));
	assert.equal(api.bridge.native(escaped).type, "document");
});
test("external snapshot bases are validated before dispatch", () => {
	const { native } = bridge().bridge;
	const message = { ...documentMessage(), generation: 2, base: { presentation: "prior", generation: 1 } };
	assert.equal(native(message).type, "document");
	assert.throws(() => native({ ...message, base: { ...message.base, generation: 2 } }));
	assert.throws(() => native({ ...message, base: { ...message.base, presentation: "" } }));
});

test("local file and published revision metadata keep their distinct shapes", () => {
	const api = bridge(),
		message = documentMessage("# Local\n");
	Object.assign(message.meta, { kind: "localFile", revision: null });
	assert.equal(api.bridge.native(message).type, "document");
	Object.assign(message.meta, { kind: "published", revision: 2, revisions: [{ n: 2, current: true }] });
	assert.equal(api.bridge.native(message).type, "document");
	Object.assign(message.meta, { revision: "2" });
	assert.throws(() => api.bridge.native(message));
});
test("document blocks and matching render replies have a separate exact JSON bound", () => {
	const api = bridge(),
		message = documentMessage(),
		block = { key: "b", start: 0, end: 0, type: "paragraph", html: "", map: [] };
	message.blocks = [block];
	const overhead = Buffer.byteLength(JSON.stringify(message.blocks));
	block.html = "a".repeat(16 * 1024 * 1024 - overhead);
	assert.equal(api.bridge.native(message).type, "document");
	assert.equal(
		api.bridge.reply({ v: 7, type: "reply", id: "r", ok: true, generation: 0, blocks: message.blocks }, "r", "render", {
			generation: 0,
		}).generation,
		0,
	);
	block.html += "a";
	assert.throws(() => api.bridge.native(message), /byte limit/);
	assert.throws(
		() =>
			api.bridge.reply(
				{ v: 7, type: "reply", id: "r", ok: true, generation: 0, blocks: message.blocks },
				"r",
				"render",
				{ generation: 0 },
			),
		/byte limit/,
	);
});
test("review HTML has the large bound only for a matching review request", () => {
	const api = bridge(),
		message = {
			v: 7,
			type: "reply",
			id: "review",
			ok: true,
			summary: {
				base: 1,
				target: 2,
				changedRegions: 0,
				addedLines: 0,
				removedLines: 0,
				assetChanges: 0,
				partial: false,
				line: "Fixture",
			},
			html: "a".repeat(16 * 1024 * 1024),
		};
	assert.equal(typeof api.bridge.reply(message, "review", "query", { kind: "review" }).html, "string");
	assert.throws(() => api.bridge.reply(message, "other", "query", { kind: "review" }), /Unexpected reader reply/);
	assert.throws(() => api.bridge.reply(message, "review", "query", { kind: "details" }), /byte limit/);
	message.html += "a";
	assert.throws(() => api.bridge.reply(message, "review", "query", { kind: "review" }), /byte limit/);
});
test("a code block's Markdown goes out as text and returns as HTML within the rendering bound", () => {
	const api = bridge();
	for (const text of ["## Install\n\n- item\n", ""])
		assert.equal(api.bridge.page({ v: 7, type: "query", id: "q", kind: "markdown", text }).type, "query");
	for (const fields of [{}, { text: 1 }, { text: "a".repeat(256 * 1024 + 1) }])
		assert.throws(() => api.bridge.page({ v: 7, type: "query", id: "q", kind: "markdown", ...fields }));
	const message = { v: 7, type: "reply", id: "q", ok: true, html: "a".repeat(16 * 1024 * 1024) };
	assert.equal(typeof api.bridge.reply(message, "q", "query", { kind: "markdown" }).html, "string");
	assert.throws(() => api.bridge.reply({ ...message, html: undefined }, "q", "query", { kind: "markdown" }));
	message.html += "a";
	assert.throws(() => api.bridge.reply(message, "q", "query", { kind: "markdown" }), /byte limit/);
});
test("edits use their exact compact JSON bound independently of metadata", () => {
	const api = bridge(),
		n = 512 * 1024,
		edits = [
			{ start: 0, end: n, expected: "a".repeat(n), text: "x".repeat(2 * 1024 * 1024) },
			{ start: n, end: 2 * n, expected: "a".repeat(n), text: "x".repeat(2 * 1024 * 1024) },
		];
	const excess = Buffer.byteLength(JSON.stringify(edits)) - 5 * 1024 * 1024;
	edits[1].text = edits[1].text.slice(0, edits[1].text.length - excess);
	const page = { v: 7, type: "edits", presentation: "view", baseGeneration: 0, generation: 1, origin: "person", edits };
	assert.equal(api.bridge.page(page).type, "edits");
	assert.equal(
		api.bridge.native({ v: 7, type: "agentApply", baseGeneration: 0, operationId: "agent", edits }).type,
		"agentApply",
	);
	edits[1].text += "x";
	assert.throws(() => api.bridge.page(page), /byte limit/);
});
test("large document groups, the outline among them, do not enlarge the remaining metadata allowance", () => {
	const api = bridge(),
		message = { ...documentMessage("é".repeat(1024 * 1024)), padding: "" };
	const rest: Record<string, unknown> = { ...message };
	delete rest.source;
	delete rest.blocks;
	delete rest.headings;
	message.padding = "a".repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(rest)));
	assert.equal(api.bridge.native(message).type, "document");
	message.padding += "a";
	assert.throws(() => api.bridge.native(message), /byte limit/);
});
test("an outline of thousands of headings takes the rendered bound, not the metadata bound", () => {
	const api = bridge(),
		message: Record<string, unknown> = documentMessage("# a\n".repeat(9000));
	message.headings = Array.from({ length: 9000 }, (_, i) => ({
		level: 1,
		text: `Section ${i} with a title`,
		anchor: `section-${i}`,
		start: i * 4,
	}));
	assert.ok(Buffer.byteLength(JSON.stringify(message.headings)) > 256 * 1024);
	assert.equal(api.bridge.native(message).type, "document");
});
test("the zoom state is a positive level with both step flags, and a document carries it", () => {
	const api = bridge();
	const valid = {
		v: 7,
		type: "command",
		name: "applySettings",
		args: { zoom: { level: 1.5, canIn: true, canOut: false } },
	};
	assert.equal(api.bridge.native(valid).type, "command");
	for (const zoom of [
		{ level: 0, canIn: true, canOut: true },
		{ level: 0.2, canIn: true, canOut: true },
		{ level: 5.5, canIn: true, canOut: true },
		{ level: 1e9, canIn: true, canOut: true },
		{ level: Number.POSITIVE_INFINITY, canIn: true, canOut: true },
		{ level: 1, canIn: "yes", canOut: true },
		{ level: 1, canIn: true },
		{ level: 1, canIn: true, canOut: true, steps: [1] },
		1.5,
	])
		assert.throws(() => api.bridge.native({ ...valid, args: { zoom } }), JSON.stringify(zoom));
	const doc = documentMessage();
	const { zoom: _zoom, ...rest } = doc.settings;
	assert.throws(() => api.bridge.native({ ...doc, settings: rest }));
});
test("the page asks the host for one zoom step, never saves a zoom level", () => {
	const api = bridge();
	for (const step of [1, -1, 0])
		assert.equal(api.bridge.page({ v: 7, id: "z", type: "command", name: "zoom", args: { step } }).name, "zoom");
	for (const args of [{ step: 2 }, { step: "1" }, {}, { step: 1, level: 2 }])
		assert.throws(() => api.bridge.page({ v: 7, id: "z", type: "command", name: "zoom", args }), JSON.stringify(args));
	const patch = { zoom: { level: 2, canIn: true, canOut: true } };
	assert.throws(() => api.bridge.page({ v: 7, id: "s", type: "command", name: "saveSettings", args: { patch } }));
	for (const name of ["In", "Out", "Reset"].map((part) => `zoom${part}`)) {
		assert.throws(() => api.bridge.native({ v: 7, type: "command", name }), name);
		assert.equal(api.receive({ v: 7, type: "command", name }), false, name);
	}
	const fields = { name: "zoom", args: { step: 1 } };
	assert.deepEqual(
		api.bridge.reply({ v: 7, type: "reply", id: "z", ok: true, status: "ok" }, "z", "command", fields).status,
		"ok",
	);
	assert.throws(() => api.bridge.reply({ v: 7, type: "reply", id: "z", ok: true }, "z", "command", fields));
});
test("jump commands and jump history state validate at the host boundary", () => {
	const api = bridge();
	for (const name of ["back", "forward"]) assert.equal(api.bridge.native({ v: 7, type: "command", name }).name, name);
	const state = {
		v: 7,
		type: "state",
		editingPending: false,
		lock: "reading",
		overlay: null,
		canBack: false,
		canForward: true,
		canUndo: false,
		canRedo: false,
		hasSelection: false,
		findOpen: false,
		scroll: { blockStart: 0, offsetY: 0 },
	};
	assert.equal(api.bridge.page(state).canForward, true);
	assert.throws(() => api.bridge.page({ ...state, canBack: "yes" }));
	assert.throws(() => api.bridge.page({ ...state, canForward: undefined }));
});
test("block maps refuse malformed source ranges and block order", () => {
	const api = bridge(),
		message = documentMessage("abc");
	message.blocks = [{ key: "b", start: 0, end: 3, type: "paragraph", html: "abc", map: [[0, 3, 0, 4]] }];
	assert.throws(() => api.bridge.native(message), /inline map/);
	message.blocks = [
		{ key: "b", start: 0, end: 3, type: "paragraph", html: "abc" },
		{ key: "b", start: 1, end: 2, type: "paragraph", html: "b" },
	];
	assert.throws(() => api.bridge.native(message), /blocks/);
});

test("the unsaved state is required and closed in shape", () => {
	const api = bridge();
	const ok = (message: unknown) => {
		try {
			api.bridge.native(message);
			return true;
		} catch {
			return false;
		}
	};
	const save = { v: 7, type: "saveState", presentation: "p", state: "saved" };
	assert.equal(ok(save), false, "a save state names the unsaved state");
	assert.equal(ok({ ...save, dirty: true }), true);
	assert.equal(ok({ ...save, dirty: "yes" }), false);
	assert.equal(ok({ ...save, dirty: true, state: "written" }), false, "the state itself stays a closed set");
});

test("the Save command and its receipt cross the bridge only in their agreed shape", () => {
	const api = bridge();
	assert.doesNotThrow(() => api.bridge.page({ v: 7, type: "command", name: "save" }));
	assert.throws(() => api.bridge.page({ v: 7, type: "command", name: "save", args: { path: "/x" } }));
	const receipt = (fields: Record<string, unknown>) => {
		try {
			api.bridge.reply({ v: 7, type: "reply", id: "r", ok: true, ...fields }, "r", "command", { name: "save" });
			return true;
		} catch {
			return false;
		}
	};
	assert.equal(receipt({ status: "saved" }), true);
	assert.equal(receipt({ status: "clean" }), true);
	assert.equal(receipt({ status: "conflict", message: "The file changed." }), true);
	assert.equal(receipt({ status: "failed", message: "Full disk" }), true);
	assert.equal(receipt({ status: "written" }), false);
	assert.equal(receipt({ status: "saved", revision: 0 }), false, "a revision is a positive number or absent");
});

test("the location of a document is a closed shape with an absolute path", () => {
	const api = bridge();
	const meta = (location: unknown) => {
		try {
			api.bridge.native({
				v: 7,
				type: "documentMetadata",
				presentation: "p",
				previousDocumentKey: "k",
				meta: {
					documentKey: "k",
					documentId: "d",
					kind: "published",
					title: "T",
					shortId: "s",
					revision: 1,
					revisions: [],
					digest: "g",
					capturedSource: false,
					standing: "inbox",
					location,
				},
			});
			return true;
		} catch {
			return false;
		}
	};
	assert.equal(meta(undefined), true, "a draft without a workspace has no location");
	assert.equal(meta({ kind: "file", path: "/srv/notes/a.md", display: "/srv/notes/a.md" }), true);
	assert.equal(meta({ kind: "revision", path: "/srv/notes/a.md", display: "/srv/notes/a.md", revision: 3 }), true);
	assert.equal(meta({ kind: "none", reason: "Not saved yet" }), true);
	assert.equal(meta({ kind: "file", path: "relative/a.md", display: "a" }), false);
	assert.equal(meta({ kind: "file", path: "/a", display: "a", extra: 1 }), false);
	assert.equal(meta({ kind: "revision", path: "/a", display: "a" }), false);
	assert.equal(meta({ kind: "none" }), false);
});
test("the Library speaks its own queries across five scopes and standing commands", () => {
	const api = bridge(),
		id = "md-0123456789abcdef0123",
		page = (fields: Record<string, unknown>) => api.bridge.page({ v: 7, ...fields }),
		reply = (body: Record<string, unknown>, type: string, fields: Record<string, unknown>) =>
			api.bridge.reply({ v: 7, type: "reply", id: "r", ok: true, ...body }, "r", type, fields);
	const listing = { kind: "library", scope: "inbox", sort: "updated" };
	page({ type: "query", id: "q", ...listing });
	page({ type: "query", id: "q", kind: "library", scope: "repository", sort: "read" });
	assert.throws(() => page({ type: "query", id: "q", kind: "library", collection: "published" }));
	assert.throws(() => page({ type: "query", id: "q", ...listing, scope: "all" }));
	page({ type: "query", id: "q", kind: "librarySearch", scope: "kept", text: "notes" });
	page({ type: "query", id: "q", kind: "librarySearch", scope: "drafts", text: "notes" });
	page({ type: "query", id: "q", kind: "librarySearch", scope: "repository", text: "notes" });
	assert.throws(() => page({ type: "query", id: "q", kind: "librarySearch", scope: "kept", text: " " }));
	assert.throws(() => page({ type: "query", id: "q", kind: "librarySearch", scope: "inbox", text: "x".repeat(201) }));
	assert.throws(() => page({ type: "query", id: "q", kind: "libraryPreview", document: id }));

	const row = {
		id,
		ref: "tok:stored",
		kind: "response",
		title: "Report",
		folder: "harness",
		revision: 2,
		updatedAt: "2026-12-10T01:00:00Z",
		readAt: null,
		standing: "kept",
	};
	const counts = { inbox: 1, kept: 1, drafts: 0, repository: 1, trash: 0 },
		body = { rows: [row], counts, shown: 1, total: 1, bounded: false, store: { label: "store" } };
	reply(body, "query", listing);
	assert.throws(() => reply({ ...body, rows: [{ ...row, standing: "archived" }] }, "query", listing));
	assert.throws(() => reply({ ...body, rows: [{ ...row, ref: undefined }] }, "query", listing));
	assert.throws(() => reply({ ...body, rows: [{ ...row, extra: 1 }] }, "query", listing));
	assert.throws(() => reply({ ...body, shown: 0 }, "query", listing));
	const draft = { ref: "t", kind: "draft", title: "D", subtitle: "Open draft", age: "2026-12-10T01:00:00Z" };
	reply({ ...body, rows: [draft] }, "query", { ...listing, scope: "drafts" });
	assert.throws(() => reply({ ...body, rows: [draft] }, "query", listing));
	const repoRow = {
		ref: "tok:repo",
		kind: "repository",
		path: "plans/v2.md",
		title: "V2 Plan",
		updatedAt: "2026-12-10T01:00:00Z",
		readAt: null,
	};
	reply({ ...body, rows: [repoRow] }, "query", { ...listing, scope: "repository" });
	assert.throws(() =>
		reply({ ...body, rows: [{ ...repoRow, path: "/abs.md" }] }, "query", { ...listing, scope: "repository" }),
	);
	const found = { line: 3, text: "a" };
	reply({ rows: [{ ...draft, excerpt: found }], searched: 1, candidates: 1, complete: true }, "query", {
		kind: "librarySearch",
		scope: "drafts",
		text: "a",
	});
	reply(
		{
			rows: [{ ref: "tok:repo", kind: "repository", path: "plans/v2.md", title: "V2 Plan", excerpt: found }],
			searched: 1,
			candidates: 1,
			complete: true,
		},
		"query",
		{ kind: "librarySearch", scope: "repository", text: "a" },
	);
	assert.throws(() =>
		reply({ rows: [{ ...draft, excerpt: found }], searched: 1, candidates: 1, complete: true }, "query", {
			kind: "librarySearch",
			scope: "inbox",
			text: "a",
		}),
	);
	reply(
		{
			rows: [{ id, ref: "tok:stored", kind: "file", title: "T", standing: "trash", excerpt: found }],
			searched: 1,
			candidates: 4,
			complete: false,
		},
		"query",
		{ kind: "librarySearch", scope: "trash", text: "a" },
	);

	const command = (name: string, args: Record<string, unknown>) => page({ type: "command", id: "c", name, args });
	command("setStanding", { documents: [id], action: "trash" });
	assert.throws(() => command("setStanding", { documents: [], action: "keep" }));
	assert.throws(() => command("setStanding", { documents: [id, id], action: "keep" }));
	assert.throws(() => command("setStanding", { documents: [id], action: "delete" }));
	command("open", { ref: "tok:stored" });
	command("explorerOpenLibrary", { ref: "tok:repo", preview: true });
	assert.throws(() => command("openDocument", { document: id }));
	assert.throws(() => command("showLibrary", {}));
	assert.throws(() => command("chooseStore", {}));
	const asked = { name: "setStanding", args: { documents: [id], action: "keep" } };
	reply({ status: "ok", results: [{ document: id, standing: "kept", changed: true }] }, "command", asked);
	reply({ status: "error", message: "The store is busy." }, "command", asked);
	assert.throws(() => reply({ status: "ok", results: [] }, "command", asked));

	const native = (fields: Record<string, unknown>) => api.bridge.native({ v: 7, ...fields });
	assert.throws(() => native({ type: "library", scope: "inbox", sort: "updated", selected: null }));
	native({ type: "standing", documentKey: `store:${"a".repeat(32)}:${id}`, standing: "kept" });
	assert.throws(() => native({ type: "standing", documentKey: "k", standing: "gone" }));
	assert.throws(() => native({ type: "command", name: "showLibrary" }));
});

test("pane, explorer, empty, tabs, and explorer commands validate at envelope 7", () => {
	const api = bridge(),
		native = (fields: Record<string, unknown>) => api.bridge.native({ v: 7, ...fields }),
		page = (fields: Record<string, unknown>) => api.bridge.page({ v: 7, ...fields });
	const tab = {
		id: "tab-1",
		kind: "published",
		title: "Doc",
		dirty: false,
		active: true,
		preview: false,
		documentId: "md-0123456789abcdef0123",
	};
	native({
		type: "pane",
		tabs: [tab],
		root: { path: "/srv/repo", display: "/srv/repo", git: true },
		explorerAvailable: true,
	});
	native({
		type: "pane",
		tabs: [
			{
				id: "tab-2",
				kind: "comparison",
				title: "Uncommitted",
				dirty: false,
				active: true,
				preview: false,
				path: "src/a.ts",
				compare: { kind: "uncommitted" },
			},
			{
				id: "tab-3",
				kind: "local-file",
				title: "plan.md",
				dirty: false,
				active: false,
				preview: true,
				path: ".pi/markdown/plan.md",
				filePath: "/srv/repo/.pi/markdown/plan.md",
				repositoryPath: "plan.md",
			},
		],
		root: { path: "/srv/repo", display: "/srv/repo", git: true },
		explorerAvailable: true,
	});
	assert.throws(() =>
		native({
			type: "pane",
			tabs: [tab, { ...tab, id: "tab-x" }],
			root: { path: "/srv/repo", display: "/srv/repo", git: true },
			explorerAvailable: true,
		}),
	);
	native({ type: "empty" });
	assert.throws(() => native({ type: "empty", extra: 1 }));
	native({ type: "command", name: "toggleExplorer" });
	native({ type: "command", name: "focusExplorer", args: { section: "library" } });
	assert.throws(() => native({ type: "command", name: "focusExplorer", args: { section: "other" } }));

	const explorerState = {
		open: true,
		width: 280,
		section: "library",
		files: { filter: "src", toggled: ["src/core"], collapsed: [], loaded: ["vendor"] },
		changes: { compare: { kind: "uncommitted" }, filter: "", toggled: [], collapsed: [] },
		library: { scope: "repository", sort: "read", filter: "plan", selected: ["tok:1"] },
	};
	native({ type: "explorer", state: explorerState });
	page({ type: "explorer", state: explorerState });
	assert.throws(() =>
		page({ type: "explorer", state: { ...explorerState, files: { ...explorerState.files, loaded: ["../x"] } } }),
	);

	page({ type: "command", name: "tabActivate", args: { id: "tab-1" } });
	page({ type: "command", name: "tabClose", args: { id: "tab-1" } });
	page({ type: "command", name: "tabKeep", args: { id: "tab-1" } });
	page({ type: "command", name: "tabNew", args: {} });
	page({ type: "command", name: "toggleExplorer", args: {} });
	page({ type: "command", name: "explorerOpenPath", args: { path: "README.md", preview: true } });
	page({ type: "command", name: "explorerOpenChange", args: { compare: { kind: "staged" }, path: "src/a.ts" } });
	page({
		type: "command",
		name: "saveSettings",
		args: { patch: { explorerWidth: 300, explorerOpen: false } },
	});
	assert.throws(() =>
		page({
			type: "command",
			name: "saveSettings",
			args: { patch: { outlineWidth: 240 } },
		}),
	);
	assert.throws(() =>
		native({
			type: "command",
			name: "applySettings",
			args: { outlineOpen: true },
		}),
	);
});

test("a local file names itself by its path and file name up to the system's path limit", () => {
	const api = bridge();
	const accepts = (path: string) => {
		try {
			api.bridge.native({
				v: 7,
				type: "documentMetadata",
				presentation: "p",
				previousDocumentKey: "k",
				meta: {
					documentKey: "k",
					documentId: `file:${path}`,
					kind: "localFile",
					title: "T",
					shortId: path.slice(path.lastIndexOf("/") + 1),
					revision: null,
					revisions: [],
					digest: "g",
					capturedSource: false,
					standing: null,
					location: { kind: "file", path, display: path },
				},
			});
			return true;
		} catch {
			return false;
		}
	};
	// 1,024 bytes is the system's limit of a whole path; a file name may take 255 of them.
	const name = `${"n".repeat(252)}.md`,
		deep = `/srv/${"f".repeat(59).concat("/").repeat(12)}${name}`;
	assert.ok(deep.length > 950 && deep.length < 1024);
	assert.equal(accepts(deep), true);
	assert.equal(accepts(`/srv/${"é".repeat(2200)}.md`), false, "the bound counts UTF-8 bytes");
});
