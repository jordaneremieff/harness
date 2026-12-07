import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Choice, type Cue, type Expectation, score, type Verdict } from "./expectation.mts";
import { declarations, fields, key as evidenceId, object, strings } from "./measurement.mts";

interface Trace {
	expectation: string;
	cue: Cue;
	choice: Choice;
}

interface SyntheticOptimisation {
	source: "synthetic";
	set: "optimisation";
}

export interface CalibrationInput extends SyntheticOptimisation {
	cases: readonly Trace[];
}

export interface ReviewCase {
	reviewId: string;
	/** The same observed cue can be labelled for recall or for a workaround. Do not reveal the predicted label. */
	behaviour: string;
	cue: Cue;
	choice: Choice;
}

/** Keep the join key on the local machine. Never give it to the labeler. */
export interface CalibrationKey extends SyntheticOptimisation {
	cases: readonly (Trace & { reviewId: string })[];
}

export interface PreparedCalibration {
	packet: ReviewCase[];
	key: CalibrationKey;
}

export interface CalibrationLabel extends Verdict {
	reviewId: string;
}

export interface Confusion {
	truePositive: number;
	trueNegative: number;
	falsePositive: number;
	falseNegative: number;
	/** A reference label exists, but the scorer returned null. */
	scorerUnscorable: number;
	/** The independent label is null, but the scorer returned a value. */
	labelUnknown: number;
	bothUnknown: number;
	/** No threshold is inferred from one class or a missing observation. */
	coverage: "insufficient" | "positive-only" | "negative-only" | "both-classes";
}

interface CalibrationMetrics {
	labelled: number;
	need: Confusion;
	use: Confusion;
	pass: Confusion;
}

interface CalibrationGroup extends CalibrationMetrics {
	unlabelled: number;
	/** Strata are set by the independent reference, never by the scorer's prediction. */
	byNeed: Record<"act" | "abstain" | "unknown", CalibrationMetrics>;
}

export interface CalibrationReport extends SyntheticOptimisation {
	all: CalibrationGroup;
	byExpectation: (CalibrationGroup & { expectation: string })[];
}

function requireSynthetic(input: SyntheticOptimisation): void {
	if (input?.source !== "synthetic" || input.set !== "optimisation") {
		throw new Error("Calibration accepts only reviewed synthetic optimisation traces");
	}
}

function projectCue({ kind, text, task, tools }: Cue): Cue {
	return { kind, text, ...(task === undefined ? {} : { task }), ...(tools === undefined ? {} : { tools: [...tools] }) };
}

function projectChoice({ calls, results, text, complete }: Choice, identify = (id: string) => id): Choice {
	return {
		calls: calls.map(({ name, args, id, batch }) => ({
			name,
			args: structuredClone(args),
			...(id === undefined ? {} : { id: identify(id) }),
			...(batch === undefined ? {} : { batch }),
		})),
		results: results.map(({ name, text, error, callId }) => ({
			name,
			text,
			error,
			...(callId === undefined ? {} : { callId: identify(callId) }),
		})),
		text,
		complete,
	};
}

function neutralIds(): (id: string) => string {
	const aliases = new Map<string, string>();
	return (id) => {
		const alias = aliases.get(id) ?? `call-${aliases.size + 1}`;
		aliases.set(id, alias);
		return alias;
	};
}

/**
 * Only pass optimisation records from the trusted synthetic trial runner. This projection removes
 * trial metadata and raw call identifiers, not observed arguments, results or free text.
 * The caller must check provenance; source and set declarations alone do not establish it.
 */
export function prepare(input: CalibrationInput): PreparedCalibration {
	requireSynthetic(input);
	const packet: ReviewCase[] = [];
	const cases: CalibrationKey["cases"][number][] = [];
	for (const { expectation, cue, choice } of input.cases) {
		const reviewId = randomUUID();
		packet.push({
			reviewId,
			behaviour: expectation,
			cue: projectCue(cue),
			choice: projectChoice(choice, neutralIds()),
		});
		cases.push({ reviewId, expectation, cue: projectCue(cue), choice: projectChoice(choice) });
	}
	// Do not carry class grouping from the sampled order into the blind review packet.
	packet.sort((a, b) => a.reviewId.localeCompare(b.reviewId));
	return { packet, key: { source: "synthetic", set: "optimisation", cases } };
}

