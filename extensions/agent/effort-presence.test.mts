import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { AgentCatalog } from "./catalog.ts";
import { boundCatalogView, withIntentClaims } from "./catalog-view.ts";
import { PRIMARY_ENDPOINT_VERSION, primaryEndpointPath } from "./primary-channel.ts";
import { discoverPrimaryLocation, createPrimaryLocationResolver } from "./effort-location.ts";
import { readRelatedEfforts, type EffortReadResources, type PrimaryIntentClaim } from "./effort-presence.ts";
import { hostPaths } from "./host-protocol.ts";
import type { NativeIntentMetadata } from "./durable-controls.ts";

function rootFor(t: { after(fn: () => void): void }): string {
	const root = mkdtempSync(join(tmpdir(), "efforts-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".primaries"));
	return root;
}
/** One owned catalogue and location cache, as a manager or native contribution supplies. */
function resources(root: string): EffortReadResources {
	return { catalog: new AgentCatalog(root), locations: createPrimaryLocationResolver() };
}
function readPage(root: string, self: Parameters<typeof readRelatedEfforts>[1]) {
	return readRelatedEfforts(resources(root), self);
}
function intent(paths = ["extensions/agent"], branches = ["topic"]): PrimaryIntentClaim {
	return {
		purpose: "Effort awareness",
		integration: "Compose the change",
		authority: "The operator requested the change",
		scope: { paths, branches },
		contactThread: "storage/thread",
		updatedAt: "2026-10-04T10:00:00Z",
	};
}
function record(root: string, fields: Record<string, unknown> = {}): string {
	const id = typeof fields.id === "string" ? fields.id : randomUUID();
	writeFileSync(
		primaryEndpointPath(root, id),
		JSON.stringify({
			id,
			version: PRIMARY_ENDPOINT_VERSION,
			serverId: randomUUID(),
			cwd: "/work/topic",
			hostname: hostname(),
			pid: process.pid,
			socketPath: join(root, "missing.sock"),
			// A record of the current boot; an earlier start would read as a dead process.
			startedAt: new Date().toISOString(),
			...fields,
		}),
	);
	return id;
}
const self = () => ({ id: randomUUID(), cwd: "/work/topic", intentClaim: intent() });

it("uses the canonical common Git directory for separate worktrees", async (t) => {
	const root = rootFor(t);
	const repository = join(root, "repository");
	const worktree = join(root, "worktree");
	mkdirSync(repository);
	const git = (args: string[]) =>
		execFileSync("git", args, { cwd: repository, timeout: 3000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] });
	git(["init", "-q"]);
	git([
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"initial",
	]);
	git(["worktree", "add", "-q", "-b", "effort", worktree]);
	const main = await discoverPrimaryLocation(repository);
	const linked = await discoverPrimaryLocation(worktree);
	assert.equal(main.cwd, realpathSync(repository));
	assert.equal(main.repository, realpathSync(join(repository, ".git")));
	assert.equal(linked.repository, main.repository);
	record(root, { cwd: linked.cwd, repository: linked.repository });
	const page = await readPage(root, { id: randomUUID(), ...main });
	assert.equal(page.efforts[0]?.relationship, "repository");
	assert.deepEqual(await discoverPrimaryLocation(root), { cwd: realpathSync(root), repositoryState: "outside-git" });
});

it("excludes proven dead records and retains distinct foreign unknown and incompatible efforts", async (t) => {
	const root = rootFor(t);
	const dead = spawnSync(process.execPath, ["-e", ""], { timeout: 3000 });
	assert.ok(dead.pid);
	const deadId = record(root, { pid: dead.pid, version: "different" });
	const unknown = record(root, { hostname: "remote-host" });
	const incompatible = record(root, { version: "different" });
	const live = record(root);
	const unrelated = record(root, { cwd: "/elsewhere" });
	const reader = self();
	record(root, { id: reader.id });
	const page = await readPage(root, reader);
	assert.deepEqual(
		new Map(page.efforts.map((row) => [row.id, row.liveness])),
		new Map([
			[unknown, "unknown"],
			[incompatible, "incompatible"],
			[live, "live"],
			[unrelated, "live"],
		]),
	);
	assert.deepEqual(page.coverage, {
		visited: 5,
		unreadable: 0,
		dead: 1,
		unrelated: 1,
		omitted: 0,
		complete: true,
		reasons: [],
	});
	for (const id of [unknown, incompatible, unrelated]) assert.ok(existsSync(primaryEndpointPath(root, id)));
	assert.equal(existsSync(primaryEndpointPath(root, deadId)), false, "a proven dead record is removed");
});

it("classifies permission-denied process probes as unknown rather than dead", async (t) => {
	const root = rootFor(t);
	record(root);
	t.mock.method(process, "kill", () => {
		throw Object.assign(new Error("permission denied"), { code: "EPERM" });
	});
	const page = await readPage(root, self());
	assert.equal(page.efforts[0]?.liveness, "unknown");
	assert.equal(page.coverage.dead, 0);
});

it("matches cwd independently from Git and labels exact or prefix scope overlap as claim-derived", async (t) => {
	const root = rootFor(t);
	const id = record(root, {
		intentClaim: intent(["extensions/agent/manager.ts", "extensions/agent-other", "glob*"], ["topic", "other"]),
	});
	record(root, { repository: "/work/git-common" });
	const page = await readPage(root, self());
	assert.equal(page.efforts.length, 2);
	const declared = page.efforts.find((row) => row.id === id);
	assert.deepEqual(declared?.overlap, {
		basis: "intentClaim",
		paths: ["extensions/agent/manager.ts"],
		branches: ["topic"],
	});
	assert.equal(declared?.relationship, "cwd");
	const gitPage = await readPage(root, { ...self(), repository: "/different/git" });
	assert.equal(gitPage.efforts.length, 2);
	assert.ok(gitPage.efforts.every((row) => row.relationship === "cwd"));
});

it("reports malformed optional intent as unreadable without pretending the directory is empty", async (t) => {
	const root = rootFor(t);
	record(root, { intentClaim: { purpose: "incomplete" } });
	record(root, { repository: 12 });
	writeFileSync(join(root, ".primaries", `${randomUUID()}.json`), "not JSON");
	const page = await readPage(root, self());
	assert.deepEqual(page.coverage, {
		visited: 3,
		unreadable: 3,
		dead: 0,
		unrelated: 0,
		omitted: 0,
		complete: false,
		reasons: ["unreadable"],
	});
	assert.equal(page.efforts.length, 0);
});

it("bounds visits and results and reports exact visited omissions", async (t) => {
	const root = rootFor(t);
	for (let index = 0; index < 270; index += 1) record(root);
	const page = await readPage(root, self());
	assert.equal(page.coverage.visited, 256);
	assert.equal(page.efforts.length, 20);
	assert.equal(page.coverage.omitted, 236);
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["visit-limit", "result-limit"]);
	assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16384);
});

