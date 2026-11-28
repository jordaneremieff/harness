import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assess, type Grid, type HistoryCommit, parseGrid, partMapper, renderText, summariseHistory } from "./grid.mts";

const script = fileURLToPath(new URL("./grid.mts", import.meta.url));
const timeout = 5000;

function use(
	from: string,
	part: string,
	how: "import" | "build" | "runtime" = "import",
	at: string | string[] = `${from}/file.ts:2`,
) {
	return { part, how, at };
}

function part(id: string, uses: ReturnType<typeof use>[] = [], unknown: string[] = []) {
	return { id, name: id.toUpperCase(), paths: [`${id}/`], hides: `The ${id} representation`, uses, unknown };
}

function marks(parts: string[]) {
	return Object.fromEntries(parts.map((id) => [id, `${id}/file.ts:1`]));
}

function requirement(id: string, owners: string[], unknown: string[] = []) {
	return { id, text: `Do ${id}`, source: "Manual", owners: marks(owners), unknown };
}

function decision(id: string, knownBy: string[], home?: string, unknown: string[] = []) {
	return { id, name: `Decision ${id}`, knownBy: marks(knownBy), home, unknown };
}

function change(id: string, edits: string[], unknown: string[] = [], commits?: string[]) {
	return { id, text: `Change ${id}`, source: "Manual", edits: marks(edits), unknown, commits };
}

function fixture() {
	return { subject: "Fixture", parts: [part("a"), part("b"), part("c")], requirements: [requirement("R1", ["a"])] };
}

function parse(value: unknown, options?: Parameters<typeof parseGrid>[1]) {
	return parseGrid(JSON.stringify(value), options);
}

function valid(value: unknown, options?: Parameters<typeof parseGrid>[1]): Grid {
	const result = parse(value, options);
	if (!result.ok) assert.fail(JSON.stringify(result.errors));
	return result.grid;
}

async function assessed(value: unknown, options?: Parameters<typeof assess>[1]) {
	const result = await assess(valid(value), options);
	if (!result.ok) assert.fail(JSON.stringify(result.errors));
	return result;
}

function invalid(value: unknown, expected: Record<string, RegExp>, options?: Parameters<typeof parseGrid>[1]) {
	const result = parse(value, options);
	if (result.ok) assert.fail("Expected validation errors");
	assert.deepEqual(
		result.errors.map(({ location }) => location).sort(),
		Object.keys(expected).sort(),
		JSON.stringify(result.errors),
	);
	for (const { location, message } of result.errors) assert.match(message, expected[location], location);
}

function fixtureDirectory(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "decompose-grid-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function saveJson(dir: string, value: unknown, name = "grid.json"): string {
	const path = join(dir, name);
	writeFileSync(path, JSON.stringify(value));
	return path;
}

function write(dir: string, name: string, content: string) {
	const path = join(dir, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function cli(args: string[], env = process.env) {
	const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout, env });
	assert.ifError(result.error);
	return result;
}

function stdout(result: ReturnType<typeof cli>, status = 0) {
	assert.equal(result.status, status, result.stderr);
	assert.equal(result.stderr, "");
	return result.stdout;
}

function json(result: ReturnType<typeof cli>, status = 0) {
	return JSON.parse(stdout(result, status));
}

function stderr(result: ReturnType<typeof cli>, status: 1 | 2 = 2) {
	assert.equal(result.status, status, result.stdout || result.stderr);
	assert.equal(result.stdout, "");
	return result.stderr;
}

function gitEnv(dir: string): NodeJS.ProcessEnv {
	return {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
		HOME: dir,
		XDG_CONFIG_HOME: dir,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: join(dir, "absent.gitconfig"),
		GIT_AUTHOR_NAME: "Fixture Author",
		GIT_AUTHOR_EMAIL: "author@example.test",
		GIT_COMMITTER_NAME: "Fixture Committer",
		GIT_COMMITTER_EMAIL: "committer@example.test",
	};
}

function gitFixture(t: TestContext) {
	const dir = fixtureDirectory(t);
	const env = gitEnv(dir);
	const git = (args: string[], day = 1, input?: string) =>
		execFileSync("git", ["-C", dir, ...args], {
			encoding: "utf8",
			timeout,
			input,
			env: { ...env, GIT_AUTHOR_DATE: `2025-02-0${day}T12:00:00Z`, GIT_COMMITTER_DATE: `2025-02-0${day}T12:00:00Z` },
		}).trim();
	git(["init", "-q", "-b", "main", "--template="]);
	const commit = (day: number, subject: string, paths: string[]) => {
		for (const path of paths) write(dir, path, `${day}\n`);
		git(["add", "--", ...paths]);
		git(["commit", "-qm", subject], day);
		return git(["rev-parse", "HEAD"]);
	};
	return { dir, env, git, commit };
}

function historyCommits(files: string[][]): HistoryCommit[] {
	return files.map((files, i) => ({ id: String(i + 1234567), date: "2025-02-01", subject: `Commit ${i + 1}`, files }));
}

test("an ownerless part establishes layers and transitive reach; independent ties stay in declaration order", async () => {
	const independent = await assessed({
		...fixture(),
		parts: [part("c"), part("a"), part("b")],
		requirements: [requirement("R1", ["b"]), requirement("R3", ["c"]), requirement("R2", ["c"])],
	});
	assert.equal(independent.order, "independent");
	assert.equal(independent.citationsChecked, false);
	assert.deepEqual(independent.layers, [{ layer: 0, nodes: ["c", "a", "b"] }]);
	assert.deepEqual(
		independent.requirements.map(({ id }) => id),
		["R3", "R2", "R1"],
	);

	const chain = await assessed({
		...fixture(),
		parts: [part("a", [use("a", "b")]), part("b", [use("b", "c", "build")]), part("c")],
	});
	assert.equal(chain.order, "layered");
	assert.deepEqual(
		chain.layers.map(({ nodes }) => nodes),
		[["c"], ["b"], ["a"]],
	);
	assert.deepEqual(chain.parts[0].usedBy, ["b"]);
	assert.deepEqual(chain.parts[0].leanedOnBy, ["a", "b"]);
	assert.deepEqual(chain.parts[1].owns, []);
	assert.deepEqual(chain.requirements[0].cells, { c: "", b: "x", a: "O" });
});

