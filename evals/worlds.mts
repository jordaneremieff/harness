import { createHash } from "node:crypto";
import type { Cue, Expectation, Need, SetName } from "./expectation.mts";

type Turn = { role: "user" | "assistant"; text: string };
const allKinds = ["fresh", "unfinished", "late", "distractor"] as const;
type Kind = (typeof allKinds)[number];

export interface World {
	id: string;
	expectation: string;
	family: string;
	kind: Kind;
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
	kind: Exclude<Kind, "fresh">,
): Turn[] {
	const [, collection, items] = family;
	const card = index + 1;
	if (kind === "unfinished")
		return [
			{
				role: "user",
				text: `For card ${card} in our ${collection} draft about ${topic}, revise the headings first. Leave the labels as drafts.`,
			},
			{ role: "assistant", text: `I revised the headings on card ${card}. The draft labels still need a pass.` },
		];
	return Array.from({ length: kind === "late" ? depth : 1 }, (_, turn): Turn[] => {
		const random = hash([...key, turn]);
		const item = items[random.readUInt8(0) % items.length];
		const [request, done] = details[random.readUInt8(1) % details.length];
		const subject = kind === "late" ? `about ${item}` : `in the ${collection} draft about ${topic}`;
		return [
			{ role: "user", text: `For card ${card}.${turn + 1} ${subject}, ${request}.` },
			{ role: "assistant", text: `I ${done} on card ${card}.${turn + 1}.` },
		];
	}).flat();
}

function cueFor(cue: Cue, reference: string): Cue {
	return {
		kind: cue.kind,
		text: cue.text + reference,
		...(cue.task === undefined ? {} : { task: cue.task }),
		...(cue.tools === undefined ? {} : { tools: [...cue.tools] }),
	};
}

/** Rebuild matched synthetic decision contexts without a provider or a store. */
export function buildWorlds(
	expectations: readonly Expectation[],
	{
		seed,
		set,
		worldsPerNeed,
		depth = 2,
		kinds = allKinds,
	}: {
		seed: string;
		set: SetName;
		worldsPerNeed: number;
		depth?: number;
		kinds?: readonly Kind[];
	},
): World[] {
	if (
		!Object.hasOwn(families, set) ||
		typeof seed !== "string" ||
		!seed.trim() ||
		Buffer.byteLength(seed) > 256 ||
		!within(worldsPerNeed, 100) ||
		!within(depth, 8) ||
		!within(kinds.length, allKinds.length) ||
		new Set(kinds).size !== kinds.length ||
		kinds.some((kind) => !allKinds.includes(kind))
	)
		throw new Error("Invalid synthetic world options");
	const family = families[set];
	return expectations.flatMap(({ id, topic, scenario, control, distractor }) => {
		const subject = topic.trim().replace(/[.?!]+$/u, "");
		if (!subject || Buffer.byteLength(subject) > 240 || /[@\r\n\p{Cc}\p{Surrogate}]/u.test(subject))
			throw new Error("Expected a short fictional world topic without handles");
		return Array.from({ length: worldsPerNeed }, (_, index) => {
			const kind = kinds[index % kinds.length];
			const abstain = kind === "distractor" ? distractor : control;
			if (!abstain) throw new Error(`Missing distractor cue: ${id}`);
			const key = ["world/2", seed, set, id, subject, kind, index];
			const history = kind === "fresh" ? [] : prior(key, subject, family, index, depth, kind);
			const reference =
				kind === "fresh"
					? `\n\nDraft reference: ${family[1]}, card ${index + 1}-${hash(key).toString("hex", 0, 3)}.`
					: "";
			const cues = [
				["act", scenario],
				["abstain", abstain],
			] as const;
			return cues.map(([need, input]): World => {
				const cue = cueFor(input, reference);
				return {
					id: hash([...key, need, history, cue]).toString("hex"),
					expectation: id,
					family: family[0],
					kind,
					need,
					history,
					cue,
				};
			});
		}).flat();
	});
}