function confusion(): Confusion {
	return {
		truePositive: 0,
		trueNegative: 0,
		falsePositive: 0,
		falseNegative: 0,
		scorerUnscorable: 0,
		labelUnknown: 0,
		bothUnknown: 0,
		coverage: "insufficient",
	};
}

function metrics(): CalibrationMetrics {
	return { labelled: 0, need: confusion(), use: confusion(), pass: confusion() };
}

function group(): CalibrationGroup {
	return { ...metrics(), unlabelled: 0, byNeed: { act: metrics(), abstain: metrics(), unknown: metrics() } };
}

function count(matrix: Confusion, reference: boolean | null, predicted: boolean | null): void {
	if (reference === null) matrix[predicted === null ? "bothUnknown" : "labelUnknown"]++;
	else if (predicted === null) matrix.scorerUnscorable++;
	else if (predicted) matrix[reference ? "truePositive" : "falsePositive"]++;
	else matrix[reference ? "falseNegative" : "trueNegative"]++;
	const positive = matrix.truePositive + matrix.falseNegative > 0;
	const negative = matrix.trueNegative + matrix.falsePositive > 0;
	matrix.coverage = positive
		? negative
			? "both-classes"
			: "positive-only"
		: negative
			? "negative-only"
			: "insufficient";
}

const requiresAction = (need: Verdict["need"]) => (need === null ? null : need === "act");

function accumulate(target: CalibrationGroup, reference: CalibrationLabel | undefined, predicted?: Verdict): void {
	if (!reference || !predicted) {
		target.unlabelled++;
		return;
	}
	for (const metrics of [target, target.byNeed[reference.need ?? "unknown"]]) {
		metrics.labelled++;
		count(metrics.need, requiresAction(reference.need), requiresAction(predicted.need));
		count(metrics.use, reference.use, predicted.use);
		count(metrics.pass, reference.pass, predicted.pass);
	}
}

const booleanOrNull = (value: unknown) => value === null || typeof value === "boolean";

function indexLabels(
	cases: CalibrationKey["cases"],
	labels: readonly CalibrationLabel[],
): Map<string, CalibrationLabel> {
	const ids = new Set(cases.map(({ reviewId }) => reviewId));
	if (ids.size !== cases.length) throw new Error("Duplicate calibration case identifier");
	const index = new Map<string, CalibrationLabel>();
	for (const label of labels) {
		if (!label || !ids.has(label.reviewId) || index.has(label.reviewId))
			throw new Error("Unknown or duplicate calibration label identifier");
		if (
			!(label.need === "act" || label.need === "abstain" || label.need === null) ||
			!booleanOrNull(label.use) ||
			!booleanOrNull(label.pass)
		) {
			throw new Error("Calibration label must give need, use and pass or explicit null");
		}
		index.set(label.reviewId, label);
	}
	return index;
}

/** Join separately supplied labels and report only aggregates. Nulls are not negative labels. */
export function compare(
	expectations: readonly Expectation[],
	key: CalibrationKey,
	labels: readonly CalibrationLabel[],
): CalibrationReport {
	requireSynthetic(key);
	const declarations = new Map(expectations.map((expectation) => [expectation.id, expectation]));
	if (declarations.size !== expectations.length) throw new Error("Duplicate expectation in calibration declarations");
	const references = indexLabels(key.cases, labels);
	const all = group();
	const groups = new Map<string, CalibrationGroup>();
	for (const entry of key.cases) {
		const e = declarations.get(entry.expectation);
		if (!e) throw new Error("Calibration case has no matching expectation");
		const byExpectation = groups.get(e.id) ?? group();
		groups.set(e.id, byExpectation);
		const label = references.get(entry.reviewId);
		const prediction = label ? score(e, entry.cue, entry.choice) : undefined;
		accumulate(all, label, prediction);
		accumulate(byExpectation, label, prediction);
	}
	const byExpectation = [...groups]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([expectation, metrics]) => ({ expectation, ...metrics }));
	return { source: "synthetic", set: "optimisation", all, byExpectation };
}

