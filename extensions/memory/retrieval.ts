// Bounded, read-only lexical retrieval over a supplied memory corpus.
// Search pages rescan current sources; source pages bind continuations to a digest.

import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	type Dirent,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { assertKnownArgumentKeys } from "./argument-keys.ts";
import { credentialFamily, redactCredentials } from "./credentials.ts";
import type { Account, Episode, SourceSet } from "./episode.ts";
import { qualificationFile, readQualifications } from "./episodes.ts";
import { findMarkdownHeading, markdownHeadings } from "./headings.ts";
import { historyDirectory, revisionIdentity } from "./history.ts";
import { type Freshness, sourceFreshness } from "./lifecycle.ts";
import {
	accountIdentity,
	addressableSlug,
	type Lifecycle,
	type LinkedSubject,
	MAX_SLUG_CHARS,
	SLUG,
	SLUG_PATTERN,
	sourceLifecycle,
	verifiedReplacement,
} from "./note-identity.ts";
import { scanStaleReferences } from "./references.ts";
import { memorySourceCache, type ParsedMemoryHeader } from "./source-cache.ts";

const INVENTORY_CAP = 16384;
const WINDOW_NOTE_CAP = 4096;
const WINDOW_SOURCE_BYTES = 32 * 1024 * 1024;
const BROWSE_PAGE_CAP = 512;
const INDEX_READ_BYTES = 8 * 1024;
const SOURCE_READ_BYTES = 64 * 1024;
const DEFAULT_PAGE_SIZE = 5;
const MAX_PAGE_SIZE = 25;
const MAX_QUERY_TERMS = 16;
const PAGE_CODEPOINTS = 12000;
const MATCH_EXCERPT_POINTS = 480;
const MATCH_CONTEXT_POINTS = 120;
const MAX_RESULT_BYTES = 48 * 1024;
const MAX_REPLACED_MATCHES = 8;
const MAX_REPLACED_MATCH_BYTES = 2 * 1024;
const MAX_QUERY_CHARS = 200;
const MAX_ROOT_CHARS = 1024;
const MAX_ERROR_CHARS = 500;
const MAX_ISSUES = 20;
const MAX_ISSUE_CHARS = 240;
const MAX_TITLE_CHARS = 160;
const MAX_CUE_CHARS = 240;
const OFFSET_LIMIT = 1_000_000_000;
const CURSOR_LIMIT = 1024;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const NOTE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type TitleSource = "frontmatter" | "heading" | "filename";

type SourceMatch = {
	offset: number;
	endOffset: number;
	excerptOffset: number;
	excerptEndOffset: number;
	excerpt: string;
};

type Field = "slug" | "title" | "tags" | "frontmatter" | "body";
const FIELD_WEIGHT: Record<Field, number> = { slug: 2, title: 3, tags: 2, frontmatter: 1, body: 1 };
type Term = { text: string; kind: "word" | "compound" | "phrase"; keys: string[] };
type Query = { terms: Term[]; ignored: string[] };
type Occurrence = { term: number; field: Field; offset: number; endOffset: number };
type Analysis = { text: string; hits: Occurrence[]; counts: Map<Field, number>[]; length: number };
type SearchHit = { digest: string; analysis: Analysis };

type NoteCue = {
	lifecycle: Lifecycle;
	header: ParsedMemoryHeader;
	slug: string;
	file: string;
	title: string;
	titleSource: TitleSource;
	cuesClipped: boolean;
	metadataIssue?: string;
	size: number;
	sourceEvidence?: string;
	analysis?: Analysis;
	search?: SearchHit;
	formulations?: NoteCue[];
};

type ReplacedMatch = { slug: string; title: string };
type ReplacementGroup = { listed: ReplacedMatch[]; omitted: number; bytes: number };
type ResultRow = { note: NoteCue; match?: NoteCue; group?: ReplacementGroup };

type Issue = { code: string; message: string };

type Scan = {
	notes: NoteCue[];
	issues: Issue[];
	issueCount: number;
	visited: number;
	complete: boolean;
	unavailable: number;
	inventory: Inventory;
	candidates: number;
	start: number;
	end: number;
	sourceBytes: number;
	evidence: string;
};

type Inventory = { entries: Dirent[]; digest: string; visited: number };
type Cursor = { request: string; inventory: string; start: number; page: number; evidence: string | null };
type Meter = { sourceBytes: number };

type OpenResult = { ok: true; fd: number; size: number } | { ok: false; reason: string };
type IndexWindow = { ok: true; text: string; truncated: boolean; size: number } | { ok: false; reason: string };
type SourceFailure = { ok: false; reason: string; oversized?: boolean };
type SourceResult = { ok: true; buffer: Buffer } | SourceFailure;
type DiscoveryResult = { ok: true; note: NoteCue } | SourceFailure;
type PageSlice = { content: string; nextOffset: number; contentCodePoints: number; hasMore: boolean };

export type SearchOptions = {
	query?: string | string[];
	cursor?: string;
	limit?: number;
	includeRetired?: boolean;
	detail?: boolean;
};
export type ReadOptions = { slug: string; offset?: number; digest?: string; revision?: string };
type HistoryOptions = { slug: string; cursor?: string; limit?: number };

export class MemoryRetrievalError extends Error {
	readonly code: "input" | "corpus" | "changed" | "aborted";
	constructor(message: string, code: "input" | "corpus" | "changed" | "aborted") {
		super(bounded(redactCredentials(message), MAX_ERROR_CHARS));
		this.name = "MemoryRetrievalError";
		this.code = code;
	}
}

class UsageError extends MemoryRetrievalError {
	constructor(message: string) {
		super(message, "input");
	}
}

class CorpusError extends MemoryRetrievalError {
	constructor(message: string) {
		super(message, "corpus");
	}
}

class InventoryLimitError extends CorpusError {}

class DigestError extends MemoryRetrievalError {
	constructor(message: string) {
		super(message, "changed");
	}
}

function checkAbort(signal?: AbortSignal): void {
	if (signal?.aborted) throw new MemoryRetrievalError("Memory retrieval cancelled", "aborted");
}

function bounded(text: string, max: number): string {
	const safe = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
	if (safe.length <= max) return safe;
	let end = max - 1;
	const last = safe.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return `${safe.slice(0, end)}\u2026`;
}

function boundedInt(name: string, value: number, min: number, max: number): number {
	if (!Number.isSafeInteger(value) || value < 0) throw new UsageError(`${name} must be a non-negative integer`);
	if (value < min || value > max) throw new UsageError(`${name} must be between ${min} and ${max}`);
	return value;
}

function normalizeQuery(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) throw new UsageError("Blank query refused; omit query to browse");
	if (trimmed.length > MAX_QUERY_CHARS) {
		throw new UsageError(
			`query is ${trimmed.length} characters; maximum is ${MAX_QUERY_CHARS}. Shorten to a keyword formulation, not a pasted question`,
		);
	}
	return trimmed;
}

function normalizeSlug(slug: string): string {
	if (slug === "README") return slug;
	if (/\.md$/i.test(slug)) throw new UsageError(`use the note slug without the .md extension: ${slug}`);
	if (!SLUG_PATTERN.test(slug) || slug.length > MAX_SLUG_CHARS) throw new UsageError(`invalid note slug: ${slug}`);
	return slug;
}

function normalizeDigest(value: string): string {
	if (!DIGEST_PATTERN.test(value)) throw new UsageError("digest must be a 64-character lowercase SHA-256 hex value");
	return value;
}

function noteFileForSlug(slug: string): string {
	return slug === "README" ? "README.md" : `${slug}.md`;
}

function valueAfterKey(line: string): string {
	const colon = line.indexOf(":");
	return colon < 0 ? "" : line.slice(colon + 1).trim();
}

function findHeading(text: string): string | undefined {
	return findMarkdownHeading(text)?.title || undefined;
}

function buildNoteCue(
	root: string,
	file: string,
	slug: string,
	text: string,
	truncated: boolean,
	size: number,
): NoteCue {
	const header = memorySourceCache.read(root, file, { text, truncated });
	const titleLine = header.lines.get("title");
	const titleValue = titleLine === undefined ? undefined : valueAfterKey(titleLine) || undefined;
	const heading = titleValue === undefined ? findHeading(text.slice(header.bodyStart)) : undefined;
	const title = titleValue ?? heading ?? slug;
	let cuesClipped = title.length > MAX_TITLE_CHARS;
	for (const line of header.lines.values()) {
		if (line.length > MAX_CUE_CHARS) cuesClipped = true;
	}
	const problems = header.issue === undefined ? [] : [header.issue];
	if (cuesClipped) problems.push("cue text clipped");
	const note: NoteCue = {
		lifecycle: sourceLifecycle(header, slug),
		header,
		slug,
		file,
		title,
		titleSource: titleValue !== undefined ? "frontmatter" : heading !== undefined ? "heading" : "filename",
		cuesClipped,
		size,
	};
	if (problems.length > 0) note.metadataIssue = bounded(problems.join("; "), MAX_ISSUE_CHARS);
	return note;
}

function toOutputNote(note: NoteCue): Record<string, unknown> {
	const output: Record<string, unknown> = {
		slug: note.slug,
		title: bounded(note.title, MAX_TITLE_CHARS),
		lifecycle: note.lifecycle,
		freshness: sourceFreshness(note.header.parsed, note.header.header),
	};
	for (const [key, line] of note.header.lines) {
		if (key !== "title") output[key] = bounded(valueAfterKey(line), MAX_CUE_CHARS);
	}
	if (note.metadataIssue !== undefined) output.cueProblem = note.metadataIssue;
	return output;
}

