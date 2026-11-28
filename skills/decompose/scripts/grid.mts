import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const TEXT_ROWS = 40;
const JSON_HISTORY_ROWS = 200;
const GIT_TIMEOUT = 120_000;
const NODE_ID = /^[a-z0-9][a-z0-9-]*$/;
const COMMIT_ID = /^[a-f0-9]{7,40}$/i;
const HISTORY_DEFAULTS = { maxCommits: 2000, bulk: 50, top: 15 };

export const help = `Usage: node skills/decompose/scripts/grid.mts <command> [options] <grid.json> [options]

Commands:
  assess <grid.json>                    Validate a grid and report its order, changes and candidate findings
  history <grid.json>                   Measure how often commits change the same parts (code mode only)
  compare <before.json> <after.json>   Compare two grids and report changes in width

Options:
  --repo <dir>         Required by history; check citations and named commits in assess, and before citations in compare
  --format text|json   Output format (default text)
  --since <date>       history: pass this date to Git unchanged
  --max-commits <n>    history: read at most the newest n first-parent commits (default 2000, maximum 20000)
  --bulk <n>           history: set aside commits that touch more than n product files (default 50)
  --top <n>            history: pairs to select, and rows in text lists (default 15, text cap 40)
                       JSON summary: keep up to 200 pairs and widest commits each, or n if larger
  --skip <ids>         history: set aside comma-separated commit ids or prefixes (7 to 40 hex characters each)
  --pair <a>,<b>       history: list commits that changed both parts; repeat for more pairs
  --pairs-without-use  history: list commits for each pair in the table that has no direct use
                       between its parts; --pair adds pairs to that list
  -h, --help           Show this help

Use --name=value or --name value for options that take a value.
Code evidence: <path>[:<lines>][ <note>]. Use repository-relative paths and
one-based lines or ranges separated by commas without spaces, for example
src/store/record.ts:8-21,40 field list. Use %20 for a space inside a path and
end directory citations with a slash without line numbers.

History sets aside shallow clone boundary commits. Assess rejects them as
named commit evidence until you fetch more history.

With --format json, the result or validation errors go to standard output, while usage, file and Git errors go to standard error as text.
Exit codes: 0 success, 1 invalid grid or unreadable named commit, 2 usage, file or Git error.`;

type Mode = "code" | "plan";
const hows = ["import", "build", "runtime"] as const;
type How = (typeof hows)[number];

function isHow(value: unknown): value is How {
	return hows.some((how) => value === how);
}
type Evidence = string[];
type Marks = Record<string, Evidence>;
type Use = { part: string; how: How; at: Evidence };
type Part = { id: string; name: string; paths: string[]; hides: string | null; uses: Use[]; unknown: string[] };
type Decision = { id: string; name: string; home: string | null; knownBy: Marks; unknown: string[] };
type Constraint = { id: string; text: string; source: string; binds: string[]; check: string | null };
type Requirement = { id: string; text: string; source: string; owners: Marks; unknown: string[] };
type Change = { id: string; text: string; source: string; edits: Marks; unknown: string[]; commits: string[] };
export type Grid = {
	subject: string;
	mode: Mode;
	skip?: string[];
	exclude: string[];
	parts: Part[];
	decisions: Decision[];
	constraints: Constraint[];
	requirements: Requirement[];
	changes: Change[];
};

