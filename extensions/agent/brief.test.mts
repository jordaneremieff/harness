import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	briefInputProblems,
	briefPreview,
	briefPreviewText,
	briefRefusal,
	briefSourceProblems,
	briefSourceToken,
	renderBrief,
	withoutRecipientCwd,
} from "./brief.ts";

const required = {
	objective: "Document the parser.",
	endCondition: "Stop after the check passes.",
	result: "One paragraph.",
};

test("renders sourced decisions as quotes and keeps the structured brief fields", () => {
	const rendered = renderBrief({
		...required,
		objective: "  Document the parser. \n",
		purpose: " Make the examples discoverable. ",
		operator: [
			{ quote: "  Use the examples.\nKeep them short.  ", source: "  Task request! ", scope: " Examples only " },
			{ quote: "Preserve the API.", source: "Decision log.", scope: "  " },
		],
		context: [" First fact.\nSecond line.  ", "  Third fact.  "],
		sources: [" README.md existing API "],
		permitted: [" Change docs. "],
		restrictions: [" Do not change the API. "],
		checks: [" Run the example. "],
	});
	assert.match(rendered.text, /\nDocument the parser\.\n\n## Purpose\nMake the examples discoverable\./u);
	assert.match(
		rendered.text,
		/^> Use the examples\.\n> Keep them short\.\nSource: Task request! Scope: Examples only\.$/mu,
	);
	assert.match(rendered.text, /^> Preserve the API\.\nSource: Decision log\.$/mu);
	assert.match(rendered.text, /^- First fact\.\n {2}Second line\.\n- Third fact\.$/mu);
	for (const line of ["README.md existing API", "Change docs.", "Do not change the API.", "Run the example."])
		assert.ok(rendered.text.includes(`- ${line}\n`));
	assert.deepEqual(rendered.brief, {
		kind: "task",
		characters: rendered.text.length,
		sections: [
			"objective",
			"purpose",
			"operator",
			"context",
			"sources",
			"permitted",
			"restrictions",
			"checks",
			"endCondition",
			"result",
		],
	});
});

test("omits empty optional sections and counts Unicode characters", () => {
	const rendered = renderBrief({
		...required,
		kind: "task",
		objective: " Count 🧭. ",
		purpose: " \t",
		checks: [],
		operator: [],
	});
	assert.match(
		rendered.text,
		/\n## Objective\nCount 🧭\.\n\n## End condition\nStop after the check passes\.\n\n## Result\nOne paragraph\./u,
	);
	assert.doesNotMatch(rendered.text, /^## (?:Purpose|Operator decisions|Checks)$/mu);
	assert.match(rendered.text, /last message.*agent_work complete/u);
	assert.deepEqual(rendered.brief.sections, ["objective", "endCondition", "result"]);
	assert.equal(rendered.brief.characters, rendered.text.length - 1);
});

test("labels each brief kind and preserves question marks in sources and scope", () => {
	for (const [kind, direction] of [
		["lead", /full result.*exact result references/u],
		["review", /disprove it.*Give each finding a disposition/u],
		["partner", /Challenge the framing or approach/u],
		["handoff", /open references.*do not repeat finished steps/u],
	] as const) {
		const rendered = renderBrief({ ...required, kind });
		assert.equal(rendered.brief.kind, kind);
		assert.equal(rendered.text.split("\n")[0]?.toLowerCase(), `# ${kind} brief`);
		assert.match(rendered.text, direction);
	}
	assert.match(
		renderBrief({
			...required,
			operator: [{ quote: "Yes.\r\nProceed.", source: "Which thread?", scope: "This task?" }],
		}).text,
		/^> Yes\.\n> Proceed\.\nSource: Which thread\? Scope: This task\?$/mu,
	);
});

test("does not attribute an unsourced quote or a source without a quote to the operator", () => {
	const input = {
		...required,
		operator: [{ quote: "Do not attribute this." }, { source: "Decision log." }],
	};
	const { text, brief } = renderBrief(input);
	assert.match(text, /The requester supplied this brief/u);
	assert.doesNotMatch(text, /Operator decisions|Do not attribute this|Decision log/u);
	assert.ok(!brief.sections.includes("operator"));
	assert.deepEqual(briefInputProblems(input, []), [
		"operator[0].source must not be blank.",
		"operator[1].quote must not be blank.",
	]);
});

test("recognises path tokens without treating URLs, globs or prose as local files", () => {
	for (const [entry, token] of [
		["  `README.md#conventions`, setup", "README.md"],
		["<./src/index.ts:7:3> contract", "./src/index.ts"],
		["('../source.ts:7#symbol'); note", "../source.ts"],
		['"/work/docs/intro". note', "/work/docs/intro"],
		["(pkg/v1) note", undefined],
		["extensions/agent/brief.ts:192:4 parser", "extensions/agent/brief.ts"],
		["origin/main branch", undefined],
		["7447f1c9-e9c8-ccbf-29ad-4d26ea94c0e4/e7e1d7428412dc8785b75a24ea09df87 thread", undefined],
		["@earendil-works/pi-coding-agent package", undefined],
		["1.6.0 version", undefined],
		["v1.6.0 tag", undefined],
		["d425a3c61:extensions/agent/brief.ts Git object", undefined],
		["d425a3c61:extensions/agent/brief.ts:192 Git object with line", undefined],
		["extensions/agent directory", undefined],
		["./extensions/agent directory", "./extensions/agent"],
		["~/README.md reference", "~/README.md"],
		["file.a1234567", "file.a1234567"],
		["https://example.test/manual#section note", undefined],
		["git+ssh://host/repo", undefined],
		["src/*.ts", undefined],
		["file?.ts", undefined],
		["src/[a-z].ts", undefined],
		["{docs,src}/guide.md", undefined],
		["123abcd commit", undefined],
		[".gitignore", undefined],
		["file.123456789", undefined],
		["", undefined],
	] as const)
		assert.equal(briefSourceToken(entry), token, entry);
});

test("resolves sources against the recipient directory and only checks non-relative paths without it", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "brief-sources-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const child = join(cwd, "child");
	mkdirSync(child);
	writeFileSync(join(cwd, "caller.md"), "caller");
	writeFileSync(join(child, "child.md"), "child");
	const absoluteMissing = join(cwd, "missing");
	const sources = ["./child.md:1", "../caller.md", "~/", absoluteMissing, "https://example.test", "./child/*.md"];
	assert.equal(briefSourceToken("~/"), "~/");
	assert.deepEqual(briefSourceProblems({ sources: ["caller.md"] }, cwd), []);
	assert.deepEqual(briefSourceProblems({ sources: ["extensions/agent", "./extensions/agent"] }, cwd), [
		`Source path does not exist: ./extensions/agent (resolved ${join(cwd, "extensions", "agent")})`,
	]);
	assert.deepEqual(briefSourceProblems({ sources }, child), [
		`Source path does not exist: ${absoluteMissing} (resolved ${absoluteMissing})`,
	]);
	assert.deepEqual(briefSourceProblems({ sessionId: "@parser", sources: ["child.md", "caller.md"] }, child), [
		`Source path does not exist: caller.md (resolved ${join(child, "caller.md")})`,
	]);
	const missingHome = `~/missing-${cwd.split("/").at(-1)}.md`;
	assert.deepEqual(briefSourceProblems({ sources: [...sources, missingHome] }), [
		`Source path does not exist: ${absoluteMissing} (resolved ${absoluteMissing})`,
		`Source path does not exist: ${missingHome} (resolved ${join(homedir(), missingHome.slice(2))})`,
	]);
});

test("returns exact aggregate problems and a copyable preview without a repair instruction", () => {
	const input = {
		...required,
		sessionId: "@parser",
		cwd: ".",
		trust: false,
		objective: " \n",
		endCondition: "",
		result: "\t",
		context: ["ok", "  "],
		operator: [{ quote: "  ", source: "\t" }],
		sources: ["/invalid/path/brief.md"],
	};
	const fields = briefInputProblems(input, ["cwd", "trust"]);
	assert.deepEqual(fields, [
		"sessionId cannot be combined with creation fields: cwd, trust.",
		"objective must not be blank.",
		"operator[0].quote must not be blank.",
		"operator[0].source must not be blank.",
		"context[1] must not be blank.",
		"endCondition must not be blank.",
		"result must not be blank.",
	]);
	assert.deepEqual(briefInputProblems({ ...required, mode: "followUp" }, []), ["mode requires sessionId."]);
	const sources = briefSourceProblems(input, "/");
	assert.equal(
		briefRefusal(fields, sources),
		[
			...fields,
			"Source path does not exist: /invalid/path/brief.md (resolved /invalid/path/brief.md)",
			"Correct each path, or move a path that does not exist yet from sources into context.",
		].join("\n"),
	);
	const rendered = renderBrief(input);
	const preview = briefPreview(rendered, [...fields, ...sources]);
	assert.deepEqual(preview, {
		preview: true,
		brief: { ...rendered.brief, text: rendered.text },
		problems: [...fields, ...sources],
	});
	assert.equal(briefPreviewText(preview), [rendered.text, "\nNothing was sent.", ...fields, ...sources].join("\n"));
});

test("drops a cwd that names the recipient's own directory and keeps a different one for the refusal", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "brief-cwd-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "other"));
	const input = { sessionId: "agent", cwd: ".", objective: "o", endCondition: "e", result: "r" };
	const same = await withoutRecipientCwd(input, root, () => root);
	assert.equal("cwd" in same, false);
	assert.deepEqual(briefInputProblems(same, ["cwd"]), []);
	assert.equal((await withoutRecipientCwd({ ...input, cwd: "other" }, root, () => root)).cwd, "other");
	const unresolved = await withoutRecipientCwd(input, root, () => {
		throw new Error("No directory is retained for agent");
	});
	assert.deepEqual(briefInputProblems(unresolved, ["cwd"]), [
		"sessionId cannot be combined with creation fields: cwd.",
	]);
	assert.equal((await withoutRecipientCwd({ ...input, cwd: " " }, root, () => root)).cwd, " ", "a blank cwd stays");
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		withoutRecipientCwd(
			input,
			root,
			() => {
				throw new DOMException("The operation was aborted", "AbortError");
			},
			controller.signal,
		),
		{ name: "AbortError" },
		"cancellation is not a refusal of the cwd field",
	);
});