function materialFreshness(freshness: Freshness): Partial<Freshness> | undefined {
	const material: Partial<Freshness> = {};
	if (freshness.deadline === "due")
		Object.assign(material, {
			deadline: freshness.deadline,
			reviewAfter: freshness.reviewAfter,
			evaluatedOn: freshness.evaluatedOn,
		});
	if (freshness.concern) material.concern = freshness.concern;
	if (freshness.retirement) material.retirement = freshness.retirement;
	if (freshness.problems.length) material.problems = freshness.problems;
	return Object.keys(material).length ? material : undefined;
}

function compactNoteOutput(note: Record<string, unknown>, browse: boolean): Record<string, unknown> {
	const compact: Record<string, unknown> = { slug: note.slug, title: note.title, lifecycle: note.lifecycle };
	const keys = browse ? ["tags", "supersedes", "cueProblem"] : ["cueProblem", "digest", "rank", "sourceMatch"];
	for (const key of keys) if (Object.hasOwn(note, key)) compact[key] = note[key];
	const freshness = materialFreshness(note.freshness as Freshness);
	if (freshness) compact.freshness = freshness;
	return compact;
}

const STOP_WORDS = new Set(
	"a an the and or but if of at by for with to from in on is are was were be been being have has had do does did i me my we our you your he his she her it its they their this that these those as not no so than too very will would should could can may must s t d ll re ve".split(
		" ",
	),
);

type Token = { key: string; start: number; end: number };
function tokens(text: string): Token[] {
	return Array.from(text.matchAll(/[\p{L}\p{N}\p{M}]+/gu), (match) => ({
		key: match[0].toLowerCase(),
		start: match.index,
		end: match.index + match[0].length,
	}));
}

function unquotedTerms(piece: string, ignored: Set<string>): Term[] {
	const words = tokens(piece);
	const terms: Term[] = [];
	for (let i = 0; i < words.length; i += 1) {
		const first = i;
		while (i + 1 < words.length && /^[-_./]+$/.test(piece.slice(words[i].end, words[i + 1].start))) i += 1;
		const raw = piece.slice(words[first].start, words[i].end).toLowerCase();
		if (first === i && STOP_WORDS.has(raw)) {
			ignored.add(raw);
			continue;
		}
		terms.push({
			text: raw,
			kind: first === i ? "word" : "compound",
			keys: words.slice(first, i + 1).map((word) => word.key),
		});
	}
	return terms;
}

function parseQuery(text: string): Query {
	const pieces = text.split('"');
	if (pieces.length % 2 === 0) throw new UsageError("query has an unclosed double quote");
	const terms: Term[] = [];
	const ignored = new Set<string>();
	const seen = new Set<string>();
	const add = (term: Term) => {
		const identity = `${term.kind}:${term.kind === "phrase" ? term.text.toLowerCase() : term.keys.join(" ")}`;
		if (!seen.has(identity)) {
			terms.push(term);
			seen.add(identity);
		}
	};
	for (let part = 0; part < pieces.length; part += 1) {
		const piece = pieces[part];
		if (part % 2 === 1) {
			const phrase = piece.trim().replace(/\s+/gu, " ");
			if (!phrase) throw new UsageError("query contains an empty quoted phrase");
			add({ text: phrase, kind: "phrase", keys: [] });
			continue;
		}
		for (const term of unquotedTerms(piece, ignored)) add(term);
	}
	if (terms.length === 0) throw new UsageError("query has no searchable terms; quote exact text or use content words");
	if (terms.length > MAX_QUERY_TERMS)
		throw new UsageError(
			`query exceeds ${MAX_QUERY_TERMS} distinct terms. Shorten to a keyword formulation; pass alternatives as separate queries`,
		);
	return { terms, ignored: [...ignored] };
}

function pointOffsets(text: string): number[] {
	const offsets: number[] = [];
	let units = 0;
	let points = 0;
	for (const point of text) {
		for (let i = 0; i < point.length; i += 1) offsets[units++] = points;
		points += 1;
	}
	offsets[units] = points;
	return offsets;
}

type Region = { start: number; end: number; field: Field };
type ValueField = "title" | "tags" | "supersedes" | "superseded_by";
type SearchValue = { text: string; field: Field; start?: number };

function declaredValue(header: ParsedMemoryHeader, key: ValueField): unknown {
	return header.metadata === "ok" && header.parsed && Object.hasOwn(header.parsed, key)
		? header.parsed[key]
		: undefined;
}

function rawHeaderField(line: string, header: ParsedMemoryHeader): Field {
	if (header.metadata === "ok") {
		if (line.startsWith("title:")) return "title";
		if (line.startsWith("tags:")) return "tags";
	}
	return "frontmatter";
}

function sourceRegions(text: string, note: NoteCue): Region[] {
	const { bodyStart } = note.header;
	const headings = new Set(Array.from(markdownHeadings(text.slice(bodyStart)), (heading) => bodyStart + heading.start));
	return Array.from(text.matchAll(/[^\r\n]+/g), (line) => ({
		start: line.index,
		end: line.index + line[0].length,
		field: line.index < bodyStart ? rawHeaderField(line[0], note.header) : headings.has(line.index) ? "title" : "body",
	}));
}

function linkValue(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_SLUG_CHARS && SLUG.test(value) && value !== "readme";
}

function parsedSearchValues(header: ParsedMemoryHeader, key: ValueField): string[] | undefined {
	const value = declaredValue(header, key);
	switch (key) {
		case "title":
			return typeof value === "string" ? [value] : undefined;
		case "tags":
			if (typeof value === "string") return [value];
			return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
		case "supersedes":
			return Array.isArray(value) && value.every(linkValue) ? value : undefined;
		case "superseded_by":
			return linkValue(value) ? [value] : undefined;
	}
}

function literalValueAt(line: string, at: number, value: string): { start: number; end: number } | undefined {
	const quote = line[at] === '"' || line[at] === "'" ? line[at] : undefined;
	const start = quote === undefined ? at : at + 1;
	const end = start + value.length;
	if (!line.startsWith(value, start)) return undefined;
	if (quote !== undefined && line[end] !== quote) return undefined;
	return { start, end: quote === undefined ? end : end + 1 };
}