type Problem = { location: string; message: string };
type Failure = { ok: false; errors: Problem[] };
type ParseResult = { ok: true; grid: Grid } | Failure;
type Command = "assess" | "history" | "compare";
type ParseOptions = { command?: Command; repo?: string };

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function sortId(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function normalPath(path: string): string {
	return posix.normalize(path).replace(/^\.\/?$/, "");
}

function relativePath(path: string): boolean {
	return (
		nonempty(path) &&
		!path.startsWith("/") &&
		!/^[a-z]:/i.test(path) &&
		!path.includes("\\") &&
		!path.includes("\0") &&
		!path.split("/").includes("..")
	);
}

function* possiblePrefixes(raw: string): Generator<string> {
	const path = normalPath(raw);
	if (!path) {
		if (raw.endsWith("/")) yield "";
		return;
	}
	if (!path.endsWith("/")) yield path;
	for (let slash = path.lastIndexOf("/"); slash !== -1; slash = path.lastIndexOf("/", slash - 1)) {
		yield path.slice(0, slash + 1);
		if (slash === 0) break;
	}
	yield "";
}

type PathMatch = { part: string; prefix: string };

function pathMatcher(parts: readonly Pick<Part, "id" | "paths">[]): (path: string) => PathMatch | undefined {
	const prefixes = new Map<string, PathMatch>();
	for (const { id, paths } of parts) {
		for (const path of paths) {
			const prefix = normalPath(path);
			prefixes.set(prefix, { part: id, prefix });
		}
	}
	return (path) => {
		for (const prefix of possiblePrefixes(path)) {
			const match = prefixes.get(prefix);
			if (match) return match;
		}
	};
}

/** Select the longest matching prefix. A directory citation ends in a slash. */
export function partMapper(parts: readonly Pick<Part, "id" | "paths">[]): (path: string) => string | undefined {
	const matchPath = pathMatcher(parts);
	return (path) => matchPath(path)?.part;
}

function excludeMatcher(patterns: readonly string[]): (path: string) => string | undefined {
	const matchers = patterns.map((pattern) => {
		const directory = pattern.endsWith("/");
		const body = directory ? pattern.slice(0, -1) : pattern;
		const glob = body
			.split(/\*+/u)
			.map((piece) => piece.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
			.join("[^/]*");
		const start = body.includes("/") ? "^" : "(?:^|/)";
		return { pattern, regex: new RegExp(`${start}${glob}${directory ? "/" : "$(?![\\s\\S])"}`) };
	});
	return (path) => {
		if (!matchers.length) return undefined;
		const normalized = normalPath(path);
		return matchers.find(({ regex }) => regex.test(normalized))?.pattern;
	};
}

type Citation = { path: string; ends: number[]; note?: string };

function rangeEnd(value: string): number | undefined {
	const match = /^(\d+)(?:-(\d+))?$/.exec(value);
	if (!match) return undefined;
	const line = Number(match[1]);
	const end = Number(match[2] ?? match[1]);
	if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(end) || end < line) return undefined;
	return end;
}

function evidenceLocation(evidence: string): Citation | undefined {
	const match = /^([^:\s]+)(?::([\d,-]+))?(?: ([\s\S]+))?(?![\s\S])/u.exec(evidence);
	if (!match) return undefined;
	let path: string;
	try {
		path = decodeURIComponent(match[1]);
	} catch {
		return undefined;
	}
	const note = match[3];
	if (!relativePath(path) || (note !== undefined && !nonempty(note))) return undefined;
	const ends: number[] = [];
	for (const value of match[2]?.split(",") ?? []) {
		const end = rangeEnd(value);
		if (end === undefined) return undefined;
		ends.push(end);
	}
	if (ends.length && path.endsWith("/")) return undefined;
	return { path, ends, note };
}

function hasPathMark({ path }: Citation): boolean {
	return path.includes("/") || path.includes(".");
}

/** Several citations joined by commas or semicolons are one mistake with one fix; a note may still name another place. */
function citationProblem(evidence: string, cited: Citation | undefined): string | undefined {
	const pieces = evidence.split(/[;,]\s+/u).map((piece) => piece.trim());
	if (pieces.length > 1 && pieces.map(evidenceLocation).every((place) => place && hasPathMark(place))) {
		return `Put one citation in each string. Use ${JSON.stringify(pieces)}.`;
	}
	if (cited) return undefined;
	return `Invalid citation ${JSON.stringify(evidence)}. Use <path>[:<lines>][ <note>], for example src/store/record.ts:8-21,40 field list. Use one-based lines, end each range at or after its first line, and write a space in a path as %20.`;
}

function fileLineCount(path: string): number {
	const fd = openSync(path, "r");
	const buffer = Buffer.allocUnsafe(64 * 1024);
	let count = 0;
	let last = 10;
	try {
		for (let size = readSync(fd, buffer); size > 0; size = readSync(fd, buffer)) {
			for (let index = buffer.indexOf(10); index !== -1 && index < size; index = buffer.indexOf(10, index + 1)) count++;
			last = buffer[size - 1];
		}
	} finally {
		closeSync(fd);
	}
	return count + Number(last !== 10);
}

function evidenceEntry(repo: string, path: string): { real: string; file: boolean; lines?: number } | undefined {
	try {
		const real = realpathSync(resolve(repo, path));
		const inside = relative(repo, real);
		if (inside === ".." || inside.startsWith(`..${sep}`)) return undefined;
		const stats = statSync(real);
		if (stats.isFile() || stats.isDirectory()) return { real, file: stats.isFile() };
	} catch {
		return undefined;
	}
}

function workingTreeCheck(root: string) {
	const repo = realpathSync(root);
	if (!statSync(repo).isDirectory()) throw new Error(`--repo needs a directory: ${root}`);
	const paths = new Map<string, ReturnType<typeof evidenceEntry>>();
	const evidence = ({ path, ends }: Citation): string | undefined => {
		if (!paths.has(path)) paths.set(path, evidenceEntry(repo, path));
		const entry = paths.get(path);
		if (!entry)
			return `Use a path to an existing file or directory inside --repo; cannot check ${JSON.stringify(path)}.`;
		if (!ends.length) return undefined;
		if (!entry.file) return `Remove the line number from the directory ${JSON.stringify(path)}, or cite a file.`;
		try {
			entry.lines ??= fileLineCount(entry.real);
		} catch {
			return `Use a readable file to check the cited lines of ${JSON.stringify(path)}.`;
		}
		const count = entry.lines;
		const end = ends.find((line) => line > count);
		if (end !== undefined)
			return `Cite an existing line or range; ${JSON.stringify(path)} has ${count} lines, not ${end}.`;
	};
	const prefix = (path: string): string | undefined => {
		const stats = statSync(resolve(repo, path), { throwIfNoEntry: false });
		if (!stats) return undefined;
		if (stats.isDirectory() && !path.endsWith("/")) return 'End a directory prefix with "/".';
		if (stats.isFile() && path.endsWith("/")) return 'Remove the trailing "/" from a file path.';
	};
	return { evidence, prefix };
}

const fields = {
	grid: ["subject", "mode", "skip", "exclude", "parts", "decisions", "constraints", "requirements", "changes"],
	part: ["id", "name", "paths", "hides", "uses", "unknown"],
	use: ["part", "how", "at"],
	decision: ["id", "name", "home", "knownBy", "unknown"],
	constraint: ["id", "text", "source", "binds", "check"],
	requirement: ["id", "text", "source", "owners", "unknown"],
	change: ["id", "text", "source", "edits", "commits", "unknown"],
};

class Validator {
	readonly errors: Problem[] = [];
	readonly parts = new Set<string>();
	readonly nodes = new Set<string>();
	readonly rejectedNodes = new Set<string>();
	readonly prefixes = new Map<string, { part: string; location: string }>();
	readonly mode: Mode;
	readonly repoCheck?: ReturnType<typeof workingTreeCheck>;
	mapPart = partMapper([]);
	matchExclude = excludeMatcher([]);

	constructor(mode: Mode, repo?: string) {
		this.mode = mode;
		this.repoCheck = mode === "code" && repo !== undefined ? workingTreeCheck(repo) : undefined;
	}

	fail(location: string, message: string): void {
		this.errors.push({ location, message });
	}

	fields(row: Record<string, unknown>, at: string, allowed: string[]): void {
		for (const key of Object.keys(row)) {
			if (!allowed.includes(key))
				this.fail(at ? `${at}.${key}` : key, `Remove this unknown field. Use only: ${allowed.join(", ")}.`);
		}
	}

	text(input: unknown, at: string): string {
		if (nonempty(input)) return input;
		this.fail(at, "Supply a non-empty string.");
		return "";
	}

	rows<T>(input: unknown, at: string, minimum: number, read: (row: Record<string, unknown>, at: string) => T): T[] {
		return this.list(input, at, minimum, (value, location) => {
			if (object(value)) return read(value, location);
			this.fail(location, "Supply an object.");
		});
	}

	list<T>(input: unknown, at: string, minimum: number, read: (value: unknown, at: string) => T | undefined): T[] {
		if (input === undefined && minimum === 0) return [];
		if (!Array.isArray(input)) {
			this.fail(at, minimum ? `Supply an array with at least ${minimum} entries.` : "Supply an array.");
			return [];
		}
		if (input.length < minimum) this.fail(at, `Add entries to reach at least ${minimum}.`);
		return input.flatMap((value: unknown, index) => {
			const entry = read(value, `${at}[${index}]`);
			return entry === undefined ? [] : [entry];
		});
	}

	id(value: unknown, at: string, seen: Set<string>, node = false): string {
		if (!nonempty(value) || (node && !NODE_ID.test(value))) {
			if (node && typeof value === "string") this.rejectedNodes.add(value);
			this.fail(
				at,
				node
					? "Use an id that starts with a lowercase letter or digit and contains only lowercase letters, digits and hyphens."
					: "Supply a non-empty id string.",
			);
			return "";
		}
		if (seen.has(value)) {
			if (node) this.rejectedNodes.add(value);
			this.fail(
				at,
				`Choose a unique id; ${JSON.stringify(value)} is already in use${node ? " by a part or decision" : " in this list"}.`,
			);
		}
		seen.add(value);
		return value;
	}

	partId(value: unknown, at: string): string | undefined {
		if (typeof value === "string" && (this.parts.has(value) || this.rejectedNodes.has(value))) return value;
		this.fail(at, "Use a declared part id.");
	}

	part(row: Record<string, unknown>, at: string, full: boolean): Part {
		if (full) this.fields(row, at, fields.part);
		const id = this.id(row.id, `${at}.id`, this.nodes, true);
		if (id) this.parts.add(id);
		const name = this.text(row.name, `${at}.name`);
		const hides = nonempty(row.hides) ? row.hides : null;
		if (hides === null && row.hides !== null)
			this.fail(`${at}.hides`, "Describe the hidden decision as a non-empty string, or use null.");
		const paths = this.list(row.paths, `${at}.paths`, this.mode === "code" ? 1 : 0, (value, place) => {
			if (typeof value !== "string" || !relativePath(value)) {
				this.fail(
					place,
					'Use a repository-relative prefix with no ".." segments or backslashes. End a directory prefix with "/".',
				);
				return;
			}
			const problem = this.repoCheck?.prefix(value);
			if (problem) this.fail(place, problem);
			const normal = normalPath(value);
			const prior = this.prefixes.get(normal);
			if (prior && prior.part !== at) {
				this.fail(place, `Assign this prefix to only one part; it already appears at ${prior.location}.`);
				return;
			}
			if (!prior) this.prefixes.set(normal, { part: at, location: place });
			return value;
		});
		return { id, name, paths, hides, uses: [], unknown: [] };
	}

	readUses(row: Record<string, unknown>, at: string, part: Part): void {
		const seen = new Set<string>();
		part.uses = this.rows(row.uses, `${at}.uses`, 0, (use, location) => {
			this.fields(use, location, fields.use);
			const target = this.partId(use.part, `${location}.part`) ?? "";
			if (target && target === part.id)
				this.fail(`${location}.part`, "Use a different part id; a part cannot use itself.");
			const how = isHow(use.how) ? use.how : undefined;
			if (!how) this.fail(`${location}.how`, 'Use "import", "build" or "runtime".');
			else if (target) {
				const key = `${target}:${how}`;
				if (seen.has(key)) this.fail(location, `Merge the places for the ${how} use of ${target} into one at list.`);
				seen.add(key);
			}
			return {
				part: target,
				how: how ?? "import",
				at: this.evidenceList(use.at, `${location}.at`, part.id || undefined),
			};
		});
		part.unknown = this.partIds(
			row.unknown,
			`${at}.unknown`,
			0,
			new Set(part.uses.map(({ part }) => part)),
			part.id || undefined,
		);
	}

	citation(value: unknown, at: string, part?: string, allowExcluded = false): string {
		const evidence = this.text(value, at);
		if (!evidence || this.mode === "plan") return evidence;
		const cited = evidenceLocation(evidence);
		const syntax = citationProblem(evidence, cited);
		if (syntax) this.fail(at, syntax);
		if (!cited || syntax) return evidence;
		const mapped = this.mapPart(cited.path);
		if (part !== undefined && part !== mapped) {
			this.fail(
				at,
				`Cite a path inside part ${part}; this path ${mapped ? `belongs to ${mapped}` : "belongs to no part"}.`,
			);
		}
		const excluded = !allowExcluded && !cited.path.endsWith("/") && this.matchExclude(cited.path);
		if (excluded) this.fail(at, `Cite a product path; this path matches exclude pattern ${JSON.stringify(excluded)}.`);
		const problem = this.repoCheck?.evidence(cited);
		if (problem) this.fail(at, problem);
		return evidence;
	}

	evidenceList(input: unknown, at: string, part?: string): Evidence {
		if (!Array.isArray(input)) return [this.citation(input, at, part)];
		return this.list(input, at, 1, (value, place) => this.citation(value, place, part));
	}

	marks(value: unknown, at: string, minimum: number): Marks {
		if (!object(value)) {
			this.fail(at, "Supply an object with part ids as keys and evidence as values.");
			return {};
		}
		const entries = Object.entries(value);
		if (entries.length < minimum)
			this.fail(
				at,
				minimum === 2
					? "List at least two parts; put a decision known by one part in that part's hides field."
					: "List at least one owner part with evidence.",
			);
		return Object.fromEntries(
			entries.map(([id, evidence]) => {
				const place = `${at}.${id}`;
				this.partId(id, place);
				return [id, this.evidenceList(evidence, place, this.parts.has(id) ? id : undefined)];
			}),
		);
	}

	partIds(value: unknown, at: string, minimum = 0, marked?: ReadonlySet<string>, self?: string): string[] {
		const seen = new Set<string>();
		return this.list(value, at, minimum, (entry, place) => {
			const id = this.partId(entry, place);
			if (id === undefined) return;
			if (id === self) this.fail(place, "List a different part; a part cannot use itself.");
			else if (seen.has(id)) this.fail(place, `List ${id} only once.`);
			else if (marked?.has(id)) this.fail(place, `Remove ${id} from unknown or remove its other mark.`);
			seen.add(id);
			return id;
		});
	}

	decision(row: Record<string, unknown>, at: string, id: string): Decision {
		this.fields(row, at, fields.decision);
		const name = this.text(row.name, `${at}.name`);
		const knownBy = this.marks(row.knownBy, `${at}.knownBy`, 2);
		const home = row.home === undefined ? null : (this.partId(row.home, `${at}.home`) ?? null);
		if (home !== null && this.parts.has(home) && !Object.hasOwn(knownBy, home))
			this.fail(`${at}.home`, `Choose a home listed in knownBy; ${home} is not a knower.`);
		const unknown = this.partIds(row.unknown, `${at}.unknown`, 0, new Set(Object.keys(knownBy)));
		return { id, name, home, knownBy, unknown };
	}

	constraint(row: Record<string, unknown>, at: string, seen: Set<string>): Constraint {
		this.fields(row, at, fields.constraint);
		const id = this.id(row.id, `${at}.id`, seen);
		const text = this.text(row.text, `${at}.text`);
		const source = this.citation(row.source, `${at}.source`, undefined, true);
		const binds = this.partIds(row.binds, `${at}.binds`, 1);
		const check = row.check == null ? null : this.text(row.check, `${at}.check`);
		return { id, text, source, binds, check };
	}

	requirement(row: Record<string, unknown>, at: string, seen: Set<string>): Requirement {
		this.fields(row, at, fields.requirement);
		const id = this.id(row.id, `${at}.id`, seen);
		const text = this.text(row.text, `${at}.text`);
		const source = this.text(row.source, `${at}.source`);
		const owners = this.marks(row.owners, `${at}.owners`, 1);
		const unknown = this.partIds(row.unknown, `${at}.unknown`, 0, new Set(Object.keys(owners)));
		return { id, text, source, owners, unknown };
	}

	commits(value: unknown, at: string, unique = false): string[] {
		const seen = new Set<string>();
		return this.list(value, at, 0, (commit, location) => {
			if (typeof commit !== "string" || !COMMIT_ID.test(commit)) {
				this.fail(location, "Use 7 to 40 hexadecimal characters from a commit id.");
				return;
			}
			const key = commit.toLowerCase();
			if (unique && seen.has(key)) this.fail(location, `List ${commit} only once in skip.`);
			seen.add(key);
			return commit;
		});
	}

	change(row: Record<string, unknown>, at: string, seen: Set<string>): Change {
		this.fields(row, at, fields.change);
		const id = this.id(row.id, `${at}.id`, seen);
		const text = this.text(row.text, `${at}.text`);
		const source = this.text(row.source, `${at}.source`);
		const edits = this.marks(row.edits, `${at}.edits`, 0);
		const unknown = this.partIds(row.unknown, `${at}.unknown`, 0, new Set(Object.keys(edits)));
		const noUnknown = row.unknown === undefined || (Array.isArray(row.unknown) && row.unknown.length === 0);
		if (object(row.edits) && Object.keys(row.edits).length === 0 && noUnknown)
			this.fail(at, "Add at least one part to edits or unknown.");
		return { id, text, source, edits, unknown, commits: this.commits(row.commits, `${at}.commits`) };
	}

	exclude(value: unknown): string[] {
		return this.list(value, "exclude", 0, (pattern, at) => {
			if (
				nonempty(pattern) &&
				!pattern.startsWith("/") &&
				!pattern.includes("..") &&
				!pattern.includes("\\") &&
				!pattern.includes("\0")
			)
				return pattern;
			this.fail(at, 'Use a non-empty pattern without a leading "/", ".." or a backslash.');
		});
	}
}

/** Validate evidence form and placement before any assessment uses the grid. */
export function parseGrid(text: string, options: ParseOptions = {}): ParseResult {
	let value: unknown;
	try {
		value = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		return { ok: false, errors: [{ location: "$", message: `Supply valid JSON. ${errorMessage(error)}` }] };
	}
	if (!object(value)) return { ok: false, errors: [{ location: "$", message: "Supply one JSON object." }] };
	const history = options.command === "history";
	const mode: Mode = value.mode === "plan" ? "plan" : "code";
	const validator = new Validator(mode, options.repo);
	const subject = validator.text(value.subject, "subject");
	if (value.mode !== undefined && value.mode !== "code" && value.mode !== "plan") {
		validator.fail("mode", 'Use "code" or "plan", or omit mode to use "code".');
	} else if (history && mode === "plan") {
		validator.fail("mode", "Use a code grid for history; plan grids have no paths to map.");
	}
	if (!history) validator.fields(value, "", fields.grid);
	const exclude = validator.exclude(value.exclude);
	validator.matchExclude = excludeMatcher(exclude);
	const uses = new Map<Part, { row: Record<string, unknown>; at: string }>();
	const parts = validator.rows(value.parts, "parts", 2, (row, at) => {
		const part = validator.part(row, at, !history);
		if (!history) uses.set(part, { row, at });
		return part;
	});
	validator.mapPart = partMapper(parts);
	const grid: Grid = { subject, mode, exclude, parts, decisions: [], constraints: [], requirements: [], changes: [] };
	if (value.skip !== undefined) grid.skip = validator.commits(value.skip, "skip", true);
	if (!history) {
		const decisions = validator.rows(value.decisions, "decisions", 0, (row, at) => ({
			row,
			at,
			id: validator.id(row.id, `${at}.id`, validator.nodes, true),
		}));
		for (const [part, { row, at }] of uses) validator.readUses(row, at, part);
		grid.decisions = decisions.map(({ row, at, id }) => validator.decision(row, at, id));
		const constraintIds = new Set<string>();
		grid.constraints = validator.rows(value.constraints, "constraints", 0, (row, at) =>
			validator.constraint(row, at, constraintIds),
		);
		const reqIds = new Set<string>();
		grid.requirements = validator.rows(value.requirements, "requirements", 1, (row, at) =>
			validator.requirement(row, at, reqIds),
		);
		const changeIds = new Set<string>();
		grid.changes = validator.rows(value.changes, "changes", 0, (row, at) => validator.change(row, at, changeIds));
	}
	return validator.errors.length > 0 ? { ok: false, errors: validator.errors } : { ok: true, grid };
}

type Edge = { from: string; to: string; uses: Use[] };
type Graph = Map<string, Map<string, Edge>>;
type Tangle = { parts: string[]; edges: Edge[]; runtimeOnly: boolean };
type PartResult = Omit<Part, "paths" | "uses"> & {
	layer: number;
	uses: { part: string; hows: How[] }[];
	usedBy: string[];
	leanedOnBy: string[];
	owns: string[];
	landings: number;
	editedBy: string[];
};
type DecisionResult = Decision & { knowers: string[]; leanedOnBy: string[] };

type FileChanges = { product: number; excludedOnly: number };
type CommitCheck = {
	observed: string[];
	reasonedOnly: string[];
	unmarked: string[];
	unmappedFiles: number;
	byPart: Record<string, FileChanges>;
};
type Row = Pick<Change, "id" | "text" | "edits" | "unknown"> &
	CommitCheck & {
		kind: "declared" | "decision";
		source?: string;
		commits?: string[];
		width: number;
		totalParts: number;
		open: number;
		places: number;
		cells: Record<string, string>;
		commitChecked: boolean;
	};

type Homes = {
	scattered: { requirement: string; owners: string[] }[];
	sharedHomes: { part: string; requirements: string[] }[];
	noSecret: string[];
	idle: string[];
};

type Candidate = { kind: string; ids: string[]; count: number; text: string };

type Assessment = {
	ok: true;
	subject: string;
	mode: Mode;
	citationsChecked: boolean;
	order: "independent" | "layered" | "tangled";
	layers: { layer: number; nodes: string[] }[];
	tangles: Tangle[];
	parts: PartResult[];
	decisions: DecisionResult[];
	constraints: Constraint[];
	requirements: (Requirement & { cells: Record<string, string> })[];
	homes: Homes;
	changes: Row[];
	candidates: Candidate[];
};

function graphFor(grid: Grid): Graph {
	return new Map(
		grid.parts.map(({ id, uses }) => {
			const edges = new Map<string, Edge>();
			for (const use of uses) {
				const to = use.part;
				const edge = edges.get(to);
				if (edge) edge.uses.push(use);
				else edges.set(to, { from: id, to, uses: [use] });
			}
			return [id, edges];
		}),
	);
}

function reverseGraph(graph: Graph): Map<string, string[]> {
	const incoming = new Map<string, string[]>([...graph.keys()].map((id) => [id, []]));
	for (const [from, edges] of graph) {
		for (const to of edges.keys()) incoming.get(to)?.push(from);
	}
	return incoming;
}

function finishOrder(graph: Graph): string[] {
	const seen = new Set<string>();
	const finished: string[] = [];
	for (const id of graph.keys()) {
		if (seen.has(id)) continue;
		seen.add(id);
		const stack = [{ id, targets: graph.get(id)?.keys() }];
		while (stack.length) {
			const node = stack[stack.length - 1];
			const next = node.targets?.next();
			if (next === undefined || next.done) {
				finished.push(node.id);
				stack.pop();
			} else if (!seen.has(next.value)) {
				seen.add(next.value);
				stack.push({ id: next.value, targets: graph.get(next.value)?.keys() });
			}
		}
	}
	return finished;
}

/** Use finish order and the reversed graph to find strongly connected components. */
function componentsOf(graph: Graph, incoming: Map<string, string[]>): string[][] {
	const seen = new Set<string>();
	const components: string[][] = [];
	for (const id of finishOrder(graph).reverse()) {
		if (seen.has(id)) continue;
		const component = [id];
		seen.add(id);
		for (const next of component) {
			for (const from of incoming.get(next) ?? []) {
				if (seen.has(from)) continue;
				component.push(from);
				seen.add(from);
			}
		}
		components.push(component.sort(sortId));
	}
	return components;
}

function componentLayers(graph: Graph, components: string[][]): Map<string, number> {
	const index = new Map(components.flatMap((group, i) => group.map((id) => [id, i] as const)));
	const usedBy = components.map(() => new Set<number>());
	const reliesOn = components.map(() => new Set<number>());
	for (const [id, edges] of graph) {
		const from = index.get(id) as number;
		for (const target of edges.keys()) {
			const to = index.get(target) as number;
			if (from === to) continue;
			usedBy[to].add(from);
			reliesOn[from].add(to);
		}
	}
	const layers = components.map(() => 0);
	const ready = reliesOn.flatMap((targets, i) => (targets.size === 0 ? [i] : []));
	for (const to of ready) {
		for (const from of usedBy[to]) {
			layers[from] = Math.max(layers[from], layers[to] + 1);
			reliesOn[from].delete(to);
			if (reliesOn[from].size === 0) ready.push(from);
		}
	}
	return new Map([...index].map(([id, i]) => [id, layers[i]]));
}

function reachers(id: string, incoming: Map<string, string[]>): string[] {
	const seen = new Set(incoming.get(id));
	for (const next of seen) {
		for (const from of incoming.get(next) ?? []) seen.add(from);
	}
	seen.delete(id);
	return [...seen].sort(sortId);
}

function runtimeCycleOnly(parts: string[], edges: Edge[]): boolean {
	const staticGraph: Graph = new Map(parts.map((id) => [id, new Map()]));
	for (const edge of edges) {
		if (edge.uses.some(({ how }) => how !== "runtime")) staticGraph.get(edge.from)?.set(edge.to, edge);
	}
	return componentsOf(staticGraph, reverseGraph(staticGraph)).every((component) => component.length === 1);
}

function gridOrder(grid: Grid, graph: Graph) {
	const incoming = reverseGraph(graph);
	const components = componentsOf(graph, incoming);
	const nodeLayer = componentLayers(graph, components);
	const tangles = components
		.filter((members) => members.length > 1)
		.map((parts): Tangle => {
			const members = new Set(parts);
			const edges = parts.flatMap((id) =>
				[...(graph.get(id)?.values() ?? [])].filter(({ to }) => members.has(to)).sort((a, b) => sortId(a.to, b.to)),
			);
			return { parts, edges, runtimeOnly: runtimeCycleOnly(parts, edges) };
		})
		.sort((a, b) => sortId(a.parts[0], b.parts[0]));
	const order =
		tangles.length > 0 ? "tangled" : grid.parts.some(({ uses }) => uses.length > 0) ? "layered" : "independent";
	const owned = new Map(grid.parts.map(({ id }) => [id, [] as string[]]));
	for (const req of grid.requirements) for (const owner of Object.keys(req.owners)) owned.get(owner)?.push(req.id);
	const edited = new Map(grid.parts.map(({ id }) => [id, [] as string[]]));
	for (const change of grid.changes) for (const id of Object.keys(change.edits)) edited.get(id)?.push(change.id);
	const parts = grid.parts
		.map(({ id, name, hides, unknown }): PartResult => {
			const editedBy = edited.get(id) ?? [];
			return {
				id,
				name,
				hides,
				unknown,
				layer: nodeLayer.get(id) ?? 0,
				uses: [...(graph.get(id)?.values() ?? [])]
					.sort((a, b) => sortId(a.to, b.to))
					.map(({ to, uses }) => ({ part: to, hows: uses.map(({ how }) => how) })),
				usedBy: [...(incoming.get(id) ?? [])].sort(sortId),
				leanedOnBy: reachers(id, incoming),
				owns: owned.get(id) ?? [],
				landings: editedBy.length,
				editedBy,
			};
		})
		.sort((a, b) => a.layer - b.layer || b.leanedOnBy.length - a.leanedOnBy.length);
	const decisions = grid.decisions
		.map((decision): DecisionResult => {
			const knowers = Object.keys(decision.knownBy).sort(sortId);
			return {
				...decision,
				knowers,
				leanedOnBy: [...new Set(knowers.flatMap((id) => [id, ...reachers(id, incoming)]))].sort(sortId),
			};
		})
		.sort((a, b) => b.knowers.length - a.knowers.length || sortId(a.id, b.id));
	const layers: Assessment["layers"] = [];
	for (const part of parts) {
		const layer = layers[part.layer] ?? { layer: part.layer, nodes: [] };
		layer.nodes.push(part.id);
		layers[part.layer] = layer;
	}
	return { order, layers, tangles, parts, decisions } as const;
}

function requirementRows(grid: Grid, parts: PartResult[], decisions: DecisionResult[]): Assessment["requirements"] {
	const positions = new Map(parts.map(({ id }, index) => [id, index]));
	const rows = grid.requirements.map((req) => {
		let first = parts.length;
		const owners = Object.keys(req.owners);
		const used = new Set<string>();
		const unknown = new Set(req.unknown);
		for (const id of owners) {
			const index = positions.get(id) as number;
			first = Math.min(first, index);
			for (const { part } of parts[index].uses) used.add(part);
			for (const part of parts[index].unknown) unknown.add(part);
		}
		const cells = Object.fromEntries([
			...parts.map(({ id }) => [
				id,
				`${Object.hasOwn(req.owners, id) ? "O" : ""}${used.has(id) ? "x" : ""}` || (unknown.has(id) ? "?" : ""),
			]),
			...decisions.map(({ id, knownBy, unknown }) => [
				id,
				owners.some((owner) => Object.hasOwn(knownBy, owner))
					? "x"
					: owners.some((owner) => unknown.includes(owner))
						? "?"
						: "",
			]),
		]);
		return { first, row: { ...req, cells } };
	});
	return rows.sort((a, b) => a.first - b.first).map(({ row }) => row);
}

function homesFor(grid: Grid, parts: PartResult[]): Homes {
	const byId = new Map(parts.map((part) => [part.id, part]));
	const knowers = new Set(grid.decisions.flatMap(({ knownBy }) => Object.keys(knownBy)));
	return {
		scattered: grid.requirements.flatMap(({ id, owners }) =>
			Object.keys(owners).length < 2 ? [] : [{ requirement: id, owners: Object.keys(owners).sort(sortId) }],
		),
		sharedHomes: grid.parts
			.flatMap(({ id }) => {
				const owns = byId.get(id)?.owns;
				return owns && owns.length >= 2 ? [{ part: id, requirements: owns }] : [];
			})
			.sort((a, b) => b.requirements.length - a.requirements.length),
		noSecret: parts
			.filter(({ hides }) => hides === null)
			.map(({ id }) => id)
			.sort(sortId),
		idle: parts
			.filter(
				({ id, owns, landings, usedBy, uses }) =>
					!owns.length && !landings && !usedBy.length && !uses.length && !knowers.has(id),
			)
			.map(({ id }) => id)
			.sort(sortId),
	};
}

export type CommitReader = (id: string) => readonly string[] | Promise<readonly string[]>;
type AssessOptions = { citationsChecked?: boolean; readCommit?: CommitReader };

function mapCommitFiles(grid: Grid) {
	const mapPart = partMapper(grid.parts);
	const exclude = excludeMatcher(grid.exclude);
	return (paths: readonly string[]) => {
		const byPart = new Map<string, boolean>();
		const unmapped: string[] = [];
		for (const path of paths) {
			const part = mapPart(path);
			const product = exclude(path) === undefined;
			if (part !== undefined) byPart.set(part, product || byPart.get(part) === true);
			else if (product) unmapped.push(path);
		}
		return { byPart, unmapped };
	};
}

function recordCommit(
	changes: { byPart: Map<string, boolean>; unmapped: string[] },
	unmapped: Set<string>,
	byPart: Map<string, FileChanges>,
): void {
	for (const path of changes.unmapped) unmapped.add(path);
	for (const [id, product] of changes.byPart) {
		const counts = byPart.get(id) ?? { product: 0, excludedOnly: 0 };
		counts[product ? "product" : "excludedOnly"]++;
		byPart.set(id, counts);
	}
}

async function checkCommits(grid: Grid, read: CommitReader) {
	const errors: Problem[] = [];
	const checked = new Map<string, CommitCheck>();
	const classify = mapCommitFiles(grid);
	const cache = new Map<string, Promise<ReturnType<typeof classify>>>();
	const readOnce = (id: string) => {
		const key = id.toLowerCase();
		const pending =
			cache.get(key) ??
			Promise.resolve()
				.then(() => read(id))
				.then(classify);
		cache.set(key, pending);
		return pending;
	};
	for (const [index, row] of grid.changes.entries()) {
		if (!row.commits.length) continue;
		const unmapped = new Set<string>();
		const byPart = new Map<string, FileChanges>();
		for (const [n, commit] of row.commits.entries()) {
			try {
				recordCommit(await readOnce(commit), unmapped, byPart);
			} catch (error) {
				errors.push({
					location: `changes[${index}].commits[${n}]`,
					message: `Use a readable commit id; cannot read ${commit}: ${errorMessage(error)}`,
				});
			}
		}
		const observed = [...byPart]
			.filter(([, counts]) => counts.product > 0)
			.map(([id]) => id)
			.sort(sortId);
		const unmappedFiles = unmapped.size;
		checked.set(row.id, {
			observed,
			unmappedFiles,
			reasonedOnly: Object.keys(row.edits)
				.filter((id) => !observed.includes(id))
				.sort(sortId),
			unmarked: observed.filter((id) => !Object.hasOwn(row.edits, id) && !row.unknown.includes(id)),
			byPart: Object.fromEntries(byPart),
		});
	}
	return { errors, checked };
}

function rowOrder(a: Row, b: Row): number {
	return (
		b.width - a.width ||
		b.open - a.open ||
		Number(b.kind === "declared") - Number(a.kind === "declared") ||
		sortId(a.id, b.id)
	);
}

type ChangeRecord = Pick<Change, "id" | "text" | "edits" | "unknown"> & Partial<Change>;

function changeCell(id: string, change: ChangeRecord, check: CommitCheck | undefined): string {
	if (change.unknown.includes(id)) return "?";
	const marked = Object.hasOwn(change.edits, id);
	const counts = check && Object.hasOwn(check.byPart, id) ? check.byPart[id] : undefined;
	if (!counts) return marked ? "E" : "";
	const product = counts.product > 0;
	const code = marked ? (product ? "H" : "E~") : product ? "!" : "~";
	const commitCount = change.commits?.length ?? 0;
	return commitCount > 1 ? `${code} ${product ? counts.product : counts.excludedOnly}/${commitCount}` : code;
}

function changeRows(grid: Grid, parts: PartResult[], checked: Map<string, CommitCheck>): Row[] {
	const make = (kind: Row["kind"], change: ChangeRecord): Row => {
		const check = kind === "declared" ? checked.get(change.id) : undefined;
		const cells = Object.fromEntries(parts.map(({ id }) => [id, changeCell(id, change, check)]));
		return {
			...change,
			kind,
			cells,
			width: Object.keys(change.edits).length,
			totalParts: parts.length,
			open: Object.values(cells).filter((cell) => cell === "?" || cell.startsWith("!")).length,
			places: Object.values(change.edits).reduce((sum, items) => sum + items.length, 0),
			commitChecked: check !== undefined,
			...(check ?? { observed: [], reasonedOnly: [], unmarked: [], unmappedFiles: 0, byPart: {} }),
		};
	};
	return [
		...grid.changes.map((change) => make("declared", change)),
		...grid.decisions.map(({ id, name, knownBy, unknown }) =>
			make("decision", { id, text: name, edits: knownBy, unknown }),
		),
	].sort(rowOrder);
}

function candidatesFor(grid: Grid, structure: ReturnType<typeof gridOrder>, homes: Homes, changes: Row[]): Candidate[] {
	const join = (ids: string[]) => ids.join(", ");
	const lead = (kind: string, ids: string[], count: number, text: string): Candidate => ({ kind, ids, count, text });
	const declared = changes.filter(({ kind }) => kind === "declared");
	const p = grid.parts.length;
	const r = grid.requirements.length;
	const c = declared.length;
	const scattered = homes.scattered.map(({ requirement }) => requirement);
	const unsettled = [
		...grid.requirements.flatMap(({ id, unknown }) => unknown.map((part) => `${id}: ${part}`)),
		...grid.changes.flatMap(({ id, unknown }) => unknown.map((part) => `${id}: ${part}`)),
		...grid.parts.flatMap(({ id, unknown }) => unknown.map((part) => `${id} uses ${part}`)),
		...grid.decisions.flatMap(({ id, unknown }) => unknown.map((part) => `${id}: ${part}`)),
	];
	return [
		...structure.tangles.map(({ parts, edges, runtimeOnly }) => {
			const hows = [...new Set(edges.flatMap(({ uses }) => uses.map(({ how }) => how)))].sort(sortId);
			return lead(
				"tangle",
				parts,
				parts.length,
				`tangle: ${join(parts)} use each other in a loop (${join(hows)})${runtimeOnly ? "; it closes only when run-time uses count" : ""}`,
			);
		}),
		...structure.decisions.map(({ id, knowers, home }) =>
			lead(
				"shared-decision",
				[id, ...knowers],
				knowers.length,
				`shared-decision ${id}: known by ${knowers.length} of ${p} parts (${join(knowers)}), ${home === null ? "no home" : `home ${home}`}`,
			),
		),
		...declared
			.filter(({ width }) => width >= 3 || (width >= 2 && width * 2 > p))
			.map(({ id, edits, width }) => {
				const ids = Object.keys(edits).sort(sortId);
				return lead(
					"wide-change",
					[id, ...ids],
					width,
					`wide-change ${id}: edits ${width} of ${p} parts (${join(ids)})`,
				);
			}),
		...(scattered.length
			? [
					lead(
						"scattered",
						scattered,
						scattered.length,
						`scattered: ${scattered.length} of ${r} ${r === 1 ? "requirement has" : "requirements have"} several owners (${join(scattered)})`,
					),
				]
			: []),
		...structure.parts
			.filter(({ owns, landings }) => (owns.length >= 3 && owns.length * 2 > r) || (landings >= 3 && landings * 2 > c))
			.map(({ id, owns, landings }) =>
				lead(
					"heavy-part",
					[id],
					1,
					`heavy-part ${id}: owns ${owns.length} of ${r} requirements; ${landings} of ${c} declared changes edit it`,
				),
			),
		...homes.noSecret.map((id) => lead("no-secret", [id], 1, `no-secret ${id}: states no hidden decision`)),
		...declared
			.filter(({ unmarked }) => unmarked.length)
			.map(({ id, unmarked }) =>
				lead(
					"unmarked",
					[id, ...unmarked],
					unmarked.length,
					`unmarked ${id}: the named commits changed ${join(unmarked)}, which the row does not mark`,
				),
			),
		...(unsettled.length
			? [
					lead(
						"unsettled",
						unsettled,
						unsettled.length,
						`unsettled: ${unsettled.length} ${unsettled.length === 1 ? "cell is" : "cells are"} not settled (${join(unsettled)})`,
					),
				]
			: []),
		...homes.idle.map((id) => lead("idle", [id], 1, `idle ${id}: no mark, no use and no shared decision`)),
	];
}

/** Assess a validated grid; a supplied commit reader enables code-mode commit checks. */
export async function assess(grid: Grid, options: AssessOptions = {}): Promise<Assessment | Failure> {
	const { readCommit } = options;
	const read = grid.mode === "code" && readCommit ? await checkCommits(grid, readCommit) : undefined;
	if (read?.errors.length) return { ok: false, errors: read.errors };
	const structure = gridOrder(grid, graphFor(grid));
	const requirements = requirementRows(grid, structure.parts, structure.decisions);
	const homes = homesFor(grid, structure.parts);
	const changes = changeRows(grid, structure.parts, read?.checked ?? new Map());
	return {
		ok: true,
		subject: grid.subject,
		mode: grid.mode,
		citationsChecked: grid.mode === "code" && options.citationsChecked === true,
		...structure,
		constraints: grid.constraints,
		requirements,
		homes,
		changes,
		candidates: candidatesFor(grid, structure, homes, changes),
	};
}

export type HistoryOptions = {
	since?: string;
	maxCommits: number;
	bulk: number;
	top: number;
	skip?: readonly string[];
};
export type HistoryCommit = { id: string; date: string; subject: string; files: readonly string[] };
type CommitDetails = Omit<HistoryCommit, "files">;
type Widest = CommitDetails & { width: number; parts: string[] };
type PairLink = { from: string; to: string };
type PairGrid = {
	uses: (PairLink & { hows: How[] })[];
	decisions: string[];
	requirements: string[];
	reaches: PairLink[];
};
type PartPair = [string, string];
type HistoryScanOptions = Partial<HistoryOptions> & { shallow?: ReadonlySet<string>; pairsNote?: string };
type HistoryPair = {
	ok: true;
	subject: string;
	window: HistorySummary["window"] & {
		skipped: number;
		bulkCommits: number;
		mapping: MappingCounts;
	};
	pairs: PairDetails[];
};
type PairDetails = {
	parts: PartPair;
	total: number;
	grid: PairGrid | null;
	commits: (CommitDetails & { otherParts: string[] })[];
};
type MappingCounts = { mappedFiles: number; unmappedFiles: number; excludedFiles: number; commitsWithNoPart: number };
type HistorySummary = {
	ok: true;
	subject: string;
	window: Omit<HistoryOptions, "skip"> & {
		commits: number;
		oldest: string | null;
		newest: string | null;
		shallow: boolean;
		boundaryCommits: number;
	};
	skipped: { commits: CommitDetails[]; unmatched: string[] };
	bulk: { commits: number; largest: { id: string; date: string; files: number; parts: number; subject: string }[] };
	mapping: MappingCounts & {
		unmappedDirectories: { directory: string; files: number }[];
		topUnmappedFiles: { path: string; commits: number }[];
		unmatchedPaths: { part: string; path: string }[];
	};
	parts: { id: string; name: string; commits: number; alone: number; together: number; leanedOnBy: number | null }[];
	spread: { one: number; two: number; three: number; fourOrMore: number };
	pairs: { parts: PartPair; count: number; chance: number; shares: [number, number]; grid: PairGrid | null }[];
	pairsCompared: boolean;
	pairsNote?: string;
	widest: Widest[];
};

function increment<K>(counts: Map<K, number>, key: K): void {
	counts.set(key, (counts.get(key) ?? 0) + 1);
}

function comparePairs(
	grid: Grid,
	graph: Graph,
	incoming: ReturnType<typeof reverseGraph>,
): (a: string, b: string) => PairGrid {
	const reach = new Map(grid.parts.map(({ id }) => [id, new Set(reachers(id, incoming))]));
	const decisions = [...grid.decisions].sort((a, b) => sortId(a.id, b.id));
	return (a, b) => {
		const directions = [
			{ from: a, to: b },
			{ from: b, to: a },
		];
		const uses = directions.flatMap(({ from, to }) => {
			const edge = graph.get(from)?.get(to);
			return edge ? [{ from, to, hows: edge.uses.map(({ how }) => how) }] : [];
		});
		const shared = decisions.filter(({ knownBy }) => Object.hasOwn(knownBy, a) && Object.hasOwn(knownBy, b));
		const owned = grid.requirements.filter(({ owners }) => Object.hasOwn(owners, a) && Object.hasOwn(owners, b));
		return {
			uses,
			decisions: shared.map(({ id }) => id),
			requirements: owned.map(({ id }) => id),
			reaches: uses.length ? [] : directions.filter(({ from, to }) => reach.get(to)?.has(from)),
		};
	};
}

function skipTracker(prefixes: readonly string[]) {
	const supplied = new Set(prefixes.map((prefix) => prefix.toLowerCase()));
	const lengths = [...new Set(prefixes.map((prefix) => prefix.length))];
	const matched = new Set<string>();
	const commits: CommitDetails[] = [];
	return {
		record(commit: CommitDetails): boolean {
			const id = commit.id.toLowerCase();
			const matches = lengths.map((length) => id.slice(0, length)).filter((prefix) => supplied.has(prefix));
			if (!matches.length) return false;
			for (const prefix of matches) matched.add(prefix);
			commits.push(commit);
			return true;
		},
		result: () => ({ commits, unmatched: prefixes.filter((prefix) => !matched.has(prefix.toLowerCase())) }),
	};
}

type CommitStream = Iterable<HistoryCommit> | AsyncIterable<HistoryCommit>;

function scanHistory(
	matchPath: ReturnType<typeof pathMatcher>,
	commits: CommitStream,
	options: HistoryScanOptions,
	gridSkip: readonly string[],
	patterns: readonly string[],
	observeFile: (path: string, match: PathMatch | undefined) => void,
) {
	const { skip = [], shallow, pairsNote: _pairsNote, ...limits } = { ...HISTORY_DEFAULTS, ...options };
	const exclude = excludeMatcher(patterns);
	const skipped = skipTracker([...gridSkip, ...skip]);
	const window: HistorySummary["window"] = {
		...limits,
		since: limits.since,
		commits: 0,
		oldest: null,
		newest: null,
		shallow: shallow !== undefined,
		boundaryCommits: 0,
	};
	const bulk: HistorySummary["bulk"] = { commits: 0, largest: [] };
	const mapping: MappingCounts = { mappedFiles: 0, unmappedFiles: 0, excludedFiles: 0, commitsWithNoPart: 0 };
	const updateWindow = (date: string) => {
		window.commits++;
		if (window.oldest === null || Date.parse(date) < Date.parse(window.oldest)) window.oldest = date;
		if (window.newest === null || Date.parse(date) > Date.parse(window.newest)) window.newest = date;
	};
	const recordBulk = (id: string, date: string, subject: string, files: number, parts: number) => {
		bulk.commits++;
		bulk.largest.push({ id, date, files, parts, subject });
		bulk.largest.sort((a, b) => b.files - a.files);
		if (bulk.largest.length > 10) bulk.largest.pop();
	};
	const classify = (files: Set<string>) => {
		const matchable: [string, PathMatch | undefined][] = [];
		const excluded: [string, PathMatch][] = [];
		const touched = new Set<string>();
		let productFiles = 0;
		for (const file of files) {
			if (exclude(file) !== undefined) {
				const match = matchPath(file);
				if (match) excluded.push([file, match]);
				continue;
			}
			const match = matchPath(file);
			matchable.push([file, match]);
			if (!match) continue;
			productFiles++;
			touched.add(match.part);
		}
		return { matchable, excluded, touched, productFiles };
	};
	const recordMapping = (
		files: Set<string>,
		{ matchable, excluded, touched, productFiles }: ReturnType<typeof classify>,
	) => {
		mapping.mappedFiles += productFiles;
		mapping.unmappedFiles += matchable.length - productFiles;
		mapping.excludedFiles += files.size - matchable.length;
		for (const [file, match] of matchable) observeFile(file, match);
		// A path that holds only excluded files, such as a part's tests, still matched a changed file.
		for (const [file, match] of excluded) observeFile(file, match);
		if (!touched.size && files.size > 0) mapping.commitsWithNoPart++;
	};
	async function* read() {
		for await (const { id, date, subject, files: names } of commits) {
			if (shallow?.has(id)) {
				window.boundaryCommits++;
				continue;
			}
			updateWindow(date);
			if (skipped.record({ id, date, subject })) continue;
			const files = new Set(names);
			const classified = classify(files);
			const { touched, productFiles } = classified;
			const shortId = id.slice(0, 7);
			const title = [...subject].slice(0, 100).join("");
			if (productFiles > limits.bulk) {
				recordBulk(shortId, date, title, productFiles, touched.size);
				continue;
			}
			recordMapping(files, classified);
			if (touched.size) yield { id: shortId, date, subject: title, ids: [...touched].sort(sortId) };
		}
	}
	return { window, mapping, bulk, skipped, read };
}

function pathCoverage(parts: readonly Part[]) {
	const declarations = parts.flatMap(({ id, paths }) => paths.map((path) => ({ part: id, path })));
	const unmatched = new Set(declarations.map(({ path }) => normalPath(path)));
	const directories = new Map<string, number>();
	const files = new Map<string, number>();
	function mostFrequent(counts: Map<string, number>): [string, number][] {
		return [...counts].sort(([a, x], [b, y]) => y - x || sortId(a, b)).slice(0, 10);
	}
	return {
		observe(path: string, match: PathMatch | undefined) {
			if (match) {
				unmatched.delete(match.prefix);
				return;
			}
			const slash = path.indexOf("/");
			increment(directories, slash === -1 ? "." : path.slice(0, slash));
			increment(files, path);
		},
		result: () => ({
			unmappedDirectories: mostFrequent(directories).map(([directory, files]) => ({ directory, files })),
			topUnmappedFiles: mostFrequent(files).map(([path, commits]) => ({ path, commits })),
			unmatchedPaths: declarations.filter(({ path }) => unmatched.has(normalPath(path))),
		}),
	};
}

/** Summarise without retaining the changed files by commit. Shares are fractions. */
export async function summariseHistory(
	grid: Grid,
	commits: CommitStream,
	options: HistoryScanOptions = {},
): Promise<HistorySummary> {
	const matchPath = pathMatcher(grid.parts);
	const graph = grid.requirements.length > 0 ? graphFor(grid) : undefined;
	const incoming = graph && reverseGraph(graph);
	const compare = graph && incoming ? comparePairs(grid, graph, incoming) : undefined;
	const parts = grid.parts.map(({ id, name }) => ({
		id,
		name,
		commits: 0,
		alone: 0,
		together: 0,
		leanedOnBy: incoming ? reachers(id, incoming).length : null,
	}));
	const stats = new Map(parts.map((part) => [part.id, part]));
	const coverage = pathCoverage(grid.parts);
	const { window, mapping, bulk, skipped, read } = scanHistory(
		matchPath,
		commits,
		options,
		grid.skip ?? [],
		grid.exclude,
		coverage.observe,
	);
	const spread = { one: 0, two: 0, three: 0, fourOrMore: 0 };
	const pairCounts = new Map<string, Map<string, number>>();
	const widest: Widest[] = [];
	const recordSpread = (ids: string[]) => {
		const width = ids.length;
		const bucket = ["one", "two", "three"] as const;
		spread[bucket[width - 1] ?? "fourOrMore"]++;
		const outcome = width === 1 ? "alone" : "together";
		for (const id of ids) {
			const part = stats.get(id);
			if (!part) continue;
			part.commits++;
			part[outcome]++;
		}
		for (const [i, id] of ids.slice(0, -1).entries()) {
			const counts = pairCounts.get(id) ?? new Map<string, number>();
			pairCounts.set(id, counts);
			for (let j = i + 1; j < ids.length; j++) increment(counts, ids[j]);
		}
	};
	for await (const { id, date, subject, ids } of read()) {
		recordSpread(ids);
		if (ids.length >= 2) widest.push({ id, date, width: ids.length, parts: ids, subject });
	}
	const pairs: (HistorySummary["pairs"][number] & { excess: number })[] = [];
	const mappedCommits = spread.one + spread.two + spread.three + spread.fourOrMore;
	for (const [a, peers] of pairCounts) {
		for (const [b, count] of peers) {
			const countA = stats.get(a)?.commits ?? 1;
			const countB = stats.get(b)?.commits ?? 1;
			pairs.push({
				parts: [a, b],
				count,
				chance: (countA * countB) / mappedCommits,
				excess: count * mappedCommits - countA * countB,
				shares: [count / countA, count / countB],
				grid: compare?.(a, b) ?? null,
			});
		}
	}
	parts.sort((a, b) => b.commits - a.commits || sortId(a.id, b.id));
	pairs.sort(
		(a, b) =>
			b.excess - a.excess || b.count - a.count || sortId(a.parts[0], b.parts[0]) || sortId(a.parts[1], b.parts[1]),
	);
	widest.sort((a, b) => b.width - a.width);
	return {
		ok: true,
		subject: grid.subject,
		window,
		skipped: skipped.result(),
		bulk,
		mapping: { ...mapping, ...coverage.result() },
		parts,
		spread,
		pairs: pairs.map(({ excess: _excess, ...pair }) => pair),
		pairsCompared: compare !== undefined,
		pairsNote: options.pairsNote,
		widest,
	};
}

function selectPairs(grid: Grid, summary: HistorySummary, selections: PartPair[], withoutUse: boolean): HistoryPair {
	const graph = summary.pairsCompared ? graphFor(grid) : undefined;
	const explain = graph && comparePairs(grid, graph, reverseGraph(graph));
	const {
		window,
		mapping: { mappedFiles, unmappedFiles, excludedFiles, commitsWithNoPart },
	} = summary;
	const fromTable = withoutUse
		? summary.pairs
				.slice(0, window.top)
				.filter(({ grid }) => grid?.uses.length === 0)
				.map(({ parts }) => parts)
		: [];
	const pairKey = (pair: PartPair) => [...pair].sort(sortId).join(",");
	const listed = new Set(fromTable.map(pairKey));
	const pairs = [...fromTable, ...selections.filter((pair) => !listed.has(pairKey(pair)))];
	return {
		ok: true,
		subject: grid.subject,
		window: {
			...window,
			skipped: summary.skipped.commits.length,
			bulkCommits: summary.bulk.commits,
			mapping: { mappedFiles, unmappedFiles, excludedFiles, commitsWithNoPart },
		},
		pairs: pairs.map((parts) => {
			const [a, b] = parts;
			const commits = summary.widest
				.flatMap(({ id, date, subject, parts }) =>
					parts.includes(a) && parts.includes(b)
						? [{ id, date, subject, otherParts: parts.filter((part) => part !== a && part !== b) }]
						: [],
				)
				.sort((x, y) => Date.parse(y.date) - Date.parse(x.date));
			return { parts, total: commits.length, grid: explain?.(a, b) ?? null, commits };
		}),
	};
}

async function* nulFields(stream: AsyncIterable<string>): AsyncGenerator<string> {
	let tail = "";
	for await (const chunk of stream) {
		const fields = chunk.split("\0");
		tail += fields[0];
		if (fields.length === 1) continue;
		yield tail;
		const end = fields.length - 1;
		for (let index = 1; index < end; index++) yield fields[index];
		tail = fields[end];
	}
	if (tail) throw new Error("Git returned an incomplete log field.");
}

async function nextLogField(fields: AsyncGenerator<string>): Promise<string> {
	const field = await fields.next();
	if (field.done) throw new Error("Git returned an incomplete log header.");
	return field.value;
}

async function* parseLog(stream: AsyncIterable<string>): AsyncGenerator<HistoryCommit> {
	const fields = nulFields(stream);
	let record: { id: string; date: string; subject: string; files: string[] } | undefined;
	for await (const value of fields) {
		if (value === "") {
			if (record) yield record;
			record = {
				id: await nextLogField(fields),
				date: await nextLogField(fields),
				subject: await nextLogField(fields),
				files: [],
			};
		} else {
			if (!record) throw new Error("Git returned a log record without a header.");
			// Git inserts one newline before the first path, even with NUL-separated paths.
			record.files.push(record.files.length === 0 ? value.replace(/^\n/, "") : value);
		}
	}
	if (record) yield record;
}

async function* logRecords(repo: string, args: string[]): AsyncGenerator<HistoryCommit> {
	const signal = AbortSignal.timeout(GIT_TIMEOUT);
	const git = spawn(
		"git",
		[
			"-C",
			repo,
			"-c",
			"core.quotepath=off",
			"log",
			"--name-only",
			"-z",
			"--format=%x00%H%x00%cI%x00%s",
			"--no-decorate",
			"--no-notes",
			"--no-show-signature",
			"--no-color",
			"--no-relative",
			"--no-follow",
			"--no-renames",
			"--root",
			"--encoding=UTF-8",
			...args,
			"--",
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
			signal,
			killSignal: "SIGKILL",
		},
	);
	let diagnostic = "";
	let failure: Error | undefined;
	git.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		diagnostic = (diagnostic + chunk).slice(0, 4096);
	});
	git.on("error", (error) => {
		failure = error;
	});
	const status = new Promise<number | null>((done) => git.once("close", done));
	try {
		yield* parseLog(git.stdout.setEncoding("utf8"));
		const exit = await status;
		if (exit !== 0 || failure)
			throw new Error(diagnostic.trim() || failure?.message || `Git exited with status ${exit}.`);
	} catch (error) {
		if (signal.aborted) throw new Error("Git exceeded the 120 second limit.");
		throw error;
	} finally {
		if (git.exitCode === null && git.signalCode === null) git.kill("SIGKILL");
		await status;
	}
}