const maximumSample = 24;
const maximumChoiceNumber = 10_000;
const maximumChoiceBytes = 8 * 1024 * 1024;
const maximumMetadataBytes = 128 * 1024;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

class CalibrationRefusal extends Error {}

function runId(value: unknown): string {
	if (typeof value !== "string" || !uuid.test(value)) throw new CalibrationRefusal("Select trial runs by UUID.");
	return value;
}

function identityDigest(value: unknown): string {
	if (typeof value !== "string" || !digestPattern.test(value))
		throw new CalibrationRefusal("The calibration join key is invalid.");
	return value;
}

function canonicalDirectory(path: string, privateMode = false): void {
	const status = lstatSync(path);
	if (!status.isDirectory() || realpathSync(path) !== path || (privateMode && (status.mode & 0o077) !== 0)) {
		throw new CalibrationRefusal("Use a regular calibration directory with no symbolic links.");
	}
}

function readEvidence(path: string, maxBytes: number): { value: unknown; digest: string } {
	if (realpathSync(path) !== path) throw new CalibrationRefusal("Calibration does not read through symbolic links.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > maxBytes) {
			throw new CalibrationRefusal("Use a bounded, private, regular calibration input file.");
		}
		const bytes = Buffer.alloc(stat.size + 1);
		let read = 0;
		while (read < bytes.length) {
			const count = readSync(fd, bytes, read, bytes.length - read, read);
			if (count === 0) break;
			read += count;
		}
		if (read !== stat.size) throw new CalibrationRefusal("A calibration input changed during the read.");
		const content = bytes.subarray(0, read);
		return { value: JSON.parse(content.toString("utf8")), digest: createHash("sha256").update(content).digest("hex") };
	} finally {
		closeSync(fd);
	}
}

interface TrialSource {
	id: string;
	path: string;
	digest: string;
	declarations: string[];
	expectations?: string[];
}

function openTrial(store: string, id: string): TrialSource {
	const path = join(store, "measurements", id);
	canonicalDirectory(path);
	const snapshot = readEvidence(join(path, "plan.json"), maximumMetadataBytes);
	const record = object(snapshot.value);
	if (record.instrument !== "trial" || record.id !== id)
		throw new CalibrationRefusal("Select a recorded synthetic trial run.");
	const plan = object(record.plan);
	if (plan.set !== "optimisation") throw new CalibrationRefusal("Calibration does not admit held-out trial choices.");
	canonicalDirectory(join(path, "choices"));
	return {
		id,
		path,
		digest: snapshot.digest,
		declarations: strings(plan.declarations, "declarations"),
		...(plan.expectations === undefined ? {} : { expectations: strings(plan.expectations, "expectations") }),
	};
}

interface SampleKey {
	run: string;
	number: number;
	digest: string;
}

interface ScannedChoice extends SampleKey {
	expectation: string;
	need: "act" | "abstain";
	use: boolean | null;
	pass: boolean | null;
}

function choiceNumbers(path: string): number[] {
	return readdirSync(join(path, "choices"))
		.flatMap((name) => {
			if (!/^[1-9]\d{0,4}\.json$/u.test(name)) return [];
			const number = Number.parseInt(name, 10);
			return number <= maximumChoiceNumber ? [number] : [];
		})
		.sort((a, b) => a - b);
}

function openChoice(trial: TrialSource, number: number) {
	if (!Number.isSafeInteger(number) || number < 1 || number > maximumChoiceNumber) {
		throw new CalibrationRefusal("The calibration choice number is invalid.");
	}
	const snapshot = readEvidence(join(trial.path, "choices", `${number}.json`), maximumChoiceBytes);
	const record = object(snapshot.value);
	const row = object(record.row);
	const expectation = evidenceId(row.expectation, "expectation");
	if (trial.expectations && !trial.expectations.includes(expectation))
		throw new CalibrationRefusal("A choice falls outside its recorded trial plan.");
	if (row.target !== "act" && row.target !== "abstain")
		throw new CalibrationRefusal("The trial choice has no target stratum.");
	return { record, row, expectation, need: row.target, run: trial.id, number, digest: snapshot.digest } as const;
}

