import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { PANE_MODE } from "./pane-command.ts";
import { responseSnapshot } from "./responses.ts";
import {
	materializeAndReveal,
	type OperatorPanes,
	openLibrary,
	openProject,
	openStored,
	type RevealRuntime,
	readLaunchOrigin,
	revealNotice,
	saveResponse,
	selectStored,
	waitForAcceptance,
} from "./reveal.ts";
import { MarkdownStore } from "./store.ts";

/** Terminal-pane dispatches only: the origin capture is not a pane. */
const dispatches = (f: { calls: { args: string[] }[] }) => f.calls.filter(({ args }) => args[1] !== "capture");
const revealSaved = (
	saved: Awaited<ReturnType<Parameters<typeof materializeAndReveal>[0]>>,
	signal: AbortSignal,
	runtime: RevealRuntime,
	cwd?: string,
) => materializeAndReveal(async () => saved, signal, { gui: true, runtime, ...(cwd && { cwd }) });
const paneReceipt = { placement: "opaque receipt from the terminal-pane contract" };
const paneOrigin = {
	version: 1,
	terminal: "Rex",
	application: { bundleId: "com.superlogical.rex" },
	exact: { opaque: "captured locally" },
};
const created = JSON.stringify({ version: 1, outcome: "created", detail: "Created.", receipt: paneReceipt });
/** The open request that a terminal-pane dispatch names as the reader's argument. */
const dispatchedRequest = (options: { input?: string }) => JSON.parse(options.input ?? "null").argv.at(-1) as string;

async function fixture(build: unknown = { contract: 1, pane: PANE_MODE, paneOpenRequest: 1 }) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "markdown-reveal-")));
	const app = join(root, "client", "Reader.app");
	const resources = join(app, "Contents", "Resources");
	await mkdir(resources, { recursive: true });
	if (build !== null) await writeFile(join(resources, "build.json"), JSON.stringify(build));
	const store = new MarkdownStore(join(root, "host-store"));
	const result = await store.create({
		title: "Saved",
		source: "Exact saved Markdown",
		contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
	});
	const saved = await selectStored(store.root, result.document.id);
	const previous = process.env.PI_MARKDOWN_APP;
	process.env.PI_MARKDOWN_APP = app;
	const calls: { executable: string; args: string[] }[] = [];
	const runtime: RevealRuntime = {
		acceptanceMs: 5,
		run: async (executable, args) => {
			calls.push({ executable, args });
			return { stdout: args[1] === "capture" ? JSON.stringify(paneOrigin) : created };
		},
	};
	return {
		root,
		app,
		store,
		saved,
		calls,
		runtime,
		cleanup: async () => {
			if (previous === undefined) delete process.env.PI_MARKDOWN_APP;
			else process.env.PI_MARKDOWN_APP = previous;
			await rm(root, { recursive: true, force: true });
		},
	};
}
test("stored reader references require a successful selection or confirmed open", async (t) => {
	const f = await fixture();
	t.after(f.cleanup);
	const uses: string[] = [];
	const used = ({ id }: { id: string }) => uses.push(id);
	const signal = new AbortController().signal;
	const notConfirmed = await openStored(f.store.root, f.saved.documentId, signal, {
		gui: true,
		runtime: f.runtime,
		used,
	});
	assert.match(notConfirmed, /reader did not confirm/u);
	assert.equal(uses.length, 0);
	await openStored(f.store.root, f.saved.documentId, signal, { gui: false, used });
	assert.deepEqual(uses, [f.saved.documentId]);
});

