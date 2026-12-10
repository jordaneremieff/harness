import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { digest, LIMITS, MarkdownStore, planPublication, StoreError, type WriteInput } from "./store.ts";

const scratch = tmpdir();
function input(source = "# Exact 🦘\né\n"): WriteInput {
	return { title: "Unicode 🦘", source, contentOrigin: { kind: "tool", capturedAt: "2026-01-02T00:00:00Z" } };
}
async function fixture(run: (store: MarkdownStore, root: string) => Promise<void>) {
	const root = await mkdtemp(join(scratch, "markdown-store-"));
	try {
		await run(new MarkdownStore(root), root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
const code = (value: string) => (error: unknown) => error instanceof StoreError && error.code === value;
test("identity reads do not create a store or take the writer lock", () =>
	fixture(async (store, root) => {
		const absent = new MarkdownStore(join(root, "absent"));
		assert.equal(await absent.identity(), undefined);
		await assert.rejects(stat(absent.root), { code: "ENOENT" });
		const identity = await store.initialise();
		await mkdir(join(root, ".lock"));
		assert.deepEqual(await store.identity(), identity);
		await rm(join(root, ".lock"), { recursive: true });
		await writeFile(join(root, "store.json"), "not json");
		await assert.rejects(store.identity(), code("store-failure"));
		await writeFile(join(root, "store.json"), JSON.stringify({ version: 1, storeId: "wrong" }));
		await assert.rejects(store.identity(), code("store-failure"));
	}));
test("oversized store records are refused before document reads and listing", () =>
	fixture(async (store, root) => {
		const saved = await store.create(input());
		const base = join(root, "documents", saved.document.id);
		const revisionPath = join(base, "revisions/1/revision.json");
		await writeFile(revisionPath, JSON.stringify({ ...saved.revision, padding: "x".repeat(LIMITS.recordBytes) }));
		await assert.rejects(store.get(saved.document.id), code("store-failure"));
		await writeFile(revisionPath, JSON.stringify(saved.revision));
		await writeFile(
			join(base, "document.json"),
			JSON.stringify({ ...saved.document, padding: "x".repeat(LIMITS.recordBytes) }),
		);
		await assert.rejects(store.get(saved.document.id), code("store-failure"));
		const listed = await store.list();
		assert.equal(listed.unreadable, 1);
		assert.deepEqual(listed.documents, []);
	}));
test("create, snapshots, updates, old revisions, distinct creates and reuse", () =>
	fixture(async (store) => {
		const first = await store.create(input());
		assert.equal(first.source, input().source);
		assert.equal(first.document.revision, 1);
		assert.notEqual((await store.create(input())).document.id, first.document.id);
		const plan = planPublication(input());
		const keyed = await store.create(input(), { plan });
		assert.equal((await store.create(input(), { plan })).document.id, keyed.document.id);
		await assert.rejects(store.create(input("other"), { plan }), code("replay-conflict"));
		const reused = await store.create(input(), { reuseKey: "explicit" });
		assert.equal(reused.created, true);
		assert.equal(reused.replayed, false);
		const returned = await store.create(input(), { reuseKey: "explicit" });
		assert.equal(returned.document.id, reused.document.id);
		assert.equal(returned.replayed, true);
		await assert.rejects(store.create(input("other"), { reuseKey: "explicit" }), code("replay-conflict"));
		await store.update(first.document.id, 1, input("second"));
		assert.equal((await store.get(first.document.id, 1)).source, input().source);
		await assert.rejects(store.update(first.document.id, 1, input("stale")), code("conflict"));
		const snap = await store.snapshot("response\0a\0b\0c", "response", input());
		assert.equal((await store.snapshot("response\0a\0b\0c", "response", input())).document.id, snap.document.id);
		assert.equal((await store.snapshot("response\0a\0b\0c", "response", input("changed"))).revision.revision, 2);
	}));
for (const checkpoint of ["revision", "pointer"] as const)
	test(`SIGKILL at ${checkpoint} preserves complete reads and the original receipt`, { timeout: 10000 }, () =>
		fixture(async (store, root) => {
			const first = await store.create(input());
			const id = first.document.id;
			const update = { ...input("# Original update 🦘\r\n"), invocationDigest: digest("fixed update invocation") };
			const plan = planPublication(update, id, 1);
			const killed = await worker(
				root,
				`const s=new MarkdownStore(root,step=>{if(step===${JSON.stringify(checkpoint)}){process.stdout.write(step,()=>process.kill(process.pid,'SIGKILL'));return new Promise(()=>{});}});await s.update(${JSON.stringify(id)},1,${JSON.stringify(update)},{plan:${JSON.stringify(plan)}});throw new Error('Checkpoint was not reached');`,
				"SIGKILL",
			);
			assert.equal(killed, checkpoint);
			const visible = await store.get(id);
			assert.equal(visible.document.revision, checkpoint === "revision" ? 1 : 2);
			assert.equal(visible.source, checkpoint === "revision" ? first.source : update.source);
			assert.equal(visible.document.digest, digest(visible.source));
			assert.equal(visible.document.bytes, Buffer.byteLength(visible.source));
			assert.equal((await stat(join(root, ".lock"))).isDirectory(), true);
			// Only the dead writer's lock is aged; acquisition still exercises proper-lockfile's stale-lock removal.
			await utimes(join(root, ".lock"), 0, 0);
			const retried = await store.update(id, 1, { ...update, source: "changed after process loss" }, { plan });
			assert.equal(retried.revision.revision, 2);
			assert.equal(retried.revision.publication, plan.publicationId);
			assert.equal(retried.source, update.source);
			assert.equal(retried.revision.digest, digest(update.source));
			await store.update(id, 2, input("third"));
			const replay = await store.update(id, 1, update, { plan });
			assert.equal(replay.revision.revision, 2);
			assert.equal(replay.source, update.source);
			assert.equal(replay.replayed, true);
			assert.equal((await store.get(id)).source, "third");
			assert.equal((await store.get(id, 1)).source, first.source);
		}),
	);
test("foreign orphan is replaced and its stale producer conflicts", () =>
	fixture(async (store, root) => {
		const first = await store.create(input());
		const id = first.document.id;
		const old = input("orphan");
		const plan = planPublication(old, id, 1);
		await assert.rejects(
			new MarkdownStore(root, (step) => {
				if (step === "revision") throw new Error("crash");
			}).update(id, 1, old, { plan }),
		);
		await store.update(id, 1, input("winner"));
		await assert.rejects(store.update(id, 1, old, { plan }), code("conflict"));
		assert.equal((await store.get(id)).source, "winner");
	}));
test("intent crash, bounds, modes, prefix, open request and portable assets", () =>
	fixture(async (store, root) => {
		await assert.rejects(
			new MarkdownStore(root, (step) => {
				if (step === "intent") throw new Error("crash");
			}).create(input(), { reuseKey: "intent" }),
		);
		const asset = Buffer.from("synthetic");
		const assetDigest = digest(asset);
		const record = {
			kind: "image" as const,
			reference: "a.png",
			state: "retained" as const,
			file: `assets/${assetDigest.slice(7)}.png`,
			mediaType: "image/png",
			bytes: asset.length,
			digest: assetDigest,
		};
		const withAsset = {
			...input(),
			assets: [{ record, data: asset }],
			references: { state: "inspected" as const, truncated: false, omitted: 0, items: [record] },
		};
		const saved = await store.create(withAsset);
		assert.equal((await store.create(input(), { reuseKey: "intent" })).revision.revision, 1);
		assert.equal(await store.resolve(saved.document.id.slice(0, 9)), saved.document.id);
		assert.equal((await store.list({ limit: 1 })).bounded, false);
		assert.equal((await stat(root)).mode & 0o777, 0o700);
		const request = await store.writeOpenRequest(saved.document.id, 1, null);
		assert.equal((await stat(request)).mode & 0o777, 0o600);
		const requestData = JSON.parse(await readFile(request, "utf8"));
		assert.equal(requestData.document, saved.document.id);
		assert.equal(requestData.revision, 1);
		assert.equal(requestData.digest, saved.revision.digest);
		assert.equal(requestData.storeId, (await store.initialise()).storeId);
		await assert.rejects(store.writeOpenRequest(saved.document.id, 99), code("not-found"));
		const other = await mkdtemp(join(scratch, "markdown-copy-"));
		try {
			await mkdir(join(other, "documents"));
			await cp(join(root, "documents", saved.document.id), join(other, "documents", saved.document.id), {
				recursive: true,
			});
			assert.deepEqual(await new MarkdownStore(other).get(saved.document.id), {
				document: saved.document,
				revision: saved.revision,
				source: saved.source,
				standing: "inbox",
			});
			assert.deepEqual(
				await readFile(
					join(other, "documents", saved.document.id, "revisions/1", `assets/${assetDigest.slice(7)}.png`),
				),
				asset,
			);
		} finally {
			await rm(other, { recursive: true, force: true });
		}
		await store.create(input("a".repeat(LIMITS.sourceBytes)));
		await assert.rejects(store.create(input("a".repeat(LIMITS.sourceBytes + 1))), code("too-large"));
		const source = join(root, "documents", saved.document.id, "revisions/1/source.md");
		assert.equal((await stat(source)).mode & 0o777, 0o600);
		const ambiguous = `${saved.document.id.slice(0, 6)}${"f".repeat(17)}`;
		if (ambiguous !== saved.document.id) {
			const dir = join(root, "documents", ambiguous);
			await mkdir(dir);
			await writeFile(join(dir, "document.json"), JSON.stringify({ ...saved.document, id: ambiguous }));
			await assert.rejects(store.resolve(saved.document.id.slice(0, 6)), code("invalid"));
		}
	}));
test("snapshot source hints survive a missing directory and a crash before document creation", () =>
	fixture(async (store, root) => {
		const first = await store.snapshot("file-source", "file", input());
		await rm(join(root, "snapshots", first.document.id), { recursive: true });
		const repaired = await store.snapshot("file-source", "file", input("restored"));
		assert.equal(repaired.document.id, first.document.id);
		assert.equal(repaired.source, "restored");
		const crashing = new MarkdownStore(root, (step) => {
			if (step === "source-index") throw new Error("crash");
		});
		await assert.rejects(crashing.snapshot("reserved", "response", input()));
		const index = JSON.parse(await readFile(join(root, "sources", `${digest("reserved").slice(7)}.json`), "utf8"));
		const recovered = await store.snapshot("reserved", "response", input());
		assert.equal(recovered.document.id, index.documentId);
		assert.equal((await store.list({ kind: "response" })).documents.length, 1);
	}));
test("adopted orphan supplies the pointer metadata when source bytes changed", () =>
	fixture(async (store, root) => {
		const first = await store.create(input());
		const original = { ...input("original orphan"), invocationDigest: digest("canonical file invocation") };
		const plan = planPublication(original, first.document.id, 1);
		await assert.rejects(
			new MarkdownStore(root, (step) => {
				if (step === "revision") throw new Error("crash");
			}).update(first.document.id, 1, original, { plan }),
		);
		const result = await store.update(
			first.document.id,
			1,
			{ ...original, title: "Changed file", source: "other bytes" },
			{ plan },
		);
		assert.equal(result.source, "original orphan");
		assert.equal(result.document.digest, result.revision.digest);
		assert.equal(result.document.bytes, result.revision.bytes);
		assert.equal(result.document.title, result.revision.title);
	}));
test("the writer lock stays inside the root and UTF-8 byte order marks remain exact", () =>
	fixture(async (store, root) => {
		let lockSeen = false;
		const checked = new MarkdownStore(root, async (step) => {
			if (step === "pointer") {
				assert.equal((await stat(join(root, ".lock"))).mode & 0o777, 0o700);
				lockSeen = true;
			}
		});
		const source = "\ufeff# Exact BOM\r\n";
		const saved = await checked.create(input(source));
		assert.equal(saved.source, source);
		assert.equal(lockSeen, true);
		await assert.rejects(stat(`${root}.lock`), { code: "ENOENT" });
		assert.equal((await store.get(saved.document.id)).source, source);
	}));
test("collections isolate snapshots and recent listing applies its result limit after sorting", () =>
	fixture(async (store, root) => {
		const first = await store.create(input("first"));
		const second = await store.create(input("second"));
		const third = await store.create(input("third"));
		for (const [saved, updatedAt] of [
			[first, "2026-01-03T00:00:00.000Z"],
			[second, "2026-01-01T00:00:00.000Z"],
			[third, "2026-01-02T00:00:00.000Z"],
		] as const)
			await writeFile(
				join(root, "documents", saved.document.id, "document.json"),
				JSON.stringify({ ...saved.document, updatedAt }),
			);
		const recent = await store.list({ limit: 1 });
		assert.equal(recent.documents[0]?.id, first.document.id);
		assert.equal(recent.bounded, false);
		assert.equal(recent.scanned, 3);
		const snapshot = await store.snapshot("response", "response", input());
		assert.equal((await store.get(snapshot.document.id)).document.kind, "response");
		assert.equal((await store.list()).documents.length, 3);
		assert.equal((await store.list({ kind: "response" })).documents.length, 1);
		assert.equal(await store.resolve(snapshot.document.id.slice(0, 12)), snapshot.document.id);
		const snapshotPath = join(root, "snapshots", snapshot.document.id, "document.json");
		await writeFile(snapshotPath, JSON.stringify({ ...snapshot.document, kind: "published" }));
		await assert.rejects(store.get(snapshot.document.id), code("store-failure"));
		const namesOnly = "md-eeeeeeeeeeeeeeeeeeee";
		await mkdir(join(root, "snapshots", namesOnly));
		assert.equal(await store.resolve("md-eeeeee"), namesOnly);
		await assert.rejects(store.list({ limit: Number.NaN }), code("invalid"));
	}));
test("listing isolates malformed pointer fields before filtering and sorting", () =>
	fixture(async (store, root) => {
		const healthy = await store.create(input());
		const missing = ["version", "id", "kind", "title", "createdAt", "updatedAt", "revision", "digest", "bytes"].map(
			(key) => {
				const record: Record<string, unknown> = { ...healthy.document };
				delete record[key];
				return record;
			},
		);
		const changes = [
			{ version: 2 },
			{ id: "wrong" },
			{ kind: "other" },
			{ revision: 0 },
			{ revision: 1.5 },
			{ revision: "1" },
			{ title: null },
			{ title: {} },
			{ title: "" },
			{ title: " " },
			{ title: "x\nline" },
			{ title: "x\u202e" },
			{ title: "\ud800" },
			{ title: "🦘".repeat(LIMITS.titleChars + 1) },
			{ createdAt: null },
			{ createdAt: 1 },
			{ createdAt: "invalid" },
			{ createdAt: "2026-02-30T00:00:00.000Z" },
			{ updatedAt: null },
			{ updatedAt: 1 },
			{ updatedAt: "invalid" },
			{ updatedAt: "2026-02-30T00:00:00.000Z" },
			{ digest: null },
			{ digest: 1 },
			{ digest: "sha256:wrong" },
			{ bytes: null },
			{ bytes: "1" },
			{ bytes: -1 },
			{ bytes: 1.5 },
			{ bytes: LIMITS.sourceBytes + 1 },
		].map((change) => ({ ...healthy.document, ...change }));
		const malformed: unknown[] = [...missing, ...changes, null, [], 1];
		for (const [index, record] of malformed.entries()) {
			const id = `md-${index.toString(16).padStart(20, "0")}`;
			const value =
				record &&
				!Array.isArray(record) &&
				typeof record === "object" &&
				"id" in record &&
				record.id === healthy.document.id
					? { ...record, id }
					: record;
			const path = join(root, "documents", id);
			await mkdir(path);
			await writeFile(join(path, "document.json"), JSON.stringify(value));
		}
		for (const match of [undefined, (record: { title: string }) => record.title.toLowerCase().includes("unicode")]) {
			const listed = await store.list({ match });
			assert.deepEqual(listed.documents, [{ ...healthy.document, standing: "inbox" }]);
			assert.equal(listed.unreadable, malformed.length);
			assert.equal(listed.scanned, malformed.length + 1);
			assert.equal(listed.matched, 1);
			assert.equal(listed.bounded, false);
		}
		assert.equal((await store.get(healthy.document.id)).source, healthy.source);
	}));
test("a failed write removes its own staging directory and keeps the committed document", () =>
	fixture(async (store, root) => {
		const staging = async (path: string) => (await readdir(path)).filter((name) => name.startsWith(".tmp-"));
		await assert.rejects(
			new MarkdownStore(root, (step) => {
				if (step === "revision") throw new Error("interrupted");
			}).create(input()),
		);
		assert.deepEqual(await staging(join(root, "documents")), []);
		const first = await store.create(input());
		await mkdir(join(root, "documents", first.document.id, "revisions/2/occupied"), { recursive: true });
		await assert.rejects(store.update(first.document.id, 1, input("second")));
		assert.deepEqual(await staging(join(root, "documents", first.document.id, "revisions")), []);
		assert.equal((await store.get(first.document.id)).source, first.source);
	}));
test("a write removes staging directories older than one day and keeps newer ones and committed revisions", () =>
	fixture(async (store, root) => {
		const first = await store.create(input());
		const old = [
			join(root, "documents", `.tmp-${randomUUID()}`),
			join(root, "snapshots", `.tmp-${randomUUID()}`),
			join(root, "documents", first.document.id, "revisions", `.tmp-${randomUUID()}`),
		];
		const fresh = join(root, "documents", `.tmp-${randomUUID()}`);
		for (const path of [...old, fresh]) {
			await mkdir(join(path, "revisions/1"), { recursive: true });
			await writeFile(join(path, "revisions/1/source.md"), "left behind");
		}
		const lastWeek = new Date(Date.now() - 7 * 86400000);
		for (const path of old) await utimes(path, lastWeek, lastWeek);
		await utimes(join(root, "documents", first.document.id), lastWeek, lastWeek);
		await utimes(join(root, "documents", first.document.id, "revisions/1"), lastWeek, lastWeek);
		await store.update(first.document.id, 1, input("second"));
		for (const path of old) await assert.rejects(stat(path), { code: "ENOENT" });
		assert.equal((await stat(fresh)).isDirectory(), true);
		assert.equal((await store.get(first.document.id, 1)).source, first.source);
		assert.equal((await store.get(first.document.id)).source, "second");
	}));
test("a revision record larger than the reader's record limit is refused before any staging", () =>
	fixture(async (store, root) => {
		const items = Array.from({ length: 256 }, (_, i) => ({
			kind: "image" as const,
			reference: `https://example.invalid/${i}/${"a".repeat(1100)}`,
			state: "external" as const,
		}));
		await assert.rejects(
			store.create({ ...input(), references: { state: "inspected", truncated: false, omitted: 0, items } }),
			code("too-large"),
		);
		assert.deepEqual(await readdir(join(root, "documents")), []);
	}));
function worker(root: string, expression: string, expectedSignal?: NodeJS.Signals): Promise<string> {
	const module = fileURLToPath(new URL("./store.ts", import.meta.url));
	const script = `import {MarkdownStore} from ${JSON.stringify(module)}; import {writeFileSync} from 'node:fs'; import {join} from 'node:path'; const root=${JSON.stringify(root)}; const i=${JSON.stringify(input())}; ${expression}`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 10000,
			killSignal: "SIGKILL",
		});
		let output = "";
		let error = "";
		child.stdout.on("data", (chunk) => {
			output = `${output}${chunk}`.slice(-4096);
		});
		child.stderr.on("data", (chunk) => {
			error = `${error}${chunk}`.slice(-4096);
		});
		child.on("error", reject);
		child.on("close", (status, signal) =>
			(expectedSignal ? signal === expectedSignal : status === 0)
				? resolve(output.trim())
				: reject(new Error(`exit ${status}, signal ${signal}: ${error}`)),
		);
	});
}
test("same-key process races preserve one reuse receipt and one source snapshot", { timeout: 15000 }, () =>
	fixture(async (store, root) => {
		const receipt = `console.log(JSON.stringify({id:r.document.id,revision:r.revision.revision,digest:r.revision.digest}));`;
		const create = `const s=new MarkdownStore(root); const r=await s.create(i,{reuseKey:'same'}); ${receipt}`;
		const same = await Promise.all([worker(root, create), worker(root, create)]);
		assert.equal(same[0], same[1]);
		const different = (source: string) =>
			`const s=new MarkdownStore(root); try {const r=await s.create({...i,source:${JSON.stringify(source)}},{reuseKey:'different'}); ${receipt}} catch(e){ console.log(e.code); }`;
		const conflict = await Promise.all([worker(root, different("one")), worker(root, different("two"))]);
		assert.equal(conflict.filter((value) => value === "replay-conflict").length, 1);
		const snapshot = `const s=new MarkdownStore(root); const r=await s.snapshot('file\\0same','file',i); ${receipt}`;
		const snapshots = await Promise.all([worker(root, snapshot), worker(root, snapshot)]);
		assert.equal(snapshots[0], snapshots[1]);
		assert.equal((await store.list()).documents.length, 2);
		assert.equal((await store.list({ kind: "file" })).documents.length, 1);
	}),
);
test("a crashed writer leaves only an ignored temporary reuse record", { timeout: 25000 }, () =>
	fixture(async (store, root) => {
		await assert.rejects(
			worker(
				root,
				`const s=new MarkdownStore(root,(step)=>{if(step==='reuse-temp'){writeFileSync(join(root,'reuse','incomplete.json.tmp-crashed'),'{');process.exit(23);}});await s.create(i,{reuseKey:'crashed'});`,
			),
			/exit 23/,
		);
		const result = await store.create(input(), { reuseKey: "crashed" });
		assert.equal(result.revision.revision, 1);
		assert.equal((await store.list()).documents.length, 1);
	}),
);
test("a reader sees the old revision while a writer pauses before pointer replacement", { timeout: 5000 }, () =>
	fixture(async (store, root) => {
		const first = await store.create(input());
		let published!: () => void;
		let release!: () => void;
		const reached = new Promise<void>((resolve) => {
			published = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const writer = new MarkdownStore(root, async (step) => {
			if (step === "revision") {
				published();
				await released;
			}
		});
		const writing = writer.update(first.document.id, 1, input("second"));
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				reached,
				writing.then(() => {
					throw new Error("Writer did not pause");
				}),
			]);
			const old = await Promise.race([
				store.get(first.document.id),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error("Reader waited for the writer lock")), 2000);
				}),
			]);
			assert.equal(old.document.revision, 1);
			assert.equal(old.source, first.source);
			assert.equal(old.document.digest, first.revision.digest);
		} finally {
			clearTimeout(timer);
			release();
			await writing;
		}
		const current = await store.get(first.document.id);
		assert.equal(current.document.revision, 2);
		assert.equal(current.source, "second");
		assert.equal(current.document.digest, digest("second"));
		assert.equal((await store.get(first.document.id, 1)).source, first.source);
	}),
);
function child(root: string, id?: string): Promise<string> {
	const module = fileURLToPath(new URL("./store.ts", import.meta.url));
	const script = `import {MarkdownStore} from ${JSON.stringify(module)}; const s=new MarkdownStore(${JSON.stringify(root)}); const i=${JSON.stringify(input())}; try {const r=await ${id ? `s.update(${JSON.stringify(id)},1,i)` : "s.create(i)"}; console.log(r.document.id);} catch(e) {if(e.code==='conflict') console.log('conflict'); else throw e;}`;
	return new Promise((resolve, reject) => {
		const process = spawn(globalThis.process.execPath, ["--input-type=module", "-e", script], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		let error = "";
		process.stdout.on("data", (chunk) => {
			output += chunk;
		});
		process.stderr.on("data", (chunk) => {
			error += chunk;
		});
		process.on("error", reject);
		process.on("exit", (status) => (status === 0 ? resolve(output.trim()) : reject(new Error(error))));
	});
}
test("independent Node processes create distinct documents and exactly one update wins", { timeout: 20000 }, () =>
	fixture(async (store, root) => {
		const ids = await Promise.all(Array.from({ length: 4 }, () => child(root)));
		assert.equal(new Set(ids).size, 4);
		const id = ids[0];
		assert.ok(id);
		const results = await Promise.all(Array.from({ length: 4 }, () => child(root, id)));
		assert.equal(results.filter((value) => value !== "conflict").length, 1);
		assert.equal((await store.get(id)).document.revision, 2);
		assert.equal((await store.get(id, 1)).source, input().source);
	}),
);
test("standing is the person's own record: it moves by transition, refuses a whole bad batch and survives revisions", () =>
	fixture(async (store, root) => {
		const a = await store.create(input("# A\n"));
		const b = await store.create(input("# B\n"));
		const snapshot = await store.snapshot("file\0/srv/notes.md", "file", input("# Snapshot\n"));
		const ids = [a.document.id, b.document.id];
		const file = (id: string, collection = "documents") => join(root, collection, id, "standing.json");
		const pointer = () => readFile(join(root, "documents", a.document.id, "document.json"), "utf8");
		const before = await pointer();
		assert.equal(a.standing, "inbox");
		assert.deepEqual(await store.setStanding([a.document.id], "keep"), [
			{ id: a.document.id, standing: "kept", changed: true },
		]);
		const kept = JSON.parse(await readFile(file(a.document.id), "utf8"));
		assert.deepEqual(Object.keys(kept).sort(), ["at", "standing", "version"]);
		assert.equal(kept.standing, "kept");
		assert.equal(await pointer(), before, "a standing change never touches the pointer");
		assert.deepEqual(await store.setStanding(ids, "trash"), [
			{ id: a.document.id, standing: "trash", changed: true },
			{ id: b.document.id, standing: "trash", changed: true },
		]);
		assert.equal(JSON.parse(await readFile(file(a.document.id), "utf8")).from, "kept");
		assert.equal(JSON.parse(await readFile(file(b.document.id), "utf8")).from, "inbox");
		assert.deepEqual((await store.list()).documents, []);
		assert.deepEqual(
			(await store.list({ standing: ["trash"] })).documents.map((doc) => [doc.id, doc.standing]).sort(),
			ids.map((id) => [id, "trash"]).sort(),
		);
		const revised = await store.update(a.document.id, 1, input("# A, revised\n"));
		assert.equal(revised.standing, "trash", "a revision never restores a trashed document");
		assert.equal((await store.get(a.document.id)).standing, "trash");
		const refusedBytes = await readFile(file(b.document.id), "utf8");
		await assert.rejects(store.setStanding([b.document.id, a.document.id], "keep"), code("invalid"));
		await assert.rejects(store.setStanding([b.document.id, `md-${"0".repeat(20)}`], "restore"), code("not-found"));
		await assert.rejects(store.setStanding([b.document.id, b.document.id], "restore"), code("invalid"));
		await assert.rejects(store.setStanding([], "restore"), code("invalid"));
		assert.equal(await readFile(file(b.document.id), "utf8"), refusedBytes, "a refused batch writes nothing");
		assert.deepEqual(await store.setStanding(ids, "restore"), [
			{ id: a.document.id, standing: "kept", changed: true },
			{ id: b.document.id, standing: "inbox", changed: true },
		]);
		await assert.rejects(stat(file(b.document.id)), { code: "ENOENT" }, "inbox is the absence of the record");
		assert.deepEqual(await store.setStanding([a.document.id], "keep"), [
			{ id: a.document.id, standing: "kept", changed: false },
		]);
		assert.deepEqual(await store.setStanding([a.document.id], "unkeep"), [
			{ id: a.document.id, standing: "inbox", changed: true },
		]);
		await store.setStanding([snapshot.document.id], "trash");
		assert.equal((await store.get(snapshot.document.id)).standing, "trash");
		assert.deepEqual((await store.list({ kind: "file" })).documents, []);
		for (const bad of ["not json", JSON.stringify({ version: 1, standing: "kept" }), "x".repeat(5000)]) {
			await writeFile(file(snapshot.document.id, "snapshots"), bad);
			assert.equal((await store.get(snapshot.document.id)).standing, "inbox", "an invalid record reads as inbox");
		}
		await store.setStanding([snapshot.document.id], "keep");
		assert.equal(JSON.parse(await readFile(file(snapshot.document.id, "snapshots"), "utf8")).standing, "kept");
	}));

test("Inbox expiry moves stale Inbox publications to Trash and leaves Kept ones", async () => {
	const root = await mkdtemp(join(tmpdir(), "markdown-expiry-"));
	try {
		const store = new MarkdownStore(root);
		const input = (title: string) => ({
			title,
			source: `# ${title}`,
			contentOrigin: { kind: "tool" as const, capturedAt: new Date().toISOString() },
		});
		const stale = await store.create(input("Stale"));
		const kept = await store.create(input("Kept"));
		await store.setStanding([kept.document.id], "keep");
		assert.deepEqual(await store.expireInbox(14), [], "a recent document stays in the Inbox");
		const moved = await store.expireInbox(14, Date.now() + 15 * 86_400_000);
		assert.deepEqual(moved, [stale.document.id]);
		const trash = await store.list({ standing: ["trash"] });
		assert.deepEqual(
			trash.documents.map((document) => document.id),
			[stale.document.id],
		);
		assert.equal((await store.list({ standing: ["kept"] })).documents[0].id, kept.document.id);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