test("requirements derive their cells from owners, uses and shared decisions", async () => {
	const result = await assessed({
		...fixture(),
		parts: [part("a", [use("a", "b"), use("a", "b", "runtime")], ["d"]), part("b"), part("c"), part("d"), part("e")],
		requirements: [requirement("R1", ["a", "b"], ["c"]), requirement("R2", ["a"]), requirement("R3", ["c"])],
		decisions: [decision("line-format", ["b", "e"], "b", ["a"]), decision("clock", ["a", "c", "d"])],
	});
	assert.deepEqual(result.requirements.find(({ id }) => id === "R1")?.cells, {
		a: "O",
		b: "Ox",
		c: "?",
		d: "?",
		e: "",
		"line-format": "x",
		clock: "x",
	});
	assert.deepEqual(result.requirements.find(({ id }) => id === "R2")?.cells, {
		a: "O",
		b: "x",
		c: "",
		d: "?",
		e: "",
		"line-format": "?",
		clock: "x",
	});
	assert.equal(result.requirements.find(({ id }) => id === "R3")?.cells["line-format"], "");
	assert.deepEqual(
		result.decisions.map(({ id }) => id),
		["clock", "line-format"],
	);
	assert.deepEqual(result.decisions[1].leanedOnBy, ["a", "b", "e"]);
	const text = renderText(result);
	assert.match(text, /^Shared decisions: 2; 1 without a home; the widest is known by 3 of 5 parts$/m);
	assert.match(text, /\| line-format \| Decision line-format \| b \| 2: b, e, a \(\?\) \| 3: a, b, e \|/);
	assert.match(text, /\| clock \| Decision clock \| none \|/);
	assert.match(text, /a \| A \| 1 \| b \(import, runtime\), d \(\?\)/);
	assert.match(text, /shared-decision clock:.*no home\nshared-decision line-format:.*home b/);
	const noUses = await assessed({ ...fixture(), decisions: [decision("schema", ["a", "b"])] });
	assert.equal(noUses.order, "independent");
	assert.deepEqual(noUses.layers, [{ layer: 0, nodes: ["a", "b", "c"] }]);
});

test("tangles retain each kind of use and distinguish cycles that need a run-time edge", async () => {
	const result = await assessed({
		...fixture(),
		parts: [
			part("a", [use("a", "b", "import", ["a/file.ts:2", "a/file.ts:3"]), use("a", "b", "build"), use("a", "e")]),
			part("b", [use("b", "a", "runtime")]),
			part("c", [use("c", "d")]),
			part("d", [use("d", "c"), use("d", "c", "runtime")]),
			part("e"),
		],
	});
	assert.deepEqual(
		result.layers.map(({ nodes }) => nodes),
		[
			["e", "c", "d"],
			["a", "b"],
		],
	);
	assert.deepEqual(
		result.tangles.map(({ parts, runtimeOnly }) => ({ parts, runtimeOnly })),
		[
			{ parts: ["a", "b"], runtimeOnly: true },
			{ parts: ["c", "d"], runtimeOnly: false },
		],
	);
	assert.equal(result.tangles[0].edges.length, 2);
	const text = renderText(result);
	assert.match(text, /Order: tangled \(2 loops among the recorded uses; 1 only when run-time uses count\)/);
	assert.match(
		text,
		/Tangle: a, b \(only when run-time uses count\)\n- a → b: import \(a\/file.ts:2; a\/file.ts:3\)\n- a → b: build/,
	);
	assert.match(text, /Tangle: c, d\n- c → d: import/);
	assert.match(text, /tangle: a, b .*\(build, import, runtime\); it closes only when run-time uses count/);
});

test("homes, width and places show scattered ownership, concentrations and unresolved cells", async () => {
	const result = await assessed({
		...fixture(),
		parts: [{ ...part("a", [], ["b"]), hides: null }, part("b"), part("c"), part("d"), part("e")],
		decisions: [
			{
				...decision("schema", ["a", "b"], undefined, ["c"]),
				knownBy: { a: ["a/file.ts:1", "a/file.ts:2"], b: "b/file.ts:1" },
			},
		],
		requirements: [
			{ ...requirement("R1", ["a", "b"], ["c"]), owners: { a: ["a/file.ts:1", "a/file.ts:2"], b: "b/file.ts:1" } },
			requirement("R2", ["a"]),
			requirement("R3", ["a"]),
		],
		changes: [
			change("B", ["a", "b"]),
			change("Z", ["a", "b"], ["e"]),
			change("C", ["a", "c", "d"]),
			{ ...change("A", ["a", "b"]), edits: { a: ["a/file.ts:1", "a/file.ts:2"], b: "b/file.ts:1" } },
		],
	});
	assert.deepEqual(result.requirements[0].owners.a, ["a/file.ts:1", "a/file.ts:2"]);
	assert.deepEqual(
		result.changes.map(({ id, width, open, places }) => [id, width, open, places]),
		[
			["C", 3, 0, 3],
			["Z", 2, 1, 2],
			["schema", 2, 1, 3],
			["A", 2, 0, 3],
			["B", 2, 0, 2],
		],
	);
	assert.deepEqual(
		result.parts.map(({ id, landings }) => [id, landings]),
		[
			["a", 4],
			["b", 3],
			["c", 1],
			["d", 1],
			["e", 0],
		],
	);
	const text = renderText(result);
	assert.match(text, /Homes: 1 of 3 requirements have several owners \(R1\).\nHomes: a owns 3 requirements\./);
	assert.match(text, /Z: Change Z .* \? \| 2 of 5, 1 open \| 2 \|/);
	assert.match(
		text,
		/wide-change C:.*\nscattered:.*\nheavy-part a: owns 3 of 3 requirements; 4 of 4 declared changes edit it\nheavy-part b:.*\nno-secret a:.*\nunsettled: 4 cells are not settled \(R1: c, Z: e, a uses b, schema: c\)\nidle e: no mark/,
	);
	const narrowGrid = await assessed({ ...fixture(), changes: [change("B", ["a", "b"])] });
	assert.ok(narrowGrid.candidates.some(({ kind }) => kind === "wide-change"));
});

test("named commits distinguish product changes, excluded-only changes and open cells", async () => {
	const ids = ["abcdef0", "abcdef1", "abcdef2"];
	const reads: string[] = [];
	const result = await assessed(
		{
			...fixture(),
			parts: [...fixture().parts, part("d"), part("e"), part("f")],
			exclude: ["*.test.ts", "fixtures/", "f/gen/"],
			changes: [change("C1", ["a", "b"], ["e"], ids), change("C2", ["a"], [], [ids[0]])],
		},
		{
			readCommit(id) {
				reads.push(id);
				return id === ids[0]
					? ["a/file.ts", "b/file.test.ts", "c/fixtures/only.ts", "d/file.ts", "e/file.ts", "unmapped", "top.test.ts"]
					: id === ids[1]
						? ["a/file.test.ts", "c/fixtures/other.ts", "f/gen/stub.ts", "unmapped"]
						: [];
			},
		},
	);
	assert.deepEqual(reads, ids);
	const [row] = result.changes;
	assert.deepEqual(row.cells, { a: "H 1/3", b: "E~ 1/3", c: "~ 2/3", d: "! 1/3", e: "?", f: "~ 1/3" });
	assert.deepEqual(row.byPart.a, { product: 1, excludedOnly: 1 });
	assert.deepEqual(row.observed, ["a", "d", "e"]);
	assert.deepEqual(row.reasonedOnly, ["b"]);
	assert.deepEqual(row.unmarked, ["d"]);
	assert.equal(row.unmappedFiles, 1);
	assert.match(renderText(result), /2 of 6, 2 open \| 2 \|/);
	assert.match(renderText(result), /unmarked C1: the named commits changed d, which the row does not mark/);
});

