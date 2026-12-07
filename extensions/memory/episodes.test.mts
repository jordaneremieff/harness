import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
	existsSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { EpisodeInput } from "./episode.ts";
import { addEpisode, readEpisodes } from "./episodes.ts";
import { acquire, sourceDigest } from "./files.ts";
import { readMemory } from "./retrieval.ts";

const witnessed = {
	subject: "proof-stock",
	kind: "saw",
	context: "Matte stock on the proof bench",
	observation: "The proof remained legible after the dry rub.",
	source: "Proof bench card, line 3",
} satisfies EpisodeInput;

function fixture(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "memory-episodes-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	return root;
}

function beforePublication(t: TestContext, action: () => void): () => void {
	const original = fs.fsyncSync;
	const sync = t.mock.method(fs, "fsyncSync", (fd: number) => {
		original(fd);
		action();
	});
	syncBuiltinESMExports();
	return () => {
		sync.mock.restore();
		syncBuiltinESMExports();
	};
}

function subjectFile(root: string, subject = witnessed.subject): string {
	return join(root, `${subject}.entries.md`);
}

test("missing reads and refused preflight do not initialise a corpus", async (t) => {
	const root = join(fixture(t), "cold", "corpus");
	assert.deepEqual(await readEpisodes(root, undefined, true), { items: [], complete: true });
	await assert.rejects(readEpisodes(root), { code: "corpus" });
	const lookalike = `ghp_${"x".repeat(24)}`;
	await assert.rejects(
		addEpisode(root, { ...witnessed, observation: lookalike }, "writer"),
		(error: Error) => error.message.includes("Credential-like material refused") && !error.message.includes(lookalike),
	);
	await assert.rejects(addEpisode(root, { ...witnessed, observation: "x".repeat(2501) }, "writer"), { code: "input" });
	await assert.rejects(addEpisode(root, { ...witnessed, subject: "x".repeat(113) }, "writer"), { code: "input" });
	await assert.rejects(addEpisode(root, { ...witnessed, contributor: "impostor" } as EpisodeInput, "writer"), {
		code: "input",
	});
	await assert.rejects(addEpisode(root, { ...witnessed, observation: "bad \ud800" }, "writer"), { code: "input" });
	await assert.rejects(addEpisode(root, witnessed, "writer", AbortSignal.abort()), { code: "aborted" });
	assert.equal(existsSync(root), false);
	const first = await addEpisode(root, witnessed, "writer");
	assert.match(readFileSync(join(root, "README.md"), "utf8"), /Witnessed episodes/);
	assert.deepEqual(await readEpisodes(root), { items: [first], complete: true });
});