it("lists live efforts first and the most recent first, so the limits leave out the least relevant rows", async (t) => {
	const root = rootFor(t);
	const unknown = Array.from({ length: 25 }, () => record(root, { hostname: "remote-host" }));
	// Activity after every record's start decides the order; a start of this boot cannot be moved back.
	const activity = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
	const older = record(root, { lastActivityAt: activity(1) });
	const newer = record(root, { lastActivityAt: activity(2) });
	const page = await readPage(root, self());
	assert.equal(page.efforts.length, page.limits.results);
	assert.deepEqual(
		page.efforts.slice(0, 2).map((row) => [row.id, row.liveness]),
		[
			[newer, "live"],
			[older, "live"],
		],
	);
	assert.ok(page.efforts.slice(2).every((row) => row.liveness === "unknown"));
	assert.equal(page.coverage.omitted, unknown.length + 2 - page.limits.results);
	assert.deepEqual(page.coverage.reasons, ["result-limit"]);
});

it("ends the page at the first row that exceeds the byte limit, so no smaller, less relevant row follows it", async (t) => {
	const root = rootFor(t);
	const claim = (index: number) => ({ ...intent(), integration: `${index} ${"x".repeat(1900)}` });
	const live = Array.from({ length: 12 }, (_, index) =>
		record(root, {
			intentClaim: claim(index),
			lastActivityAt: new Date(Date.now() + (20 - index) * 60_000).toISOString(),
		}),
	);
	const small = record(root, { hostname: "remote-host" });
	const page = await readPage(root, self());
	const shown = page.efforts.map((row) => row.id);
	assert.ok(shown.length > 0 && shown.length < live.length, `${shown.length} rows fit`);
	assert.deepEqual(shown, live.slice(0, shown.length), "live rows keep their order, newest activity first");
	assert.ok(!shown.includes(small), "the small unknown row does not take the place of an omitted live row");
	assert.equal(page.coverage.omitted, live.length + 1 - shown.length);
	assert.deepEqual(page.coverage.reasons, ["byte-limit"]);
	assert.ok(Buffer.byteLength(JSON.stringify(page.efforts)) <= page.limits.bytes - 1024);
});