test("the open request alone carries the terminal origin; another store identity is refused", async () => {
	const f = await fixture();
	try {
		let request = "";
		const runtime: RevealRuntime = {
			...f.runtime,
			run: async (_exe, args, options) => {
				if (args[1] === "capture") return { stdout: JSON.stringify(paneOrigin) };
				request = dispatchedRequest(options);
				return { stdout: created };
			},
		};
		const result = await revealSaved(f.saved, new AbortController().signal, runtime, f.root);
		assert.equal(result.state, "not-confirmed");
		const envelope = JSON.parse(await readFile(request, "utf8"));
		assert.deepEqual(envelope.launchOrigin, paneOrigin);
		assert.equal(envelope.document, f.saved.documentId);
		assert.equal(envelope.revision, 1);
		assert.equal(envelope.storeId, f.saved.storeId);
		assert.equal(envelope.digest, f.saved.digest);
		assert.equal("launchOrigin" in (await f.store.get(f.saved.documentId)).revision, false);
		await assert.rejects(selectStored(f.store.root, f.saved.documentId, "0".repeat(32)), /differs/u);
		await assert.rejects(
			selectStored(join(f.root, "remote-store"), f.saved.documentId, f.saved.storeId),
			/not readable/u,
		);
	} finally {
		await f.cleanup();
	}
});
test("default reveal dispatches one literal pinned request through the terminal-pane contract", async () => {
	const f = await fixture({ contract: 1, pane: PANE_MODE, paneOpenRequest: 1 });
	try {
		await f.store.update(f.saved.documentId, 1, {
			title: "Saved",
			source: "Newer source",
			contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
		});
		let requestPath = "";
		const calls: string[][] = [];
		const runtime: RevealRuntime = {
			...f.runtime,
			run: async (exe, args, options) => {
				calls.push([exe, ...args]);
				assert.equal(exe, process.execPath);
				if (args[1] === "capture") return { stdout: JSON.stringify(paneOrigin) };
				assert.match(args[0], /extensions\/rex\/terminal-pane\.ts$/u);
				assert.equal(args[1], "split");
				assert.ok(options.timeout > 5000);
				const payload = JSON.parse(options.input ?? "null");
				assert.deepEqual(payload.origin, paneOrigin);
				assert.equal(payload.version, 1);
				assert.deepEqual(payload.placement, { side: "left", share: 0.5 });
				requestPath = payload.argv.at(-1);
				assert.deepEqual(payload.argv, [
					join(f.app, "Contents", "MacOS", "MarkdownReader"),
					"--pane",
					"--root",
					f.root,
					requestPath,
				]);
				const envelope = JSON.parse(await readFile(requestPath, "utf8"));
				assert.equal(envelope.revision, 1);
				assert.equal(envelope.digest, f.saved.digest);
				assert.equal(envelope.storeId, f.saved.storeId);
				assert.deepEqual(envelope.launchOrigin, paneOrigin);
				await rm(requestPath);
				return { stdout: JSON.stringify({ version: 1, outcome: "created", detail: "Created.", receipt: paneReceipt }) };
			},
		};
		const outcome = await revealSaved(f.saved, new AbortController().signal, runtime, f.root);
		assert.equal(outcome.state, "accepted");
		if (outcome.state === "accepted") assert.deepEqual(outcome.pane.receipt, paneReceipt);
		assert.equal(calls.length, 2);
		assert.ok(requestPath);
	} finally {
		await f.cleanup();
	}
});

