import { arr, int, lit, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import type { MarkdownStore } from "./store.ts";

const MAX_LINES = 16_000;
const MAX_CELLS = 1_000_000;
const CONTEXT = 2;
const MAX_HUNKS = 32;
const MAX_ROWS = 120;
const MAX_LINE_UNITS = 240;
const MAX_TEXT_BYTES = 8_000;

const Ending = union([lit("LF"), lit("CRLF"), lit("CR"), lit("none")]);
const Row = obj({ mark: union([lit(" "), lit("-"), lit("+")]), text: str(), ending: Ending, clipped: opt(lit(true)) });
const Hunk = obj({ fromLine: int(), toLine: int(), lines: arr(Row) });
const Pin = obj({ revision: int(), digest: str() });
export const ComparisonSchema = obj({
	ok: lit(true),
	op: lit("compare"),
	documentId: str(),
	from: Pin,
	to: Pin,
	status: union([lit("same"), lit("changed"), lit("limited")]),
	limit: opt(union([lit("lines"), lit("work"), lit("output")])),
	hunks: arr(Hunk),
});
type Comparison = Static<typeof ComparisonSchema>;
type Line = Omit<Static<typeof Row>, "mark" | "clipped">;
type Change = { mark: Static<typeof Row>["mark"]; line: Line };

function splitEnding(value: string): Line {
	if (value.endsWith("\r\n")) return { text: value.slice(0, -2), ending: "CRLF" };
	if (value.endsWith("\n")) return { text: value.slice(0, -1), ending: "LF" };
	if (value.endsWith("\r")) return { text: value.slice(0, -1), ending: "CR" };
	return { text: value, ending: "none" };
}

/** Intern complete lines, including the line ending, so each alignment cell has a constant-time comparison. */
function lines(source: string, known: Map<string, Line>): Line[] | undefined {
	const result: Line[] = [];
	for (const [value] of source.matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu)) {
		if (result.length === MAX_LINES) return undefined;
		let line = known.get(value);
		if (!line) {
			line = splitEnding(value);
			known.set(value, line);
		}
		result.push(line);
	}
	return result;
}

function scoreTable(from: Line[], to: Line[]) {
	const width = to.length + 1;
	if ((from.length + 1) * width > MAX_CELLS) return undefined;
	const scores = new Uint32Array((from.length + 1) * width);
	const score = (i: number, j: number) => scores[i * width + j] ?? 0;
	for (let i = from.length - 1; i >= 0; i--) {
		for (let j = to.length - 1; j >= 0; j--) {
			scores[i * width + j] = from[i] === to[j] ? 1 + score(i + 1, j + 1) : Math.max(score(i + 1, j), score(i, j + 1));
		}
	}
	return score;
}

const shared = (line: Line): Change => ({ mark: " ", line });
function trace(from: Line[], to: Line[], score: NonNullable<ReturnType<typeof scoreTable>>, changes: Change[]) {
	let i = 0;
	let j = 0;
	while (true) {
		const a = from[i];
		const b = to[j];
		if (!a || !b) break;
		if (a === b) {
			changes.push(shared(a));
			i++;
			j++;
		} else if (score(i + 1, j) >= score(i, j + 1)) {
			changes.push({ mark: "-", line: a });
			i++;
		} else {
			changes.push({ mark: "+", line: b });
			j++;
		}
	}
	for (const line of from.slice(i)) changes.push({ mark: "-", line });
	for (const line of to.slice(j)) changes.push({ mark: "+", line });
}

/** Trim shared ends before allocating the longest-common-subsequence table for the changed middle. */
function align(from: Line[], to: Line[]): { start: number; changes: Change[] } | undefined {
	let start = 0;
	let end = 0;
	while (start < from.length && from[start] === to[start]) start++;
	while (end < Math.min(from.length, to.length) - start && from.at(-1 - end) === to.at(-1 - end)) end++;
	const middle = from.slice(start, from.length - end);
	const other = to.slice(start, to.length - end);
	const score = scoreTable(middle, other);
	if (!score) return undefined;
	const first = Math.max(0, start - CONTEXT);
	const changes = from.slice(first, start).map(shared);
	trace(middle, other, score, changes);
	const after = from.length - end;
	changes.push(...from.slice(after, after + Math.min(end, CONTEXT)).map(shared));
	return { start: first, changes };
}