it("spends no visits on sockets and storage files beside the records", async (t) => {
	const root = rootFor(t);
	const catalog = new AgentCatalog(root);
	mkdirSync(catalog.root, { recursive: true });
	for (let index = 0; index < 300; index += 1) {
		writeFileSync(join(root, ".primaries", `${randomUUID()}.sock`), "");
		writeFileSync(join(catalog.root, `${randomUUID()}.sqlite`), "");
	}
	const peer = record(root);
	const page = await readRelatedEfforts({ catalog, locations: createPrimaryLocationResolver() }, self());
	assert.deepEqual(
		page.efforts.map((effort) => effort.id),
		[peer],
	);
	assert.equal(page.coverage.visited, 1);
	assert.equal(page.coverage.complete, true);
});

it("removes records of sessions that are proven dead and spends no visit on them", async (t) => {
	const root = rootFor(t);
	for (let index = 0; index < 300; index++) record(root, { startedAt: "2000-01-01T00:00:00.000Z" });
	const live = record(root);
	const page = await readPage(root, self());
	assert.deepEqual(
		page.efforts.map((effort) => effort.id),
		[live],
	);
	assert.equal(page.coverage.dead, 300);
	assert.equal(page.coverage.visited, 1, "a dead record costs no visit");
	assert.equal(page.coverage.complete, true);
	assert.deepEqual(
		readdirSync(join(root, ".primaries")).filter((name) => name.endsWith(".json")),
		[`${live}.json`],
		"dead records are removed",
	);
	const again = await readPage(root, self());
	assert.equal(again.coverage.dead, 0);
});

it("bounds serialized pages with large intent claims", async (t) => {
	const root = rootFor(t);
	const large = { ...intent(), purpose: "界".repeat(1024), integration: "i".repeat(2048), authority: "a".repeat(2048) };
	for (let index = 0; index < 8; index += 1) record(root, { intentClaim: large });
	const page = await readPage(root, self());
	assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16384);
	assert.ok(page.coverage.omitted > 0);
	assert.ok(page.coverage.reasons.includes("byte-limit"));
});

it("reports missing roots as complete empty pages and unreadable roots as incomplete", async (t) => {
	const root = rootFor(t);
	const empty = await readPage(join(root, "absent"), self());
	assert.equal(empty.coverage.complete, true);
	assert.equal(empty.coverage.visited, 0);
	const blocked = join(root, "blocked");
	writeFileSync(blocked, "not a directory");
	const page = await readPage(blocked, self());
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["directory-unreadable"]);
});

it("reports failed Git discovery explicitly instead of outside-git or unrelated", async (t) => {
	const root = rootFor(t);
	const previous = process.env.PATH;
	process.env.PATH = "";
	let location: Awaited<ReturnType<typeof discoverPrimaryLocation>>;
	try {
		location = await discoverPrimaryLocation(root);
	} finally {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
	}
	assert.equal(location.repositoryState, "unknown");
	assert.deepEqual(await discoverPrimaryLocation(join(root, "missing")), {
		cwd: join(root, "missing"),
		repositoryState: "unknown",
	});
	record(root);
	const page = await readPage(root, { id: randomUUID(), ...location });
	assert.equal(page.coverage.unrelated, 0);
	assert.equal(page.coverage.omitted, 0);
	assert.equal(page.efforts.length, 1);
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["repository-unknown"]);
	const unknownRecord = rootFor(t);
	record(unknownRecord, { repositoryState: "unknown" });
	assert.deepEqual((await readPage(unknownRecord, self())).coverage.reasons, ["repository-unknown"]);
});

