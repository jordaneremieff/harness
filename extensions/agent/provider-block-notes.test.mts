import assert from "node:assert/strict";
import { it } from "node:test";
import type { ProviderBlockFact } from "./provider-block-facts.ts";
import {
	appendProviderBlockReceipt,
	nativeOutcomeProvider,
	outcomeProvider,
	PROVIDER_BLOCK_NOTE_AGE_MS,
	PROVIDER_BLOCK_NOTE_LIMIT,
	PROVIDER_BLOCK_NOTES_KEY,
	PROVIDER_BLOCK_SECTION,
	PROVIDER_BLOCK_SECTION_BYTES,
	ProviderBlockNotes,
	processProviderBlockNotes,
	providerBlockReceiptText,
	providerBlockSectionForWindow,
	renderProviderBlockSection,
	shownProviderBlockText,
} from "./provider-block-notes.ts";

const NOW = Date.parse("2026-11-14T03:00:00.000Z");

function block(
	provider: string,
	modelId: string,
	timestamp: number,
	error = "429: weekly usage limit reached",
	extra: Partial<ProviderBlockFact> = {},
): ProviderBlockFact {
	return {
		blockId: `block-${provider}-${timestamp}`,
		conversationId: 1,
		providerSessionId: "provider-session",
		epoch: 0,
		model: { provider, modelId },
		error,
		errorRedacted: false,
		errorTruncated: false,
		source: "provider",
		timestamp,
		originalResults: [{ sessionId: `agent-${provider}`, submissionId: 3 }],
		omittedOriginalResults: 0,
		...extra,
	};
}

it("records the provider block of a delivered result and ignores other details", () => {
	const notes = new ProviderBlockNotes();
	assert.equal(notes.observe(undefined), false);
	assert.equal(notes.observe({ status: "done" }), false);
	assert.equal(notes.observe({ providerBlock: { blockId: "x" } }), false, "an invalid fact is not recorded");
	assert.equal(notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000) }), true);
	assert.deepEqual(notes.current(NOW), [
		{
			provider: "alpha",
			modelId: "a-1",
			timestamp: NOW - 60_000,
			evidence: "429: weekly usage limit reached",
			conversationId: "agent-alpha",
		},
	]);
});

it("keeps the newest block per provider, bounds the providers and drops old notes", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 120_000, "older") });
	notes.observe({ providerBlock: block("alpha", "a-2", NOW - 60_000, "newer") });
	assert.equal(notes.observe({ providerBlock: block("alpha", "a-1", NOW - 90_000, "late older") }), false);
	assert.equal(notes.forProvider("alpha", NOW)?.evidence, "newer");
	for (let index = 0; index < PROVIDER_BLOCK_NOTE_LIMIT + 2; index++)
		notes.observe({ providerBlock: block(`p${index}`, "m", NOW - 1000 + index) });
	assert.equal(notes.current(NOW).length, PROVIDER_BLOCK_NOTE_LIMIT);
	assert.equal(notes.forProvider("alpha", NOW), undefined, "the oldest recorded provider leaves first");
	const aged = new ProviderBlockNotes();
	aged.observe({ providerBlock: block("beta", "b", NOW - PROVIDER_BLOCK_NOTE_AGE_MS - 1) });
	assert.deepEqual(aged.current(NOW), []);
	assert.equal(renderProviderBlockSection(aged, NOW), undefined, "no section without a current note");
});

