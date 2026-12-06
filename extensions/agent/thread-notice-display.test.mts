import assert from "node:assert/strict";
import { it } from "node:test";
import type { Communication } from "./communication.ts";
import {
	THREAD_NOTICE_DISPLAY_UNITS,
	threadEventDisplayText,
	threadNoticeDisplayText,
	threadNoticeSummary,
} from "./thread-notice-display.ts";

const event = (kind: string, message: string, source = "") => ({ kind, message, source });
const notice = (
	overrides: Partial<Extract<Communication, { kind: "notice" }>["metadata"]> = {},
	text = "",
	name?: string,
): Extract<Communication, { kind: "notice" }> => ({
	format: "agent.communication/1",
	kind: "notice",
	sender: { identity: "7f7f7f7f-1111-4222-8333-444444444444", ...(name === undefined ? {} : { name }) },
	body: { text, complete: false, redacted: false },
	recordedAt: 1,
	metadata: {
		threadId: "thread-a",
		title: "Parser contract",
		event: 4,
		frameRevision: 1,
		eventKind: "contribution",
		passive: true,
		...overrides,
	},
});

it("shows what an event says instead of its stored form", () => {
	assert.match(
		threadEventDisplayText(event("carried-authority", "Hold publication.", "Operator chat, 18 Nov")),
		/Hold publication\.[\s\S]*Source: Operator chat, 18 Nov/u,
	);
	assert.equal(
		threadEventDisplayText(event("join", "Joined the thread.")),
		"",
		"a join without a statement has no text beyond its heading",
	);
	assert.equal(threadEventDisplayText(event("leave", "Left the thread.")), "");
	assert.match(threadEventDisplayText(event("join", "Reviewing the parser; holds the gate.")), /holds the gate/u);
	assert.equal(threadEventDisplayText(event("close", "Landed on main.")), "Landed on main.");
	const frame = JSON.stringify({
		title: "Parser contract",
		purpose: "Settle the parser contract.",
		authority: "Operator: no publication.",
		source: "Chat",
		restrictions: "",
		acceptance: "Tests pass.",
		integrator: "7f7f7f7f-1111-4222-8333-444444444444",
	});
	const revised = threadEventDisplayText(event("revise", frame));
	for (const fact of [
		"Settle the parser contract.",
		"Operator direction (as carried)",
		"Operator: no publication.",
		"Chat",
		"Tests pass.",
	])
		assert.ok(revised.includes(fact), fact);
	assert.doesNotMatch(revised, /[{}"]|integrator/u, "the frame JSON and identities stay out of the display");
	assert.equal(
		threadEventDisplayText(event("create", "not a frame")),
		"not a frame",
		"an unreadable frame keeps its stored text",
	);
});

it("keeps the whole text for a notified recipient and an excerpt cut at a word for a passive one", () => {
	const long = `${"word ".repeat(100)}end`;
	assert.equal(threadNoticeDisplayText(event("contribution", long), false), long);
	const excerpt = threadNoticeDisplayText(event("contribution", long), true);
	assert.ok(excerpt.endsWith("word…"), excerpt);
	assert.ok(excerpt.length <= THREAD_NOTICE_DISPLAY_UNITS + 1);
	assert.equal(threadNoticeDisplayText(event("contribution", "Short post."), true), "Short post.");
});

it("summarises a notice by what happened, its thread and the start of its text", () => {
	const named = threadNoticeSummary(notice({}, "The parser\n  rejects empty frames.", "Peer"));
	assert.match(named, /Thread post #4.*Parser contract.*Peer.*The parser rejects empty frames\./u);
	const unnamed = threadNoticeSummary(notice({ eventKind: "close", title: undefined }));
	assert.match(unnamed, /Thread closed #4.*thread-a/u);
	assert.doesNotMatch(unnamed, /7f7f7f7f/u, "the status tail does not expose a bare sender identity");
	const untyped = threadNoticeSummary(notice({ eventKind: undefined, event: undefined }, "", "Peer"));
	assert.match(untyped, /Thread notice.*Parser contract.*Peer/u);
	assert.doesNotMatch(untyped, /#/u, "a notice without an event has no event number");
});