it("uses declared intent alone for repository, cwd and machine purposes", async (t) => {
	const root = rootFor(t);
	const observedPurpose = { source: "interactive-input", text: "Later remark is not the work" };
	const repository = record(root, { repository: "/work/common", observedPurpose, intentClaim: intent() });
	const cwd = record(root, { observedPurpose, intentClaim: intent() });
	const machine = record(root, { cwd: "/other/project", observedPurpose, intentClaim: intent() });
	const page = await readPage(root, { ...self(), repository: "/work/common" });
	assert.equal(page.efforts.length, 3);
	for (const row of page.efforts) assert.equal(row.observedPurpose, undefined);
	assert.deepEqual(page.efforts.find((row) => row.id === repository)?.intentClaim, intent());
	assert.equal(page.efforts.find((row) => row.id === cwd)?.relationship, "cwd");
	assert.equal(page.efforts.find((row) => row.id === machine)?.purposeClaim, intent().purpose);
	assert.equal(JSON.stringify(page).includes(observedPurpose.text), false);
});

it("labels fallback origin only without intent and clears without retaining a stale declared competitor", async (t) => {
	const root = rootFor(t);
	const reader = self();
	for (const source of ["session-name", "interactive-input"]) {
		const observedPurpose = { source, text: `Known origin from ${source}` };
		const id = record(root, { observedPurpose, intentClaim: intent() });
		assert.equal((await readPage(root, reader)).efforts.find((row) => row.id === id)?.observedPurpose, undefined);
		record(root, { id, observedPurpose });
		const row = (await readPage(root, reader)).efforts.find((value) => value.id === id);
		assert.deepEqual(row?.observedPurpose, observedPurpose);
		assert.equal(row?.intentClaim, undefined);
		assert.equal(row?.purposeClaim, undefined);
	}
	const unknown = record(root, { intentClaim: intent() });
	record(root, { id: unknown });
	const row = (await readPage(root, reader)).efforts.find((value) => value.id === unknown);
	assert.equal(row?.intentClaim, undefined);
	assert.equal(row?.observedPurpose, undefined);
});

it("lists all local efforts, exposes machine purpose only, and marks declared gate plans", async (t) => {
	const root = rootFor(t);
	const claim = { ...intent(), scope: { ...intent().scope, fullGate: true } };
	const machine = record(root, { cwd: "/other/project", repository: "/other/common", intentClaim: claim });
	const related = record(root, { repository: "/work/common", intentClaim: claim });
	record(root, { cwd: "/foreign/project", hostname: "foreign", intentClaim: claim });
	const page = await readPage(root, { ...self(), repository: "/work/common" });
	const distant = page.efforts.find((row) => row.id === machine);
	assert.equal(distant?.relationship, "machine");
	assert.equal(distant?.purposeClaim, claim.purpose);
	assert.equal(distant?.contactThreadClaim, claim.contactThread);
	assert.equal(distant?.intentUpdatedAt, claim.updatedAt);
	assert.equal(distant?.intentClaim, undefined);
	assert.equal(distant?.overlap, undefined);
	assert.deepEqual(distant?.sharedSubstrates, ["machine-gates"]);
	const shared = page.efforts.find((row) => row.id === related);
	assert.equal(shared?.relationship, "repository");
	assert.deepEqual(shared?.sharedSubstrates, ["repository", "cwd", "machine-gates"]);
	assert.deepEqual(shared?.intentClaim, claim);
	assert.equal(page.coverage.unrelated, 1);
	assert.equal(page.efforts.length, 2);
});

it("does not claim a shared machine gate for foreign-host records", async (t) => {
	const root = rootFor(t);
	const claim = { ...intent(), scope: { ...intent().scope, fullGate: true } };
	record(root, { hostname: "foreign-host", repository: "/work/common", intentClaim: claim });
	const page = await readPage(root, { ...self(), repository: "/work/common", intentClaim: claim });
	assert.equal(page.efforts[0]?.liveness, "unknown");
	assert.deepEqual(page.efforts[0]?.sharedSubstrates, ["repository", "cwd"]);
});

function unsupportedNative(root: string) {
	return new AgentCatalog(root).create({
		cwd: "/work/topic",
		agentDir: root,
		packageDir: root,
		model: { provider: "fixture", modelId: "model" },
		thinkingLevel: "off",
		trust: true,
	});
}

it("counts unsupported native producers separately from omitted claims and contains corrupt records", async (t) => {
	const root = rootFor(t);
	unsupportedNative(root);
	let page = await readPage(root, self());
	assert.equal(page.coverage.unsupported, 1);
	assert.equal(page.coverage.omitted, 0);
	assert.equal(page.coverage.complete, true);
	writeFileSync(join(new AgentCatalog(root).root, `${randomUUID()}.json`), "corrupt catalogue record");
	page = await readPage(root, self());
	assert.equal(page.coverage.unsupported, 1);
	assert.equal(page.coverage.unreadable, 1);
	assert.equal(page.coverage.omitted, 0);
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["native-record-unreadable"]);
});

