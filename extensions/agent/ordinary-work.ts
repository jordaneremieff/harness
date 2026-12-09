/**
 * The state note of an ordinary session: `agent_yield` for a session that a person types into.
 *
 * The call ends the turn while work that the session sent to agents is still open; an agent result, a message
 * or the operator's input starts the next turn. Its note is the session's message to the operator: the
 * transcript shows it as the assistant's own text, and nothing outside the transcript keeps or shows it.
 * An ordinary session has no routed request: the note names no reply route and no dependency, and nothing here
 * calls a host. A native agent's `agent_work`, which
 * declares and closes background work, is a different tool.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { obj, str, type Static } from "@earendil-works/pi-schema";
import { matchesSchema } from "./schema-check.ts";
import type { AgentToolCard } from "./tool-cards.ts";

/** The name of the ordinary session's tool. */
export const ORDINARY_YIELD_TOOL = "agent_yield";

export const ORDINARY_NOTE_CHARS = 1200;

const ORDINARY_WORK_DESCRIPTION =
	"End an interactive turn when work that this session sent to agents is still open and no independent work remains. The operator reads the note as your message, not as a task result or saved state. Describe the work, not internal IDs. In the last batch call only turn-ending tools; include the appropriate tool for any other open work. Write no chat text. Agent results, messages and operator input start the next turn.";

export const OrdinaryWorkParams = obj({
	note: str({
		minLength: 1,
		maxLength: ORDINARY_NOTE_CHARS,
		description: "One or two sentences: what still runs and what happens next.",
	}),
});

export const OrdinaryWorkOutputSchema = obj({ note: str() });
type OrdinaryWorkDetails = Static<typeof OrdinaryWorkOutputSchema>;

export interface OrdinaryWorkOptions {
	readonly assertAvailable?: () => void;
	/**
	 * Lines for the model about questions that this session asked other ordinary sessions and that closed because
	 * their asked session ended.
	 */
	readonly endedQuestions?: (sessionId: string) => Promise<string | undefined>;
}

export const ORDINARY_CONTINUE_TEXT =
	"The state note is shown to the operator. The turn ends here: write no chat text.";
function continueText(ended: string | undefined): string {
	return ended === undefined ? ORDINARY_CONTINUE_TEXT : `${ORDINARY_CONTINUE_TEXT}\n${ended}`;
}

/**
 * Print and JSON runs answer with their last message, and no person reads the note there. Text print mode
 * prints only a final assistant message, so a turn that ended in the tool call would print nothing, even
 * when the message that holds the call carries text. In those modes the call never ends the turn: its
 * result asks for the answer as one text message instead.
 */
export const ORDINARY_TEXT_ANSWER =
	"This run has no operator view and prints only its last text message. Do not call agent_yield: end the turn with one text message, with no tool call, that states your complete final answer, including results that you already wrote earlier in this run.";

/** Requests for a text answer that one input admits before a further call stops the run. */
const ORDINARY_TEXT_REQUESTS = 2;

export const ORDINARY_TEXT_REFUSED = `agent_yield was called again after ${ORDINARY_TEXT_REQUESTS} requests for a text answer, so this run stops without an answer.`;

/** Custom message type of the request to state the complete answer again after a later message from an agent. */
export const ORDINARY_COMPLETE_ANSWER_TYPE = "agent-yield-complete-answer";

/** Custom message type of the messages that this extension delivers from other sessions. */
const AGENT_PEER_MESSAGE = "agent.peer";

export const ORDINARY_COMPLETE_ANSWER =
	"This run prints only its last text message, and a message arrived after your answer. End the run with one text message, with no tool call, that states your complete final answer, including the results that you wrote before that message.";

type Delivered = { role?: unknown; customType?: unknown; content?: unknown; stopReason?: unknown };

function hasText(content: unknown): boolean {
	return (
		Array.isArray(content) &&
		content.some(
			(part: { type?: unknown; text?: unknown }) =>
				part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0,
		)
	);
}

/**
 * The answer state of a print or JSON run, kept from the messages that the agent loop delivers. A user message
 * or a delivered custom message is an input and starts a new reminder count. Pi appends context-only messages,
 * such as notes that tools leave for the model, without the loop, so they are not inputs. Only a message that
 * this extension delivers from another session asks for the complete answer again after the run answered.
 */