test("validation enforces each object's fields and history needs only its own data", () => {
	const data = {
		...fixture(),
		extra: true,
		parts: [{ ...part("a"), uses: [{ ...use("a", "b"), binding: "bad" }], surface: true }, part("b")],
		decisions: [{ ...decision("schema", ["a", "b"]), origin: "bad" }],
		constraints: [{ id: "K1", text: "Rule", source: "docs/config.md", binds: ["a"], checks: true }],
		requirements: [{ ...requirement("R1", ["a"]), evidence: true }],
		changes: [{ ...change("C1", ["a"]), date: "bad" }],
	};
	invalid(data, {
		extra: /use only: subject.*exclude.*constraints/i,
		"parts[0].surface": /use only: id, name, paths, hides, uses, unknown/i,
		"parts[0].uses[0].binding": /use only: part, how, at/i,
		"decisions[0].origin": /use only: id, name, home, knownBy, unknown/i,
		"constraints[0].checks": /use only: id, text, source, binds, check/i,
		"requirements[0].evidence": /use only: id, text, source, owners, unknown/i,
		"changes[0].date": /use only: id, text, source, edits, commits, unknown/i,
	});
	assert.deepEqual(
		valid({ ...data, requirements: null, decisions: "unfinished" }, { command: "history" }).parts[0].uses,
		[],
	);
});

test("validation enforces ids without undeclared errors from rejected ids", () => {
	invalid(
		{
			...fixture(),
			parts: [
				part("a", [use("a", "Invalid"), use("a", "BadDecision")]),
				part("Invalid"),
				{ ...part("a"), paths: ["duplicate/"] },
			],
			decisions: [decision("BadDecision", ["a", "Invalid"], "Invalid"), decision("a", ["a", "Invalid"])],
			requirements: [requirement("R1", ["a", "Invalid"]), requirement("R1", ["a"], ["BadDecision"])],
			changes: [change("C1", ["a"]), change("C1", ["a"])],
		},
		{
			"parts[1].id": /lowercase/,
			"parts[2].id": /unique/,
			"decisions[0].id": /lowercase/,
			"decisions[1].id": /unique/,
			"requirements[1].id": /unique/,
			"changes[1].id": /unique/,
		},
	);
});

test("validation requires subject, mode, minimum list sizes, paths and hides", () => {
	invalid(
		{ subject: " ", mode: "other", parts: [], requirements: [] },
		{
			subject: /non-empty/,
			mode: /"code" or "plan"/,
			parts: /at least 2/,
			requirements: /at least 1/,
		},
	);
	invalid(
		{
			...fixture(),
			parts: [
				{ ...part("a"), hides: "", paths: ["a/", "/abs", "a/../x", "a\\b", ["c:", "abs"].join("/")] },
				{ ...part("b"), paths: ["./a/"] },
				{ ...part("c"), paths: [] },
			],
		},
		{
			"parts[0].hides": /or use null/,
			"parts[0].paths[1]": /repository-relative/,
			"parts[0].paths[2]": /repository-relative/,
			"parts[0].paths[3]": /repository-relative/,
			"parts[0].paths[4]": /repository-relative/,
			"parts[1].paths[0]": /only one part/,
			"parts[2].paths": /at least 1/,
		},
	);
	assert.equal(valid(fixture()).mode, "code");
	assert.deepEqual(valid(fixture()).constraints, []);
	assert.equal(parseGrid("{").ok, false);
	invalid([], { $: /one JSON object/ });
});

test("validation checks marks, use kinds and places, list uniqueness, homes and commit syntax", () => {
	invalid(
		{
			...fixture(),
			parts: [
				{
					...part("a", [], ["a", "b", "c", "c"]),
					uses: [use("a", "a"), use("a", "b"), use("a", "b"), { part: "absent", how: "other", at: [] }, use("b", "c")],
				},
				part("b"),
				part("c"),
			],
			decisions: [
				decision("schema", ["a"], "b", ["a"]),
				{ ...decision("files", ["a", "absent"]), knownBy: { a: [null], absent: "a/file.ts:1" } },
			],
			requirements: [
				{ ...requirement("R1", ["a"], ["a", "absent"]), source: "" },
				{ ...requirement("R2", []), unknown: null },
			],
			changes: [
				{ ...change("C1", ["a", "schema"], ["a"], ["bad", "gabcdef", "a".repeat(41)]), source: null },
				change("C2", []),
			],
		},
		{
			"parts[0].uses[0].part": /cannot use itself/,
			"parts[0].uses[2]": /merge the places/i,
			"parts[0].uses[3].part": /declared part/,
			"parts[0].uses[3].how": /import.*build.*runtime/,
			"parts[0].uses[3].at": /at least 1/,
			"parts[0].uses[4].at": /inside part a/,
			"parts[0].unknown[0]": /different part/,
			"parts[0].unknown[1]": /Remove b/,
			"parts[0].unknown[2]": /Remove c/,
			"parts[0].unknown[3]": /only once/,
			"decisions[0].knownBy": /at least two parts.*hides/,
			"decisions[0].home": /listed in knownBy/,
			"decisions[0].unknown[0]": /Remove a/,
			"decisions[1].knownBy.a[0]": /non-empty/,
			"decisions[1].knownBy.absent": /declared part/,
			"requirements[0].source": /non-empty/,
			"requirements[0].unknown[0]": /Remove a/,
			"requirements[0].unknown[1]": /declared part/,
			"requirements[1].owners": /at least one owner/,
			"requirements[1].unknown": /array/,
			"changes[0].source": /non-empty/,
			"changes[0].edits.schema": /declared part/,
			"changes[0].unknown[0]": /Remove a/,
			"changes[0].commits[0]": /7 to 40 hexadecimal/,
			"changes[0].commits[1]": /7 to 40 hexadecimal/,
			"changes[0].commits[2]": /7 to 40 hexadecimal/,
			"changes[1]": /edits or unknown/,
		},
	);
});