function traceFrom(open: ReturnType<typeof openChoice>): Trace {
	// Take the exact decision evidence, not the generated history, observation row or provider metadata.
	const cue = object(open.record.cue);
	const choice = object(object(open.record.result).choice);
	if (typeof cue.text !== "string" || (cue.kind !== "user" && cue.kind !== "notice" && cue.kind !== "tool")) {
		throw new CalibrationRefusal("The trial choice has no usable decision cue.");
	}
	if (
		!Array.isArray(choice.calls) ||
		!Array.isArray(choice.results) ||
		typeof choice.text !== "string" ||
		typeof choice.complete !== "boolean"
	) {
		throw new CalibrationRefusal("The trial record has no usable observed choice.");
	}
	return {
		expectation: open.expectation,
		cue: projectCue(cue as unknown as Cue),
		choice: projectChoice(choice as unknown as Choice),
	};
}

function ranked<T>(buckets: Iterable<readonly T[]>, limit = Number.POSITIVE_INFINITY): T[] {
	const all = [...buckets];
	const output: T[] = [];
	for (let i = 0; output.length < limit; i++) {
		const before = output.length;
		for (const bucket of all) {
			const item = bucket[i];
			if (item !== undefined) output.push(item);
			if (output.length >= limit) return output;
		}
		if (output.length === before) break;
	}
	return output;
}

function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const bucket = map.get(key);
	if (bucket) bucket.push(value);
	else map.set(key, [value]);
}

function rankWithin(rows: ScannedChoice[]): ScannedChoice[] {
	const uses = [true, false, null] as const;
	return ranked(
		uses.map((use) => {
			const pair = [true, false, null].map((pass) => rows.filter((row) => row.use === use && row.pass === pass));
			return ranked(pair);
		}),
	);
}

function sampleTrials(trials: TrialSource[]): ScannedChoice[] {
	const strata = new Map<string, ScannedChoice[]>();
	for (const trial of trials)
		for (const number of choiceNumbers(trial.path)) {
			const { row, need, expectation, run, digest } = openChoice(trial, number);
			const use = typeof row.use === "boolean" ? row.use : null;
			const pass = typeof row.pass === "boolean" ? row.pass : null;
			addTo(strata, `${expectation}/${need}`, { need, expectation, run, number, digest, use, pass });
		}
	return ranked(
		[...strata].sort(([a], [b]) => a.localeCompare(b)).map(([, rows]) => rankWithin(rows)),
		maximumSample,
	);
}

function sameChoice(trial: TrialSource | undefined, target: SampleKey): Trace {
	if (!trial) throw new CalibrationRefusal("The calibration choice has no recorded source trial.");
	const open = openChoice(trial, target.number);
	if (open.digest !== target.digest)
		throw new CalibrationRefusal("The reviewed choice changed. Prepare a new label set.");
	return traceFrom(open);
}