it("reports incomplete coverage when ordinary endpoints use the exact visit budget before native records", async (t) => {
	const root = rootFor(t);
	const producer = unsupportedNative(root);
	writeFileSync(new AgentCatalog(root).path(producer.storageId), "corrupt catalogue record");
	for (let index = 0; index < 256; index++) record(root, { cwd: "/outside" });
	const page = await readRelatedEfforts(resources(root), self(), { prompt: true, matches: async () => false });
	assert.equal(page.coverage.visited, page.limits.visits);
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["visit-limit"]);
});

it("does not count an omitted native claim again as an unsupported producer", async (t) => {
	const root = rootFor(t),
		record = unsupportedNative(root),
		catalog = new AgentCatalog(root);
	const view = boundCatalogView({
		updatedAt: "2026-01-01T00:00:00.000Z",
		storageId: record.storageId,
		rows: [
			{
				id: record.storageId,
				storageId: record.storageId,
				cwd: record.cwd,
				modifiedAt: 1,
				owner: "here",
				state: "idle",
				cost: 0,
				partial: false,
			},
		],
	});
	writeFileSync(
		catalog.path(record.storageId),
		JSON.stringify({
			...record,
			view: { ...view, intentClaims: { rows: {}, coverage: { complete: false, omitted: 1 } } },
		}),
	);
	const page = await readPage(root, self());
	assert.equal(page.coverage.unsupported, undefined);
	assert.equal(page.coverage.omitted, 1);
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["native-intent-incomplete"]);
});

it("spends visits only on declared native claims, so a claim behind hundreds of undeclared conversations is seen", async (t) => {
	const root = rootFor(t);
	const catalog = new AgentCatalog(root);
	const natives = Array.from({ length: 301 }, () => unsupportedNative(root)).sort((a, b) =>
		a.storageId.localeCompare(b.storageId),
	);
	const claimed = natives.at(-1);
	assert.ok(claimed);
	const publish = (record: (typeof natives)[number], metadata: NativeIntentMetadata | null) => {
		const rows = [
			{
				id: record.storageId,
				storageId: record.storageId,
				cwd: record.cwd,
				modifiedAt: 1,
				owner: "here",
				state: "idle",
				cost: 0,
				partial: false,
			},
		];
		const view = withIntentClaims(
			boundCatalogView({ updatedAt: "2026-01-01T00:00:00.000Z", storageId: record.storageId, rows }),
			{ rows: { [record.storageId]: metadata }, coverage: { complete: true, omitted: 0 } },
		);
		writeFileSync(catalog.path(record.storageId), JSON.stringify({ ...record, view }));
	};
	// Every conversation of a claim-capable host publishes a row; one without a claim publishes null.
	for (const record of natives.slice(0, -1)) publish(record, null);
	publish(claimed, {
		claim: intent(),
		cwd: claimed.cwd,
		repository: null,
		repositoryState: "outside-git",
		hostname: hostname(),
		startedAt: "2026-01-01T00:00:00.000Z",
		taskId: 1,
	});
	const paths = hostPaths(claimed);
	mkdirSync(dirname(paths.claim), { recursive: true });
	writeFileSync(
		paths.claim,
		JSON.stringify({
			token: "writer",
			sessionId: claimed.storageId,
			cwd: claimed.cwd,
			host: hostname(),
			createdAt: new Date().toISOString(),
			pid: process.pid,
		}),
	);
	t.mock.method(process, "kill", () => true);
	const page = await readPage(root, { id: randomUUID(), cwd: claimed.cwd, intentClaim: intent() });
	assert.deepEqual(
		page.efforts.map((effort) => effort.id),
		[claimed.storageId],
		"the claim behind 300 undeclared conversations is seen",
	);
	assert.equal(page.coverage.visited, 1, "undeclared conversations cost no visit");
	assert.ok(!page.coverage.reasons.includes("visit-limit"));
});