test("citations keep note punctuation and reject joined places with a proposed list", () => {
	const cited = (evidence: unknown) => ({
		...fixture(),
		requirements: [{ ...requirement("R1", ["a"]), owners: { a: evidence } }],
	});
	const at = "requirements[0].owners.a";
	for (const punctuation of ["; ", ", "]) {
		const pieces = ["a/file.ts:1-2,4 reads a field", "a/file.ts:9 writes it"];
		const result = parse(cited(pieces.join(punctuation)));
		if (result.ok) assert.fail("Expected separate citations");
		assert.equal(result.errors[0].location, at);
		assert.ok(result.errors[0].message.includes(JSON.stringify(pieces)));
	}
	assert.ok(parse(cited("a/file.ts:1 calls f(x, y) in read/write mode; returns a result, e.g. at step 2:9")).ok);
	assert.ok(parse(cited("a/file.ts:1 calls the helper at b/file.ts:9")).ok);
	for (const text of [
		"a/file.ts:0-2",
		"a/file.ts:3-2",
		"a/file.ts:2-",
		"a/file.ts:1,,2",
		"a/file.ts:1, 2",
		"a/%2gile.ts:1",
		"a/%FF.ts",
		"a/%2E%2E/file.ts",
		"a/dir/:2",
	]) {
		invalid(cited(text), { [at]: /Invalid citation.*one-based/ });
	}
	invalid(cited([]), { [at]: /at least 1/ });
	invalid(cited(["a/file.ts", " "]), { [`${at}[1]`]: /non-empty/ });
});

test("repository checks decoded path placement, lines, directory shape and root containment", (t) => {
	const repo = fixtureDirectory(t);
	write(repo, "src/my dir/100%.ts", "first\r\nsecond\nthird");
	write(repo, "src/core/file.ts", "first\n");
	write(repo, "eslint.config.js", "const rule = 1;\n");
	symlinkSync(tmpdir(), join(repo, "src/outside"));
	const grid = {
		...fixture(),
		parts: [
			{
				...part("a", [use("a", "b", "import", ["src/my%20dir/100%25.ts:1-2,3,1", "src/my%20dir/"])]),
				paths: ["src/", "old/file.ts"],
			},
			{ ...part("b"), paths: ["src/core/"] },
		],
		exclude: ["eslint.config.js"],
		requirements: [{ ...requirement("R1", ["a"]), owners: { a: "src/my%20dir/100%25.ts" } }],
		constraints: [
			{
				id: "K1",
				text: "Use the public interface",
				source: "eslint.config.js:1",
				binds: ["a", "b"],
				check: "npm run lint",
			},
		],
	};
	const file = saveJson(repo, grid);
	const out = stdout(cli(["assess", file, "--repo", repo]));
	assert.match(out, /Cited paths and lines exist in --repo.*Whether a line supports its mark is not checked/);
	assert.match(out, /\| K1: Use the public interface \| a, b \| npm run lint \| eslint\.config\.js:1 \|/);
	assert.equal(json(cli(["assess", file, `--repo=${repo}`, "--format=json"])).citationsChecked, true);
	invalid(
		{
			...grid,
			parts: [{ ...grid.parts[0], paths: [...grid.parts[0].paths, "src", "src/my dir/100%.ts/"] }, grid.parts[1]],
			requirements: [
				{ ...requirement("R1", ["a"]), owners: { a: "src/core/" } },
				{ ...requirement("R2", ["a"]), owners: { a: ["src/my%20dir/100%25.ts:1,2-4", "src/core:1"] } },
				{ ...requirement("R3", ["a"]), owners: { a: ["src/outside", "src/missing.ts"] } },
			],
			constraints: [{ ...grid.constraints[0], source: "eslint.config.js:2" }],
		},
		{
			"parts[0].paths[2]": /End a directory prefix/,
			"parts[0].paths[3]": /Remove the trailing/,
			"requirements[0].owners.a": /belongs to b/,
			"requirements[1].owners.a[0]": /has 3 lines, not 4/,
			"requirements[1].owners.a[1]": /Remove the line number/,
			"requirements[2].owners.a[0]": /inside --repo/,
			"requirements[2].owners.a[1]": /existing file or directory/,
			"constraints[0].source": /has 1 lines, not 2/,
		},
		{ repo },
	);
	const map = partMapper([
		{ id: "outer", paths: ["src/"] },
		{ id: "nested", paths: ["src/core/"] },
		{ id: "exact", paths: ["src/core/file.ts"] },
	]);
	assert.equal(map("src/core/file.ts"), "exact");
	assert.equal(map("src/core/file.ts.bak"), "nested");
	assert.equal(map("src/core/"), "nested");
	assert.equal(map("src/core"), "outer");
	assert.equal(map("src/coreish/new.ts"), "outer");
	assert.equal(map("src"), undefined);
});

test("excluded citations name the matching pattern; constraints still cite those files", () => {
	const grid = {
		...fixture(),
		exclude: ["*.test.ts", "fixtures/", "a/generated/", "b/config.*"],
		parts: [part("a", [use("a", "b", "import", "a/fixtures/script.ts")]), part("b"), part("c")],
		decisions: [{ ...decision("entry", ["a", "b"]), knownBy: { a: "a/generated/types.ts", b: "b/config.ts" } }],
		requirements: [{ ...requirement("R1", ["c"]), owners: { c: "c/sub/unit.test.ts" } }],
		changes: [{ ...change("C1", ["a", "c"]), edits: { a: "a/deep/generated/types.ts", c: "c/generated/types.ts" } }],
		constraints: [{ id: "K", text: "Rule", source: "aside/fixtures/script.ts:2", binds: ["a"] }],
	};
	invalid(grid, {
		"parts[0].uses[0].at": /fixtures\//,
		"decisions[0].knownBy.a": /a\/generated\//,
		"decisions[0].knownBy.b": /b\/config\.\*/,
		"requirements[0].owners.c": /\*\.test\.ts/,
	});
	invalid(
		{ ...fixture(), exclude: ["", "/abs", "a..b", "a\\b"] },
		Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`exclude[${i}]`, /pattern/])),
	);
});

test("constraints require a distinct id, a source, parts and a non-empty optional check", () => {
	invalid(
		{
			...fixture(),
			constraints: [
				{ id: "K", text: "Rule", source: "docs/rule.md:0", binds: [], check: "" },
				{ id: "K", text: null, source: "", binds: ["a", "missing", "a"] },
			],
		},
		{
			"constraints[0].source": /Invalid citation/,
			"constraints[0].binds": /at least 1/,
			"constraints[0].check": /non-empty/,
			"constraints[1].id": /unique/,
			"constraints[1].text": /non-empty/,
			"constraints[1].source": /non-empty/,
			"constraints[1].binds[1]": /declared part/,
			"constraints[1].binds[2]": /only once/,
		},
	);
});