for (const mode of ["unavailable", "stale", "uncertain", "timeout", "malformed", "abort"] as const)
	test(`pane ${mode} never retries or opens another target`, async () => {
		const f = await fixture();
		try {
			const controller = new AbortController();
			let dispatches = 0;
			const output = { version: 1, outcome: mode, detail: "No confirmed placement.", receipt: paneReceipt };
			const runtime: RevealRuntime = {
				...f.runtime,
				run: async (exe, args) => {
					assert.equal(exe, process.execPath);
					if (args[1] === "capture") return { stdout: JSON.stringify(paneOrigin) };
					dispatches++;
					if (mode === "abort") controller.abort();
					if (["timeout", "abort"].includes(mode)) throw new Error("dispatch interrupted");
					if (mode === "malformed") return { stdout: "not JSON" };
					return { stdout: JSON.stringify(output) };
				},
			};
			const outcome = await revealSaved(f.saved, controller.signal, runtime);
			assert.equal(outcome.state, ["unavailable", "stale"].includes(mode) ? "pane-unavailable" : "pane-uncertain");
			assert.equal(dispatches, 1);
			if (outcome.state === "pane-uncertain" && mode === "uncertain")
				assert.deepEqual(outcome.pane.receipt, paneReceipt);
			if (outcome.state === "pane-unavailable")
				assert.equal(revealNotice(outcome), `Selected ${f.saved.documentId} revision 1. No confirmed placement.`);
			assert.equal((await f.store.get(f.saved.documentId)).source, "Exact saved Markdown");
			assert.equal((await readdir(join(f.store.root, "opens"))).length, 1);
		} finally {
			await f.cleanup();
		}
	});

for (const capture of ["null", "failed"] as const)
	test(`outside Rex (origin ${capture}) the reveal refuses in one sentence and writes no request`, async () => {
		const f = await fixture();
		try {
			let dispatches = 0;
			const runtime: RevealRuntime = {
				...f.runtime,
				run: async (_exe, args) => {
					if (args[1] !== "capture") dispatches++;
					if (capture === "failed") throw new Error("missing helper");
					return { stdout: "null" };
				},
			};
			const outcome = await revealSaved(f.saved, new AbortController().signal, runtime);
			assert.equal(outcome.state, "pane-unavailable");
			assert.equal(dispatches, 0);
			assert.deepEqual(await readdir(join(f.store.root, "opens")), []);
			let level = "";
			assert.equal(
				revealNotice(outcome, (value) => {
					level = value;
				}),
				`Selected ${f.saved.documentId} revision 1. The Markdown reader opens only in a Rex pane, and this session has no Rex pane to open it beside.`,
			);
			assert.equal(level, "warning");
		} finally {
			await f.cleanup();
		}
	});

test("an operator command opens or activates a tab in the connected operator pane", async (t) => {
	const f = await fixture();
	t.after(f.cleanup);
	const signal = new AbortController().signal;
	const navigations: { handle: string; action: unknown }[] = [];
	const operator = {
		handle: "11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222",
		origin: "operator" as const,
		reportedAt: Date.now(),
	};
	const panes: OperatorPanes = {
		list: () => [operator, { ...operator, handle: "agent-handle", origin: "agent" as const }] as never,
		execute: async (handle: string, action) => {
			navigations.push({ handle, action });
			return {
				status: "navigated" as const,
				workspace: "workspace",
				document: "document",
				handle,
				view: {
					kind: "empty" as const,
					title: "No open tabs",
					mode: "reading" as const,
					root: f.root,
					dirty: false,
					conflict: false,
				},
			};
		},
	};
	const outcome = await materializeAndReveal(async () => f.saved, signal, {
		gui: true,
		runtime: f.runtime,
		cwd: f.root,
		panes: async () => panes,
	});
	assert.equal(outcome.state, "navigated");
	assert.match(revealNotice(outcome), /confirmed the tab in your pane/u);
	assert.deepEqual(
		navigations.map(({ handle }) => handle),
		[operator.handle],
	);
	assert.deepEqual(navigations[0]?.action, {
		op: "navigate",
		storeId: f.saved.storeId,
		documentId: f.saved.documentId,
		revision: 1,
		digest: f.saved.digest,
	});
	// No pane was launched and no open request was written for a connected pane.
	assert.deepEqual(dispatches(f), []);
	assert.deepEqual(await readdir(join(f.store.root, "opens")).catch(() => []), []);

	// A failed navigation keeps its own message and never falls back to a second pane.
	const refusal = await materializeAndReveal(async () => f.saved, signal, {
		gui: true,
		runtime: f.runtime,
		cwd: f.root,
		panes: async () => ({
			...panes,
			execute: async () => ({ status: "busy" as const, message: "A navigation already awaits this pane." }),
		}),
	});
	assert.equal(refusal.state, "pane-unavailable");
	assert.match(revealNotice(refusal), /A navigation already awaits this pane/u);
	assert.deepEqual(dispatches(f), []);
});

