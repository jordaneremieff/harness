import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classify } from "./classify.ts";
import { parseStatements } from "./shell.ts";
import { RULES } from "./shell-rules.ts";

const bash = (command: string) => classify("bash", { command });

describe("qualified output guidance", () => {
	it("preserves matcher results without incompatible cap or global-sort advice", () => {
		const fd = RULES.find((row) => row.id === "bounds.fd-uncapped");
		const cap = RULES.find((row) => row.id === "bounds.false-cap");
		assert.ok(fd);
		assert.ok(cap);
		assert.match(fd.note, /conflicts with --list-details, --exec and --exec-batch/);
		assert.match(fd.note, /streaming cap only when it preserves the requested result/);
		assert.match(cap.note, /only when the changed input preserves the task/);
		assert.match(cap.note, /Do not use that rewrite for global sorting or totals/);
		assert.doesNotMatch(cap.note, /head -n 50 before sort/);
		for (const command of ["fd -l . design", "fd . design --exec echo {}", "fd . design --exec-batch echo {}"])
			assert.ok(bash(command).includes(fd.id), command);
		const pipeline = "fd -t f -l . src docs tests | awk '{print $5, $9}' | sort -k2 | head -n 200";
		assert.deepEqual(bash(pipeline), [fd.id, cap.id]);
		for (const id of [
			"bounds.find-output-uncapped",
			"bounds.grep-recursive-uncapped",
			"bounds.ls-recursive-uncapped",
		]) {
			const row = RULES.find((entry) => entry.id === id);
			assert.ok(row);
			assert.match(row.note, /cap after global sorting or aggregation limits display, not upstream work/);
		}
	});
});

describe("rule set", () => {
	it("declares unique ids", () => {
		assert.equal(new Set(RULES.map((rule) => rule.id)).size, RULES.length);
	});

	it("records nothing for a command that matches no rule", () => {
		assert.deepEqual(bash("npm test"), []);
		assert.deepEqual(bash("rg -n pattern src/"), []);
		assert.deepEqual(bash("git ls-files extensions/"), []);
	});
});

describe("form rules", () => {});

