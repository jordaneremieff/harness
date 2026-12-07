/**
 * Prefix stability of ordinary provider requests with the harness's context and discovery extensions.
 * The provider records the full message array after every context hook in an isolated Pi SDK session.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
	createCodemodeExtension,
	createToolSearchExtension,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
	messageText,
	noteHead,
	noteIndexes,
	ordinarySession,
} from "../extensions/agent/ordinary-continuity-fixture.mts";
import { ProviderBlockNotes } from "../extensions/agent/provider-block-notes.ts";
import { assertPreferenceEdits } from "../extensions/agent/settings-fixture.mts";
import { checkPromptWindow, windowClock } from "./prompt-window-fixture.mts";
import { registerOrdinary as editor } from "../extensions/editor/ordinary.ts";
import { markdownMessages } from "../extensions/markdown/application-messages.ts";
import memory from "../extensions/memory/index.ts";
import pillars from "../extensions/pillars/index.ts";
import policy from "../extensions/policy/index.ts";
import registry from "../extensions/registry/index.ts";
import slop from "../extensions/slop/index.ts";
import stash from "../extensions/stash/index.ts";

/**
 * Requires `later` to begin with exactly the provider messages of `earlier`. A failure names
 * the first differing index and a bounded excerpt of both values.
 */
function assertPrefix(earlier: readonly Message[], later: readonly Message[], label: string): void {
	assert.ok(
		later.length > earlier.length,
		`${label}: the later request has ${later.length} messages, the earlier one ${earlier.length}`,
	);
	const index = earlier.findIndex((message, position) => !isDeepStrictEqual(message, later[position]));
	if (index < 0) return;
	const before = JSON.stringify(earlier[index]),
		after = JSON.stringify(later[index]);
	let offset = 0;
	while (offset < before.length && before[offset] === after[offset]) offset++;
	const from = Math.max(0, offset - 80);
	assert.fail(
		`${label}: message ${index} (${earlier[index].role}) differs at serialized offset ${offset}: ${before.slice(from, offset + 240)} became ${after.slice(from, offset + 240)}`,
	);
}

it("keeps the ordinary provider prefix across idle inputs, tool discovery, and a compaction", {
	timeout: 60000,
}, async (t) => {
	const store = realpathSync(mkdtempSync(join(tmpdir(), "ocp-")));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const f = await ordinarySession(t, {
		// The session crosses its planning budget and the first continuity threshold of the capacity observer in one turn.
		budget: 100000,
		defaultTools: ["+codemode", "+tool_search"],
		after: [memory, pillars, policy, registry, slop, stash, createCodemodeExtension(), createToolSearchExtension()],
		env: {
			PI_MEMORY_DIR: join(store, "memory"),
			PI_PILLARS_CORPUS: realpathSync(new URL("../pillars", import.meta.url)),
			PI_PILLARS_DIR: join(store, "pillars"),
			PI_POLICY_DIR: join(store, "policy"),
			PI_POLICY_MODE: "annotate",
			PI_SLOP_DIR: join(store, "slop"),
			PI_STASH_DIR: join(store, "stash"),
			PI_STASH_CHECKPOINT_DIR: join(store, "checkpoints"),
		},
	});
	const retainedNotices = () =>
		f.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []));

	f.script.push(
		{ tool: ["agent_send", { sessionId: f.target, message: "Open task" }], tokens: 1000 },
		{ tool: ["probe", {}], tokens: 111000 },
		{ text: "FIRST_DONE", tokens: 111500 },
	);
	const first = (await f.prompt("First input")).map((request) => request.messages);
	assert.equal(first.length, 3);
	assertPrefix(first[0], first[1], "request 1 to 2");
	assertPrefix(first[1], first[2], "request 2 to 3");
	f.script.push({ tool: ["tool_search", { query: "registry", limit: 1 }] }, { text: "FOUND" });
	const [second, found] = (await f.prompt("Second input")).map((request) => request.messages);
	assertPrefix(first[2], second, "next input after idle");
	assertPrefix(second, found, "request after discovery");
	const initial = getCurrentTools(second);
	for (const name of [
		"agent_send",
		"read",
		"codemode",
		"tool_search",
		"memory_search",
		"memory_recall",
		"memory_add",
		"pillars",
		"stash_write",
	])
		assert.ok(
			initial.some((tool) => tool.name === name),
			`${name} is offered`,
		);
	assert.ok(!initial.some((tool) => tool.name === "registry"));
	const discovered = getCurrentTools(found);
	assert.deepEqual(discovered.slice(0, -1), initial);
	assert.equal(discovered.at(-1)?.name, "registry");
	for (const request of [...first, second, found])
		assert.deepEqual(noteIndexes(request), [], "no compaction summary means no note");
	assert.ok(
		retainedNotices().some((type) => type.startsWith("agent.")),
		"the Agent extension retained a notice",
	);
	assert.ok(
		retainedNotices().some((type) => !type.startsWith("agent.")),
		"another loaded extension retained a notice",
	);
	const retained = retainedNotices().length;
	await assertPreferenceEdits(
		f.harnessFile,
		found,
		async (input) => (await f.prompt(input)).map((r) => r.messages),
		assertPrefix,
	);

	f.state.summary = "PACKAGE_SUMMARY";
	await f.session.compact();
	f.script.push({ tool: ["probe", {}], tokens: 3000 }, { text: "THIRD_DONE", tokens: 3100 });
	const third = (await f.prompt("Third input")).map((request) => request.messages);
	assert.equal(third.length, 2);
	assert.deepEqual(getCurrentTools(third[0]), discovered);
	const [head] = f.heads();
	for (const request of third) {
		const [index] = noteIndexes(request);
		assert.equal(noteIndexes(request).length, 1);
		assert.ok(
			messageText(request[index - 1]).includes("PACKAGE_SUMMARY"),
			"the note follows the compaction summary directly",
		);
		assert.equal(noteHead(request[index]), head);
		assert.ok(
			messageText(request[index]).includes(`"sessionId":"${f.target}","submissionId":1`),
			"the note lists the open request",
		);
	}
	assert.deepEqual(
		noteIndexes(third[1]),
		noteIndexes(third[0]),
		"the note keeps its place in the two requests after the compaction",
	);
	assertPrefix(third[0], third[1], "request 1 to 2 after the compaction");
	const [fourth] = (await f.prompt("Fourth input")).map((request) => request.messages);
	assertPrefix(third[1], fourth, "request 2 to 3 after the compaction");
	assert.deepEqual(noteIndexes(fourth), noteIndexes(third[0]));
	assert.ok(retainedNotices().length >= retained);
});

