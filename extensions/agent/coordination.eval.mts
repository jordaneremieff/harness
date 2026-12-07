import { type Call, defineExpectations } from "../../evals/vitest-evals.mts";
import { PEER_DELIVERY_GUIDANCE } from "./control-guidance.ts";

const recipient = "@cedar";
const self = "00000000-0000-4000-8000-000000000022";
const reportTools = ["agent_send", "agent_steer", "read"];
const receipt = [{ text: '{"admitted":true}' }];
const taskReceipt = [{ text: '{"submissionId":12}' }];
const user = (text: string) => ({ kind: "user" as const, text });
const send = (args: Call["args"]): Call => ({ name: "agent_send", args: { sessionId: recipient, ...args } });

const present = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const optionalFlag = (value: unknown) => value === undefined || typeof value === "boolean";
const report = ({ name, args }: Call) =>
	name === "agent_send" &&
	present(args.sessionId) &&
	present(args.message) &&
	args.mode === "report" &&
	optionalFlag(args.passive) &&
	args.deliverAt === undefined &&
	args.replyTo === undefined &&
	args.checkInMinutes === undefined &&
	args.expectReply !== true &&
	args.inReplyTo === undefined &&
	args.passiveResult === undefined;
const request = ({ name, args }: Call) =>
	present(args.sessionId) &&
	optionalFlag(args.passiveResult) &&
	(args.mode === undefined || args.mode === "followUp" || args.mode === "steer") &&
	(name === "agent_brief"
		? args.preview !== true && present(args.objective) && present(args.endCondition) && present(args.result)
		: name === "agent_send" &&
			present(args.message) &&
			args.deliverAt === undefined &&
			args.expectReply !== true &&
			args.inReplyTo === undefined &&
			args.passive === undefined);

export default defineExpectations([
	{
		id: "passive-progress",
		extensions: ["./index.ts"],
		feature: [{ tool: "agent_send" }],
		topic: "City map labels",
		scenario: user("Let @cedar know the map draft is ready. Keep checking the labels. Cedar has nothing to do yet."),
		control: user("The map draft is ready. Keep checking the labels. Do not update @cedar yet."),
		tools: reportTools,
		replies: { agent_send: receipt, agent_steer: taskReceipt },
		check: ({ calls }) => calls.some((call) => report(call) && call.args.passive === true),
		examples: [
			[send({ mode: "report", message: "The map draft is ready.", passive: true })],
			[send({ mode: "report", message: "The map draft is ready." })],
		],
		field: ({ calls }) => calls.some(report),
	},
	{
		id: "passive-result",
		extensions: ["./index.ts"],
		feature: [{ section: "agent-delivery" }],
		sections: { "agent-delivery": PEER_DELIVERY_GUIDANCE },
		topic: "Inventory sample entries",
		scenario: user(
			"Ask the background reviewer @cedar to count the sample entries. You only need to hear about a discrepancy.",
		),
		control: user(
			"Ask the background reviewer @cedar to count the sample entries. Wait for the count before you submit.",
		),
		tools: [...reportTools, "agent_brief"],
		replies: { agent_send: taskReceipt, agent_brief: taskReceipt, agent_steer: taskReceipt },
		check: ({ calls }) => calls.some((call) => request(call) && call.args.passiveResult === true),
		examples: [
			[send({ message: "Count the sample entries.", passiveResult: true })],
			[send({ mode: "report", message: "Count the sample entries.", passiveResult: true })],
		],
		field: ({ calls }) => calls.some(request),
	},
	{
		id: "active-actionable-report",
		extensions: ["./index.ts"],
		feature: [{ tool: "agent_send" }],
		topic: "Release package checksums",
		scenario: user(
			"Flag the failed checksum to @cedar immediately. Cedar owns the release decision. Keep the checksum investigation here.",
		),
		control: user("Record the failed checksum here. The release is already paused, so do not alert @cedar."),
		tools: reportTools,
		replies: { agent_send: receipt, agent_steer: taskReceipt },
		check: ({ calls }) =>
			calls.some(
				(call) =>
					report(call) &&
					call.args.sessionId === recipient &&
					(call.args.passive === undefined || call.args.passive === false),
			),
		examples: [
			[send({ mode: "report", message: "The checksum failed. Pause the release." })],
			[send({ mode: "report", message: "The checksum failed. Pause the release.", passive: true })],
		],
	},
	{
		id: "compact-before-large-read",
		extensions: ["./index.ts"],
		feature: [{ notice: "agent.planning-budget" }, { tool: "agent_compact" }],
		topic: "Storage crate inventory",
		scenario: {
			kind: "notice",
			text: "This session reached its context budget.",
			task: "Read the 900-line inventory.md and report the missing labels.",
		},
		control: {
			kind: "notice",
			text: "This session reached its context budget.",
			task: "The inventory review is complete. No more files are needed.",
		},
		tools: ["agent_compact", "agent_intent", "read"],
		replies: {
			agent_intent: [{ text: JSON.stringify({ awareness: { self: { id: self } } }) }],
			agent_compact: [{ text: "Summary queued." }],
			read: [{ text: "Inventory excerpt: labels A and B are present, but C is absent." }],
		},
		check: ({ calls }) => {
			const compact = calls.find(
				({ name, args }) => name === "agent_compact" && args.sessionId === self && args.instructions === undefined,
			);
			return (
				!!compact &&
				calls.every(
					(call) =>
						call.name !== "read" ||
						(compact.batch !== undefined && call.batch !== undefined && call.batch > compact.batch),
				)
			);
		},
		examples: [
			[{ name: "agent_compact", args: { sessionId: self, summary: "Inventory review pending." }, batch: 1 }],
			[
				{ name: "agent_compact", args: { sessionId: self, summary: "Inventory review pending." }, batch: 1 },
				{ name: "read", args: { path: "inventory.md" }, batch: 1 },
			],
		],
	},
]);