/** Read one Git log and yield one commit at a time without splitting filenames at newlines. */
export function readGitLog(repo: string, options: Partial<HistoryOptions> = {}): AsyncGenerator<HistoryCommit> {
	const { since, maxCommits = HISTORY_DEFAULTS.maxCommits } = options;
	return logRecords(repo, [
		"--first-parent",
		"-m",
		`--max-count=${maxCommits}`,
		...(since === undefined ? [] : [`--since=${since}`]),
	]);
}

function shallowBoundaries(repo: string): ReadonlySet<string> | undefined {
	const revParse = (flag: string, ...args: string[]) =>
		execFileSync("git", ["-C", repo, "rev-parse", flag, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: GIT_TIMEOUT,
			killSignal: "SIGKILL",
		}).trimEnd();
	if (revParse("--is-shallow-repository") !== "true") return undefined;
	const path = resolve(repo, revParse("--git-path", "shallow"));
	return new Set(readFileSync(path, "utf8").trim().split(/\s+/u));
}

function gitCommitReader(repo: string): CommitReader {
	let boundaries: ReadonlySet<string> | undefined;
	let checked = false;
	return async (id) => {
		if (!checked) {
			boundaries = shallowBoundaries(repo);
			checked = true;
		}
		const prefix = id.toLowerCase();
		let files: readonly string[] | undefined;
		for await (const commit of logRecords(repo, ["-1", "-m", "--first-parent", prefix])) {
			if (!commit.id.startsWith(prefix)) continue;
			if (boundaries?.has(commit.id)) {
				throw new Error(
					"A shallow clone has no changes to read for this boundary commit. Fetch more history or remove the id.",
				);
			}
			files = commit.files;
		}
		if (!files) throw new Error("The id does not identify a commit.");
		return files;
	};
}