test("exact text and earlier bytes survive across contributors and scoped links", async (t) => {
	const root = fixture(t);
	const note = join(root, "proof-stock.md");
	const readme = join(root, "README.md");
	const oldNote = Buffer.from("\uFEFF# Old account\r\n\r\nSynthetic prose.\r\n");
	const oldContract = Buffer.from("# Existing contract\r\n");
	writeFileSync(note, oldNote);
	writeFileSync(readme, oldContract);
	const oddText = " leading ö 🦔 \r\n\r\n```\n\n## other#id\r```json\n<!-- memory-episodes v1 -->\t\u2028 trailing  ";
	const first = await addEpisode(root, { ...witnessed, observation: oddText, check: "dry rub" }, "writer-a");
	assert.equal(first.check, "dry rub");
	const prior = readFileSync(subjectFile(root));
	const second = await addEpisode(
		root,
		{
			...witnessed,
			kind: "said",
			links: [{ target: first.id, kind: "narrows", reason: "Dry samples only" }],
		},
		"writer-b",
	);
	const third = await addEpisode(
		root,
		{
			...witnessed,
			subject: "cold-stock",
			links: [{ target: second.id, kind: "contrast", reason: "Cold samples" }],
		},
		"writer-a",
	);
	assert.deepEqual(readFileSync(subjectFile(root)).subarray(0, prior.length), prior);
	assert.deepEqual(readFileSync(note), oldNote);
	assert.deepEqual(readFileSync(readme), oldContract);
	assert.match(prior.toString(), /# Witnessed episodes: proof-stock\n\n<!-- memory-episodes v1 -->/);
	assert.match(prior.toString(), /```json\n\{/);
	assert.match(first.id, /^proof-stock#[a-f0-9-]{36}$/);
	assert.equal(first.contributor, "writer-a");
	assert.equal(new Date(first.recorded).toISOString(), first.recorded);
	assert.deepEqual(await readEpisodes(root), { items: [third, first, second], complete: true });
});

test("links require prior witnessed targets; only the stamped author withdraws", async (t) => {
	const root = fixture(t);
	const first = await addEpisode(root, witnessed, "writer-a");
	const bytes = readFileSync(subjectFile(root));
	const extraField = { ...witnessed, expected: "old fixture field" };
	await assert.rejects(addEpisode(root, extraField, "writer-a"), { code: "input" });
	const removedLink = { ...witnessed, links: [{ kind: "analogy", target: first.id, reason: "Independent test" }] };
	await assert.rejects(addEpisode(root, removedLink as unknown as EpisodeInput, "writer-a"), { code: "input" });
	const change = {
		...witnessed,
		subject: "test-stock",
		links: [{ target: first.id, kind: "withdraws" as const, reason: "I used the wrong sample" }],
	};
	await assert.rejects(addEpisode(root, change, "writer-b"), /original contributor/);
	const dangling = {
		...change,
		links: [{ ...change.links[0], target: `unknown${first.id.slice(first.id.indexOf("#"))}` }],
	};
	await assert.rejects(addEpisode(root, dangling, "writer-a"), /prior witnessed episode/);
	assert.equal(existsSync(subjectFile(root, change.subject)), false);
	assert.deepEqual(readFileSync(subjectFile(root)), bytes);
	const second = await addEpisode(root, change, "writer-a");
	assert.deepEqual(await readEpisodes(root), { items: [first, second], complete: true });
	unlinkSync(subjectFile(root));
	assert.deepEqual(await readEpisodes(root), { items: [], complete: false });
	await assert.rejects(addEpisode(root, { ...witnessed, subject: change.subject }, "writer-b"), /unavailable endpoint/);
});

test("foreign, malformed, and noncanonical reserved files are refused, not reinterpreted", async (t) => {
	const root = fixture(t);
	const file = subjectFile(root);
	const foreign = Buffer.from("# A real Markdown account\n");
	writeFileSync(file, foreign);
	await assert.rejects(addEpisode(root, witnessed, "writer"), /foreign/);
	assert.deepEqual(readFileSync(file), foreign);
	assert.equal(existsSync(join(root, "README.md")), false);
	unlinkSync(file);
	await addEpisode(root, witnessed, "writer");
	const original = readFileSync(file, "utf8");
	for (const bytes of [
		original.replace('"kind": "saw",', '"kind": "said",\n  "kind": "saw",'),
		original.replace('"subject": "proof-stock"', '"subject": "other-stock"'),
		original.replace('"kind": "saw",', '"kind": "saw",\n  "expected": "old fixture field",'),
		`${original}## Extra text\n`,
		Buffer.concat([Buffer.from(original), Buffer.from([0xff])]),
	]) {
		writeFileSync(file, bytes);
		await assert.rejects(addEpisode(root, witnessed, "writer"), { code: "corpus" });
		assert.deepEqual(readFileSync(file), Buffer.from(bytes));
		assert.deepEqual(await readEpisodes(root), { items: [], complete: false });
	}
	writeFileSync(file, original);
	const wrongCase = subjectFile(root, "Proof-stock");
	renameSync(file, wrongCase);
	assert.deepEqual(await readEpisodes(root), { items: [], complete: false });
	if (existsSync(file)) await assert.rejects(addEpisode(root, witnessed, "writer"), /canonical spelling/);
	assert.equal(readFileSync(wrongCase, "utf8"), original);
});

test("a qualification cannot adopt a foreign companion or publish against a note changed during staging", async (t) => {
	const root = fixture(t);
	const first = await addEpisode(root, witnessed, "writer");
	const oldWitness = readFileSync(subjectFile(root));
	const source = "---\nstatus: active\nsuperseded_by: null\n---\n# Earlier account\n";
	const note = join(root, `${witnessed.subject}.md`);
	writeFileSync(note, source);
	const target = `${witnessed.subject}@${sourceDigest(source)}`;
	const file = join(root, `.memory-qualification-${target}`);
	const input = {
		...witnessed,
		links: [{ kind: "contradicts" as const, target, reason: "Rub evidence bears on the earlier claim." }],
	};

	const foreign = "# Unrelated file\n";
	writeFileSync(file, foreign);
	await assert.rejects(addEpisode(root, input, "writer"), /foreign/);
	assert.equal(readFileSync(file, "utf8"), foreign);
	const read = await readMemory(root, { slug: witnessed.subject });
	assert.equal(read.content, source);
	assert.equal((read.accountQualifications as { complete: boolean }).complete, false);
	assert.deepEqual(await readEpisodes(root), { items: [first], complete: true });
	unlinkSync(file);

	const edited = `${source}Changed by a writer outside the lock.\n`;
	const restore = beforePublication(t, () => writeFileSync(note, edited));
	try {
		await assert.rejects(addEpisode(root, input, "writer"), /bytes changed/);
	} finally {
		restore();
	}
	assert.equal(readFileSync(note, "utf8"), edited);
	assert.equal(existsSync(file), false);
	assert.deepEqual(readFileSync(subjectFile(root)), oldWitness);
});

