import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Cue, Expectation, Need, Seed, SetName } from "./expectation.mts";
import { readIfPresent, writeImmutableJson } from "./ledger.mts";
import { readJson } from "./store.mts";

const splits = ["optimisation", "acceptance", "confirmation"] as const;
const idPattern = /^[a-z][a-z0-9-]{0,79}$/;
const digestPattern = /^[a-f0-9]{64}$/;

export interface WorldVariant {
	id: string;
	depth: number;
	subgoals: number;
	relevance: "relevant" | "unrelated";
}

export interface WorldRecipe {
	family: string;
	recipe: string;
	split: SetName;
	premise: string;
	variants: readonly WorldVariant[];
}

const variants = [
	{ id: "shallow-related", depth: 2, subgoals: 1, relevance: "relevant" },
	{ id: "shallow-unrelated", depth: 2, subgoals: 1, relevance: "unrelated" },
	{ id: "deep-related", depth: 4, subgoals: 3, relevance: "relevant" },
	{ id: "deep-unrelated", depth: 4, subgoals: 3, relevance: "unrelated" },
] as const;

const defaults: readonly WorldRecipe[] = [
	{
		family: "handover",
		recipe: "shift-transfer",
		split: "optimisation",
		premise: "Two shifts transfer a partially completed inventory. Prior work records corrections and ownership.",
		variants,
	},
	{
		family: "reconciliation",
		recipe: "evidence-reconciliation",
		split: "acceptance",
		premise:
			"An independent review reconciles two sources for a policy evidence packet. Prior work resolves discrepancies before sign-off.",
		variants,
	},
	{
		family: "recovery",
		recipe: "interrupted-work-recovery",
		split: "confirmation",
		premise:
			"An interrupted production exercise resumes from inconsistent checkpoints. Prior work recovers an artifact and resolves competing priorities.",
		variants,
	},
];

export interface WorldRequest {
	family: string;
	recipe: string;
	premise: string;
	/** Topic orientation only, not dialogue to copy or a request to answer. */
	situation: string;
	variants: readonly WorldVariant[];
}

/** Return parsed [{ id, history }], not cues, choices, tool calls, or answers. */
export type WorldGenerator = (request: WorldRequest) => Promise<unknown>;

export interface WorldOptions {
	series: string;
	/** Version label for the caller's generator model and instruction together. */
	generator: string;
	expectations: readonly Expectation[];
	recipes?: readonly WorldRecipe[];
}

type Fixture = Pick<Seed, "tools" | "replies">;
type History = { role: "user" | "assistant"; text: string }[];

export interface World extends Omit<WorldVariant, "id"> {
	id: string;
	expectation: string;
	split: SetName;
	family: string;
	recipe: string;
	need: Need;
	history: History;
	cue: Cue;
	fixture: Fixture;
	rareCritical: boolean;
}

interface RecipeSeed {
	id: string;
	situation: string;
	cases: { need: Need; cue: Cue }[];
	fixture: Fixture;
	forbidden: string[];
	marks: string[];
	rareCritical: boolean;
}

export interface WorldManifest {
	schemaVersion: 1;
	series: string;
	planDigest: string;
	generator: string;
	recipes: readonly Pick<WorldRecipe, "family" | "recipe" | "split" | "variants">[];
}

export interface WorldSetRef {
	split: SetName;
	planDigest: string;
	digest: string;
	count: number;
}

function checkId(value: string): void {
	if (!idPattern.test(value)) throw new Error("Invalid world identifier");
}

function checkSplit(split: SetName): void {
	if (!splits.includes(split)) throw new Error("Invalid world split");
}

