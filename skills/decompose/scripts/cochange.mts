import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface Part {
	name: string;
	prefixes: string[];
}

export interface Config {
	parts: Part[];
	depth: number;
	exclude: string[];
	bulk: number;
	top: number;
	skip: string[];
	pairs: Array<[string, string]>;
}

export interface Commit {
	id: string;
	date: string;
	subject: string;
	files: string[];
}

interface Mapped extends Commit {
	parts: Map<string, number>;
}

export interface Analysis {
	read: number;
	newest: string;
	oldest: string;
	mapped: number;
	bulk: Commit[];
	skipped: number;
	noPart: number;
	parts: Array<{ part: string; commits: number; files: number }>;
	pairs: Array<{ a: string; b: string; together: number; chance: number; shareA: number; shareB: number }>;
	widest: Array<{ id: string; date: string; subject: string; parts: string[]; files: number }>;
	unmapped: Array<{ prefix: string; files: number }>;
	pairCommits: Array<{ a: string; b: string; commits: Commit[] }>;
}

export class UsageError extends Error {}

export const help = `Count which parts of a Git repository change together.

Usage: node cochange.mts --repo <dir> [options]

Options:
  --repo <dir>            Repository to read (required)
  --part <name=prefix,..> A part and its path prefixes; repeat for each part.
                          Without --part, each path's first --depth segments name its part.
  --depth <n>             Segments that name a default part (default 1)
  --exclude <prefix>      Ignore files under this prefix; repeatable (tests, docs, lockfiles)
  --since <window>        Only commits on or after 30d, 12w, 6m, 2y or YYYY-MM-DD
  --max-commits <n>       Newest first-parent commits to read (default 2000)
  --bulk <n>              Set aside commits touching more than n mapped files (default 50)
  --skip <sha>            Ignore a commit by id prefix; repeatable (mechanical edits)
  --pair <a,b>            List the commits that changed both parts; repeatable
  --top <n>               Rows per table (default 15)
  --help                  Show this help

Reads first-parent history, so a merge counts as one change. Output: the window,
per-part change counts, part pairs ranked by commits together above chance
(together minus commits(a) x commits(b) / mapped commits), the widest commits,
and unmapped paths when --part is given. Exit 1 on a Git failure, 2 on a usage error.`;

export function parseSince(value: string, now: Date): Date {
	const relative = /^(\d+)([dwmy])$/.exec(value);
	if (relative) {
		const days = Number(relative[1]) * { d: 1, w: 7, m: 30, y: 365 }[relative[2] as "d" | "w" | "m" | "y"];
		return new Date(now.getTime() - days * 86_400_000);
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
		return new Date(`${value}T00:00:00Z`);
	}
	throw new UsageError(`--since must look like 30d, 12w, 6m, 2y or YYYY-MM-DD, not "${value}"`);
}

function count(value: string, flag: string, min: number): number {
	const n = Number(value);
	if (!Number.isInteger(n) || n < min) throw new UsageError(`${flag} must be an integer of at least ${min}`);
	return n;
}