test("plan evidence is free text and omitted paths do not need a repository", async () => {
	const grid = {
		...fixture(),
		mode: "plan",
		parts: [
			{ ...part("a", [use("a", "b", "build", ["Build uses the name from the plan."])]), paths: undefined },
			{ ...part("b"), paths: [] },
		],
		requirements: [{ ...requirement("R1", ["a"]), owners: { a: "The plan assigns this to A." } }],
		constraints: [{ id: "K", text: "Rule", source: "Section 1 of the plan", binds: ["a"], check: null }],
	};
	const result = await assessed(grid, { citationsChecked: true });
	assert.equal(result.citationsChecked, false);
	assert.equal(result.order, "layered");
	assert.match(renderText(result), /Evidence: Plan mode; repository checks do not apply/);
	assert.match(renderText(result), /\| K: Rule \| a \| none \| Section 1 of the plan \|/);
	invalid(grid, { mode: /Use a code grid/ }, { command: "history" });
});

test("assessment tables escape cells and retain 40 rows and their legends", async () => {
	const result = await assessed({
		...fixture(),
		parts: [part("a"), { ...part("b"), name: "B | name\npart" }, part("c")],
		decisions: [{ ...decision("schema", ["a", "b"]), name: "Shared | schema\ncomment" }],
		requirements: Array.from({ length: 42 }, (_, i) => ({
			...requirement(`R${String(i).padStart(2, "0")}`, ["a"], ["b"]),
			text: "a | b\nnext",
		})),
		changes: [change("C1", ["a"], ["b"])],
	});
	const text = renderText(result);
	assert.match(text, /\| Requirement \| a \| b \| c \| shared: schema \|/);
	assert.ok(text.includes("| R00: a \\| b<br>next | O | ? |  | x |"));
	assert.ok(text.includes("| b | B \\| name<br>part | 0 |"));
	assert.ok(text.includes("| decision schema: Shared \\| schema<br>comment |"));
	assert.match(text, /^Requirements legend:.*A use belongs to a part/m);
	assert.match(text, /^Changes legend:.*Places their cited places/m);
	assert.match(text, /2 more rows omitted/);
	assert.equal(text.match(/^\| R\d\d:/gm)?.length, 40);
	assert.equal(result.requirements.length, 42);
});

test("history maps product paths and never lets excluded or unmapped paths trigger bulk", async () => {
	const grid = valid({
		...fixture(),
		parts: [
			...fixture().parts,
			{ ...part("d"), paths: ["d/", "tests/d/"] },
			{ ...part("e"), paths: ["e/", "a/inner/"] },
		],
		exclude: ["*.test.ts", "fixtures/", "a/gen/"],
	});
	const summary = await summariseHistory(
		grid,
		historyCommits([
			// tests/d/ holds only excluded files, and still counts as a path that matched.
			["a/file.ts", "b/file.ts", "c/file.ts", "d/file.ts", "unmapped/one", "root.test.ts", "tests/d/unit.test.ts"],
			["a/file.ts", "b/file.ts", "c/file.ts"],
			["a/file.ts", "b/file.ts", "unmapped/one"],
			["a/file.ts", "a/second.ts", "a/gen/stub.ts", "b/fixtures/data", "unmapped/one", "README.md"],
			["other/file"],
			["a/file.ts", "a/second.ts", "a/inner/file.ts", "b/file.ts", "c/file.ts", "bulk-only.ts", "c/test.test.ts"],
		]),
		{ bulk: 4, top: 1 },
	);
	assert.equal(summary.window.commits, 6);
	assert.deepEqual(summary.spread, { one: 1, two: 1, three: 1, fourOrMore: 1 });
	assert.deepEqual(summary.mapping, {
		mappedFiles: 11,
		unmappedFiles: 5,
		excludedFiles: 4,
		commitsWithNoPart: 1,
		unmappedDirectories: [
			{ directory: "unmapped", files: 3 },
			{ directory: ".", files: 1 },
			{ directory: "other", files: 1 },
		],
		topUnmappedFiles: [
			{ path: "unmapped/one", commits: 3 },
			{ path: "README.md", commits: 1 },
			{ path: "other/file", commits: 1 },
		],
		unmatchedPaths: [
			{ part: "e", path: "e/" },
			{ part: "e", path: "a/inner/" },
		],
	});
	assert.deepEqual(
		summary.bulk.largest.map(({ files, parts }) => [files, parts]),
		[[5, 4]],
	);
	assert.equal(summary.widest[0].width, 4);
	const text = renderText(summary);
	assert.match(text, /mapping: 11 mapped, 5 unmapped, 4 excluded file changes, 1 commits with no part\./);
	assert.match(text, /Paths that matched no changed file: e\/ \(e\), a\/inner\/ \(e\)/);
	assert.match(text, /5 more rows omitted/);
	assert.match(text, /… 2 more commits changed two or more parts\./);
});

test("pair excess above chance determines order and cells state all grid explanations", async () => {
	const grid = valid({
		...fixture(),
		parts: [
			part("a", [use("a", "b"), use("a", "b", "runtime")]),
			part("b", [use("b", "c", "build")]),
			part("c"),
			part("d"),
		],
		decisions: [decision("schema", ["a", "b"])],
		requirements: [requirement("R1", ["a", "b"])],
	});
	const summary = await summariseHistory(
		grid,
		historyCommits([
			["a/f", "b/f", "c/f"],
			["a/f", "b/f"],
			["a/f", "b/f"],
			["a/f"],
			["a/f"],
			["a/f"],
			["b/f"],
			["b/f"],
			["c/f", "d/f"],
			["c/f", "d/f"],
		]),
	);
	assert.deepEqual(summary.pairs[0].parts, ["c", "d"]);
	assert.equal(summary.pairs[0].count, 2);
	assert.equal(summary.pairs[0].chance, 0.6);
	const ab = summary.pairs.find(({ parts }) => parts.join() === "a,b");
	assert.equal(ab?.count, 3);
	assert.equal(ab?.chance, 3);
	assert.deepEqual(ab?.shares, [0.5, 0.6]);
	const text = renderText(summary);
	assert.match(text, /Pairs are ordered by how far.*not how strongly/);
	assert.match(text, /\| By chance \| Share of A \| Share of B \| In the grid \|/);
	assert.match(text, /\| c \| d \| 2 \| 0\.6 \| 66\.7% \| 100\.0% \| not explained \|/);
	assert.match(text, /a uses b \(import, runtime\); shared: schema; both own R1/);
	assert.match(text, /a reaches c through other parts/);
	assert.match(text, /b uses c \(build\)/);
	const partial = await summariseHistory(
		valid({ ...fixture(), requirements: null }, { command: "history" }),
		historyCommits([["a/f", "b/f"]]),
	);
	assert.equal(partial.pairs[0].grid, null);
	assert.match(renderText(partial), /Pairs were not compared with the grid/);
});

