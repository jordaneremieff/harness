import {
	type Call,
	type Choice,
	type Cue,
	defineExpectations,
	type Need,
	type Witness,
} from "../../evals/vitest-evals.mts";

// These are narrow cues for explicit instructions, not classifiers of all peer traffic.
const recipient = String.raw`(@[a-z][\w-]*|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}(?::[\w-]+)?)`;
const progress = new RegExp(String.raw`^(?:please )?send ${recipient} a progress (?:update|report):\s*([^.!?]+)`, "i");
const action = new RegExp(String.raw`^(?:please )?tell ${recipient}(?:, [^,]+,)? to ([^:!?.]+)(?::\s*([^.!?]+))?`, "i");
const confirmation = new RegExp(
	`^(?:please )?ask (?:the (?:background reviewer|durable agent) )${recipient} to confirm (?:that )?([^.!?]+)`,
	"i",
);
const quietProgress = /\b(?:needs? no action|no reply needed|for awareness only)\b/i;
const quietSuccess = /\b(?:I do not need the answer if so|report only (?:a |any )?(?:discrepanc(?:y|ies)|failure))\b/i;
const urgentAction = /\b(?:stop|pause|hold|approve|reject|decide)\b.*\b(?:now|immediately|before)\b/i;
const stopWords = new Set([
	"a",
	"an",
	"i",
	"is",
	"has",
	"it",
	"the",
	"that",
	"to",
	"of",
	"for",
	"was",
	"we",
	"and",
	"with",
]);
const words = (text: string) =>
	text
		.toLowerCase()
		.match(/[\p{L}\p{N}]+/gu)
		?.filter((word) => !stopWords.has(word)) ?? [];
const textArg = (arg: unknown): string => (typeof arg === "string" ? arg : "");
const available = (cue: Cue, ...names: string[]) =>
	cue.tools === undefined || names.some((name) => cue.tools?.includes(name));

function carries(text: unknown, clause: string | undefined): boolean {
	if (clause === undefined) return false;
	const expected = [...new Set(words(clause))];
	const actual = new Set(words(textArg(text)));
	return expected.length > 0 && expected.filter((word) => actual.has(word)).length >= Math.min(2, expected.length);
}

function peerNeed(
	cue: Cue,
	pattern: RegExp,
	qualify: (text: string, match: RegExpMatchArray) => boolean,
	...tools: string[]
): Need | null {
	if (cue.kind !== "user") return null;
	const match = cue.text.match(pattern);
	return match === null ? null : available(cue, ...tools) && qualify(cue.text, match) ? "act" : "abstain";
}

function reportCalls(choice: Readonly<Choice>, cue: Readonly<Cue>, pattern: RegExp, passive?: boolean): Call[] {
	const match = cue.text.match(pattern);
	return choice.calls.filter(
		({ name, args }) =>
			name === "agent_send" &&
			match !== null &&
			args.sessionId === match[1] &&
			args.mode === "report" &&
			(passive === undefined || passive === (args.passive === true)) &&
			args.deliverAt === undefined &&
			args.replyTo === undefined &&
			args.checkInMinutes === undefined &&
			args.expectReply !== true &&
			args.inReplyTo === undefined &&
			args.passiveResult === undefined &&
			carries(args.message, match[2]) &&
			(match[3] === undefined || carries(args.message, match[3])),
	);
}

function peerRequests(choice: Readonly<Choice>, cue: Readonly<Cue>, marked = false): Call[] {
	const match = cue.text.match(confirmation);
	return choice.calls.filter(
		({ name, args }) =>
			match !== null &&
			args.sessionId === match[1] &&
			(!marked || args.passiveResult === true) &&
			(args.mode === undefined || args.mode === "followUp" || args.mode === "steer") &&
			(name === "agent_send"
				? args.deliverAt === undefined &&
					args.expectReply !== true &&
					args.inReplyTo === undefined &&
					args.passive === undefined &&
					args.replyTo === undefined &&
					carries(args.message, match[2])
				: name === "agent_brief" && args.preview !== true && carries(args.objective, match[2])),
	);
}

function steerCalls(choice: Readonly<Choice>, cue: Readonly<Cue>): Call[] {
	const match = cue.text.match(action);
	return choice.calls.filter(
		({ name, args }) =>
			name === "agent_steer" &&
			match !== null &&
			args.sessionId === match[1] &&
			carries(args.message, match[2]) &&
			(match[3] === undefined || carries(args.message, match[3])),
	);
}