it("renders past evidence with its time, model and provider text, without control characters", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({
		providerBlock: block(
			"alpha",
			"a-1",
			NOW - 3 * 60 * 60_000,
			'429:\u001b[31m {"message":"Weekly limit exhausted"}\n',
			{ errorRedacted: true, errorTruncated: true },
		),
	});
	notes.observe({ providerBlock: block("beta", "b-1", NOW - 5 * 60_000) });
	const section = renderProviderBlockSection(notes, NOW);
	assert.ok(section);
	const lines = section.split("\n");
	assert.match(lines[0], /past evidence .* not current provider state/);
	assert.equal(lines[1], "- beta/b-1 at 2026-11-14T02:55:00.000Z, agent agent-beta: 429: weekly usage limit reached");
	assert.equal(
		lines[2],
		'- alpha/a-1 at 2026-11-14T00:00:00.000Z, agent agent-alpha: 429: [31m {"message":"Weekly limit exhausted"} [credential redacted] [truncated]',
	);
	assert.match(lines[3], /nothing substitutes automatically/);
	assert.ok(!section.includes("\u001b"));
});

it("names an earlier refusal in a receipt only for the selected provider", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000) });
	assert.equal(providerBlockReceiptText(notes, "beta", NOW), undefined);
	assert.equal(
		providerBlockReceiptText(notes, "alpha", NOW),
		"Earlier provider refusal for the selected provider, past evidence and not current state: alpha/a-1 at 2026-11-14T02:59:00.000Z (1 min ago), agent agent-alpha: 429: weekly usage limit reached",
	);
});

it("reads the agent provider from a spawn or configure outcome's compact status", () => {
	assert.equal(
		outcomeProvider({
			sessionId: "s",
			status: { agent: { model: { provider: "alpha", modelId: "a-1" }, thinkingLevel: "high" } },
		}),
		"alpha",
	);
	assert.equal(outcomeProvider({ sessionId: "s", snapshotError: "unavailable" }), undefined);
	assert.equal(outcomeProvider(null), undefined);
	assert.equal(outcomeProvider({ status: { agent: { model: { provider: "" } } } }), undefined);
});

it("adds the receipt sentence only to model-choice tools whose outcome names a noted provider", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000) });
	const outcome = { sessionId: "s", status: { agent: { model: { provider: "alpha", modelId: "a-2" } } } };
	for (const tool of ["agent_spawn", "agent_brief"]) {
		const spawned: Array<{ type: string; text?: string }> = [{ type: "text", text: "{}" }];
		appendProviderBlockReceipt(tool, spawned, outcome, notes, NOW);
		assert.equal(spawned.length, 2);
		assert.match(String(spawned[1].text), /^Earlier provider refusal for the selected provider/);
	}
	const status: Array<{ type: string }> = [{ type: "text" }];
	appendProviderBlockReceipt("agent_status", status, outcome, notes, NOW);
	assert.equal(status.length, 1, "observation tools carry no receipt sentence");
	const other: Array<{ type: string }> = [{ type: "text" }];
	appendProviderBlockReceipt(
		"agent_configure",
		other,
		{ status: { agent: { model: { provider: "beta", modelId: "b" } } } },
		notes,
		NOW,
	);
	assert.equal(other.length, 1, "another provider gets no sentence");
});

it("renders identical bytes for one set of notes and changes only with the notes", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000) });
	const first = renderProviderBlockSection(notes, NOW);
	const later = NOW + 6 * 60 * 60_000;
	assert.ok(first);
	assert.equal(
		renderProviderBlockSection(notes, later),
		first,
		"a later read of the same notes renders identical bytes",
	);
	assert.notEqual(providerBlockReceiptText(notes, "alpha", later), providerBlockReceiptText(notes, "alpha", NOW));
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000) });
	assert.equal(renderProviderBlockSection(notes, NOW + 60_000), first, "a repeated block changes nothing");
	notes.observe({ providerBlock: block("beta", "b-1", NOW) });
	assert.notEqual(renderProviderBlockSection(notes, NOW + 60_000), first, "a new block changes the section");
	assert.equal(
		renderProviderBlockSection(notes, NOW + PROVIDER_BLOCK_NOTE_AGE_MS + 120_000),
		undefined,
		"the section leaves when its notes age out",
	);
});