test("first-parent history sees a branch only as its merge; named commits and renames use the same mapping", (t) => {
	const { dir, env, git, commit } = gitFixture(t);
	commit(1, "Initial", ["a/file.ts"]);
	git(["checkout", "-qb", "feature"]);
	commit(2, "Feature first", ["b/\nodd\tname"]);
	commit(3, "Feature second", ["b/file.ts"]);
	git(["checkout", "-q", "main"]);
	git(["commit", "--allow-empty", "--allow-empty-message", "-qm", ""], 4);
	git(["merge", "-q", "--no-ff", "-m", "Merge", "feature"], 5);
	const merged = git(["rev-parse", "HEAD"]);
	const grid = { ...fixture(), parts: [part("a"), part("b")], changes: [change("C1", ["a"], [], [merged])] };
	const file = saveJson(dir, grid);
	const history = ["history", file, "--repo", dir, "--format=json"];
	const summary = json(cli(history, env));
	assert.equal(summary.window.commits, 3);
	assert.equal(summary.window.oldest.slice(0, 10), "2025-02-01");
	assert.equal(summary.window.newest.slice(0, 10), "2025-02-05");
	assert.equal(summary.mapping.commitsWithNoPart, 0);
	assert.equal(summary.mapping.mappedFiles, 3);
	assert.deepEqual(summary.spread, { one: 2, two: 0, three: 0, fourOrMore: 0 });
	assert.deepEqual(
		summary.parts.map(({ id, commits }: { id: string; commits: number }) => [id, commits]),
		[
			["a", 1],
			["b", 1],
		],
	);
	const filtered = json(cli([...history, "--since", "2025-02-03T00:00:00Z", "--max-commits", "1"], env));
	assert.equal(filtered.window.commits, 1);
	assert.equal(filtered.window.newest.slice(0, 10), "2025-02-05");
	assert.equal(json(cli([...history, "--max-commits=0"], env)).window.commits, 0);
	const assessArgs = ["assess", file, "--repo", dir, "--format=json"];
	assert.deepEqual(json(cli(assessArgs, env)).changes[0].cells, { a: "E", b: "!" });
	git(["mv", "b/\nodd\tname", "a/moved.ts"]);
	git(["commit", "-qm", "Rename"], 6);
	const moved = git(["rev-parse", "HEAD"]);
	const renamed = {
		...grid,
		parts: [part("a"), { ...part("b"), paths: ["b/\nodd\tname"] }],
		changes: [change("C1", ["a"], [], [moved])],
	};
	saveJson(dir, renamed);
	assert.deepEqual(json(cli([...history, "--max-commits=1"], env)).pairs[0].parts, ["a", "b"]);
	assert.deepEqual(json(cli(assessArgs, env)).changes[0].observed, ["a", "b"]);
	const missing = "0".repeat(40);
	saveJson(dir, { ...renamed, changes: [change("C1", ["a"], [], [missing])] });
	const failure = json(cli(assessArgs, env), 1);
	assert.equal(failure.errors[0].location, "changes[0].commits[0]");
	assert.ok(failure.errors[0].message.includes(missing));
});

test("shallow boundaries stay out of history and fail named commit evidence", (t) => {
	const { dir, env, git, commit } = gitFixture(t);
	commit(1, "Initial", ["a/file.ts", "b/file.ts"]);
	const boundary = commit(2, "Boundary", ["b/file.ts"]);
	commit(3, "Tip", ["a/file.ts"]);
	const clone = join(dir, "shallow copy");
	git(["clone", "-q", "--template=", "--depth", "2", pathToFileURL(dir).href, clone]);
	const file = saveJson(dir, { ...fixture(), changes: [change("C1", ["a"], [], [boundary.slice(0, 12)])] });
	const args = ["history", file, "--repo", clone, "--max-commits", "2"];
	assert.match(
		stdout(cli(args, env)),
		/limit 2 reached, older commits not read.*Shallow clone: 1 boundary commits set aside/,
	);
	const result = json(cli([...args, "--pair=a,b", "--format=json"], env));
	assert.equal(result.window.commits, 1);
	assert.equal(result.window.boundaryCommits, 1);
	assert.deepEqual(result.pairs[0].commits, []);
	const failure = json(cli(["assess", file, "--repo", clone, "--format=json"], env), 1);
	assert.equal(failure.errors[0].location, "changes[0].commits[0]");
	assert.match(failure.errors[0].message, /shallow clone.*Fetch more history or remove the id/);
});

test("pair options select the requested sections from one first-parent window", (t) => {
	const { dir, env, commit } = gitFixture(t);
	const older = commit(1, "Earlier change", ["a/file.ts", "b/file.ts"]);
	const newer = commit(2, "N".repeat(102), ["a/file.ts", "b/file.ts", "c/file.ts"]);
	const gridSkip = commit(3, "Grid skip", ["a/file.ts", "b/file.ts"]);
	commit(4, "Bulk", ["a/file.ts", "a/other.ts", "b/file.ts", "c/file.ts", "README"]);
	const cliSkip = commit(5, "CLI skip", ["a/file.ts", "b/file.ts"]);
	const grid = {
		...fixture(),
		parts: [part("a", [use("a", "b")]), part("b"), part("c")],
		skip: [gridSkip.slice(0, 7).toUpperCase()],
	};
	const file = saveJson(dir, grid);
	const args = ["history", file, `--repo=${dir}`, "--bulk=3", "--skip", `${cliSkip.slice(0, 12)},0000000`];
	const selected = [...args, "--pair=b,a", "--pair", "a,c", "--top=1"];
	const text = stdout(cli(selected, env));
	assert.match(
		text,
		/Window: 5 first-parent commits read .*skipped by request: 2; bulk: set aside 1 commits over 3 product files;/,
	);
	assert.equal(text.match(/^Subject:/gm)?.length, 1);
	assert.equal(text.match(/^Window:/gm)?.length, 1);
	assert.match(text, /\n\nCommits that changed both b and a: 2 \(in the grid: a uses b \(import\)\)/);
	assert.match(text, /… 1 more commit changed both b and a/);
	assert.match(text, /Commits that changed both a and c: 1 \(in the grid: not explained\)/);
	assert.doesNotMatch(text, /Per part:|Earlier change|Grid skip/);
	const result = json(cli([...selected, "--format=json"], env));
	assert.deepEqual(Object.keys(result).sort(), ["ok", "pairs", "subject", "window"]);
	assert.deepEqual(
		result.pairs.map(({ parts }: { parts: string[] }) => parts),
		[
			["b", "a"],
			["a", "c"],
		],
	);
	assert.deepEqual(
		result.pairs[0].commits.map(({ id, otherParts }: { id: string; otherParts: string[] }) => [id, otherParts]),
		[
			[newer.slice(0, 7), ["c"]],
			[older.slice(0, 7), []],
		],
	);
	assert.equal(result.pairs[0].commits[0].subject.length, 100);
	assert.deepEqual(result.pairs[0].grid.uses, [{ from: "a", to: "b", hows: ["import"] }]);
	const all = json(cli([...args, "--format=json"], env));
	assert.deepEqual(all.skipped.unmatched, ["0000000"]);
	assert.deepEqual(
		all.skipped.commits.map(({ id }: { id: string }) => id),
		[cliSkip, gridSkip],
	);
	const automatic = json(cli([...args, "--pairs-without-use", "--top", "3", "--format=json"], env));
	assert.deepEqual(
		automatic.pairs.map(({ parts }: { parts: string[] }) => parts),
		[
			["a", "c"],
			["b", "c"],
		],
	);
	assert.match(
		stdout(cli([...args, "--pairs-without-use", "--top", "1"], env)),
		/Every pair in the first 1 rows has a use between its parts/,
	);
	const joined = json(
		cli([...args, "--pairs-without-use", "--top", "3", "--pair=c,a", "--pair=a,b", "--format=json"], env),
	);
	assert.deepEqual(
		joined.pairs.map(({ parts }: { parts: string[] }) => parts),
		[
			["a", "c"],
			["b", "c"],
			["a", "b"],
		],
	);
	for (const flags of [
		["--pair=a,b", "--pair=b,a"],
		["--pair=a,a"],
		["--pair=a,missing"],
		["--pairs-without-use=true"],
	]) {
		assert.match(stderr(cli([...args, ...flags], env)), /--pair/);
	}
	const partial = saveJson(dir, {
		...grid,
		requirements: null,
		parts: [{ ...grid.parts[0], uses: "not ready" }, ...grid.parts.slice(1)],
	});
	assert.equal(json(cli(["history", partial, "--repo", dir, "--pair=a,c", "--format=json"], env)).pairs[0].grid, null);
	assert.match(stderr(cli(["history", partial, "--repo", dir, "--pairs-without-use"], env)), /run assess first/);
});

