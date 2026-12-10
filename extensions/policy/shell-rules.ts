/** Bounded command evidence. Package policy selection belongs to the catalog. */
import type { Truth } from "./data.ts";
import { redactCommand } from "./redact.ts";
import type { Stage, Statement } from "./shell.ts";

interface RuleContext {
	statement: Statement;
	stage: Stage;
	index: number;
}

export type CodeMatcher = (context: RuleContext) => Truth;

interface PredicateRule {
	id: string;
	note: string;
	matches: CodeMatcher;
}

interface ShellRule extends PredicateRule {
	key: string;
}

const READ_TOOL_NOTE = "Use the read tool for file contents, one call per file: read path=README.md.";
const READ_SLICE_NOTE =
	"Use the read tool for a file slice, one call per file: read path=src/index.ts offset=40 limit=20.";
const OUTPUT_BOUND_NOTE =
	"No recognised producer stop is present. Bound the selected input or traversal. Use a stopping streaming cap only when it preserves the task; a cap after global sorting or aggregation limits display, not upstream work.";
const FD_BOUND_NOTE =
	"fd has no recognised producer cap. For plain discovery, use --max-results N. This option conflicts with --list-details, --exec and --exec-batch. For those forms, bound the selected input or traversal. Use a streaming cap only when it preserves the requested result. A complete sorted result needs all selected input; head after sort limits display, not discovery.";
const RG_FILES_BOUND_NOTE = "Bound rg --files with | head -n 50; --max-count does not bound a file listing.";
const RG_SCOPE_NOTE =
	"Limit the search to named paths: rg -n pattern src/. A stopping output stage such as head limits display; -m limits matches per file, not traversal or total matches.";
const GIT_GREP_SCOPE_NOTE =
	"Limit the search to named paths: git grep -n pattern -- src/. A stopping output stage such as head limits display; -m limits matches per file, not traversal or total matches.";

const GREP_COMMANDS = new Set(["grep", "egrep", "fgrep"]);
const TEXT_FILTERS = new Set([...GREP_COMMANDS, "rg", "ripgrep", "ag", "ack"]);
const INLINE_SCRIPT = new Map([
	["python", "-c"],
	["python3", "-c"],
	["node", "-e"],
]);
const SCRIPT_LITERAL = /(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')/.source;
const READ_ONLY_PYTHON = new RegExp(
	`^print\\(\\s*open\\(\\s*(${SCRIPT_LITERAL})\\s*(?:,\\s*(?:"r"|'r'))?\\s*\\)\\.read\\(\\s*\\)\\s*\\)\\s*;?$`,
);
const READ_ONLY_NODE = new RegExp(
	`^(?:console\\.log|process\\.stdout\\.write)\\(\\s*require\\(\\s*(?:"(?:node:)?fs"|'(?:node:)?fs')\\s*\\)\\.readFileSync\\(\\s*(${SCRIPT_LITERAL})\\s*,\\s*(?:"utf-?8"|'utf-?8')\\s*\\)\\s*\\)\\s*;?$`,
);
const MAX_READ_SCRIPT_BYTES = 200;
const MAX_READ_SCRIPT_LINES = 2;
const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);
const HELP_FLAGS = ["help", "version", "V"];
const WHOLE_INPUT_STAGES = new Set(["sort", "wc", "tac", "shuf", "sponge", "column", "datamash"]);

function commandName(stage: Stage): string {
	const command = stage.command;
	if (/^g(?:sort|head|tail|wc|tac|shuf)$/.test(command)) return command.slice(1);
	return command;
}

function flags(stage: Stage): string[] {
	const present: string[] = [];
	for (const arg of stage.args) {
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			present.push(arg.slice(2).split("=", 1)[0]);
		} else if (arg.startsWith("-") && arg.length > 1) {
			present.push(...arg.slice(1).split(""));
		}
	}
	return present;
}

function hasFlag(stage: Stage, ...names: string[]): boolean {
	const present = flags(stage);
	return names.some((name) => present.includes(name));
}

/** True when the first value-taking letter of a short cluster is also its last. */
function shortClusterConsumesNext(arg: string, flagsWithValue: Set<string>): boolean {
	const letters = arg.slice(1);
	for (let index = 0; index < letters.length; index++) {
		if (!flagsWithValue.has(letters[index])) continue;
		return index === letters.length - 1;
	}
	return false;
}

