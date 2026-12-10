import { accountTarget, type LinkKind, type RecollectionSource } from "./episode.ts";

export type SceneQuery = { scene?: string; anchor?: string };

const LIMITS = {
	sceneChars: 2400,
	anchorChars: 192,
	sources: 1024,
	fieldChars: 2500,
	fieldWords: 400,
	clueFanout: 32,
	hops: 2,
	frontier: 20,
	evidence: 7,
	related: 10,
	qualificationsPerSource: 5,
	resultBytes: 32 * 1024,
} as const;

const STOP = new Set(
	"a an and are as at be been being but by can did do does for from had has have he her here him how i if in is it its me might my no nor not of on only or our out said she so some such than that the their them then there these they this those through to too up us very was we were what when where which who why will with would you your".split(
		" ",
	),
);
const FIELDS = ["observation", "context", "check", "source"] as const;
const QUALIFICATION_ORDER = {
	withdraws: 0,
	replaces: 1,
	contradicts: 2,
	narrows: 3,
	contrast: 4,
	confirms: 5,
} as const satisfies Record<LinkKind, number>;

type Field = (typeof FIELDS)[number] | "scene";
type ClueKind = "locator" | "identifier" | "measurement" | "phrase";
type Clue = { key: string; kind: ClueKind; field: Field; text: string; start: number; end: number };
type Match = { kind: ClueKind; from: Clue; to: Clue; score: number };
type QuotedClue = { field: Field; text: string };
type SharedClue = { kind: ClueKind; from: QuotedClue; to: QuotedClue };

type Relation = {
	from: string;
	to: string;
	kind: LinkKind;
	reason: string;
	sourceRelationship: "same-locator" | "different-locators" | "unknown";
};
type Association = {
	kind: "association";
	from: string;
	to: string;
	clues: SharedClue[];
	sourceRelationship: Relation["sourceRelationship"];
};
type Step =
	| { kind: "anchor"; to: string }
	| { kind: "citation"; to: string; label: string }
	| { kind: "scene"; to: string; clues: SharedClue[] }
	| Association
	| { kind: "recorded-link"; from: string; to: string; link: Relation };

type Anchor = { id: string; kind: "source" | "subject" | "citation" | "not-found" };
type Excerpt = {
	id: string;
	subject: string;
	kind: RecollectionSource["kind"];
	source: string;
	context: string;
	observation: string;
	check?: string;
	contributor?: string;
	recorded?: string;
	digest?: string;
	use: "episode" | "qualified" | "historical-for-linked-scope" | "earlier-account";
	qualifications: Relation[];
	omittedQualifications: number;
	excerptClipped: boolean;
};

export type Recollection = {
	anchor: Anchor | null;
	evidence: Array<Excerpt & { path: Step[] }>;
	related: Excerpt[];
	coverage: {
		complete: boolean;
		callerComplete: boolean;
		supplied: number;
		episodesExamined: number;
		earlierAccountsExamined: number;
		sourcesOmitted: number;
		duplicateIds: number;
		conflictingIds: number;
		sameSourceCopiesCollapsed: number;
		clippedClueInputs: number;
		commonCluesSkipped: number;
		frontierOmitted: number;
		evidenceOmitted: number;
		relatedOmitted: number;
		unavailableLinkTargets: number;
		resultBytesLimited: boolean;
	};
	limits: typeof LIMITS;
	interpretation: string;
	message?: string;
};

type Node = { item: RecollectionSource; clues: Clue[]; locator: string; copyKey: string; relations: Relation[] };
type Candidate = { node: Node; score: number; path: Step[]; visited: Set<string>; used: Set<string> };
type Posting = { entries: Map<Node, Clue[]>; locators: Set<string>; common: boolean };

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function clip(text: string, chars: number): string {
	if (text.length <= chars) return text;
	let end = chars - 1;
	if (/[\ud800-\udbff]/u.test(text[end - 1])) end--;
	return `${text.slice(0, end)}…`;
}

function excerpt(text: string, max: number, at?: number): string {
	if (text.length <= max || at === undefined || at < max / 2) return clip(text, max);
	let start = Math.min(at - Math.floor(max / 3), text.length - (max - 1));
	if (/[\udc00-\udfff]/u.test(text[start])) start++;
	return `…${clip(text.slice(start), max - 1)}`;
}