describe("bounds rules", () => {
	it("treats a streaming head and find -quit as producer caps", () => {
		assert.deepEqual(bash("find . -type f | head -20"), ["form.find-discovery"]);
		assert.deepEqual(bash("find . -type f | ghead -20"), ["form.find-discovery"]);
		assert.deepEqual(bash("find . -name x -quit"), ["form.find-discovery"]);
	});

	it("does not treat a head behind a full-input stage as a cap", () => {
		assert.deepEqual(bash("find . -type f | sort | head -5"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
		assert.deepEqual(bash("find . | jq -s . | head -2"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
		assert.deepEqual(bash("find . | grep -c ts | head -1"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
	});

	it("does not treat tail or a buffering head as a producer cap", () => {
		assert.deepEqual(bash("find . -type f | tail -5"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
		assert.deepEqual(bash("find . | head -n -5"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
		assert.deepEqual(bash("find . | head -n +5"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
	});

	it("recognizes streaming tail and prefixed full-input commands", () => {
		assert.deepEqual(bash("find . | tail -n +5 | head -20"), ["form.find-discovery"]);
		assert.deepEqual(bash("find . | tail +5 | head -20"), ["form.find-discovery"]);
		assert.deepEqual(bash("find . | gsort | head -5"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
		assert.deepEqual(bash("find . | xargs gtail | head -2"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
	});

	it("applies output bounds to recursive grep, recursive ls, and du", () => {
		assert.deepEqual(bash("grep -rn pattern ."), ["bounds.grep-recursive-uncapped"]);
		assert.deepEqual(bash("grep -rn pattern . | head -10"), []);
		assert.deepEqual(bash("ls -R / | head -5"), ["form.ls-recursive"]);
		assert.deepEqual(bash("du -sh x | sort | head -5"), []);
		assert.deepEqual(bash("du x | sort | head -5"), ["bounds.du-uncapped", "bounds.false-cap"]);
	});

	it("treats an fd result cap as a producer bound and a depth flag as none", () => {
		assert.deepEqual(bash("fd --max-results 50 -e ts src/"), []);
		assert.deepEqual(bash("fd --max-results=50 -e ts src/"), []);
		assert.deepEqual(bash("fd -1 config ."), []);
		assert.deepEqual(bash("fd --max-results 50 . | sort | head -5"), []);
		assert.deepEqual(bash("fd --max-depth 2 -e ts src/"), ["bounds.fd-uncapped"]);
		assert.deepEqual(bash("fd -m 50 -e ts src/"), ["bounds.fd-uncapped"]);
		assert.deepEqual(bash("rg --files -m 50 src/"), ["bounds.rg-files-uncapped"]);
	});

	it("treats an awk that exits as a producer cap and one without exit as none", () => {
		assert.deepEqual(bash("git grep -n pattern | awk 'NR<=300 {print} NR==301 {exit}'"), []);
		assert.deepEqual(bash("find . -type f | awk 'NR<=300 {print} NR==301 {exit}'"), ["form.find-discovery"]);
		assert.deepEqual(bash("find . -type f | awk 'NR<=300 {print}'"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
		]);
		assert.deepEqual(bash("find . -type f | sort | awk 'NR<=5 {print} NR==6 {exit}'"), [
			"form.find-discovery",
			"bounds.find-output-uncapped",
			"bounds.false-cap",
		]);
	});

	it("leaves a usage or version request unclassified", () => {
		assert.deepEqual(bash("fd --help"), []);
		assert.deepEqual(bash("fd --version"), []);
		assert.deepEqual(bash("fd -V"), []);
		assert.deepEqual(bash("find --help"), []);
		assert.deepEqual(bash("du --help"), []);
		assert.deepEqual(bash("rg --files --help"), []);
		assert.deepEqual(bash("fd --help | rg max-results"), []);
	});

	it("applies output bounds to discovery traversals", () => {
		assert.deepEqual(bash("rg --files -g '*.ts' | wc -l"), []);
		assert.deepEqual(bash("fd -e ts | wc -l"), []);
		assert.deepEqual(bash("rg --files -g '*.ts' | cut -d/ -f2 | sort | uniq -c | sort -rn | head -20"), [
			"bounds.rg-files-uncapped",
			"bounds.false-cap",
		]);
		assert.deepEqual(bash("fd -e ts | sort | head -10"), ["bounds.fd-uncapped", "bounds.false-cap"]);
		assert.deepEqual(bash("rg --files | head -20"), []);
		assert.deepEqual(bash("fd -e ts | head -10"), []);
	});

	it("flags only an unscoped uncapped recursive search", () => {
		assert.deepEqual(bash("rg -n pattern ."), ["bounds.rg-search-uncapped"]);
		assert.deepEqual(bash("rg -n pattern"), ["bounds.rg-search-uncapped"]);
		assert.deepEqual(bash("git grep -n pattern"), ["bounds.git-grep-uncapped"]);
		assert.deepEqual(bash("rg -n pattern src/"), []);
		assert.deepEqual(bash("git grep -n pattern src/"), []);
		assert.deepEqual(bash("git grep -n pattern -- src/"), []);
		assert.deepEqual(bash("rg -m 20 -n pattern ."), []);
		assert.deepEqual(bash("rg --max-count 20 -n pattern ."), []);
		assert.deepEqual(bash("git grep -m 20 -n pattern"), []);
		assert.deepEqual(bash("rg -n pattern . | head -20"), []);
	});

	it("does not mistake pattern options or option values for search paths or caps", () => {
		for (const command of [
			"rg -e src/ -g '*.ts'",
			"rg --regexp=src/",
			"rg -neV -e src/",
			"rg -e --files",
			"rg -e --help",
			"rg -e --max-count",
			"rg --file patterns.txt -C 4",
			"rg --glob '*.ts' --ignore-file patterns.txt needle",
			"rg -- -needle",
			"rg needle . src/",
			"rg needle ././",
		])
			assert.deepEqual(bash(command), ["bounds.rg-search-uncapped"], command);
		for (const command of [
			"rg -e needle src/",
			"rg --regexp needle -g '*.ts' src/",
			"rg -nfpatterns.txt src/",
			"rg -- -needle src/",
			"rg -m20 -e needle",
			"rg --max-count=20 --regexp=needle",
			"rg -e needle -",
		])
			assert.deepEqual(bash(command), [], command);
		for (const command of [
			"git grep -ne src/ -C 4",
			"git grep -f patterns.txt -A2",
			"git grep -en -e --max-count",
			"git grep needle -- . src/",
		])
			assert.deepEqual(bash(command), ["bounds.git-grep-uncapped"], command);
		for (const command of [
			"git grep -e needle -- src",
			"git grep -e needle src/",
			"git grep -fpatterns.txt -- -src",
			"git grep -- -needle src/",
			"git grep -e needle HEAD -- src/",
		])
			assert.deepEqual(bash(command), [], command);
		assert.deepEqual(bash("rg -neV | sort | head -5"), ["bounds.rg-search-uncapped", "bounds.false-cap"]);
		assert.deepEqual(bash("rg --files --help | sort | head -5"), []);
	});

	it("keeps unsupported search forms unknown and gives tool-specific scope advice", () => {
		for (const [id, commands, example] of [
			["bounds.rg-search-uncapped", ["rg --unknown value needle", "rg -e", "rg needle $TARGET"], /rg -n pattern src\//],
			[
				"bounds.git-grep-uncapped",
				["git grep --unknown needle", "git grep needle HEAD", "git -C repo grep needle", "git grep needle -- ':!src/'"],
				/git grep -n pattern -- src\//,
			],
		] as const) {
			const rule = RULES.find((row) => row.id === id);
			assert.ok(rule);
			assert.match(rule.note, example);
			assert.match(rule.note, /per file, not traversal or total matches/);
			for (const command of commands) {
				const [statement] = parseStatements(command);
				assert.equal(rule.matches({ statement, stage: statement[0], index: 0 }), "unknown", command);
				assert.deepEqual(bash(command), [], command);
			}
		}
	});
});

describe("classification across shell structure", () => {
	it("collects and deduplicates classes from every statement", () => {
		assert.deepEqual(bash("cat a.txt && ls -R ."), ["form.ls-recursive", "bounds.ls-recursive-uncapped"]);
		assert.deepEqual(bash("cat a.txt; cat b.txt"), []);
	});

	it("classifies nested substitutions without contaminating the parent pipeline", () => {
		assert.deepEqual(bash("echo $(( cat n ))"), []);
		assert.deepEqual(bash("echo $(( $(cat n) + 1 ))"), []);
		const parameterExpansion = ["$", "{var/)/x}"].join("");
		assert.deepEqual(bash(`echo $(echo ${parameterExpansion}); cat notes.md`), []);
		assert.deepEqual(bash('jq . <<< "$(cat f.json)"\ngrep -rn secret .'), ["bounds.grep-recursive-uncapped"]);
		assert.deepEqual(bash("find . | grep -vf <(git ls-files | sort) | head -5"), ["form.find-discovery"]);
	});
});

describe("counting pipelines", () => {
	it("treats a downstream wc as an output bound", () => {
		assert.deepEqual(bash("fd -e ts . src | wc -l"), []);
		assert.deepEqual(bash("rg --files src | sort | wc -l"), []);
		assert.deepEqual(bash("fd -e ts . src | sort | head -5"), ["bounds.fd-uncapped", "bounds.false-cap"]);
	});
});
