import type { SystemMessage, Tool } from "@earendil-works/pi-ai";
import type { Feature } from "./expectation.mts";

function without(text: string, sentence: string): string {
	const start = text.indexOf(sentence);
	if (!sentence || start < 0 || text.indexOf(sentence, start + 1) >= 0)
		throw new Error("Guidance knockout requires one exact sentence match.");
	return text.slice(0, start) + text.slice(start + sentence.length);
}

/** Remove one declaration or exact text span from the synthetic model boundary. */
export function removeFeature(
	system: SystemMessage,
	feature: Feature,
): { system: SystemMessage; removed: string | Tool } {
	if ("tool" in feature) {
		const tools = system.toolsAdded ?? [];
		const target = tools.find(({ name }) => name === feature.tool);
		if (!target) throw new Error(`Tool knockout is outside the selected loadout: ${feature.tool}.`);
		const { sentence } = feature;
		return {
			removed: sentence ?? target,
			system: {
				...system,
				toolsAdded: tools.flatMap((tool) =>
					tool !== target
						? [tool]
						: sentence === undefined
							? []
							: [{ ...tool, description: without(tool.description, sentence) }],
				),
			},
		};
	}
	if (!("section" in feature)) throw new Error("Notice knockout is not available on this host.");
	const sections = { ...system.sections };
	const { section, sentence } = feature;
	const target = Object.hasOwn(sections, section) ? sections[section] : undefined;
	if (!target?.trim()) throw new Error(`Prompt section knockout requires one exact candidate match: ${section}.`);
	if (sentence === undefined) delete sections[section];
	else sections[section] = without(target, sentence);
	return { system: { ...system, sections }, removed: sentence ?? target };
}
