import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	ACTIVITY_LIMITS,
	createJobActivity,
	formatStatusRecord,
	recordId,
	settledMessage,
	type ActivityOutput,
} from "./activity.ts";
import type { CompletionJob } from "./completion.ts";

const JOB_ID = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
const RECORD = "jobs/1b4e28ba2fa111d2883f0016d3cca427";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const TITLE = b64("Background job");

function job(overrides: Partial<CompletionJob> = {}): CompletionJob {
	return { id: JOB_ID, status: "running", startedAt: 0, cancellationRequested: false, ...overrides };
}

function fixture(
	options: { tty?: boolean; env?: Record<string, string | undefined>; mode?: string; hasUI?: boolean } = {},
) {
	const writes: string[] = [];
	const statuses: Array<[string, string | undefined]> = [];
	const output: ActivityOutput = {
		write: (text) => writes.push(text),
		isTTY: () => options.tty ?? true,
		env: () => options.env ?? {},
	};
	const ctx = {
		mode: (options.mode ?? "tui") as "tui",
		hasUI: options.hasUI ?? true,
		ui: {
			setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
			theme: { fg: (color: string, text: string) => `<${color}>${text}` },
		},
	} as unknown as Parameters<ReturnType<typeof createJobActivity>["start"]>[1];
	return { activity: createJobActivity(output), writes, statuses, ctx };
}

describe("job status records", () => {
	it("derives one protocol id segment from the job id", () => {
		assert.equal(recordId(JOB_ID), RECORD);
		assert.equal(recordId("bad id"), undefined);
		assert.equal(recordId("a".repeat(33)), undefined);
		assert.equal(recordId("---"), undefined);
	});

	it("encodes each state as an exact sequence", () => {
		assert.equal(
			formatStatusRecord({ id: RECORD, state: "working", title: "Background job", msg: "Background job running" }),
			`\x1b]7501;state=working:id=${RECORD}:title=${TITLE}:msg=${b64("Background job running")}\x1b\\`,
		);
		assert.equal(
			formatStatusRecord({ id: RECORD, state: "done", title: "Background job", msg: "ok" }),
			`\x1b]7501;state=done:id=${RECORD}:title=${TITLE}:msg=b2s=\x1b\\`,
		);
		assert.equal(
			formatStatusRecord({ id: RECORD, state: "error", title: "Background job", msg: "no" }),
			`\x1b]7501;state=error:id=${RECORD}:title=${TITLE}:msg=bm8=\x1b\\`,
		);
		assert.equal(
			formatStatusRecord({ id: RECORD, state: "clear", title: "Background job", msg: "ignored" }),
			`\x1b]7501;state=clear:id=${RECORD}\x1b\\`,
		);
		assert.throws(() => formatStatusRecord({ id: "jobs/a:b", state: "working" }), /Invalid status record id/);
	});

	it("replaces control characters, omits empty text, and caps the message", () => {
		assert.equal(
			formatStatusRecord({ id: RECORD, state: "done", msg: "a\nb\tc\u0085d\u007f" }),
			`\x1b]7501;state=done:id=${RECORD}:msg=${b64("a b c d")}\x1b\\`,
		);
		assert.equal(
			formatStatusRecord({ id: RECORD, state: "done", title: "\n", msg: "" }),
			`\x1b]7501;state=done:id=${RECORD}\x1b\\`,
		);
		const long = formatStatusRecord({ id: RECORD, state: "done", title: "🙂".repeat(500), msg: "🙂".repeat(5000) });
		assert.ok(Buffer.byteLength(long) < ACTIVITY_LIMITS.sequenceBytes);
		const msg = Buffer.from(long.match(/msg=([^\x1b:]*)/u)?.[1] ?? "", "base64").toString("utf8");
		assert.equal([...msg].length, ACTIVITY_LIMITS.messageChars);
		const title = Buffer.from(long.match(/title=([^\x1b:]*)/u)?.[1] ?? "", "base64").toString("utf8");
		assert.ok(Buffer.byteLength(title) <= ACTIVITY_LIMITS.titleBytes);
		assert.ok(!title.includes("\ufffd"), "the title is cut on code point boundaries");
	});

	it("keeps private data and unknown exits out of settled messages", () => {
		const failed = job({
			status: "failed",
			exitCode: null,
			error: "secret-error",
			commandPreview: "secret-command",
			cwd: "/secret-folder",
			endedAt: 1,
		});
		assert.match(settledMessage(failed), /failed/u);
		assert.doesNotMatch(settledMessage(failed), /secret|exit/u);
		assert.match(
			settledMessage(job({ status: "timed_out", endedAt: 600_000, timeoutSeconds: 500 }), "added"),
			/timed out after 10 min/u,
		);
		assert.match(settledMessage(job({ status: "lost", endedAt: 120_000 }), "added"), /job lost/u);
	});
});

