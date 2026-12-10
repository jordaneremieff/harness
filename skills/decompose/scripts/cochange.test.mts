import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyse, type Commit, type Config, format, parseArgs, parseLog, partOf, UsageError } from "./cochange.mts";

const SCRIPT = fileURLToPath(new URL("./cochange.mts", import.meta.url));
const NOW = new Date("2026-12-01T00:00:00Z");
const base: Config = { parts: [], depth: 1, exclude: [], bulk: 50, top: 15, skip: [], pairs: [] };
const commit = (id: string, files: string[], subject = id): Commit => ({
	id,
	date: "2026-11-01T00:00:00Z",
	subject,
	files,
});

test("a path belongs to the longest declared prefix, or to its leading segments", () => {
	const declared = {
		...base,
		parts: [
			{ name: "core", prefixes: ["src"] },
			{ name: "ui", prefixes: ["src/ui", "assets"] },
		],
		exclude: ["src/ui/fixtures"],
	};
	assert.equal(partOf("src/ui/view.ts", declared), "ui");
	assert.equal(partOf("src/model.ts", declared), "core");
	assert.equal(partOf("srcx/a.ts", declared), null);
	assert.equal(partOf("src/ui/fixtures/a.json", declared), null);
	assert.equal(partOf("extensions/agent/index.ts", { ...base, depth: 2 }), "extensions/agent");
	assert.equal(partOf("README.md", base), "(root)");
});

test("pairs rank by commits together above chance, and bulk and skipped commits stay out", () => {
	const commits = [
		commit("a1", ["a/x", "b/x"]),
		commit("a2", ["a/y", "b/y"]),
		commit("a3", ["a/z", "b/z"]),
		commit("c1", ["c/x"]),
		commit("c2", ["c/y", "a/x"]),
		commit(
			"big",
			Array.from({ length: 5 }, (_, i) => `d/${i}`),
		),
		commit("mech", ["a/x", "b/x", "c/x"]),
	];
	const result = analyse(commits, { ...base, bulk: 4, skip: ["mech"], pairs: [["a", "b"]] });
	assert.equal(result.mapped, 5);
	assert.equal(result.bulk.length, 1);
	assert.equal(result.skipped, 1);
	assert.deepEqual(
		result.parts.map((row) => [row.part, row.commits]),
		[
			["a", 4],
			["b", 3],
			["c", 2],
		],
	);
	assert.deepEqual([result.pairs[0].a, result.pairs[0].b, result.pairs[0].together], ["a", "b", 3]);
	assert.equal(result.pairs[0].chance, (4 * 3) / 5);
	assert.equal(result.pairs.length, 1, "a pair seen once is not listed");
	assert.deepEqual(
		result.pairCommits[0].commits.map((c) => c.id),
		["a1", "a2", "a3"],
	);
	assert.match(format(result, { truncated: false, shallow: false, maxCommits: 10 }), /a\s+b\s+3\s+2\.4\s+75%\s+100%/);
});

test("declared parts report unmapped paths that are not excluded", () => {
	const result = analyse([commit("x", ["src/a.ts", "docs/b.md", "tools/c.ts"])], {
		...base,
		parts: [{ name: "core", prefixes: ["src"] }],
		exclude: ["docs"],
	});
	assert.deepEqual(result.unmapped, [{ prefix: "tools", files: 1 }]);
});

test("arguments are validated before any Git call", () => {
	assert.throws(() => parseArgs(["--depth", "2"], NOW), UsageError);
	assert.throws(() => parseArgs(["--repo", ".", "--part", "core"], NOW), UsageError);
	assert.throws(() => parseArgs(["--repo", ".", "--since", "soon"], NOW), UsageError);
	const parsed = parseArgs(["--repo", ".", "--part", "core=src/,lib", "--since", "30d"], NOW);
	assert.deepEqual(parsed.config.parts, [{ name: "core", prefixes: ["src", "lib"] }]);
	assert.equal(parsed.since?.toISOString(), "2026-11-01T00:00:00.000Z");
});

test("parses the log record format with a subject that contains separators", () => {
	const text =
		"\x1eabc\x1f2026-11-01T00:00:00Z\x1ffix: a | b\n\na/x\na/x\nb/y\n\x1edef\x1f2026-10-01T00:00:00Z\x1fempty\n";
	assert.deepEqual(parseLog(text), [
		{ id: "abc", date: "2026-11-01T00:00:00Z", subject: "fix: a | b", files: ["a/x", "b/y"] },
		{ id: "def", date: "2026-10-01T00:00:00Z", subject: "empty", files: [] },
	]);
});

test("reads first-parent history of a real repository", async (t) => {
	const repo = await mkdtemp(join(tmpdir(), "cochange-"));
	t.after(() => rm(repo, { recursive: true, force: true }));
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
			stdio: "ignore",
		});
	const change = async (files: string[], message: string) => {
		for (const file of files) {
			await mkdir(dirname(join(repo, file)), { recursive: true });
			await writeFile(join(repo, file), `${message}\n`);
		}
		git("add", "-A");
		git("commit", "-q", "-m", message);
	};
	git("init", "-q", "-b", "main");
	await change(["a/one.ts", "b/one.ts"], "first");
	await change(["a/two.ts", "b/two.ts"], "second");
	await change(["c/one.ts"], "third");
	const output = await new Promise<string>((resolve, reject) =>
		execFile(process.execPath, [SCRIPT, "--repo", repo, "--pair", "a,b"], (error, stdout) =>
			error ? reject(error) : resolve(stdout),
		),
	);
	assert.match(output, /Window: 3 first-parent commits/);
	assert.match(output, /a\s+b\s+2/);
	assert.match(output, /Commits that changed a and b:[\n][0-9a-f]{9} [0-9-]{10} second/);
});