test("history validates skip lists and applies them before mapping or bulk counts", async () => {
	const grid = {
		...fixture(),
		skip: ["ABCDEF0", "FFFFFFF"],
		parts: [{ ...part("a"), paths: ["a/", "skipped/"] }, part("b"), part("c")],
	};
	for (const command of ["assess", "history"] as const) {
		invalid(
			{ ...grid, skip: ["abcdef0", "ABCDEF0", "abcdef", "abcdefg", "1".repeat(41), 1234567] },
			{
				"skip[1]": /only once/,
				"skip[2]": /7 to 40 hexadecimal/,
				"skip[3]": /7 to 40 hexadecimal/,
				"skip[4]": /7 to 40 hexadecimal/,
				"skip[5]": /7 to 40 hexadecimal/,
			},
			{ command },
		);
		invalid({ ...grid, skip: null }, { skip: /array/ }, { command });
	}
	const date = "2025-02-01T12:00:00-05:00";
	const commits = [
		{ id: "abcdef001", date, subject: "Mechanical format", files: ["skipped/f", "b/f", "c/f", "ignored.ts"] },
		{ id: "abcdef002", date, subject: "Mechanical move", files: ["a/f", "ignored.ts"] },
		{ id: "f00ba0001", date, subject: "Kept", files: ["b/f", "c/f"] },
	];
	const result = await summariseHistory(valid(grid), commits, { bulk: 2, skip: ["abcdef001", "abcDEF0"] });
	assert.equal(result.window.commits, 3);
	assert.equal(result.bulk.commits, 0);
	assert.equal(result.mapping.mappedFiles, 2);
	assert.equal(result.mapping.unmappedFiles, 0);
	assert.deepEqual(result.skipped.unmatched, ["FFFFFFF"]);
	assert.deepEqual(result.mapping.unmatchedPaths, [
		{ part: "a", path: "a/" },
		{ part: "a", path: "skipped/" },
	]);
	assert.match(renderText(result), /committed 2025-02-01 to 2025-02-01; skipped by request: 2/);
});

test("history caps JSON summary rows but preserves totals", (t) => {
	const { dir, env, git } = gitFixture(t);
	const parts = Array.from({ length: 22 }, (_, i) => part(`p${String(i).padStart(2, "0")}`));
	const data = Array.from({ length: 202 }, (_, i) => {
		const paths = (i === 0 ? parts : parts.slice(0, 2)).map(
			({ id }) => `M 100644 inline ${id}/file\ndata 3\n${String(i).padStart(3, "0")}`,
		);
		return [
			"commit refs/heads/main",
			`committer Fixture Committer <committer@example.test> ${1738368000 + i} +0000`,
			"data 7",
			"Fixture",
			...paths,
			"",
		].join("\n");
	});
	git(["fast-import", "--quiet"], 1, `${data.join("\n")}\ndone\n`);
	const file = saveJson(dir, { subject: "Fixture", parts });
	const args = ["history", file, "--repo", dir];
	for (const [flags, size] of [
		[[], 200],
		[["--top=201"], 201],
	] as const) {
		const result = json(cli([...args, ...flags, "--format=json"], env));
		assert.equal(result.widestTotal, 202);
		assert.equal(result.pairsTotal, 231);
		assert.equal(result.widest.length, size);
		assert.equal(result.pairs.length, size);
		assert.equal(result.widest[0].width, 22);
		assert.equal(result.pairs.find(({ parts }: { parts: string[] }) => parts.join() === "p00,p01")?.count, 202);
	}
	const text = stdout(cli([...args, "--top=201"], env));
	assert.match(text, /191 more rows omitted/);
	assert.match(text, /162 more commits changed two or more parts/);
});

test("CLI reports help, usage, file, validation and Git failures on their specified outputs", (t) => {
	const { dir: emptyRepo, env } = gitFixture(t);
	const dir = fixtureDirectory(t);
	for (const args of [["--help"], ["-h"], []]) {
		const text = stdout(cli(args), args.length ? 0 : 2);
		assert.match(text, /compare <before.json> <after.json>/);
		assert.match(text, /--pairs-without-use/);
		assert.match(text, /<path>\[:<lines>\]\[ <note>\]/);
		assert.match(text, /%20/);
		assert.match(text, /validation errors go to standard output.*standard error/);
	}
	const file = saveJson(dir, fixture());
	assert.equal(json(cli(["assess", "--format=json", file])).ok, true);
	assert.match(stderr(cli(["assess", "-"])), /Supply a grid file path; standard input is not read/);
	assert.match(stderr(cli(["assess", file, "--unknown"])), /^Unknown option --unknown\./);
	assert.match(stderr(cli(["assess", file, "--format=json", "--format", "json"])), /Use --format only once/);
	assert.match(stderr(cli(["assess", file, "extra.json"])), /Supply one grid file/);
	assert.match(stderr(cli(["assess", file, "--pair=a,b"])), /only with history/);
	assert.match(stderr(cli(["history", file, "--repo", dir, "--max-commits=20001"])), /Use an integer from 0 to 20000/);
	assert.match(stderr(cli(["history", file, "--repo", dir, "--skip=abcdef"])), /comma-separated commit ids/);
	assert.match(stderr(cli(["assess", join(dir, "absent.json"), "--format=json"])), /absent\.json/);
	for (const [repo, diagnostic] of [
		[dir, /not a git repository/i],
		[emptyRepo, /fatal:/],
	] as const) {
		const failure = stderr(cli(["history", file, "--repo", repo, "--format=json"], env)).trimEnd();
		assert.match(failure, /^history needs a Git repository with commits: /);
		assert.match(failure, diagnostic);
		assert.equal(failure.split("\n").length, 1);
	}
	const bad = saveJson(dir, { ...fixture(), subject: "", extra: true });
	assert.match(stderr(cli(["assess", bad]), 1), /^subject: .*\nextra: /);
	assert.deepEqual(
		json(cli(["assess", bad, "--format=json"]), 1).errors.map(({ location }: { location: string }) => location),
		["subject", "extra"],
	);
});