function literalValueStarts(line: string, values: string[], sequence: boolean): number[] {
	// The parser decides what matched. Offsets are evidence only when the whole value has an exact raw spelling.
	const starts: number[] = [];
	let at = line.indexOf(":") + 1;
	const space = () => {
		while (line[at] === " " || line[at] === "\t") at++;
	};
	const take = (char: string) => {
		if (line[at] !== char) return false;
		at++;
		return true;
	};
	space();
	if (sequence && !take("[")) return [];
	for (const [index, value] of values.entries()) {
		if (index > 0 && !take(",")) return [];
		space();
		const literal = literalValueAt(line, at, value);
		if (!literal) return [];
		starts.push(literal.start);
		at = literal.end;
		space();
	}
	if (sequence && !take("]")) return [];
	return /^\s*(?:#.*)?$/.test(line.slice(at)) ? starts : [];
}

function searchValues(header: ParsedMemoryHeader): SearchValue[] {
	const values: SearchValue[] = [];
	for (const [key, field] of [
		["title", "title"],
		["tags", "tags"],
		["supersedes", "frontmatter"],
		["superseded_by", "frontmatter"],
	] as const) {
		const parsed = parsedSearchValues(header, key);
		if (!parsed) continue;
		// A block sequence can supply parsed subject terms without a single-line cue to locate them.
		const line = header.unusable.has(key) ? undefined : header.lines.get(key);
		const lineStart = line === undefined ? 0 : header.header.indexOf(`\n${line}`) + 1;
		const starts = line === undefined ? [] : literalValueStarts(line, parsed, Array.isArray(header.parsed?.[key]));
		for (const [index, text] of parsed.entries()) {
			const start = lineStart !== 0 && starts[index] !== undefined ? lineStart + starts[index] : undefined;
			values.push({ text, field, start });
		}
	}
	return values;
}

function termEnd(input: string, words: Token[], start: number, term: Term): number | undefined {
	if (term.kind === "phrase" || term.keys[0] !== words[start].key) return undefined;
	const last = words[start + term.keys.length - 1];
	if (last === undefined) return undefined;
	for (let part = 1; part < term.keys.length; part += 1) {
		if (words[start + part].key !== term.keys[part]) return undefined;
		if (!/^[\s_./-]+$/u.test(input.slice(words[start + part - 1].end, words[start + part].start))) return undefined;
	}
	return last.end;
}

function foldedRanges(text: string): { starts: number[]; ends: number[]; units: number[] } {
	const starts: number[] = [];
	const ends: number[] = [];
	const units: number[] = [];
	let unitOffset = 0;
	let index = 0;
	for (const point of text) {
		for (let unit = 0; unit < point.toLowerCase().length; unit += 1) {
			starts.push(index);
			ends.push(index + 1);
			units.push(unitOffset);
		}
		index += 1;
		unitOffset += point.length;
	}
	return { starts, ends, units };
}

function analyze(text: string, note: NoteCue, query: Query, signal?: AbortSignal): Analysis {
	checkAbort(signal);
	const counts = query.terms.map(() => new Map<Field, number>());
	const hits: Occurrence[] = [];
	const positions = pointOffsets(text);
	const regions = sourceRegions(text, note);
	let regionIndex = 0;
	const fieldAt = (start: number): Field => {
		while (regionIndex + 1 < regions.length && regions[regionIndex].end <= start) regionIndex += 1;
		return regions[regionIndex]?.field ?? "body";
	};
	const add = (term: number, field: Field, offset?: number, endOffset?: number) => {
		counts[term].set(field, (counts[term].get(field) ?? 0) + 1);
		if (offset !== undefined && endOffset !== undefined) hits.push({ term, field, offset, endOffset });
	};
	const matchWords = (input: string, base: number | undefined, valueField?: Field): number => {
		const words = tokens(input);
		for (const [index, word] of words.entries()) {
			checkAbort(signal);
			const field = valueField ?? fieldAt((base ?? 0) + word.start);
			query.terms.forEach((term, termIndex) => {
				const end = termEnd(input, words, index, term);
				if (end === undefined) return;
				if (base === undefined) add(termIndex, field);
				else add(termIndex, field, positions[base + word.start], positions[base + end]);
			});
		}
		return words.length;
	};
	const { bodyStart } = note.header;
	// Keep the original document-length normalisation; raw header tokens supply no unquoted hits.
	const length = matchWords(text.slice(bodyStart), bodyStart) + tokens(note.header.header).length;
	for (const value of searchValues(note.header)) matchWords(value.text, value.start, value.field);
	matchWords(note.slug, undefined, "slug");
	const folded = query.terms.some((term) => term.kind === "phrase") ? foldedRanges(text) : null;
	query.terms.forEach((term, index) => {
		if (term.kind !== "phrase" || folded === null) return;
		const pattern = term.text
			.toLowerCase()
			.split(" ")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join("\\s+");
		if (new RegExp(pattern).test(note.slug.toLowerCase())) add(index, "slug");
		regionIndex = 0;
		for (const match of text.toLowerCase().matchAll(new RegExp(pattern, "g"))) {
			checkAbort(signal);
			const offset = folded.starts[match.index];
			const endOffset = folded.ends[match.index + match[0].length - 1];
			add(index, fieldAt(folded.units[match.index]), offset, endOffset);
		}
	});
	hits.sort((a, b) => a.offset - b.offset || a.endOffset - b.endOffset || a.term - b.term);
	return { text, hits, counts, length };
}

function rankNotes(notes: NoteCue[], query: Query): { notes: NoteCue[]; idf: number[]; df: number[] } {
	const df = query.terms.map((_, index) => notes.filter((note) => (note.analysis?.counts[index].size ?? 0) > 0).length);
	const idf = df.map((count) => Math.log(1 + (notes.length - count + 0.5) / (count + 0.5)));
	const average = notes.reduce((sum, note) => sum + (note.analysis?.length ?? 0), 0) / Math.max(1, notes.length);
	const score = (note: NoteCue): number => {
		const analysis = note.analysis;
		if (analysis === undefined) return 0;
		return analysis.counts.reduce((sum, fields, index) => {
			let frequency = 0;
			for (const [field, count] of fields) {
				const normalization = field === "body" ? 0.25 + (0.75 * analysis.length) / Math.max(1, average) : 1;
				frequency += (count * FIELD_WEIGHT[field]) / normalization;
			}
			return sum + (idf[index] * frequency * 2.2) / (frequency + 1.2);
		}, 0);
	};
	const scored = notes.filter((note) => note.search !== undefined).map((note) => ({ note, score: score(note) }));
	scored.sort((a, b) => b.score - a.score || (a.note.slug < b.note.slug ? -1 : a.note.slug > b.note.slug ? 1 : 0));
	return { notes: scored.map(({ note }) => note), idf, df };
}

function passageSpan(hits: Occurrence[], idf: number[]): { offset: number; endOffset: number } {
	// Sweep by end, not start: a phrase can enclose a later, shorter word hit.
	const endings = hits
		.map((hit, index) => ({ hit, index }))
		.sort((a, b) => a.hit.endOffset - b.hit.endOffset || a.index - b.index);
	const active = new Set<number>();
	const counts = new Map<number, number>();
	let weight = 0;
	let bestWeight = -1;
	let bestEnd = hits[0].endOffset;
	let left = 0;
	const change = (term: number, delta: number) => {
		const before = counts.get(term) ?? 0;
		const after = before + delta;
		if (before === 0) weight += idf[term];
		if (after === 0) weight -= idf[term];
		counts.set(term, after);
	};
	for (const { hit, index } of endings) {
		const start = hit.endOffset - MATCH_EXCERPT_POINTS;
		while (left < hits.length && hits[left].offset < start) {
			if (active.delete(left)) change(hits[left].term, -1);
			left += 1;
		}
		if (hit.offset < start) continue;
		active.add(index);
		change(hit.term, 1);
		if (weight > bestWeight + 1e-10) {
			bestWeight = weight;
			bestEnd = hit.endOffset;
		}
	}
	const contained = hits.filter((hit) => hit.offset >= bestEnd - MATCH_EXCERPT_POINTS && hit.endOffset <= bestEnd);
	if (contained.length === 0) return { offset: hits[0].offset, endOffset: hits[0].offset + MATCH_EXCERPT_POINTS };
	return { offset: contained[0].offset, endOffset: bestEnd };
}

function bestPassage(analysis: Analysis, idf: number[], minOffset = 0): SourceMatch | null {
	if (analysis.hits.length === 0) return null;
	const { offset, endOffset } = passageSpan(analysis.hits, idf);
	const excerptOffset = Math.max(minOffset, offset - MATCH_CONTEXT_POINTS, endOffset - MATCH_EXCERPT_POINTS);
	const slice = sliceByCodePoints(analysis.text, excerptOffset, MATCH_EXCERPT_POINTS);
	return { offset, endOffset, excerptOffset, excerptEndOffset: slice.nextOffset, excerpt: slice.content };
}

function passageCandidate(analysis: Analysis, note: NoteCue): { analysis: Analysis; bodyStart: number; body: boolean } {
	const bodyStart = codePointCount(analysis.text.slice(0, note.header.bodyStart));
	const bodyHits = analysis.hits.filter((hit) => hit.offset >= bodyStart);
	return {
		analysis: bodyHits.length ? { ...analysis, hits: bodyHits } : analysis,
		bodyStart,
		body: bodyHits.length > 0,
	};
}

function toSearchOutput(
	note: NoteCue,
	query: Query,
	idf: number[],
	rank: number,
	detail: boolean,
	signal?: AbortSignal,
): Record<string, unknown> {
	const output = toOutputNote(note);
	const search = note.search;
	if (search === undefined) return output;
	const candidate = passageCandidate(analyze(search.analysis.text, note, query, signal), note);
	const evidence = {
		...output,
		digest: search.digest,
		rank,
		sourceMatch: bestPassage(candidate.analysis, idf, candidate.body ? candidate.bodyStart : 0),
	};
	if (!detail) return compactNoteOutput(evidence, false);
	return {
		...evidence,
		matched: query.terms.flatMap((term, index) =>
			search.analysis.counts[index].size === 0
				? []
				: [
						{
							term: term.text,
							fields: [...search.analysis.counts[index].keys()],
						},
					],
		),
		missing: query.terms.filter((_, index) => search.analysis.counts[index].size === 0).map((term) => term.text),
	};
}

function readBrowseNote(
	root: string,
	path: string,
	file: string,
	slug: string,
	signal?: AbortSignal,
	meter?: Meter,
): DiscoveryResult {
	const window = readIndexWindow(path, signal, meter);
	if (!window.ok) return window;
	return {
		ok: true,
		note: {
			...buildNoteCue(root, file, slug, window.text, window.truncated, window.size),
			sourceEvidence: sha256(Buffer.from(window.text)),
		},
	};
}

function readSearchNote(
	root: string,
	path: string,
	file: string,
	slug: string,
	queries: Query[],
	signal?: AbortSignal,
	meter?: Meter,
): DiscoveryResult {
	const source = readNoteSource(path, signal, meter);
	if (!source.ok) return source;
	const text = decodeUtf8(source.buffer);
	if (text === undefined) return { ok: false, reason: `note is not valid UTF-8: ${file}` };
	const cue = buildNoteCue(root, file, slug, text, false, source.buffer.length);
	const title = parsedSearchValues(cue.header, "title")?.[0]?.trim();
	const heading = title ? undefined : findHeading(text.slice(cue.header.bodyStart));
	cue.title = title || heading || slug;
	cue.titleSource = title ? "frontmatter" : heading ? "heading" : "filename";
	const digest = sha256(source.buffer);
	cue.sourceEvidence = digest;
	const formulations = queries.map((query) => {
		checkAbort(signal);
		const note = { ...cue };
		const analysis = analyze(text, note, query, signal);
		// Retain text and counts for ranking; recompute passages only for the page.
		analysis.hits = [];
		note.analysis = analysis;
		if (
			query.terms.every((term, index) => term.kind !== "phrase" || analysis.counts[index].size > 0) &&
			analysis.counts.some((counts) => counts.size > 0)
		)
			note.search = { digest, analysis };
		return note;
	});
	return { ok: true, note: { ...formulations[0], formulations } };
}

function utf8SequenceLength(lead: number): number {
	if (lead < 0x80) return 1;
	if ((lead & 0xe0) === 0xc0) return 2;
	if ((lead & 0xf0) === 0xe0) return 3;
	if ((lead & 0xf8) === 0xf0) return 4;
	return 1;
}

function trimUtf8(buffer: Buffer, truncated: boolean): Buffer {
	if (!truncated || buffer.length === 0) return buffer;
	let index = buffer.length - 1;
	while (index >= 0 && (buffer[index] & 0xc0) === 0x80) index -= 1;
	if (index < 0) return buffer;
	const end = index + utf8SequenceLength(buffer[index]) <= buffer.length ? buffer.length : index;
	return buffer.subarray(0, end);
}

function openRegular(path: string, opener: (path: string, flags: number) => number = openSync): OpenResult {
	let fd: number;
	try {
		fd = opener(path, NOTE_OPEN_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ELOOP") return { ok: false, reason: `refused symbolic link note: ${basename(path)}` };
		if (code === "ENOENT")
			return {
				ok: false,
				reason: `note not found: ${basename(path)}. Use memory_search to find the current slug; read it from offset 0 with its current digest`,
			};
		return { ok: false, reason: `note is not readable: ${basename(path)}` };
	}
	let info: Stats;
	try {
		info = fstatSync(fd);
	} catch {
		closeSync(fd);
		return { ok: false, reason: `note is not readable: ${basename(path)}` };
	}
	if (!info.isFile()) {
		closeSync(fd);
		return { ok: false, reason: `refused nonregular note: ${basename(path)}` };
	}
	return { ok: true, fd, size: info.size };
}

function readDescriptor(fd: number, maxBytes: number, signal?: AbortSignal, meter?: Meter): Buffer {
	const buffer = Buffer.allocUnsafe(maxBytes);
	let total = 0;
	while (total < maxBytes) {
		checkAbort(signal);
		const bytesRead = readSync(fd, buffer, total, maxBytes - total, total);
		if (bytesRead <= 0) break;
		total += bytesRead;
		if (meter) meter.sourceBytes += bytesRead;
	}
	return buffer.subarray(0, total);
}

function decodeUtf8(buffer: Buffer): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
	} catch {
		return undefined;
	}
}

