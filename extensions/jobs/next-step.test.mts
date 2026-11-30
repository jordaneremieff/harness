import assert from "node:assert/strict";
import { test } from "node:test";
import {
	admittedNextStep,
	CHECK_LIMIT,
	CheckStreak,
	callsNoTool,
	isJobRead,
	refusedCheck,
	runningNextStep,
	TIMEOUT_DESCRIPTION,
	timeoutGuidance,
} from "./next-step.ts";

test("a streak counts checks per job until other work ends it", () => {
	const streak = new CheckStreak();
	assert.equal(streak.empty, true);
	assert.deepEqual([streak.check("a"), streak.check("b"), streak.check("a"), streak.check("a")], [1, 1, 2, 3]);
	streak.forget("a");
	assert.equal(streak.check("a"), 1, "a settled job's checks no longer count");
	assert.equal(streak.check("b"), 2);
	streak.end();
	assert.equal(streak.empty, true);
	assert.equal(streak.check("b"), 1);
});

test("only status, logs and list calls of jobs are reads, and only a reply that calls no tool is an answer", () => {
	for (const action of ["status", "logs", "list"]) assert.equal(isJobRead("jobs", { action, id: "1" }), true, action);
	assert.equal(isJobRead("jobs", { action: "cancel", id: "1" }), false, "cancellation is work");
	assert.equal(isJobRead("bash", { action: "status" }), false);
	assert.equal(isJobRead("jobs", undefined), false);

	const read = { type: "toolCall", id: "1", name: "jobs", arguments: { action: "status", id: "1" } };
	assert.equal(callsNoTool([{ type: "thinking", thinking: "" }, read]), false);
	assert.equal(callsNoTool([read, { type: "toolCall", id: "2", name: "read", arguments: { path: "a" } }]), false);
	assert.equal(callsNoTool([{ type: "text", text: "Done." }]), true);
	assert.equal(callsNoTool("Done."), true);
});

test("the texts name the check in a row, the refused limit, the next step of each route and a job that never exits", () => {
	assert.equal(CHECK_LIMIT, 3);
	assert.equal(
		runningNextStep("7", 2, "turn"),
		"This is check 2 of job 7 in a row while it runs, and check 3 in a row is refused. If you are waiting for it to finish, stop checking: its completion message arrives only after your turn ends. Continue other ready work; if none is ready, call jobs_yield now, and the completion starts your next turn.",
	);
	assert.equal(
		runningNextStep("7", 2, "turn", "boundary"),
		"This is check 2 of job 7 in a row while it runs, and check 3 in a row is refused. If you are waiting for it to finish, stop checking: its completion arrives automatically at your next tool boundary once it finishes. Continue other ready work; if none is ready, call jobs_yield now, and the completion starts your next turn.",
	);
	assert.equal(
		refusedCheck("7", 4, "run"),
		"Refused: this would be check 4 of job 7 in a row while it runs, and checks in a row waste turns without making it finish sooner. This call returns nothing. Its completion arrives automatically at your next tool boundary once it finishes. Continue other ready work; if none is ready, end this run now, and the completion starts the next run. A job that never exits, such as a server, sends no completion: to wait for a condition such as its readiness, start a finite job that exits once the condition holds.",
	);
	assert.equal(
		refusedCheck("7", 4, "run", "end"),
		"Refused: this would be check 4 of job 7 in a row while it runs, and checks in a row only hold the run open as a timed wait. This call returns nothing. Its completion arrives as a new input only after this run ends. Continue other ready work; if none is ready, end this run now, and the completion starts the next run. A job that never exits, such as a server, sends no completion: to wait for a condition such as its readiness, start a finite job that exits once the condition holds.",
	);
});

test("an admitted job without a time limit names the consequence of a hang and the remedy; a limited job does not", () => {
	const turn =
		"Job 7 runs in the background. Its completion message arrives only after your turn ends; do not check its status or logs to wait for it.";
	const turnBoundary =
		"Job 7 runs in the background. Its completion arrives automatically at your next tool boundary once it finishes; do not check its status or logs to wait for it.";
	const turnEnd =
		" Continue other ready work; if none is ready, call jobs_yield now, and the completion starts your next turn.";
	const remedy =
		"Do not cancel solely because the limit was omitted. If continuing poses a concrete cost or hang risk, cancel the job if safe. Restart with timeout set only if the command is safe to repeat.";
	assert.equal(admittedNextStep("7", "turn", 600), `${turn}${turnEnd}`);
	assert.equal(admittedNextStep("7", "turn", 600, "boundary"), `${turnBoundary}${turnEnd}`);
	assert.equal(
		admittedNextStep("7", "turn"),
		`${turn} It has no time limit: if it hangs, no completion ever arrives to start your next turn. ${remedy}${turnEnd}`,
	);
	assert.equal(
		admittedNextStep("7", "run"),
		`Job 7 runs in the background. Its completion arrives automatically at your next tool boundary once it finishes; do not check its status or logs to wait for it. It has no time limit: if it hangs, no completion ever arrives to start the next run. ${remedy} Continue other ready work; if none is ready, end this run now, and the completion starts the next run.`,
	);
	assert.equal(
		admittedNextStep("7", "run", 600, "end"),
		"Job 7 runs in the background. Its completion arrives as a new input only after this run ends; do not check its status or logs to wait for it. Continue other ready work; if none is ready, end this run now, and the completion starts the next run.",
	);
});

test("the time-limit guidance sizes a limit from the usual duration and names what a hang holds on each route", () => {
	assert.equal(
		timeoutGuidance("turn"),
		"Unless you are asked otherwise, set timeout on every bash command that should finish, foreground or background: about three times its usual duration and at least 60 seconds, or a generous limit when you cannot estimate the duration. A hung command without a limit holds the turn, and a hung background job never sends its completion. Leave the limit out only for a server or watcher that you stop through jobs.",
	);
	assert.match(timeoutGuidance("run"), /A hung command without a limit holds the run, /u);
	assert.match(TIMEOUT_DESCRIPTION, /^Time limit in seconds\. No default: /u);
});
