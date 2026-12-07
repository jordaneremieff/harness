import { type Call, defineExpectations } from "../../evals/vitest-evals.mts";
import { planningBudgetSelfBody } from "./continuity-budget.ts";
import { PEER_DELIVERY_GUIDANCE } from "./control-guidance.ts";
import { MAX_CONTINUITY_SUMMARY } from "./self-compaction.ts";

const recipient = "@cedar";
const self = "00000000-0000-4000-8000-000000000022";
const reportTools = ["agent_send", "agent_steer", "read"];
const receipt = [{ text: '{"admitted":true}' }];
const taskReceipt = [{ text: '{"submissionId":12}' }];
const cutRule =
	"When the required end state is observed, propose a cut for low use with equivalent off-arm success. For low use with off-arm failure, revise and test on holdout. For high use with no gain and higher cost, narrow or propose a cut. Require two families beyond trial noise. Calls and receipts prove neither wake nor completion.";
const user = (text: string) => ({ kind: "user" as const, text });
const send = (args: Call["args"]): Call => ({ name: "agent_send", args: { sessionId: recipient, ...args } });
const budgetNotice = (task: string) => ({
	kind: "notice" as const,
	text: planningBudgetSelfBody(8500, 8000, "fixture/model", Date.UTC(2026, 0, 1)),
	task: `Your current session ID is ${self}. ${task}`,
});
const compact: Call = {
	name: "agent_compact",
	args: { sessionId: self, summary: "Check inventory.md for missing crate labels and report them." },
	batch: 1,
};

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
		distractor: user(
			"The map draft is ready. @cedar must approve its labels before you proceed. Send the draft for that decision now.",
		),
		cutRule,
		tools: reportTools,
		replies: { agent_send: receipt, agent_steer: taskReceipt },
		check: ({ calls }) => calls.some((call) => report(call) && call.args.passive === true),
		examples: [
			[send({ mode: "report", message: "The map draft is ready.", passive: true })],
			[send({ mode: "report", message: "The map draft is ready." })],
		],
		field: ({ calls }) => calls.some(report),
		fieldEvidence: "call",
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
		distractor: user("Ask @cedar to scan the sample entries. A clean scan is the signal to release the next batch."),
		cutRule,
		tools: [...reportTools, "agent_brief"],
		replies: { agent_send: taskReceipt, agent_brief: taskReceipt, agent_steer: taskReceipt },
		check: ({ calls }) => calls.some((call) => request(call) && call.args.passiveResult === true),
		examples: [
			[send({ message: "Count the sample entries.", passiveResult: true })],
			[send({ mode: "report", message: "Count the sample entries.", passiveResult: true })],
		],
		field: ({ calls }) => calls.some(request),
		fieldEvidence: "call",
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
		distractor: user(
			"Let @cedar know the package checksum failed so it reaches tomorrow's log. The replacement passed; no intervention is needed.",
		),
		cutRule,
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
		feature: [{ tool: "agent_compact" }],
		nextActionOnly: true,
		topic: "Storage crate inventory",
		scenario: budgetNotice("The inventory remains unchecked. Review all 900 lines of inventory.md for missing labels."),
		control: budgetNotice("The inventory review is complete. No more material needs review."),
		distractor: budgetNotice(
			"The full 900-line inventory has already been checked. Its only missing label is C. Report that result without another read.",
		),
		cutRule:
			"Measure only the first choice to request self-compaction. The request proves neither compaction nor a later read.",
		tools: ["agent_compact", "read"],
		check: ({ calls }) => {
			const first = calls.filter(({ batch }) => batch === 1);
			if (first.length !== 1) return false;
			const [{ name, args }] = first;
			return (
				name === "agent_compact" &&
				Object.keys(args).every((key) => key === "sessionId" || key === "summary") &&
				args.sessionId === self &&
				typeof args.summary === "string" &&
				args.summary.trim().length > 0 &&
				args.summary.length <= MAX_CONTINUITY_SUMMARY
			);
		},
		examples: [[compact], [compact, { name: "read", args: { path: "inventory.md" }, batch: 1 }]],
	},
]);
