import assert from "node:assert/strict";
import { test } from "node:test";
import { launchAppPane, launchText } from "./launch.ts";
import { runShow, type ShowContext } from "./show.ts";

const receipt = {
	blockId: "block:new",
	hostId: "host",
	anchorId: "block:anchor",
	instanceId: "instance",
	server: "route",
};
const origin = { version: 1, exact: { blockId: receipt.anchorId } };
const created = { version: 1, outcome: "created", detail: "Created.", receipt } as const;
const argv = ["/agent/AppPane", "--window-isolation-v1", "--app", "/Applications/Example.app"];

test("explicit launch observes the fresh split receipt, not the origin or an app lookup", async () => {
	const calls: string[] = [];
	const result = await launchAppPane(argv, "Example", "/work", undefined, async (op, input) => {
		calls.push(op);
		if (op === "capture") return origin;
		if (op === "split") {
			assert.deepEqual(input, {
				version: 1,
				origin,
				argv: [argv[0], "--observe-presentation", ...argv.slice(1)],
				label: "Example",
				cwd: "/work",
				preserveZoom: true,
				directChild: true,
			});
			return created;
		}
		assert.deepEqual(input, {
			version: 1,
			receipt,
			statusId: "app-pane/presentation",
			readyMessage: "Presented",
			stageMessages: ["Window acquired", "Pane docked"],
		});
		return { version: 1, outcome: "idle" };
	});
	assert.deepEqual(calls, ["capture", "split", "observe"]);
	assert.match(
		launchText(result),
		/^App Pane presentation confirmed\. Rex created block:new in the invoking pane's tab/u,
	);
});

test("a cancellation after dispatch retains the acknowledged effect", async () => {
	for (const during of ["split", "observe"]) {
		const controller = new AbortController();
		const result = await launchAppPane(argv, "Example", "/work", controller.signal, async (op, _input, signal) => {
			if (op === "capture") return origin;
			if (op === "split") assert.equal(signal, undefined);
			if (op === during) controller.abort();
			if (op === "split") return created;
			assert.equal(during, "observe");
			assert.ok(signal?.aborted);
			throw new Error("cancelled");
		});
		assert.deepEqual(result.creation.receipt, receipt);
		assert.deepEqual("observation" in result && result.observation, { state: "cancelled" });
	}
});

test("unknown creation never becomes a launch acceptance or an automatic replay", async () => {
	const called: string[] = [];
	const result = await launchAppPane(argv, "Example", "/work", undefined, async (op) => {
		called.push(op);
		if (op === "capture") return origin;
		return { version: 1, outcome: "uncertain", detail: "Do not retry automatically.", receipt };
	});
	assert.deepEqual(called, ["capture", "split"]);
	assert.deepEqual(result.creation.receipt, receipt);
	assert.equal("observation" in result, false);
});

test("timeout and missing permission retain creation without asserting presentation", async () => {
	for (const [reply, expected] of [
		[{ version: 1, outcome: "timed-out" }, "timed-out"],
		[{ version: 1, outcome: "exited", exitCode: 77 }, "permission"],
		[{ version: 1, outcome: "exited", exitCode: 5 }, "exited"],
	] as const) {
		const result = await launchAppPane(argv, "Example", "/work", undefined, async (op) =>
			op === "capture" ? origin : op === "split" ? created : reply,
		);
		assert.deepEqual(result.creation.receipt, receipt);
		assert.equal("observation" in result && result.observation.state, expected);
		assert.match(launchText(result), /^App Pane presentation unconfirmed\./u);
	}
});

test("loss of same-tab membership reports stale without dropping the split receipt", async () => {
	const result = await launchAppPane(argv, "Example", "/work", undefined, async (op) =>
		op === "capture" ? origin : op === "split" ? created : { version: 1, outcome: "stale" },
	);
	assert.deepEqual(result.creation.receipt, receipt);
	assert.deepEqual("observation" in result && result.observation, { state: "stale" });
	assert.match(launchText(result), /no longer verifies the new block and its anchor in the same tab/u);
	assert.doesNotMatch(launchText(result), /beside|presentation confirmed/u);
});

test("an earlier stage does not report current presentation", async () => {
	for (const [stage, matched] of [
		["Window acquired", "window acquired"],
		["Pane docked", "pane docked"],
		["Presented", undefined],
	]) {
		const result = await launchAppPane(argv, "Example", "/work", undefined, async (op) =>
			op === "capture" ? origin : op === "split" ? created : { version: 1, outcome: "timed-out", stage },
		);
		const text = launchText(result);
		assert.match(text, /^App Pane presentation unconfirmed\./u);
		if (matched) assert.ok(text.includes(`Last confirmed stage: ${matched}.`));
		else assert.doesNotMatch(text, /Last confirmed stage/u);
	}
});

const showContext: ShowContext = {
	app: "/agent/AppPane.app",
	installedBuild: async () => ({ windowIsolation: 1, presentation: 1 }),
	install: () => assert.fail("the bundle is already installed"),
	resolve: async (_executable, name) => ({
		app: { name, path: `/Applications/${name}.app`, browser: name === "Browser", running: true },
	}),
	launch: async () => assert.fail("the launch was not authorised"),
};

test("plan never dispatches, and a launch without presentation support refuses before resolution", async () => {
	let resolved = 0;
	const context: ShowContext = {
		...showContext,
		installedBuild: async () => ({ windowIsolation: 1 }),
		resolve: async (...args) => {
			resolved++;
			return showContext.resolve(...args);
		},
	};
	for (const action of [undefined, "plan"] as const) {
		const outcome = await runShow({ app: "Example", ...(action ? { action } : {}) }, context);
		assert.ok(outcome.ok && "show" in outcome);
	}
	const failed = await runShow({ app: "Example", action: "launch" }, context);
	assert.ok(!failed.ok && /does not support the presentation check/u.test(failed.error));
	assert.equal(resolved, 2);
});

test("plans and launches refuse a build without window isolation before resolution", async () => {
	const context: ShowContext = {
		...showContext,
		installedBuild: async () => ({ presentation: 1 }),
		resolve: async () => assert.fail("an unsupported bundle must not run"),
	};
	for (const app of ["Example", "Browser"]) {
		for (const action of ["plan", "launch"] as const) {
			const failed = await runShow({ app, action }, context);
			assert.ok(!failed.ok && /window isolation.*\/apps update/u.test(failed.error));
		}
	}
});

test("launch dispatches an isolated path request but refuses a browser path", async () => {
	const path = "/fixture/Untitled.txt";
	const context: ShowContext = {
		...showContext,
		launch: async (args, label) => {
			assert.deepEqual(args, [
				"/agent/AppPane.app/Contents/MacOS/AppPane",
				"--window-isolation-v1",
				"--app",
				"/Applications/Example.app",
				"--path",
				path,
			]);
			assert.equal(label, "Example");
			return { creation: created, observation: { state: "presented" } };
		},
	};
	const ready = await runShow({ app: "Example", action: "launch", path }, context);
	assert.ok(ready.ok && "launch" in ready);
	const refused = await runShow({ app: "Browser", action: "launch", path }, showContext);
	assert.ok(!refused.ok && /browser/u.test(refused.error));
});