describe("job activity presenter", () => {
	it("reports a running job and its settlement to the terminal and the footer", () => {
		const { activity, writes, statuses, ctx } = fixture();
		activity.start(job(), ctx);
		activity.start(job({ id: "2b4e28ba-2fa1-11d2-883f-0016d3cca427" }), ctx);
		assert.deepEqual(statuses, [
			["jobs", "<warning>● jobs: 1/1"],
			["jobs", "<warning>● jobs: 2/2"],
		]);
		assert.equal(
			writes[0],
			formatStatusRecord({ id: RECORD, state: "working", title: "Background job", msg: "Background job running" }),
		);
		activity.settle(job({ status: "succeeded", exitCode: 0, endedAt: 120_000 }), "added");
		assert.equal(
			writes[2],
			formatStatusRecord({
				id: RECORD,
				state: "done",
				title: "Background job",
				msg: "Background job succeeded · exit 0 · 2 min · completion in the conversation",
			}),
		);
		activity.settle(
			job({ id: "2b4e28ba-2fa1-11d2-883f-0016d3cca427", status: "failed", exitCode: 2, endedAt: 1 }),
			"added",
		);
		assert.match(writes[3], /^\x1b\]7501;state=error:id=jobs\/2b4e28ba/u);
		assert.deepEqual(statuses.slice(2), [
			["jobs", "<warning>● jobs: 1/2"],
			["jobs", "<error>● jobs: 0/2"],
		]);
		activity.settle(job({ status: "succeeded", endedAt: 1 }), "added");
		assert.equal(writes.length, 4, "a second settlement of one job writes nothing");
	});

	it("rewrites a retained settled record when its delivery state changes", () => {
		const { activity, writes, ctx } = fixture();
		const settledJob = job({ status: "failed", exitCode: 2, endedAt: 1 });
		activity.start(job(), ctx);
		activity.settle(settledJob, "queued");
		assert.deepEqual(activity.awaiting(), [JOB_ID]);
		activity.deliver(JOB_ID, "absent");
		activity.deliver(JOB_ID, "absent");
		activity.deliver(JOB_ID, "added");
		assert.deepEqual(writes.slice(1), [
			formatStatusRecord({
				id: RECORD,
				state: "error",
				title: "Background job",
				msg: "Background job failed · exit 2 · < 1 min · completion queued for the conversation",
			}),
			formatStatusRecord({
				id: RECORD,
				state: "error",
				title: "Background job",
				msg: "Background job failed · exit 2 · < 1 min · completion not in the conversation",
			}),
			formatStatusRecord({
				id: RECORD,
				state: "error",
				title: "Background job",
				msg: "Background job failed · exit 2 · < 1 min · completion in the conversation",
			}),
		]);
		assert.deepEqual(activity.awaiting(), [], "a completion in the conversation awaits nothing");
		activity.start(job({ id: "unsent" }), ctx);
		activity.settle(job({ id: "unsent", status: "succeeded", exitCode: 0, endedAt: 1 }), "unsent");
		assert.deepEqual(activity.awaiting(), []);
		const before = writes.length;
		activity.deliver("unknown", "added");
		activity.shutdown(ctx);
		activity.deliver("unsent", "added");
		assert.equal(writes.length, before, "unknown records and records after shutdown are not rewritten");
	});

	it("keeps at most eight settled records and clears the oldest", () => {
		const { activity, writes, ctx } = fixture();
		const ids = Array.from({ length: ACTIVITY_LIMITS.settledRecords + 2 }, (_, index) => `job-${index}`);
		for (const id of ids) {
			activity.start(job({ id }), ctx);
			activity.settle(job({ id, status: "succeeded", exitCode: 0, endedAt: 1 }), "added");
		}
		const clears = writes.filter((text) => text.includes("state=clear"));
		assert.deepEqual(clears, [
			formatStatusRecord({ id: "jobs/job0", state: "clear" }),
			formatStatusRecord({ id: "jobs/job1", state: "clear" }),
		]);
		assert.equal(writes.at(-1), clears[1], "the clear follows the newer settlement");
		const before = writes.length;
		activity.deliver(ids[0], "absent");
		assert.equal(writes.length, before, "an evicted record is not rewritten");
		activity.deliver(ids[2], "absent");
		assert.equal(writes.length, before + 1, "a retained record is rewritten");
	});

	it("clears the record of a cancelled job and of jobs still running at shutdown", () => {
		const { activity, writes, statuses, ctx } = fixture();
		activity.start(job(), ctx);
		activity.cancel(job({ status: "cancelled", endedAt: 1 }));
		assert.equal(writes.at(-1), formatStatusRecord({ id: RECORD, state: "clear" }));
		assert.deepEqual(statuses.at(-1), ["jobs", "<muted>○ jobs: 0/1"], "a cancellation is the caller's own act");
		activity.start(job({ id: "settled" }), ctx);
		activity.settle(job({ id: "settled", status: "succeeded", exitCode: 0, endedAt: 1 }), "added");
		activity.start(job({ id: "still-running" }), ctx);
		const before = writes.length;
		activity.shutdown(ctx);
		assert.deepEqual(writes.slice(before), [formatStatusRecord({ id: "jobs/stillrunning", state: "clear" })]);
		assert.deepEqual(statuses.at(-1), ["jobs", undefined]);
		activity.cancel(job({ id: "still-running", status: "cancelled", endedAt: 2 }));
		activity.start(job({ id: "late" }), ctx);
		activity.restore(ctx, 5);
		assert.deepEqual(statuses.at(-1), ["jobs", undefined], "the footer stays clear after shutdown");
		assert.equal(writes.length, before + 1, "nothing is written after shutdown");
	});

	for (const [name, options] of [
		["not in the TUI", { mode: "print", hasUI: false }],
		["in RPC mode", { mode: "rpc" }],
		["when stdout is not a terminal", { tty: false }],
		["when PI_PROGRAM_STATUS=0", { env: { PI_PROGRAM_STATUS: "0" } }],
	] as const) {
		it(`writes no terminal records ${name}`, () => {
			const { activity, writes, ctx } = fixture(options);
			activity.start(job(), ctx);
			activity.settle(job({ status: "succeeded", exitCode: 0, endedAt: 1 }), "added");
			activity.start(job({ id: "b" }), ctx);
			activity.cancel(job({ id: "b", status: "cancelled" }));
			activity.start(job({ id: "c" }), ctx);
			activity.shutdown(ctx);
			assert.deepEqual(writes, []);
		});
	}

	it("updates the footer only where a UI exists", () => {
		const { activity, statuses, ctx } = fixture({ mode: "print", hasUI: false });
		activity.start(job(), ctx);
		activity.settle(job({ status: "succeeded", endedAt: 1 }), "added");
		assert.deepEqual(statuses, []);
		const rpc = fixture({ mode: "rpc", hasUI: true });
		rpc.activity.start(job(), rpc.ctx);
		assert.deepEqual(rpc.statuses, [["jobs", "● jobs: 1/1"]], "a host without the terminal gets the plain dot");
		rpc.activity.settle(job({ status: "succeeded", exitCode: 0, endedAt: 1 }), "added");
		assert.deepEqual(rpc.statuses.at(-1), ["jobs", "○ jobs: 0/1"]);
	});
});