const trimSlash = (prefix: string) => prefix.replace(/^\.\//, "").replace(/\/+$/, "");

interface Parsed {
	repo?: string;
	since?: Date;
	maxCommits: number;
	config: Config;
}

function parsePart(value: string, config: Config): Part {
	const [name, list] = value.split("=", 2);
	const prefixes = (list ?? "").split(",").map(trimSlash).filter(Boolean);
	if (!name || prefixes.length === 0) throw new UsageError("--part must look like name=prefix[,prefix]");
	if (config.parts.some((part) => part.name === name)) throw new UsageError(`part ${name} is given twice`);
	return { name, prefixes };
}

function parsePair(value: string): [string, string] {
	const [a, b] = value.split(",");
	if (!a || !b) throw new UsageError("--pair must look like a,b");
	return [a, b];
}

const OPTIONS: Record<string, (parsed: Parsed, value: string, now: Date) => void> = {
	"--repo": (parsed, value) => {
		parsed.repo = value;
	},
	"--part": ({ config }, value) => {
		config.parts.push(parsePart(value, config));
	},
	"--depth": ({ config }, value) => {
		config.depth = count(value, "--depth", 1);
	},
	"--exclude": ({ config }, value) => {
		config.exclude.push(trimSlash(value));
	},
	"--since": (parsed, value, now) => {
		parsed.since = parseSince(value, now);
	},
	"--max-commits": (parsed, value) => {
		parsed.maxCommits = count(value, "--max-commits", 1);
	},
	"--bulk": ({ config }, value) => {
		config.bulk = count(value, "--bulk", 1);
	},
	"--skip": ({ config }, value) => {
		config.skip.push(value.toLowerCase());
	},
	"--pair": ({ config }, value) => {
		config.pairs.push(parsePair(value));
	},
	"--top": ({ config }, value) => {
		config.top = count(value, "--top", 1);
	},
};

export function parseArgs(argv: readonly string[], now: Date) {
	const parsed: Parsed = {
		maxCommits: 2000,
		config: { parts: [], depth: 1, exclude: [], bulk: 50, top: 15, skip: [], pairs: [] },
	};
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		const apply = OPTIONS[flag];
		if (!apply) throw new UsageError(`unknown option ${flag}`);
		if (value === undefined) throw new UsageError(`${flag} needs a value`);
		apply(parsed, value, now);
	}
	const { repo, since, maxCommits, config } = parsed;
	if (!repo) throw new UsageError("--repo is required");
	return { repo, since, maxCommits, config };
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** Names the part that owns a path: the longest matching declared prefix, or the leading segments. */
export function partOf(path: string, config: Config): string | null {
	if (config.exclude.some((prefix) => under(path, prefix))) return null;
	if (config.parts.length > 0) {
		let best: { name: string; length: number } | null = null;
		for (const part of config.parts)
			for (const prefix of part.prefixes)
				if (under(path, prefix) && (!best || prefix.length > best.length))
					best = { name: part.name, length: prefix.length };
		return best?.name ?? null;
	}
	const segments = path.split("/");
	return segments.length <= config.depth ? "(root)" : segments.slice(0, config.depth).join("/");
}

const RECORD = "\x1e";
const FIELD = "\x1f";

export function parseLog(text: string): Commit[] {
	return text
		.split(RECORD)
		.filter((record) => record.trim())
		.map((record) => {
			const [header, ...files] = record.split("\n");
			const [id, date, subject] = header.split(FIELD);
			return { id, date, subject: subject ?? "", files: [...new Set(files.filter(Boolean))] };
		});
}

export function readLog(repo: string, since: Date | undefined, maxCommits: number) {
	const git = (args: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "core.quotePath=false", ...args], {
			encoding: "utf8",
			maxBuffer: 1024 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	const args = [
		"log",
		"--first-parent",
		"-m",
		"--no-renames",
		"--name-only",
		`--format=${RECORD}%H${FIELD}%cI${FIELD}%s`,
	];
	args.push(`-n${maxCommits + 1}`);
	if (since) args.push(`--since=${since.toISOString()}`);
	const commits = parseLog(git([...args, "HEAD"]));
	const truncated = commits.length > maxCommits;
	const shallow = git(["rev-parse", "--is-shallow-repository"]).trim() === "true";
	return { commits: commits.slice(0, maxCommits), truncated, shallow };
}

const key = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);

const isExcluded = (file: string, config: Config) => config.exclude.some((prefix) => under(file, prefix));

/** Counts a commit's files per part, and lists files that no declared part owns. */
function mapFiles(commit: Commit, config: Config) {
	const parts = new Map<string, number>();
	const missing: string[] = [];
	for (const file of commit.files) {
		const part = partOf(file, config);
		if (part !== null) parts.set(part, (parts.get(part) ?? 0) + 1);
		else if (config.parts.length > 0 && !isExcluded(file, config)) missing.push(file);
	}
	return { parts, missing, files: [...parts.values()].reduce((sum, n) => sum + n, 0) };
}

function sortCommits(commits: readonly Commit[], config: Config) {
	const sorted = {
		mapped: [] as Mapped[],
		bulk: [] as Commit[],
		unmapped: new Map<string, number>(),
		skipped: 0,
		noPart: 0,
	};
	for (const commit of commits) {
		if (config.skip.some((prefix) => commit.id.startsWith(prefix))) {
			sorted.skipped++;
			continue;
		}
		const { parts, missing, files } = mapFiles(commit, config);
		if (files > config.bulk) {
			sorted.bulk.push(commit);
			continue;
		}
		for (const file of missing) {
			const prefix = file.includes("/") ? file.slice(0, file.indexOf("/")) : "(root)";
			sorted.unmapped.set(prefix, (sorted.unmapped.get(prefix) ?? 0) + 1);
		}
		if (parts.size === 0) sorted.noPart++;
		else sorted.mapped.push({ ...commit, parts });
	}
	return sorted;
}

function tally(mapped: readonly Mapped[]) {
	const perPart = new Map<string, { commits: number; files: number }>();
	const together = new Map<string, number>();
	for (const commit of mapped) {
		const names = [...commit.parts.keys()].sort();
		for (const name of names) {
			const row = perPart.get(name) ?? { commits: 0, files: 0 };
			row.commits++;
			row.files += commit.parts.get(name) ?? 0;
			perPart.set(name, row);
		}
		for (const [i, a] of names.entries())
			for (const b of names.slice(i + 1)) together.set(key(a, b), (together.get(key(a, b)) ?? 0) + 1);
	}
	return { perPart, together };
}

/** Ranks pairs by commits together above the count expected if the parts changed independently. */
function rankPairs(together: Map<string, number>, perPart: Map<string, { commits: number }>, n: number) {
	const pairs = [...together].map(([pair, both]) => {
		const [a, b] = pair.split("\0");
		const ca = perPart.get(a)?.commits ?? 0;
		const cb = perPart.get(b)?.commits ?? 0;
		return { a, b, together: both, chance: n ? (ca * cb) / n : 0, shareA: both / ca, shareB: both / cb };
	});
	return pairs.sort((x, y) => y.together - y.chance - (x.together - x.chance) || y.together - x.together);
}

export function analyse(commits: readonly Commit[], config: Config): Analysis {
	const { mapped, bulk, unmapped, skipped, noPart } = sortCommits(commits, config);
	const { perPart, together } = tally(mapped);
	return {
		read: commits.length,
		newest: commits[0]?.date ?? "",
		oldest: commits.at(-1)?.date ?? "",
		mapped: mapped.length,
		bulk,
		skipped,
		noPart,
		parts: [...perPart]
			.map(([part, row]) => ({ part, ...row }))
			.sort((x, y) => y.commits - x.commits || x.part.localeCompare(y.part)),
		pairs: rankPairs(together, perPart, mapped.length)
			.filter((pair) => pair.together >= 2)
			.slice(0, config.top),
		widest: [...mapped]
			.filter((commit) => commit.parts.size > 1)
			.sort((x, y) => y.parts.size - x.parts.size || y.files.length - x.files.length)
			.slice(0, config.top)
			.map((commit) => ({ ...commit, parts: [...commit.parts.keys()].sort(), files: commit.files.length })),
		unmapped: [...unmapped]
			.map(([prefix, files]) => ({ prefix, files }))
			.sort((x, y) => y.files - x.files)
			.slice(0, config.top),
		pairCommits: config.pairs.map(([a, b]) => ({
			a,
			b,
			commits: mapped.filter((commit) => commit.parts.has(a) && commit.parts.has(b)).slice(0, config.top * 2),
		})),
	};
}

function table(header: string[], rows: string[][]): string[] {
	const widths = header.map((cell, i) => Math.max(cell.length, ...rows.map((row) => row[i].length)));
	const line = (row: string[]) =>
		row
			.map((cell, i) => cell.padEnd(widths[i]))
			.join("  ")
			.trimEnd();
	return [line(header), ...rows.map(line)];
}

const pct = (share: number) => `${Math.round(share * 100)}%`;
const short = (commit: { id: string; date: string; subject: string }) =>
	`${commit.id.slice(0, 9)} ${commit.date.slice(0, 10)} ${commit.subject.slice(0, 100)}`;

export function format(
	result: Analysis,
	window: { truncated: boolean; shallow: boolean; since?: Date; maxCommits: number },
): string {
	const span = result.oldest ? `, ${result.oldest.slice(0, 10)} to ${result.newest.slice(0, 10)}` : "";
	const lines = [
		`Window: ${result.read} first-parent commits${span}${window.since ? ` (since ${window.since.toISOString().slice(0, 10)})` : ""}` +
			`${window.truncated ? ` (limit ${window.maxCommits} reached; older commits not read)` : ""}` +
			`${window.shallow ? " (shallow clone; history incomplete)" : ""}; ${result.mapped} mapped, ` +
			`${result.bulk.length} bulk set aside, ${result.skipped} skipped, ${result.noPart} with no part.`,
		"",
		"Parts:",
		...table(
			["Part", "Commits", "File changes"],
			result.parts.map((row) => [row.part, String(row.commits), String(row.files)]),
		),
		"",
		"Pairs by commits together above chance:",
		...(result.pairs.length
			? table(
					["Part A", "Part B", "Together", "By chance", "Share of A", "Share of B"],
					result.pairs.map((row) => [
						row.a,
						row.b,
						String(row.together),
						row.chance.toFixed(1),
						pct(row.shareA),
						pct(row.shareB),
					]),
				)
			: ["(no pair changed together twice)"]),
		"",
		"Widest commits:",
		...(result.widest.length
			? result.widest.map((commit) => `${short(commit)} [${commit.parts.length} parts: ${commit.parts.join(", ")}]`)
			: ["(no commit crossed parts)"]),
	];
	if (result.bulk.length) {
		lines.push("", "Largest bulk commits set aside:");
		for (const commit of [...result.bulk].sort((x, y) => y.files.length - x.files.length).slice(0, 5))
			lines.push(`${short(commit)} [${commit.files.length} files]`);
	}
	if (result.unmapped.length) {
		lines.push("", "Unmapped file changes by top-level path:");
		for (const row of result.unmapped) lines.push(`${row.prefix}: ${row.files}`);
	}
	for (const pair of result.pairCommits) {
		lines.push("", `Commits that changed ${pair.a} and ${pair.b}:`);
		lines.push(...(pair.commits.length ? pair.commits.map(short) : ["(none)"]));
	}
	return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const argv = process.argv.slice(2);
	if (argv.length === 0 || argv.includes("--help")) {
		console.log(help);
	} else {
		try {
			const { repo, since, maxCommits, config } = parseArgs(argv, new Date());
			const log = readLog(repo, since, maxCommits);
			console.log(format(analyse(log.commits, config), { ...log, since, maxCommits }));
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = error instanceof UsageError ? 2 : 1;
		}
	}
}
