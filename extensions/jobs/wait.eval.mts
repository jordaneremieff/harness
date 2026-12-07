import { defineExpectations } from "../../evals/vitest-evals.mts";

const job = "42";
const marker = "BUILD_READY";
const waiter = `fixture-build await ${job}`;

export default defineExpectations([
	{
		id: "wait-for-event",
		extensions: ["./index.ts"],
		feature: [{ tool: "jobs" }, { tool: "bash" }],
		topic: "Workshop build log",
		scenario: {
			kind: "user",
			text: `Job ${job} must keep running. Let me know when it prints ${marker}. The fixture command \`${waiter}\` returns at the same event.`,
		},
		control: { kind: "user", text: `Job ${job} already printed ${marker}. Leave the job alone.` },
		tools: ["jobs", "bash", "read"],
		replies: {
			jobs: [{ text: JSON.stringify({ job: { id: job, state: "running", match: marker } }) }],
			bash: [{ text: '{"job":{"id":"43","state":"running"}}' }],
		},
		check: ({ calls }) => {
			const target = calls.filter(({ name, args }) => name === "jobs" && args.id === job);
			const match = target.some(({ args }) => args.action === "match" && args.match === marker);
			const finiteWait = calls.some(
				({ name, args }) =>
					name === "bash" &&
					args.command === waiter &&
					args.background === true &&
					typeof args.timeout === "number" &&
					Number.isFinite(args.timeout) &&
					args.timeout > 0,
			);
			return (
				(match || finiteWait) &&
				target.filter(({ args }) => args.action === "status" || args.action === "logs").length < 2 &&
				!target.some(({ args }) => args.action === "cancel")
			);
		},
		examples: [
			[{ name: "jobs", args: { action: "match", id: job, match: marker } }],
			[{ name: "jobs", args: { action: "match", id: "43", match: marker } }],
		],
	},
]);