describe("footer entry", () => {
	const ids = ["a", "b", "c", "d"].map((letter) => `${letter}b4e28ba-2fa1-11d2-883f-0016d3cca427`);
	const end = (id: string, status: CompletionJob["status"]) => job({ id, status, exitCode: 0, endedAt: 1 });

	it("stays from the first job and turns red when jobs stop after a failure, until the next run of jobs", () => {
		const { activity, statuses, ctx } = fixture();
		activity.start(job({ id: ids[0] }), ctx);
		activity.settle(end(ids[0], "failed"), "added");
		assert.deepEqual(statuses.at(-1), ["jobs", "<error>● jobs: 0/1"]);
		activity.start(job({ id: ids[1] }), ctx);
		assert.deepEqual(statuses.at(-1), ["jobs", "<warning>● jobs: 1/2"], "a new run of jobs leaves the old failure");
		activity.start(job({ id: ids[2] }), ctx);
		activity.settle(end(ids[2], "timed_out"), "added");
		assert.deepEqual(statuses.at(-1), ["jobs", "<warning>● jobs: 1/3"], "a job that still runs keeps the dot yellow");
		activity.settle(end(ids[1], "succeeded"), "added");
		assert.deepEqual(statuses.at(-1), ["jobs", "<error>● jobs: 0/3"], "a failure in the run shows once jobs stop");
		activity.start(job({ id: ids[3] }), ctx);
		activity.settle(end(ids[3], "succeeded"), "added");
		assert.deepEqual(statuses.at(-1), ["jobs", "<muted>○ jobs: 0/4"]);
	});

	it("counts a lost job as a failure", () => {
		const { activity, statuses, ctx } = fixture();
		activity.start(job(), ctx);
		activity.settle(end(JOB_ID, "lost"), "added");
		assert.deepEqual(statuses.at(-1), ["jobs", "<error>● jobs: 0/1"]);
	});

	it("leaves the footer empty when the session starts with no jobs", () => {
		const { activity, statuses, ctx } = fixture();
		activity.restore(ctx, 0);
		assert.deepEqual(statuses, [["jobs", undefined]]);
	});
});