function validate(query: SceneQuery): void {
	for (const [field, limit] of [
		["scene", LIMITS.sceneChars],
		["anchor", LIMITS.anchorChars],
	] as const) {
		const text = query[field];
		if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > limit)) {
			throw new RangeError(`${field} must contain non-blank text of at most ${limit} UTF-16 units`);
		}
	}
	if (query.scene === undefined && query.anchor === undefined)
		throw new RangeError("Supply a scene, an anchor, or both");
}

function itemText(item: RecollectionSource, field: Exclude<Field, "scene">): string | undefined {
	if (field === "check") return item.kind === "account" ? undefined : item.check;
	return item[field];
}

type AddClue = (kind: ClueKind, value: string, start: number, end: number) => void;

function measurementClues(text: string, add: AddClue): Set<number> {
	const starts = new Set<number>();
	for (const m of text.matchAll(
		/(?<![\p{L}\p{N}./-])([+−-]?\d+(?:\.\d+)?)([\t ]*)([%°]?[\p{L}µ]{1,5}(?:[²³]|\/[\p{L}µ]{1,5})?|[%°])(?![\p{L}\p{N}])/gu,
	)) {
		if (m[2] && (STOP.has(m[3].toLowerCase()) || (m[3].length > 3 && /^\p{Ll}+$/u.test(m[3])))) continue;
		starts.add(m.index);
		add("measurement", `${m[1].replace("−", "-")} ${m[3].replaceAll("μ", "µ")}`, m.index, m.index + m[0].length);
	}
	return starts;
}

function namedNumberClues(text: string, measurementStarts: Set<number>, add: AddClue): void {
	for (const m of text.matchAll(
		/(?<![\p{L}\p{M}\p{N}._-])([\p{L}][\p{L}\p{M}]{2,})([\t ]+)(\d{2,})(?![\p{L}\p{M}\p{N}\p{Pd}/_]|[.,:]\d)/gu,
	)) {
		const label = m[1].toLowerCase();
		const digits = m[3];
		if (STOP.has(label) || /^(?:years?|decade|century)$/u.test(label) || /^(?:1\d|20|21)\d{2}$/u.test(digits)) continue;
		if (measurementStarts.has(m.index + m[1].length + m[2].length)) continue;
		add("identifier", `${label} ${digits}`, m.index, m.index + m[0].length);
	}
}