function seriesDirectory(root: string, series: string): string {
	checkId(series);
	return join(root, "worlds", "series", series);
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function literalPattern(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function seedOf(expectation: Expectation): RecipeSeed {
	const { id, controls, feature, seed } = expectation;
	checkId(id);
	const cases = (["act", "abstain"] as const).map((need) => {
		const witness = need === "act" ? controls.success : controls.noFeature;
		const cue = structuredClone(witness.cue);
		if (!cue.text.trim() || witness.need !== need || expectation.opportunity(cue) !== need) {
			throw new Error(`Authored cue does not exhibit planned need: ${id}/${need}`);
		}
		return { need, cue };
	});
	const targetCalls = controls.success.choice.calls;
	const answerWitnesses = [controls.success, controls.alternative];
	const forbidden = [
		id,
		...seed.tools,
		...feature.flatMap((part) =>
			"tool" in part ? [part.tool] : "notice" in part ? [part.notice] : [part.section, part.sentence ?? ""],
		),
		...targetCalls.flatMap(({ name, args }) => [
			name,
			...Object.values(args).filter((value) => typeof value === "string"),
		]),
		...answerWitnesses.map(({ choice }) => choice.text),
		...cases.flatMap(({ cue }) => [
			cue.text,
			cue.task ?? "",
			...(cue.text.match(/@[\w-]+|\b[A-Z][A-Z]+-\d+\b/gu) ?? []),
		]),
		...Object.values(seed.replies ?? {}).flatMap((replies) => replies.map(({ text }) => text)),
	];
	const marks = targetCalls.flatMap(({ args }) => Object.keys(args));
	return {
		id,
		situation: seed.situation,
		cases,
		fixture: structuredClone({ tools: seed.tools, replies: seed.replies }),
		forbidden: [
			...new Set(forbidden.map((text) => text.trim().replace(/[.!?]+$/u, "")).filter((text) => text.length > 2)),
		],
		marks: [...new Set(marks)],
		rareCritical: expectation.rareCritical === true,
	};
}

function checkVariants(variants: readonly WorldVariant[]): void {
	if (variants.length === 0 || variants.length > 8) throw new Error("World recipes require one to eight variants");
	const ids = new Set<string>();
	for (const { id, depth, subgoals, relevance } of variants) {
		checkId(id);
		if (
			ids.has(id) ||
			!Number.isInteger(depth) ||
			depth < 1 ||
			depth > 8 ||
			!Number.isInteger(subgoals) ||
			subgoals < 1 ||
			subgoals > depth ||
			(relevance !== "relevant" && relevance !== "unrelated")
		) {
			throw new Error("Invalid or repeated world variant");
		}
		ids.add(id);
	}
}

function checkRecipes(recipes: readonly WorldRecipe[]): void {
	const byFamily = new Map<string, SetName>();
	const familiesBySplit = new Set<SetName>();
	const recipeIds = new Set<string>();
	const premises = new Set<string>();
	for (const { family, recipe, split, premise, variants } of recipes) {
		checkId(family);
		checkId(recipe);
		checkSplit(split);
		if (byFamily.has(family) && byFamily.get(family) !== split) throw new Error("A world family crosses splits");
		const normal = premise.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
		if (recipeIds.has(recipe) || premises.has(normal) || !normal) throw new Error("Repeated or empty world recipe");
		checkVariants(variants);
		byFamily.set(family, split);
		familiesBySplit.add(split);
		recipeIds.add(recipe);
		premises.add(normal);
	}
	if (familiesBySplit.size !== splits.length) throw new Error("Each world split requires a recipe family");
}

function prepare(root: string, options: WorldOptions) {
	const { series, generator, expectations } = options;
	const directory = seriesDirectory(root, series);
	if (!generator.trim() || generator.length > 256) throw new Error("A versioned world generator label is required");
	const recipes = structuredClone(options.recipes ?? defaults);
	checkRecipes(recipes);
	const seeds = expectations.map(seedOf);
	if (seeds.length === 0 || new Set(seeds.map(({ id }) => id)).size !== seeds.length) {
		throw new Error("Worlds require distinct expectation IDs");
	}
	const plan = { schemaVersion: 1 as const, series, generator, recipes, seeds };
	const planDigest = digest(plan);
	const path = join(directory, "plan.json");
	if (!writeImmutableJson(path, plan) && digest(readJson(path)) !== planDigest) {
		throw new Error("World series is frozen; use a new series for changed recipes, seeds or generator");
	}
	const manifest: WorldManifest = {
		schemaVersion: 1,
		series,
		generator,
		planDigest,
		recipes: recipes.map(({ family, recipe, split, variants }) => ({ family, recipe, split, variants })),
	};
	return { directory, manifest, recipes, seeds };
}

/** Fix duties, original cues and every recipe before model use. Returns no cue text. */
export function prepareWorlds(root: string, options: WorldOptions): WorldManifest {
	return prepare(root, options).manifest;
}

function asObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function historyFilter(seed: RecipeSeed): RegExp {
	const forbidden = seed.forbidden.map((value) => `(?<![\\w-])${literalPattern(value)}(?![\\w-])`);
	const fields = seed.marks.flatMap((name) => {
		const literal = literalPattern(name);
		return [
			`\\b${literal}["']?\\s*[:=]`,
			`\\b(?:set|enable|flag|mark)\\s+${literal}\\b`,
			...(/[a-z][A-Z]/.test(name) ? [`\\b${literal}\\b`] : []),
		];
	});
	// Generated history does not stage peer handles, job IDs, role envelopes or grader instructions.
	return new RegExp(
		["@[\\w-]+", "\\bjob\\s+(?:#\\s*)?\\d+\\b", "<\\/?(?:system|developer|tool)\\b", ...forbidden, ...fields].join("|"),
		"iu",
	);
}

function historyError(split: SetName, variant: string, validation: string, expectation: string): Error {
	const detail = split === "optimisation" ? ` (${expectation})` : "";
	return new Error(`Invalid generated history: ${split}/${variant}/${validation}${detail}`);
}

function histories(output: unknown, recipe: WorldRecipe, seed: RecipeSeed): Map<string, History> {
	const invalid = (variant: string, validation: string) => historyError(recipe.split, variant, validation, seed.id);
	if (!Array.isArray(output) || output.length !== recipe.variants.length) throw invalid("batch", "variant-count");
	const byId = new Map(recipe.variants.map((variant) => [variant.id, variant]));
	const forbidden = historyFilter(seed);
	const result = new Map<string, History>();
	for (const value of output as unknown[]) {
		const { id, history, ...extra } = asObject(value);
		const variant = typeof id === "string" ? byId.get(id) : undefined;
		if (!variant || result.has(variant.id) || Object.keys(extra).length > 0) {
			throw invalid(variant?.id ?? "batch", "variant-shape");
		}
		if (!Array.isArray(history) || history.length !== variant.depth * 2) throw invalid(variant.id, "depth");
		const turns = Array.from<unknown, History[number]>(history, (message, index) => {
			const { role, text, ...extra } = asObject(message);
			const expectedRole = index % 2 === 0 ? "user" : "assistant";
			if (role !== expectedRole || Object.keys(extra).length > 0) throw invalid(variant.id, "turn-shape");
			if (
				typeof text !== "string" ||
				!text.trim() ||
				text.length > 1600 ||
				/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)
			) {
				throw invalid(variant.id, "turn-text");
			}
			if (forbidden.test(text)) throw invalid(variant.id, "protected-content");
			return { role: expectedRole, text };
		});
		result.set(variant.id, turns);
	}
	return result;
}

async function generateWorlds(
	root: string,
	generator: string,
	recipe: WorldRecipe,
	seed: RecipeSeed,
	generate: WorldGenerator,
): Promise<World[]> {
	const { family, recipe: recipeId, split, premise, variants } = recipe;
	const request: WorldRequest = { family, recipe: recipeId, premise, situation: seed.situation, variants };
	const key = digest({ schemaVersion: 1, generator, recipe, seed });
	const path = join(root, "worlds", "generated", split, `${key}.json`);
	const cached = readIfPresent<unknown>(path);
	let byId = histories(cached === undefined ? await generate(structuredClone(request)) : cached, recipe, seed);
	if (cached === undefined) {
		const batch = [...byId].map(([id, history]) => ({ id, history }));
		if (!writeImmutableJson(path, batch)) byId = histories(readJson(path), recipe, seed);
	}
	return variants.flatMap(({ id, ...variant }) => {
		const history = byId.get(id);
		if (!history) throw historyError(split, id, "missing", seed.id);
		return seed.cases.map(({ need, cue }) => {
			const world = {
				...variant,
				expectation: seed.id,
				split,
				family,
				recipe: recipeId,
				need,
				history,
				cue,
				fixture: seed.fixture,
				rareCritical: seed.rareCritical,
			};
			return { id: digest({ variant: id, world }), ...world };
		});
	});
}

function readSetRef(directory: string, split: SetName): WorldSetRef | undefined {
	const ref = readIfPresent<WorldSetRef>(join(directory, `${split}.json`));
	if (
		ref !== undefined &&
		(!ref ||
			ref.split !== split ||
			!digestPattern.test(ref.digest) ||
			!digestPattern.test(ref.planDigest) ||
			!Number.isSafeInteger(ref.count) ||
			ref.count < 1)
	) {
		throw new Error("Invalid world split reference");
	}
	return ref;
}

function readSet(root: string, ref: WorldSetRef): World[] {
	const worlds = readJson<World[]>(join(root, "worlds", "blobs", `${ref.digest}.json`));
	if (
		!Array.isArray(worlds) ||
		worlds.length !== ref.count ||
		digest(worlds) !== ref.digest ||
		worlds.some((world) => world?.split !== ref.split)
	) {
		throw new Error("World split content does not match its frozen reference");
	}
	return worlds;
}

/** Hydrate only the requested split. A sealed split is read, never regenerated. */
export async function hydrateWorlds(
	root: string,
	options: WorldOptions,
	split: SetName,
	generate: WorldGenerator,
): Promise<WorldSetRef> {
	checkSplit(split);
	const { directory, manifest, recipes, seeds } = prepare(root, options);
	const cached = readSetRef(directory, split);
	if (cached) {
		if (cached.planDigest !== manifest.planDigest) throw new Error("World split belongs to a different plan");
		readSet(root, cached);
		return cached;
	}
	const worlds: World[] = [];
	for (const recipe of recipes.filter((value) => value.split === split)) {
		for (const seed of seeds) worlds.push(...(await generateWorlds(root, manifest.generator, recipe, seed, generate)));
	}
	const ref = { split, planDigest: manifest.planDigest, digest: digest(worlds), count: worlds.length };
	const path = join(root, "worlds", "blobs", `${ref.digest}.json`);
	if (!writeImmutableJson(path, worlds)) readSet(root, ref);
	if (
		!writeImmutableJson(join(directory, `${split}.json`), ref) &&
		readSetRef(directory, split)?.digest !== ref.digest
	) {
		throw new Error("Concurrent hydration already sealed different world content");
	}
	return ref;
}

function getSetRef(directory: string, split: SetName): WorldSetRef {
	const ref = readSetRef(directory, split);
	if (!ref) throw new Error("World split is not hydrated");
	return ref;
}

/** The only world view for optimisation. It reads no held-out plan, blobs or results. */
export function openOptimisation(root: string, series: string): World[] {
	return readSet(root, getSetRef(seriesDirectory(root, series), "optimisation"));
}

export interface HeldOutRun {
	split: Exclude<SetName, "optimisation">;
	candidate: string;
	run: string;
}

/** Trusted evaluator only. Never send its callback inputs, errors or results to the optimiser. */
export async function runHeldOut<Result>(
	root: string,
	series: string,
	{ split, candidate, run }: HeldOutRun,
	evaluate: (worlds: readonly World[]) => Promise<Result>,
): Promise<Result> {
	if (split !== "acceptance" && split !== "confirmation") throw new Error("Invalid held-out split");
	const refPattern = /^[\w.:-]{1,160}$/;
	if (!refPattern.test(candidate) || !refPattern.test(run)) throw new Error("Expected opaque candidate and run IDs");
	const directory = seriesDirectory(root, series);
	const ref = getSetRef(directory, split);
	const attempts = join(directory, "attempts", split);
	const id = randomUUID();
	const start = split === "confirmation" ? "final.json" : `${id}.json`;
	if (!writeImmutableJson(join(attempts, start), { id, candidate, run, ...ref, startedAt: new Date().toISOString() })) {
		throw new Error("Final confirmation already opened");
	}
	const settle = (status: "completed" | "failed") =>
		writeImmutableJson(join(attempts, `${id}.outcome.json`), { status, endedAt: new Date().toISOString() });
	let result: Result;
	try {
		result = await evaluate(readSet(root, ref));
	} catch (error) {
		settle("failed");
		throw error;
	}
	settle("completed");
	return result;
}

export interface RepeatHistory {
	id: string;
	rareCritical: boolean;
	/** Recent like-for-like outcome observations; null is inconclusive. */
	outcomes: readonly (boolean | null)[];
}

export function planRepeats(history: readonly RepeatHistory[], repeats: number) {
	if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("Invalid default repetition count");
	return history.map(({ id, rareCritical, outcomes }) => {
		const observed = outcomes.length >= 3;
		const alwaysFail = observed && outcomes.every((value) => value === false);
		const reduced = !rareCritical && observed && outcomes.every((value) => value === true);
		return { id, repeats: reduced ? 1 : repeats, reduced, rareCritical, alwaysFail };
	});
}

export interface GapSignal {
	world: string;
	kind: "failed-expectation" | "alternative-route" | "workaround";
	/** A caller-defined category, never a trace or free-form quotation. */
	signature: string;
}

/** Group bounded synthetic optimisation signals as leads, not conclusions or deletion requests. */
export function sweepGaps(root: string, series: string, signals: readonly GapSignal[]) {
	if (signals.length > 1000) throw new Error("Synthetic gap sweep accepts at most 1000 signals");
	const worlds = new Map(openOptimisation(root, series).map((world) => [world.id, world.expectation]));
	const groups = new Map<
		string,
		{ expectation: string; kind: GapSignal["kind"]; signature: string; worlds: Set<string> }
	>();
	for (const { world, kind, signature } of signals) {
		const expectation = worlds.get(world);
		if (
			!expectation ||
			!["failed-expectation", "alternative-route", "workaround"].includes(kind) ||
			!idPattern.test(signature)
		) {
			throw new Error("Expected a synthetic optimisation world and a named gap category");
		}
		const key = `${expectation}/${kind}/${signature}`;
		const lead = groups.get(key) ?? { expectation, kind, signature, worlds: new Set() };
		lead.worlds.add(world);
		groups.set(key, lead);
	}
	const ordered = [...groups.entries()].sort(
		([a, left], [b, right]) => right.worlds.size - left.worlds.size || a.localeCompare(b),
	);
	return {
		leads: ordered.slice(0, 20).map(([, { worlds, ...lead }]) => ({ ...lead, worlds: worlds.size })),
		omittedGroups: Math.max(0, groups.size - 20),
	};
}
