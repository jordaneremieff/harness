import { bool, opt } from "@earendil-works/pi-schema";

export const PassiveResultParameter = opt(
	bool({
		description:
			"For an immediate Durable task, receive a successful answer without a new turn. Failures still need attention.",
	}),
);

export const PASSIVE_RESULT_TARGET_REFUSAL = "passiveResult requires a Durable task recipient.";

export function passiveResultFields(value: unknown): { passiveResult?: true } {
	return value === true ? { passiveResult: true } : {};
}

export function passiveResultRefusal(input: {
	passiveResult?: unknown;
	mode?: unknown;
	deliverAt?: unknown;
	expectReply?: unknown;
	inReplyTo?: unknown;
}): string | undefined {
	if (input.passiveResult !== true) return undefined;
	if (
		input.mode === "report" ||
		input.deliverAt !== undefined ||
		input.expectReply === true ||
		input.inReplyTo !== undefined
	)
		return "passiveResult is valid only for immediate tasks, not reports, scheduled input, questions or question replies.";
	return undefined;
}
