import type { SystemMessage, Tool } from "@earendil-works/pi-ai";
import type { DecisionResult } from "./decision.mts";
import type { Expectation, Feature } from "./expectation.mts";

export type Selector = Exclude<Feature, { notice: string }>;
type Surface = DecisionResult["exposure"]["requests"][number];

export function selector(e: Expectation, variant: { featureIndex: number; sentence?: string }): Selector {
	const feature = e.feature[variant.featureIndex];
	if (!feature || "notice" in feature) throw new Error("Select a declared tool or section.");
	if (variant.sentence === undefined) return feature;
	if (!variant.sentence.trim() || (feature.sentence !== undefined && feature.sentence !== variant.sentence))
		throw new Error("Select the exact public sentence at the declared site.");
	return { ...feature, sentence: variant.sentence };
}

export function includesText(value: unknown, text: string): boolean {
	if (typeof value === "string") return value.includes(text);
	return (
		value !== null &&
		typeof value === "object" &&
		Object.entries(value).some(([key, part]) => key.includes(text) || includesText(part, text))
	);
}

function sentenceExposed(surface: Surface, sentence: string): boolean {
	return (
		surface.systemPrompt.includes(sentence) ||
		surface.tools.some(
			({ description, parameters }) => description.includes(sentence) || includesText(parameters, sentence),
		)
	);
}

export function removedFrom(surface: Surface, feature: Selector): boolean {
	const text =
		"tool" in feature
			? surface.tools.find(({ name }) => name === feature.tool)?.description
			: surface.sections[feature.section];
	return feature.sentence === undefined
		? text === undefined
		: typeof text === "string" && !sentenceExposed(surface, feature.sentence);
}

export function reach(result: DecisionResult | undefined, features: readonly Feature[]): boolean | null {
	const first = result?.exposure.requests[0];
	if (!first || !features.length) return null;
	return features.every((feature) => {
		if ("notice" in feature) return result?.exposure.cue?.notice === feature.notice;
		if (feature.sentence !== undefined) return sentenceExposed(first, feature.sentence);
		return !removedFrom(first, feature);
	});
}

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
