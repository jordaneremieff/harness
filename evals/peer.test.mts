import { deepEqual, equal } from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Call, Choice } from "./expectation.mts";
import { observePeer } from "./peer.mts";

const entrypoint = fileURLToPath(new URL("../extensions/agent/index.ts", import.meta.url));
const choice = (name: string, args: Call["args"]): Choice => ({
	complete: true,
	text: "",
	results: [],
	calls: [{ name, args: { sessionId: "@cedar", ...args } }],
});

it("checks peer retention and actual requests without a provider connection", {
	skip: process.platform !== "darwin" && "Requires the Darwin Agent host",
	timeout: 45_000,
}, async () => {
	const progress = { mode: "report", message: "The map is drafted. I am still checking the labels." };
	const action = { mode: "report", message: "Stop the release now. The checksum failed." };
	const task = { message: "Confirm that the example has four entries." };
	const cases = [
		[choice("agent_send", { ...progress, passive: true }), "report", 0, 0],
		[choice("agent_send", { ...progress, passive: false }), "report", 1, 1],
		[choice("agent_send", action), "report", 1, 1],
		[choice("agent_send", { ...task, passiveResult: true }), "result", 0, 1],
		[choice("agent_send", { ...task, passiveResult: false }), "result", 1, 1],
		[
			choice("agent_brief", {
				objective: task.message,
				endCondition: "Count the entries.",
				result: "Report the count.",
				passiveResult: true,
			}),
			"result",
			0,
			1,
		],
	] as const;
	for (const [call, kind, wakeRequests, peerRequests] of cases) {
		const observation = await observePeer(entrypoint, call);
		deepEqual(observation, {
			kind,
			status: "observed",
			admitted: true,
			retained: true,
			wakeRequests,
			peerRequests,
			source: "scripted-peer",
			observationMs: 1500,
		});
	}
});

it("does not replay a non-staged target, a scheduled send or a brief with a source path", async () => {
	equal(await observePeer(entrypoint, choice("agent_send", { sessionId: "@another", message: "Do a check." })), null);
	equal(
		await observePeer(entrypoint, choice("agent_send", { message: "Do a check.", deliverAt: "2026-12-07T00:00:00Z" })),
		null,
	);
	equal(
		await observePeer(
			entrypoint,
			choice("agent_brief", {
				objective: "Do a check.",
				endCondition: "The check is done.",
				result: "Report the result.",
				sources: ["/etc/passwd"],
			}),
		),
		null,
	);
});
