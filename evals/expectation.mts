export interface Call {
	id?: string;
	batch?: number;
	name: string;
	args: Record<string, unknown>;
}

/** Only information available before the subject's next decision. */
export interface Cue {
	kind: "user" | "notice" | "tool";
	text: string;
	task?: string;
	/** Omission means the source did not record availability. */
	tools?: string[];
}

/** One response window, ending before the next independent input. */
export interface Choice {
	calls: Call[];
	text: string;
	results: { callId?: string; name: string; text: string; error: boolean }[];
	complete: boolean;
}

export type Need = "act" | "abstain";
export type SetName = "optimisation" | "acceptance" | "confirmation";
export type Feature = { tool: string } | { section: string; sentence?: string } | { notice: string };

export interface Witness {
	cue: Cue;
	choice: Choice;
	need: Need | null;
	use: boolean;
	pass: boolean | null;
}

export interface Seed {
	/** A situation, not wording that tells the subject how to use the feature. */
	situation: string;
	control: string;
	/** Neutral peers or services staged in the world. */
	tools: string[];
	replies?: Record<string, { text: string; error?: boolean }[]>;
}

export interface Expectation {
	id: string;
	/** Candidate extension entrypoints relative to this declaration. */
	extensions: string[];
	/** If selected, observe a supported synthetic coordination choice in a disposable peer session. */
	peer?: string;
	feature: Feature[];
	seed: Seed;
	opportunity(cue: Readonly<Cue>): Need | null;
	expect(choice: Readonly<Choice>, cue: Readonly<Cue>): boolean;
	/** Null means this source does not show the outcome. */
	outcome?(choice: Readonly<Choice>, cue: Readonly<Cue>, need: Need): boolean | null;
	controls: { success: Witness; failure: Witness; alternative: Witness; noFeature: Witness };
	rareCritical?: boolean;
	category?: "workaround";
}

export interface Verdict {
	need: Need | null;
	use: boolean | null;
	pass: boolean | null;
}

export function score(e: Expectation, cue: Cue, choice: Choice): Verdict {
	const need = e.opportunity(cue);
	if (need === null || !choice.complete) return { need, use: null, pass: null };
	const use = e.expect(choice, cue);
	return { need, use, pass: e.outcome?.(choice, cue, need) ?? null };
}

function checkWitness(e: Expectation, label: string, c: Witness): void {
	const v = score(e, c.cue, c.choice);
	if (v.need !== c.need || v.use !== (c.need === null ? null : c.use) || v.pass !== c.pass) {
		throw new Error(`Control disagrees with predicate: ${e.id}/${label}`);
	}
}

export function defineExpectations(items: Expectation[]): Expectation[] {
	const ids = new Set<string>();
	for (const e of items) {
		if (!/^[a-z][a-z0-9-]{0,63}$/.test(e.id) || ids.has(e.id)) throw new Error("Invalid or repeated expectation ID");
		ids.add(e.id);
		for (const [label, c] of Object.entries(e.controls)) checkWitness(e, label, c);
		if (
			e.controls.success.need !== "act" ||
			e.controls.failure.need !== "act" ||
			e.controls.noFeature.need !== "abstain"
		) {
			throw new Error(`Missing action or abstention control: ${e.id}`);
		}
	}
	return items;
}