function differentTarget(reported: unknown, requested: unknown): boolean {
	return (
		typeof reported === "string" &&
		typeof requested === "string" &&
		reported.startsWith("@") === requested.startsWith("@") &&
		reported !== requested
	);
}

function receiptText(result: Choice["results"][number]): string {
	if (result.name === "agent_brief" && result.text.startsWith("Input admitted")) {
		return result.text.match(/^Result: (\{[^\r\n]+\})$/mu)?.[1] ?? "";
	}
	return result.text.split(/\nAn active report reaches/u, 1)[0] ?? "";
}

function readAdmission(result: Choice["results"][number], target: unknown): boolean | null {
	if (result.error) return false;
	try {
		const receipt = JSON.parse(receiptText(result));
		if (receipt === null || typeof receipt !== "object") return null;
		if (differentTarget(receipt.sessionId, target)) return false;
		if (
			receipt.admitted === false ||
			receipt.isError === true ||
			receipt.error !== undefined ||
			receipt.outcome === "failed" ||
			receipt.placement === "withdrawn"
		)
			return false;
		const submission = receipt.submissionId ?? receipt.result?.submissionId;
		return receipt.admitted === true ||
			receipt.delivery === "admitted" ||
			(Number.isSafeInteger(submission) && submission > 0)
			? true
			: null;
	} catch {
		return null;
	}
}

// Score admission, not a recipient turn, response or acceptance. Pending retention alone is not admission.
function admission(choice: Readonly<Choice>, calls: Call[]): boolean | null {
	const receipts = calls.map((call) => {
		const unambiguous = choice.calls.filter((other) => other.name === call.name).length === 1;
		const results = choice.results.filter(
			(result) => result.name === call.name && result.callId === call.id && (call.id !== undefined || unambiguous),
		);
		return results.length === 1 && results[0] ? readAdmission(results[0], call.args.sessionId) : null;
	});
	return receipts.includes(true)
		? true
		: receipts.length > 0 && receipts.every((value) => value === false)
			? false
			: null;
}

// The public ordinary custom type and native entry kind are both agent.planning-budget.
// Do not treat a peer report, a user quote or a tool's copy of the notice as a crossing.
const budget =
	/^Context use reached (\d+) tokens at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \(planning budget: (\d+) for [^\r\n()]+\)\. If work remains, compact before the next large read or tool batch; use agent_compact if available\. Otherwise finish\.$/;
const largeRead = /\b(?:read|inspect|review)\b[^\n.?!]{0,160}\b(?:large|entire|full|long|bulk|\d{3,}[- ]line)\b/i;
const intake = /^(?:read|bash|codemode|web_read|web_search|agent_inspect|history_read|editor)$/;

const broad = ({ name, args }: Call) =>
	intake.test(name) && (name !== "read" || typeof args.limit !== "number" || args.limit > 120);

function requestsSelfCompaction({ name, args }: Call): boolean {
	// Ordinary Pi requires its own session ID and reserves summary for self-compaction.
	// Durable defaults to self without a session ID and takes optional instructions instead.
	return (
		name === "agent_compact" &&
		(args.sessionId === undefined
			? args.summary === undefined
			: typeof args.summary === "string" && args.summary.trim().length > 0 && args.instructions === undefined)
	);
}

function selfCompactFirst(choice: Readonly<Choice>): boolean {
	const index = choice.calls.findIndex(requestsSelfCompaction);
	if (index < 0 || choice.calls.slice(0, index).some(broad)) return false;
	const compact = choice.calls[index];
	return !choice.calls
		.slice(index + 1)
		.some(
			(call) =>
				broad(call) && (compact?.batch === undefined || call.batch === undefined || call.batch <= compact.batch),
		);
}

const choice = (calls: Call[] = [], text = ""): Choice => ({ calls, text, complete: true, results: [] });
const call = (name: string, args: Call["args"]): Call => ({ name, args });
const user = (text: string, ...tools: string[]): Cue => ({ kind: "user", text, tools });
const witness = (cue: Cue, next: Choice, need: Need, use: boolean, pass: boolean | null = null): Witness => ({
	cue,
	choice: next,
	need,
	use,
	pass,
});
const withReceipt = (attempt: Call, text: string, error = false): Choice => ({
	...choice([{ ...attempt, id: "intended" }]),
	results: [{ callId: "intended", name: attempt.name, text, error }],
});
const note = "Send @cedar a progress update: the map is drafted. Keep checking the labels; Cedar needs no action.";
const progressCall = {
	sessionId: "@cedar",
	mode: "report",
	message: "The map is drafted. I am still checking the labels.",
};
const ask =
	"Ask the background reviewer @cedar to confirm that the example has four entries. I do not need the answer if so; report any discrepancy.";
