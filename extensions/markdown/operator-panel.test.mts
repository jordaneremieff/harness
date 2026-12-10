import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { PanelHost } from "./frame.ts";
import { panelOperations } from "./operator-panel.ts";
import { PAGE_BYTES, readPanelRequest, responsePage } from "./panel-protocol.ts";
import { responseRow, responseSnapshot } from "./responses.ts";
import { MarkdownStore } from "./store.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

test("panel import registers and emits nothing and creates no store", async () => {
	const root = await mkdtemp(join(tmpdir(), "markdown-panel-import-"));
	try {
		const path = new URL("./operator-panel.ts", import.meta.url).href;
		const script = `const module = await import(${JSON.stringify(path)}); const panel = module.operatorPanel(); process.stdout.write(JSON.stringify({version:panel.version,title:panel.title}));`;
		const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
			cwd: root,
			env: { ...process.env, PI_MARKDOWN_DIR: join(root, "store"), PI_HARNESS_FILE: join(root, "no-settings.json") },
			timeout: 10000,
			maxBuffer: 8192,
		});
		assert.deepEqual(JSON.parse(result.stdout), { version: 2, title: "Markdown" });
		assert.equal(result.stderr, "");
		assert.deepEqual(await readdir(root), []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
function panelHost(request: PanelHost["request"], signal = new AbortController().signal): PanelHost {
	return {
		theme: {} as Theme,
		requestRender: () => {},
		notify: () => {},
		push: () => {},
		back: () => {},
		close: () => {},
		target: { id: "s:1", label: "captured" },
		signal,
		request,
	};
}

test("attached Read here assembles the selected exact response and drops a cancelled second page", async () => {
	const first = `First part\n${"a".repeat(PAGE_BYTES - 12)}界`;
	const last = "Retained tail after the page boundary";
	const message = fauxAssistantMessage(first, { stopReason: "aborted" });
	message.content.push({ type: "text", text: last });
	const response = responseSnapshot(message, "43", { kind: "native-response", session: "s", conversation: "1" });
	assert.ok(response);
	const row = responseRow(response);
	const view = new AbortController();
	const offsets: number[] = [];
	let cancel = false;
	const host = panelHost(async (data, signal) => {
		const request = readPanelRequest(data);
		if (request.op === "recent")
			return { text: "previews", data: { op: "recent", rows: [row], cutoff: "43", visited: 1, stop: "end" } };
		assert.equal(request.op, "response", "the reader asks for no live connection");
		assert.equal(request.entryId, "43");
		assert.equal(signal, view.signal);
		offsets.push(request.offset);
		if (cancel && request.offset > 0) view.abort();
		return { text: "page", data: JSON.parse(JSON.stringify(responsePage(response, request.offset))) };
	});
	const operations = panelOperations(host);
	const [listed] = (await operations.load("recent", view.signal)).rows;
	assert.deepEqual(await operations.readHere(listed, view.signal), {
		text: `${first}\n\n${last}`,
		completeness: { state: "partial", reason: "aborted" },
	});
	assert.deepEqual(offsets, [0, responsePage(response, 0).nextOffset]);
	cancel = true;
	await assert.rejects(operations.readHere(listed, view.signal), /abort/iu);
	assert.equal(host.signal.aborted, false, "only the terminal reader was cancelled");
	assert.deepEqual(offsets.slice(2), offsets.slice(0, 2), "no retry or subsequent operation");
});

test("attached Read here checks the local root, store identity and digest of the listed revision", async () => {
	const root = await mkdtemp(join(tmpdir(), "markdown-panel-revision-"));
	try {
		const store = new MarkdownStore(join(root, "store"));
		const input = (source: string) => ({
			title: "Published title",
			source,
			contentOrigin: { kind: "tool" as const, capturedAt: new Date().toISOString() },
		});
		const first = await store.create(input("# First revision\n\nExact source"));
		const identity = await store.identity();
		assert.ok(identity);
		const host = panelHost(async (data) => {
			assert.deepEqual(data, { op: "published" }, "published source must come only from the local store");
			return {
				text: "published",
				data: {
					op: "published",
					rows: [{ ...first.document, standing: "inbox" }],
					root: store.root,
					storeId: identity.storeId,
					limited: false,
					unreadable: 0,
				},
			};
		});
		const operations = panelOperations(host);
		const [listed] = (await operations.load("published", host.signal)).rows;
		assert.equal(listed.kind, "document");
		await store.update(first.document.id, 1, input("New current revision, not selected"));
		assert.equal((await operations.readHere(listed, host.signal)).text, first.source);
		await assert.rejects(
			operations.readHere({ ...listed, storeId: "0".repeat(32) }, host.signal),
			/store identity differs/u,
		);
		await assert.rejects(
			operations.readHere({ ...listed, root: join(root, "absent") }, host.signal),
			/store is not available/u,
		);
		await assert.rejects(
			operations.readHere(
				{ ...listed, document: { ...listed.document, digest: `sha256:${"0".repeat(64)}` } },
				host.signal,
			),
			/revision differs from the listed one/u,
		);
		assert.deepEqual(await readdir(root), ["store"]);
		assert.deepEqual(await readdir(join(store.root, "snapshots")), []);
		assert.deepEqual(await readdir(join(store.root, "opens")), []);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("native view drops a page when its captured target closes", async () => {
	const response = responseSnapshot(fauxAssistantMessage("Exact response"), "42", {
		kind: "native-response",
		session: "s",
		conversation: "1",
	});
	assert.ok(response);
	const controller = new AbortController();
	const host = panelHost(async () => {
		controller.abort();
		return { text: "page", data: JSON.parse(JSON.stringify(responsePage(response, 0))) };
	}, controller.signal);
	await assert.rejects(
		panelOperations(host).read(
			{
				kind: "response",
				response: {
					entryId: "42",
					preview: "Exact response",
					bytes: 14,
					stop: "stop",
					completeness: { state: "complete" },
				},
			},
			controller.signal,
		),
		/abort/iu,
	);
});