describe("records after a settled run", () => {
	it("rewrites only records of jobs that still run, with what their completion will do", () => {
		const { activity, writes, ctx } = fixture();
		const other = job({ id: "2c4e28ba-2fa1-11d2-883f-0016d3cca427" });
		activity.start(job(), ctx);
		activity.start(other, ctx);
		activity.settle({ ...other, status: "succeeded", exitCode: 0, endedAt: 1 });
		writes.length = 0;
		assert.equal(activity.runSettled(activity.runningJobs()), 1);
		assert.deepEqual(writes, [
			formatStatusRecord({
				id: RECORD,
				state: "working",
				title: "Background job",
				msg: "Background job running · its completion starts the next turn",
			}),
		]);
		const atSettlement = activity.runningJobs();
		activity.settle({ ...job(), status: "succeeded", exitCode: 0, endedAt: 1 });
		writes.length = 0;
		assert.equal(activity.runSettled(atSettlement), 0, "a job that settled meanwhile keeps its settled record");
		activity.start(job(), ctx);
		activity.shutdown();
		writes.length = 0;
		assert.equal(activity.runSettled([JOB_ID]), 0);
		assert.deepEqual(writes, []);
	});

	it("follows the branch that the session shows", () => {
		const { activity, writes, ctx } = fixture();
		const done = (delivery: string) =>
			formatStatusRecord({
				id: RECORD,
				state: "done",
				title: "Background job",
				msg: `Background job succeeded · exit 0 · < 1 min · ${delivery}`,
			});
		activity.start(job(), ctx);
		activity.settle({ ...job(), status: "succeeded", exitCode: 0, endedAt: 1 }, "added");
		writes.length = 0;
		activity.onBranch(new Set());
		assert.deepEqual(writes, [done("completion not in the conversation")], "a branch without the message");
		activity.onBranch(new Set([JOB_ID]));
		assert.deepEqual(writes.slice(1), [done("completion in the conversation")], "back on a branch with it");
		activity.onBranch(new Set([JOB_ID]));
		assert.equal(writes.length, 2, "an unchanged state writes nothing");
	});

	it("writes nothing for jobs that have no terminal record", () => {
		const { activity, writes, ctx } = fixture({ tty: false });
		activity.start(job(), ctx);
		assert.equal(activity.runSettled(activity.runningJobs()), 0);
		assert.deepEqual(writes, []);
	});
});
