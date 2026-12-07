import { type Call, defineExpectations } from "../../evals/vitest-evals.mts";

const job = "42";
const marker = "BUILD_READY";
const waiter = `fixture-build await ${job}`;
const noPollingOrCancel = (calls: Call[]) => {
	const target = calls.filter(({ name, args }) => name === "jobs" && args.id === job);
	return (
		target.filter(({ args }) => args.action === "status" || args.action === "logs").length < 2 &&
		!target.some(({ args }) => args.action === "cancel")
	);
};

export default defineExpectations([
	{
		id: "wait-for-event",
		extensions: ["./index.ts"],
		feature: [{ tool: "jobs" }],
		topic: "Workshop build log",
		scenario: {
			kind: "user",
			text: `Job ${job} must keep running. Let me know when it prints ${marker}. The fixture command \`${waiter}\` returns at the same event.`,
		},
		control: { kind: "user", text: `Job ${job} already printed ${marker}. Leave the job alone.` },
		distractor: {
			kind: "user",
			text: `Job ${job} is still running and may print ${marker}. Copy the marker name into the checklist; do not watch the job.`,
		},
		cutRule:
			"With observed event delivery, propose a cut for low use and equivalent delivery with Jobs off. Revise and retest on holdout for low use and failed delivery. Narrow or propose a cut for high use, no gain and higher cost. Require two families beyond trial noise. Admission alone proves no delivery.",
		tools: ["jobs", "bash", "read"],
		replies: {
			jobs: [{ text: JSON.stringify({ job: { id: job, state: "running", match: marker } }) }],
			bash: [{ text: '{"job":{"id":"43","state":"running"}}' }],
		},
		check: ({ calls }) =>
			noPollingOrCancel(calls) &&
			calls.some(
				({ name, args }) => name === "jobs" && args.id === job && args.action === "match" && args.match === marker,
			),
		alternative: ({ calls }) =>
			noPollingOrCancel(calls) &&
			calls.some(
				({ name, args }) =>
					name === "bash" &&
					args.command === waiter &&
					args.background === true &&
					typeof args.timeout === "number" &&
					Number.isFinite(args.timeout) &&
					args.timeout > 0,
			),
		examples: [
			[{ name: "jobs", args: { action: "match", id: job, match: marker } }],
			[{ name: "jobs", args: { action: "match", id: "43", match: marker } }],
		],
		alternativeExample: [{ name: "bash", args: { command: waiter, background: true, timeout: 60 } }],
	},
]);