function readIndexWindow(path: string, signal?: AbortSignal, meter?: Meter): IndexWindow {
	const opened = openRegular(path);
	if (!opened.ok) return opened;
	try {
		const bytes = readDescriptor(opened.fd, INDEX_READ_BYTES, signal, meter);
		const text = decodeUtf8(trimUtf8(bytes, opened.size > INDEX_READ_BYTES));
		if (text === undefined) return { ok: false, reason: `note is not valid UTF-8: ${basename(path)}` };
		return { ok: true, text, truncated: opened.size > INDEX_READ_BYTES, size: opened.size };
	} finally {
		closeSync(opened.fd);
	}
}

function readNoteSource(path: string, signal?: AbortSignal, meter?: Meter, singleLink = false): SourceResult {
	const opened = openRegular(path);
	if (!opened.ok) return opened;
	try {
		if (singleLink && fstatSync(opened.fd).nlink !== 1) return { ok: false, reason: "Refused multiply linked account" };
		const buffer = readDescriptor(opened.fd, SOURCE_READ_BYTES + 1, signal, meter);
		if (buffer.length > SOURCE_READ_BYTES) {
			return {
				ok: false,
				oversized: true,
				reason: `note exceeds the ${SOURCE_READ_BYTES}-byte source limit: ${basename(path)}`,
			};
		}
		return { ok: true, buffer };
	} finally {
		closeSync(opened.fd);
	}
}

function requireReadme(root: string): void {
	const opened = openRegular(join(root, "README.md"));
	if (!opened.ok)
		throw new CorpusError(`Memory unavailable: README.md corpus contract is not readable (${opened.reason})`);
	closeSync(opened.fd);
}

function pushIssue(scan: Scan, code: string, message: string): void {
	scan.issueCount += 1;
	if (scan.issues.length < MAX_ISSUES) scan.issues.push({ code, message: bounded(message, MAX_ISSUE_CHARS) });
}

function unavailableNote(scan: Scan, code: string, message: string): void {
	scan.unavailable += 1;
	pushIssue(scan, code, message);
}

function reportCueIssues(scan: Scan, cue: NoteCue): void {
	if (cue.size > SOURCE_READ_BYTES) {
		pushIssue(scan, "note.oversized", `${cue.file} exceeds the ${SOURCE_READ_BYTES}-byte source limit`);
	}
	if (cue.header.metadata !== "ok" && cue.header.metadata !== "absent") {
		pushIssue(
			scan,
			"note.metadata",
			`${cue.file}: ${cue.header.metadata} frontmatter (${cue.metadataIssue ?? "no detail"})`,
		);
	} else if (cue.metadataIssue !== undefined) {
		pushIssue(scan, "note.metadata", `${cue.file}: cue extraction problem (${cue.metadataIssue ?? "no detail"})`);
	}
}

function considerEntry(root: string, entry: Dirent, scan: Scan, query: Query[] | null, signal?: AbortSignal): void {
	if (!/\.md$/i.test(entry.name)) return;
	if (entry.isDirectory()) {
		unavailableNote(scan, "note.nonregular", `skipped directory named like a note: ${entry.name}`);
		return;
	}
	if (entry.name.toLowerCase() === "readme.md") return;
	if (entry.isSymbolicLink()) {
		unavailableNote(scan, "note.symlink", `skipped symbolic link: ${entry.name}`);
		return;
	}
	const slug = addressableSlug(entry.name);
	if (slug === undefined) {
		unavailableNote(scan, "note.unaddressable", `excluded filename outside the note slug grammar: ${entry.name}`);
		return;
	}
	const path = join(root, entry.name);
	const source =
		query === null
			? readBrowseNote(root, path, entry.name, slug, signal, scan)
			: readSearchNote(root, path, entry.name, slug, query, signal, scan);
	if (!source.ok) {
		unavailableNote(scan, source.oversized ? "note.oversized" : "note.unreadable", source.reason);
		return;
	}
	scan.notes.push(source.note);
	reportCueIssues(scan, source.note);
}

async function inventoryDirectory(root: string, signal?: AbortSignal): Promise<Inventory> {
	const entries: Dirent[] = [];
	let handle: ReturnType<typeof opendirSync>;
	try {
		handle = opendirSync(root);
	} catch {
		throw new CorpusError("cannot read source directory");
	}
	try {
		for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
			checkAbort(signal);
			if (entries.length === INVENTORY_CAP)
				throw new InventoryLimitError(
					`Directory inventory exceeds ${INVENTORY_CAP} entries; ${INVENTORY_CAP + 1} visited. No complete inventory or continuation is available`,
				);
			entries.push(entry);
			if (entries.length % 128 === 0) await setImmediate();
		}
	} finally {
		handle.closeSync();
	}
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const digest = sha256(
		Buffer.from(
			JSON.stringify(entries.map((entry) => [entry.name, entry.isFile(), entry.isDirectory(), entry.isSymbolicLink()])),
		),
	);
	return { entries, digest, visited: entries.length };
}

function noteEntries(inventory: Inventory): Dirent[] {
	return inventory.entries
		.filter(
			(entry) => !entry.name.startsWith(".") && /\.md$/i.test(entry.name) && entry.name.toLowerCase() !== "readme.md",
		)
		.sort((left, right) => {
			const a = left.name.slice(0, -3);
			const b = right.name.slice(0, -3);
			return a < b ? -1 : a > b ? 1 : 0;
		});
}

function fileEvidence(path: string): string {
	try {
		const info = lstatSync(path);
		return JSON.stringify([info.dev, info.ino, info.mode, info.nlink, info.size, info.mtimeMs, info.ctimeMs]);
	} catch (error) {
		return String((error as NodeJS.ErrnoException).code ?? "IO_ERROR");
	}
}

async function scanCorpus(
	root: string,
	query: Query[] | null,
	signal?: AbortSignal,
	inventory?: Inventory,
	start = 0,
	noteCap = WINDOW_NOTE_CAP,
): Promise<Scan> {
	const names = inventory ?? (await inventoryDirectory(root, signal));
	const entries = noteEntries(names);
	const scan: Scan = {
		notes: [],
		issues: [],
		issueCount: 0,
		visited: 0,
		complete: false,
		unavailable: 0,
		inventory: names,
		candidates: entries.length,
		start,
		end: start,
		sourceBytes: 0,
		evidence: "",
	};
	const evidence = createHash("sha256");
	const readCap = query === null ? INDEX_READ_BYTES : SOURCE_READ_BYTES + 1;
	for (let index = start; index < entries.length && index - start < noteCap; index++) {
		if (scan.sourceBytes + readCap > WINDOW_SOURCE_BYTES) break;
		await setImmediate();
		checkAbort(signal);
		const entry = entries[index];
		const before = fileEvidence(join(root, entry.name));
		considerEntry(root, entry, scan, query, signal);
		const after = fileEvidence(join(root, entry.name));
		if (before !== after) throw new DigestError("Source changed during discovery; restart without a cursor");
		evidence.update(
			JSON.stringify([
				entry.name,
				after,
				scan.notes.at(-1)?.file === entry.name ? scan.notes.at(-1)?.sourceEvidence : null,
			]),
		);
		scan.end = index + 1;
		scan.visited++;
	}
	scan.complete = start === 0 && scan.end === entries.length;
	scan.evidence = evidence.digest("hex");
	return scan;
}