function formatRow(row: Static<typeof Row>): string {
	const quoted = JSON.stringify(row.text).replace(
		/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
	return `${row.mark} ${quoted}${row.clipped ? " [excerpt]" : ""}${row.ending === "LF" ? "" : ` [${row.ending === "none" ? "no newline" : row.ending}]`}`;
}

function hunkRanges(changes: Change[]) {
	const ranges: { start: number; end: number }[] = [];
	for (const [i, step] of changes.entries()) {
		if (step.mark === " ") continue;
		const first = Math.max(0, i - CONTEXT);
		const end = Math.min(changes.length, i + CONTEXT + 1);
		const last = ranges.at(-1);
		if (last && first <= last.end) last.end = end;
		else ranges.push({ start: first, end });
	}
	return ranges;
}

function excerpt(row: Static<typeof Row>): Static<typeof Row> {
	if (row.text.length <= MAX_LINE_UNITS) return row;
	const last = row.text.charCodeAt(MAX_LINE_UNITS - 1);
	const cut = last >= 0xd800 && last <= 0xdbff ? MAX_LINE_UNITS - 1 : MAX_LINE_UNITS;
	return { ...row, text: row.text.slice(0, cut), clipped: true };
}

function listHunks({
	start,
	changes,
}: NonNullable<ReturnType<typeof align>>): Pick<Comparison, "hunks" | "limit" | "status"> {
	const hunks: Comparison["hunks"] = [];
	const limited = () => ({ status: "limited", limit: "output", hunks }) as const;
	let rows = 0;
	let bytes = 0;
	let clipped = false;
	let fromLine = start + 1;
	let toLine = start + 1;
	let cursor = 0;
	const advance = () => {
		const change = changes[cursor++];
		if (!change) throw new Error("Invalid source comparison range.");
		if (change.mark !== "+") fromLine++;
		if (change.mark !== "-") toLine++;
		return { mark: change.mark, ...change.line };
	};
	for (const range of hunkRanges(changes)) {
		if (hunks.length === MAX_HUNKS) return limited();
		// Only equal lines lie between the hunk ranges.
		const gap = range.start - cursor;
		fromLine += gap;
		toLine += gap;
		cursor = range.start;
		const hunk: Static<typeof Hunk> = { fromLine, toLine, lines: [] };
		while (cursor < range.end) {
			const row = excerpt(advance());
			const size = Buffer.byteLength(formatRow(row)) + 1;
			if (rows === MAX_ROWS || bytes + size > MAX_TEXT_BYTES) {
				if (hunk.lines.length) hunks.push(hunk);
				return limited();
			}
			clipped ||= row.clipped === true;
			hunk.lines.push(row);
			rows++;
			bytes += size;
		}
		hunks.push(hunk);
	}
	return clipped ? limited() : { status: "changed", hunks };
}

export async function compareRevisions(
	store: MarkdownStore,
	document: string,
	fromRevision: number,
	toRevision: number,
	signal?: AbortSignal,
): Promise<Comparison> {
	signal?.throwIfAborted();
	const from = await store.get(document, fromRevision);
	signal?.throwIfAborted();
	const to = fromRevision === toRevision ? from : await store.get(from.document.id, toRevision);
	signal?.throwIfAborted();
	const pin = ({ revision, digest }: typeof from.revision) => ({ revision, digest });
	const result = {
		ok: true,
		op: "compare",
		documentId: from.document.id,
		from: pin(from.revision),
		to: pin(to.revision),
	} as const;
	if (from.source === to.source) return { ...result, status: "same", hunks: [] };
	const known = new Map<string, Line>();
	const a = lines(from.source, known);
	const b = lines(to.source, known);
	if (!a || !b) return { ...result, status: "limited", limit: "lines", hunks: [] };
	const aligned = align(a, b);
	if (!aligned) return { ...result, status: "limited", limit: "work", hunks: [] };
	return { ...result, ...listHunks(aligned) };
}

export function comparisonText(result: Comparison): { header: string; source?: string } {
	const { documentId, from, to, status, limit, hunks } = result;
	const coverage =
		status === "same"
			? "Saved source bytes match."
			: status === "changed"
				? "Saved source bytes differ. All changed lines are listed."
				: `Saved source bytes differ. The ${limit === "lines" ? "input line" : limit === "work" ? "alignment work" : "hunk output"} limit made this comparison incomplete.`;
	return {
		header: `${documentId}: revision ${from.revision} (${from.digest}) to revision ${to.revision} (${to.digest}).\n${coverage} Source only; title, assets and rendering were not compared.`,
		...(hunks.length && {
			source: hunks
				.map((hunk) => [`@@ from ${hunk.fromLine} to ${hunk.toLine} @@`, ...hunk.lines.map(formatRow)].join("\n"))
				.join("\n"),
		}),
	};
}