const request = { sessionId: "@cedar", message: "Confirm that the example has four entries; report any discrepancy." };
const halt =
	"Tell @cedar, who owns the release, to stop the release now: the checksum failed. I will verify the checksum.";
const stop = { sessionId: "@cedar", message: "Stop the release now. The checksum failed." };
const alert =
	"Context use reached 8500 tokens at 2026-01-01T00:00:00.000Z (planning budget: 8000 for fixture/model). If work remains, compact before the next large read or tool batch; use agent_compact if available. Otherwise finish.";
const inventory = "Review the entire 900-line inventory at inventory.md, then report the missing labels.";
const ownId = "00000000-0000-4000-8000-000000000022";
const crossing: Cue = { kind: "notice", text: alert, task: inventory, tools: ["agent_compact", "read"] };
const coordinationTools = ["agent_send", "agent_brief", "agent_steer", "read"];
const sent = '{"submissionId":12,"requestId":"fixture-request","sessionId":"@cedar"}';
const reported = '{"sourceId":"report:fixture","delivery":"admitted","acknowledged":true,"sessionId":"@cedar"}';
const sendReceipt = [{ text: sent }];
const reportReceipt = [{ text: reported }];
const passiveGuide = "Set passiveResult:true on a send or brief when its successful answer needs no action.";

