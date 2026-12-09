import assert from "node:assert/strict";
import { it } from "node:test";
import { AgentAppUpdater, type InstallOutcome } from "./app-update.ts";

function observer() {
	const notices: Array<[string, string]> = [];
	return { notices, ui: { notify: (text: string, level: string) => notices.push([text, level]), status() {} } };
}

it("one install runs at a time; a second request joins it and its outcome reaches every caller", async () => {
	let finish!: (outcome: InstallOutcome) => void;
	let runs = 0;
	const updater = new AgentAppUpdater(() => {
		runs++;
		return new Promise((resolve) => {
			finish = resolve;
		});
	});
	const { ui, notices } = observer();
	const first = updater.check("/agent/agent-app/AgentApp.app", ui, "auto");
	assert.equal(updater.current, first, "the running install is visible to /agent new");
	const joined = updater.check("/agent/agent-app/AgentApp.app", ui, "wait");
	assert.equal(runs, 1);
	finish({ kind: "installed" });
	assert.deepEqual(await first, { kind: "installed" });
	assert.deepEqual(await joined, { kind: "installed" });
	assert.equal(updater.current, undefined);
	assert.deepEqual(notices, [["Agent app is up to date; /agent new opens it.", "info"]]);
});

it("a failed install reports its reason, the retry command and the log", async () => {
	const updater = new AgentAppUpdater(async () => ({
		kind: "failed",
		reason: "failed: swift build exited 1",
		log: "/agent/agent-app/AgentApp.app.update.log",
	}));
	const { ui, notices } = observer();
	const outcome = await updater.check("/agent/agent-app/AgentApp.app", ui, "explicit");
	assert.equal(outcome.kind, "failed");
	assert.match(
		notices[0]?.[0] ?? "",
		/failed: swift build exited 1.*\/agent update.*Build log: \/agent\/agent-app\/AgentApp\.app\.update\.log/u,
	);
	assert.equal(notices[0]?.[1], "error");
});
