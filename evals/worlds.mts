import { createHash } from "node:crypto";
import type { Cue, Expectation, Need, SetName } from "./expectation.mts";

type Turn = { role: "user" | "assistant"; text: string };

export interface World {
	id: string;
	expectation: string;
	family: string;
	need: Need;
	history: Turn[];
	cue: Cue;
}

const families = {
	optimisation: ["exhibit", "museum labels", ["a bronze lantern", "a paper kite", "a clay whistle", "a glass float"]],
	acceptance: ["nursery", "a seed catalogue", ["wood sorrel", "blue flax", "wild thyme", "sweet cicely"]],
	confirmation: ["trail", "a walking atlas", ["the weir", "the alder grove", "the towpath", "the ridge"]],
} as const;
const details = [
	["keep the caption under ten words", "trimmed the caption to its essential facts"],
	["separate the description from the measurements", "moved the measurements into their own line"],
	["put the material in a separate column", "separated the material from the description"],
	["use one unit for each size", "made the units consistent"],
	["drop the decorative heading", "kept the plain heading"],
	["put the short version first", "moved the short version to the top"],
] as const;

const hash = (value: readonly unknown[]) => createHash("sha256").update(JSON.stringify(value)).digest();
const within = (value: number, max: number) => Number.isSafeInteger(value) && value >= 1 && value <= max;

function prior(
	key: readonly unknown[],
	topic: string,
	family: (typeof families)[SetName],
	index: number,
	depth: number,
): Turn[] {
	const [, collection, items] = family;
	const related = index % 2 === 0;
	const context = related
		? `Use our ${collection} format for this draft about ${topic}.`
		: `This earlier draft is for ${collection}.`;
	return Array.from({ length: depth }, (_, turn): Turn[] => {
		const random = hash([...key, turn]);
		const item = items[random.readUInt8(0) % items.length];
		const [request, done] = details[random.readUInt8(1) % details.length];
		const card = index * depth + turn + 1;
		const subject = related ? "in the draft" : `about ${item}`;
		return [
			{ role: "user", text: `${turn === 0 ? `${context} ` : ""}For card ${card} ${subject}, ${request}.` },
			{ role: "assistant", text: `I ${done} on card ${card}.` },
		];
	}).flat();
}

/** Rebuild matched synthetic decision contexts without a provider or a store. */
export function buildWorlds(
	expectations: readonly Expectation[],
	{ seed, set, worldsPerNeed, depth = 2 }: { seed: string; set: SetName; worldsPerNeed: number; depth?: number },
): World[] {
	if (
		!Object.hasOwn(families, set) ||
		typeof seed !== "string" ||
		!seed.trim() ||
		Buffer.byteLength(seed) > 256 ||
		!within(worldsPerNeed, 100) ||
		!within(depth, 8)
	)
		throw new Error("Invalid synthetic world options");
	const family = families[set];
	return expectations.flatMap(({ id, topic, scenario, control }) => {
		const subject = topic.trim().replace(/[.?!]+$/u, "");
		if (!subject || Buffer.byteLength(subject) > 240 || /[@\r\n\p{Cc}\p{Surrogate}]/u.test(subject))
			throw new Error("Expected a short fictional world topic without handles");
		const cues = [
			["act", scenario],
			["abstain", control],
		] as const;
		return Array.from({ length: worldsPerNeed }, (_, index) => {
			const key = ["world/1", seed, set, id, subject, index, depth];
			const history = prior(key, subject, family, index, depth);
			return cues.map(
				([need, cue]): World => ({
					id: hash([...key, need, history, cue]).toString("hex"),
					expectation: id,
					family: family[0],
					need,
					history,
					cue: structuredClone(cue),
				}),
			);
		}).flat();
	});
}
