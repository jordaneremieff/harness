import { obj, str } from "@earendil-works/pi-schema";
import { previewStash, type StashInput } from "./store.ts";
import { boundedOutput, sanitizeTerminalText } from "./text.ts";

export const PreviewOutputSchema = obj({ markdown: str({ description: "Complete redacted Markdown draft." }) });

export function previewResult(input: StashInput) {
	const { markdown, redactions } = previewStash(input);
	const display = sanitizeTerminalText(markdown);
	const bounded = boundedOutput(display.text, "Use the structured markdown field to check the whole draft.");
	return {
		content: [{ type: "text" as const, text: bounded.text }],
		details: { redactions, truncated: bounded.truncated, controlsEscaped: display.changed },
		structuredContent: { markdown },
	};
}