test("an operator files command navigates the connected pane instead of splitting one", async (t) => {
	const f = await fixture({ contract: 1, pane: PANE_MODE, paneOpenRequest: 1, projectOpen: 1 });
	t.after(f.cleanup);
	const navigations: unknown[] = [];
	const notice = await openProject(
		{ root: f.root, view: "files", path: "src/a.ts", line: 2 },
		new AbortController().signal,
		{
			runtime: f.runtime,
			cwd: f.root,
			panes: async (): Promise<OperatorPanes> => ({
				list: () => [{ handle: "operator-handle", origin: "operator", reportedAt: 1 }] as never,
				execute: async (_handle, action) => {
					navigations.push(action);
					return {
						status: "navigated" as const,
						handle: "operator-handle",
						workspace: "w",
						document: "d",
						view: {
							kind: "project" as const,
							title: "files",
							mode: "reading" as const,
							root: f.root,
							dirty: false,
							conflict: false,
							project: { root: f.root, view: "files" as const },
						},
					};
				},
			}),
		},
	);
	assert.match(notice, /confirmed the files tab in your pane/u);
	assert.deepEqual(navigations, [
		{ op: "navigate", project: { root: f.root, view: "files", path: "src/a.ts", line: 2 } },
	]);
	assert.deepEqual(dispatches(f), []);
});

test("an operator library command focuses Explorer > Library in the connected pane without splitting another", async (t) => {
	const f = await fixture();
	t.after(f.cleanup);
	const navigations: unknown[] = [];
	const levels: string[] = [];
	const notice = await openLibrary(new AbortController().signal, {
		runtime: f.runtime,
		cwd: f.root,
		level: (level) => levels.push(level),
		panes: async (): Promise<OperatorPanes> => ({
			list: () => [{ handle: "operator-handle", origin: "operator", reportedAt: 1 }] as never,
			execute: async (_handle, action) => {
				navigations.push(action);
				return {
					status: "navigated" as const,
					handle: "operator-handle",
					workspace: "w",
					document: "d",
					view: {
						kind: "empty" as const,
						title: "No open tabs",
						mode: "reading" as const,
						root: f.root,
						dirty: false,
						conflict: false,
					},
				};
			},
		}),
	});
	assert.equal(notice, "The reader confirmed the Library in your pane.");
	assert.deepEqual(levels, ["info"]);
	assert.deepEqual(navigations, [{ op: "navigate", explorer: "library", root: f.root }]);
	assert.deepEqual(dispatches(f), []);
});

test("pane creation without native request consumption remains unconfirmed, and pane mode 1 is refused", async () => {
	const f = await fixture({ contract: 1, pane: PANE_MODE, paneOpenRequest: 1 });
	try {
		const runtime: RevealRuntime = {
			...f.runtime,
			acceptanceMs: 20,
			run: async (_exe, args) => ({
				stdout: JSON.stringify(
					args[1] === "capture"
						? paneOrigin
						: { version: 1, outcome: "created", detail: "Created.", receipt: paneReceipt },
				),
			}),
		};
		const outcome = await revealSaved(f.saved, new AbortController().signal, runtime, f.root);
		assert.equal(outcome.state, "not-confirmed");
		assert.match(revealNotice(outcome), /pane creation, but the reader did not confirm acceptance/u);
	} finally {
		await f.cleanup();
	}
	const old = await fixture({ contract: 1, pane: 1, paneOpenRequest: 1 });
	try {
		const outcome = await revealSaved(old.saved, new AbortController().signal, old.runtime, old.root);
		assert.equal(outcome.state, "reveal-failed");
		assert.match(revealNotice(outcome), /incompatible build/u);
	} finally {
		await old.cleanup();
	}
});