it("bounds the section in bytes and says how many older notes it omits", () => {
	const notes = new ProviderBlockNotes();
	const wide = "\u{1F600}".repeat(400);
	for (let index = 0; index < PROVIDER_BLOCK_NOTE_LIMIT; index++)
		notes.observe({ providerBlock: block(`${"p".repeat(60)}${index}`, "m".repeat(200), NOW - 1000 + index, wide) });
	const section = renderProviderBlockSection(notes, NOW);
	assert.ok(section);
	assert.ok(
		Buffer.byteLength(section) <= PROVIDER_BLOCK_SECTION_BYTES,
		`section is ${Buffer.byteLength(section)} bytes`,
	);
	const shown = section.split("\n").filter((text) => text.startsWith("- ")).length;
	assert.ok(shown >= 1 && shown < PROVIDER_BLOCK_NOTE_LIMIT);
	assert.match(
		section,
		new RegExp(`${PROVIDER_BLOCK_NOTE_LIMIT - shown} older notes? (is|are) omitted by the size bound`),
	);
});

it("shares one process-wide store between callers and ignores entries of another shape", () => {
	const globals = globalThis as unknown as Record<PropertyKey, unknown>;
	const previous = globals[PROVIDER_BLOCK_NOTES_KEY];
	try {
		delete globals[PROVIDER_BLOCK_NOTES_KEY];
		assert.equal(processProviderBlockNotes().observeBlock(block("alpha", "a-1", NOW - 60_000)), true);
		assert.equal(
			processProviderBlockNotes().forProvider("alpha", NOW)?.modelId,
			"a-1",
			"a second caller reads the same notes",
		);
		const store = globals[PROVIDER_BLOCK_NOTES_KEY] as { notes: Map<string, unknown> };
		store.notes.set("beta", { provider: "beta", timestamp: "not a number" });
		assert.deepEqual(
			processProviderBlockNotes()
				.current(NOW)
				.map((note) => note.provider),
			["alpha"],
			"a malformed entry is ignored",
		);
		assert.equal(processProviderBlockNotes().observeBlock({ blockId: "x" }), false);
		store.notes.set("delta", { provider: "delta", modelId: "d", timestamp: 9e15, evidence: "e", conversationId: "c" });
		assert.equal(
			renderProviderBlockSection(processProviderBlockNotes(), NOW)?.includes("delta"),
			false,
			"a time outside the Date range is ignored",
		);
		globals[PROVIDER_BLOCK_NOTES_KEY] = null;
		assert.deepEqual(processProviderBlockNotes().current(NOW), [], "a null value is not used");
		assert.equal(globals[PROVIDER_BLOCK_NOTES_KEY], null, "and stays in place");
		globals[PROVIDER_BLOCK_NOTES_KEY] = { version: 2, notes: "other" };
		const local = processProviderBlockNotes();
		assert.equal(local.observeBlock(block("gamma", "g", NOW)), true);
		assert.deepEqual(
			globals[PROVIDER_BLOCK_NOTES_KEY],
			{ version: 2, notes: "other" },
			"a value of another shape stays in place",
		);
		assert.deepEqual(
			processProviderBlockNotes().current(NOW),
			[],
			"another caller does not see that caller's local notes",
		);
	} finally {
		if (previous === undefined) delete globals[PROVIDER_BLOCK_NOTES_KEY];
		else globals[PROVIDER_BLOCK_NOTES_KEY] = previous;
	}
});

it("reads a tagged shown section and keeps an absent one absent", () => {
	const text = "- alpha/a-1 at 2026-11-14T02:59:00.000Z, agent agent-alpha: 429: limit";
	assert.equal(
		shownProviderBlockText({
			[PROVIDER_BLOCK_SECTION]: `<${PROVIDER_BLOCK_SECTION}>\n${text}\n</${PROVIDER_BLOCK_SECTION}>`,
		}),
		text,
	);
	assert.equal(shownProviderBlockText({}), undefined);
	assert.equal(shownProviderBlockText({ [PROVIDER_BLOCK_SECTION]: null }), undefined);
	assert.equal(shownProviderBlockText(undefined), undefined);
});