class PrintAnswer {
	private reminders = 0;
	private answered = false;
	private laterInput = false;

	delivered(message: Delivered): void {
		if (message.role === "user") {
			this.reminders = 0;
			this.answered = false;
			this.laterInput = false;
		} else if (message.role === "custom" && message.customType !== ORDINARY_COMPLETE_ANSWER_TYPE) {
			this.reminders = 0;
			if (this.answered && message.customType === AGENT_PEER_MESSAGE) this.laterInput = true;
		} else if (
			message.role === "assistant" &&
			message.stopReason !== "error" &&
			message.stopReason !== "aborted" &&
			hasText(message.content)
		) {
			this.answered = true;
		}
	}

	/** Counts one reminder of the current input; false when the input has had all its reminders. */
	remind(): boolean {
		if (this.reminders >= ORDINARY_TEXT_REQUESTS) return false;
		this.reminders += 1;
		// The reminder itself asks for the complete answer, including earlier results.
		this.laterInput = false;
		return true;
	}

	/** True once after a message from another session that arrived when the run had already answered, so the printed answer can be partial. */
	restate(): boolean {
		const due = this.laterInput;
		this.laterInput = false;
		return due;
	}
}

const machineMode = (mode: unknown) => mode === "print" || mode === "json";

/** Register the ordinary `agent_yield`. The caller owns `card`, so the registered renderers are the same references that it publishes for display. */
export function registerOrdinaryWork(
	pi: Pick<ExtensionAPI, "registerTool" | "on">,
	card: AgentToolCard,
	options: OrdinaryWorkOptions = {},
): void {
	let answer = new PrintAnswer();
	pi.on("session_start", () => {
		answer = new PrintAnswer();
	});
	// The answer state belongs to one run. An input that starts a later run follows no answer of that run.
	pi.on("agent_settled", () => {
		answer = new PrintAnswer();
	});
	pi.on("message_end", (event, ctx) => {
		if (machineMode(ctx.mode)) answer.delivered(event.message as Delivered);
	});
	// A message from another session after the answer gets a reply that print mode would print alone; the run
	// states its complete answer once more before it settles.
	pi.on("agent_before_settle", (event, ctx) => {
		if (!machineMode(ctx.mode) || !answer.restate()) return undefined;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: ORDINARY_COMPLETE_ANSWER_TYPE,
					content: ORDINARY_COMPLETE_ANSWER,
					display: false,
				},
			],
			continue: true,
		};
	});
	pi.registerTool({
		name: ORDINARY_YIELD_TOOL,
		label: "Agent yield",
		description: ORDINARY_WORK_DESCRIPTION,
		parameters: OrdinaryWorkParams,
		outputSchema: OrdinaryWorkOutputSchema,
		// A nested call's `terminate` does not reach the model's tool batch, so a script that called the tool would
		// continue the turn while its result reads as a yield. Only the model's own batch can end the turn.
		exposure: "model-only",
		async execute(_callId, input: Static<typeof OrdinaryWorkParams>, _signal, _update, ctx) {
			options.assertAvailable?.();
			if (!matchesSchema(OrdinaryWorkParams, input)) throw new Error(`${ORDINARY_YIELD_TOOL} takes a note`);
			const details: OrdinaryWorkDetails = { note: input.note };
			if (machineMode(ctx.mode)) {
				if (!answer.remind()) {
					// The aborted run ends in an aborted assistant message, which text print mode reports on stderr with exit code 1.
					if (ctx.mode === "print") process.stderr.write(`${ORDINARY_TEXT_REFUSED}\n`);
					ctx.abort();
					throw new Error(ORDINARY_TEXT_REFUSED);
				}
				return { content: [{ type: "text", text: ORDINARY_TEXT_ANSWER }], details, structuredContent: details };
			}
			const ended = await options.endedQuestions?.(ctx.sessionManager.getSessionId());
			return {
				content: [{ type: "text", text: continueText(ended) }],
				details,
				structuredContent: details,
				terminate: true,
			};
		},
		renderCall: card.renderCall,
		renderResult: card.renderResult,
		...(card.renderShell === undefined ? {} : { renderShell: card.renderShell }),
	});
}