it("keeps ordinary prompt sections within their context window", { timeout: 60000 }, async (t) => {
	const start = windowClock(t);
	const store = realpathSync(mkdtempSync(join(tmpdir(), "ocw-")));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const slopDir = join(store, "slop");
	const notes = new ProviderBlockNotes();
	const readNotes = notes.current.bind(notes);
	t.mock.method(ProviderBlockNotes.prototype, "current", readNotes);
	const f = await ordinarySession(t, {
		defaultTools: ["+editor", "+pillars"],
		after: [slop, editor, pillars],
		env: {
			PI_SLOP_DIR: slopDir,
			PI_PILLARS_CORPUS: realpathSync(new URL("../pillars", import.meta.url)),
			PI_PILLARS_DIR: join(store, "pillars"),
		},
	});
	await checkPromptWindow(
		t,
		{
			native: false,
			slopDir,
			async ask(input, call) {
				if (call) f.script.push({ tool: call });
				const request = (await f.prompt(input)).at(-1);
				assert.ok(request);
				return request.messages;
			},
			refuse: (block) => assert.ok(notes.observeBlock(block)),
			reopen: f.restart,
			async compact() {
				await f.session.compact();
			},
		},
		start,
	);
});

const markdown: ExtensionFactory = (pi) => {
	markdownMessages(pi);
};
for (const memoryFirst of [false, true]) {
	it(`preserves direct input after application messages with Memory ${memoryFirst ? "first" : "last"}`, {
		timeout: 20000,
	}, async (t) => {
		const store = realpathSync(mkdtempSync(join(tmpdir(), "ocp-")));
		t.after(() => rmSync(store, { recursive: true, force: true }));
		const corpus = join(store, "memory");
		mkdirSync(corpus);
		const subjectText = "portable amber cobalt quartz violet cedar";
		const noteName = "portable-amber-cobalt-quartz-violet-cedar.md";
		const account = `---\nstatus: active\nsuperseded_by: null\ntitle: ${subjectText}\n---\n## Summary\nAmber and cobalt differed under reflected light.\n`;
		const notePath = join(corpus, noteName);
		writeFileSync(notePath, account);
		writeFileSync(join(corpus, "README.md"), "# Fixture corpus\n");
		const f = await ordinarySession(t, {
			after: memoryFirst ? [memory, editor, markdown] : [markdown, editor, memory],
			env: { PI_MEMORY_DIR: corpus },
		});
		const assertNoAutomaticMemory = (messages: Message[]) => {
			assert.doesNotMatch(getCurrentSystemPrompt(messages), /<memory_index>|portable-amber-cobalt-quartz-violet-cedar/);
			assert.ok(messages.every((message) => !messageText(message).includes("Memory notice.")));
		};
		for (const [source, application] of [
			["markdown", "Markdown reader"],
			["editor", "Editor"],
		]) {
			const id = randomUUID(),
				subject = `Question from ${application}`;
			const header = `[${application}] #${id.slice(0, 8)} · ${subject} · reply in your final message`;
			const message = {
				customType: "application-message",
				display: true,
				content: `${header}\n\n${subjectText}`,
				details: { version: 1, source, application, id, subject, reply: "final" },
			};
			await f.session.sendCustomMessage(message, { triggerTurn: true });
			await f.session.waitForIdle();
			const projected = f.requests.at(-1)?.messages ?? [];
			const index = projected.findIndex((row) => row.role === "user" && messageText(row).includes(header));
			assert.ok(index >= 0, `Pi projects the ${application} task`);
			assert.ok(messageText(projected[index]).includes(`${application} guidance:`));
			assertNoAutomaticMemory(projected);
		}
		const statement = `From now on, I prefer ${subjectText} for diagrams.`;
		f.script.push({ tool: ["probe", {}] }, { text: "checked" });
		const [request, continuation] = await f.prompt(statement);
		assert.ok(request.messages.some((row) => row.role === "user" && messageText(row).includes(statement)));
		assertNoAutomaticMemory(request.messages);
		assertNoAutomaticMemory(continuation.messages);
		assert.deepEqual(readdirSync(corpus, { recursive: true }).sort(), ["README.md", noteName]);
		assert.equal(readFileSync(notePath, "utf8"), account);
		assertPrefix(request.messages, continuation.messages, "tool continuation after the direct input");
		assert.ok(
			f.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "application-message")
				.every((entry) => entry.type === "custom_message" && !String(entry.content).includes(" guidance:")),
			"the application rewrites stay out of session history",
		);
	});
}