test("links cannot alias another file or the root, and unsafe lock names are refused", async (t) => {
	const root = fixture(t);
	const outside = fixture(t);
	await addEpisode(outside, witnessed, "writer-a");
	const external = subjectFile(outside);
	const externalBytes = readFileSync(external);
	writeFileSync(join(root, "README.md"), "# Contract\n");
	for (const create of [symlinkSync, linkSync]) {
		create(external, subjectFile(root));
		await assert.rejects(addEpisode(root, witnessed, "writer"), { code: "corpus" });
		assert.deepEqual(await readEpisodes(root), { items: [], complete: false });
		assert.deepEqual(readFileSync(external), externalBytes);
		unlinkSync(subjectFile(root));
	}
	const rootAlias = join(root, "alias");
	symlinkSync(outside, rootAlias);
	await assert.rejects(addEpisode(rootAlias, witnessed, "writer"), /real corpus directory/);
	await assert.rejects(readEpisodes(rootAlias), /real corpus directory/);
	const lock = join(root, ".memory-write.lock");
	unlinkSync(lock);
	const externalLock = join(outside, ".memory-write.lock");
	for (const create of [symlinkSync, linkSync]) {
		create(externalLock, lock);
		await assert.rejects(addEpisode(root, witnessed, "writer"), { code: "corpus" });
		assert.equal(existsSync(subjectFile(root)), false);
		unlinkSync(lock);
	}
	assert.deepEqual(readFileSync(external), externalBytes);
});

test("the subject byte bound rejects overflow and the scan bound reports incomplete", async (t) => {
	const root = fixture(t);
	const fixtureText = { ...witnessed, observation: "证".repeat(2500) };
	for (let i = 0; i < 8; i++) await addEpisode(root, fixtureText, "writer");
	const bytes = readFileSync(subjectFile(root));
	await assert.rejects(addEpisode(root, fixtureText, "writer"), /64 KiB/);
	assert.deepEqual(readFileSync(subjectFile(root)), bytes);
	await assert.doesNotReject(addEpisode(root, { ...witnessed, subject: "a".repeat(112) }, "writer"));
	for (let i = 0; i < 512; i++) {
		const subject = `sample-${i}`;
		await addEpisode(root, { ...witnessed, subject }, "writer");
	}
	const result = await readEpisodes(root);
	assert.equal(result.complete, false);
	assert.ok(result.items.length >= 512 && result.items.length < 521);
});

test("simultaneous processes wait for the same lock and append without lost bytes", { timeout: 10_000 }, async (t) => {
	const root = fixture(t);
	const first = await addEpisode(root, witnessed, "writer-a");
	const prior = readFileSync(subjectFile(root));
	const lock = join(root, ".memory-write.lock");
	const originalInode = lstatSync(lock).ino;
	const held = acquire(root);
	const script = `
		import { addEpisode } from ${JSON.stringify(new URL("./episodes.ts", import.meta.url).href)};
		const result = addEpisode(process.argv[1], ${JSON.stringify(witnessed)}, process.argv[2]);
		process.send("attempted");
		process.send(await result);
		process.disconnect();
	`;
	const children = ["writer-b", "writer-c"].map((writer) =>
		spawn(process.execPath, ["--input-type=module", "-e", script, root, writer], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		}),
	);
	t.after(() =>
		children.forEach((child) => {
			if (child.exitCode === null) child.kill();
		}),
	);
	const results = children.map((child) => {
		const messages: unknown[] = [];
		child.on("message", (message) => messages.push(message));
		return once(child, "exit").then(([code, signal]) => {
			assert.equal(code, 0, String(signal));
			assert.equal(messages[0], "attempted");
			assert.equal(messages.length, 2);
			return messages[1];
		});
	});
	try {
		for (const [message] of await Promise.all(children.map((child) => once(child, "message"))))
			assert.equal(message, "attempted");
		assert.deepEqual(readFileSync(subjectFile(root)), prior);
	} finally {
		held.release();
	}
	const received = await Promise.all(results);
	const seen = await readEpisodes(root);
	assert.equal(seen.complete, true);
	assert.deepEqual(new Set(seen.items), new Set([first, ...received]));
	assert.deepEqual(readFileSync(subjectFile(root)).subarray(0, prior.length), prior);
	assert.equal(lstatSync(lock).ino, originalInode);
});