it("retains unknown native efforts and omits ended generations with their declarations", async (t) => {
	const root = rootFor(t);
	const native = unsupportedNative(root);
	const catalog = new AgentCatalog(root);
	const metadata: NativeIntentMetadata = {
		claim: { ...intent(), scope: { ...intent().scope, fullGate: true } },
		cwd: native.cwd,
		repository: null,
		repositoryState: "outside-git",
		hostname: hostname(),
		startedAt: "2026-01-01T00:00:00.000Z",
		taskId: 2,
	};
	const rows = [
		{
			id: native.storageId,
			storageId: native.storageId,
			cwd: native.cwd,
			modifiedAt: 1,
			owner: "here",
			state: "idle",
			cost: 0,
			partial: false,
		},
		{
			id: `${native.storageId}:2`,
			storageId: native.storageId,
			cwd: native.cwd,
			modifiedAt: 2,
			owner: "here",
			state: "idle",
			cost: 0,
			partial: false,
		},
	];
	const view = withIntentClaims(
		boundCatalogView({ updatedAt: "2026-01-01T00:00:00.000Z", storageId: native.storageId, rows }),
		{
			rows: Object.fromEntries(rows.map((row) => [row.id, metadata])),
			coverage: { complete: true, omitted: 0 },
		},
	);
	writeFileSync(catalog.path(native.storageId), JSON.stringify({ ...native, view }));
	const paths = hostPaths(native);
	mkdirSync(dirname(paths.claim), { recursive: true });
	writeFileSync(
		paths.claim,
		JSON.stringify({
			token: "writer",
			sessionId: native.storageId,
			cwd: native.cwd,
			host: hostname(),
			createdAt: new Date().toISOString(),
			pid: process.pid,
		}),
	);
	const spy = t.mock.method(process, "kill", () => true);
	const page = await readPage(root, { id: randomUUID(), cwd: native.cwd, intentClaim: intent() });
	assert.equal(page.efforts.length, 2);
	assert.ok(page.efforts.every((row) => row.liveness === "unknown"));
	assert.ok(page.efforts.every((row) => row.intentClaim?.scope.fullGate === true));
	assert.ok(
		page.efforts.every((row) => row.sharedSubstrates?.includes("machine-gates")),
		"a running Durable agent reads as unknown, and its declared gate still binds",
	);
	assert.ok(spy.mock.callCount() > 0, "process presence remains unknown");
	const ended = {
		token: "writer",
		sessionId: native.storageId,
		cwd: native.cwd,
		host: hostname(),
		createdAt: "2026-01-01T00:00:00.000Z",
		endedAt: "2026-01-01T00:00:01.000Z",
		pid: process.pid,
	};
	writeFileSync(paths.claim, JSON.stringify(ended));
	const retired = await readPage(root, { id: randomUUID(), cwd: native.cwd, intentClaim: intent() });
	assert.deepEqual(retired.efforts, []);
	spy.mock.mockImplementation(() => {
		throw Object.assign(new Error("gone"), { code: "ESRCH" });
	});
	const { endedAt: _endedAt, ...unmarked } = ended;
	writeFileSync(paths.claim, JSON.stringify(unmarked));
	assert.deepEqual((await readPage(root, { id: randomUUID(), cwd: native.cwd, intentClaim: intent() })).efforts, []);
	// A one-shot writer such as a cold stop leaves an empty lease file: no serving host is recorded.
	spy.mock.mockImplementation(() => true as const);
	writeFileSync(paths.claim, "");
	const unserved = await readPage(root, { id: randomUUID(), cwd: native.cwd, intentClaim: intent() });
	assert.deepEqual(unserved.efforts, []);
	assert.equal(unserved.coverage.dead, 2);
	writeFileSync(paths.claim, "{");
	const malformed = await readPage(root, { id: randomUUID(), cwd: native.cwd, intentClaim: intent() });
	assert.deepEqual(
		malformed.efforts.map((row) => row.liveness),
		["unknown", "unknown"],
		"a malformed lease stays unknown",
	);
});

it("covers every native record and shares result and byte caps with ordinary records without counting unsupported claims as omissions", async (t) => {
	const root = rootFor(t);
	for (let index = 0; index < 140; index++) {
		record(root);
		unsupportedNative(root);
	}
	const page = await readPage(root, self());
	assert.equal(page.coverage.visited, 140, "native records cost no visit; only claim rows do");
	assert.equal(page.efforts.length, page.limits.results);
	assert.equal(page.coverage.omitted, 140 - page.limits.results);
	assert.equal(page.coverage.unsupported, 140, "every native record is covered");
	assert.equal(page.coverage.complete, false);
	assert.deepEqual(page.coverage.reasons, ["result-limit"]);
	assert.ok(Buffer.byteLength(JSON.stringify(page)) <= page.limits.bytes);
});