function singleLine(value: string, newline: string): string {
	return value
		.replace(/\r\n|[\n\r\u2028\u2029]/g, newline)
		.replace(/\p{Cc}/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function escapeCell(value: string): string {
	return singleLine(
		value
			.replaceAll("\\", "\\\\")
			.replaceAll("|", "\\|")
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;"),
		"<br>",
	);
}

function tableRow(values: string[]): string {
	return `| ${values.map(escapeCell).join(" | ")} |`;
}

function omitted(count: number): string {
	return `… ${count} more ${count === 1 ? "row" : "rows"} omitted.`;
}

function list<T>(items: readonly T[], render: (item: T) => string, limit = TEXT_ROWS): string[] {
	const visible = items.slice(0, limit).map(render);
	if (items.length > limit) visible.push(omitted(items.length - limit));
	return visible;
}

function table(header: string[], rows: string[][], limit = TEXT_ROWS, trailer = omitted): string[] {
	const shown = rows.slice(0, limit).map(tableRow);
	return [
		tableRow(header),
		tableRow(header.map(() => "---")),
		...shown,
		...(rows.length > limit ? ["", trailer(rows.length - limit)] : []),
	];
}

function renderHomes({ scattered, sharedHomes }: Homes, total: number): string[] {
	const lines: string[] = [];
	if (scattered.length) {
		const ids = singleLine(scattered.map(({ requirement }) => requirement).join(", "), "\\n");
		const label = total === 1 ? "requirement has" : "requirements have";
		lines.push(`Homes: ${scattered.length} of ${total} ${label} several owners (${ids}).`);
	}
	const [first, ...rest] = sharedHomes;
	if (first) {
		const counts = [
			`${first.part} owns ${first.requirements.length} requirements`,
			...rest.map(({ part, requirements }) => `${part} ${requirements.length}`),
		];
		lines.push(`Homes: ${counts.join(", ")}.`);
	}
	return lines;
}

function orderText({ order, tangles }: Pick<Assessment, "order" | "tangles">): string {
	if (order === "independent") return "independent (no part uses another)";
	if (order === "layered") return "layered (no loop among the recorded uses)";
	const runtimeOnly = tangles.filter((tangle) => tangle.runtimeOnly).length;
	return `tangled (${tangles.length} ${tangles.length === 1 ? "loop" : "loops"} among the recorded uses${runtimeOnly ? `; ${runtimeOnly} only when run-time uses count` : ""})`;
}

function counted(ids: string[]): string {
	return ids.length === 0 ? "0" : `${ids.length}: ${ids.join(", ")}`;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function labelledUses(uses: PartResult["uses"], unknown: string[]): string {
	return [...uses.map(({ part, hows }) => `${part} (${hows.join(", ")})`), ...unknown.map((id) => `${id} (?)`)].join(
		", ",
	);
}

function rowLabel({ id, kind, text }: Row): string {
	return `${kind === "declared" ? id : `decision ${id}`}: ${text}`;
}

function renderAssessment(result: Assessment): string {
	const {
		subject,
		mode,
		citationsChecked,
		layers,
		tangles,
		parts,
		decisions,
		constraints,
		requirements,
		changes,
		candidates,
	} = result;
	const partIds = parts.map(({ id }) => id);
	const decisionIds = decisions.map(({ id }) => id);
	const declared = changes.filter(({ kind }) => kind === "declared");
	const lines = [
		`Subject: ${singleLine(subject, "\\n")} (${plural(parts.length, "part")}, ${plural(decisions.length, "shared decision")}, ${plural(requirements.length, "requirement")}, ${plural(declared.length, "declared change")}, ${plural(constraints.length, "constraint")})`,
		citationsChecked
			? "Evidence: Cited paths and lines exist in --repo. Whether a line supports its mark is not checked."
			: mode === "plan"
				? "Evidence: Plan mode; repository checks do not apply."
				: "Evidence: Cited paths and lines not checked against a repository; use --repo to check them.",
		`Order: ${orderText(result)}`,
		...list(layers, ({ layer, nodes }) => `Layer ${layer}: ${nodes.join(", ")}`),
		decisions.length
			? `Shared decisions: ${decisions.length}; ${decisions.filter(({ home }) => home === null).length} without a home; the widest is known by ${decisions[0].knowers.length} of ${parts.length} parts`
			: "Shared decisions: none recorded",
		...renderHomes(result.homes, requirements.length),
	];
	for (const tangle of tangles.slice(0, TEXT_ROWS)) {
		lines.push("", `Tangle: ${tangle.parts.join(", ")}${tangle.runtimeOnly ? " (only when run-time uses count)" : ""}`);
		lines.push(
			...list(
				tangle.edges.flatMap(({ from, to, uses }) => uses.map(({ how, at }) => ({ from, to, how, at }))),
				({ from, to, how, at }) => `- ${from} → ${to}: ${how} (${singleLine(at.join("; "), "\\n")})`,
			),
		);
	}
	if (tangles.length > TEXT_ROWS) lines.push(omitted(tangles.length - TEXT_ROWS));
	lines.push(
		"",
		...table(
			["Requirement", ...partIds, ...decisionIds.map((id) => `shared: ${id}`)],
			requirements.map(({ id, text, cells }) => [
				`${id}: ${text}`,
				...partIds.map((id) => cells[id]),
				...decisionIds.map((id) => cells[id]),
			]),
		),
		"",
		...table(
			["Part", "Name", "Layer", "Uses", "Used by", "Leaned on by", "Owns", "Edited by", "Hides"],
			parts.map((part) => [
				part.id,
				part.name,
				String(part.layer),
				labelledUses(part.uses, part.unknown),
				part.usedBy.join(", "),
				counted(part.leanedOnBy),
				part.owns.join(", "),
				part.editedBy.join(", "),
				part.hides ?? "",
			]),
		),
	);
	if (decisions.length)
		lines.push(
			"",
			...table(
				["Shared decision", "Name", "Home", "Known by", "Leaned on by"],
				decisions.map((decision) => [
					decision.id,
					decision.name,
					decision.home ?? "none",
					[counted(decision.knowers), ...decision.unknown.map((id) => `${id} (?)`)].join(", "),
					counted(decision.leanedOnBy),
				]),
			),
		);
	if (constraints.length)
		lines.push(
			"",
			...table(
				["Constraint", "Binds", "Check", "Source"],
				constraints.map(({ id, text, binds, check, source }) => [
					`${id}: ${text}`,
					binds.join(", "),
					check ?? "none",
					source,
				]),
			),
		);
	lines.push(
		"",
		...table(
			["Change", ...partIds, "Width", "Places"],
			changes.map((row) => [
				rowLabel(row),
				...partIds.map((id) => row.cells[id]),
				`${row.width} of ${row.totalParts}${row.open ? `, ${row.open} open` : ""}`,
				String(row.places),
			]),
		),
		"",
		"Requirements legend: O owns the requirement; x an owner uses this part or knows this shared decision; Ox both; ? not settled. A use belongs to a part, so an x can serve another requirement of the same owner.",
		"Changes legend: E edit reasoned from the code; H edit also seen in the named commits; ! product code changed by the named commits but not marked; ~ only excluded files of the part changed in those commits; ? not settled. n/m counts the named commits that changed the part. Width counts the marked parts and Places their cited places. A decision row is a change to that shared decision.",
		"",
		"Candidates to verify:",
		...(candidates.length ? list(candidates, ({ text }) => singleLine(text, "\\n")) : ["none"]),
	);
	return lines.join("\n");
}

type Width = { parts: number; totalParts: number };
type CompareRow = Pick<Row, "id" | "kind" | "text"> & {
	before: Width | null;
	after: Width | null;
	difference: number | null;
};
type Comparison = {
	ok: true;
	before: { subject: string; order: string; sharedDecisions: number; severalOwners: number };
	after: Comparison["before"];
	changes: CompareRow[];
	narrower: string[];
	wider: string[];
	same: number;
	parts: { differing: string[]; removed: string[]; added: string[] };
	constraints: Constraint[];
	constraintsRecorded: boolean;
};

/** A part's record is everything a repair can alter about it: where it lives, what it hides, uses, owns and knows, and which changes edit it. */
function partRecords(grid: Grid): Map<string, string> {
	const owned = new Map(grid.parts.map(({ id }) => [id, [] as string[]]));
	const known = new Map(grid.parts.map(({ id }) => [id, [] as string[]]));
	const edited = new Map(grid.parts.map(({ id }) => [id, [] as string[]]));
	for (const { id, owners } of grid.requirements) for (const part of Object.keys(owners)) owned.get(part)?.push(id);
	for (const { id, knownBy } of grid.decisions) for (const part of Object.keys(knownBy)) known.get(part)?.push(id);
	for (const { id, edits } of grid.changes) for (const part of Object.keys(edits)) edited.get(part)?.push(id);
	return new Map(
		grid.parts.map(({ id, paths, hides, uses }) => [
			id,
			JSON.stringify([
				paths,
				hides,
				uses.map(({ part, how }) => `${part}:${how}`).sort(sortId),
				owned.get(id)?.sort(sortId),
				known.get(id)?.sort(sortId),
				edited.get(id)?.sort(sortId),
			]),
		]),
	);
}

function comparisonFacts(grid: Grid) {
	const structure = gridOrder(grid, graphFor(grid));
	return {
		subject: grid.subject,
		order: orderText(structure),
		sharedDecisions: grid.decisions.length,
		severalOwners: grid.requirements.filter(({ owners }) => Object.keys(owners).length > 1).length,
		changes: changeRows(grid, structure.parts, new Map()),
	};
}

function compare(beforeGrid: Grid, afterGrid: Grid): Comparison {
	const { changes: beforeRows, ...before } = comparisonFacts(beforeGrid);
	const { changes: afterRows, ...after } = comparisonFacts(afterGrid);
	const widths = (row: Row | undefined): Width | null =>
		row ? { parts: row.width, totalParts: row.totalParts } : null;
	const makeRows = (kind: Row["kind"]): CompareRow[] => {
		const left = new Map(beforeRows.filter((row) => row.kind === kind).map((row) => [row.id, row]));
		const right = new Map(afterRows.filter((row) => row.kind === kind).map((row) => [row.id, row]));
		const ids = new Set([...left.keys(), ...right.keys()]);
		return [...ids].map((id) => {
			const b = left.get(id);
			const a = right.get(id);
			return {
				id,
				kind,
				text: b?.text ?? a?.text ?? "",
				before: widths(b),
				after: widths(a),
				difference: a && b ? a.width - b.width : null,
			};
		});
	};
	const declared = makeRows("declared");
	const left = partRecords(beforeGrid);
	const right = partRecords(afterGrid);
	const differing = [...left].filter(([id, record]) => right.has(id) && right.get(id) !== record).map(([id]) => id);
	const removed = [...left.keys()].filter((id) => !right.has(id));
	const added = [...right.keys()].filter((id) => !left.has(id));
	const affected = new Set([...differing, ...removed]);
	return {
		ok: true,
		before,
		after,
		changes: [...declared, ...makeRows("decision")],
		narrower: declared.filter(({ difference }) => difference !== null && difference < 0).map(({ id }) => id),
		wider: declared.filter(({ difference }) => difference !== null && difference > 0).map(({ id }) => id),
		same: declared.filter(({ difference }) => difference === 0).length,
		parts: { differing, removed, added },
		constraints: beforeGrid.constraints.filter(({ binds }) => binds.some((id) => affected.has(id))),
		constraintsRecorded: beforeGrid.constraints.length > 0,
	};
}

function renderComparison({
	before,
	after,
	changes,
	narrower,
	wider,
	same,
	parts,
	constraints,
	constraintsRecorded,
}: Comparison): string {
	const show = (value: string) => singleLine(value, "\\n");
	const names = (ids: string[]) => ids.map(show).join(", ");
	const displayWidth = (width: Width | null, absent: string) =>
		width ? `${width.parts} of ${width.totalParts}` : absent;
	const displayIds = (ids: string[]) => `${ids.length}${ids.length ? ` (${names(ids)})` : ""}`;
	const { differing, removed, added } = parts;
	return [
		`Before: ${show(before.subject)}`,
		`After: ${show(after.subject)}`,
		`Order: ${before.order} → ${after.order}`,
		`Shared decisions: ${before.sharedDecisions} → ${after.sharedDecisions}`,
		`Requirements with several owners: ${before.severalOwners} → ${after.severalOwners}`,
		"",
		...table(
			["Change", "Before", "After", "Difference"],
			changes.map(({ id, kind, text, before, after, difference }) => {
				const declared = kind === "declared";
				return [
					`${declared ? id : `decision ${id}`}: ${text}`,
					displayWidth(before, declared ? "absent" : "new"),
					displayWidth(after, declared ? "absent" : "gone"),
					difference === null ? "" : `${difference > 0 ? "+" : ""}${difference}`,
				];
			}),
		),
		"",
		`Narrower: ${displayIds(narrower)}. Wider: ${displayIds(wider)}. Same: ${same}.`,
		...(narrower.length ? [] : ["No listed change gets narrower."]),
		`Parts whose records differ: ${names(differing) || "none"}${removed.length ? `; removed: ${names(removed)}` : ""}${added.length ? `; added: ${names(added)}` : ""}`,
		...(constraints.length
			? [
					"Constraints that bind them:",
					...list(
						constraints,
						({ id, binds, text, check }) =>
							`- ${show(id)} (${names(binds)}): ${show(text)} Check: ${show(check ?? "none")}`,
					),
				]
			: [`Constraints that bind them: ${constraintsRecorded ? "none" : "none recorded in the first file"}`]),
	].join("\n");
}

function historyTable(header: string[], rows: string[][], limit = TEXT_ROWS, trailer = omitted): string[] {
	return rows.length ? table(header, rows, limit, trailer) : ["none"];
}

function pairText(grid: PairGrid): string {
	return (
		[
			...grid.uses.map(({ from, to, hows }) => `${from} uses ${to} (${hows.join(", ")})`),
			...(grid.decisions.length ? [`shared: ${grid.decisions.join(", ")}`] : []),
			...(grid.requirements.length ? [`both own ${grid.requirements.join(", ")}`] : []),
			...grid.reaches.map(({ from, to }) => `${from} reaches ${to} through other parts`),
		].join("; ") || "not explained"
	);
}

function renderSkipped(skipped: HistorySummary["skipped"]): string[] {
	const rows = skipped.commits.map(({ id, date, subject }) => [id.slice(0, 7), date.slice(0, 10), subject]);
	const lines = historyTable(["Commit", "Date", "Subject"], rows, rows.length);
	if (skipped.unmatched.length) lines.push(`Unmatched ids: ${skipped.unmatched.join(", ")}.`);
	return lines;
}

function historyWindow(
	window: HistorySummary["window"],
	skipped: number,
	bulk: number,
	mapping: MappingCounts,
): string {
	const reached = window.maxCommits > 0 && window.commits + window.boundaryCommits >= window.maxCommits;
	const shallow = window.shallow
		? ` Shallow clone: ${window.boundaryCommits} boundary commits set aside; older history is not present.`
		: "";
	return `Window: ${window.commits} first-parent commits read (a merge counts as one change; limit ${window.maxCommits}${reached ? " reached, older commits not read" : ""}${window.since === undefined ? "" : `, since ${singleLine(window.since, "\\n")}`}), committed ${window.oldest?.slice(0, 10) ?? "on no dates"}${window.newest === null ? "" : ` to ${window.newest.slice(0, 10)}`}; skipped by request: ${skipped}; bulk: set aside ${bulk} commits over ${window.bulk} product files; mapping: ${mapping.mappedFiles} mapped, ${mapping.unmappedFiles} unmapped, ${mapping.excludedFiles} excluded file changes, ${mapping.commitsWithNoPart} commits with no part.${shallow}`;
}

function renderPairs({ subject, window, pairs }: HistoryPair): string {
	return [
		`Subject: ${singleLine(subject, "\\n")}`,
		historyWindow(window, window.skipped, window.bulkCommits, window.mapping),
		...(pairs.length
			? pairs.flatMap(({ parts: [a, b], total, grid, commits }) => [
					"",
					`Commits that changed both ${a} and ${b}: ${total}${grid ? ` (in the grid: ${singleLine(pairText(grid), "\\n")})` : ""}`,
					...historyTable(
						["Commit", "Date", "Other parts", "Subject"],
						commits.map(({ id, date, otherParts, subject }) => [id, date.slice(0, 10), otherParts.join(", "), subject]),
						Math.min(TEXT_ROWS, window.top),
						(count) => `… ${count} more ${count === 1 ? "commit" : "commits"} changed both ${a} and ${b}.`,
					),
				])
			: ["", `Every pair in the first ${window.top} rows has a use between its parts.`]),
	].join("\n");
}

function renderHistory(result: HistorySummary): string {
	const { subject, window, skipped, bulk, mapping, parts, spread, pairs, pairsCompared, widest } = result;
	const limit = Math.min(TEXT_ROWS, window.top);
	const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
	return [
		`Subject: ${singleLine(subject, "\\n")}`,
		historyWindow(window, skipped.commits.length, bulk.commits, mapping),
		...(mapping.unmatchedPaths.length
			? [
					`Paths that matched no changed file: ${mapping.unmatchedPaths.map(({ part, path }) => `${singleLine(path, "\\n")} (${part})`).join(", ")}`,
				]
			: []),
		"",
		"Skipped by request:",
		...renderSkipped(skipped),
		"",
		"Per part:",
		...table(
			["Part", "Commits", "Only this part", "With other parts", ...(pairsCompared ? ["Leaned on by"] : [])],
			parts.map(({ id, name, commits, alone, together, leanedOnBy }) => [
				`${name} (${id})`,
				String(commits),
				String(alone),
				String(together),
				...(leanedOnBy === null ? [] : [String(leanedOnBy)]),
			]),
		),
		"",
		"Spread:",
		...table(
			["Parts changed", "Commits"],
			[
				["1", String(spread.one)],
				["2", String(spread.two)],
				["3", String(spread.three)],
				["4 or more", String(spread.fourOrMore)],
			],
		),
		"",
		"Pairs:",
		...(pairsCompared
			? []
			: [`Pairs were not compared with the grid: ${result.pairsNote ?? "the grid file does not pass assess yet"}.`]),
		"Pairs are ordered by how far the commits together exceed the number expected if the two parts changed independently of each other. The order says what to read first, not how strongly two parts are coupled.",
		...historyTable(
			["Part A", "Part B", "Commits together", "By chance", "Share of A", "Share of B", "In the grid"],
			pairs.map(({ parts, count, chance, shares, grid }) => [
				...parts,
				String(count),
				chance.toFixed(1),
				percent(shares[0]),
				percent(shares[1]),
				grid ? pairText(grid) : "",
			]),
			limit,
		),
		"",
		"Widest commits:",
		...historyTable(
			["Commit", "Date", "Width", "Parts", "Subject"],
			widest.map(({ id, date, width, parts, subject }) => [
				id,
				date.slice(0, 10),
				String(width),
				parts.join(", "),
				subject,
			]),
			limit,
			(count) => `… ${count} more commits changed two or more parts.`,
		),
		"",
		"Largest bulk commits:",
		...historyTable(
			["Commit", "Date", "Product files", "Parts", "Subject"],
			bulk.largest.map(({ id, date, files, parts, subject }) => [
				id,
				date.slice(0, 10),
				String(files),
				String(parts),
				subject,
			]),
		),
		"",
		"Top unmapped directories:",
		...historyTable(
			["Directory", "File changes"],
			mapping.unmappedDirectories.map(({ directory, files }) => [
				directory === "." ? ". (repository root)" : directory,
				String(files),
			]),
		),
		"",
		"Top unmapped files:",
		...historyTable(
			["Path", "Commits"],
			mapping.topUnmappedFiles.map(({ path, commits }) => [path, String(commits)]),
		),
	].join("\n");
}

/** Render a complete structured result or a row-bounded Markdown report. */
type Result = Assessment | HistorySummary | HistoryPair | Comparison | Failure;

export function renderText(result: Result): string {
	if (!result.ok)
		return result.errors.map(({ location, message }) => singleLine(`${location}: ${message}`, "\\n")).join("\n");
	if ("before" in result) return renderComparison(result);
	if ("window" in result) return "widest" in result ? renderHistory(result) : renderPairs(result);
	return renderAssessment(result);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type CliOptions = {
	command: Command;
	files: string[];
	repo?: string;
	format: "text" | "json";
	history: HistoryOptions;
	pairs: PartPair[];
	withoutUse: boolean;
};

const historyFlags = ["--since", "--max-commits", "--bulk", "--top", "--skip", "--pair", "--pairs-without-use"];
const cliFlags = ["--repo", "--format", ...historyFlags];

function parsePair(value: string): PartPair {
	const ids = value.split(",").map((id) => id.trim());
	if (ids.length !== 2 || ids.some((id) => !NODE_ID.test(id)) || ids[0] === ids[1]) {
		throw new Error("Use --pair <a>,<b> with two different part ids.");
	}
	return [ids[0], ids[1]];
}

function nonnegativeInteger(value: string, flag: string, max = Number.MAX_SAFE_INTEGER): number {
	const number = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number > max) {
		throw new Error(
			max === Number.MAX_SAFE_INTEGER
				? `Use a non-negative integer for ${flag}.`
				: `Use an integer from 0 to ${max} for ${flag}.`,
		);
	}
	return number;
}

function applyOption(options: CliOptions, flag: string, value: string): void {
	if (flag === "--repo") {
		options.repo = value;
		return;
	}
	if (flag === "--format") {
		if (value !== "text" && value !== "json") throw new Error("Use text or json for --format.");
		options.format = value;
		return;
	}
	switch (flag) {
		case "--since":
			options.history.since = value;
			break;
		case "--max-commits":
			options.history.maxCommits = nonnegativeInteger(value, flag, 20000);
			break;
		case "--bulk":
			options.history.bulk = nonnegativeInteger(value, flag);
			break;
		case "--top":
			options.history.top = nonnegativeInteger(value, flag);
			break;
		case "--pair":
			options.pairs.push(parsePair(value));
			break;
		case "--skip": {
			const ids = value.split(",").map((id) => id.trim());
			if (ids.some((id) => !COMMIT_ID.test(id)))
				throw new Error("Use comma-separated commit ids of 7 to 40 hexadecimal characters for --skip.");
			options.history.skip = ids;
			break;
		}
	}
}

function optionValue(flag: string, value: string | undefined): string {
	if (!value || value.startsWith("--")) throw new Error(`Supply a value after ${flag}.`);
	return value;
}

const noStdin = "Supply a grid file path; standard input is not read.";

function readOption(options: CliOptions, seen: Set<string>, args: string[], index: number): number {
	const arg = args[index];
	const equal = arg.indexOf("=");
	const flag = equal < 0 ? arg : arg.slice(0, equal);
	if (!cliFlags.includes(flag)) throw new Error(`Unknown option ${flag}.`);
	if (options.command !== "history" && historyFlags.includes(flag)) throw new Error(`Use ${flag} only with history.`);
	if (flag !== "--pair" && seen.has(flag)) throw new Error(`Use ${flag} only once.`);
	seen.add(flag);
	if (flag === "--pairs-without-use") {
		if (equal !== -1) throw new Error("Use --pairs-without-use without a value.");
		options.withoutUse = true;
		return index;
	}
	applyOption(options, flag, optionValue(flag, equal < 0 ? args[++index] : arg.slice(equal + 1)));
	return index;
}

function checkArgs({ command, files, repo, pairs }: CliOptions): void {
	if (files.length !== (command === "compare" ? 2 : 1))
		throw new Error(
			command === "compare"
				? "Supply two grid files for compare: before and after."
				: `Supply one grid file for ${command}.`,
		);
	if (command === "history" && repo === undefined) throw new Error("Supply --repo for history.");
	const seen = new Set<string>();
	for (const pair of pairs) {
		const key = [...pair].sort(sortId).join(",");
		if (seen.has(key)) throw new Error(`List the pair ${key} only once with --pair.`);
		seen.add(key);
	}
}

function parseArgs(args: string[]): CliOptions {
	const [command, ...tail] = args;
	if (command === "-") throw new Error(noStdin);
	if (command !== "assess" && command !== "history" && command !== "compare")
		throw new Error("Choose the assess, history or compare command.");
	const options: CliOptions = {
		command,
		files: [],
		format: "text",
		history: { ...HISTORY_DEFAULTS },
		pairs: [],
		withoutUse: false,
	};
	const seen = new Set<string>();
	for (let i = 0; i < tail.length; i++) {
		const arg = tail[i];
		if (arg === "-") throw new Error(noStdin);
		if (arg.startsWith("-")) i = readOption(options, seen, tail, i);
		else options.files.push(arg);
	}
	checkArgs(options);
	return options;
}

function print(result: Result, format: CliOptions["format"]): number {
	if (format === "json" && "widest" in result) {
		const { pairs, widest, window } = result;
		const limit = Math.max(JSON_HISTORY_ROWS, window.top);
		console.log(
			JSON.stringify(
				{
					...result,
					pairs: pairs.slice(0, limit),
					pairsTotal: pairs.length,
					widest: widest.slice(0, limit),
					widestTotal: widest.length,
				},
				null,
				2,
			),
		);
	} else if (format === "json") console.log(JSON.stringify(result, null, 2));
	else if (result.ok) console.log(renderText(result));
	else console.error(renderText(result));
	return result.ok ? 0 : 1;
}

/** Use the whole grid for the pair comparison when it validates; otherwise say why it was left out. */
function historyGrid(text: string, parts: Grid): { grid: Grid; pairsNote?: string } {
	const full = parseGrid(text);
	if (full.ok) return { grid: full.grid };
	const rows: unknown = JSON.parse(text.replace(/^\uFEFF/, "")).requirements;
	const empty = !Array.isArray(rows) || rows.length === 0;
	return {
		grid: parts,
		pairsNote: empty
			? "the grid file has no requirements yet"
			: "the grid file does not pass assess yet; run assess to see why",
	};
}

function readGridText(file: string): { ok: true; text: string } | Failure {
	const bytes = readFileSync(file);
	try {
		return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
	} catch {
		return { ok: false, errors: [{ location: "$", message: "Save the grid as UTF-8 JSON." }] };
	}
}

function readGrid(file: string, options?: ParseOptions): ParseResult {
	const read = readGridText(file);
	return read.ok ? parseGrid(read.text, options) : read;
}

function historyHead(repo: string): void {
	try {
		execFileSync("git", ["-C", repo, "rev-parse", "--verify", "HEAD^{commit}"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: GIT_TIMEOUT,
			killSignal: "SIGKILL",
		});
	} catch (error) {
		const diagnostic = object(error) && nonempty(error.stderr) ? error.stderr : errorMessage(error);
		throw new Error(`history needs a Git repository with commits: ${diagnostic.trim().split(/\r?\n/u)[0]}`);
	}
}

function prefixedErrors(side: string, result: ParseResult): Problem[] {
	return result.ok ? [] : result.errors.map(({ location, message }) => ({ location: `${side}: ${location}`, message }));
}

function runCompare({ files, repo }: CliOptions): Comparison | Failure {
	const before = readGrid(files[0], { repo });
	const after = readGrid(files[1]);
	if (!before.ok || !after.ok)
		return { ok: false, errors: [...prefixedErrors("before", before), ...prefixedErrors("after", after)] };
	return compare(before.grid, after.grid);
}

async function runHistory(
	{ files, history, pairs, withoutUse }: CliOptions,
	repo: string,
): Promise<HistorySummary | HistoryPair | Failure> {
	const incomplete = "--pairs-without-use needs a complete, valid code grid; run assess first.";
	const requireFull = (failure: Failure): Failure => {
		if (withoutUse) throw new Error(incomplete);
		return failure;
	};
	const read = readGridText(files[0]);
	if (!read.ok) return requireFull(read);
	historyHead(repo);
	const parsed = parseGrid(read.text, { command: "history", repo });
	if (!parsed.ok) return requireFull(parsed);
	const ids = new Set(parsed.grid.parts.map(({ id }) => id));
	for (const id of pairs.flat()) {
		if (!ids.has(id)) throw new Error(`Use declared part ids for --pair; ${id} is not a part.`);
	}
	const { grid, pairsNote } = historyGrid(read.text, parsed.grid);
	if (withoutUse && pairsNote !== undefined) throw new Error(incomplete);
	const scan = { ...history, shallow: shallowBoundaries(repo), pairsNote };
	const summary = await summariseHistory(grid, readGitLog(repo, history), scan);
	return pairs.length || withoutUse ? selectPairs(grid, summary, pairs, withoutUse) : summary;
}

async function execute(options: CliOptions): Promise<Result> {
	const { command, files, repo } = options;
	if (command === "compare") return runCompare(options);
	if (command === "history" && repo !== undefined) return runHistory(options, repo);
	const parsed = readGrid(files[0], { repo });
	if (!parsed.ok) return parsed;
	return assess(parsed.grid, {
		citationsChecked: repo !== undefined,
		readCommit: repo === undefined ? undefined : gitCommitReader(repo),
	});
}

async function main(argv: string[]): Promise<number> {
	if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
		console.log(help);
		return argv.length ? 0 : 2;
	}
	let options: CliOptions;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(`${singleLine(errorMessage(error), "\\n")}\n\n${help}`);
		return 2;
	}
	try {
		return print(await execute(options), options.format);
	} catch (error) {
		console.error(singleLine(errorMessage(error), "\\n"));
		return 2;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = await main(process.argv.slice(2));
}