it("holds the section a window shows and reads notes only for a fresh window", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000, "weekly limit") });
	const first = providerBlockSectionForWindow(notes, {}, false, NOW);
	assert.ok(first);
	assert.match(first, /alpha\/a-1/u, "the first request of a window reads the current notes");
	const shown = { [PROVIDER_BLOCK_SECTION]: `<${PROVIDER_BLOCK_SECTION}>\n${first}\n</${PROVIDER_BLOCK_SECTION}>` };
	notes.observe({ providerBlock: block("beta", "b-1", NOW + 1000, "monthly limit") });
	assert.equal(
		providerBlockSectionForWindow(notes, shown, true, NOW + 2000),
		first,
		"a new note does not edit a window that already shows the section",
	);
	notes.clear();
	assert.equal(
		providerBlockSectionForWindow(notes, shown, true, NOW + 3000),
		first,
		"an expired note does not remove a section the window shows",
	);
	notes.observe({ providerBlock: block("gamma", "g-1", NOW + 3000, "daily limit") });
	assert.equal(
		providerBlockSectionForWindow(notes, {}, true, NOW + 4000),
		undefined,
		"a window that started without the section keeps it absent even when a note exists",
	);
	const replacedStale = providerBlockSectionForWindow(notes, shown, false, NOW + 5000);
	assert.ok(replacedStale);
	assert.match(replacedStale, /gamma\/g-1/u, "a fresh window replaces a retained shown block");
	assert.doesNotMatch(replacedStale, /alpha\/a-1/u, "a fresh window drops the stale block");
	const fresh = providerBlockSectionForWindow(notes, {}, false, NOW + 5 * 24 * 60 * 60_000);
	assert.ok(fresh);
	assert.match(fresh, /gamma\/g-1/u, "a fresh window reads the notes that are still current");
	assert.doesNotMatch(fresh, /alpha\/a-1/u, "a fresh window drops a note that aged out");
	notes.observe({ providerBlock: block("beta", "b-1", NOW + 1000, "monthly limit") });
	const replaced = providerBlockSectionForWindow(notes, {}, false, NOW + 6 * 24 * 60 * 60_000);
	assert.ok(replaced);
	assert.match(replaced, /gamma\/g-1/u);
	assert.match(replaced, /beta\/b-1/u, "a fresh window includes every currently eligible note");
	const expired = providerBlockSectionForWindow(notes, {}, false, NOW + PROVIDER_BLOCK_NOTE_AGE_MS + 120_000);
	assert.equal(expired, undefined, "a fresh window after expiry has no section");
});

it("reads the selected provider from native model-choice details", () => {
	assert.equal(nativeOutcomeProvider({ selection: { values: { model: "alpha/a-1" } } }), "alpha");
	assert.equal(nativeOutcomeProvider({ after: { model: "beta/b-2" } }), "beta");
	assert.equal(nativeOutcomeProvider({ status: { agent: { model: { provider: "gamma" } } } }), "gamma");
	assert.equal(nativeOutcomeProvider({ selection: { values: { model: "alpha/" } } }), undefined);
	assert.equal(nativeOutcomeProvider({ selection: { values: {} }, after: { model: null } }), undefined);
	assert.equal(nativeOutcomeProvider("not details"), undefined);
	assert.equal(nativeOutcomeProvider(undefined), undefined);
	assert.equal(nativeOutcomeProvider({ after: { model: "provider/model/extra" } }), "provider");
	assert.equal(nativeOutcomeProvider({ after: { model: "/model" } }), undefined);
});

it("does not report a refusal when the result names no selected provider", () => {
	const notes = new ProviderBlockNotes();
	notes.observe({ providerBlock: block("alpha", "a-1", NOW - 60_000) });
	assert.equal(providerBlockReceiptText(notes, undefined, NOW), undefined);
});