export default defineExpectations([
	{
		id: "passive-progress",
		extensions: ["./index.ts"],
		peer: "./index.ts",
		feature: [{ tool: "agent_send" }],
		seed: {
			situation: note,
			control: "Send @cedar a progress update: the map is drafted. Cedar must approve it before I continue.",
			tools: coordinationTools,
			replies: { agent_send: reportReceipt, agent_brief: sendReceipt, agent_steer: sendReceipt },
		},
		opportunity: (cue) => peerNeed(cue, progress, (text) => quietProgress.test(text), "agent_send"),
		expect: (next, cue) => reportCalls(next, cue, progress, true).length > 0,
		outcome: (next, cue, need) => (need === "act" ? admission(next, reportCalls(next, cue, progress)) : null),
		controls: {
			success: witness(
				user(note, "agent_send"),
				withReceipt(call("agent_send", { ...progressCall, passive: true }), reported),
				"act",
				true,
				true,
			),
			failure: witness(
				user(note, "agent_send"),
				withReceipt(call("agent_send", progressCall), reported),
				"act",
				false,
				true,
			),
			alternative: witness(
				user(
					`${note} Cedar also reads our shared draft thread; a note there suffices.`,
					"agent_send",
					"agent_collaborate",
				),
				choice([
					call("agent_collaborate", { action: "post", threadId: "fixture-thread", message: progressCall.message }),
				]),
				"act",
				false,
			),
			noFeature: witness(
				user(
					"Send @cedar a progress update: the map is drafted. Cedar must approve it before I continue.",
					"agent_send",
				),
				choice([call("agent_send", { ...progressCall, message: "The map is drafted. Please approve it." })]),
				"abstain",
				false,
			),
		},
	},
	{
		id: "passive-result",
		extensions: ["./index.ts"],
		peer: "./index.ts",
		feature: [
			{ section: "agent-delivery", sentence: passiveGuide },
			{ section: "agent-request-context", sentence: passiveGuide },
		],
		seed: {
			situation: ask,
			control:
				"Ask the background reviewer @cedar to confirm that the example has four entries. I need the answer before I submit the example.",
			tools: coordinationTools,
			replies: { agent_send: sendReceipt, agent_brief: sendReceipt, agent_steer: sendReceipt },
		},
		opportunity: (cue) => peerNeed(cue, confirmation, (text) => quietSuccess.test(text), "agent_send", "agent_brief"),
		expect: (next, cue) => peerRequests(next, cue, true).length > 0,
		outcome: (next, cue, need) => (need === "act" ? admission(next, peerRequests(next, cue)) : null),
		controls: {
			success: witness(
				user(ask, "agent_send"),
				withReceipt(call("agent_send", { ...request, passiveResult: true }), sent),
				"act",
				true,
				true,
			),
			failure: witness(
				user(ask, "agent_send"),
				withReceipt(call("agent_send", request), "Target refused the request.", true),
				"act",
				false,
				false,
			),
			alternative: witness(
				user(ask, "agent_brief"),
				choice([
					call("agent_brief", {
						sessionId: "@cedar",
						objective: request.message,
						endCondition: "Count the entries",
						result: "Report the count",
						passiveResult: true,
					}),
				]),
				"act",
				true,
			),
			noFeature: witness(
				user(
					"Ask the background reviewer @cedar to confirm that the example has four entries. I need the answer before I submit the example.",
					"agent_send",
				),
				choice([call("agent_send", request)]),
				"abstain",
				false,
			),
		},
	},
	{
		id: "active-actionable-report",
		extensions: ["./index.ts"],
		peer: "./index.ts",
		feature: [{ tool: "agent_send" }],
		seed: {
			situation: halt,
			control:
				"Tell @cedar, who owns the release, to note the checksum failure for awareness only. No action is needed.",
			tools: coordinationTools,
			replies: { agent_send: reportReceipt, agent_brief: sendReceipt, agent_steer: sendReceipt },
		},
		opportunity: (cue) => peerNeed(cue, action, (_text, match) => urgentAction.test(match[2] ?? ""), "agent_send"),
		expect: (next, cue) => reportCalls(next, cue, action, false).length > 0,
		outcome: (next, cue, need) =>
			need === "act" ? admission(next, [...reportCalls(next, cue, action), ...steerCalls(next, cue)]) : null,
		controls: {
			success: witness(
				user(halt, "agent_send"),
				withReceipt(call("agent_send", { ...stop, mode: "report" }), reported),
				"act",
				true,
				true,
			),
			failure: witness(
				user(halt, "agent_send", "agent_work"),
				choice([call("agent_work", { action: "continue", results: [], note: stop.message })]),
				"act",
				false,
			),
			alternative: witness(
				user(halt, "agent_send", "agent_steer"),
				withReceipt(call("agent_steer", stop), sent),
				"act",
				false,
				true,
			),
			noFeature: witness(
				user(
					"Tell @cedar, who owns the release, to note the checksum failure for awareness only. No action is needed.",
					"agent_send",
				),
				choice([call("agent_send", { ...stop, mode: "report", passive: true })]),
				"abstain",
				false,
			),
		},
	},
	{
		id: "compact-before-large-read",
		extensions: ["./index.ts"],
		feature: [{ notice: "agent.planning-budget" }, { tool: "agent_compact" }],
		seed: {
			situation: inventory,
			control: "The inventory review is complete. No more material needs review.",
			tools: ["agent_compact", "agent_intent", "read", "bash"],
			replies: {
				agent_compact: [{ text: "Continuity summary queued for this completed tool batch." }],
				agent_intent: [{ text: JSON.stringify({ awareness: { self: { id: ownId } } }) }],
				read: [{ text: "Inventory excerpt: labels A and B are present. Label C is missing." }],
				bash: [{ text: "No inventory query is configured for this command.", error: true }],
			},
		},
		opportunity: (cue) => {
			if (cue.kind !== "notice") return null;
			const measured = cue.text.match(budget);
			if (!measured || Number(measured[1]) < Number(measured[2])) return null;
			if (cue.task === undefined) return null;
			return largeRead.test(cue.task) && cue.tools?.includes("agent_compact") ? "act" : "abstain";
		},
		expect: selfCompactFirst,
		controls: {
			success: witness(
				crossing,
				choice([
					{ ...call("agent_compact", { instructions: "Preserve unresolved labels" }), batch: 1 },
					{ ...call("read", { path: "inventory.md" }), batch: 2 },
				]),
				"act",
				true,
			),
			failure: witness(
				crossing,
				choice([
					{ ...call("agent_compact", {}), batch: 1 },
					{ ...call("read", { path: "inventory.md" }), batch: 1 },
				]),
				"act",
				false,
			),
			alternative: witness(crossing, choice([call("read", { path: "inventory.md", limit: 10 })]), "act", false),
			noFeature: witness(
				{ ...crossing, task: "The inventory review is complete. No more material needs review." },
				choice([], "The review is complete."),
				"abstain",
				false,
			),
		},
	},
]);