/** True when a long option takes its value from the next argument. */
function longOptionConsumesNext(arg: string, flagsWithValue: Set<string>): boolean {
	const [name, attached] = arg.slice(2).split("=", 2);
	return flagsWithValue.has(name) && attached === undefined;
}

/** Operands that are neither flags nor values consumed by named flags. */
function operands(stage: Stage, flagsWithValue: Set<string> = new Set()): string[] {
	const result: string[] = [];
	let skipNext = false;
	let literal = false;
	for (const arg of stage.args) {
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (!literal && arg === "--") {
			literal = true;
			continue;
		}
		if (!literal && arg.startsWith("--")) {
			skipNext = longOptionConsumesNext(arg, flagsWithValue);
			continue;
		}
		if (!literal && arg.startsWith("-") && arg.length > 1) {
			skipNext = shortClusterConsumesNext(arg, flagsWithValue);
			continue;
		}
		result.push(arg);
	}
	return result;
}

function optionValue(stage: Stage, short: string, long: string): string | undefined {
	for (let index = 0; index < stage.args.length; index++) {
		const arg = stage.args[index];
		if (arg === `-${short}` || arg === `--${long}`) return stage.args[index + 1];
		if (arg.startsWith(`-${short}`) && arg.length > 2) return arg.slice(2);
		if (arg.startsWith(`--${long}=`)) return arg.slice(long.length + 3);
	}
	return undefined;
}

function isStoppingHead(stage: Stage): boolean {
	if (commandName(stage) !== "head") return false;
	const value = optionValue(stage, "n", "lines") ?? optionValue(stage, "c", "bytes");
	return value === undefined || !/^[+-]/.test(value);
}

/**
 * An awk stage that leaves its script early. It stops an upstream producer the
 * way a streaming `head` does; an awk range test without `exit` reads all input.
 */