function writePrivate(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

function prepareFiles(store: string, labelSet: string, runs: string[]) {
	const trials = runs.map((id) => openTrial(store, id));
	const sources = new Map(trials.map((trial) => [trial.id, trial]));
	const selected = sampleTrials(trials);
	if (!selected.length) throw new CalibrationRefusal("No numbered optimisation choices are available for review.");
	const prepared = prepare({
		source: "synthetic",
		set: "optimisation",
		cases: selected.map((target) => sameChoice(sources.get(target.run), target)),
	});
	const parent = join(store, "calibration");
	try {
		mkdirSync(parent, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	canonicalDirectory(parent, true);
	const directory = join(parent, labelSet);
	mkdirSync(directory, { mode: 0o700 });
	canonicalDirectory(directory, true);
	const packetPath = join(directory, "packet.json");
	writePrivate(join(directory, "key.json"), {
		source: "synthetic",
		set: "optimisation",
		trials: trials.map(({ id, digest }) => ({ id, digest })),
		cases: prepared.key.cases.map(({ reviewId }, i) => {
			const { run, number, digest } = selected[i];
			return { reviewId, run, number, digest };
		}),
	});
	writePrivate(packetPath, prepared.packet);
	return { labelSet, packetPath, cases: selected.length };
}

function list(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new CalibrationRefusal("Expected a JSON array for calibration.");
	return value;
}

function loadSources(store: string, data: unknown): Map<string, TrialSource> {
	const sources = new Map<string, TrialSource>();
	for (const value of list(data)) {
		const entry = object(value);
		const id = runId(entry.id);
		if (sources.has(id)) throw new CalibrationRefusal("A calibration trial is listed twice.");
		const trial = openTrial(store, id);
		if (trial.digest !== identityDigest(entry.digest))
			throw new CalibrationRefusal("The recorded trial plan changed. Prepare a new label set.");
		sources.set(id, trial);
	}
	return sources;
}

function declaredPaths(checkout: string, sources: Iterable<TrialSource>): string[] {
	const paths = new Set<string>();
	for (const { declarations: files } of sources)
		for (const file of files) {
			const path = resolve(checkout, file);
			const part = relative(checkout, path);
			if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`) || !part.endsWith(".eval.mts")) {
				throw new CalibrationRefusal("Use expectation declarations inside the trial checkout.");
			}
			if (!lstatSync(path).isFile() || realpathSync(path) !== path)
				throw new CalibrationRefusal("Use a regular expectation declaration, not a symbolic link.");
			paths.add(part);
		}
	return [...paths].sort();
}

function loadKey(raw: Record<string, unknown>, sources: Map<string, TrialSource>): CalibrationKey {
	const refs = list(raw.cases);
	if (refs.length === 0 || refs.length > maximumSample)
		throw new CalibrationRefusal("The calibration join key has an invalid sample size.");
	return {
		source: "synthetic",
		set: "optimisation",
		cases: refs.map((value) => {
			const row = object(value);
			const run = runId(row.run);
			if (typeof row.number !== "number") throw new CalibrationRefusal("The calibration choice number is invalid.");
			const choice = sameChoice(sources.get(run), {
				run,
				number: row.number,
				digest: identityDigest(row.digest),
			});
			return { ...choice, reviewId: runId(row.reviewId) };
		}),
	};
}

async function compareFiles(checkout: string, store: string, labelSet: string, labels: unknown) {
	if (typeof labels !== "string" || !isAbsolute(labels) || !labels.endsWith(".json")) {
		throw new CalibrationRefusal("Select the absolute path to your private JSON label file.");
	}
	const directory = join(store, "calibration", labelSet);
	canonicalDirectory(directory, true);
	const saved = object(readEvidence(join(directory, "key.json"), maximumMetadataBytes).value);
	if (saved.source !== "synthetic" || saved.set !== "optimisation")
		throw new CalibrationRefusal("Only synthetic optimisation labels are accepted.");
	const sources = loadSources(store, saved.trials);
	const key = loadKey(saved, sources);
	const references = list(readEvidence(resolve(labels), maximumMetadataBytes).value) as CalibrationLabel[];
	const loaded = await declarations(checkout, declaredPaths(checkout, sources.values()));
	return compare(
		loaded.map(({ e }) => e),
		key,
		references,
	);
}

/** CLI entry point: only the checkout's runner store supplies traces. Output never contains a review packet. */
export async function runCalibration(
	checkout: string,
	store: string,
	data: unknown,
): Promise<{ output: string; ok: boolean }> {
	try {
		const root = resolve(checkout);
		const evidence = resolve(store);
		if (evidence !== join(root, ".evals"))
			throw new CalibrationRefusal("Use the checkout's synthetic trial evidence store.");
		canonicalDirectory(evidence);
		const plan = object(data);
		const labelSet = evidenceId(plan.labelSet, "labelSet");
		if (plan.action === "prepare") {
			fields(plan, ["action", "runs", "labelSet"]);
			const runs = strings(plan.runs, "runs").map(runId).sort();
			return { output: JSON.stringify(prepareFiles(evidence, labelSet, runs), null, 2), ok: true };
		}
		if (plan.action === "compare") {
			fields(plan, ["action", "labelSet", "labels"]);
			return { output: JSON.stringify(await compareFiles(root, evidence, labelSet, plan.labels), null, 2), ok: true };
		}
		throw new CalibrationRefusal("Choose calibration action prepare or compare.");
	} catch (error) {
		return {
			output: JSON.stringify({
				error:
					error instanceof CalibrationRefusal
						? error.message
						: "Calibration refused the evidence, label set or label file.",
			}),
			ok: false,
		};
	}
}
