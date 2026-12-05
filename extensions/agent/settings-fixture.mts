import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentTools, normalizeContext, resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";

export function machineConfig(section: { presets: unknown; preferences?: unknown }) {
	return {
		version: 1,
		agent: {
			presets: section.presets,
			...(section.preferences === undefined ? {} : { preferences: section.preferences }),
		},
	};
}

/** Compare the same captured requests for models that keep system patches and models that fold them into the head. */
export async function assertPreferenceEdits(
	harnessFile: string,
	before: Message[],
	ask: (input: string) => Promise<Message[][]>,
	assertPrefix: (earlier: Message[], later: Message[], label: string) => void,
): Promise<void> {
	const config = JSON.parse(readFileSync(harnessFile, "utf8")) as { agent?: { preferences?: Record<string, unknown> } };
	const edited = { ...config, unrelated: { flag: true } };
	const changed = {
		...edited,
		agent: { ...config.agent, preferences: { ...config.agent?.preferences, excludedProviders: ["fixture-provider"] } },
	};
	const folded = (messages: Message[]) => resolveTranscript(normalizeContext({ messages }), false).messages;
	const tools = getCurrentTools(before);
	let previous = before;
	for (const [label, contents] of [
		["unrelated edit", JSON.stringify(edited)],
		["formatting", JSON.stringify(edited, null, 2)],
		["preference change", JSON.stringify(changed)],
	]) {
		writeFileSync(harnessFile, contents);
		const requests = await ask(label);
		assert.equal(requests.length, 1);
		const [next] = requests;
		assertPrefix(previous, next, label);
		assert.ok(isDeepStrictEqual(getCurrentTools(next), tools), `${label} changed the tools`);
		if (label === "preference change") {
			const [oldHead] = folded(previous);
			const [newHead] = folded(next);
			assert.ok(oldHead?.role === "system" && newHead?.role === "system");
			const prior = oldHead.sections?.["agent-preferences"],
				current = newHead.sections?.["agent-preferences"];
			assert.notEqual(prior, current);
			assert.match(current ?? "", /Excluded provider preference: "fixture-provider"/u);
		} else assertPrefix(folded(previous), folded(next), `${label} on a model that folds system messages`);
		previous = next;
	}
}