function structuredClues(text: string, add: AddClue): void {
	for (const m of text.matchAll(
		/(?<![\p{L}\p{N}])(?:[\p{L}][\p{L}\p{N}+.-]*:[^\s<>"'`,;()[\]{}]+|(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_./#-]+)(?![\p{L}\p{N}])/gu,
	)) {
		const locator = m[0].replace(/[.!?]+$/u, "");
		add("locator", locator, m.index, m.index + locator.length);
	}
	namedNumberClues(text, measurementClues(text, add), add);
	for (const m of text.matchAll(/(?<![\p{L}\p{N}])\p{L}[\p{L}\p{N}]*(?:[._-][\p{L}\p{N}]+)*(?![\p{L}\p{N}])/gu)) {
		if (!/\d/u.test(m[0]) && !/^[A-Z]{3,12}$|[a-z][A-Z]/u.test(m[0])) continue;
		if (STOP.has(m[0].toLowerCase())) continue;
		add("identifier", m[0], m.index, m.index + m[0].length);
	}
}

function lexicalClues(text: string, add: AddClue): boolean {
	const words: Array<{ key: string; start: number; end: number }> = [];
	let clipped = false;
	for (const m of text.matchAll(/[\p{L}\p{M}]+|\d+/gu)) {
		if (words.length === LIMITS.fieldWords) {
			clipped = true;
			break;
		}
		words.push({ key: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
	}
	const meaningful = (key: string) => key.length >= 2 && /\p{L}/u.test(key) && !STOP.has(key);
	for (const [i, word] of words.entries()) {
		if (!meaningful(word.key)) continue;
		let phrase = word.key;
		for (let j = i + 1; j < Math.min(i + 3, words.length); j++) {
			const next = words[j];
			if (!meaningful(next.key) || !/^[\t -]+$/u.test(text.slice(words[j - 1].end, next.start))) break;
			phrase += ` ${next.key}`;
			add("phrase", phrase, word.start, next.end);
		}
	}
	return clipped;
}

function extract(raw: string, field: Field): { clues: Clue[]; clipped: boolean } {
	const text = raw.slice(0, LIMITS.fieldChars);
	const found = new Map<string, Clue>();
	const add: AddClue = (kind, value, start, end) => {
		const key = `${kind}:${value}`;
		if (value.length > 300 || found.has(key)) return;
		found.set(key, { key, kind, field, text: text.slice(start, end), start, end });
	};
	if (field === "source" && raw.length <= text.length && text.trim()) {
		const start = text.indexOf(text.trim());
		add("locator", text.trim(), start, start + text.trim().length);
	}
	structuredClues(text, add);
	const wordsClipped = field !== "source" && lexicalClues(text, add);
	return { clues: [...found.values()], clipped: wordsClipped || raw.length > text.length };
}

function copyKey(item: RecollectionSource): string {
	return JSON.stringify([
		item.source.trim() || item.id,
		item.kind,
		item.context,
		item.observation,
		itemText(item, "check"),
	]);
}

function exactContent(item: RecollectionSource): string {
	const metadata = item.kind === "account" ? [item.digest] : [item.contributor, item.recorded, item.links ?? []];
	return JSON.stringify([item.subject, item.source, copyKey(item), metadata]);
}

function uniqueSources(sources: readonly RecollectionSource[]) {
	const ordered = [...sources].sort((a, b) => compare(a.id, b.id));
	const unique: RecollectionSource[] = [];
	let duplicateIds = 0;
	let conflictingIds = 0;
	for (let start = 0; start < ordered.length; ) {
		const item = ordered[start];
		let end = start + 1;
		while (ordered[end]?.id === item.id) end++;
		if (end - start > 1) {
			const expected = exactContent(item);
			const replicas = ordered.slice(start + 1, end);
			duplicateIds += replicas.length;
			if (replicas.some((replica) => exactContent(replica) !== expected)) {
				conflictingIds++;
				start = end;
				continue;
			}
		}
		unique.push(item);
		start = end;
	}
	return { unique, duplicateIds, conflictingIds };
}

function citationOffset(raw: string, label: string): number | undefined {
	const text = raw.slice(0, LIMITS.fieldChars);
	let offset: number | undefined;
	structuredClues(text, (kind, _key, start, end) => {
		if (kind !== "locator" && (kind !== "identifier" || !/\d/u.test(label))) return;
		if (text.slice(start, end) !== label) return;
		const continuation = /[\p{L}\p{M}\p{N}\p{Pd}/#@_]/u;
		if (continuation.test(raw[start - 1] ?? "") || continuation.test(raw[end] ?? "")) return;
		offset ??= start;
	});
	return offset;
}

function resolveAnchor(sources: readonly RecollectionSource[], unique: RecollectionSource[], anchor?: string) {
	let anchorKind: Anchor["kind"] = "not-found";
	const anchorIds = new Set<string>();
	if (anchor === undefined) return { anchorKind, anchorIds };
	if (unique.some((item) => item.id === anchor)) return { anchorKind: "source" as const, anchorIds: new Set([anchor]) };
	for (const item of unique) if (item.subject === anchor) anchorIds.add(item.id);
	if (anchorIds.size) return { anchorKind: "subject" as const, anchorIds };
	// A missing or conflicting internal identity does not fall back to citation text.
	if (/^[\p{L}\p{N}][\p{L}\p{N}._-]*[!#@]/u.test(anchor) || sources.some((item) => item.id === anchor)) {
		return { anchorKind, anchorIds };
	}
	if (citationOffset(anchor, anchor) === undefined) return { anchorKind, anchorIds };
	for (const item of unique.slice(0, LIMITS.sources)) {
		if (citationOffset(item.source, anchor) !== undefined) anchorIds.add(item.id);
	}
	if (anchorIds.size) anchorKind = "citation";
	return { anchorKind, anchorIds };
}

function prepare(sources: readonly RecollectionSource[], anchor: string | undefined) {
	const { unique, duplicateIds, conflictingIds } = uniqueSources(sources);
	const { anchorKind, anchorIds } = resolveAnchor(sources, unique, anchor);
	const isAnchor = (item: RecollectionSource) => anchorIds.has(item.id);
	if (unique.length > LIMITS.sources && anchorKind !== "not-found") {
		const anchoredAccounts = new Set(anchorIds);
		for (const item of unique) {
			const target = item.kind === "account" ? undefined : accountTarget(item);
			if (target !== undefined && isAnchor(item)) anchoredAccounts.add(target);
		}
		const priority = (item: RecollectionSource) => {
			const target = item.kind === "account" ? undefined : accountTarget(item);
			return isAnchor(item) ? 2 : Number(anchoredAccounts.has(item.id) || anchoredAccounts.has(target ?? ""));
		};
		unique.sort((a, b) => priority(b) - priority(a) || compare(a.id, b.id));
	}
	let clippedClueInputs = 0;
	const nodes = new Map<string, Node>();
	for (const item of unique.slice(0, LIMITS.sources)) {
		let clipped = false;
		const clues = FIELDS.flatMap((field) => {
			const result = extract(itemText(item, field) ?? "", field);
			clipped ||= result.clipped;
			return result.clues;
		});
		if (clipped) clippedClueInputs++;
		nodes.set(item.id, { item, clues, locator: item.source.trim(), copyKey: copyKey(item), relations: [] });
	}
	return {
		nodes,
		anchorKind,
		isAnchor,
		clippedClueInputs,
		duplicateIds,
		conflictingIds,
		sourcesOmitted: Math.max(0, unique.length - nodes.size),
	};
}

function relationship(a: Node, b: Node | undefined): Relation["sourceRelationship"] {
	if (!a.locator || !b?.locator) return "unknown";
	return a.locator === b.locator ? "same-locator" : "different-locators";
}

function wireRelations(nodes: Map<string, Node>): void {
	for (const node of nodes.values()) {
		if (node.item.kind === "account") continue;
		for (const { kind, target, reason } of node.item.links ?? []) {
			if (target === node.item.id) continue;
			const other = nodes.get(target);
			const relation = {
				from: node.item.id,
				to: target,
				kind,
				reason: clip(reason, 180),
				sourceRelationship: relationship(node, other),
			};
			node.relations.push(relation);
			other?.relations.push(relation);
		}
	}
	for (const node of nodes.values()) {
		const historical = (relation: Relation) => {
			const source = node.item.kind === "account" ? nodes.get(relation.from) : undefined;
			return Number(source !== undefined && isHistorical(source));
		};
		node.relations.sort(
			(a, b) =>
				historical(a) - historical(b) ||
				QUALIFICATION_ORDER[a.kind] - QUALIFICATION_ORDER[b.kind] ||
				compare(a.from, b.from) ||
				compare(a.to, b.to) ||
				compare(a.reason, b.reason),
		);
	}
}

function addPosting(posting: Posting, node: Node, clue: Clue): void {
	if (posting.common) return;
	posting.locators.add(node.locator || node.item.id);
	const entry = posting.entries.get(node);
	if (entry) entry.push(clue);
	else posting.entries.set(node, [clue]);
	if (posting.entries.size > LIMITS.clueFanout) {
		posting.common = true;
		posting.entries.clear();
		posting.locators.clear();
	}
}

function index(nodes: Iterable<Node>): Map<string, Posting> {
	const postings = new Map<string, Posting>();
	for (const node of nodes) {
		for (const clue of node.clues) {
			let posting = postings.get(clue.key);
			if (!posting) {
				posting = { entries: new Map(), locators: new Set(), common: false };
				postings.set(clue.key, posting);
			}
			addPosting(posting, node, clue);
		}
	}
	return postings;
}

const SIGNAL: Record<ClueKind, number> = { locator: 95, identifier: 84, measurement: 76, phrase: 49 };
const FIELD_VALUE: Record<Field, number> = { scene: 0, observation: 5, context: 4, source: 2, check: 1 };

function sharedClues(matches: Match[]): SharedClue[] {
	return matches.map(({ kind, from, to }) => ({
		kind,
		from: { field: from.field, text: clip(from.text, 96) },
		to: { field: to.field, text: clip(to.text, 96) },
	}));
}

function gather(possible: Map<Node, Match[]>, clue: Clue, posting: Posting, from?: Candidate): void {
	for (const [node, targets] of posting.entries) {
		if (from && (from.visited.has(node.item.id) || node.copyKey === from.node.copyKey)) continue;
		for (const to of targets) {
			// Matching conditions alone do not connect two different observations.
			if (clue.kind === "phrase" && clue.field === "context" && to.field === "context") continue;
			const score = SIGNAL[clue.kind] + FIELD_VALUE[clue.field] + FIELD_VALUE[to.field] + 3 / posting.locators.size;
			const match = { kind: clue.kind, from: clue, to, score };
			const matches = possible.get(node);
			if (matches) matches.push(match);
			else possible.set(node, [match]);
		}
	}
}

function candidateFor(node: Node, matches: Match[], from?: Candidate): Candidate[] {
	const result = matches.reduce((best, match) =>
		match.score > best.score || (match.score === best.score && compare(match.from.key, best.from.key) < 0)
			? match
			: best,
	);
	const clues = sharedClues([result]);
	const id = node.item.id;
	const step: Step = from
		? { kind: "association", from: from.node.item.id, to: id, clues, sourceRelationship: relationship(from.node, node) }
		: { kind: "scene", to: id, clues };
	// Do not extend a path on a shorter phrase or alternate spelling of the clue just used.
	const usedHere = node.clues.filter(
		(clue) => clue.field === result.to.field && clue.start < result.to.end && result.to.start < clue.end,
	);
	return [
		{
			node,
			score: from ? Math.min(from.score, result.score) * 0.86 : result.score,
			path: [...(from?.path ?? []), step],
			visited: new Set([...(from?.visited ?? []), id]),
			used: new Set([...(from?.used ?? []), ...usedHere.map((clue) => clue.key)]),
		},
	];
}

function isCommon(clue: Clue, posting: Posting, cutoff: number): boolean {
	return posting.common || (clue.kind === "phrase" && posting.locators.size > cutoff);
}

function matcher(
	postings: Map<string, Posting>,
	distinctLocators: number,
	commonCluesSkipped: Set<string>,
	sceneKeys: Set<string>,
) {
	const commonCutoff = Math.max(3, Math.ceil(distinctLocators / 4));
	return (clues: Clue[], from?: Candidate) => {
		const possible = new Map<Node, Match[]>();
		for (const clue of clues) {
			if (from && (from.used.has(clue.key) || sceneKeys.has(clue.key))) continue;
			const posting = postings.get(clue.key);
			if (!posting) continue;
			if (isCommon(clue, posting, commonCutoff)) {
				commonCluesSkipped.add(clue.key);
				continue;
			}
			gather(possible, clue, posting, from);
		}
		return [...possible].flatMap(([node, matches]) => candidateFor(node, matches, from));
	};
}

function compareCandidates(a: Candidate, b: Candidate): number {
	return b.score - a.score || a.path.length - b.path.length || compare(a.node.item.id, b.node.item.id);
}

function isHistorical(node: Node): boolean {
	return node.relations.some(({ kind, to }) => to === node.item.id && (kind === "replaces" || kind === "withdraws"));
}

function recordedConnections(current: Candidate, nodes: Map<string, Node>): Candidate[] {
	return current.node.relations.flatMap((link) => {
		if (link.kind !== "confirms") return [];
		const from = current.node.item.id;
		const to = link.from === from ? link.to : link.from;
		const node = nodes.get(to);
		if (!node || current.visited.has(to) || node.copyKey === current.node.copyKey) return [];
		return [
			{
				node,
				score: Math.min(current.score, 68) * 0.86,
				path: [...current.path, { kind: "recorded-link", from, to, link }],
				visited: new Set([...current.visited, to]),
				used: current.used,
			},
		];
	});
}

function counterpart(node: Node, relation: Relation): string {
	return relation.from === node.item.id ? relation.to : relation.from;
}

function format(node: Node, nodes: Map<string, Node>, clue?: SharedClue, citationAt?: number): Excerpt {
	const item = node.item;
	let excerptClipped = false;
	const quote = (field: Exclude<Field, "scene">, max: number) => {
		const raw = itemText(item, field) ?? "";
		excerptClipped ||= raw.length > max;
		const at = clue?.to.field === field ? raw.indexOf(clue.to.text) : -1;
		const anchorAt = field === "source" ? citationAt : undefined;
		return excerpt(raw, max, anchorAt ?? (at < 0 ? undefined : at));
	};
	const qualified = node.relations.some((relation) => {
		if (QUALIFICATION_ORDER[relation.kind] > QUALIFICATION_ORDER.narrows) return false;
		if (item.kind !== "account") return true;
		const contributor = nodes.get(relation.from);
		return contributor !== undefined && !isHistorical(contributor);
	});
	const use = isHistorical(node)
		? "historical-for-linked-scope"
		: qualified
			? "qualified"
			: item.kind === "account"
				? "earlier-account"
				: "episode";
	const scope = {
		id: item.id,
		subject: item.subject,
		kind: item.kind,
		source: quote("source", 260),
		context: quote("context", 250),
		observation: quote("observation", 370),
	};
	const metadata =
		item.kind === "account"
			? { digest: item.digest }
			: {
					contributor: clip(item.contributor, 128),
					recorded: clip(item.recorded, 48),
					...(item.check === undefined ? {} : { check: quote("check", 170) }),
				};
	return {
		...scope,
		...metadata,
		use,
		qualifications: node.relations.slice(0, LIMITS.qualificationsPerSource),
		omittedQualifications: Math.max(0, node.relations.length - LIMITS.qualificationsPerSource),
		excerptClipped,
	};
}

function expand(
	frontier: Candidate[],
	match: ReturnType<typeof matcher>,
	nodes: Map<string, Node>,
	improve: (candidate: Candidate) => boolean,
): Candidate[] {
	const next = new Map<string, Candidate>();
	for (const current of frontier.slice(0, LIMITS.frontier)) {
		if (isHistorical(current.node)) continue;
		for (const candidate of [...match(current.node.clues, current), ...recordedConnections(current, nodes)]) {
			if (improve(candidate)) next.set(candidate.node.item.id, candidate);
		}
	}
	return [...next.values()];
}

function traverse(prepared: ReturnType<typeof prepare>, sceneClues: Clue[], anchor?: string) {
	const { nodes } = prepared;
	const indexed = [...nodes.values()];
	const commonCluesSkipped = new Set<string>();
	const match = matcher(
		index(indexed),
		new Set(indexed.map((node) => node.locator || node.item.id)).size,
		commonCluesSkipped,
		new Set(sceneClues.map((clue) => clue.key)),
	);
	const best = new Map<string, Candidate>();
	const improve = (candidate: Candidate) => {
		const id = candidate.node.item.id;
		const previous = best.get(id);
		if (previous && compareCandidates(candidate, previous) >= 0) return false;
		best.set(id, candidate);
		return true;
	};
	const citation = prepared.anchorKind === "citation" ? anchor : undefined;
	const anchored = indexed
		.filter(({ item }) => prepared.isAnchor(item))
		.map((node): Candidate => {
			const id = node.item.id;
			const step: Step =
				citation === undefined ? { kind: "anchor", to: id } : { kind: "citation", to: id, label: citation };
			const score = prepared.anchorKind === "subject" && node.item.kind === "account" ? 121 : 120;
			return { node, score, path: [step], visited: new Set([id]), used: new Set() };
		});
	for (const candidate of match(sceneClues)) improve(candidate);
	if (citation === undefined) for (const candidate of anchored) improve(candidate);
	let frontier = [...best.values()];
	let frontierOmitted = 0;
	for (let hop = 0; hop < LIMITS.hops && frontier.length; hop++) {
		frontier.sort(compareCandidates);
		frontierOmitted += Math.max(0, frontier.length - LIMITS.frontier);
		frontier = expand(frontier, match, nodes, improve);
	}
	// Citation lookup adds exact matches and their linked qualifications, not inferred neighbours.
	if (citation !== undefined) for (const candidate of anchored) improve(candidate);
	return {
		ranked: [...best.values()].sort(compareCandidates),
		frontierOmitted,
		commonCluesSkipped: commonCluesSkipped.size,
	};
}

function selectEvidence(ranked: Candidate[], nodes: Map<string, Node>, exactAnchorId?: string) {
	// A duplicate locator and statement supply no extra evidence. Preserve distinct links and an exact anchor.
	const seenCopies = new Set(
		ranked
			.filter(({ node }) => node.relations.length || node.item.id === exactAnchorId)
			.map(({ node }) => node.copyKey),
	);
	const candidates = ranked.filter(({ node }) => {
		if (node.relations.length || node.item.id === exactAnchorId) return true;
		if (seenCopies.has(node.copyKey)) return false;
		seenCopies.add(node.copyKey);
		return true;
	});
	const evidence = candidates.slice(0, LIMITS.evidence).map(({ node, path }) => {
		const last = path.at(-1);
		const clue = last && "clues" in last ? last.clues[0] : undefined;
		const citationAt = last?.kind === "citation" ? citationOffset(node.item.source, last.label) : undefined;
		return { ...format(node, nodes, clue, citationAt), path };
	});
	return {
		evidence,
		sameSourceCopiesCollapsed: ranked.length - candidates.length,
		evidenceOmitted: candidates.length - evidence.length,
	};
}

function accountCounterparts(node: Node | undefined, relations: Relation[]): string[] {
	if (!node) return [];
	if (node.item.kind === "account") return relations.map((relation) => counterpart(node, relation));
	const target = accountTarget(node.item);
	return target === undefined ? [] : [target];
}

function selectRelated(evidence: Recollection["evidence"], nodes: Map<string, Node>) {
	const included = new Set(evidence.map(({ id }) => id));
	const related: Excerpt[] = [];
	const omittedRelated = new Set<string>();
	const unavailable = new Set<string>();
	const queue = evidence.map(({ id }) => id);
	const addRelated = (id: string) => {
		if (included.has(id)) return;
		const node = nodes.get(id);
		if (!node) unavailable.add(id);
		else if (related.length === LIMITS.related) omittedRelated.add(id);
		else {
			included.add(id);
			queue.push(id);
			related.push(format(node, nodes));
		}
	};
	for (const row of evidence) accountCounterparts(nodes.get(row.id), row.qualifications).forEach(addRelated);
	for (const row of evidence) for (const step of row.path) addRelated(step.to);
	for (const id of queue) {
		const node = nodes.get(id);
		if (!node) continue;
		for (const relation of node.relations.slice(0, LIMITS.qualificationsPerSource))
			addRelated(counterpart(node, relation));
	}
	return { related, relatedOmitted: omittedRelated.size, unavailableLinkTargets: unavailable.size };
}

function fit(result: Recollection): Recollection {
	const { coverage, evidence, related } = result;
	while (Buffer.byteLength(JSON.stringify(result)) > LIMITS.resultBytes) {
		coverage.resultBytesLimited = true;
		if (related.length) {
			related.pop();
			coverage.relatedOmitted++;
		} else {
			evidence.pop();
			coverage.evidenceOmitted++;
		}
	}
	coverage.complete =
		coverage.callerComplete &&
		![
			coverage.sourcesOmitted,
			coverage.conflictingIds,
			coverage.clippedClueInputs,
			coverage.commonCluesSkipped,
			coverage.frontierOmitted,
			coverage.evidenceOmitted,
			coverage.relatedOmitted,
			coverage.unavailableLinkTargets,
		].some(Boolean) &&
		[...evidence, ...related].every((row) => !row.omittedQualifications);
	if (!evidence.length)
		result.message = coverage.evidenceOmitted
			? "Evidence exceeded the result bounds."
			: "No supported connection in the sources examined.";
	return result;
}

/** Derive a neighbourhood from the supplied records. Clues and recorded links are leads, not corroboration. */
export function recollect(sources: readonly RecollectionSource[], query: SceneQuery, complete = true): Recollection {
	validate(query);
	const prepared = prepare(sources, query.anchor);
	const { nodes, sourcesOmitted, duplicateIds, conflictingIds } = prepared;
	wireRelations(nodes);
	const scene = extract(query.scene ?? "", "scene");
	const { ranked, frontierOmitted, commonCluesSkipped } = traverse(prepared, scene.clues, query.anchor);
	const { evidence, sameSourceCopiesCollapsed, evidenceOmitted } = selectEvidence(
		ranked,
		nodes,
		prepared.anchorKind === "source" ? query.anchor : undefined,
	);
	const { related, relatedOmitted, unavailableLinkTargets } = selectRelated(evidence, nodes);
	const earlierAccountsExamined = [...nodes.values()].filter((node) => node.item.kind === "account").length;
	return fit({
		anchor: query.anchor === undefined ? null : { id: query.anchor, kind: prepared.anchorKind },
		evidence,
		related,
		coverage: {
			complete: false,
			callerComplete: complete,
			supplied: sources.length,
			episodesExamined: nodes.size - earlierAccountsExamined,
			earlierAccountsExamined,
			sourcesOmitted,
			duplicateIds,
			conflictingIds,
			sameSourceCopiesCollapsed,
			clippedClueInputs: prepared.clippedClueInputs + Number(scene.clipped),
			commonCluesSkipped,
			frontierOmitted,
			evidenceOmitted,
			relatedOmitted,
			unavailableLinkTargets,
			resultBytesLimited: false,
		},
		limits: { ...LIMITS },
		interpretation:
			"Paths suggest what to check, not what is true. Locators do not establish independence. Earlier accounts are note prose, not witnessed testimony; use the subject and digest to open an exact note. Compare the stated conditions and linked scopes with current evidence.",
	});
}