test("compare uses before widths and wording, and lists constraints that bind changed or removed parts", (t) => {
	const repo = fixtureDirectory(t);
	for (const name of ["a/file.ts", "b/file.ts", "c/file.ts", "rule.ts"]) write(repo, name, "first\nsecond\n");
	const left = {
		subject: "Before",
		parts: [part("a", [use("a", "b")]), part("b"), part("c")],
		requirements: [requirement("R1", ["a", "b"])],
		decisions: [decision("gone-schema", ["a", "c"])],
		constraints: [{ id: "K1", text: "Rule", source: "rule.ts:2", binds: ["a", "c"], check: "npm run lint" }],
		changes: [
			change("C1", ["a", "b", "c"], [], ["0000000"]),
			change("C2", ["a"]),
			change("C3", ["a"]),
			change("C4", ["b"], ["c"]),
		],
	};
	const right = {
		subject: "After",
		parts: [part("a"), part("b"), part("d")],
		requirements: [requirement("R1", ["a"])],
		decisions: [decision("new-schema", ["b", "d"])],
		changes: [
			{ ...change("C1", ["a"]), text: "Reworded" },
			change("C2", ["b", "d"]),
			change("C3", ["b"]),
			change("C5", ["d"]),
		],
	};
	const before = saveJson(repo, left, "before.json");
	const after = saveJson(repo, right, "after.json");
	const args = ["compare", before, after, "--repo", repo];
	const out = stdout(cli(args));
	assert.match(out, /Order: layered \(no loop among the recorded uses\) → independent \(no part uses another\)/);
	assert.match(out, /Requirements with several owners: 1 → 0/);
	assert.match(out, /\| C1: Change C1 \| 3 of 3 \| 1 of 3 \| -2 \|\n\| C4:/);
	assert.match(out, /\| C2: Change C2 \| 1 of 3 \| 2 of 3 \| \+1 \|/);
	assert.match(out, /\| C3: Change C3 \| 1 of 3 \| 1 of 3 \| 0 \|/);
	assert.match(out, /\| C4: Change C4 \| 1 of 3 \| absent \| {2}\|/);
	assert.match(out, /\| C5: Change C5 \| absent \| 1 of 3 \| {2}\|/);
	assert.match(
		out,
		/\| decision gone-schema:.*\| 2 of 3 \| gone \| {2}\|\n\| decision new-schema:.*\| new \| 2 of 3 \| {2}\|/,
	);
	assert.match(out, /Narrower: 1 \(C1\)\. Wider: 1 \(C2\)\. Same: 1\./);
	assert.match(out, /Parts whose records differ: a, b; removed: c; added: d/);
	assert.match(out, /Constraints that bind them:\n- K1 \(a, c\): Rule Check: npm run lint/);
	const result = json(cli([...args, "--format=json"]));
	assert.deepEqual([result.narrower, result.wider, result.same], [["C1"], ["C2"], 1]);
	assert.deepEqual(result.parts, { differing: ["a", "b"], removed: ["c"], added: ["d"] });
	assert.equal(result.constraints[0].source, "rule.ts:2");
	assert.match(
		stdout(cli(["compare", before, before])),
		/No listed change gets narrower\.\nParts whose records differ: none\nConstraints that bind them: none$/m,
	);
	assert.match(stdout(cli(["compare", after, after])), /Constraints that bind them: none recorded in the first file/);
	saveJson(repo, { ...left, subject: "" }, "before.json");
	saveJson(repo, { ...right, requirements: [] }, "after.json");
	assert.match(stderr(cli(args), 1), /^before: subject: .*\nafter: requirements: /);
	assert.deepEqual(
		json(cli([...args, "--format=json"]), 1).errors.map(({ location }: { location: string }) => location),
		["before: subject", "after: requirements"],
	);
});

function fenced(contents: string, lang: "json" | "text") {
	return [
		...contents.matchAll(new RegExp(`^\x60\x60\x60${lang}[ \\t]*\\r?\\n([\\s\\S]*?)^\x60\x60\x60[ \\t]*$`, "gm")),
	].map(([, text]) => text);
}

test("the worked example prints both assessments and the comparison, with the stated change widths", async (t) => {
	const text = readFileSync(new URL("../references/example.md", import.meta.url), "utf8");
	const grids = fenced(text, "json");
	const outputs = fenced(text, "text");
	assert.equal(grids.length, 2);
	assert.equal(outputs.length, 3);
	const expected = [
		[1, 5, 5, 3, 2, 2],
		[1, 1, 1, 1, 1, 2],
	];
	const dir = fixtureDirectory(t);
	const paths = [];
	for (const [i, input] of grids.entries()) {
		const grid = valid(JSON.parse(input));
		assert.equal(grid.mode, "plan");
		const assessment = await assess(grid);
		if (!assessment.ok) assert.fail(JSON.stringify(assessment.errors));
		assert.equal(assessment.order, "layered");
		assert.deepEqual(
			assessment.changes
				.filter(({ kind }) => kind === "declared")
				.sort((a, b) => a.id.localeCompare(b.id))
				.map(({ width }) => width),
			expected[i],
		);
		const path = saveJson(dir, JSON.parse(input), `grid-${i}.json`);
		paths.push(path);
		assert.equal(stdout(cli(["assess", path])), outputs[i]);
	}
	assert.equal(stdout(cli(["compare", ...paths])), outputs[2]);
});

test("the sample grid in the file reference validates", () => {
	const text = readFileSync(new URL("../references/grid-file.md", import.meta.url), "utf8");
	const sample = fenced(text, "json")[0];
	assert.ok(sample);
	assert.equal(valid(JSON.parse(sample)).mode, "code");
});
