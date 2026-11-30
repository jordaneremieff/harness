import assert from "node:assert/strict";
import { execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hookContent, installHook, pushRanges, scanRange, scanText } from "./publication-scan.mts";

const script = fileURLToPath(new URL("./publication-scan.mts", import.meta.url));
// Imported installer calls must use the same isolated Git configuration as fixture commits.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

// Envelope openings are assembled from fragments so this file retains none verbatim.
const opening = (name: string, attributes = ""): string => ["<", "agent", "-", name, attributes].join("");

function repository(initialText = "plain\n"): {
	root: string;
	git: (...args: string[]) => string;
	runGit: (...args: string[]) => SpawnSyncReturns<string>;
} {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "publication-scan-")));
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.com",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.com",
	};
	const git = (...args: string[]) =>
		execFileSync("git", ["commit", "merge"].includes(args[0]) ? ["-c", "core.hooksPath=/dev/null", ...args] : args, {
			cwd: root,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-q", "-b", "main");
	writeFileSync(join(root, "ok.txt"), initialText);
	git("add", ".");
	git("commit", "-q", "-m", "Initial");
	const runGit = (...args: string[]) => spawnSync("git", args, { cwd: root, env, encoding: "utf8", timeout: 15_000 });
	return { root, git, runGit };
}

test("signature rules flag secrets and personal paths without reporting the matched text", () => {
	assert.equal(scanText(`const token = 'ghp_${"a".repeat(36)}';`)?.rule, "credential");
	assert.equal(scanText(["see /", "Users/someone/notes.md"].join(""))?.rule, "personal-path");
	assert.equal(scanText(["-----BEGIN OPENSSH ", "PRIVATE KEY-----"].join(""))?.rule, "private-key");
	assert.equal(scanText(["<agent-", "efforts>"].join(""))?.rule, "session-transcript");
	assert.equal(scanText("ordinary source\nwith /usr/local/bin\n"), undefined);
});

test("every recognised envelope name matches bare and attributed opening tags", () => {
	for (const name of ["request-context", "request-route", "efforts", "preferences"]) {
		assert.equal(scanText(`${opening(name)}>`)?.rule, "session-transcript");
		assert.equal(scanText(`${opening(name, " host=\"fixture\" origin='test'")}>`)?.rule, "session-transcript");
		assert.equal(scanText(`${opening(name, '\thost="fixture"')}>`)?.rule, "session-transcript");
	}
	assert.equal(scanText(`${opening("request-route")}>`)?.line, 1);
	assert.equal(scanText(`\t${opening("request-context", " kind='header'")}>`)?.rule, "session-transcript");
});

test("envelope openings match indentation, tabs, CRLF and quoted attributes", () => {
	const route = opening("request-route");
	assert.equal(scanText(`  ${route}>`)?.rule, "session-transcript");
	assert.equal(scanText(`\t\t${route}>`)?.rule, "session-transcript");
	assert.equal(scanText(`${route} scope="worktree">`)?.rule, "session-transcript");
	assert.equal(scanText(`${route} scope='worktree'>`)?.rule, "session-transcript");
	assert.equal(scanText(`${route} scope="worktree" depth=2 sealed>`)?.rule, "session-transcript");
	assert.equal(scanText(`\t${route} scope='worktree'\r\n`)?.rule, "session-transcript");
	assert.equal(scanText(["intro", `${route} scope="worktree">`].join("\r\n"))?.line, 2);
});

test("a header that continues over several lines is a signature at its first line", () => {
	const route = opening("request-route");
	assert.equal(scanText([`${route} scope="worktree"`, ' depth="2"', ">"].join("\n"))?.line, 1);
	assert.equal(scanText([`${route} `, 'scope="worktree"', ">"].join("\n"))?.line, 1);
	assert.equal(scanText(["intro", `\t${route} scope="worktree"`, ' depth="1">'].join("\r\n"))?.line, 2);
});

test("LF and CRLF immediately after an envelope name retain its opening line", () => {
	for (const name of ["request-context", "request-route", "efforts", "preferences"]) {
		for (const newline of ["\n", "\r\n"]) {
			const header = `${opening(name)}${newline} host="fixture">${newline}`;
			assert.deepEqual(scanText(header), { line: 1, rule: "session-transcript" });
			assert.deepEqual(scanText(`intro${newline}${header}`), { line: 2, rule: "session-transcript" });
			assert.equal(scanText(`${opening(`${name}-extra`)}${newline}>`), undefined);
			assert.equal(scanText(`inline ${header}`), undefined);
			assert.equal(scanText(`${opening(name.toUpperCase())}${newline}>`), undefined);
		}
		assert.equal(scanText(opening(name)), undefined);
	}
});

test("line terminators preserve credential, key and personal-path line reports", () => {
	const signatures = [
		{ rule: "credential", text: `ghp_${"a".repeat(36)}` },
		{ rule: "private-key", text: ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"].join("") },
		{ rule: "personal-path", text: ["/", "Users/fixture/private"].join("") },
	];
	for (const { rule, text } of signatures) {
		for (const newline of ["\n", "\r\n"]) {
			assert.deepEqual(scanText(["plain", text, "last", ""].join(newline)), { line: 2, rule });
		}
	}
});

test("longer names and ordinary tags are not envelope signatures", () => {
	for (const name of ["request-context-archive", "request-routes", "efforts-by-day", "preferences_extra"]) {
		assert.equal(scanText(`${opening(name)}>`), undefined);
	}
	assert.equal(scanText(`${opening("efforts")}s>`), undefined);
	assert.equal(scanText("agent-efforts>\n"), undefined);
	assert.equal(scanText("\t<div>\n"), undefined);
	assert.equal(scanText('  <span class="note">\n'), undefined);
	assert.equal(scanText("\t<section id='main'>\n"), undefined);
});

test("a range scan covers commit messages and changed blobs, and a clean range passes", async (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = git("rev-parse", "HEAD");
	writeFileSync(join(root, "leak.txt"), `key=${["sk-", "ant-"].join("")}${"b".repeat(40)}\n`);
	git("add", ".");
	git("commit", "-q", "-m", "Add config");
	writeFileSync(join(root, "ok.txt"), "more\n");
	git("commit", "-q", "-am", ["Notes at /", "home/person/private"].join(""));
	const findings = await scanRange(root, [`${base}..HEAD`]);
	assert.equal(findings.length, 2);
	assert.match(findings[0], /commit message line 1: personal-path/);
	assert.match(findings[1], /"leak\.txt":1: credential/);
	assert.ok(findings.every((finding) => !finding.includes("sk-ant") && !finding.includes("/home/person")));
	assert.deepEqual(await scanRange(root, [`${base}..${base}`]), []);
	const refused = spawnSync(process.execPath, [script, `${base}..HEAD`], { cwd: root, encoding: "utf8" });
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /Publication refused/);
});

test("a range scan finds envelope signatures without echoing attributes", async (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = git("rev-parse", "HEAD");
	const blobOpening = opening("request-route", ' scope="fixture-blob-marker"');
	writeFileSync(join(root, "envelope.txt"), `${blobOpening}>\nbody\n`);
	git("add", ".");
	const messageOpening = opening("preferences", " origin='fixture-message-marker'");
	git("commit", "-q", "-m", ["Retained session", `${messageOpening}>`].join("\n"));
	const findings = await scanRange(root, [`${base}..HEAD`]);
	assert.equal(findings.length, 2);
	assert.match(findings[0], /commit message line 2: session-transcript/);
	assert.match(findings[1], /"envelope\.txt":1: session-transcript/);
	for (const finding of findings) {
		assert.equal(finding.includes("fixture-blob-marker"), false);
		assert.equal(finding.includes("fixture-message-marker"), false);
		assert.equal(finding.includes("agent-"), false);
	}
});

test("root commits scan both clean and flagged content", async (t) => {
	const clean = repository();
	const flagged = repository(["/", "home/fixture/private\n"].join(""));
	t.after(() => {
		rmSync(clean.root, { recursive: true, force: true });
		rmSync(flagged.root, { recursive: true, force: true });
	});
	assert.deepEqual(await scanRange(clean.root, ["HEAD"]), []);
	const findings = await scanRange(flagged.root, ["HEAD"]);
	assert.equal(findings.length, 1);
	assert.match(findings[0], /"ok\.txt":1: personal-path/);
});

test("merge resolutions scan each result path once across parents", async (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = git("rev-parse", "HEAD");
	git("checkout", "-qb", "other");
	writeFileSync(join(root, "ok.txt"), "other\n");
	git("commit", "-qam", "Other change");
	git("checkout", "-q", "main");
	writeFileSync(join(root, "ok.txt"), "main\n");
	git("commit", "-qam", "Main change");
	assert.throws(() => git("merge", "other"));
	writeFileSync(join(root, "ok.txt"), "clean resolution\n");
	git("add", "ok.txt");
	git("commit", "-qm", "Resolve conflict");
	assert.deepEqual(await scanRange(root, [`${base}..HEAD`]), []);
	writeFileSync(join(root, "ok.txt"), ["/", "home/fixture/private\n"].join(""));
	git("commit", "--amend", "-qam", "Resolve conflict");
	const findings = await scanRange(root, [`${base}..HEAD`]);
	assert.equal(findings.length, 1);
	assert.match(findings[0], /"ok\.txt":1: personal-path/);
});

test("rename destinations and unusual paths use exact blob identities", async (t) => {
	const { root, git } = repository(["/", "home/fixture/private\n"].join(""));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = ':odd\n\t"name.txt';
	git("mv", "--", "ok.txt", path);
	git("-c", "diff.renames=true", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Rename file");
	const findings = await scanRange(root, ["HEAD^..HEAD"]);
	assert.equal(findings.length, 1);
	assert.ok(findings[0].includes(`:${JSON.stringify(path)}:1: personal-path`));
	assert.equal(findings[0].includes("\n"), false);
});

test("type changes scan new blobs and skip gitlink objects", async (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const commit = git("rev-parse", "HEAD");
	git("update-index", "--add", "--cacheinfo", `160000,${commit},link`);
	git("commit", "-qm", "Add gitlink");
	assert.deepEqual(await scanRange(root, ["HEAD^..HEAD"]), []);
	writeFileSync(join(root, "payload.txt"), ["/", "home/fixture/private\n"].join(""));
	const blob = git("hash-object", "-w", "payload.txt");
	git("update-index", "--cacheinfo", `100644,${blob},link`);
	git("commit", "-qm", "Replace gitlink with text");
	assert.equal((await scanRange(root, ["HEAD^..HEAD"])).length, 1);
	git("update-index", "--cacheinfo", `160000,${commit},link`);
	git("commit", "-qm", "Replace text with gitlink");
	assert.deepEqual(await scanRange(root, ["HEAD^..HEAD"]), []);
});

test("the installer uses relative and absolute effective hook directories", (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const nested = join(root, "nested");
	mkdirSync(nested);
	for (const hooks of ["custom hooks", join(root, "absolute hooks")]) {
		git("config", "core.hooksPath", hooks);
		const expected = git("rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push");
		assert.equal(installHook(nested), expected);
		assert.equal(readFileSync(expected, "utf8"), hookContent());
		assert.equal(existsSync(join(root, ".git", "hooks", "pre-push")), false);
		writeFileSync(expected, "#!/bin/sh\necho shared-owner\n");
		assert.throws(() => installHook(root), /unmanaged hook/);
		assert.equal(readFileSync(expected, "utf8"), "#!/bin/sh\necho shared-owner\n");
	}
});

test("the installer resolves linked-worktree hook context without replacing shared hooks", (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const worktree = join(root, "linked");
	git("worktree", "add", "-qb", "linked", worktree);
	const shared = git("-C", worktree, "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push");
	assert.equal(installHook(worktree), shared);
	writeFileSync(shared, "#!/bin/sh\necho shared-owner\n");
	assert.throws(() => installHook(worktree), /unmanaged hook/);
	git("config", "core.hooksPath", "local hooks");
	const local = git("-C", worktree, "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push");
	assert.equal(installHook(worktree), local);
	assert.equal(local, join(worktree, "local hooks", "pre-push"));
	assert.equal(readFileSync(shared, "utf8"), "#!/bin/sh\necho shared-owner\n");
	git("config", "extensions.worktreeConfig", "true");
	git("-C", worktree, "config", "--worktree", "core.hooksPath", "worktree hooks");
	assert.equal(installHook(worktree), join(worktree, "worktree hooks", "pre-push"));
	assert.equal(installHook(root), join(root, "local hooks", "pre-push"));
});

test("the installer replaces its managed hook and leaves unrelated hooks alone", (t) => {
	const { root } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = installHook(root);
	assert.equal(path, join(root, ".git", "hooks", "pre-push"));
	assert.equal(readFileSync(path, "utf8"), hookContent());
	assert.equal(installHook(root), path);
	writeFileSync(path, "#!/bin/sh\necho mine\n");
	assert.throws(() => installHook(root), /unmanaged hook/);
});

const projectKey = ["sk-", "proj-", "az_AZ-09".repeat(17)].join("");
const googleKey = ["AI", "za", "z-0_A".repeat(7)].join("");
const ageKey = ["AGE-", "SECRET-KEY-1", "Q".repeat(58)].join("");
const encryptedPem = ["-----BEGIN ENCRYPTED", " PRIVATE KEY-----"].join("");
const pgpHeader = ["-----BEGIN PGP", " PRIVATE KEY BLOCK-----"].join("");

function fakeArmour(packetHeader = [0xc5, 60, 4]): string {
	// Just a packet header and a few placeholder bytes, not a private key.
	return Buffer.from([...packetHeader, ...Array<number>(14).fill(42)]).toString("base64");
}

test("credential formats match complete plausible shapes, not prefix mentions", () => {
	for (const [value, rule] of [
		[projectKey, "credential"],
		[googleKey, "credential"],
		[ageKey, "private-key"],
		[encryptedPem, "private-key"],
	]) {
		assert.deepEqual(scanText(`comment\nkey = '${value}';\n`), { line: 2, rule });
	}
	for (const value of [
		["sk-", "proj-example"].join(""),
		["AI", "za-demo"].join(""),
		googleKey.slice(0, -1),
		`${googleKey}a`,
		ageKey.slice(0, -1),
		`${ageKey}z`,
	]) {
		assert.equal(scanText(value), undefined);
	}
});

test("PGP detects secret packets in armour embedded in text, not headers or dummy bodies", () => {
	for (const [packet, newline] of [
		[fakeArmour(), "\n"],
		[fakeArmour([0x95, 0, 60, 4]), "\r\n"],
	]) {
		const body = [packet.slice(0, 8), packet.slice(8)].map((line) => `  ${line}`);
		const document = ["description", `Key below: ${pgpHeader}`, "  Version: Fixture", "", ...body].join(newline);
		assert.deepEqual(scanText(document), { line: 2, rule: "private-key" });
	}
	assert.equal(scanText(`${pgpHeader}\n\n${Buffer.from("dummy").toString("base64")}\n`), undefined);
	assert.equal(scanText(`const marker = "${pgpHeader}";\n${fakeArmour()}\n`), undefined);
	assert.equal(scanText(`${pgpHeader}\n\n${fakeArmour([0xc6, 60, 4])}\n`), undefined);
});

test("text matches across bounded chunks without trusting artificial line or word boundaries", () => {
	const cut = 64 * 1024;
	for (const [signature, rule] of [
		[projectKey, "credential"],
		[ageKey, "private-key"],
		[encryptedPem, "private-key"],
		[`${opening("request-context")}>`, "session-transcript"],
	]) {
		const text = `first line\n${" ".repeat(cut - 16)}${signature}\n`;
		assert.deepEqual(scanText(text), { line: 2, rule });
	}
	assert.deepEqual(scanText(`${" ".repeat(cut - 7)}${pgpHeader}\n\n${fakeArmour()}\n`), {
		line: 1,
		rule: "private-key",
	});
	const path = ["/", "home/", "a".repeat(cut * 2), "/notes"].join("");
	assert.deepEqual(scanText(path), { line: 1, rule: "personal-path" });
	const github = `ghp_${"a".repeat(cut * 2)}`;
	assert.deepEqual(scanText(github), { line: 1, rule: "credential" });
	assert.equal(scanText(`${github}_`), undefined);
	assert.equal(scanText(`${"w".repeat(cut)}${projectKey}`), undefined);
	assert.equal(scanText(`${"w".repeat(cut)}${opening("request-context")}>`), undefined);
});

test("object scans inspect large readable blobs and messages and refuse opaque content by path", async (t) => {
	const { root, git } = repository("plain\0text\nterminal\x07\x1b[0m\x1ftext\n");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	assert.deepEqual(await scanRange(root, ["HEAD"]), []);
	const pad = "x".repeat(1024 * 1024 + 65536 - 12);
	writeFileSync(join(root, "big.txt"), `line one\nline two\n${pad}\0 ${projectKey}\n`);
	writeFileSync(join(root, "content.ts"), Buffer.from([0x61, 0xff, 0x62]));
	writeFileSync(join(root, "control.txt"), Buffer.from([0x02]));
	writeFileSync(join(root, "wide.txt"), Buffer.from("wide\n", "utf16le"));
	writeFileSync(join(root, projectKey), projectKey);
	writeFileSync(join(root, "message.txt"), `subject\n\n${pad} ${googleKey}\n`);
	git("add", "--", "big.txt", "content.ts", "control.txt", "wide.txt", projectKey);
	git("commit", "-q", "-F", "message.txt");
	const findings = await scanRange(root, ["HEAD^..HEAD"]);
	assert.ok(findings[0]?.includes("commit message line 3: credential"));
	assert.ok(findings.some((line) => line.includes('"big.txt":3: credential')));
	assert.ok(findings.some((line) => line.includes('"content.ts": cannot inspect (invalid UTF-8)')));
	assert.ok(findings.some((line) => line.includes('"control.txt": cannot inspect (non-text control characters)')));
	assert.ok(findings.some((line) => line.includes('"wide.txt": cannot inspect (dense zero bytes)')));
	assert.ok(findings.some((line) => line.includes('"[redacted path]": credential in path')));
	assert.equal(
		findings.some((line) => line.includes(projectKey) || line.includes(googleKey)),
		false,
	);
});

function localDestination(root: string, git: (...args: string[]) => string, name: string): string {
	const location = join(root, ".git", name);
	git("init", "--bare", "-q", location);
	return location;
}

function addScanner(root: string): void {
	mkdirSync(join(root, "scripts"));
	copyFileSync(script, join(root, "scripts", "publication-scan.mts"));
}

function newRef(oid: string): string {
	return `refs/heads/main ${oid} refs/heads/new ${"0".repeat(oid.length)}\n`;
}

test("Git invokes the managed hook and gets a refusal when the scanner is missing", (t) => {
	const { root, git, runGit } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const location = localDestination(root, git, "push destination");
	installHook(root);
	const denied = runGit("push", "--dry-run", location, "main");
	assert.equal(denied.status, 1);
	assert.match(denied.stderr, /managed hook cannot read/);
	addScanner(root);
	const allowed = runGit("push", "--dry-run", location, "main");
	assert.equal(allowed.status, 0, allowed.stderr);
	assert.equal(runGit(`--git-dir=${location}`, "show-ref", "--head", "--quiet").status, 1);
});

test("new branches use live refs from the actual push URL, not the fetch URL or tracking refs", (t) => {
	const { root, git, runGit } = repository(projectKey);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fetchLocation = localDestination(root, git, "fetch destination");
	const pushLocation = localDestination(root, git, "push destination");
	git(`--git-dir=${fetchLocation}`, "fetch", root, "+refs/heads/main:refs/heads/main");
	git("remote", "add", "origin", fetchLocation);
	git("remote", "set-url", "--push", "origin", pushLocation);
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	git("update-ref", "refs/remotes/elsewhere/main", "HEAD");
	installHook(root);
	addScanner(root);
	const first = runGit("push", "--dry-run", "origin", "main:refs/heads/candidate");
	assert.equal(first.status, 1);
	assert.equal(first.stderr.includes('"ok.txt":1: credential'), true);
	assert.equal(first.stderr.includes(projectKey), false);

	git(`--git-dir=${pushLocation}`, "fetch", root, "+refs/heads/main:refs/heads/previous");
	writeFileSync(join(root, "ok.txt"), "revised text\n");
	git("commit", "-qam", "Clean update");
	git("update-ref", "-d", "refs/remotes/origin/main");
	git("update-ref", "-d", "refs/remotes/elsewhere/main");
	const later = runGit("push", "--dry-run", "origin", "main:refs/heads/candidate");
	assert.equal(later.status, 0, later.stderr);
	const update = runGit("push", "--dry-run", "origin", "main:refs/heads/previous");
	assert.equal(update.status, 0, update.stderr);
	const deletion = runGit("push", "--dry-run", "origin", ":refs/heads/previous");
	assert.equal(deletion.status, 0, deletion.stderr);

	git(`--git-dir=${pushLocation}`, "update-ref", "-d", "refs/heads/previous");
	const removed = runGit("push", "--dry-run", "origin", "main:refs/heads/candidate");
	assert.equal(removed.status, 1);
	assert.equal(removed.stderr.includes('"ok.txt":1: credential'), true);
});

test("the hook refuses an unreadable baseline and never reports its arguments", (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = installHook(root);
	addScanner(root);
	const location = join(root, ".git", `missing ${googleKey}`);
	const remoteName = `remote-${projectKey}`;
	const refused = spawnSync(path, [remoteName, location], {
		cwd: root,
		input: newRef(git("rev-parse", "HEAD")),
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /cannot establish the push destination baseline.*refresh refs/);
	assert.equal(refused.stderr.includes(googleKey) || refused.stderr.includes(projectKey), false);
});

test("unknown advertised objects block new refs until refreshed from the push destination", (t) => {
	const local = repository();
	const other = repository("different root\n");
	t.after(() => {
		rmSync(local.root, { recursive: true, force: true });
		rmSync(other.root, { recursive: true, force: true });
	});
	const location = localDestination(local.root, local.git, "remote");
	local.git(`--git-dir=${location}`, "fetch", other.root, "+refs/heads/main:refs/heads/main");
	const head = local.git("rev-parse", "HEAD");
	assert.throws(() => pushRanges(local.root, newRef(head), location), /cannot establish the push destination baseline/);
	local.git("fetch", location, "refs/heads/main");
	assert.deepEqual(pushRanges(local.root, newRef(head), location), [[head, `^${other.git("rev-parse", "HEAD")}`]]);
});

test("scanner and fixture source contain no publication signatures", () => {
	for (const source of [script, fileURLToPath(import.meta.url)]) {
		assert.equal(scanText(readFileSync(source, "utf8")), undefined);
	}
});

test("a new non-commit ref cannot pass as an empty commit range", (t) => {
	const { root, git, runGit } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const location = localDestination(root, git, "push destination");
	addScanner(root);
	installHook(root);
	git("update-ref", "refs/tags/blob", git("rev-parse", "HEAD:ok.txt"));
	git("update-ref", "refs/tags/tree", git("rev-parse", "HEAD^{tree}"));
	git("tag", "-a", "annotated", "-m", "Annotation");
	git("tag", "lightweight");
	for (const tag of ["blob", "tree", "annotated"]) {
		const result = runGit("push", "--dry-run", location, `refs/tags/${tag}`);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /pushed ref points to a non-commit/);
	}
	assert.equal(runGit("push", "--dry-run", location, "refs/tags/lightweight").status, 0);
});

test("normal updates use the hook's old object and deletions require no destination lookup", (t) => {
	const { root, git } = repository();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const old = git("rev-parse", "HEAD");
	git("commit", "--allow-empty", "-qm", "Update");
	const local = git("rev-parse", "HEAD");
	const zero = "0".repeat(local.length);
	assert.deepEqual(
		pushRanges(
			root,
			`refs/heads/main ${local} refs/heads/main ${old}\n(delete) ${zero} refs/heads/old ${old}\n`,
			"missing",
		),
		[[`${old}..${local}`]],
	);
	assert.deepEqual(pushRanges(root, `(delete) ${zero} refs/heads/old ${old}\n`, "missing"), []);
	assert.throws(() => pushRanges(root, "invalid record\n", "missing"), /invalid pre-push ref record/);
});