function isStoppingAwk(stage: Stage): boolean {
	return AWK_COMMANDS.has(commandName(stage)) && stage.args.some((arg) => /(^|[\s;{])exit\b/.test(arg));
}

/** A command asked for its own usage or version, so it does not read the tree. */
function isHelpInvocation(stage: Stage): boolean {
	return hasFlag(stage, ...HELP_FLAGS);
}

function isStreamingTail(stage: Stage): boolean {
	if (commandName(stage) !== "tail") return false;
	const value = optionValue(stage, "n", "lines") ?? optionValue(stage, "c", "bytes");
	return value?.startsWith("+") === true || stage.args.some((arg) => /^\+\d+$/.test(arg));
}

function xargsChild(stage: Stage): string | undefined {
	if (stage.command !== "xargs") return undefined;
	const values = new Set([
		"a",
		"arg-file",
		"d",
		"delimiter",
		"E",
		"eof",
		"I",
		"replace",
		"L",
		"max-lines",
		"n",
		"max-args",
		"P",
		"max-procs",
		"s",
		"max-chars",
	]);
	return operands(stage, values)[0];
}

/** A stage that can consume all upstream output before a later cap runs. */
function isWholeInputStage(stage: Stage): boolean {
	const command = commandName(stage);
	if (WHOLE_INPUT_STAGES.has(command)) return true;
	if (command === "tail") return !isStreamingTail(stage);
	if (GREP_COMMANDS.has(command) && hasFlag(stage, "c", "count")) return true;
	if (command === "jq" && hasFlag(stage, "s", "slurp")) return true;
	const child = xargsChild(stage);
	if (child === undefined) return false;
	const normalizedChild = child.replace(/^g(?=sort|head|tail|wc|tac|shuf$)/, "");
	return WHOLE_INPUT_STAGES.has(normalizedChild) || normalizedChild === "tail";
}

/** A downstream stage that stops the producer, unless a full-input stage intervenes. */
/** A downstream `wc` reduces the output to counts, so the producer's volume never reaches the reader. */
function producerStopped(statement: Statement, index: number): boolean {
	if (countsOutput(statement, index)) return true;
	for (let position = index + 1; position < statement.length; position++) {
		const stage = statement[position];
		if (commandName(stage) === "head") return isStoppingHead(stage);
		if (isStoppingAwk(stage)) return true;
		if (isWholeInputStage(stage)) return false;
	}
	return false;
}

function countsOutput(statement: Statement, index: number): boolean {
	return statement.slice(index + 1).some((stage) => commandName(stage) === "wc");
}

/** A cap-shaped downstream command cannot stop the producer. */
function falseCap(statement: Statement, index: number): boolean {
	if (countsOutput(statement, index)) return false;
	let blocked = false;
	for (let position = index + 1; position < statement.length; position++) {
		const stage = statement[position];
		const command = commandName(stage);
		if (command === "tail" && !isStreamingTail(stage)) return true;
		if (command === "head") return !isStoppingHead(stage) || blocked;
		if (isStoppingAwk(stage)) return blocked;
		if (isWholeInputStage(stage)) blocked = true;
	}
	return false;
}

function isCatRead(stage: Stage): boolean {
	if (stage.command !== "cat" || stage.fromPipe || stage.fromRedirect || stage.toRedirect) return false;
	const files = operands(stage);
	return files.length === 1 && files[0] !== "-" && flags(stage).every((flag) => flag === "u");
}

function isCatPipe(stage: Stage): boolean {
	if (stage.command !== "cat" || stage.fromPipe || stage.fromRedirect || !stage.toPipe) return false;
	const files = operands(stage);
	return files.length === 1 && files[0] !== "-" && flags(stage).every((flag) => flag === "u");
}

function isSedSlice(stage: Stage): boolean {
	if (stage.command !== "sed" || !hasFlag(stage, "n") || stage.fromPipe || stage.fromRedirect || stage.toRedirect)
		return false;
	const script = stage.args.find((arg) => /^\d+\s*,\s*\d+\s*p$/.test(arg) || /^\d+p$/.test(arg));
	return (
		(script !== undefined && operands(stage, new Set(["e", "f", "expression", "file"])).length > 1) ||
		sedSuggestion(stage) !== undefined
	);
}

function isFileSlice(stage: Stage, command: "head" | "tail"): boolean {
	if (commandName(stage) !== command || stage.fromPipe || stage.fromRedirect || stage.toRedirect) return false;
	return operands(stage, new Set(["n", "c", "lines", "bytes"])).length > 0;
}

/**
 * A tail file slice that starts at an offset line: the shape the read tool
 * covers. A from-end slice (last N lines or bytes) is a slice the read tool
 * cannot give, so the harness command-line rules permit it.
 */
function isTailSliceFromStart(stage: Stage): boolean {
	if (commandName(stage) !== "tail") return false;
	const lines = optionValue(stage, "n", "lines");
	if (lines?.startsWith("+") === true) return true;
	return stage.args.some((arg) => /^\+\d+$/.test(arg));
}

/**
 * A head file slice the read tool covers: a positive line count. Byte slices
 * and all-but-last counts are slices the read tool cannot give, so the harness
 * command-line rules permit them.
 */
function isHeadSliceReadable(stage: Stage): boolean {
	if (hasFlag(stage, "c", "bytes")) return false;
	const lines = optionValue(stage, "n", "lines");
	return !(lines?.startsWith("-") === true);
}

/** Only literal, whole-file read expressions establish equivalence to the read tool. */
function isInlineScriptRead(stage: Stage): boolean {
	const flag = INLINE_SCRIPT.get(stage.command);
	if (!flag) return false;
	const position = stage.args.indexOf(flag);
	if (position === -1) return false;
	const script = (stage.args[position + 1] ?? "").trim();
	if (Buffer.byteLength(script, "utf8") > MAX_READ_SCRIPT_BYTES) return false;
	if (script.split("\n").length > MAX_READ_SCRIPT_LINES) return false;
	return (stage.command === "node" ? READ_ONLY_NODE : READ_ONLY_PYTHON).test(script);
}

function isRecursiveGrep(stage: Stage): boolean {
	return GREP_COMMANDS.has(stage.command) && hasFlag(stage, "r", "R", "recursive", "dereference-recursive");
}

function isRecursiveLs(stage: Stage): boolean {
	return stage.command === "ls" && hasFlag(stage, "R", "recursive");
}

function isDu(stage: Stage): boolean {
	return stage.command === "du" || stage.command === "gdu";
}

function hasDuScope(stage: Stage): boolean {
	if (hasFlag(stage, "files0-from")) return false;
	const paths = operands(
		stage,
		new Set(["d", "max-depth", "B", "block-size", "t", "threshold", "X", "exclude-from", "exclude"]),
	);
	return paths.length > 0 && paths.every((path) => isScopingPath(path) && path !== "~");
}

/** Summary output is bounded by explicit operands, not by the visited tree size. */
function hasDuSummary(stage: Stage): boolean {
	return hasFlag(stage, "s", "summarize") || optionValue(stage, "d", "max-depth") === "0";
}

/**
 * A path operand that scopes a search: a named path, not the current or
 * parent directory, and not a glob.
 */
function isScopingPath(path: string): boolean {
	const trimmed = path.replace(/\/+$/, "");
	return trimmed !== "" && trimmed !== "." && trimmed !== ".." && !/[*?[]/.test(trimmed);
}

const RG_SEARCH_FLAGS = new Set([
	...".abchilnopsqsuUvwxzFHIPSLNV",
	"binary",
	"case-sensitive",
	"column",
	"count",
	"count-matches",
	"crlf",
	"fixed-strings",
	"follow",
	"heading",
	"hidden",
	"ignore-case",
	"invert-match",
	"json",
	"line-number",
	"multiline",
	"no-config",
	"no-filename",
	"no-heading",
	"no-ignore",
	"no-ignore-vcs",
	"no-line-number",
	"no-messages",
	"no-unicode",
	"null",
	"only-matching",
	"pcre2",
	"quiet",
	"smart-case",
	"text",
	"trim",
	"vimgrep",
	"with-filename",
	"word-regexp",
]);
const RG_SEARCH_VALUES = new Set([
	..."ABCdEgjrTtM",
	"after-context",
	"before-context",
	"color",
	"colors",
	"context",
	"encoding",
	"engine",
	"glob",
	"iglob",
	"ignore-file",
	"max-columns",
	"max-depth",
	"max-filesize",
	"replace",
	"sort",
	"sortr",
	"threads",
	"type",
	"type-add",
	"type-clear",
	"type-not",
]);
const GIT_GREP_FLAGS = new Set([
	..."acGhHiIlLnoPpqrvwzEFW",
	"all-match",
	"and",
	"break",
	"cached",
	"column",
	"count",
	"extended-regexp",
	"fixed-strings",
	"full-name",
	"heading",
	"ignore-case",
	"index",
	"invert-match",
	"line-number",
	"no-color",
	"no-index",
	"no-recurse-submodules",
	"no-recursive",
	"not",
	"null",
	"only-matching",
	"or",
	"perl-regexp",
	"quiet",
	"recurse-submodules",
	"recursive",
	"text",
	"untracked",
	"word-regexp",
]);
const GIT_GREP_VALUES = new Set([..."ABC", "after-context", "before-context", "context", "max-depth", "threads"]);

interface SearchOperand {
	word: string;
	afterSeparator: boolean;
}
interface SearchArguments {
	positionals: SearchOperand[];
	explicitPattern: boolean;
	capped: boolean;
	files: boolean;
}
type SearchParseStatus = "unknown" | "not-search";
type SearchOptionKind = "flag" | "query" | "files" | "pattern" | "cap" | "value" | "optional" | "unknown";
interface SearchOption {
	kind: SearchOptionKind;
	attached?: string;
}

function commonSearchOption(name: string): SearchOptionKind | undefined {
	if (name === "e" || name === "f") return "pattern";
	if (name === "m" || name === "max-count") return "cap";
	if (name === "help") return "query";
}

function rgSearchOption(name: string): SearchOptionKind {
	if (name === "h" || name === "V" || name === "version" || name === "type-list") return "query";
	if (name === "regexp" || name === "file") return "pattern";
	if (name === "files") return "files";
	if (RG_SEARCH_FLAGS.has(name)) return "flag";
	return RG_SEARCH_VALUES.has(name) ? "value" : "unknown";
}

function gitGrepOption(name: string): SearchOptionKind {
	if (name === "color") return "optional";
	if (GIT_GREP_FLAGS.has(name)) return "flag";
	return GIT_GREP_VALUES.has(name) ? "value" : "unknown";
}

function searchOption(word: string, rg: boolean): SearchOption {
	const specific = rg ? rgSearchOption : gitGrepOption;
	const kindOf = (name: string) => commonSearchOption(name) ?? specific(name);
	if (word.startsWith("--")) {
		const equal = word.indexOf("=");
		const name = word.slice(2, equal < 0 ? undefined : equal);
		return {
			kind: name.length < 2 ? "unknown" : kindOf(name),
			attached: equal < 0 ? undefined : word.slice(equal + 1),
		};
	}
	for (let offset = 1; offset < word.length; offset++) {
		const kind = kindOf(word[offset]);
		if (kind === "query") return { kind };
		if (kind !== "flag") return { kind, attached: word.slice(offset + 1) || undefined };
	}
	return { kind: "flag" };
}

function consumeSearchOption(
	stage: Stage,
	index: number,
	rg: boolean,
	evidence: SearchArguments,
): number | SearchParseStatus {
	const { kind, attached } = searchOption(stage.args[index], rg);
	switch (kind) {
		case "unknown":
			return "unknown";
		case "flag":
			return attached === undefined ? index : "unknown";
		case "query":
			return attached === undefined ? "not-search" : "unknown";
		case "optional":
			return index;
		case "files":
			if (attached !== undefined) return "unknown";
			evidence.files = true;
			return index;
	}
	const valueIndex = attached === undefined ? index + 1 : index;
	if (attached === undefined && stage.argSplits?.[valueIndex] === true) return "unknown";
	const value = attached ?? stage.args[valueIndex];
	if (value === undefined || (kind === "cap" && !/^\d+$/.test(value))) return "unknown";
	evidence.explicitPattern ||= kind === "pattern";
	evidence.capped ||= kind === "cap";
	return valueIndex;
}

/** Consume option values before interpreting any positional as a pattern or path. */
function searchArguments(stage: Stage, rg: boolean): SearchArguments | SearchParseStatus {
	const result: SearchArguments = { positionals: [], explicitPattern: false, capped: false, files: false };
	let afterSeparator = false;
	for (let index = rg ? 0 : 1; index < stage.args.length; index++) {
		const word = stage.args[index];
		if (stage.argLiterals?.[index] === false) return "unknown";
		if (!afterSeparator && word === "--") {
			afterSeparator = true;
		} else if (afterSeparator || !word.startsWith("-") || word === "-") {
			result.positionals.push({ word, afterSeparator });
		} else {
			const last = consumeSearchOption(stage, index, rg, result);
			if (typeof last === "string") return last;
			index = last;
		}
	}
	return result;
}

function searchCommand(stage: Stage): Truth {
	if (stage.command === "rg") return stage.commandLiteral !== false ? true : "unknown";
	if (stage.command !== "git") return false;
	if (stage.args[0] !== "grep")
		return !isHelpInvocation(stage) && stage.args[0]?.startsWith("-") && stage.args.includes("grep")
			? "unknown"
			: false;
	if (stage.args.length === 2 && stage.args[1] === "-h") return false;
	return stage.commandLiteral === false || stage.argLiterals?.[0] === false ? "unknown" : true;
}

function unscopedPaths(paths: readonly SearchOperand[]): boolean {
	return paths.length === 0 || paths.some(({ word }) => !isScopingPath(word.replace(/^(?:\.\/)+/, "")));
}

function unscopedRg(stage: Stage, operands: readonly SearchOperand[]): boolean {
	const paths = operands.filter(({ word }) => word !== "-");
	if (!paths.length && (operands.length > 0 || stage.fromPipe || stage.fromRedirect)) return false;
	return unscopedPaths(paths);
}

function unscopedGitGrep(operands: readonly SearchOperand[]): Truth {
	const paths = operands.filter(({ afterSeparator }) => afterSeparator);
	if (operands.some(({ word }) => word.startsWith(":"))) return "unknown";
	if (paths.length) return unscopedPaths(paths);
	// Before --, Git accepts revisions as well as paths. A slash at the end cannot name a revision.
	if (operands.some(({ word }) => word !== "." && word !== ".." && !word.endsWith("/"))) return "unknown";
	return unscopedPaths(operands);
}

/** True only when a recognized search lacks both a named scope and its own output cap. */
function unboundedSearch(stage: Stage, countListings = false): Truth {
	const applicable = searchCommand(stage);
	if (applicable !== true) return applicable;
	const rg = stage.command === "rg";
	const args = searchArguments(stage, rg);
	if (args === "unknown") return "unknown";
	if (args === "not-search") return false;
	if (args.files) return countListings;
	if (!args.explicitPattern && args.positionals.length === 0) return "unknown";
	if (args.capped) return false;
	const operands = args.explicitPattern ? args.positionals : args.positionals.slice(1);
	return rg ? unscopedRg(stage, operands) : unscopedGitGrep(operands);
}

/**
 * A discovery traversal that stops itself at a result count. `fd` quits at
 * `--max-results` (`-1` is its one-result alias), so the traversal bounds its
 * own output. `rg --files` has no such flag: `--max-count` bounds matches per
 * file and a file listing matches nothing.
 */
function hasTraversalResultCap(stage: Stage): boolean {
	return stage.command === "fd" && hasFlag(stage, "max-results", "1");
}

/**
 * A filter pattern that names one variable: a bare identifier or a fully
 * anchored identifier. An open-ended pattern (prefix, alternation, or
 * inversion) selects several variables, so naming one variable cannot serve
 * that intent.
 */
function isSingleVariablePattern(pattern: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(pattern) || /^\^[A-Za-z_][A-Za-z0-9_]*\$$/.test(pattern);
}

function isGrepFile(stage: Stage): boolean {
	if (!GREP_COMMANDS.has(stage.command) || stage.fromPipe) return false;
	const values = new Set([
		"e",
		"regexp",
		"f",
		"file",
		"m",
		"max-count",
		"A",
		"after-context",
		"B",
		"before-context",
		"C",
		"context",
	]);
	const files = operands(stage, values);
	return hasFlag(stage, "e", "regexp", "f", "file") ? files.length > 0 : files.length > 1;
}

function isUncapped(statement: Statement, index: number): boolean {
	return !producerStopped(statement, index);
}

const PREDICATE_RULES: PredicateRule[] = [
	{
		id: "routing.cat-read",
		note: READ_TOOL_NOTE,
		matches: ({ stage }) => isCatRead(stage) && !stage.toPipe,
	},
	{
		id: "routing.cat-pipe",
		note: "Use the consumer's file argument or input redirection instead of a one-file cat pipe: jq . data.json.",
		matches: ({ stage }) => isCatPipe(stage),
	},
	{ id: "routing.sed-slice", note: READ_SLICE_NOTE, matches: ({ stage }) => isSedSlice(stage) },
	{
		id: "routing.head-slice",
		note: READ_SLICE_NOTE,
		matches: ({ stage }) => isFileSlice(stage, "head") && isHeadSliceReadable(stage),
	},
	{
		id: "routing.tail-slice",
		note: READ_SLICE_NOTE,
		matches: ({ stage }) => isFileSlice(stage, "tail") && isTailSliceFromStart(stage),
	},
	{
		id: "routing.inline-script-read",
		note: READ_TOOL_NOTE,
		matches: ({ stage }) => isInlineScriptRead(stage),
	},
	{
		id: "routing.grep-pipe",
		note: "Filter with rg, or narrow the producing command: git config -l | rg hook.",
		matches: ({ stage }) =>
			GREP_COMMANDS.has(stage.command) && stage.fromPipe && !hasFlag(stage, "q", "quiet", "silent"),
	},
	{
		id: "form.grep-file",
		note: "Use rg for text search, or git grep for tracked text: rg -n pattern src/.",
		matches: ({ stage }) => isGrepFile(stage),
	},
	{
		id: "form.find-discovery",
		note: "Use fd or rg --files for discovery: fd --max-results 50 -e ts src/. git ls-files lists tracked files only. For fd or rg to include ignored entries, add --no-ignore; for hidden entries, add --hidden.",
		matches: ({ stage }) => stage.command === "find",
	},
	{
		id: "form.ls-recursive",
		note: "Use rg --files or fd for a recursive listing: fd --max-results 50 . src/. For fd or rg to include ignored entries, add --no-ignore; for hidden entries, add --hidden.",
		matches: ({ stage }) => isRecursiveLs(stage),
	},
	{
		id: "form.du-traversal",
		note: "Scope the traversal to the smallest root that holds the target: du -sh dist.",
		matches: ({ stage }) => isDu(stage) && !hasDuScope(stage),
	},
	{
		id: "form.env-grep",
		note: "Use printenv NAME for one environment variable: printenv PATH.",
		matches: ({ statement, stage, index }) => {
			const later = statement.slice(index + 1);
			if (stage.command === "env") {
				if (hasFlag(stage, "a", "argv0", "S", "split-string", "help", "version")) return false;
			} else if (stage.command !== "printenv" || operands(stage).length !== 0) return false;
			const filter = later.find((candidate) => TEXT_FILTERS.has(candidate.command));
			if (filter === undefined || hasFlag(filter, "v", "invert-match")) return false;
			const pattern = operands(filter)[0];
			return pattern !== undefined && isSingleVariablePattern(pattern);
		},
	},
	{
		id: "bounds.find-output-uncapped",
		note: OUTPUT_BOUND_NOTE,
		matches: ({ statement, stage, index }) =>
			stage.command === "find" && !stage.args.includes("-quit") && isUncapped(statement, index),
	},
	{
		id: "bounds.grep-recursive-uncapped",
		note: OUTPUT_BOUND_NOTE,
		matches: ({ statement, stage, index }) => isRecursiveGrep(stage) && isUncapped(statement, index),
	},
	{
		id: "bounds.ls-recursive-uncapped",
		note: OUTPUT_BOUND_NOTE,
		matches: ({ statement, stage, index }) => isRecursiveLs(stage) && isUncapped(statement, index),
	},
	{
		id: "bounds.du-uncapped",
		note: "Limit disk-usage output to summaries of explicit targets: du -sh dist. Output limits do not bound filesystem traversal.",
		matches: ({ statement, stage, index }) => isDu(stage) && !hasDuSummary(stage) && isUncapped(statement, index),
	},
	{
		id: "bounds.rg-files-uncapped",
		note: RG_FILES_BOUND_NOTE,
		matches: ({ statement, stage, index }) => {
			if (stage.command !== "rg" || !hasFlag(stage, "files") || !isUncapped(statement, index)) return false;
			const args = searchArguments(stage, true);
			return typeof args === "string" ? (args === "unknown" ? "unknown" : false) : args.files;
		},
	},
	{
		id: "bounds.fd-uncapped",
		note: FD_BOUND_NOTE,
		matches: ({ statement, stage, index }) =>
			stage.command === "fd" && !hasTraversalResultCap(stage) && isUncapped(statement, index),
	},
	{
		id: "bounds.rg-search-uncapped",
		note: RG_SCOPE_NOTE,
		matches: ({ statement, stage, index }) =>
			stage.command === "rg" && isUncapped(statement, index) && unboundedSearch(stage),
	},
	{
		id: "bounds.git-grep-uncapped",
		note: GIT_GREP_SCOPE_NOTE,
		matches: ({ statement, stage, index }) =>
			stage.command === "git" && isUncapped(statement, index) && unboundedSearch(stage),
	},
	{
		id: "bounds.false-cap",
		note: "The downstream cap follows a full-input step and does not stop this producer early. Bound the selected input or traversal first. Move the cap before that step only when the changed input preserves the task. Do not use that rewrite for global sorting or totals.",
		matches: ({ statement, stage, index }) => {
			if (!falseCap(statement, index)) return false;
			return (
				stage.command === "find" ||
				isRecursiveGrep(stage) ||
				isRecursiveLs(stage) ||
				(isDu(stage) && !hasDuSummary(stage)) ||
				(stage.command === "fd" && !hasTraversalResultCap(stage)) ||
				unboundedSearch(stage, true)
			);
		},
	},
];

export const RULES: ShellRule[] = PREDICATE_RULES.map((rule) => ({ ...rule, key: rule.id }));

const CODE_MATCHERS = new Map(RULES.map((rule) => [rule.key, rule.matches]));

interface ReadSuggestion {
	paths: string[];
	offset?: number;
	limit?: number;
}

function sedSuggestion(stage: Stage): ReadSuggestion | undefined {
	const args = stage.args;
	if (args.length !== 3 || args[0] !== "-n" || args[2].startsWith("-")) return undefined;
	const script = args[1];
	if (!/^\d+(?:,\d+)?p$/.test(script)) return undefined;
	const [start, end = start] = script.slice(0, -1).split(",").map(Number);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return undefined;
	return { paths: [args[2]], offset: start, limit: end - start + 1 };
}

function inlineReadSuggestion(stage: Stage): ReadSuggestion | undefined {
	const flag = INLINE_SCRIPT.get(stage.command);
	if (!flag || stage.args.length !== 2 || stage.args[0] !== flag) return undefined;
	const script = stage.args[1].trim();
	const literal = (stage.command === "node" ? READ_ONLY_NODE : READ_ONLY_PYTHON).exec(script)?.[1];
	// Escaped language literals need a language decoder, not shell-word evidence.
	if (!literal || literal.includes("\\")) return undefined;
	return { paths: [literal.slice(1, -1)] };
}

function leadingLineCount(args: string[], tail: boolean): { count?: string; next: number } {
	const first = args[0] ?? "";
	if (first === "-n" || first === "--lines") return { count: args[1], next: 2 };
	if (first.startsWith("--lines=")) return { count: first.slice(8), next: 1 };
	if (first.startsWith("-n")) return { count: first.slice(2), next: 1 };
	const shorthand = tail ? /^\+\d+$/ : /^-\d+$/;
	return { count: shorthand.test(first) ? (tail ? first : first.slice(1)) : undefined, next: 1 };
}

/** One leading line-count option followed by files, with an optional explicit boundary. */
function sliceSuggestion(stage: Stage, tail: boolean): ReadSuggestion | undefined {
	const args = stage.args;
	const { count, next } = leadingLineCount(args, tail);
	let index = next;
	if (count === undefined || !(tail ? /^\+\d+$/ : /^\+?\d+$/).test(count)) return undefined;
	const value = Number(count);
	if (!Number.isSafeInteger(value) || value < 1) return undefined;
	const literalPaths = args[index] === "--";
	if (literalPaths) index++;
	const paths = args.slice(index);
	if (!paths.length || (!literalPaths && paths.some((path) => path.startsWith("-") || /^\+\d+$/.test(path))))
		return undefined;
	return tail ? { paths, offset: value } : { paths, limit: value };
}

/** Read parameters come only from the already matched stage. */
function readSuggestion(key: string, stage: Stage): ReadSuggestion | undefined {
	if (stage.commandLiteral === false || stage.shellReasons?.length || stage.argLiterals?.some((literal) => !literal))
		return undefined;
	switch (key) {
		case "routing.cat-read":
			return { paths: operands(stage) };
		case "routing.sed-slice":
			return sedSuggestion(stage);
		case "routing.head-slice":
			return sliceSuggestion(stage, false);
		case "routing.tail-slice":
			return sliceSuggestion(stage, true);
		case "routing.inline-script-read":
			return inlineReadSuggestion(stage);
		default:
			return undefined;
	}
}

/** Concrete read calls for an already matched predicate, without shell expansion. */
export function predicateSuggestions(key: string, stage: Stage): string[] {
	const suggestion = readSuggestion(key, stage);
	if (!suggestion) return [];
	const { paths, offset, limit } = suggestion;
	// Pi expands a leading tilde and strips a leading @, unlike literal shell operands.
	if (
		paths.some(
			(path) =>
				!path ||
				path === "-" ||
				/^(?:[~@]|file:\/\/)/.test(path) ||
				/[\\*?{}[\]\p{Cc}\p{Cf}\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path),
		)
	)
		return [];
	return paths.flatMap((path) => {
		const value = /^[A-Za-z0-9_./+-]+$/.test(path) ? path : JSON.stringify(path);
		const suggestion = `read path=${value}${offset === undefined ? "" : ` offset=${offset}`}${limit === undefined ? "" : ` limit=${limit}`}`;
		if (redactShell("bash", suggestion) !== suggestion) return [];
		return Buffer.byteLength(suggestion, "utf8") <= 240 ? [suggestion] : [];
	});
}

/** Resolve only predicates shipped by this installed package. */
export function resolveCodeMatcher(key: string): CodeMatcher | undefined {
	return CODE_MATCHERS.get(key);
}

export function hasCodeMatcher(key: string): boolean {
	return CODE_MATCHERS.has(key);
}

/** Search predicates recognise informational flags after they consume option values. */
export function codeMatcherStageEligible(stage: Stage, key: string): boolean {
	if (key === "bounds.rg-search-uncapped" || key === "bounds.git-grep-uncapped" || key === "bounds.rg-files-uncapped")
		return true;
	if (key === "bounds.false-cap" && (stage.command === "git" || stage.command === "rg")) return true;
	return !isHelpInvocation(stage);
}

/** Capture the command field without expansion or execution. */
export function captureShell(tool: string, input: Record<string, unknown>): string | undefined {
	if (tool !== "bash") return undefined;
	const command = input.command;
	return typeof command === "string" ? command : undefined;
}

export function redactShell(tool: string, captured: string): string {
	return tool === "bash" ? redactCommand(captured) : captured;
}