test("stage time changes to the destination never overwrite newer bytes", async (t) => {
	const root = fixture(t);
	const file = subjectFile(root);
	await addEpisode(root, witnessed, "writer-a");
	for (const present of [true, false]) {
		if (!present) unlinkSync(file);
		const replacement = "# Independent write\r\n\r\nNo episode data.\r\n";
		const stopMock = beforePublication(t, () => writeFileSync(file, replacement));
		try {
			await assert.rejects(
				addEpisode(root, witnessed, "writer-b"),
				present ? /source changed before publication/ : /EEXIST/,
			);
		} finally {
			stopMock();
		}
		assert.equal(readFileSync(file, "utf8"), replacement);
		assert.equal(
			readdirSync(root).some((name) => name.endsWith(".tmp")),
			false,
		);
	}
});

test("cancellation during lock contention and staging publishes no episode", async (t) => {
	const root = fixture(t);
	const first = await addEpisode(root, witnessed, "writer-a");
	const held = acquire(root);
	try {
		const cancellation = new AbortController();
		const pending = addEpisode(root, witnessed, "writer-b", cancellation.signal);
		cancellation.abort();
		await assert.rejects(pending, { code: "aborted" });
	} finally {
		held.release();
	}
	const cancellation = new AbortController();
	const stopMock = beforePublication(t, () => cancellation.abort());
	try {
		await assert.rejects(addEpisode(root, witnessed, "writer-b", cancellation.signal), { code: "aborted" });
	} finally {
		stopMock();
	}
	assert.deepEqual(await readEpisodes(root), { items: [first], complete: true });
	assert.equal(
		readdirSync(root).some((name) => name.endsWith(".tmp")),
		false,
	);
});

test("replacement of the lock name blocks publication even when this writer still holds the descriptor", async (t) => {
	const root = fixture(t);
	const first = await addEpisode(root, witnessed, "writer-a");
	const lock = join(root, ".memory-write.lock");
	const stopMock = beforePublication(t, () => {
		renameSync(lock, join(root, ".displaced-lock"));
		writeFileSync(lock, "", { mode: 0o600 });
	});
	try {
		await assert.rejects(addEpisode(root, witnessed, "writer-b"), /lock path changed/);
	} finally {
		stopMock();
	}
	assert.deepEqual(await readEpisodes(root), { items: [first], complete: true });
	assert.equal(
		readdirSync(root).some((name) => name.endsWith(".tmp")),
		false,
	);
});

test("a failed unlink after publication identifies the published episode and preserves other files", async (t) => {
	const root = fixture(t);
	writeFileSync(join(root, "README.md"), "# Existing contract\n");
	const original = fs.unlinkSync;
	const mock = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
		if (String(path).endsWith(".tmp")) throw Object.assign(new Error("fixture unlink refusal"), { code: "EACCES" });
		original(path);
	});
	syncBuiltinESMExports();
	let published: string | undefined;
	try {
		await assert.rejects(
			addEpisode(root, witnessed, "writer-a"),
			(error: Error & { code?: string; publishedEpisodeId?: string }) => {
				published = error.publishedEpisodeId;
				return error.code === "published" && Boolean(published) && error.message.includes("EACCES");
			},
		);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(lstatSync(subjectFile(root)).nlink, 2);
	assert.deepEqual(await readEpisodes(root), { items: [], complete: false });
	const temp = readdirSync(root).find((name) => name.endsWith(".tmp"));
	assert.ok(temp);
	assert.equal(lstatSync(join(root, temp)).ino, lstatSync(subjectFile(root)).ino);
	unlinkSync(join(root, temp));
	assert.equal((await readEpisodes(root)).items[0].id, published);
});
