import assert from "node:assert/strict";
import test from "node:test";
import {
	COMPLETION_LIMITS,
	completionContent,
	completionTail,
	completionTailLimits,
	type JobCompletionDetails,
} from "./completion.ts";
import { pageLogs } from "./manager.ts";

test("completion retains the actual final line across every page of the tail window", () => {
	const output = Buffer.from(`${"ab\n".repeat(29999)}LAST\n`);
	const tail = completionTail((cursor) => pageLogs("dense", output, output.length, false, cursor));
	assert.equal(tail.text.split("\n").length, 40);
	assert.equal(tail.text.split("\n").at(-1), "LAST");
	assert.equal(tail.omitted, true);
	assert.equal(tail.outputBytes, output.length);
});

test("completion keeps the end of an overlong line before blank lines without splitting UTF-8", () => {
	const suffix = "Ω final evidence\n\n";
	const output = Buffer.from(`${"🧪".repeat(COMPLETION_LIMITS.tailBytes)}${suffix}`);
	const tail = completionTail((cursor) => pageLogs("long", output, output.length, false, cursor));
	assert.equal(tail.outputBytes, output.length);
	assert.equal(tail.omitted, true);
	assert.ok(Buffer.byteLength(tail.text) <= COMPLETION_LIMITS.tailBytes);
	assert.match(tail.text, /^🧪+Ω final evidence\n$/u);
});

test("a nonadvancing log reader fails instead of looping or returning a false tail", () => {
	assert.throws(
		() =>
			completionTail(() => ({
				id: "stuck",
				text: "",
				earliest: 0,
				next: 0,
				end: 10,
				gap: false,
				more: true,
				pendingBytes: 0,
			})),
		/did not advance/,
	);
});

test("completion labels retained backend errors by terminal status", () => {
	for (const [status, label] of [
		["cancelled", "Backend error after cancellation"],
		["timed_out", "Backend error after timeout"],
		["failed", "Execution error"],
	] as const) {
		const details: JobCompletionDetails = {
			job: {
				id: "job",
				status,
				startedAt: 1,
				endedAt: 2,
				cancellationRequested: status === "cancelled",
				error: "retained diagnostic",
			},
			command: "fixture",
			tail: { text: "", omitted: false, outputBytes: 0 },
		};
		assert.ok(completionContent(details).includes(`${label}: retained diagnostic`));
	}
});

test("failed and timed_out jobs retain a larger completion tail and omission points to tail mode", () => {
	assert.deepEqual(completionTailLimits("succeeded"), {
		tailBytes: COMPLETION_LIMITS.tailBytes,
		tailLines: COMPLETION_LIMITS.tailLines,
	});
	assert.deepEqual(completionTailLimits("failed"), {
		tailBytes: COMPLETION_LIMITS.failureTailBytes,
		tailLines: COMPLETION_LIMITS.failureTailLines,
	});
	assert.deepEqual(completionTailLimits("timed_out"), {
		tailBytes: COMPLETION_LIMITS.failureTailBytes,
		tailLines: COMPLETION_LIMITS.failureTailLines,
	});
	const output = Buffer.from(Array.from({ length: 220 }, (_, i) => `line-${String(i).padStart(3, "0")}\n`).join(""));
	const okTail = completionTail(
		(cursor) => pageLogs("ok", output, output.length, false, cursor),
		completionTailLimits("succeeded"),
	);
	const failTail = completionTail(
		(cursor) => pageLogs("bad", output, output.length, false, cursor),
		completionTailLimits("failed"),
	);
	assert.equal(okTail.text.trimEnd().split("\n").length, COMPLETION_LIMITS.tailLines);
	assert.equal(failTail.text.trimEnd().split("\n").length, COMPLETION_LIMITS.failureTailLines);
	assert.equal(failTail.text.trimEnd().split("\n").at(-1), "line-219");
	assert.equal(failTail.omitted, true);
	const text = completionContent({
		job: { id: "bad", status: "failed", exitCode: 1, startedAt: 1, endedAt: 2, cancellationRequested: false },
		command: "npm test",
		tail: failTail,
	});
	assert.ok(text.includes('jobs {"action":"logs","id":"bad","tail":true}'));
});