test("missing pinned native capability refuses pane launch without an unpinned substitute", async () => {
	const f = await fixture({ contract: 1, pane: PANE_MODE, paneOpen: 1 });
	try {
		const outcome = await revealSaved(f.saved, new AbortController().signal, f.runtime);
		assert.equal(outcome.state, "reveal-failed");
		if (outcome.state === "reveal-failed") assert.equal(outcome.reason, "app-incompatible");
		assert.equal(f.calls.length, 1);
		assert.deepEqual(await readdir(join(f.store.root, "opens")), []);
	} finally {
		await f.cleanup();
	}
});

test("a missing published directory under the expected store is not locally available", async () => {
	const f = await fixture();
	try {
		await rm(join(f.store.root, "documents", f.saved.documentId), { recursive: true });
		assert.equal((await f.store.identity())?.storeId, f.saved.storeId);
		await assert.rejects(
			selectStored(f.store.root, f.saved.documentId, f.saved.storeId),
			/The published document is not locally available\./u,
		);
	} finally {
		await f.cleanup();
	}
});
test("a created pane with a failed acceptance watch remains not-confirmed", async () => {
	const f = await fixture();
	try {
		const result = await revealSaved(f.saved, new AbortController().signal, {
			...f.runtime,
			run: async (exe, args, options) => {
				if (args[1] === "split") await rm(dirname(dispatchedRequest(options)), { recursive: true });
				return f.runtime.run(exe, args, { timeout: 1000, maxBuffer: 8192 });
			},
		});
		assert.equal(f.calls.filter((call) => call.args[1] === "split").length, 1);
		assert.equal(result.state, "not-confirmed");
		assert.equal((await f.store.get(f.saved.documentId)).source, "Exact saved Markdown");
	} finally {
		await f.cleanup();
	}
});
test("stale before save starts no process; stale after save never launches the reader", async () => {
	const f = await fixture();
	try {
		let saves = 0;
		const first = new AbortController();
		first.abort();
		await assert.rejects(
			materializeAndReveal(
				async () => {
					saves++;
					return f.saved;
				},
				first.signal,
				{ gui: true, runtime: f.runtime },
			),
		);
		assert.equal(saves, 0);
		const second = new AbortController();
		await assert.rejects(
			materializeAndReveal(
				async () => {
					saves++;
					second.abort();
					return f.saved;
				},
				second.signal,
				{ gui: true, runtime: f.runtime },
			),
		);
		assert.equal(saves, 1);
		assert.equal(f.calls.length, 1, "origin capture overlaps materialization");
		assert.equal(f.calls[0].executable, process.execPath);
		assert.equal((await f.store.get(f.saved.documentId)).source, "Exact saved Markdown");
	} finally {
		await f.cleanup();
	}
});
test("stale after origin capture never dispatches a pane", async () => {
	const f = await fixture();
	try {
		const controller = new AbortController();
		await assert.rejects(
			revealSaved(f.saved, controller.signal, {
				...f.runtime,
				run: async (exe, args) => {
					f.calls.push({ executable: exe, args });
					controller.abort();
					return { stdout: "null" };
				},
			}),
		);
		assert.equal(f.calls.length, 1);
		assert.equal(f.calls[0].executable, process.execPath);
	} finally {
		await f.cleanup();
	}
});
test("a missing or incompatible app retains saved source", async () => {
	for (const [build, expected] of [
		[null, "app-missing"],
		[{ contract: 2 }, "app-incompatible"],
		[{ contract: 1 }, "app-incompatible"],
	] as const) {
		const f = await fixture(build);
		try {
			const result = await revealSaved(f.saved, new AbortController().signal, f.runtime);
			assert.equal(result.state, "reveal-failed");
			if (result.state === "reveal-failed") {
				assert.equal(result.reason, expected);
				assert.match(result.remedy, /native\/build\.mts/u);
				assert.match(revealNotice(result), /^Selected md-[a-f0-9]{20} revision 1\. The reader/u);
				assert.match(revealNotice({ ...result, newlySaved: true }), /^Saved md-[a-f0-9]{20} revision 1\. The reader/u);
			}
			assert.equal(f.calls.filter((call) => call.args[1] === "split").length, 0);
			assert.equal((await f.store.get(f.saved.documentId)).source, "Exact saved Markdown");
		} finally {
			await f.cleanup();
		}
	}
});
test("headless save starts no process and stays distinct from reader acceptance", async () => {
	const f = await fixture();
	try {
		assert.equal(
			(
				await materializeAndReveal(async () => f.saved, new AbortController().signal, {
					gui: false,
					runtime: f.runtime,
				})
			).state,
			"saved",
		);
		assert.equal(f.calls.length, 0);
		assert.equal(readLaunchOrigin({ version: 1, terminal: "Rex", application: { bundleId: "untrusted" } }), null);
	} finally {
		await f.cleanup();
	}
});
test("origin capture starts alongside saving and both finish before the request", async () => {
	const f = await fixture();
	try {
		let finishOrigin: (value: { stdout: string }) => void = () => {};
		let finishSave: (value: typeof f.saved) => void = () => {};
		let captureStarted = false;
		const runtime: RevealRuntime = {
			...f.runtime,
			run: async (_exe, args, options) => {
				if (args[1] === "capture") {
					captureStarted = true;
					return new Promise((resolve) => {
						finishOrigin = resolve;
					});
				}
				await rm(dispatchedRequest(options));
				return { stdout: created };
			},
		};
		const pending = materializeAndReveal(
			() => {
				assert.equal(captureStarted, true);
				return new Promise((resolve) => {
					finishSave = resolve;
				});
			},
			new AbortController().signal,
			{ gui: true, runtime },
		);
		finishSave(f.saved);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(await readdir(join(f.store.root, "opens")), []);
		finishOrigin({ stdout: JSON.stringify(paneOrigin) });
		const accepted = await pending;
		assert.equal(accepted.state, "accepted");
		assert.equal(revealNotice(accepted), `Markdown Reader accepted ${f.saved.documentId} revision 1.`);
		assert.equal(
			revealNotice({ ...f.saved, state: "saved" }),
			`Selected ${f.saved.documentId} revision 1. No window was opened.`,
		);
		assert.equal(
			revealNotice({ ...f.saved, newlySaved: true, state: "saved" }),
			`Saved ${f.saved.documentId} revision 1. No window was opened.`,
		);
		assert.match(
			revealNotice({
				...f.saved,
				state: "not-confirmed",
				request: "unused",
				pane: { version: 1, outcome: "created", detail: "Created." },
			}),
			/Rex confirmed pane creation, but the reader did not confirm acceptance within 5 seconds\./u,
		);
	} finally {
		await f.cleanup();
	}
});
test("a published row opens its own revision, refuses a changed digest and an unavailable root", async () => {
	const f = await fixture();
	try {
		const listed = { revision: f.saved.revision, digest: f.saved.digest };
		await f.store.update(f.saved.documentId, 1, {
			title: "Saved",
			source: "Newer revision",
			contentOrigin: { kind: "tool", capturedAt: new Date().toISOString() },
		});
		const pinned = await selectStored(f.store.root, f.saved.documentId, f.saved.storeId, listed);
		assert.equal(pinned.revision, 1);
		assert.equal(pinned.digest, f.saved.digest);
		assert.equal(pinned.newlySaved, false);
		const used: unknown[] = [];
		assert.equal(
			await openStored(f.store.root, f.saved.documentId, new AbortController().signal, {
				gui: false,
				storeId: f.saved.storeId,
				pin: listed,
				used: (document) => used.push(document),
			}),
			`Selected ${f.saved.documentId} revision 1. No window was opened.`,
		);
		assert.deepEqual(used, [{ id: f.saved.documentId, title: "Saved" }], "an open reports the stored document");
		await assert.rejects(
			selectStored(f.store.root, f.saved.documentId, f.saved.storeId, {
				revision: 1,
				digest: `sha256:${"0".repeat(64)}`,
			}),
			/The selected revision differs from the listed one\. No document was opened\./u,
		);
		await assert.rejects(
			selectStored(join(f.root, "absent-store"), f.saved.documentId, f.saved.storeId, listed),
			/not readable on this machine/u,
		);
		assert.deepEqual(await readdir(join(f.store.root, "opens")), []);
	} finally {
		await f.cleanup();
	}
});
test("origin capture that uses the helper's whole child deadline still reaches the open request", async (t) => {
	const f = await fixture();
	try {
		const origin = { version: 1, terminal: "Rex", application: { bundleId: "com.superlogical.rex" } };
		let launchOrigin: unknown;
		const runtime: RevealRuntime = {
			...f.runtime,
			run: (_executable, args, options) =>
				new Promise((resolve, reject) => {
					if (args[1] === "split") {
						void readFile(dispatchedRequest(options), "utf8").then((text) => {
							launchOrigin = JSON.parse(text).launchOrigin;
							resolve({ stdout: created });
						}, reject);
						return;
					}
					const deadline = setTimeout(() => reject(new Error("timed out")), options.timeout);
					setTimeout(() => {
						clearTimeout(deadline);
						resolve({ stdout: JSON.stringify(origin) });
					}, 3500);
				}),
		};
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const revealed = revealSaved(f.saved, new AbortController().signal, runtime);
		t.mock.timers.tick(3500);
		t.mock.timers.reset();
		await revealed;
		assert.deepEqual(launchOrigin, origin);
	} finally {
		t.mock.timers.reset();
		await f.cleanup();
	}
});
test("response labels use the working directory and local response time, with capture time as fallback", async () => {
	const f = await fixture();
	try {
		const response = responseSnapshot(
			fauxAssistantMessage("Response source", { timestamp: new Date(2026, 0, 2, 3, 4).getTime() }),
			"42",
			{ kind: "native-response", session: "s", conversation: "1", cwd: "/work/example" },
		);
		assert.ok(response);
		const saved = await saveResponse(response, f.store.root);
		assert.equal((await f.store.get(saved.documentId)).document.title, "Response · example · 2026-01-02 03:04");
		response.entryId = "43";
		response.timestamp = undefined;
		response.provenance.capturedAt = new Date(2026, 1, 3, 4, 5).toISOString();
		const fallback = await saveResponse(response, f.store.root);
		assert.equal((await f.store.get(fallback.documentId)).document.title, "Response · example · 2026-02-03 04:05");
	} finally {
		await f.cleanup();
	}
});
test("request pruning removes old UUID envelopes only; acceptance wait aborts", async () => {
	const f = await fixture();
	try {
		const old = "00000000-0000-0000-0000-000000000000.json";
		await writeFile(join(f.store.root, "opens", old), "{}");
		await writeFile(join(f.store.root, "opens", "unrelated.json"), "{}");
		await utimes(join(f.store.root, "opens", old), new Date(0), new Date(0));
		const request = await f.store.writeOpenRequest(f.saved.documentId, f.saved.revision);
		assert.equal((await readdir(join(f.store.root, "opens"))).includes(old), false);
		assert.ok((await readdir(join(f.store.root, "opens"))).includes("unrelated.json"));
		const controller = new AbortController();
		const waiting = waitForAcceptance(request, controller.signal);
		controller.abort();
		await assert.rejects(waiting, /abort/iu);
	} finally {
		await f.cleanup();
	}
});
