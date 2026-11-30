#!/usr/bin/env node

// Refuses to publish commits that carry a credential, private key, personal
// home path or retained session envelope. Installed as the pre-push hook by
// `npm run hooks`; `node scripts/publication-scan.mts <range>` scans directly.

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const hookMarker = "# managed by scripts/publication-scan.mts";
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const overlap = 280;
const chunkSize = 64 * 1024;
const personalPath = /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//g;
const pem = /-----BEGIN (?:ENCRYPTED |RSA |EC |OPENSSH )?PRIVATE KEY-----/g;
const credential =
	/(?<![A-Za-z0-9])(?:sk-proj-[A-Za-z0-9_-]{20,256}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])(?=[\s\S])/g;
const age = /(?<![A-Za-z0-9])AGE-SECRET-KEY-1[023456789ACDEFGHJKLMNPQRSTUVWXYZ]{58}(?![A-Za-z0-9])(?=[\s\S])/g;
const unboundedCredential =
	/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-ant-[A-Za-z0-9_-]{30,})(?=\b[\s\S])/g;
const pathTail = /((?:\/Users\/|\/home\/))[A-Za-z0-9._-]+$/g;
const credentialTail = /\b(?:(gh[pousr]_)([A-Za-z0-9]+)|(github_pat_)([A-Za-z0-9_]+)|(sk-ant-)([A-Za-z0-9_-]+))$/g;
const envelope = /^<(?:agent-request-context|agent-request-route|agent-efforts|agent-preferences)(?=[\s/>])/;
const pgpArmour = /-----BEGIN PGP PRIVATE KEY BLOCK-----[ \t]{0,64}\r?$/g;

type Finding = { line: number; rule: string };

function match(pattern: RegExp, text: string, start = 0): RegExpExecArray | null {
	pattern.lastIndex = start;
	return pattern.exec(text);
}

function pgpSecretPacket(encoded: string): boolean {
	const bytes = Buffer.from(encoded, "base64");
	const first = bytes[0];
	if ((first & 0x80) === 0) return false;
	const modern = (first & 0x40) !== 0;
	const tag = modern ? first & 63 : (first >> 2) & 15;
	if (tag !== 5 && tag !== 7) return false;
	let offset: number;
	let length: number;
	if (modern) {
		const size = bytes[1];
		if (size < 192) [offset, length] = [2, size];
		else if (size < 224) [offset, length] = [3, (size - 192) * 256 + bytes[2] + 192];
		else if (size < 255) [offset, length] = [2, 2 ** (size & 31)];
		else [offset, length] = [6, bytes.readUInt32BE(2)];
	} else {
		offset = [2, 3, 5, 1][first & 3];
		length = offset === 1 ? Number.POSITIVE_INFINITY : bytes.readUIntBE(1, offset - 1);
	}
	return length >= 16 && [3, 4, 5, 6].includes(bytes[offset]);
}

class TextScan {
	finding?: Finding;
	#number = 1;
	#overlap = "";
	#cropped = false;
	#pathCarry = "";
	#credentialCarry = "";
	#envelopeStart: string | undefined = "";
	#pgpLine = 0;
	#pgpPrefix = "";
	#lineHead = "";

	write(text: string): void {
		let from = 0;
		for (let at = text.indexOf("\n"); at >= 0 && !this.finding; at = text.indexOf("\n", from)) {
			this.#part(text.slice(from, at), "\n");
			from = at + 1;
		}
		if (!this.finding && from < text.length) this.#part(text.slice(from), "");
	}

	finish(): Finding | undefined {
		if (!this.finding) this.#part("", "end");
		return this.finding;
	}