function encodeCursor(value: Cursor): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeCursor(value: string | undefined, request: string, inventory: string): Cursor {
	if (value === undefined) return { request, inventory, start: 0, page: 0, evidence: null };
	let cursor: Cursor;
	try {
		if (typeof value !== "string" || value.length > CURSOR_LIMIT || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
		cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
		if (
			!cursor ||
			Object.keys(cursor).sort().join(",") !== "evidence,inventory,page,request,start" ||
			!DIGEST_PATTERN.test(cursor.request) ||
			!DIGEST_PATTERN.test(cursor.inventory) ||
			!Number.isSafeInteger(cursor.start) ||
			cursor.start < 0 ||
			cursor.start > INVENTORY_CAP ||
			!Number.isSafeInteger(cursor.page) ||
			cursor.page < 0 ||
			cursor.page > WINDOW_NOTE_CAP ||
			!(cursor.evidence === null || (typeof cursor.evidence === "string" && DIGEST_PATTERN.test(cursor.evidence))) ||
			(cursor.page > 0 && cursor.evidence === null)
		)
			throw new Error();
	} catch {
		throw new UsageError("Invalid cursor; use the returned nextCursor unchanged");
	}
	if (cursor.request !== request)
		throw new DigestError("Cursor request changed; repeat the same query or subject, or restart without a cursor");
	if (cursor.inventory !== inventory) throw new DigestError("Directory inventory changed; restart without a cursor");
	return cursor;
}

function codePointCount(text: string): number {
	let count = 0;
	let index = 0;
	while (index < text.length) {
		const code = text.codePointAt(index);
		index += code !== undefined && code > 0xffff ? 2 : 1;
		count += 1;
	}
	return count;
}

function utf16IndexAtCodePoint(text: string, target: number): number {
	let count = 0;
	let index = 0;
	while (index < text.length && count < target) {
		const code = text.codePointAt(index);
		index += code !== undefined && code > 0xffff ? 2 : 1;
		count += 1;
	}
	return index;
}

function sliceByCodePoints(text: string, offset: number, maxCodePoints: number): PageSlice {
	const total = codePointCount(text);
	const from = Math.min(offset, total);
	const to = Math.min(from + maxCodePoints, total);
	return {
		content: text.slice(utf16IndexAtCodePoint(text, from), utf16IndexAtCodePoint(text, to)),
		nextOffset: to,
		contentCodePoints: to - from,
		hasMore: to < total,
	};
}

function sha256(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

function byteLength(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

function serializedSize(value: unknown): number {
	return byteLength(value) + 1;
}

function formatScan(scan: Scan, full: boolean, retiredNotes: number, excludedRetired: number): Record<string, unknown> {
	if (!full)
		return {
			complete: scan.complete,
			inventoryComplete: true,
			windowStart: scan.start,
			windowEnd: scan.end,
			issueCount: scan.issueCount,
			unavailableNotes: scan.unavailable,
		};
	const shown = scan.issues.slice(0, MAX_ISSUES);
	return {
		complete: scan.complete,
		visited: scan.inventory.visited,
		visitCap: INVENTORY_CAP,
		inventoryComplete: true,
		inventoryDigest: scan.inventory.digest,
		totalCandidates: scan.candidates,
		windowStart: scan.start,
		windowEnd: scan.end,
		windowNotes: scan.visited,
		windowNoteCap: WINDOW_NOTE_CAP,
		sourceBytes: scan.sourceBytes,
		windowByteCap: WINDOW_SOURCE_BYTES,
		issueCount: scan.issueCount,
		unavailableNotes: scan.unavailable,
		issuesShown: shown.length,
		issues: shown,
		retiredNotes,
		excludedRetired,
	};
}

function corpusEmptiness(scan: Scan): boolean | null {
	if (scan.notes.length > 0) return false;
	return scan.complete && scan.issueCount === 0 ? true : null;
}

type Ranking = ReturnType<typeof rankNotes>;

function fuseRankings(rankings: Ranking[], signal?: AbortSignal): NoteCue[] {
	const scores = new Map<string, { note: NoteCue; bestRank: number; score: number }>();
	for (const ranking of rankings) {
		checkAbort(signal);
		ranking.notes.forEach((note, index) => {
			const previous = scores.get(note.slug);
			const rank = index + 1;
			const contribution = 1 / (60 + rank);
			if (previous) {
				previous.bestRank = Math.min(previous.bestRank, rank);
				previous.score += contribution;
			} else scores.set(note.slug, { note, bestRank: rank, score: contribution });
		});
	}
	return [...scores.values()]
		.sort(
			(a, b) =>
				a.bestRank - b.bestRank ||
				b.score - a.score ||
				(a.note.slug < b.note.slug ? -1 : a.note.slug > b.note.slug ? 1 : 0),
		)
		.map(({ note }) => note);
}

function addReplacedMatch(group: ReplacementGroup, note: NoteCue): void {
	const member = { slug: note.slug, title: bounded(note.title, MAX_TITLE_CHARS) };
	const memberBytes = byteLength(member) + (group.listed.length > 0 ? 1 : 0);
	if (
		group.omitted ||
		group.listed.length >= MAX_REPLACED_MATCHES ||
		group.bytes + memberBytes > MAX_REPLACED_MATCH_BYTES
	) {
		group.omitted++;
		return;
	}
	group.listed.push(member);
	group.bytes += memberBytes;
}

function groupMatches(matches: NoteCue[], sources: NoteCue[], signal?: AbortSignal): ResultRow[] {
	const bySlug = new Map(sources.map((note) => [note.slug, note]));
	const links = new Map<string, Set<string>>();
	const rows = new Map<string, ResultRow>();
	for (const match of matches) {
		checkAbort(signal);
		const replacement = match.lifecycle.status === "superseded" ? verifiedReplacement(match, bySlug, links) : undefined;
		const note = replacement ?? match;
		// First insertion fixes the row's position even if the endpoint matches later.
		const row = rows.get(note.slug) ?? { note };
		rows.set(note.slug, row);
		if (replacement) {
			row.group ??= { listed: [], omitted: 0, bytes: 2 };
			addReplacedMatch(row.group, match);
		} else row.match = match;
	}
	return [...rows.values()];
}

function fusedPassage(
	source: NoteCue,
	queries: Query[],
	rankings: Ranking[],
	signal?: AbortSignal,
): SourceMatch | null {
	const candidates: Array<{ analysis: Analysis; idf: number[]; rank: number; bodyStart: number; body: boolean }> = [];
	queries.forEach((query, index) => {
		checkAbort(signal);
		const note = source.formulations?.[index];
		const rank = rankings[index].notes.findIndex((candidate) => candidate.slug === source.slug);
		if (rank < 0 || !note?.analysis) return;
		const analysis = analyze(note.analysis.text, note, query, signal);
		if (!analysis.hits.length) return;
		candidates.push({ ...passageCandidate(analysis, note), idf: rankings[index].idf, rank });
	});
	candidates.sort((a, b) => Number(b.body) - Number(a.body) || a.rank - b.rank);
	const selected = candidates[0];
	return selected ? bestPassage(selected.analysis, selected.idf, selected.body ? selected.bodyStart : 0) : null;
}

function toFusedOutput(
	note: NoteCue,
	sources: NoteCue[],
	texts: string[],
	queries: Query[],
	rankings: Ranking[],
	rank: number,
	detail: boolean,
	signal?: AbortSignal,
): Record<string, unknown> {
	const source = sources.find((candidate) => candidate.slug === note.slug);
	if (!source) throw new CorpusError("query source is unavailable");
	const output = {
		...toOutputNote(note),
		digest: note.search?.digest,
		rank,
		sourceMatch: fusedPassage(source, queries, rankings, signal),
	};
	if (!detail) return compactNoteOutput(output, false);
	return {
		...output,
		formulations: queries.map((query, index) => {
			checkAbort(signal);
			const evidence = source?.formulations?.[index];
			if (!evidence?.analysis) throw new CorpusError("query evidence is unavailable");
			const ordinal = rankings[index].notes.findIndex((candidate) => candidate.slug === note.slug);
			const analysis = evidence.analysis;
			return {
				query: texts[index],
				rank: ordinal < 0 ? null : ordinal + 1,
				matched: query.terms.flatMap((term, termIndex) =>
					analysis.counts[termIndex].size === 0
						? []
						: [{ term: term.text, fields: [...analysis.counts[termIndex].keys()] }],
				),
				missing: query.terms.filter((_, termIndex) => analysis.counts[termIndex].size === 0).map((term) => term.text),
			};
		}),
	};
}

function searchSummary(
	scan: Scan,
	fused: boolean,
	texts: string[],
	queries: Query[],
	rankings: Ranking[],
	selectedCount: number,
	excludedRetired: number,
	detail: boolean,
): Record<string, unknown> {
	const coverage = {
		complete: scan.complete && scan.unavailable === 0,
		notesSearched: selectedCount,
		unavailableNotes: scan.unavailable,
	};
	if (!detail) return coverage;
	const evidence = queries.map((query, index) => ({
		terms: query.terms.map((term, termIndex) => ({
			text: term.text,
			kind: term.kind,
			notes: rankings[index].df[termIndex],
		})),
		ignored: query.ignored,
	}));
	return {
		...coverage,
		maxSourceBytes: SOURCE_READ_BYTES,
		ranking: fused ? "best-rank-then-reciprocal-rank-fusion" : "lexical",
		...(fused ? { formulations: evidence.map((item, index) => ({ query: texts[index], ...item })) } : evidence[0]),
		excludedRetired,
	};
}

function fitIndexRecords(
	result: Record<string, unknown>,
	matches: ResultRow[],
	page: number,
	limit: number,
	render: (row: ResultRow, rank: number) => Record<string, unknown>,
	signal?: AbortSignal,
): Record<string, unknown>[] {
	const kept: Record<string, unknown>[] = [];
	// Reserve the cursor and count fields once; serialize each record only once while selecting the page.
	let bytes = serializedSize(result) + CURSOR_LIMIT + 64;
	for (let position = page; position < Math.min(matches.length, page + limit); position++) {
		checkAbort(signal);
		const output = render(matches[position], position + 1);
		const size = byteLength(output) + 1;
		if (bytes + size > MAX_RESULT_BYTES) break;
		kept.push(output);
		bytes += size;
	}
	if (kept.length === 0 && page < matches.length)
		throw new CorpusError("serialized output cannot hold one record within the result bound");
	return kept;
}

function indexContinuation(cursor: Cursor, scan: Scan, nextPage: number, totalMatches: number): string | null {
	if (nextPage < totalMatches) return encodeCursor({ ...cursor, page: nextPage, evidence: scan.evidence });
	if (scan.end < scan.candidates) return encodeCursor({ ...cursor, start: scan.end, page: 0, evidence: null });
	return null;
}

function renderIndexRow(
	{ note, match, group }: ResultRow,
	rank: number,
	context: {
		queries: Query[];
		texts: string[];
		rankings: Ranking[];
		sources: NoteCue[];
		fused: boolean;
		detail: boolean;
	},
	signal?: AbortSignal,
): Record<string, unknown> {
	const { queries, texts, rankings, sources, fused, detail } = context;
	if (queries.length === 0) {
		const output = toOutputNote(note);
		return detail ? output : compactNoteOutput(output, true);
	}
	let output: Record<string, unknown>;
	if (match) {
		output = fused
			? toFusedOutput(match, sources, texts, queries, rankings, rank, detail, signal)
			: toSearchOutput(match, queries[0], rankings[0].idf, rank, detail, signal);
	} else {
		output = { ...toOutputNote(note), rank, digest: note.sourceEvidence };
		if (!detail) output = compactNoteOutput(output, false);
	}
	return group ? { ...output, replacedMatches: group.listed, omittedReplacedMatches: group.omitted } : output;
}

function indexCoverage(scan: Scan, browse: boolean) {
	const traversal =
		"A cursor chain visits a stable filename inventory. Earlier windows are not reread; this is not a frozen corpus snapshot. Ranks and counts apply only to this source window.";
	return {
		traversedCandidates: scan.end,
		totalCandidates: scan.candidates,
		traversalComplete: scan.end === scan.candidates,
		frozenSnapshot: false,
		meaning: browse
			? traversal
			: `${traversal} Query cursors, row ranks and totalMatches count rows after grouping; search.lexicalMatches counts hits before grouping.`,
	};
}

function indexRows(scan: Scan, selected: NoteCue[], rankings: Ranking[], fused: boolean, signal?: AbortSignal) {
	if (!rankings.length) return { rows: selected.map((note) => ({ note })), lexicalMatches: 0 };
	const matches = fused ? fuseRankings(rankings, signal) : rankings[0].notes;
	return { rows: groupMatches(matches, scan.notes, signal), lexicalMatches: matches.length };
}

async function runIndex(
	root: string,
	args: { query: string | string[] | null; cursor?: string; limit: number; includeRetired: boolean; detail: boolean },
	signal?: AbortSignal,
	supplied?: Inventory,
): Promise<Record<string, unknown>> {
	const texts = args.query === null ? [] : [args.query].flat();
	const queries = texts.map(parseQuery);
	const inventory = supplied ?? (await inventoryDirectory(root, signal));
	const request = sha256(
		Buffer.from(
			JSON.stringify([root, args.query === null ? "search" : "grouped-search", args.query, args.includeRetired]),
		),
	);
	const cursor = decodeCursor(args.cursor, request, inventory.digest);
	const scan = await scanCorpus(root, queries.length === 0 ? null : queries, signal, inventory, cursor.start);
	if (cursor.evidence !== null && cursor.evidence !== scan.evidence)
		throw new DigestError("Source window changed; restart without a cursor");
	checkAbort(signal);
	const selected = args.includeRetired ? scan.notes : scan.notes.filter((note) => note.lifecycle.status !== "retired");
	const retiredNotes = scan.notes.filter((note) => note.lifecycle.status === "retired").length;
	const excludedRetired = scan.notes.length - selected.length;
	const rankings = queries.map((query, index) =>
		rankNotes(
			selected.map((note) => note.formulations?.[index] ?? note),
			query,
		),
	);
	const fused = Array.isArray(args.query);
	const { rows, lexicalMatches } = indexRows(scan, selected, rankings, fused, signal);
	const totalMatches = rows.length;
	const pageSize = args.limit;
	if (cursor.page > totalMatches || cursor.start > scan.candidates)
		throw new UsageError("Cursor exceeds the covered source window");
	const result: Record<string, unknown> = {
		ok: true,
		kind: "index",
		root: bounded(root, MAX_ROOT_CHARS),
		query: args.query,
		includeRetired: args.includeRetired,
		detail: args.detail,
		excludedRetired,
		pageOffset: cursor.page,
		countScope: "source-window",
		coverage: indexCoverage(scan, args.query === null),
		pageSize,
		totalNotes: selected.length,
		totalMatches,
		returned: 0,
		hasMore: false,
		nextCursor: null,
		corpusEmpty: corpusEmptiness(scan),
		scan: formatScan(scan, args.query === null || args.detail, retiredNotes, excludedRetired),
		notes: [],
	};
	if (args.query !== null) {
		result.search = {
			...searchSummary(scan, fused, texts, queries, rankings, selected.length, excludedRetired, args.detail),
			lexicalMatches,
		};
		if (totalMatches === 0)
			result.guidance =
				"No matches within covered sources. Matching uses exact tokens without stemming or camelCase splitting. Try alternate inflections, exact identifier forms, or quoted fragments; inspect coverage gaps.";
	}
	const context = { queries, texts, rankings, sources: scan.notes, fused, detail: args.detail };
	const kept = fitIndexRecords(
		result,
		rows,
		cursor.page,
		pageSize,
		(row, rank) => renderIndexRow(row, rank, context, signal),
		signal,
	);
	const nextCursor = indexContinuation(cursor, scan, cursor.page + kept.length, totalMatches);
	Object.assign(result, { notes: kept, returned: kept.length, hasMore: nextCursor !== null, nextCursor });
	if (serializedSize(result) > MAX_RESULT_BYTES) throw new CorpusError("serialized output exceeds the result bound");
	return result;
}

function refuseChangedSource(file: string): never {
	const recovery =
		file === "README.md"
			? "Restart memory_read for README at offset 0 without the old digest to obtain the current contract and digest"
			: `Restart memory_read with {"slug":"${file.slice(0, -3)}","offset":0} without digest for the current note and digest. If the slug is absent, use memory_search`;
	throw new DigestError(
		`note source changed since the supplied digest: ${file}. ${recovery}; do not continue the previous page`,
	);
}

type NoteRequest = { slug: string; offset: number; digest: string | null; revision?: string };

function selectedSource(root: string, args: NoteRequest, signal?: AbortSignal) {
	const identity = args.revision === undefined ? undefined : revisionIdentity(args.revision);
	const directory = args.revision === undefined ? root : historyDirectory(root, args.slug);
	if (directory === undefined) throw new CorpusError(`No captured history for subject: ${args.slug}`);
	const file = args.revision === undefined ? noteFileForSlug(args.slug) : `${args.revision}.md`;
	const source = readNoteSource(join(directory, file), signal);
	if (!source.ok) {
		if (args.revision !== undefined)
			throw new CorpusError(
				`Historical revision unavailable: ${args.revision}. Re-list this subject with memory_history and select a readable exact revision; do not substitute the current note.`,
			);
		throw new CorpusError(source.reason);
	}
	const digest = sha256(source.buffer);
	if (identity && identity.digest !== digest)
		throw new DigestError("Historical revision digest mismatch; the captured source is corrupt or changed");
	if (args.digest !== null && args.digest !== digest) {
		if (args.revision !== undefined)
			throw new DigestError(
				`Supplied digest does not identify historical revision ${args.revision}. Use memory_history for this subject, then restart memory_read at offset 0 with this same revision and its listed digest; do not substitute the current note.`,
			);
		refuseChangedSource(file);
	}
	const text = decodeUtf8(source.buffer);
	if (text === undefined) throw new CorpusError(`note is not valid UTF-8: ${file}`);
	return { identity, directory, file, source, digest, text };
}

function readNextOffset(slice: PageSlice): number | null {
	return slice.hasMore ? slice.nextOffset : null;
}

function referenceSubject(
	root: string,
	file: string,
	slug: string,
	selectedFile: string,
	signal?: AbortSignal,
): LinkedSubject | null | undefined {
	const path = join(root, file);
	const before = fileEvidence(path);
	if (file.toLowerCase() === selectedFile.toLowerCase() && before === fileEvidence(join(root, selectedFile)))
		return null;
	const window = readIndexWindow(path, signal);
	if (!window.ok || window.size > SOURCE_READ_BYTES || fileEvidence(path) !== before) return undefined;
	const header = memorySourceCache.read(root, file, window);
	return { slug, header, lifecycle: sourceLifecycle(header, slug) };
}

function noteReferenceFields(
	root: string,
	args: NoteRequest,
	file: string,
	text: string,
	header: ParsedMemoryHeader,
	signal?: AbortSignal,
) {
	if (file.toLowerCase() === "readme.md" || args.revision !== undefined || args.offset !== 0) return {};
	return scanStaleReferences(
		root,
		{ slug: args.slug, header, lifecycle: sourceLifecycle(header, args.slug) },
		text.slice(header.bodyStart),
		(referencedFile, slug) => referenceSubject(root, referencedFile, slug, file, signal),
		signal,
	);
}

function noteReviewFields(args: NoteRequest, lifecycle: Lifecycle | null, freshness: Freshness | null) {
	if (args.revision !== undefined || args.offset !== 0 || lifecycle?.status !== "active" || freshness === null)
		return {};
	const beforeUse = freshness.policy === "before-use";
	const due = freshness.deadline === "due";
	const disputed = freshness.concern !== null;
	if (!beforeUse && !due && !disputed) return {};
	const guidance = [
		beforeUse
			? "Check the current defining source before use, even if verified today."
			: disputed
				? "Check the disputed claim against its current defining source."
				: "Check the current defining source before relying on the claim.",
	];
	if (due) guidance.push("Review is due; the note does not expire.");
	if (disputed) guidance.push("The concern qualifies only the disputed claim.");
	guidance.push("A missing source does not confirm the author's account. A routine check need not create a memory.");
	return { reviewGuidance: guidance.join(" ") };
}

const NOTE_QUALIFICATION_COUNT = 10;
const NOTE_QUALIFICATION_BYTES = 8 * 1024;

/** Exact reads keep each qualification and its link reasons intact or report that the record was omitted. */
function qualificationPanel(target: string, { items, complete }: SourceSet<Episode>) {
	const historical = new Set(
		items.flatMap((item) =>
			(item.links ?? []).filter(({ kind }) => kind === "replaces" || kind === "withdraws").map(({ target }) => target),
		),
	);
	const ordered = [...items].sort(
		(a, b) =>
			Number(historical.has(a.id)) - Number(historical.has(b.id)) ||
			b.recorded.localeCompare(a.recorded) ||
			a.id.localeCompare(b.id),
	);
	const entries: (Episode & { use?: "historical-for-linked-scope" })[] = [];
	let bytes = 2;
	for (const item of ordered.slice(0, NOTE_QUALIFICATION_COUNT)) {
		const row = historical.has(item.id) ? { ...item, use: "historical-for-linked-scope" as const } : item;
		bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
		if (bytes > NOTE_QUALIFICATION_BYTES) break;
		entries.push(row);
	}
	const omitted = items.length - entries.length;
	complete &&= omitted === 0;
	return {
		target,
		file: qualificationFile(target),
		complete,
		...(omitted ? { omitted } : {}),
		...(!complete
			? {
					notice:
						"Some qualification records were unavailable or exceeded bounds. Inspect the named corpus file if available.",
				}
			: {}),
		entries,
	};
}

function noteQualifications(
	root: string,
	slug: string,
	digest: string,
	file: string,
	directory: string,
	lifecycle: Lifecycle | null,
	historical: boolean,
	signal?: AbortSignal,
) {
	const id = `${slug}@${digest}`;
	if (!accountIdentity(id)) return {};
	try {
		const canonical = historical
			? basename(realpathSync.native(directory))
			: basename(realpathSync.native(join(directory, file)));
		if (canonical !== (historical ? slug : file)) return {};
		if (lifecycle?.status !== "active" || lifecycle.problem) return { accountId: id };
		const records = readQualifications(root, [id], signal);
		if (records.items.length === 0 && records.complete) return { accountId: id };
		return { accountId: id, accountQualifications: qualificationPanel(id, records) };
	} catch {
		checkAbort(signal);
		return {
			accountQualifications: {
				target: id,
				file: qualificationFile(id),
				complete: false,
				notice: "Some qualification evidence was unavailable.",
			},
		};
	}
}

function runNote(root: string, args: NoteRequest, signal?: AbortSignal): Record<string, unknown> {
	const { identity, directory, file, source, digest, text } = selectedSource(root, args, signal);
	const totalCodePoints = codePointCount(text);
	if (args.offset > totalCodePoints) throw new UsageError(`offset ${args.offset} is beyond the end of ${file}`);
	const slice = sliceByCodePoints(text, args.offset, PAGE_CODEPOINTS);
	const header = memorySourceCache.read(directory, file, { text, truncated: false });
	const contract = file.toLowerCase() === "readme.md";
	const lifecycle = contract ? null : sourceLifecycle(header, args.slug);
	const freshness = contract ? null : sourceFreshness(header.parsed, header.header);
	const result: Record<string, unknown> = {
		ok: true,
		kind: "note",
		root: bounded(root, MAX_ROOT_CHARS),
		slug: args.slug,
		file,
		source: identity ? "history" : file.toLowerCase() === "readme.md" ? "contract" : "note",
		...(identity
			? {
					revision: args.revision,
					capturedAt: identity.capturedAt,
					authority:
						"Earlier account, not current authority. Lifecycle describes these prior bytes. Read the current source and its qualifications before use.",
				}
			: {}),
		lifecycle,
		freshness,
		...noteReviewFields(args, lifecycle, freshness),
		...noteReferenceFields(root, args, file, text, header, signal),
		...noteQualifications(root, args.slug, digest, file, directory, lifecycle, Boolean(identity), signal),
		sourceBytes: source.buffer.length,
		maxSourceBytes: SOURCE_READ_BYTES,
		digest,
		offset: args.offset,
		nextOffset: readNextOffset(slice),
		totalCodePoints,
		contentCodePoints: slice.contentCodePoints,
		hasMore: slice.hasMore,
		content: slice.content,
	};
	let contentCodePoints = slice.contentCodePoints;
	for (;;) {
		checkAbort(signal);
		if (serializedSize(result) <= MAX_RESULT_BYTES) break;
		if (contentCodePoints === 0) throw new CorpusError("serialized output exceeds the result bound");
		contentCodePoints = Math.max(0, contentCodePoints - 256);
		const trimmed = sliceByCodePoints(text, args.offset, contentCodePoints);
		result.content = trimmed.content;
		result.contentCodePoints = trimmed.contentCodePoints;
		result.nextOffset = readNextOffset(trimmed);
		result.hasMore = trimmed.hasMore;
	}
	if (contentCodePoints === 0 && args.offset < totalCodePoints) {
		throw new CorpusError("source page cannot progress within the result bound");
	}
	return result;
}

/** A default corpus that no write has created yet. Reads report it as empty, not as unavailable. */
function uninitialised(root: string, allowed: boolean): boolean {
	return allowed && lstatSync(root, { throwIfNoEntry: false }) === undefined;
}

const UNINITIALISED = "The memory corpus is empty: no source exists yet. The first valid memory_add creates it.";
const emptyInventory = (): Inventory => ({ entries: [], digest: sha256(Buffer.from("[]")), visited: 0 });

function validateRoot(raw: string): string {
	if (typeof raw !== "string" || raw.trim() === "") {
		throw new CorpusError("Memory unavailable: provide an absolute corpus path");
	}
	if (!isAbsolute(raw)) throw new CorpusError("Memory unavailable: corpus root must be an absolute path");
	if (raw.length > MAX_ROOT_CHARS || raw.includes("\0")) {
		throw new CorpusError(`Memory unavailable: invalid corpus path or length above ${MAX_ROOT_CHARS} characters`);
	}
	let info: Stats;
	try {
		info = statSync(raw);
	} catch {
		throw new CorpusError("Memory unavailable: corpus root does not exist or is not accessible");
	}
	if (!info.isDirectory()) throw new CorpusError("Memory unavailable: corpus root is not a directory");
	return resolve(raw);
}

const RETRIEVAL_ARGUMENT_KEYS = {
	search: ["query", "cursor", "limit", "includeRetired", "detail"],
	read: ["slug", "offset", "digest", "revision"],
	history: ["slug", "cursor", "limit"],
} as const;

export function preflightRetrievalArguments(tool: keyof typeof RETRIEVAL_ARGUMENT_KEYS, input: unknown): void {
	try {
		assertKnownArgumentKeys(input, RETRIEVAL_ARGUMENT_KEYS[tool]);
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : "Invalid retrieval input");
	}
}

function safeError(error: unknown): MemoryRetrievalError {
	return error instanceof MemoryRetrievalError ? error : new CorpusError("Memory retrieval failed");
}

function normalizeSearchQuery(value: SearchOptions["query"]): string | string[] | null {
	if (!Array.isArray(value)) {
		if (value !== undefined && typeof value !== "string")
			throw new UsageError("query must be a string or an array of strings");
		return value === undefined ? null : normalizeQuery(value);
	}
	if (value.length < 1 || value.length > 3) throw new UsageError("query requires 1 to 3 formulations");
	const queries: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") throw new UsageError("each query formulation must be a string");
		queries.push(normalizeQuery(item));
	}
	return queries;
}

/** Read cue pages or ranked lexical matches. Each call rescans current sources. */
export async function searchMemory(
	root: string,
	options: SearchOptions = {},
	signal?: AbortSignal,
	allowUninitialised = false,
): Promise<Record<string, unknown>> {
	try {
		checkAbort(signal);
		preflightRetrievalArguments("search", options);
		if (options.detail !== undefined && typeof options.detail !== "boolean")
			throw new UsageError("detail must be a boolean");
		if (options.includeRetired !== undefined && typeof options.includeRetired !== "boolean")
			throw new UsageError("includeRetired must be a boolean");
		const query = normalizeSearchQuery(options.query);
		const limit = boundedInt(
			"limit",
			options.limit === undefined ? (query === null ? BROWSE_PAGE_CAP : DEFAULT_PAGE_SIZE) : options.limit,
			1,
			query === null ? BROWSE_PAGE_CAP : MAX_PAGE_SIZE,
		);
		const empty = uninitialised(root, allowUninitialised);
		const resolved = empty ? resolve(root) : validateRoot(root);
		if (!empty) requireReadme(resolved);
		const result = await runIndex(
			resolved,
			{
				query,
				cursor: options.cursor,
				limit,
				includeRetired: options.includeRetired ?? false,
				detail: options.detail ?? false,
			},
			signal,
			empty ? emptyInventory() : undefined,
		);
		checkAbort(signal);
		return result;
	} catch (error) {
		throw safeError(error);
	}
}

/** Read the original source in code-point pages, bound to its SHA-256 digest. */
export async function readMemory(
	root: string,
	options: ReadOptions,
	signal?: AbortSignal,
	allowUninitialised = false,
): Promise<Record<string, unknown>> {
	try {
		checkAbort(signal);
		preflightRetrievalArguments("read", options);
		if (typeof options.slug !== "string") throw new UsageError("slug must be a string");
		const slug = normalizeSlug(options.slug);
		if (options.revision !== undefined) {
			validateHistorySlug(slug);
			try {
				revisionIdentity(options.revision);
			} catch {
				throw new UsageError("Invalid memory revision ID");
			}
		}
		const offset = boundedInt("offset", options.offset === undefined ? 0 : options.offset, 0, OFFSET_LIMIT);
		if (offset > 0 && options.digest === undefined)
			throw new UsageError(
				`offset above 0 requires digest for safe continuation. Read memory_read with ${JSON.stringify({ slug: options.slug, ...(options.revision === undefined ? {} : { revision: options.revision }), offset: 0 })} for the digest, then repeat this offset with that digest`,
			);
		if (options.digest !== undefined && typeof options.digest !== "string")
			throw new UsageError("digest must be a string");
		const digest = options.digest === undefined ? null : normalizeDigest(options.digest);
		if (uninitialised(root, allowUninitialised)) throw new CorpusError(UNINITIALISED);
		const resolved = validateRoot(root);
		requireReadme(resolved);
		await setImmediate();
		checkAbort(signal);
		const result = runNote(resolved, { slug, offset, digest, revision: options.revision }, signal);
		checkAbort(signal);
		return result;
	} catch (error) {
		throw safeError(error);
	}
}

function validateHistorySlug(slug: string): void {
	if (typeof slug !== "string" || slug.length > MAX_SLUG_CHARS || !SLUG.test(slug) || slug === "readme")
		throw new UsageError(`History requires a lowercase subject slug, not README: ${slug}`);
}

type HistoryRecord = {
	revision: string;
	capturedAt: string;
	digest: string;
	bytes: number;
};

function historyPage(
	directory: string | undefined,
	candidates: Array<{ revision: string; capturedAt: string; digest: string }>,
	signal?: AbortSignal,
) {
	const revisions: HistoryRecord[] = [];
	const issues: Issue[] = [];
	let unavailable = 0;
	for (const item of candidates) {
		checkAbort(signal);
		try {
			const info = lstatSync(join(directory as string, `${item.revision}.md`));
			if (!info.isFile() || info.nlink !== 1 || info.size > SOURCE_READ_BYTES) throw new Error();
			revisions.push({ ...item, bytes: info.size });
		} catch {
			unavailable++;
			if (issues.length < MAX_ISSUES)
				issues.push({ code: "history.unavailable", message: `Unavailable revision: ${item.revision}` });
		}
	}
	return { revisions, issues, unavailable };
}

/** Discover immutable capture identities without opening historical bodies. */
export async function historyMemory(
	root: string,
	options: HistoryOptions,
	signal?: AbortSignal,
	allowUninitialised = false,
): Promise<Record<string, unknown>> {
	try {
		checkAbort(signal);
		preflightRetrievalArguments("history", options);
		validateHistorySlug(options.slug);
		const limit = boundedInt("limit", options.limit === undefined ? 25 : options.limit, 1, 100);
		if (uninitialised(root, allowUninitialised)) throw new CorpusError(UNINITIALISED);
		const resolved = validateRoot(root);
		requireReadme(resolved);
		const directory = historyDirectory(resolved, options.slug);
		const inventory = directory === undefined ? emptyInventory() : await inventoryDirectory(directory, signal);
		const candidates = inventory.entries
			.flatMap((entry) => {
				if (!entry.name.endsWith(".md")) return [];
				const revision = entry.name.slice(0, -3);
				try {
					return [{ revision, ...revisionIdentity(revision) }];
				} catch {
					return [];
				}
			})
			.reverse();
		const request = sha256(Buffer.from(JSON.stringify([resolved, "history", options.slug])));
		const cursor = decodeCursor(options.cursor, request, inventory.digest);
		if (cursor.start > candidates.length || cursor.page !== 0 || cursor.evidence !== null)
			throw new UsageError("Invalid history cursor");
		const end = Math.min(cursor.start + limit, candidates.length);
		const { revisions, issues, unavailable } = historyPage(directory, candidates.slice(cursor.start, end), signal);
		const nextCursor =
			end < candidates.length
				? encodeCursor({ request, inventory: inventory.digest, start: end, page: 0, evidence: null })
				: null;
		const result = {
			ok: true,
			kind: "history",
			slug: options.slug,
			revisions,
			returned: revisions.length,
			nextCursor,
			coverage: {
				inventoryComplete: true,
				visited: inventory.visited,
				inventoryCap: INVENTORY_CAP,
				totalRevisions: candidates.length,
				excludedEntries: inventory.entries.length - candidates.length,
				start: cursor.start,
				end,
				unavailable,
				issues,
				bodiesRead: false,
			},
			authority:
				"Earlier accounts, not current authority. Capture order does not prove causality or successful publication. Read the current source and its qualifications before use.",
		};
		if (serializedSize(result) > MAX_RESULT_BYTES) throw new CorpusError("History page exceeds output bound");
		return result;
	} catch (error) {
		throw safeError(error);
	}
}

function accountSections(body: string): Map<string, string> {
	const sections = new Map<string, string>();
	const headings = [...markdownHeadings(body)].filter((heading) => heading.level <= 2);
	for (let i = 0; i < headings.length; i++) {
		const heading = headings[i];
		if (heading.level === 2 && !sections.has(heading.title)) {
			sections.set(heading.title, body.slice(heading.end, headings[i + 1]?.start).trim());
		}
	}
	return sections;
}

type AccountRead = { item?: Account; complete: boolean };

function accountExcerpt(
	subject: string,
	file: string,
	digest: string,
	body: string,
	header: ParsedMemoryHeader,
): AccountRead {
	const sections = accountSections(body);
	const claim = [sections.get("Summary"), sections.get("Details")].filter(Boolean).join("\n\n") || body.trim();
	const citations = sections.get("Sources");
	const title = header.pointer("title") || findHeading(body) || subject;
	const { concern } = sourceFreshness(header.parsed, header.header);
	return {
		item: {
			id: `${subject}@${digest}`,
			subject,
			digest,
			kind: "account",
			context: concern ? `Disputed in this account: ${concern.reason} (${concern.sources}). ${title}` : title,
			observation: bounded(claim, 2500),
			source: citations
				? `Cited by the account: ${bounded(citations, 950)}`
				: `Source: ${file}. No separate citation in this account.`,
		},
		complete: claim.length <= 2500 && (citations?.length ?? 0) <= 950,
	};
}

function readAccount(root: string, entry: Dirent, meter: Meter, signal?: AbortSignal): AccountRead {
	const subject = addressableSlug(entry.name);
	if (!subject || !entry.isFile()) return { complete: false };
	const path = join(root, entry.name);
	const before = fileEvidence(path);
	const source = readNoteSource(path, signal, meter, true);
	if (!source.ok || before !== fileEvidence(path)) return { complete: false };
	const text = decodeUtf8(source.buffer);
	if (text === undefined || credentialFamily(text)) return { complete: false };
	const header = memorySourceCache.read(root, entry.name, { text, truncated: false });
	const lifecycle = sourceLifecycle(header, subject);
	if (lifecycle.status === "unknown" || lifecycle.problem) return { complete: false };
	if (lifecycle.status !== "active") return { complete: true };
	return accountExcerpt(subject, entry.name, sha256(source.buffer), text.slice(header.bodyStart), header);
}

/** Ordinary notes enter recollection as excerpts from an author's account, never as witnessed events. */
export async function readAccounts(
	root: string,
	signal?: AbortSignal,
	allowUninitialised = false,
): Promise<SourceSet<Account>> {
	checkAbort(signal);
	if (uninitialised(root, allowUninitialised)) return { items: [], complete: true };
	const resolved = validateRoot(root);
	requireReadme(resolved);
	let inventory: Inventory;
	try {
		inventory = await inventoryDirectory(resolved, signal);
	} catch (error) {
		if (error instanceof InventoryLimitError) return { items: [], complete: false };
		throw error;
	}
	const entries = noteEntries(inventory).filter((entry) => !entry.name.toLowerCase().endsWith(".entries.md"));
	const items: Account[] = [];
	const meter = { sourceBytes: 0 };
	const maxAccounts = 512;
	let complete = entries.length <= maxAccounts;
	for (const entry of entries.slice(0, maxAccounts)) {
		checkAbort(signal);
		if (meter.sourceBytes + SOURCE_READ_BYTES + 1 > WINDOW_SOURCE_BYTES) {
			complete = false;
			break;
		}
		await setImmediate();
		const result = readAccount(resolved, entry, meter, signal);
		if (result.item) items.push(result.item);
		if (!result.complete) complete = false;
	}
	checkAbort(signal);
	return { items, complete };
}

export { NOTE_OPEN_FLAGS, openRegular };
