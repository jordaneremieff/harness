import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJson } from "./store.mts";

/** Publish a complete private file without replacing a concurrent writer's file. */
export function writeImmutableJson(path: string, value: unknown): boolean {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
	try {
		linkSync(temporary, path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		rmSync(temporary);
	}
}

export function readIfPresent<T>(path: string): T | undefined {
	try {
		return readJson<T>(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export interface Edit {
	id: string;
	rationale: string;
	prediction: string;
	baseline: string;
	candidate: string;
	/** Conditions of the prediction, such as instrument, set and model families. */
	scope: string;
}

export interface EditObservation {
	observed: string;
	scope: string;
	metrics?: readonly { name: string; baseline: number; candidate: number }[];
}

export interface EditRecord {
	edit: Edit & { recordedAt: string };
	observation?: EditObservation & { recordedAt: string };
}

const idPattern = /^[a-z][a-z0-9-]{0,79}$/;

function editDirectory(root: string, id: string): string {
	if (!idPattern.test(id)) throw new Error("Invalid edit ID");
	return join(root, "edits", id);
}

function checkText(values: readonly string[]): void {
	if (values.some((value) => typeof value !== "string" || value.trim() === "" || value.length > 4096)) {
		throw new Error("Edit ledger fields must contain non-empty, bounded text");
	}
}

export function recordEdit(root: string, { id, rationale, prediction, baseline, candidate, scope }: Edit): void {
	checkText([rationale, prediction, baseline, candidate, scope]);
	if (baseline === candidate) throw new Error("An edit comparison requires distinct candidate and baseline references");
	if (
		!writeImmutableJson(join(editDirectory(root, id), "edit.json"), {
			id,
			rationale,
			prediction,
			baseline,
			candidate,
			scope,
			recordedAt: new Date().toISOString(),
		})
	) {
		throw new Error("Edit already recorded");
	}
}

export function recordEditObservation(root: string, id: string, { observed, scope, metrics }: EditObservation): void {
	checkText([observed, scope]);
	const names = new Set<string>();
	const measures = metrics?.map(({ name, baseline, candidate }) => {
		checkText([name]);
		if (names.has(name) || !Number.isFinite(baseline) || !Number.isFinite(candidate)) {
			throw new Error("Edit metrics require unique names and finite values");
		}
		names.add(name);
		return { name, baseline, candidate };
	});
	const directory = editDirectory(root, id);
	const edit = readIfPresent<EditRecord["edit"]>(join(directory, "edit.json"));
	if (edit?.id !== id) throw new Error("Record the edit prediction before its observation");
	if (
		!writeImmutableJson(join(directory, "observation.json"), {
			observed,
			scope,
			metrics: measures,
			recordedAt: new Date().toISOString(),
		})
	) {
		throw new Error("Edit observation already recorded");
	}
}

export function readEdits(root: string): EditRecord[] {
	let ids: string[];
	try {
		ids = readdirSync(join(root, "edits"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return ids.sort().flatMap((id) => {
		const directory = editDirectory(root, id);
		const edit = readIfPresent<EditRecord["edit"]>(join(directory, "edit.json"));
		if (!edit) return []; // A concurrent writer has not published the edit yet.
		if (edit.id !== id) throw new Error("Edit record does not match its ID");
		const observation = readIfPresent<EditObservation & { recordedAt: string }>(join(directory, "observation.json"));
		return [{ edit, observation }];
	});
}