	#part(part: string, end: "" | "\n" | "end"): void {
		const text = this.#overlap + part;
		// The first retained character supplies left context, not a new word boundary.
		const start = this.#cropped ? 1 : 0;
		const right = end ? "\n" : "";
		const test = text + right;
		const pathText = this.#pathCarry ? this.#pathCarry + part : text;
		const credentialWindow = this.#credentialCarry ? this.#credentialCarry + part + right : test;
		const rule = this.#inlineRule(text, test, pathText, credentialWindow, start);
		if (rule || this.#matchEnvelope(part, end === "\n")) {
			this.finding = { line: this.#number, rule: rule ?? "session-transcript" };
			return;
		}
		if (this.#matchPgpBody(part, Boolean(end))) {
			this.finding = { line: this.#pgpLine, rule: "private-key" };
			return;
		}
		if (end === "\n" && match(pgpArmour, text, start)) {
			this.#pgpLine = this.#number;
			this.#pgpPrefix = "";
		}
		if (end) this.#endLine();
		else this.#carry(text, pathText, credentialWindow, start);
	}

	#inlineRule(
		text: string,
		test: string,
		pathText: string,
		credentialWindow: string,
		start: number,
	): string | undefined {
		if (match(personalPath, text, start) || (this.#pathCarry && match(personalPath, pathText))) return "personal-path";
		if (match(pem, text, start) || match(age, test, start)) return "private-key";
		if (
			match(unboundedCredential, test, start) ||
			(this.#credentialCarry && match(unboundedCredential, credentialWindow)) ||
			match(credential, test, start)
		)
			return "credential";
	}

	#matchEnvelope(part: string, newline: boolean): boolean {
		if (this.#envelopeStart === undefined) return false;
		const opening = this.#envelopeStart ? this.#envelopeStart + part : part.trimStart();
		if (envelope.test(opening + (newline ? "\n" : ""))) return true;
		this.#envelopeStart = opening.length < 24 && (opening === "" || opening.startsWith("<")) ? opening : undefined;
		return false;
	}

	#matchPgpBody(part: string, end: boolean): boolean {
		if (!this.#pgpLine) return false;
		const body = this.#lineHead + (this.#lineHead ? part : part.trimStart());
		this.#lineHead = body.slice(0, 128);
		const prefix = /^[A-Za-z0-9+/]+/.exec(this.#lineHead)?.[0] ?? "";
		const encoded = this.#pgpPrefix + prefix;
		if (encoded.length >= 16 && pgpSecretPacket(encoded.slice(0, 16))) return true;
		if (!end || !this.#lineHead.trim() || /^[A-Za-z-]+:/.test(this.#lineHead)) return false;
		if (encoded.length < 16 && prefix && prefix === this.#lineHead.trimEnd()) this.#pgpPrefix = encoded;
		else this.#pgpLine = 0;
		return false;
	}

	#endLine(): void {
		this.#number++;
		this.#overlap = "";
		this.#cropped = false;
		this.#pathCarry = "";
		this.#credentialCarry = "";
		this.#envelopeStart = "";
		this.#lineHead = "";
	}

	#carry(text: string, pathText: string, credentialWindow: string, start: number): void {
		// These signatures have unbounded tails. Only the opener, minimum
		// length and final character class matter when a tail crosses a cut.
		const path = match(pathTail, pathText, this.#pathCarry ? 0 : start);
		this.#pathCarry = path ? `${path[1]}a` : "";
		const token = match(credentialTail, credentialWindow, this.#credentialCarry ? 0 : start);
		if (token) {
			const opener = token[1] ?? token[3] ?? token[5];
			const length = (token[2] ?? token[4] ?? token[6]).length;
			this.#credentialCarry = opener + (token[0].endsWith("-") ? "-" : "a").repeat(Math.min(length, 30));
		} else {
			this.#credentialCarry = "";
		}
		this.#overlap = text.slice(-overlap);
		this.#cropped ||= text.length > overlap;
	}
}

export function scanText(text: string): Finding | undefined {
	const scan = new TextScan();
	for (let at = 0; at < text.length && !scan.finding; at += chunkSize) scan.write(text.slice(at, at + chunkSize));
	return scan.finish();
}

const gitFlags = ["--no-replace-objects", "--no-lazy-fetch"];

function git(cwd: string, args: string[], input?: string, encoding: BufferEncoding = "utf8"): string {
	const remoteRead = args[0] === "ls-remote";
	const result = spawnSync("git", [...gitFlags, ...args], {
		cwd,
		encoding,
		input,
		env: remoteRead ? { ...process.env, GIT_TERMINAL_PROMPT: "0" } : undefined,
		timeout: remoteRead ? 30_000 : undefined,
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["pipe", "pipe", "ignore"],
	});
	// Git's arguments and diagnostics can include an authenticated URL.
	if (result.status !== 0) throw new Error(`Publication refused: git ${args[0]} did not provide complete evidence.`);
	return result.stdout;
}

function changedBlobs(cwd: string, commits: string[]): Map<string, Map<string, string>> {
	// Compare merge results with every parent. With rename detection disabled,
	// rename destinations count as additions and raw records identify gitlinks.
	const input = git(
		cwd,
		["diff-tree", "--stdin", "--root", "-m", "--raw", "--no-abbrev", "--no-renames", "-z", "-r", "--diff-filter=AMT"],
		`${commits.join("\n")}\n`,
		"latin1",
	);
	const commitsToBlobs = new Map<string, Map<string, string>>();
	let paths: Map<string, string> | undefined;
	const records = input.split("\0");
	for (let index = 0; index < records.length - 1; index++) {
		const record = records[index];
		if (oidPattern.test(record)) {
			paths = commitsToBlobs.get(record) ?? new Map();
			commitsToBlobs.set(record, paths);
		} else {
			const [, mode, , oid] = record.split(" ");
			const path = records[++index];
			if (!record.startsWith(":") || !paths || !oidPattern.test(oid) || !path) {
				throw new Error("Publication refused: git diff-tree returned invalid change records.");
			}
			if (mode !== "160000") paths.set(path, oid);
		}
	}
	return commitsToBlobs;
}

class GitOutput {
	#buffer: Buffer = Buffer.alloc(0);
	#chunks: AsyncIterator<Buffer>;

	constructor(chunks: AsyncIterator<Buffer>) {
		this.#chunks = chunks;
	}

	async #next(): Promise<void> {
		const next = await this.#chunks.next();
		if (next.done) throw new Error("Publication refused: git cat-file returned incomplete object data.");
		this.#buffer = next.value;
	}

	async header(): Promise<string> {
		let header = "";
		while (true) {
			if (!this.#buffer.length) await this.#next();
			const end = this.#buffer.indexOf(10);
			const part = end < 0 ? this.#buffer : this.#buffer.subarray(0, end);
			if (header.length + part.length > 128) throw new Error("Publication refused: invalid Git object header.");
			header += part.toString("ascii");
			this.#buffer = this.#buffer.subarray(part.length + (end < 0 ? 0 : 1));
			if (end >= 0) return header;
		}
	}

	async *body(size: number): AsyncGenerator<Buffer> {
		while (size > 0) {
			if (!this.#buffer.length) await this.#next();
			const take = Math.min(size, this.#buffer.length, chunkSize);
			const chunk = this.#buffer.subarray(0, take);
			this.#buffer = this.#buffer.subarray(take);
			size -= take;
			yield chunk;
		}
		if (!this.#buffer.length) await this.#next();
		if (this.#buffer[0] !== 10) throw new Error("Publication refused: invalid Git object framing.");
		this.#buffer = this.#buffer.subarray(1);
	}
}

type ObjectResult = { finding?: Finding; opaque?: string };

class ObjectTextScan {
	#decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	#scan = new TextScan();
	#sawControl = false;
	#sawText = false;
	#nulContext = "";
	#opaque?: string;

	write(chunk?: Buffer): void {
		if (this.#opaque || this.#scan.finding) return;
		let text: string;
		try {
			text = this.#decoder.decode(chunk, { stream: chunk !== undefined });
		} catch {
			this.#opaque = "invalid UTF-8";
			return;
		}
		// Readable terminal text can contain literal BEL, ESC and unit separators.
		if (/[\x01-\x06\x08\x0e-\x1a\x1c-\x1e\x7f-\x9f]/.test(text)) this.#opaque = "non-text control characters";
		this.#sawControl ||= /[\0\x07\x1b\x1f]/.test(text);
		// A stray zero byte is readable; dense zero bytes include unmarked UTF-16.
		if (text.includes("\0") && /\0(?:[^\0]?\0){2}/.test(this.#nulContext + text)) this.#opaque = "dense zero bytes";
		this.#nulContext = text.length >= 4 ? text.slice(-4) : (this.#nulContext + text).slice(-4);
		this.#sawText ||= /[^\s\0\x07\x1b\x1f]/.test(text);
		this.#scan.write(text);
	}

	finish(): ObjectResult {
		this.write();
		if (this.#sawControl && !this.#sawText) this.#opaque ??= "control bytes without readable text";
		return { finding: this.#scan.finish(), opaque: this.#opaque };
	}
}

async function scanObject(chunks: AsyncIterable<Buffer>, commit: boolean): Promise<ObjectResult> {
	const scan = new ObjectTextScan();
	let headers = commit;
	let afterNewline = false;
	for await (let chunk of chunks) {
		if (headers) {
			const splitSeparator = afterNewline && chunk[0] === 10;
			const separator = chunk.indexOf("\n\n");
			if (!splitSeparator && separator < 0) {
				afterNewline = chunk[chunk.length - 1] === 10;
				continue;
			}
			headers = false;
			chunk = chunk.subarray(splitSeparator ? 1 : separator + 2);
		}
		scan.write(chunk);
	}
	return headers ? { opaque: "invalid commit message framing" } : scan.finish();
}

async function scanObjects(cwd: string, objects: Map<string, "commit" | "blob">): Promise<Map<string, ObjectResult>> {
	const child = spawn("git", [...gitFlags, "cat-file", "--batch"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
	// Attach both completion handlers before writing to the child.
	const completed = once(child, "close").then(
		([status]) => status === 0,
		() => false,
	);
	let inputFailed = false;
	child.stdin.on("error", () => {
		inputFailed = true;
	});
	child.stdin.end(`${Array.from(objects.keys()).join("\n")}\n`);
	const output = new GitOutput(child.stdout[Symbol.asyncIterator]());
	const results = new Map<string, ObjectResult>();
	try {
		for (const [oid, type] of objects) {
			const [actual, actualType, rawSize] = (await output.header()).split(" ");
			const size = Number(rawSize);
			if (actual === oid && actualType === "missing") {
				results.set(oid, { opaque: "Git object is unavailable locally" });
				continue;
			}
			if (actual !== oid || actualType !== type || !Number.isSafeInteger(size) || size < 0) {
				throw new Error("Publication refused: git cat-file returned invalid object metadata.");
			}
			const result = await scanObject(output.body(size), type === "commit");
			if (result.finding || result.opaque) results.set(oid, result);
		}
	} finally {
		// Drain or close the pipe before waiting for the process to end.
		child.stdout.destroy();
	}
	if (!(await completed) || inputFailed) throw new Error("Publication refused: git cat-file did not complete.");
	return results;
}

function reportFindings(
	commits: string[],
	changes: Map<string, Map<string, string>>,
	results: Map<string, ObjectResult>,
): string[] {
	const findings: string[] = [];
	for (const commit of commits) {
		const prefix = commit.slice(0, 7);
		const message = results.get(commit);
		if (message?.finding)
			findings.push(`${prefix} commit message line ${message.finding.line}: ${message.finding.rule}`);
		if (message?.opaque) findings.push(`${prefix} commit message: cannot inspect (${message.opaque})`);
		for (const [rawPath, oid] of changes.get(commit) ?? []) {
			reportPath(findings, prefix, Buffer.from(rawPath, "latin1").toString("utf8"), results.get(oid));
		}
	}
	return findings;
}

function reportPath(findings: string[], commit: string, path: string, result?: ObjectResult): void {
	const pathFinding = scanText(path);
	const name = pathFinding ? '"[redacted path]"' : JSON.stringify(path);
	if (pathFinding) findings.push(`${commit}:${name}: ${pathFinding.rule} in path`);
	if (result?.finding) findings.push(`${commit}:${name}:${result.finding.line}: ${result.finding.rule}`);
	if (result?.opaque) findings.push(`${commit}:${name}: cannot inspect (${result.opaque})`);
}

/** Findings for each selected commit message and changed blob, without matched text. */
export async function scanRange(cwd: string, revisions: string[]): Promise<string[]> {
	const commits = git(cwd, ["rev-list", "--stdin"], `${revisions.join("\n")}\n`)
		.trim()
		.split("\n")
		.filter(Boolean);
	if (!commits.length) return [];
	const changes = changedBlobs(cwd, commits);
	const objects = new Map<string, "commit" | "blob">();
	for (const commit of commits) {
		objects.set(commit, "commit");
		for (const oid of changes.get(commit)?.values() ?? []) objects.set(oid, "blob");
	}
	return reportFindings(commits, changes, await scanObjects(cwd, objects));
}

function destinationBaseline(cwd: string, location: string): string[] {
	const refusal =
		"Publication refused: cannot establish the push destination baseline. Check read access and refresh refs from the exact push destination, then retry.";
	try {
		// Do not let remote-name lookup or a second URL rewrite inspect a different repository.
		const args = ["ls-remote", "--", location];
		if (git(cwd, ["ls-remote", "--get-url", "--", location]) !== `${location}\n`) throw new Error();
		const advertised = git(cwd, args);
		const tips = new Set<string>();
		for (const entry of advertised.split("\n").filter(Boolean)) {
			const [oid, ref, extra] = entry.split("\t");
			if (!oidPattern.test(oid) || !(ref === "HEAD" || ref?.startsWith("refs/")) || extra !== undefined)
				throw new Error();
			tips.add(oid);
		}
		// A successful empty advertisement proves there is no advertised baseline.
		if (!tips.size) return [];
		const known = git(cwd, ["cat-file", "--batch-check=%(objectname)"], `${Array.from(tips).join("\n")}\n`);
		if (known !== `${Array.from(tips).join("\n")}\n`) throw new Error();
		return Array.from(tips, (oid) => `^${oid}`);
	} catch {
		throw new Error(refusal);
	}
}

/** Revision selections from the hook's stdin and actual push location. */
export function pushRanges(cwd: string, stdin: string, location: string): string[][] {
	if (!location) throw new Error("Publication refused: Git did not supply the push destination.");
	const zero = /^0+$/;
	const updates = stdin
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			const [localRef, local, remoteRef, remote, extra] = line.split(" ");
			if (!localRef || !remoteRef || extra !== undefined || !oidPattern.test(local) || !oidPattern.test(remote)) {
				throw new Error("Publication refused: invalid pre-push ref record.");
			}
			return zero.test(local) ? [] : [{ local, remote }];
		});
	if (!updates.length) return [];
	const tips = new Set(updates.map(({ local }) => local));
	if (
		git(cwd, ["cat-file", "--batch-check=%(objecttype)"], `${Array.from(tips).join("\n")}\n`) !==
		"commit\n".repeat(tips.size)
	) {
		throw new Error("Publication refused: a pushed ref points to a non-commit or unavailable object.");
	}
	let baseline: string[] | undefined;
	return updates.map(({ local, remote }) => {
		if (!zero.test(remote)) return [`${remote}..${local}`];
		baseline ??= destinationBaseline(cwd, location);
		return [local, ...baseline];
	});
}

export function hookContent(): string {
	return [
		"#!/bin/sh",
		hookMarker,
		'root="$(git rev-parse --show-toplevel)" || exit 1',
		'script="$root/scripts/publication-scan.mts"',
		'if [ ! -f "$script" ] || [ ! -r "$script" ]; then',
		'  printf "%s\\n" "Publication refused: the managed hook cannot read scripts/publication-scan.mts." >&2',
		"  exit 1",
		"fi",
		'exec node "$script" --pre-push "$@"',
		"",
	].join("\n");
}

export function installHook(repoRoot: string): string {
	// Non-bare pre-push hooks run from the worktree root, including relative hooksPath settings.
	const worktree = git(repoRoot, ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
	const path = git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"]).replace(
		/\n$/,
		"",
	);
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path) && !readFileSync(path, "utf8").includes(hookMarker)) {
		throw new Error(`Refusing to replace an unmanaged hook: ${path}`);
	}
	writeFileSync(path, hookContent());
	chmodSync(path, 0o755);
	return path;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const cwd = process.cwd();
	if (args[0] === "--install") {
		console.log(`Installed ${installHook(cwd)}`);
		return;
	}
	if (!args.length)
		throw new Error("Usage: publication-scan.mts <revision-range> | --pre-push <remote> <location> | --install");
	const prePush = args[0] === "--pre-push";
	if (prePush && (args.length !== 3 || !args[1] || !args[2])) {
		throw new Error("Publication refused: Git did not supply both pre-push arguments.");
	}
	const ranges = prePush ? pushRanges(cwd, readFileSync(0, "utf8"), args[2]) : [args];
	if (ranges.length && git(cwd, ["rev-parse", "--is-shallow-repository"]) === "true\n") {
		throw new Error("Publication refused: the repository is shallow. Obtain the complete history, then retry.");
	}
	let refused = false;
	for (const range of ranges) {
		for (const finding of await scanRange(cwd, range)) {
			console.error(finding);
			refused = true;
		}
	}
	if (refused) {
		console.error("Publication refused: resolve the flagged or uninspectable content before pushing.");
		process.exitCode = 1;
	}
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
	try {
		await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
