import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRexBudget, type BudgetClock } from "./deadline.ts";
import { validateRequest } from "./schema.ts";
import { resultChannels } from "./config.ts";
import { boundResult, resultByteLimit, RexCore } from "./core.ts";
import { paneStackingCommand } from "./pane-stacking.ts";
import type { RexCallContext, RexResult } from "./core.ts";
import { changeOwnership, initialOwnershipState, RECORD_LIMIT_MESSAGE, validateOwnershipState } from "./ownership.ts";
import type { OwnershipRecord, OwnershipState, OwnershipStore, ResourceRef } from "./ownership.ts";
import type { CliCall, CliResult, RexTransport } from "./transport.ts";

const session = "session:11111111-1111-4111-8111-111111111111";
const window = "window:22222222-2222-4222-8222-222222222222";
const block = "block:33333333-3333-4333-8333-333333333333";
const otherSession = "session:44444444-4444-4444-8444-444444444444";
const target = { server: "launch", session, block, source: "explicit" as const };
const context: RexCallContext = { ownerId: "owner", callId: "create", cwd: process.cwd() };
function terminalEvent(name: string, blockId = block): string {
	return JSON.stringify({
		type: "session_event",
		payload: {
			session_id: session,
			event: {
				type: "block_event",
				payload: { block_id: blockId, creator_name: "com.superlogical.terminal", name, payload: {} },
			},
		},
	});
}
function reply(value: unknown): CliResult {
	return {
		outcome: "exited",
		exitCode: 0,
		signal: null,
		stdout: JSON.stringify(value),
		stderr: "",
		bytes: 0,
		truncated: false,
		started: true,
	};
}
function storeFixture(): OwnershipStore & { state: OwnershipState } {
	let tail = Promise.resolve();
	return {
		state: initialOwnershipState(),
		async read() {
			return structuredClone(this.state);
		},
		update(_owner, change) {
			const next = tail.then(() => {
				this.state = change(this.state);
				return structuredClone(this.state);
			});
			tail = next.then(
				() => {},
				() => {},
			);
			return next;
		},
	};
}
class FakeTransport implements RexTransport {
	calls: { args: readonly string[]; method?: string; data: Record<string, unknown> }[] = [];
	handler?: (
		method: string,
		data: Record<string, unknown>,
		call: CliCall,
	) => CliResult | undefined | Promise<CliResult | undefined>;
	async run(args: readonly string[], call: CliCall): Promise<CliResult> {
		const index = args.indexOf("call");
		const method = index >= 0 ? args[index + 1] : undefined;
		const data = index >= 0 ? (JSON.parse(args[index + 2] ?? "{}") as Record<string, unknown>) : {};
		this.calls.push({ args, method, data });
		if (args.includes("whoami")) return serverIdentityReply(args);
		const handled = method ? await this.handler?.(method, data, call) : undefined;
		if (handled) return handled;
		if (method === "target.resolve") return resolveReply(data);
		if (method === "session.create")
			return reply({ session_id: session, initial_windows: [{ window_id: window, block_ids: [block] }] });
		if (method === "session.new_window") return reply({ window_id: window, block_ids: [block] });
		if (method === "session.describe_block") return reply({ block: { block_id: block, window_id: window } });
		if (method === "session.list_blocks") return reply({ blocks: [{ block_id: block, window_id: window }] });
		if (method === "com.superlogical.terminal.process") return reply({ last_exit: null, child: { pid: 42 } });
		return reply({});
	}
	dispose() {}
}
function serverIdentityReply(args: readonly string[]): CliResult {
	const selected = args[args.indexOf("--server") + 1];
	return reply({
		endpoint: selected === "other" ? "unix:///other" : "unix:///launch",
		host_id: selected === "other" ? "other-host" : "launch-host",
		instance_id: "instance",
	});
}
function resolveReply(data: Record<string, unknown>): CliResult {
	const kind = (data.kinds as string[])[0];
	const ids: Record<string, string> = { session, window, block };
	return reply({
		results: [
			{
				status: "resolved",
				target: {
					kind,
					label: "work",
					session_id: session,
					...(kind === "block" ? { window_id: window } : {}),
					[`${kind}_id`]: ids[kind ?? ""],
				},
			},
		],
	});
}
function fixture(
	options: {
		server?: string;
		maxRecords?: number;
		maxOutputBytes?: number;
		maxWaitMs?: number;
		isCallActive?: (ownerId: string, callId: string) => boolean;
		env?: Readonly<Record<string, string | undefined>>;
		launch?: { description: string; unavailable?: string };
	} = {},
) {
	const store = storeFixture();
	const transport = new FakeTransport();
	const core = new RexCore({
		store,
		transport,
		isCallActive: () => false,
		...options,
		env: options.env ?? { REX_SERVER: "launch", REX_BLOCK: block },
	});
	return { core, store, transport };
}

const anchor = "block:55555555-5555-4555-8555-555555555555";
const otherWindow = "window:66666666-6666-4666-8666-666666666666";
const madeSplit = "split:77777777-7777-4777-8777-777777777777";
const placeContext = { ...context, callId: "place" };
const placeRequest = { op: "place", recordId: context.callId, target: { window, block: anchor } } as const;

async function detachedFixture(options?: Parameters<typeof fixture>[0]) {
	const f = fixture(options);
	const live = {
		present: true,
		sourceSession: session,
		sourceWindow: null as string | null,
		activeWindow: window as string | null | undefined,
		windows: [
			{ window_id: window, focused_block_id: anchor, layers: [{ kind: "tiled", layout: { block_id: anchor } }] },
		] as Record<string, unknown>[],
	};
	f.transport.handler = (method, data) => {
		if (method === "session.new_block") return reply({ block_id: block, revision: 1 });
		if (method === "target.resolve" && (data.queries as string[])[0] === block)
			return reply({
				results: [
					live.present
						? {
								status: "resolved",
								target: {
									kind: "block",
									session_id: live.sourceSession,
									block_id: block,
									window_id: live.sourceWindow,
								},
							}
						: { status: "not_found" },
				],
			});
		if (method === "session.view")
			return reply({ session_id: session, active_window_id: live.activeWindow, windows: live.windows });
		if (method === "session.move_block") {
			live.sourceWindow = window;
			live.windows[0].layers = [
				{
					kind: "tiled",
					layout: {
						split: {
							split_id: madeSplit,
							direction: "horizontal",
							before: { block_id: anchor },
							after: { block_id: block },
						},
					},
				},
			];
			return reply({ created_split_id: madeSplit, revision: 2 });
		}
		return undefined;
	};
	const created = await f.core.execute(
		{ op: "create", kind: "detached", label: "hidden", target: { session } },
		context,
	);
	return { ...f, live, created };
}

test("detached creation and placement keep one block claim and issue no focus or window creation", async () => {
	const f = await detachedFixture();
	assert.equal(f.created.outcome, "created");
	assert.equal(f.created.target?.windowId, undefined);
	assert.deepEqual(f.created.effects.resources, [{ kind: "block", blockId: block, sessionId: session }]);
	assert.equal(f.store.state.records[0].operation, "create:detached");
	assert.equal(
		(
			await f.core.execute(
				{ op: "inspect", view: "process", target: { session, block } },
				{ ...context, callId: "inspect" },
			)
		).ok,
		true,
	);
	const placed = await f.core.execute(placeRequest, placeContext);
	assert.equal(placed.outcome, "placed");
	assert.equal(placed.effects.state, "confirmed");
	assert.deepEqual(placed.effects.resources, []);
	assert.equal(placed.target?.blockId, block);
	assert.equal(placed.target?.windowId, window);
	assert.deepEqual(placed.data, {
		recordId: context.callId,
		windowId: window,
		anchorId: anchor,
		acknowledged: true,
		race: "Rex does not make the check and move atomic. A concurrent change to the layout, zoom, or server is possible.",
		splitId: madeSplit,
		focusUnchanged: true,
	});
	assert.equal((await f.core.execute(placeRequest, placeContext)).effects.state, "none");
	assert.equal((await f.core.execute(placeRequest, { ...placeContext, callId: "retry" })).effects.state, "none");
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "session.move_block").map((call) => call.data),
		[{ session_id: session, block_id: block, anchor_block_id: anchor, direction: "horizontal", side: "after" }],
	);
	assert.equal(
		f.transport.calls.some(
			({ args, method }) => args.includes("do") || method?.includes("zoom") || method?.includes("new_window"),
		),
		false,
	);
	assert.equal(f.store.state.records.filter((record) => record.resources.length).length, 1);
	assert.equal(
		(await f.core.execute({ op: "cleanup", recordId: context.callId }, { ...context, callId: "cleanup" })).ok,
		true,
	);
});

test("placement focus evidence includes the active tab and the destination", async (t) => {
	const activeBefore = "block:88888888-8888-4888-8888-888888888888";
	const activeAfter = "block:99999999-9999-4999-8999-999999999999";
	for (const sample of [
		{ name: "unchanged", activeWindow: otherWindow, first: activeBefore, second: activeBefore, expected: true },
		{
			name: "active tab focus changes",
			activeWindow: otherWindow,
			first: activeBefore,
			second: activeAfter,
			expected: false,
		},
		{ name: "active tab lacks focus evidence", activeWindow: otherWindow, first: null, second: null },
		{ name: "active tab focus missing after move", activeWindow: otherWindow, first: activeBefore },
		{ name: "active tab ID absent", first: activeBefore, second: activeBefore },
		{
			name: "destination focus missing",
			activeWindow: otherWindow,
			first: activeBefore,
			second: activeBefore,
			missingDestination: true,
		},
	])
		await t.test(sample.name, async () => {
			const f = await detachedFixture();
			f.live.activeWindow = sample.activeWindow;
			const activeTab = {
				window_id: otherWindow,
				focused_block_id: sample.first as string | null | undefined,
				layers: [
					{
						kind: "tiled",
						layout: { split: { before: { block_id: activeBefore }, after: { block_id: activeAfter } } },
					},
				],
			};
			f.live.windows.push(activeTab);
			if (sample.missingDestination) delete f.live.windows[0].focused_block_id;
			const handle = f.transport.handler;
			f.transport.handler = (method, data, call) => {
				if (method === "session.move_block") activeTab.focused_block_id = sample.second;
				return handle?.(method, data, call);
			};
			const placed = await f.core.execute(placeRequest, placeContext);
			assert.equal(placed.outcome, "placed");
			const data = placed.data as Record<string, unknown>;
			if (sample.expected === undefined) assert.equal(Object.hasOwn(data, "focusUnchanged"), false);
			else assert.equal(data.focusUnchanged, sample.expected);
		});
});

test("place refuses another caller and a closed claim, and detached creation refuses layout selectors", async () => {
	const f = await detachedFixture();
	const count = f.transport.calls.length;
	assert.equal((await f.core.execute(placeRequest, { ...placeContext, ownerId: "other" })).effects.state, "none");
	f.store.state = changeOwnership(f.store.state, context.callId, { phase: "closed" });
	assert.equal((await f.core.execute(placeRequest, placeContext)).effects.state, "none");
	assert.equal(f.transport.calls.length, count);
	for (const target of [{ session, window }, { source: "focus" as const }])
		assert.equal(
			(await f.core.execute({ op: "create", kind: "detached", label: "refused", target }, context)).effects.state,
			"none",
		);
	assert.equal(f.transport.calls.length, count);
});

test("placement beside an unzoomed anchor preserves zoom in a different active tab", async () => {
	const f = await detachedFixture();
	const zoomed = "block:88888888-8888-4888-8888-888888888888";
	const active = {
		window_id: otherWindow,
		focused_block_id: zoomed,
		zoomed_block_id: zoomed,
		tiled_zoomed_block_id: zoomed,
		layers: [{ kind: "tiled", layout: { block_id: zoomed } }],
	};
	f.live.windows.push(active);
	f.live.activeWindow = otherWindow;
	const before = structuredClone(active);
	const placed = await f.core.execute(placeRequest, placeContext);
	assert.equal(placed.outcome, "placed");
	assert.equal((placed.data as Record<string, unknown>).focusUnchanged, true);
	assert.deepEqual(active, before);
	assert.deepEqual(
		f.transport.calls
			.filter(({ method }) => method === "session.move_block" || method?.includes("zoom"))
			.map(({ method }) => method),
		["session.move_block"],
	);
});

test("place refuses destination zooms, moved and floating anchors, and closed or moved sources before dispatch", async (t) => {
	const cases: [string, (f: Awaited<ReturnType<typeof detachedFixture>>) => void][] = [
		[
			"tiled zoom",
			(f) => {
				f.live.windows[0].zoomed_block_id = anchor;
			},
		],
		[
			"tiled zoom behind floating focus",
			(f) => {
				f.live.windows[0].tiled_zoomed_block_id = anchor;
			},
		],
		[
			"floating zoom",
			(f) => {
				f.live.windows[0].zoomed_block_id = "block:88888888-8888-4888-8888-888888888888";
			},
		],
		[
			"moved anchor",
			(f) => {
				f.live.windows[0].window_id = otherWindow;
			},
		],
		[
			"closed anchor",
			(f) => {
				f.live.windows[0].layers = [];
			},
		],
		[
			"floating anchor",
			(f) => {
				f.live.windows[0].layers = [{ kind: "floating", layout: { block_id: anchor } }];
			},
		],
		[
			"closed source",
			(f) => {
				f.live.present = false;
			},
		],
		[
			"source in another session",
			(f) => {
				f.live.sourceSession = otherSession;
			},
		],
		[
			"source in a window",
			(f) => {
				f.live.sourceWindow = otherWindow;
			},
		],
		[
			"source attached since lookup",
			(f) => {
				f.live.windows.push({ window_id: otherWindow, layers: [{ kind: "tiled", layout: { block_id: block } }] });
			},
		],
	];
	for (const [name, change] of cases)
		await t.test(name, async () => {
			const f = await detachedFixture();
			change(f);
			const response = await f.core.execute(placeRequest, placeContext);
			assert.equal(response.ok, false);
			assert.equal(response.effects.state, "none");
			assert.equal(
				f.transport.calls.some((call) => call.method === "session.move_block"),
				false,
			);
			assert.equal(f.store.state.records[0].phase, "confirmed");
			assert.equal(f.store.state.records[1]?.phase ?? "confirmed", "confirmed");
		});
});

test("place retains uncertain effects without a second claim and blocks duplicate moves after races or transport failure", async (t) => {
	for (const variant of ["stale_layout", "readback_failure", "rpc_refusal", "timeout", "restart_after"] as const)
		await t.test(variant, async () => {
			const f = await detachedFixture();
			const old = f.transport.handler;
			let moveCalls = 0;
			const rejected: CliResult = { ...reply({}), exitCode: 1, stderr: "server did not accept the request" };
			const failMove: Partial<Record<typeof variant, () => CliResult>> = {
				rpc_refusal: () => rejected,
				timeout: () => ({ ...rejected, outcome: "timeout", exitCode: null }),
				stale_layout: () => {
					f.live.sourceWindow = otherWindow;
					return reply({ created_split_id: madeSplit });
				},
			};
			f.transport.handler = (method, data, call) => {
				if (method === "session.move_block") {
					moveCalls++;
					return failMove[variant]?.() ?? old?.(method, data, call);
				}
				if (variant === "readback_failure" && method === "session.view" && moveCalls) return rejected;
				return old?.(method, data, call);
			};
			const transportRun = f.transport.run.bind(f.transport);
			f.transport.run = (args, call) =>
				variant === "restart_after" && moveCalls && args.includes("whoami")
					? Promise.resolve(reply({ endpoint: "unix:///launch", host_id: "launch-host", instance_id: "restarted" }))
					: transportRun(args, call);
			const unverified = await f.core.execute(placeRequest, placeContext);
			assert.equal(unverified.outcome, "placement_unverified");
			assert.equal(unverified.effects.state, "unknown");
			assert.equal(
				(unverified.data as { acknowledged: boolean }).acknowledged,
				variant !== "rpc_refusal" && variant !== "timeout",
			);
			assert.match((unverified.data as { race: string }).race, /does not make the check and move atomic/);
			assert.deepEqual(
				f.store.state.records.map((record) => [record.phase, record.resources.length]),
				[
					["confirmed", 1],
					["unknown", 0],
				],
			);
			assert.match(f.store.state.records[1].note ?? "", /Inspect detached claim create/);
			assert.equal((await f.core.execute(placeRequest, { ...placeContext, callId: "retry" })).ok, false);
			assert.equal(moveCalls, 1);
		});
});

test("place refuses a changed server instance at final preflight", async () => {
	const f = await detachedFixture();
	const transportRun = f.transport.run.bind(f.transport);
	let identityReads = 0;
	f.transport.run = (args, call) =>
		args.includes("whoami") && ++identityReads === 2
			? Promise.resolve(reply({ endpoint: "unix:///launch", host_id: "launch-host", instance_id: "restarted" }))
			: transportRun(args, call);
	const response = await f.core.execute(placeRequest, placeContext);
	assert.equal(response.effects.state, "none");
	assert.match(response.error ?? "", /identity changed/);
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.move_block"),
		false,
	);
});

test("an in-flight placement receipt blocks another move and cannot be released", async () => {
	const f = await detachedFixture({ isCallActive: (_owner, callId) => callId === placeContext.callId });
	const old = f.transport.handler;
	let started!: () => void;
	let finished!: () => void;
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		finished = resolve;
	});
	f.transport.handler = async (method, data, call) => {
		if (method === "session.move_block") {
			started();
			await gate;
		}
		return old?.(method, data, call);
	};
	const first = f.core.execute(placeRequest, placeContext);
	await entered;
	try {
		const second = await f.core.execute(placeRequest, { ...placeContext, callId: "concurrent" });
		assert.equal(second.effects.state, "none");
		assert.match(second.error ?? "", /unresolved placement/);
		const release = await f.core.execute(
			{ op: "reconcile", recordId: placeContext.callId, release: true, note: "Release test" },
			{ ...context, callId: "release" },
		);
		assert.equal(release.effects.state, "none");
		assert.match(release.error ?? "", /move producer is active/);
	} finally {
		finished();
	}
	assert.equal((await first).outcome, "placed");
	assert.equal(f.transport.calls.filter((call) => call.method === "session.move_block").length, 1);
});

/** A JSON response whose UTF-8 bytes equal the requested size. */
function sizedReply(bytes: number): CliResult {
	const base = JSON.stringify({ padding: "" });
	const response = { ...reply(null), stdout: JSON.stringify({ padding: "x".repeat(bytes - Buffer.byteLength(base)) }) };
	assert.equal(Buffer.byteLength(response.stdout), bytes);
	return response;
}

/** Apply a transport's configured capture limit to a synthetic CLI response. */
function limited(response: CliResult, maxOutputBytes: number): CliResult {
	return Buffer.byteLength(response.stdout) > maxOutputBytes
		? { ...response, outcome: "output_limit", exitCode: null, truncated: true }
		: response;
}

test("creation retains pending intent before its external effect and refuses same-call replay", async () => {
	const f = fixture();
	f.transport.handler = (method) => {
		if (method === "session.create") assert.equal(f.store.state.records[0]?.phase, "pending");
		return undefined;
	};
	const request = {
		op: "create" as const,
		kind: "session" as const,
		label: "project",
		command: ["node", "server.mjs"],
		shell: "none",
	};
	const created = await f.core.execute(request, context);
	assert.equal(created.outcome, "created");
	assert.equal(created.target?.blockId, block);
	assert.equal(f.store.state.records[0]?.phase, "confirmed");
	const creation = f.transport.calls.find((call) => call.method === "session.create");
	assert.ok(creation);
	const windows = creation.data.initial_windows as Array<{ layout: { block: { options: Record<string, unknown> } } }>;
	assert.equal(windows[0]?.layout.block.options.shell, "none");
	assert.equal(windows[0]?.layout.block.options.login, false);
	const wrapped = windows[0]?.layout.block.options.command as string[];
	assert.equal(wrapped[0], "/usr/bin/env");
	assert.equal(
		wrapped[1],
		`PI_PANE_STACKING=${JSON.stringify([process.execPath, fileURLToPath(new URL("./pane-stacking.mts", import.meta.url))])}`,
	);
	assert.deepEqual(wrapped.slice(2), request.command);
	const auto = fixture();
	await auto.core.execute(
		{ op: "create", kind: "session", label: "auto-shell", command: ["node", "server.mjs"] },
		context,
	);
	const autoCreation = auto.transport.calls.find((call) => call.method === "session.create");
	assert.ok(autoCreation);
	const autoWindows = autoCreation.data.initial_windows as Array<{
		layout: { block: { options: Record<string, unknown> } };
	}>;
	assert.equal(autoWindows[0]?.layout.block.options.login, undefined);
	assert.equal(autoWindows[0]?.layout.block.options.shell, undefined);
	const replay = await f.core.execute(request, context);
	assert.equal(replay.ok, false);
	assert.match(replay.error ?? "", /do not replay/);
	assert.equal(f.transport.calls.filter((call) => call.method === "session.create").length, 1);
});

test("stacking offers use an unresolved absolute PATH executable and omit unavailable files or network hosts", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "rex-offer-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const node = join(root, "node");
	const helper = join(root, "helper.mts");
	await writeFile(node, "executable", { mode: 0o700 });
	await writeFile(helper, "helper");
	const local = "unix:///local.sock";
	assert.deepEqual(paneStackingCommand(local, { PATH: `relative:${root}` }, "/missing/node", helper), [node, helper]);
	assert.deepEqual(paneStackingCommand(local, { PATH: "/missing" }, process.execPath, helper), [
		process.execPath,
		helper,
	]);
	assert.equal(paneStackingCommand(local, {}, "/missing/node", helper), undefined);
	assert.equal(paneStackingCommand(local, { PATH: root }, process.execPath, join(root, "missing.mts")), undefined);
	assert.equal(paneStackingCommand(local, { PATH: root }, process.execPath, root), undefined);
	for (const endpoint of ["tcp://remote:1234", "tcp://127.0.0.1:1234", "unix://remote/path"]) {
		assert.equal(paneStackingCommand(endpoint, { PATH: root }, process.execPath, helper), undefined);
	}
});

test("network pane creation preserves the command without a stacking offer", async () => {
	const f = fixture();
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("whoami")
			? Promise.resolve(reply({ endpoint: "tcp://remote:1234", host_id: "remote", instance_id: "instance" }))
			: run(args, call);
	const command = ["node", "server.mjs"];
	const response = await f.core.execute({ op: "create", kind: "session", label: "remote", command }, context);
	assert.equal(response.outcome, "created");
	const creation = f.transport.calls.find((call) => call.method === "session.create");
	const windows = creation?.data.initial_windows as Array<{ layout: { block: { options: Record<string, unknown> } } }>;
	assert.deepEqual(windows[0]?.layout.block.options.command, command);
});

test("unacknowledged creation remains unknown and never retries automatically", async () => {
	const f = fixture();
	f.transport.handler = (method) =>
		method === "session.create" ? { ...reply({}), outcome: "timeout", exitCode: null } : undefined;
	const request = { op: "create" as const, kind: "session" as const, label: "project" };
	const first = await f.core.execute(request, context);
	assert.equal(first.effects.state, "unknown");
	assert.equal(f.store.state.records[0]?.phase, "unknown");
	await f.core.execute(request, context);
	assert.equal(f.transport.calls.filter((call) => call.method === "session.create").length, 1);
});

test("configured and explicit remote servers never receive inherited local IDs", async () => {
	for (const configured of [true, false]) {
		const f = fixture(configured ? { server: "other" } : {});
		const response = await f.core.execute(
			{ op: "inspect", ...(configured ? {} : { target: { server: "other" } }) },
			context,
		);
		assert.equal(response.ok, false);
		assert.match(response.error ?? "", /differs from the launch server/);
		assert.equal(
			f.transport.calls.some((call) => call.method === "target.resolve"),
			false,
		);
	}
});

test("explicit remote blocks do not acquire inherited session or block selectors", async () => {
	const f = fixture({ server: "other" });
	const response = await f.core.execute({ op: "inspect", view: "process", target: { block } }, context);
	assert.equal(response.ok, true);
	const lookups = f.transport.calls.filter((call) => call.method === "target.resolve");
	assert.deepEqual(
		lookups.map((call) => call.data.kinds),
		[["block"]],
	);
	assert.equal(lookups[0]?.data.scope, undefined);
});

test("named-session focus is deliberate and conflicting explicit anchors are refused", async () => {
	const f = fixture();
	assert.equal(
		(await f.core.execute({ op: "inspect", view: "process", target: { session, source: "focus" } }, context)).ok,
		true,
	);
	const lookup = f.transport.calls.filter((call) => call.method === "target.resolve").at(-1);
	assert.deepEqual(lookup?.data.queries, [""]);
	assert.deepEqual(lookup?.data.scope, { session });
	f.transport.handler = (method, data) =>
		method === "target.resolve" && (data.kinds as string[])[0] === "block"
			? reply({
					results: [
						{
							status: "resolved",
							target: { kind: "block", block_id: block, session_id: otherSession, label: "wrong" },
						},
					],
				})
			: undefined;
	const conflict = await f.core.execute({ op: "inspect", target }, context);
	assert.match(conflict.error ?? "", /outside the explicit session/);
});

test("server aliases do not bypass the launch-block input guard", async () => {
	const f = fixture();
	const response = await f.core.execute({ op: "input", target, text: "danger" }, context);
	assert.equal(response.ok, false);
	assert.match(response.error ?? "", /terminal that hosts this agent/);
	assert.equal(
		f.transport.calls.some((call) => call.method === "com.superlogical.terminal.write"),
		false,
	);
});

test("cleanup uses exact presence without fetching oversized block descriptions", async () => {
	const f = fixture({ maxOutputBytes: 4096 });
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	f.transport.handler = (method, _data, call) => {
		if (method !== "session.describe_block") return undefined;
		const description = reply({ api: { description: "x".repeat(60000) } });
		assert.ok(Buffer.byteLength(description.stdout) > call.maxOutputBytes);
		return { ...description, outcome: "output_limit", truncated: true };
	};
	const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(response.ok, true);
	assert.equal(response.effects.recordId, "close");
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.describe_block"),
		false,
	);
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "target.resolve").map((call) => call.data),
		[{ kinds: ["block"], queries: [block] }],
	);
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "block.close").map((call) => call.data),
		[{ session_id: session, block_id: block }],
	);
});

test("cleanup and observation follow an owned block whose tab moved to another session", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const movedWindow = "window:66666666-6666-4666-8666-666666666666";
	f.transport.handler = (method) =>
		method === "target.resolve"
			? reply({
					results: [
						{ status: "resolved", target: { block_id: block, session_id: otherSession, window_id: movedWindow } },
					],
				})
			: undefined;
	const observed = await f.core.execute({ op: "reconcile", recordId: "create" }, { ...context, callId: "look" });
	assert.equal(observed.ok, true);
	assert.deepEqual(
		(
			observed.data as { reports: { observations: { resource: unknown; presence: string }[] }[] }
		).reports[0]?.observations.map((entry) => [entry.resource, entry.presence]),
		[[{ kind: "block", sessionId: otherSession, windowId: movedWindow, blockId: block }, "present"]],
	);
	const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(response.ok, true);
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "block.close").map((call) => call.data),
		[{ session_id: otherSession, block_id: block }],
		"the close names the session that holds the block now",
	);
	assert.deepEqual(f.store.state.records.find((record) => record.callId === "create")?.phase, "closed");
});

test("cleanup refuses ambiguous, unavailable and mismatched exact targets as unknown presence before effect admission", async () => {
	for (const observed of [
		reply({ results: [{ status: "ambiguous" }] }),
		{ ...reply({}), outcome: "timeout" as const, exitCode: null },
		reply({ results: [{ status: "resolved", target: { block_id: block } }] }),
		reply({
			results: [
				{ status: "resolved", target: { block_id: "block:55555555-5555-4555-8555-555555555555", session_id: session } },
			],
		}),
	]) {
		const f = fixture();
		await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
		f.transport.handler = (method) => (method === "target.resolve" ? observed : undefined);
		const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
		assert.equal(response.ok, false);
		assert.match(response.error ?? "", /presence of owned block block:\S+ is unknown/);
		assert.match(response.error ?? "", /Reconcile the record before cleanup; no block was closed\./);
		assert.equal(response.effects.state, "none");
		assert.equal(f.store.state.records.length, 1);
		assert.equal(f.store.state.records[0]?.phase, "confirmed");
		assert.equal(
			f.transport.calls.some((call) => call.method === "block.close"),
			false,
		);
	}
});

test("cleanup of owned blocks that are already absent closes the claim without a Rex effect or a record", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	f.transport.handler = (method) =>
		method === "target.resolve" ? reply({ results: [{ status: "not_found" }] }) : undefined;
	const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(response.ok, true);
	assert.equal(response.outcome, "already_closed");
	const created = f.store.state.records[0]?.resources ?? [];
	assert.deepEqual(response.data, { recordId: "create", closed: [], absent: created });
	assert.equal(response.effects.state, "none");
	assert.equal(response.effects.recordId, undefined);
	assert.match(response.effects.note ?? "", /already absent; no block was closed/);
	assert.deepEqual(
		f.store.state.records.map((record) => [record.callId, record.phase]),
		[["create", "closed"]],
		"the claim closes and this call keeps no record",
	);
	assert.equal(
		f.transport.calls.some((call) => call.method === "block.close"),
		false,
	);
	const repeated = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "again" });
	assert.equal(repeated.outcome, "already_closed");
	assert.equal(f.store.state.records.length, 1);
	assert.equal(resultChannels(response).isError, false);
});

test("cleanup with forget closes a live claim's blocks, then removes the claim and its own cleanup record", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const created = f.store.state.records[0]?.resources;
	assert.ok(created?.length);
	const response = await f.core.execute(
		{ op: "cleanup", recordId: "create", forget: true },
		{ ...context, callId: "close-and-forget" },
	);
	assert.equal(response.ok, true, JSON.stringify(response));
	assert.equal(response.outcome, "forgotten");
	assert.deepEqual(response.data, {
		recordId: "create",
		closed: created,
		absent: [],
		note: "Cleanup closed the owned blocks that were still present; the claim and this call's cleanup record were removed. Empty parent resources remain.",
	});
	assert.equal(response.effects.state, "confirmed");
	assert.deepEqual(response.effects.resources, created);
	assert.equal("recordId" in response.effects, false, "the removed cleanup record is not named");
	assert.deepEqual(f.store.state.records, []);
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "block.close").map((call) => call.data),
		[{ session_id: session, block_id: block }],
	);
	assert.equal(resultChannels(response).isError, false);
});

test("cleanup with forget removes a claim whose blocks are already absent without a Rex effect", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const created = f.store.state.records[0]?.resources;
	f.transport.handler = (method) =>
		method === "target.resolve" ? reply({ results: [{ status: "not_found" }] }) : undefined;
	const response = await f.core.execute(
		{ op: "cleanup", recordId: "create", forget: true },
		{ ...context, callId: "forget-absent" },
	);
	assert.equal(response.ok, true);
	assert.equal(response.outcome, "forgotten");
	assert.deepEqual((response.data as { closed: unknown[] }).closed, []);
	assert.deepEqual((response.data as { absent: unknown[] }).absent, created);
	assert.match((response.data as { note: string }).note, /already absent; the claim was removed without a Rex effect/);
	assert.equal(response.effects.state, "none");
	assert.equal(response.effects.recordId, undefined);
	assert.match(response.effects.note ?? "", /already absent; no block was closed/);
	assert.deepEqual(f.store.state.records, []);
	assert.equal(
		f.transport.calls.some((call) => call.method === "block.close"),
		false,
	);
});

test("cleanup with forget reports its closed blocks when only the removal of its records fails", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const update = f.store.update.bind(f.store);
	const phases: string[] = [];
	f.store.update = async (owner, change, phase) => {
		phases.push(phase);
		if (phases.length === 3) throw new Error("removal unavailable");
		return update(owner, change, phase);
	};
	const response = await f.core.execute(
		{ op: "cleanup", recordId: "create", forget: true },
		{ ...context, callId: "close-kept" },
	);
	assert.deepEqual(phases, ["work", "finalise", "work"]);
	assert.equal(response.ok, true);
	assert.equal(response.outcome, "cleanup_report");
	assert.equal(response.effects.state, "confirmed");
	assert.equal(response.effects.recordId, "close-kept");
	assert.match(
		response.effects.note ?? "",
		/The closed records were kept, because forgetting them failed: removal unavailable/,
	);
	assert.deepEqual(
		f.store.state.records.map((record) => [record.callId, record.phase]),
		[
			["create", "closed"],
			["close-kept", "closed"],
		],
	);
});

test("a failed cleanup with forget keeps its records, and an unknown or pending claim refuses forgetting", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	f.transport.handler = (method) =>
		method === "block.close" ? { ...reply({}), outcome: "timeout", exitCode: null } : undefined;
	const failed = await f.core.execute(
		{ op: "cleanup", recordId: "create", forget: true },
		{ ...context, callId: "close-unsettled" },
	);
	assert.equal(failed.ok, false);
	assert.equal(failed.outcome, "cleanup_unknown");
	assert.equal(failed.effects.state, "unknown");
	assert.equal(failed.effects.recordId, "close-unsettled");
	assert.deepEqual(
		f.store.state.records.map((record) => [record.callId, record.phase]),
		[
			["create", "unknown"],
			["close-unsettled", "unknown"],
		],
	);
	const before = structuredClone(f.store.state);
	for (const phase of ["unknown", "pending"] as const) {
		await f.store.update("owner", (state) => changeOwnership(state, "create", { phase }), "work");
		const refused = await f.core.execute(
			{ op: "cleanup", recordId: "create", forget: true },
			{ ...context, callId: `forget-${phase}` },
		);
		assert.equal(refused.ok, false);
		assert.equal(refused.effects.state, "none");
		assert.match(
			refused.error ?? "",
			/A pending or unknown record has no settled outcome to forget\. Reconcile it with recover: true, or release it with a note, first\./,
		);
	}
	assert.equal(f.store.state.records.length, before.records.length);
	assert.equal(f.transport.calls.filter((call) => call.method === "block.close").length, 1);
});

test("effects drop the oldest finished records of a full store and never drop an open claim", async () => {
	const f = fixture({ maxRecords: 3 });
	const ids = () => f.store.state.records.map((record) => record.callId);
	const create = (callId: string) =>
		f.core.execute({ op: "create", kind: "session", label: callId }, { ...context, callId });
	assert.equal((await create("a")).ok, true);
	const lua = await f.core.execute({ op: "native", kind: "lua", code: "return 1" }, { ...context, callId: "lua" });
	assert.equal(lua.ok, true);
	assert.deepEqual(
		f.store.state.records.map((record) => [record.callId, record.phase, record.resources.length]),
		[
			["a", "confirmed", 1],
			["lua", "confirmed", 0],
		],
	);
	assert.equal((await create("b")).ok, true);
	assert.deepEqual(ids(), ["a", "b"], "the finished native record made room; the open claim stayed");
	const refused = await create("c");
	assert.equal(refused.ok, false);
	assert.equal(refused.error, RECORD_LIMIT_MESSAGE);
	assert.equal(refused.effects.state, "none");
	assert.equal(f.transport.calls.filter((call) => call.method === "session.create").length, 2);
	const closed = await f.core.execute({ op: "cleanup", recordId: "a" }, { ...context, callId: "close-a" });
	assert.equal(closed.ok, true, "cleanup keeps its reserved slot at the effect capacity");
	assert.deepEqual(ids(), ["a", "b", "close-a"]);
	assert.equal((await create("c")).ok, true);
	assert.deepEqual(ids(), ["b", "c"]);
});

test("cleanup closes only the owned blocks that are still present and lists the absent ones", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const record = f.store.state.records[0];
	assert.ok(record);
	const gone = "block:44444444-4444-4444-8444-444444444444";
	record.resources = [block, gone, "block:55555555-5555-4555-8555-555555555555"].map((blockId) => ({
		kind: "block" as const,
		sessionId: session,
		blockId,
	}));
	f.transport.handler = (method, data) => {
		if (method !== "target.resolve") return undefined;
		const id = (data.queries as string[])[0];
		return id === gone
			? reply({ results: [{ status: "not_found" }] })
			: reply({ results: [{ status: "resolved", target: { kind: "block", session_id: session, block_id: id } }] });
	};
	const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(response.ok, true);
	assert.equal(response.outcome, "cleanup_report");
	const [first, absent, third] = record.resources;
	assert.deepEqual((response.data as { closed: unknown[]; absent: unknown[] }).closed, [first, third]);
	assert.deepEqual((response.data as { absent: unknown[] }).absent, [absent]);
	assert.equal(response.effects.state, "confirmed");
	assert.equal(response.effects.recordId, "close");
	assert.deepEqual(response.effects.resources, [first, third]);
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "block.close").map((call) => call.data.block_id),
		[first?.blockId, third?.blockId],
	);
	assert.deepEqual(
		f.store.state.records.map((entry) => [entry.callId, entry.phase]),
		[
			["create", "closed"],
			["close", "closed"],
		],
	);
});

test("cleanup refuses a changed server instance before target lookup or closure", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("whoami")
			? Promise.resolve(reply({ endpoint: "unix:///launch", host_id: "launch-host", instance_id: "replacement" }))
			: run(args, call);
	const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(response.ok, false);
	assert.match(response.error ?? "", /server identity changed/);
	assert.equal(response.effects.state, "none");
	assert.equal(
		f.transport.calls.some((call) => call.method === "target.resolve" || call.method === "block.close"),
		false,
	);
});

test("copied claims do not transfer cleanup rights and repeated cleanup does not race unknown effects", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const copied = await f.core.execute(
		{ op: "cleanup", recordId: "create" },
		{ ...context, ownerId: "fork", callId: "fork-close" },
	);
	assert.equal(copied.ok, false);
	f.transport.handler = (method) =>
		method === "block.close" ? { ...reply({}), outcome: "timeout", exitCode: null } : undefined;
	const unknown = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(unknown.effects.state, "unknown");
	const repeated = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "new-close" });
	assert.equal(repeated.ok, false);
	assert.equal(f.transport.calls.filter((call) => call.method === "block.close").length, 1);
});

test("unknown claims require deliberate release before forgetting and never become success", async () => {
	const f = fixture({ maxRecords: 2 });
	f.transport.handler = (method) =>
		method === "session.create" ? { ...reply({}), outcome: "timeout", exitCode: null } : undefined;
	await f.core.execute({ op: "create", kind: "session", label: "uncertain" }, context);
	assert.equal(
		(await f.core.execute({ op: "cleanup", recordId: "create", forget: true }, { ...context, callId: "early-forget" }))
			.ok,
		false,
	);
	assert.equal(
		(await f.core.execute({ op: "reconcile", recordId: "create", release: true }, { ...context, callId: "no-note" }))
			.ok,
		false,
	);
	const released = await f.core.execute(
		{
			op: "reconcile",
			recordId: "create",
			release: true,
			note: "I inspected and handled the native effects; this claim no longer owns terminal work.",
		},
		{ ...context, callId: "release" },
	);
	assert.equal(released.outcome, "claim_released");
	assert.equal(f.store.state.records[0]?.phase, "released");
	const repeated = await f.core.execute({ op: "create", kind: "session", label: "uncertain" }, context);
	assert.equal(repeated.ok, false);
	assert.equal(
		(await f.core.execute({ op: "cleanup", recordId: "create", forget: true }, { ...context, callId: "forget" })).ok,
		true,
	);
	assert.equal(f.store.state.records.length, 0);
	assert.equal(f.transport.calls.filter((call) => call.method === "session.create").length, 1);
});

test("failed intent persistence prevents all native effects", async () => {
	const f = fixture();
	f.store.update = async () => {
		throw new Error("persistence unavailable");
	};
	const response = await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	assert.equal(response.ok, false);
	assert.match(response.error ?? "", /persistence unavailable/);
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.create"),
		false,
	);
});

test("explicit recovery distinguishes present, absent and uncertain owned blocks without replay", async () => {
	for (const presence of ["present", "absent", "unknown"] as const) {
		const f = fixture();
		await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
		f.transport.handler = (method) =>
			method === "block.close" ? { ...reply({}), outcome: "timeout", exitCode: null } : undefined;
		await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
		f.transport.handler = (method) => {
			if (method !== "target.resolve") return undefined;
			if (presence === "absent") return reply({ results: [{ status: "not_found" }] });
			if (presence === "unknown")
				return { ...reply({}), outcome: "timeout", exitCode: null, stderr: "exact connection failure" };
			return undefined;
		};
		const recovered = await f.core.execute(
			{ op: "reconcile", recordId: "create", recover: true },
			{ ...context, callId: "recover" },
		);
		assert.equal(recovered.ok, presence !== "unknown");
		assert.equal(
			f.store.state.records[0]?.phase,
			presence === "present" ? "confirmed" : presence === "absent" ? "closed" : "unknown",
		);
		assert.equal(f.transport.calls.filter((call) => call.method === "block.close").length, 1);
		if (presence === "present") {
			f.transport.handler = undefined;
			assert.equal(
				(await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "new-close" })).ok,
				true,
			);
			assert.equal(f.transport.calls.filter((call) => call.method === "block.close").length, 2);
		}
	}
});

test("an active cleanup producer prevents recovery and a second cleanup across core instances", async () => {
	let active = true;
	const f = fixture({ isCallActive: (_owner, callId) => active && callId === "close" });
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	let enter!: () => void;
	let release!: () => void;
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.transport.handler = async (method) => {
		if (method !== "block.close") return undefined;
		enter();
		await gate;
		return reply({});
	};
	const cleanup = f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	await entered;
	const other = new RexCore({
		store: f.store,
		transport: f.transport,
		isCallActive: (_owner, callId) => active && callId === "close",
		env: { REX_SERVER: "launch" },
	});
	try {
		const recovery = await other.execute(
			{ op: "reconcile", recordId: "create", recover: true },
			{ ...context, callId: "recover" },
		);
		assert.equal(recovery.outcome, "cleanup_still_active_or_unknown");
		const second = await other.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "second-close" });
		assert.equal(second.ok, false);
		assert.equal(f.transport.calls.filter((call) => call.method === "block.close").length, 1);
	} finally {
		release();
		await cleanup;
		active = false;
	}
});

test("cleanup refuses ownership state that changes after resource preflight", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	f.transport.handler = async (method) => {
		if (method !== "target.resolve") return undefined;
		await f.store.update(
			"owner",
			(state) => changeOwnership(state, "create", { note: "The claim changed during preflight." }),
			"work",
		);
		return resolveReply({ kinds: ["block"] });
	};
	const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(response.ok, false);
	assert.match(response.error ?? "", /ownership changed after preflight/);
	assert.equal(
		f.transport.calls.some((call) => call.method === "block.close"),
		false,
	);
});

test("unmatched condition waits report no match and preserve observer diagnostics", async () => {
	for (const failed of [false, true]) {
		const f = fixture();
		const run = f.transport.run.bind(f.transport);
		f.transport.run = (args, call) =>
			args.includes("events")
				? Promise.resolve({ ...reply({}), exitCode: failed ? 1 : 0, stderr: failed ? "event source unavailable" : "" })
				: run(args, call);
		const response = await f.core.execute({ op: "wait", condition: "status", state: "done", target }, context);
		assert.equal(response.ok, false);
		assert.equal(response.outcome, failed ? "observation_failed" : "observer_ended");
		assert.match(JSON.stringify(response.data), /condition was not observed/);
		assert.doesNotMatch(JSON.stringify(response.data), /status matched/);
		assert.match(response.error ?? "", /Inspect the target's current state/);
		assert.match(response.error ?? "", /did not stop terminal work/);
		assert.equal(resultChannels(response).isError, true, "an ended or failed observer stays a tool error");
		if (failed) assert.match(JSON.stringify(response.data), /event source unavailable/);
	}
});

test("child observer deadlines are not_observed and stay distinct from cancellation and execution failure", async () => {
	const f = fixture({ maxOutputBytes: 4096 });
	const run = f.transport.run.bind(f.transport);
	for (const outcome of ["timeout", "cancelled", "spawn_error"] as const) {
		f.transport.run = (args, call) =>
			args.includes("wait")
				? Promise.resolve({ ...reply({}), outcome, exitCode: null, stderr: "observer stopped" })
				: run(args, call);
		const response = await f.core.execute({ op: "wait", condition: "child_exit", target }, context);
		assert.equal(response.ok, false);
		assert.equal(
			response.outcome,
			outcome === "spawn_error" ? "observation_failed" : outcome === "timeout" ? "not_observed" : outcome,
		);
		assert.equal(response.effects.state, "none");
		const data = response.data as { condition: string; ending?: string; meaning?: string; observer?: unknown };
		assert.equal(data.condition, "child_exit");
		assert.ok(data.observer, "the observer's CLI result stays in the data");
		if (outcome === "timeout") {
			assert.equal(response.error, undefined);
			assert.equal(data.ending, "deadline");
			assert.match(data.meaning ?? "", /not observed within this wait's budget\. Terminal work continues/);
			assert.match(data.meaning ?? "", /Inspect the target's current state, then wait again or act\./);
			assert.equal(resultChannels(response).isError, false);
		} else {
			assert.match(response.error ?? "", /Inspect the target's current state/);
			assert.match(response.error ?? "", /did not stop terminal work/);
			assert.equal(resultChannels(response).isError, true);
		}
	}
});

test("a budget that ends inside the child observer or its first process read is not_observed, not a bare timeout", async () => {
	for (const interrupted of ["wait", "process"] as const) {
		const f = fixture();
		const time = operationTime();
		const run = f.transport.run.bind(f.transport);
		f.transport.run = async (args, call) => {
			const index = args.indexOf("call");
			const method = index >= 0 ? args[index + 1] : undefined;
			if (
				(interrupted === "wait" && args.includes("wait")) ||
				(interrupted === "process" && method?.endsWith(".process"))
			) {
				time.advance(time.budget.workEndsAt);
				return { ...reply({}), outcome: "cancelled", exitCode: null };
			}
			return run(args, call);
		};
		try {
			const response = await f.core.execute(
				{ op: "wait", condition: "child_exit", timeoutMs: 1000, target },
				{ ...context, budget: time.budget },
			);
			assert.equal(response.outcome, "not_observed", interrupted);
			assert.equal(response.error, undefined);
			assert.equal(response.target?.blockId, block);
			assert.equal((response.data as { ending?: string }).ending, "deadline");
			assert.equal((response.data as { condition?: string }).condition, "child_exit");
			assert.equal(resultChannels(response).isError, false);
		} finally {
			time.budget.dispose();
			f.core.dispose();
		}
	}
});

test("a budget stop during target resolution, before observation starts, stays a timeout error", async () => {
	const f = fixture();
	const time = operationTime();
	const run = f.transport.run.bind(f.transport);
	f.transport.run = async (args, call) => {
		if (args.includes("whoami")) time.advance(time.budget.workEndsAt);
		return run(args, call);
	};
	try {
		for (const request of [
			{ op: "wait" as const, condition: "text" as const, text: "ready", timeoutMs: 1000, target },
			{ op: "wait" as const, condition: "child_exit" as const, timeoutMs: 1000, target },
		]) {
			const response = await f.core.execute(request, { ...context, budget: time.budget });
			assert.equal(response.outcome, "timeout", request.condition);
			assert.equal((response.data as { ending?: string } | undefined)?.ending, undefined);
			assert.equal(resultChannels(response).isError, true);
		}
		assert.equal(
			f.transport.calls.some((call) => call.args.includes("events") || call.method?.endsWith(".format")),
			false,
		);
	} finally {
		time.budget.dispose();
		f.core.dispose();
	}
});

test("reconciliation failures stay incomplete and preserve exact identities and errors", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	f.transport.handler = (method) =>
		method === "target.resolve"
			? { ...reply({}), outcome: "timeout", exitCode: null, stderr: "exact connection failure" }
			: undefined;
	const response = await f.core.execute({ op: "reconcile", recordId: "create" }, context);
	assert.equal(response.ok, false);
	assert.equal(response.outcome, "reconciliation_incomplete");
	assert.equal(response.error, "exact connection failure");
	assert.equal(response.records?.[0]?.resources[0]?.blockId, block);
	assert.equal(f.store.state.records[0]?.phase, "confirmed");
});

test("owned records use bounded pages with exact omission counts", async () => {
	const f = fixture();
	for (let index = 0; index < 6; index++)
		await f.core.execute({ op: "create", kind: "session", label: "work" }, { ...context, callId: `create-${index}` });
	const first = await f.core.execute({ op: "owned" }, context);
	assert.equal(first.coverage.totalRecords, 6);
	assert.equal(first.coverage.returnedRecords, 4);
	assert.equal(first.coverage.omittedRecords, 2);
	assert.equal(first.coverage.nextOffset, 4);
	const second = await f.core.execute({ op: "owned", offset: 4 }, context);
	assert.equal(second.coverage.returnedRecords, 2);
	assert.equal(second.coverage.omittedRecords, 4);
	assert.equal(second.coverage.nextOffset, undefined);
});

test("complete tool results omit bulk data at the aggregate cap while preserving target and effects", async () => {
	const f = fixture({ maxOutputBytes: 4096 });
	f.transport.handler = (method) =>
		method !== "target.resolve" && method !== "session.list_blocks" ? reply({ bulk: "x".repeat(60000) }) : undefined;
	const response = await f.core.execute({ op: "inspect", view: "summary", target }, context);
	assert.equal(response.ok, true);
	assert.equal(response.target?.blockId, block);
	assert.equal(response.effects.state, "none");
	assert.equal(response.coverage.dataOmitted, true);
	assert.equal(response.coverage.truncated, true);
	assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 4096 + 98304);
});

test("odd output limits produce integer default capture and text-wait byte bounds", async () => {
	const f = fixture({ maxOutputBytes: 4097 });
	f.transport.handler = (method) =>
		method === "com.superlogical.terminal.format" ? reply({ content: "ready", eof: true }) : undefined;
	assert.equal((await f.core.execute({ op: "inspect", view: "summary", target }, context)).ok, true);
	assert.equal((await f.core.execute({ op: "inspect", view: "capture", target }, context)).ok, true);
	assert.equal((await f.core.execute({ op: "wait", condition: "text", text: "ready", target }, context)).ok, true);
	const bounds = f.transport.calls
		.filter((call) => call.method === "com.superlogical.terminal.format")
		.map((call) => (call.data.args as Record<string, unknown>).max_bytes);
	assert.ok(bounds.length >= 3);
	assert.ok(bounds.every((bound) => bound === 1022));
});

/** A terminal whose output exceeds one bounded reply, served the way Rex pages a format result. */
function longOutputFixture(lines: string[], maxBytes: number) {
	const f = fixture({ maxOutputBytes: maxBytes * 4 });
	const whole = Buffer.from(lines.join("\n"));
	const part = (offset: number, budget: number) => {
		let start = offset;
		while (start < whole.length && ((whole[start] ?? 0) & 0xc0) === 0x80) start++;
		let end = Math.min(whole.length, offset + budget);
		const cost = () =>
			Buffer.byteLength(JSON.stringify(whole.subarray(offset, end).toString())) - 2 - 2 * (start - offset);
		while (end > start && ((end < whole.length && ((whole[end] ?? 0) & 0xc0) === 0x80) || cost() > budget)) end--;
		const data = whole.subarray(offset, end).toString();
		assert.ok(cost() <= budget);
		return { data, eof: end >= whole.length };
	};
	f.transport.handler = (method, data) => {
		const args = data.args as Record<string, number>;
		if (method === "com.superlogical.terminal.format") {
			assert.equal(args.max_bytes, maxBytes - 2);
			const first = part(0, args.max_bytes);
			return reply(
				first.eof
					? { content: first.data, total: whole.length, eof: true }
					: { content: first.data, total: whole.length, id: 7 },
			);
		}
		if (method === "com.superlogical.terminal.blob_read") {
			assert.equal(args.id, 7);
			assert.ok(args.max_bytes <= maxBytes);
			return reply({ id: 7, total: whole.length, ...part(args.offset ?? 0, args.max_bytes) });
		}
		return undefined;
	};
	return { ...f, whole };
}

test("capture, readiness and summary use the most recent output when scrollback exceeds the bound", async () => {
	const lines = Array.from(
		{ length: 400 },
		(_, index) => `build output line ${index} with enough text to exceed the bound`,
	);
	const marker = "READY on http://localhost:3000";
	lines.push(marker);
	const f = longOutputFixture(lines, 4096);
	const response = await f.core.execute({ op: "inspect", view: "capture", target }, context);
	const data = response.data as { content: string; total: number; start: number; end: number };
	assert.equal(response.ok, true);
	assert.ok(data.content.endsWith(marker), "the end of the output is returned");
	assert.ok(data.content.startsWith("build output line "), "the slice starts at a line boundary");
	assert.ok(Buffer.byteLength(JSON.stringify(data.content)) <= 4096);
	assert.equal(data.total, f.whole.length);
	assert.equal(data.end, f.whole.length);
	assert.equal(data.start, f.whole.length - Buffer.byteLength(data.content));
	assert.equal(response.coverage.truncated, true);
	const reads = f.transport.calls.filter((call) => call.method === "com.superlogical.terminal.blob_read");
	assert.ok(reads.length >= 1 && reads.length <= 1 + Math.ceil(Math.log2(4094)), `continuation reads: ${reads.length}`);
	assert.equal((reads[0]?.data.args as Record<string, number> | undefined)?.offset, f.whole.length - 4094);
	const waited = await f.core.execute(
		{ op: "wait", condition: "text", text: marker, timeoutMs: 1000, target },
		context,
	);
	assert.equal(waited.outcome, "condition_observed");
	assert.equal(waited.ok, true);
	assert.equal(waited.coverage.truncated, true);
	const summary = await f.core.execute({ op: "inspect", view: "summary", target }, context);
	assert.ok((summary.data as { capture: { content: string } }).capture.content.endsWith(marker));
});

test("capture keeps multibyte output whole and short output unchanged", async () => {
	const lines = Array.from({ length: 300 }, (_, index) => `ééééééééééé 日本語テキスト ${index}`);
	lines.push("END-MB");
	const long = longOutputFixture(lines, 2048);
	const data = (await long.core.execute({ op: "inspect", view: "capture", target }, context)).data as {
		content: string;
		start: number;
		end: number;
	};
	assert.ok(data.content.endsWith("END-MB"));
	assert.ok(!data.content.includes("\ufffd"));
	assert.match(data.content, /^ééééééééééé 日本語テキスト \d+\n/);
	assert.equal(data.start, long.whole.length - Buffer.byteLength(data.content));
	const short = longOutputFixture(["$ npm test", "all green"], 2048);
	const response = await short.core.execute({ op: "inspect", view: "capture", target }, context);
	assert.deepEqual(response.data, {
		content: "$ npm test\nall green",
		total: short.whole.length,
		start: 0,
		end: short.whole.length,
	});
	assert.equal(response.coverage.truncated, false);
	assert.equal(
		short.transport.calls.some((call) => call.method === "com.superlogical.terminal.blob_read"),
		false,
	);
});

test("escaped tails preserve fitting markers, encoded bounds and raw offsets across consumers", async () => {
	for (const prefix of ["\\".repeat(5000), '\\"'.repeat(2500), "\u0001".repeat(5000)]) {
		const f = longOutputFixture([`${prefix}READY`], 1024);
		const handler = f.transport.handler;
		f.transport.handler = (method, data, call) =>
			method === "com.superlogical.terminal.process"
				? reply({ last_exit: { exit_code: 0 } })
				: handler?.(method, data, call);
		const captured = await f.core.execute({ op: "inspect", view: "capture", target }, context);
		const data = captured.data as { content: string; start: number; end: number; total: number };
		assert.equal(captured.ok, true);
		assert.ok(data.content.endsWith("READY"));
		assert.ok(!data.content.includes("\ufffd"));
		assert.ok(Buffer.byteLength(JSON.stringify(data.content)) <= 1024);
		assert.equal(data.end, f.whole.length);
		assert.equal(data.total, f.whole.length);
		assert.equal(data.start, data.total - Buffer.byteLength(data.content));
		assert.equal(captured.coverage.truncated, true);
		assert.equal(
			(await f.core.execute({ op: "wait", condition: "text", text: "READY", target }, context)).outcome,
			"condition_observed",
		);
		const completed = await f.core.execute({ op: "wait", condition: "child_exit", target }, context);
		assert.equal(completed.outcome, "child_completed");
		assert.ok((completed.data as { capture: { content: string } }).capture.content.endsWith("READY"));
	}
});

test("Unicode tails preserve every byte alignment and EOF offsets across capture consumers", async () => {
	for (const prefix of ["😀".repeat(1250), "😀".repeat(1250) + "\\".repeat(200), "\ufffd".repeat(1700)]) {
		for (let padding = 0; padding < 4; padding++) {
			const f = longOutputFixture([`${prefix}${"x".repeat(padding)}READY`], 1024);
			const handler = f.transport.handler;
			f.transport.handler = (method, data, call) =>
				method === "com.superlogical.terminal.process"
					? reply({ last_exit: { exit_code: 0 } })
					: handler?.(method, data, call);
			await f.core.execute({ op: "create", kind: "session", label: "unicode" }, context);
			const capture = (await f.core.execute({ op: "inspect", view: "capture", target }, context)).data;
			const completed = await f.core.execute({ op: "wait", condition: "child_exit", target }, context);
			const observed = await f.core.execute({ op: "observe", recordId: "create", maxBytes: 1024 }, context);
			assert.equal(observed.ok, true);
			const owned = (observed.data as { reports: { observations: { capture: unknown }[] }[] }).reports[0]
				?.observations[0]?.capture;
			for (const value of [capture, (completed.data as { capture: unknown }).capture, owned]) {
				const data = value as { content: string; start: number; end: number; total: number };
				assert.ok(data.content.endsWith("READY"));
				assert.ok(Buffer.byteLength(JSON.stringify(data.content)) <= 1024);
				assert.equal(data.total, f.whole.length);
				assert.equal(data.end, f.whole.length);
				assert.equal(data.start, data.total - Buffer.byteLength(data.content));
				assert.equal(Buffer.compare(Buffer.from(data.content), f.whole.subarray(data.start)), 0);
			}
			assert.equal(
				(await f.core.execute({ op: "wait", condition: "text", text: "READY", target }, context)).outcome,
				"condition_observed",
			);
			const reads = f.transport.calls.filter((call) => call.method === "com.superlogical.terminal.blob_read");
			assert.ok(reads.length <= 4 * (1 + Math.ceil(Math.log2(1022))));
			assert.ok(reads.every((call) => (call.data.args as { offset: number }).offset >= f.whole.length - 1022));
		}
	}
});

test("capture refuses inconsistent snapshot identity, totals and EOF byte ranges", async () => {
	for (const change of [{ id: 8 }, { total: 1 }, { data: "x", eof: true }, { data: "x", eof: false }]) {
		const f = longOutputFixture([`${"😀".repeat(1250)}READY`], 1024);
		const handler = f.transport.handler;
		f.transport.handler = async (method, data, call) => {
			const response = await handler?.(method, data, call);
			if (method !== "com.superlogical.terminal.blob_read" || !response) return response;
			return reply({ ...JSON.parse(response.stdout), ...change });
		};
		const response = await f.core.execute({ op: "inspect", view: "capture", target }, context);
		assert.equal(response.ok, false);
		assert.match(response.error ?? "", /continuation|raw EOF range/);
		assert.equal(response.effects.state, "none");
		assert.ok(f.transport.calls.filter((call) => call.method === "com.superlogical.terminal.blob_read").length <= 11);
	}
});

test("escaped suffix search retains a complete fitting readiness marker", async () => {
	const marker = `${'\\"'.repeat(250)}READY`;
	const f = longOutputFixture(["😀".repeat(1250) + marker], 1024);
	const response = await f.core.execute({ op: "wait", condition: "text", text: marker, target }, context);
	assert.equal(response.outcome, "condition_observed");
});

test("tail line alignment preserves a fitting final marker before blank terminal rows", async () => {
	const f = longOutputFixture([`${"\\".repeat(5000)}READY`, "", ""], 1024);
	const response = await f.core.execute({ op: "wait", condition: "text", text: "READY", target }, context);
	assert.equal(response.outcome, "condition_observed");
});

test("child exit snapshots need no observer and keep exit evidence even if capture fails", async () => {
	const f = fixture();
	f.transport.handler = (method) => {
		if (method === "com.superlogical.terminal.process")
			return reply({ last_exit: { exit_code: 1, error: "exit status 1" } });
		if (method === "com.superlogical.terminal.format")
			return reply({ content: "1 failing\n  AssertionError: expected 2 to equal 3", total: 46, eof: true });
		return undefined;
	};
	const failed = await f.core.execute({ op: "wait", condition: "child_exit", target }, context);
	assert.equal(failed.outcome, "child_failed");
	assert.equal(failed.ok, false);
	const data = failed.data as {
		capture: { content: string; start: number; end: number };
		process: { last_exit: { exit_code: number } };
	};
	assert.equal(data.process.last_exit.exit_code, 1);
	assert.match(data.capture.content, /AssertionError/);
	assert.equal(failed.coverage.truncated, false);
	f.transport.handler = (method) => {
		if (method === "com.superlogical.terminal.process") return reply({ last_exit: { exit_code: 0 } });
		if (method === "com.superlogical.terminal.format") return { ...reply({}), outcome: "timeout", exitCode: null };
		return undefined;
	};
	const completed = await f.core.execute({ op: "wait", condition: "child_exit", target }, context);
	assert.equal(completed.outcome, "child_completed");
	assert.equal(completed.ok, true);
	assert.equal(typeof (completed.data as { captureError?: string }).captureError, "string");
	assert.equal("capture" in (completed.data as object), false);
	assert.equal(
		f.transport.calls.some((call) => call.args.includes("wait")),
		false,
	);
});

test("creation focus is explicit for windows and splits and refused for sessions", async () => {
	const f = fixture();
	await f.core.execute(
		{ op: "create", kind: "window", label: "Tests", focus: true, target: { session } },
		{ ...context, callId: "window" },
	);
	await f.core.execute(
		{ op: "create", kind: "split", label: "Logs", target: { session, block } },
		{ ...context, callId: "split" },
	);
	await f.core.execute(
		{ op: "create", kind: "split", label: "Shown", focus: true, target: { session, block } },
		{ ...context, callId: "shown" },
	);
	const focus = f.transport.calls
		.filter((call) => call.method === "session.new_window" || call.method === "session.new_split")
		.map((call) => call.data.focus);
	assert.deepEqual(focus, [true, false, true]);
	const refused = await f.core.execute(
		{ op: "create", kind: "session", label: "Project", focus: true },
		{ ...context, callId: "session" },
	);
	assert.equal(refused.ok, false);
	assert.equal(refused.effects.state, "none");
	assert.match(refused.error ?? "", /focus applies to window, split and float/);
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.create"),
		false,
	);
});

test("a split without focus ends the zoom of its tab's focused block and says when a zoom still hides it", async () => {
	const created = "block:77777777-7777-4777-8777-777777777777";
	const float = "block:88888888-8888-4888-8888-888888888888";
	const cases = [
		{ zoom: { zoomed_block_id: block, tiled_zoomed_block_id: block }, focus: block, ends: true, hides: false },
		{ zoom: { zoomed_block_id: null, tiled_zoomed_block_id: block }, focus: float, ends: false, hides: true },
		{ zoom: { zoomed_block_id: float, tiled_zoomed_block_id: block }, focus: float, ends: true, hides: true },
		{ zoom: { zoomed_block_id: null }, focus: block, ends: false, hides: false },
	];
	for (const { zoom, focus, ends, hides } of cases) {
		const f = fixture();
		let current: Record<string, unknown> = { ...zoom };
		f.transport.handler = (method) => {
			if (method === "session.new_split") return reply({ anchor_id: block, block_ids: [created], revision: 2 });
			if (method === "session.zoom_block") {
				// Rex ends the zoom of the focused block; a zoom of the tiled layer behind a focused float stays.
				current = focus === float ? { zoomed_block_id: null, tiled_zoomed_block_id: block } : {};
				return reply({ revision: 3 });
			}
			if (method !== "session.view") return undefined;
			const tiled = {
				kind: "tiled",
				layout: {
					split: {
						before: { block_id: block, rect: [0, 0, 0.5, 1] },
						after: { block_id: created, rect: [0.5, 0, 0.5, 1] },
					},
				},
			};
			const floating = {
				kind: "floating",
				bounds: [0.6, 0.6, 0.3, 0.3],
				layout: { block_id: float, rect: [0.6, 0.6, 0.3, 0.3] },
			};
			return reply({
				windows: [{ window_id: window, focused_block_id: focus, ...current, layers: [tiled, floating] }],
			});
		};
		const response = await f.core.execute(
			{ op: "create", kind: "split", label: "Reader", target: { session, block } },
			context,
		);
		assert.equal(response.ok, true);
		assert.deepEqual(
			f.transport.calls.filter((call) => call.method === "session.zoom_block").map((call) => call.data),
			ends ? [{ session_id: session, window_id: window, zoom: false }] : [],
		);
		assert.equal(/zoom ended so the split shows; focus is unchanged/.test(response.effects.note ?? ""), ends);
		assert.equal(/zoomed pane still hides the split/.test(response.effects.note ?? ""), hides);
	}
	const f = fixture();
	f.transport.handler = (method) =>
		method === "session.new_split" ? reply({ anchor_id: block, block_ids: [created], revision: 2 }) : undefined;
	const shown = await f.core.execute(
		{ op: "create", kind: "split", label: "Shown", focus: true, target: { session, block } },
		context,
	);
	assert.equal(shown.ok, true);
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.view" || call.method === "session.zoom_block"),
		false,
		"a split that takes focus ends the zoom through Rex",
	);
});

test("float creation opens an owned floating pane in the anchor block's window", async () => {
	const f = fixture();
	const floating = "block:44444444-4444-4444-8444-444444444444";
	f.transport.handler = (method) =>
		method === "session.new_layer"
			? reply({ layer_id: "layer:55555555-5555-4555-8555-555555555555", block_ids: [floating], revision: 7 })
			: undefined;
	const created = await f.core.execute(
		{ op: "create", kind: "float", label: "Document", command: ["node", "show.ts"], target: { session, block } },
		{ ...context, callId: "float" },
	);
	assert.equal(created.ok, true);
	assert.equal(created.outcome, "created");
	assert.equal(created.target?.blockId, floating);
	assert.equal(created.target?.windowId, window);
	const layers = () => f.transport.calls.filter((call) => call.method === "session.new_layer").map((call) => call.data);
	assert.deepEqual(layers()[0], {
		session_id: session,
		window_id: window,
		bounds: [0.1, 0.06, 0.8, 0.88],
		layout: {
			block: {
				flavor: "com.superlogical.terminal.shell",
				label: "Document",
				options: {
					command: [
						"/usr/bin/env",
						`PI_PANE_STACKING=${JSON.stringify([process.execPath, fileURLToPath(new URL("./pane-stacking.mts", import.meta.url))])}`,
						"node",
						"show.ts",
					],
					exit: { on_completion: false },
				},
			},
		},
		focus: false,
	});
	await f.core.execute(
		{ op: "create", kind: "float", label: "Shown", focus: true, bounds: [0, 0, 0.5, 1], target: { session, block } },
		{ ...context, callId: "shown-float" },
	);
	assert.deepEqual([layers()[1]?.bounds, layers()[1]?.focus], [[0, 0, 0.5, 1], true]);
	const unwrapped = layers()[1];
	assert.ok(unwrapped);
	assert.equal((unwrapped.layout as { block: { options: { command?: unknown } } }).block.options.command, undefined);
	const outside = await f.core.execute(
		{ op: "create", kind: "float", label: "Wide", bounds: [0.5, 0, 0.6, 1], target: { session, block } },
		{ ...context, callId: "outside" },
	);
	assert.equal(outside.ok, false);
	assert.equal(outside.effects.state, "none");
	assert.match(outside.error ?? "", /float bounds/);
	const misplaced = await f.core.execute(
		{ op: "create", kind: "split", label: "Split", bounds: [0, 0, 1, 1], target: { session, block } },
		{ ...context, callId: "misplaced" },
	);
	assert.match(misplaced.error ?? "", /bounds apply only to float creation/);
	const pinnedSplit = await f.core.execute(
		{ op: "create", kind: "split", label: "Split", keepFloating: true, target: { session, block } },
		{ ...context, callId: "pinned-split" },
	);
	assert.match(pinnedSplit.error ?? "", /keepFloating applies only to float creation/);
	assert.equal(layers().length, 2);
});

test("keepOpen false closes a pane when its program succeeds and keeps every failure open", async () => {
	const f = fixture();
	f.transport.handler = (method) =>
		method === "session.new_layer"
			? reply({ layer_id: "layer:55555555-5555-4555-8555-555555555555", block_ids: [block], revision: 7 })
			: undefined;
	await f.core.execute(
		{
			op: "create",
			kind: "float",
			label: "Viewer",
			command: ["node", "show.ts"],
			keepOpen: false,
			target: { session, block },
		},
		{ ...context, callId: "viewer" },
	);
	await f.core.execute(
		{ op: "create", kind: "split", label: "Kept", keepOpen: true, target: { session, block } },
		{ ...context, callId: "kept" },
	);
	await f.core.execute(
		{ op: "create", kind: "window", label: "Default", target: { session } },
		{ ...context, callId: "default" },
	);
	const exits = f.transport.calls
		.filter((call) => ["session.new_layer", "session.new_split", "session.new_window"].includes(call.method ?? ""))
		.map((call) => (call.data.layout as { block: { options: { exit: unknown } } }).block.options.exit);
	assert.deepEqual(exits, [
		{ on_completion: true, quick_exit_threshold_ms: 4294967295 },
		{ on_completion: false },
		{ on_completion: false },
	]);
});

test("cleanup acknowledgement preserves released original and attempt claims without revival", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	let enter!: () => void;
	let release!: () => void;
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.transport.handler = async (method) => {
		if (method !== "block.close") return undefined;
		enter();
		await gate;
		return reply({});
	};
	const cleanup = f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	await entered;
	try {
		for (const recordId of ["create", "close"]) {
			const released = await f.core.execute(
				{
					op: "reconcile",
					recordId,
					release: true,
					note: "I release this bookkeeping claim; native work remains independent.",
				},
				{ ...context, callId: `release-${recordId}` },
			);
			assert.equal(released.ok, true);
		}
	} finally {
		release();
		await cleanup;
	}
	assert.ok(f.store.state.records.every((record) => record.phase === "released"));
	const recovery = await f.core.execute(
		{ op: "reconcile", recordId: "create", recover: true },
		{ ...context, callId: "recover" },
	);
	assert.equal(recovery.ok, false);
	assert.equal(recovery.outcome, "claim_released");
	assert.equal(f.store.state.records[0]?.phase, "released");
});

test("recovery rechecks cleanup producer activity inside the ownership transaction", async () => {
	let active = false;
	const f = fixture({ isCallActive: (_owner, callId) => active && callId === "close" });
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	f.transport.handler = (method) =>
		method === "block.close" ? { ...reply({}), outcome: "timeout", exitCode: null } : undefined;
	await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	f.transport.handler = undefined;
	const update = f.store.update.bind(f.store);
	f.store.update = (owner, change, phase) => {
		active = true;
		return update(owner, change, phase);
	};
	const recovered = await f.core.execute(
		{ op: "reconcile", recordId: "create", recover: true },
		{ ...context, callId: "recover" },
	);
	assert.equal(recovered.ok, false);
	assert.match(recovered.error ?? "", /active or unknown at recovery admission/);
	assert.equal(f.store.state.records[0]?.phase, "unknown");
});

test("aggregate native-data omission retains the outer-CLI-only qualification", async () => {
	const f = fixture({ maxOutputBytes: 4096 });
	f.transport.handler = (method) =>
		method === "new.capability" ? reply({ failed: true, bulk: "x".repeat(200000) }) : undefined;
	const response = await f.core.execute({ op: "native", kind: "api", method: "new.capability", target }, context);
	assert.equal(response.ok, true);
	assert.equal(response.coverage.dataOmitted, true);
	assert.match(response.effects.note ?? "", /Outer CLI success only/);
	assert.match(response.effects.note ?? "", /No inner application outcome was established/);
	assert.equal(response.target?.blockId, block);
});

test("queued cancellation prevents release, recovery and forgetting at state admission", async () => {
	for (const operation of ["release", "recover", "forget"] as const) {
		const f = fixture();
		await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
		if (operation === "forget")
			await f.store.update("owner", (state) => changeOwnership(state, "create", { phase: "released" }), "work");
		const before = structuredClone(f.store.state);
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const update = f.store.update.bind(f.store);
		f.store.update = async (owner, change, phase) => {
			enter();
			await gate;
			return update(owner, change, phase);
		};
		const controller = new AbortController();
		const call = { ...context, callId: operation, signal: controller.signal };
		const request =
			operation === "forget"
				? { op: "cleanup" as const, recordId: "create", forget: true }
				: {
						op: "reconcile" as const,
						recordId: "create",
						release: operation === "release",
						recover: operation === "recover",
						note: "I release only the retained claim.",
					};
		const pending = f.core.execute(request, call);
		await entered;
		controller.abort();
		release();
		const response = await pending;
		assert.equal(response.ok, false);
		assert.equal(response.outcome, "cancelled");
		assert.deepEqual(f.store.state, before);
	}
});

test("configured low wait caps supply valid defaults and bound explicit timeouts with a named cap", async () => {
	const f = fixture({ maxWaitMs: 1000 });
	const durations: number[] = [];
	f.transport.handler = (method, _data, call) => {
		if (method === "com.superlogical.terminal.process") return reply({ last_exit: { exit_code: 0 } });
		if (method === "new.capability") {
			durations.push(call.timeoutMs);
			return reply({});
		}
		return undefined;
	};
	assert.equal((await f.core.execute({ op: "wait", condition: "child_exit", target }, context)).ok, true);
	assert.equal(
		(
			await f.core.execute(
				{ op: "native", kind: "api", method: "new.capability", target },
				{ ...context, callId: "native-default" },
			)
		).ok,
		true,
	);
	assert.equal(durations.length, 1);
	assert.ok(durations.every((duration) => duration > 0 && duration <= 900));
	const cappedWait = await f.core.execute({ op: "wait", condition: "child_exit", timeoutMs: 45000, target }, context);
	assert.equal(cappedWait.ok, true);
	assert.match(cappedWait.coverage.note ?? "", /requested 45000 ms deadline exceeded the configured 1000 ms cap/);
	assert.equal(cappedWait.coverage.note?.match(/The requested 45000 ms deadline/g)?.length, 1);
	const cappedNative = await f.core.execute(
		{ op: "native", kind: "api", method: "new.capability", timeoutMs: 45000, target },
		{ ...context, callId: "native-explicit" },
	);
	assert.equal(cappedNative.ok, true);
	assert.equal(durations.length, 2);
	assert.ok(durations.every((duration) => duration > 0 && duration <= 900));
	assert.match(cappedNative.coverage.note ?? "", /used 1000 ms/);
	assert.equal(cappedNative.coverage.note?.match(/The requested 45000 ms deadline/g)?.length, 1);
	assert.equal(
		(await f.core.execute({ op: "wait", condition: "child_exit", timeoutMs: 300001, target }, context)).ok,
		false,
	);
	assert.equal(durations.length, 2);
	assert.ok(durations.every((duration) => duration > 0 && duration <= 900));
});

test("native actions distinguish absent arguments from explicit objects without changing Lua", async () => {
	const f = fixture();
	const inputs: Array<Record<string, unknown> | undefined> = [undefined, {}, { mode: "explicit" }];
	for (const [index, args] of inputs.entries()) {
		const response = await f.core.execute(
			{
				op: "native",
				kind: "action",
				action: "com.superlogical.terminal.reset",
				target,
				...(args === undefined ? {} : { args }),
			},
			{ ...context, callId: `action-${index}` },
		);
		assert.equal(response.ok, true);
		const command = f.transport.calls.at(-1)?.args;
		assert.ok(command);
		const position = command.indexOf("--args");
		if (args === undefined) assert.equal(position, -1);
		else {
			assert.ok(position >= 0);
			assert.deepEqual(JSON.parse(command[position + 1] ?? ""), args);
		}
	}
	for (const [index, args] of inputs.entries()) {
		const response = await f.core.execute(
			{ op: "native", kind: "lua", code: "return rex.args", target, ...(args === undefined ? {} : { args }) },
			{ ...context, callId: `lua-${index}` },
		);
		assert.equal(response.ok, true);
		const command = f.transport.calls.at(-1)?.args;
		assert.ok(command);
		const position = command.indexOf("--args");
		assert.ok(position >= 0);
		assert.deepEqual(JSON.parse(command[position + 1] ?? ""), args ?? {});
	}
});

test("the shared default accepts a full discovery response and an explicit low limit still fails", async () => {
	const f = fixture();
	f.transport.handler = (method, _data, call) =>
		method === "block_creator.list" ? limited(sizedReply(52579), call.maxOutputBytes) : undefined;
	const broad = await f.core.execute(
		{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
		context,
	);
	assert.equal(broad.ok, true, broad.error);
	assert.equal(broad.outcome, "acknowledged");
	const value = (broad.data as { value: unknown }).value;
	assert.equal(Buffer.byteLength(JSON.stringify(value)), 52579);

	f.transport.handler = (method, _data, call) =>
		method === "block_creator.list" ? limited(sizedReply(65536), call.maxOutputBytes) : undefined;
	assert.equal(
		(
			await f.core.execute(
				{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
				{ ...context, callId: "read-fit" },
			)
		).ok,
		true,
		"the default retains exactly 65536 bytes",
	);
	f.transport.handler = (method, _data, call) =>
		method === "block_creator.list" ? limited(sizedReply(65537), call.maxOutputBytes) : undefined;
	const over = await f.core.execute(
		{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
		{ ...context, callId: "read-over" },
	);
	assert.equal(over.ok, false);
	assert.equal(over.outcome, "output_limit", "one byte above the default still fails rather than truncating");

	const low = fixture({ maxOutputBytes: 4096 });
	low.transport.handler = (method, _data, call) =>
		method === "block_creator.list" ? limited(sizedReply(52579), call.maxOutputBytes) : undefined;
	const refused = await low.core.execute(
		{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
		context,
	);
	assert.equal(refused.ok, false);
	assert.equal(refused.outcome, "output_limit");
	assert.deepEqual(low.store.state.records, []);
});

test("native Lua and actions resolve explicit inherited context for the CLI", async () => {
	const f = fixture();
	for (const lua of [true, false]) {
		const request = lua
			? {
					op: "native" as const,
					kind: "lua" as const,
					code: "return rex.args",
					args: {},
					target: { source: "inherited" as const },
				}
			: {
					op: "native" as const,
					kind: "action" as const,
					action: "com.superlogical.terminal.reset",
					target: { source: "inherited" as const },
				};
		const response = await f.core.execute(request, { ...context, callId: `inherited-${lua}` });
		assert.equal(response.ok, true, response.error);
		assert.equal(response.target?.source, "inherited");
		assert.equal(response.target?.sessionId, session);
		assert.equal(response.target?.blockId, block);
		const command = f.transport.calls.at(-1)?.args ?? [];
		assert.deepEqual(command.slice(command.indexOf("-s"), command.indexOf("-s") + 2), ["-s", session]);
		assert.deepEqual(command.slice(command.indexOf("-b"), command.indexOf("-b") + 2), ["-b", block]);
		assert.equal(command.includes("--client"), false);
	}
});

test("the inherited block names the inherited session, not a launch session that may name an old one", async () => {
	const f = fixture({ env: { REX_SERVER: "launch", REX_SESSION: otherSession, REX_BLOCK: block } });
	const response = await f.core.execute(
		{ op: "native", kind: "lua", code: "return 1", target: { source: "inherited" } },
		{ ...context, callId: "moved" },
	);
	assert.equal(response.ok, true, response.error);
	assert.equal(response.target?.sessionId, session, "the session that holds the block now");
	const lookups = f.transport.calls.filter((call) => call.method === "target.resolve");
	assert.deepEqual(
		lookups.map((call) => call.data),
		[{ kinds: ["block"], queries: [block] }],
		"one unscoped block lookup, so a block in any session resolves",
	);
	const environment = await f.core.execute({ op: "environment" }, { ...context, callId: "environment" });
	assert.deepEqual((environment.data as { inherited?: unknown }).inherited, {
		server: "launch",
		block,
		client: undefined,
	});
});

test("focused native context resolves the focused block within the named session", async () => {
	const f = fixture();
	const response = await f.core.execute(
		{ op: "native", kind: "lua", code: "return 1", target: { session, source: "focus" } },
		{ ...context, callId: "focused" },
	);
	assert.equal(response.ok, true, response.error);
	const lookups = f.transport.calls.filter((call) => call.method === "target.resolve");
	assert.deepEqual(
		lookups.map((call) => call.data.kinds),
		[["session"], ["block"]],
	);
	const focusLookup = lookups.at(-1);
	assert.deepEqual(focusLookup?.data.queries, [""]);
	assert.deepEqual(focusLookup?.data.scope, { session });
	const command = f.transport.calls.at(-1)?.args ?? [];
	assert.deepEqual(command.slice(command.indexOf("-s"), command.indexOf("-s") + 2), ["-s", session]);
	assert.deepEqual(command.slice(command.indexOf("-b"), command.indexOf("-b") + 2), ["-b", block]);
});

test("missing inherited context fails instead of falling back to focus", async () => {
	const f = fixture({ env: { REX_SERVER: "launch" } });
	const response = await f.core.execute(
		{ op: "native", kind: "action", action: "com.superlogical.terminal.reset", target: { source: "inherited" } },
		context,
	);
	assert.equal(response.ok, false);
	assert.match(response.error ?? "", /No inherited Rex session exists/);
	assert.equal(
		f.transport.calls.some((call) => call.method === "target.resolve"),
		false,
	);
	assert.equal(
		f.transport.calls.some((call) => call.args.includes("do")),
		false,
	);
});

test("a host's launch description names its inherited context and the remedy when it names nothing", async () => {
	const launch = {
		description: "The pane of ordinary Pi session S.",
		unavailable: "No pane of this agent's ordinary session is known: it has ended. Request source focus.",
	};
	const f = fixture({ env: { REX_SERVER: "launch" }, launch });
	const created = await f.core.execute({ op: "create", kind: "float", label: "reader", command: ["reader"] }, context);
	assert.equal(created.ok, false);
	assert.equal(created.error, launch.unavailable);
	assert.equal(created.effects.state, "none");
	const action = await f.core.execute(
		{ op: "native", kind: "action", action: "com.superlogical.terminal.reset", target: { source: "inherited" } },
		{ ...context, callId: "action" },
	);
	assert.equal(action.error, launch.unavailable);
	assert.equal(
		f.transport.calls.some((call) => call.method === "target.resolve" || call.method === "session.new_layer"),
		false,
	);
	const environment = await f.core.execute({ op: "environment" }, { ...context, callId: "environment" });
	assert.equal(environment.ok, true, environment.error);
	assert.equal((environment.data as { inheritedContext?: string }).inheritedContext, launch.description);
});

test("explicit native IDs stay authoritative over the launch context", async () => {
	const f = fixture();
	const response = await f.core.execute(
		{ op: "native", kind: "lua", code: "return 1", target: { source: "inherited", block } },
		{ ...context, callId: "explicit-block" },
	);
	assert.equal(response.ok, true, response.error);
	assert.equal(response.target?.source, "explicit");
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "target.resolve").map((call) => call.data.kinds),
		[["block"]],
	);
	const focused = await f.core.execute(
		{ op: "native", kind: "lua", code: "return 1", target: { source: "focus", block } },
		{ ...context, callId: "explicit-focus" },
	);
	assert.equal(focused.ok, true, focused.error);
	assert.equal(focused.target?.source, "explicit");
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "target.resolve").map((call) => call.data.kinds),
		[["block"], ["block"]],
	);
});

test("API arguments stay unchanged while requested native context is used only for conflict checks", async () => {
	const f = fixture();
	const args = { session_id: session, block_id: block, nested: { absent: null, empty: {}, list: [] } };
	const response = await f.core.execute(
		{ op: "native", kind: "api", method: "new.capability", args, target: { source: "inherited" } },
		{ ...context, callId: "api-inherited" },
	);
	assert.equal(response.ok, true, response.error);
	assert.equal(response.target?.source, "inherited");
	const call = f.transport.calls.find((entry) => entry.method === "new.capability");
	assert.ok(call);
	assert.equal(call.args[call.args.indexOf("call") + 2], JSON.stringify(args));
	assert.equal(call.args.includes("-s"), false);
	assert.equal(call.args.includes("-b"), false);
	for (const [key, value, selection] of [
		["block_id", "block:55555555-5555-4555-8555-555555555555", { source: "inherited" }],
		["session_id", otherSession, target],
	] as const) {
		const conflict = await f.core.execute(
			{ op: "native", kind: "api", method: "new.capability", args: { [key]: value }, target: selection },
			{ ...context, callId: `api-conflict-${key}` },
		);
		assert.equal(conflict.ok, false);
		assert.match(conflict.error ?? "", /conflicts with the resolved target/);
	}
});

test("verified read-only API methods never touch ownership admission", async () => {
	const f = fixture();
	const before = structuredClone(f.store.state);
	f.store.read = async () => {
		throw new Error("A verified read must not read ownership state.");
	};
	f.store.update = async () => {
		throw new Error("A verified read must not write ownership state.");
	};
	for (const method of [
		"block_creator.list",
		"session.view",
		"com.superlogical.terminal.process",
		"com.superlogical.terminal.list_dir",
		"com.superlogical.onboarding.state",
	]) {
		f.transport.handler = (candidate) => (candidate === method ? reply({ method }) : undefined);
		const read = await f.core.execute(
			{ op: "native", kind: "api", method, args: {}, target },
			{ ...context, callId: `read-${method}` },
		);
		assert.equal(read.ok, true, read.error);
		assert.equal(read.effects.state, "none");
		assert.equal(read.effects.recordId, undefined);
	}
	const failures: Array<{ response: CliResult; outcome: string }> = [
		{ response: { ...reply({}), exitCode: 1 }, outcome: "cli_failure" },
		{ response: { ...reply({}), outcome: "timeout" as const, exitCode: null }, outcome: "timeout" },
		{ response: { ...reply({}), outcome: "cancelled" as const, exitCode: null }, outcome: "cancelled" },
	];
	for (const [index, failure] of failures.entries()) {
		f.transport.handler = (candidate) => (candidate === "block_creator.list" ? failure.response : undefined);
		const read = await f.core.execute(
			{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
			{ ...context, callId: `failed-${index}` },
		);
		assert.equal(read.ok, false);
		assert.equal(read.outcome, failure.outcome);
		assert.equal(read.effects.state, "none");
		assert.match(read.effects.note ?? "", /Verified read-only API method/);
	}
	const cancelled = new AbortController();
	cancelled.abort();
	const stopped = await f.core.execute(
		{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
		{ ...context, callId: "cancelled-before", signal: cancelled.signal },
	);
	assert.equal(stopped.outcome, "cancelled");
	assert.deepEqual(f.store.state, before);
});

test("a full store permits verified reads and reserved cleanup but refuses other effects", async () => {
	const f = fixture({ maxRecords: 2 });
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	assert.equal(f.store.state.records.length, 1);
	const read = await f.core.execute(
		{ op: "native", kind: "api", method: "block_creator.list", args: {}, target },
		{ ...context, callId: "verified" },
	);
	assert.equal(read.ok, true, read.error);
	assert.equal(f.store.state.records.length, 1);
	for (const request of [
		{ op: "create" as const, kind: "session" as const, label: "extra" },
		{ op: "native" as const, kind: "api" as const, method: "new.capability", args: {}, target },
		{ op: "native" as const, kind: "lua" as const, code: "return 1", target },
		{ op: "native" as const, kind: "action" as const, action: "com.superlogical.terminal.reset", target },
	]) {
		const refused = await f.core.execute(request, { ...context, callId: `full-${request.kind}` });
		assert.equal(refused.ok, false);
		assert.match(refused.error ?? "", /record limit reached/);
	}
	assert.equal(
		f.transport.calls.some((call) => call.method === "new.capability" || call.args.includes("do")),
		false,
	);
	assert.equal(f.store.state.records.length, 1);
	const closed = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
	assert.equal(closed.ok, true);
	assert.deepEqual(
		f.store.state.records.map((record) => record.phase),
		["closed", "closed"],
	);
	assert.deepEqual(
		f.transport.calls.filter((call) => call.method === "block.close").map((call) => call.data),
		[{ session_id: session, block_id: block }],
	);
	const forgotten = await f.core.execute(
		{ op: "cleanup", recordId: "close", forget: true },
		{ ...context, callId: "forget" },
	);
	assert.equal(forgotten.outcome, "forgotten");
	assert.deepEqual(
		f.store.state.records.map((record) => record.callId),
		["create"],
	);
	assert.equal(f.transport.calls.filter((call) => call.method === "session.create").length, 1);
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.destroy"),
		false,
	);
	const fresh = fixture();
	await fresh.core.execute({ op: "native", kind: "api", method: "new.capability", args: {}, target }, context);
	assert.equal(fresh.store.state.records[0]?.phase, "confirmed");
	assert.equal(fresh.store.state.records[0]?.operation, "native:api");
});

test("default summary uses narrow metadata at the configured default byte budget", async () => {
	const f = fixture({ maxOutputBytes: 32768 });
	const metadata = {
		block_id: block,
		window_id: window,
		label: "project",
		creator_name: "com.superlogical.terminal",
		placement: "placed",
	};
	const handle = (method: string) => {
		if (method === "session.list_blocks") return reply({ blocks: [metadata] });
		if (method === "session.describe_block")
			return reply({
				block: metadata,
				api: { methods: { custom: { description: "x".repeat(60000) } }, events: { changed: {} } },
			});
		return undefined;
	};
	f.transport.handler = handle;
	const summary = await f.core.execute({ op: "inspect", view: "summary", target }, context);
	assert.equal(summary.ok, true);
	const data = summary.data as Record<string, unknown>;
	assert.deepEqual(data.description, { block: metadata });
	assert.equal(
		f.transport.calls.some((call) => call.method === "session.describe_block"),
		false,
	);
	assert.equal(JSON.stringify(summary).includes('"methods"'), false);
	const broad = fixture({ maxOutputBytes: 65536 });
	broad.transport.handler = handle;
	const explicit = await broad.core.execute(
		{
			op: "native",
			kind: "api",
			method: "session.describe_block",
			args: { session_id: session, block_id: block },
			target,
		},
		{ ...context, callId: "describe-explicit" },
	);
	assert.equal(explicit.ok, true);
	const native = explicit.data as { value: { api: { methods: { custom: { description: string } } } } };
	assert.equal(native.value.api.methods.custom.description.length, 60000);
});

test("unsupported retained metadata is refused before any owned closure", async () => {
	for (const location of ["state", "record", "server", "resource"] as const) {
		const f = fixture();
		await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
		const entry = f.store.state.records[0];
		assert.ok(entry);
		const resource = entry.resources[0];
		assert.ok(resource);
		Object.assign({ state: f.store.state, record: entry, server: entry.server, resource }[location], {
			unsupported: "x".repeat(200000),
		});
		const response = await f.core.execute({ op: "cleanup", recordId: "create" }, { ...context, callId: "close" });
		assert.equal(response.ok, false);
		assert.match(response.error ?? "", /unsupported fields/);
		assert.equal(response.effects.state, "none");
		assert.equal(
			f.transport.calls.some((call) => call.method === "block.close"),
			false,
		);
	}
});

test("canonical bounds encoded diagnostics without changing post-effect outcome or identity", async () => {
	const f = fixture({ maxOutputBytes: 32768 });
	f.transport.handler = (method) =>
		method === "new.capability" ? { ...reply({}), exitCode: 1, stderr: "\u0001".repeat(32768) } : undefined;
	const response = await f.core.execute({ op: "native", kind: "api", method: "new.capability", target }, context);
	assert.equal(response.ok, false);
	assert.equal(response.outcome, "cli_failure");
	assert.equal(response.effects.state, "unknown");
	assert.equal(response.effects.recordId, context.callId);
	assert.equal(response.target?.blockId, block);
	assert.equal(f.store.state.records[0]?.phase, "unknown");
	assert.ok(response.coverage.truncatedFields?.includes("error"));
	assert.ok(Buffer.byteLength(JSON.stringify(response.error)) <= 4096);
	assert.match(response.error ?? "", /\[truncated\]$/);
	assert.ok(Buffer.byteLength(JSON.stringify(response)) <= resultByteLimit(32768));
	assert.equal(f.transport.calls.filter((call) => call.method === "new.capability").length, 1);
});

function maximumIdentityEnvelope(): RexResult {
	const surrogate = "\ud800";
	const server = {
		endpoint: surrogate.repeat(4096),
		selection: surrogate.repeat(4096),
		hostId: surrogate.repeat(128),
		instanceId: surrogate.repeat(128),
	};
	const resources = Array.from({ length: 32 }, () => ({
		kind: "block" as const,
		sessionId: session,
		windowId: window,
		blockId: block,
	}));
	const state = validateOwnershipState({
		version: 1,
		records: Array.from({ length: 4 }, (_, index) => ({
			callId: `${index}${surrogate.repeat(1023)}`,
			ownerId: "owner",
			requestDigest: "a".repeat(64),
			server,
			operation: "create",
			phase: "unknown",
			resources,
			createdAt: "2026-11-02",
			updatedAt: "2026-11-02",
		})),
	});
	return {
		ok: true,
		outcome: "acknowledged",
		target: {
			server,
			source: "explicit",
			sessionId: session,
			windowId: window,
			blockId: block,
			clientId: "client:55555555-5555-4555-8555-555555555555",
		},
		data: { bulk: "x".repeat(200000) },
		error: "\u0001".repeat(32768),
		effects: {
			state: "confirmed",
			recordId: surrogate.repeat(1024),
			resources,
			note: `Outer CLI success only. No inner application outcome was established. ${"\u0001".repeat(2048)}`,
		},
		records: state.records.map((record) => ({
			recordId: record.callId,
			server: record.server,
			resources: record.resources,
		})),
		coverage: {
			bounded: true,
			pageOffset: 8,
			totalRecords: 256,
			returnedRecords: 4,
			omittedRecords: 252,
			nextOffset: 12,
			note: "😀".repeat(4096),
		},
	};
}

test("irreducible valid identity metadata fits the minimum budget with exact reference pagination", () => {
	const original = maximumIdentityEnvelope();
	for (const budget of [resultByteLimit(4096), resultByteLimit(32768)]) {
		const bounded = boundResult(original, budget);
		assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= budget);
		assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 97864);
		assert.equal(bounded.ok, original.ok);
		assert.equal(bounded.outcome, original.outcome);
		assert.deepEqual(bounded.target, original.target);
		assert.deepEqual(bounded.effects.resources, original.effects.resources);
		assert.equal(bounded.effects.recordId, original.effects.recordId);
		assert.equal(bounded.effects.state, original.effects.state);
		assert.ok(Buffer.byteLength(JSON.stringify(bounded.error)) <= 4096);
		assert.ok(Buffer.byteLength(JSON.stringify(bounded.effects.note)) <= 1024);
		assert.ok(Buffer.byteLength(JSON.stringify(bounded.coverage.note)) <= 1024);
		const emitted = bounded.records?.length ?? 0;
		assert.equal(bounded.coverage.emittedRecordRefs, emitted);
		assert.equal(bounded.coverage.omittedRecordRefs, 4 - emitted);
		assert.deepEqual(
			bounded.coverage.omittedRecordIds,
			original.records?.slice(emitted).map((record) => record.recordId),
		);
		assert.deepEqual(bounded.records, original.records?.slice(0, emitted));
		assert.equal(bounded.coverage.returnedRecords, 4);
		assert.equal(bounded.coverage.omittedRecords, 252);
		assert.equal(bounded.coverage.nextPageOffset, 12);
		assert.equal(bounded.coverage.nextOffset, 8 + emitted);
		assert.match(bounded.coverage.note ?? "", /recordId/);
		assert.match(bounded.coverage.note ?? "", /does not establish an inner application outcome/);
		assert.match(bounded.effects.note ?? "", /Outer CLI success only/);
		assert.equal(/\p{Cs}/u.test(bounded.coverage.note ?? ""), false);
		assert.deepEqual(boundResult(bounded, budget), bounded);
	}
});

test("repeated canonical reduction accumulates omitted identities without pagination skips", () => {
	const original = maximumIdentityEnvelope();
	const partial = boundResult(original, resultByteLimit(100000));
	assert.ok((partial.records?.length ?? 0) > 0);
	assert.ok((partial.coverage.omittedRecordRefs ?? 0) > 0);
	const smaller = boundResult({ ...partial, data: { bulk: "x".repeat(200000) } }, resultByteLimit(4096));
	assert.deepEqual(
		smaller.coverage.omittedRecordIds,
		original.records?.map((record) => record.recordId),
	);
	assert.equal(smaller.coverage.omittedRecordRefs, 4);
	assert.equal(smaller.coverage.emittedRecordRefs, 0);
	assert.equal(smaller.coverage.nextPageOffset, 12);
	assert.equal(smaller.coverage.nextOffset, 8);
	assert.equal(smaller.coverage.returnedRecords, 4);
	assert.equal(smaller.coverage.omittedRecords, 252);
	assert.ok(Buffer.byteLength(JSON.stringify(smaller)) <= resultByteLimit(4096));
	const lastPage = {
		...original,
		coverage: { ...original.coverage, totalRecords: 12, omittedRecords: 8, nextOffset: undefined },
	};
	const partialLast = boundResult(lastPage, resultByteLimit(100000));
	const smallerLast = boundResult(partialLast, resultByteLimit(4096));
	assert.equal(smallerLast.coverage.nextPageOffset, undefined);
	assert.equal(smallerLast.coverage.nextOffset, 8);
	assert.deepEqual(
		smallerLast.coverage.omittedRecordIds,
		original.records?.map((record) => record.recordId),
	);
});

test("reference omission preserves an earlier partial-observation continuation", () => {
	const original = maximumIdentityEnvelope();
	for (const [offset, observed] of [
		[8, 1],
		[0, 0],
	] as const) {
		const interrupted: RexResult = {
			...original,
			ok: false,
			outcome: "reconciliation_incomplete",
			target: undefined,
			effects: { state: "none" },
			coverage: {
				...original.coverage,
				pageOffset: offset,
				returnedRecords: observed,
				omittedRecords: 256 - observed,
				nextOffset: offset + observed,
			},
		};
		const reduced = boundResult(interrupted, resultByteLimit(100000));
		assert.ok((reduced.coverage.emittedRecordRefs ?? 0) > observed);
		assert.ok((reduced.coverage.omittedRecordRefs ?? 0) > 0);
		assert.equal(reduced.coverage.nextPageOffset, offset + observed);
		assert.equal(reduced.coverage.nextOffset, offset + observed);
		assert.equal(reduced.coverage.returnedRecords, observed);
		assert.equal(reduced.coverage.omittedRecords, 256 - observed);
		assert.equal(reduced.ok, false);
		assert.equal(reduced.effects.state, "none");
	}
});

test("unsupported irreducible metadata reports an explicit post-effect boundary instead of false no-effect output", () => {
	const invalid = maximumIdentityEnvelope();
	invalid.records = [];
	if (invalid.target) invalid.target.server.endpoint = "x".repeat(200000);
	assert.throws(
		() => boundResult(invalid, resultByteLimit(32768)),
		/Native effects may already exist: outcome=acknowledged; effectState=confirmed; recordId=/,
	);
});

test("owned lookup filters this owner's stored claims before pagination without CLI or writes", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const original = f.store.state.records[0];
	assert.ok(original);
	const phases = ["pending", "confirmed", "unknown", "closed", "released", "unknown"] as const;
	f.store.state.records = phases.map((phase, index) => ({
		...original,
		callId: `complete-record-identity-${index}`,
		phase,
	}));
	f.store.state.records.push({ ...original, callId: "foreign-record", ownerId: "foreign", phase: "unknown" });
	const before = structuredClone(f.store.state);
	f.transport.calls.length = 0;
	f.store.update = async () => {
		throw new Error("Owned lookup must not write.");
	};
	const first = await f.core.execute({ op: "owned", phase: "unknown", limit: 1 }, context);
	assert.equal(first.ok, true);
	assert.deepEqual(
		first.records?.map((record) => record.recordId),
		["complete-record-identity-2"],
	);
	assert.equal(first.coverage.totalRecords, 2);
	assert.equal(first.coverage.returnedRecords, 1);
	assert.equal(first.coverage.omittedRecords, 1);
	assert.equal(first.coverage.nextOffset, 1);
	assert.equal((first.data as { inheritedRecords: number }).inheritedRecords, 1);
	assert.match((first.data as { note: string }).note, /not current presence or cleanup permission/);
	const second = await f.core.execute({ op: "owned", phase: "unknown", offset: 1, limit: 1 }, context);
	assert.equal(second.ok, true);
	assert.deepEqual(
		second.records?.map((record) => record.recordId),
		["complete-record-identity-5"],
	);
	assert.equal(second.coverage.nextOffset, undefined);
	for (const phase of phases) {
		const response = await f.core.execute({ op: "owned", phase }, context);
		assert.equal(response.ok, true);
		assert.ok(
			(response.data as { records: Array<{ phase: string }> }).records.every((record) => record.phase === phase),
		);
	}
	const exact = await f.core.execute(
		{ op: "owned", recordId: "complete-record-identity-2", phase: "unknown" },
		context,
	);
	assert.equal(exact.ok, true);
	assert.equal(exact.coverage.totalRecords, 1);
	assert.equal(exact.records?.[0]?.resources[0]?.blockId, block);
	for (const selector of [
		{ recordId: "missing" },
		{ recordId: "foreign-record" },
		{ recordId: "complete-record-identity" },
		{ recordId: "complete-record-identity-2", phase: "closed" as const },
		{ phase: "unknown" as const, offset: 2 },
	]) {
		const empty = await f.core.execute({ op: "owned", ...selector }, context);
		assert.equal(empty.ok, true);
		assert.deepEqual(empty.records, []);
		assert.equal(empty.coverage.returnedRecords, 0);
		assert.equal(empty.coverage.nextOffset, undefined);
	}
	assert.deepEqual(f.transport.calls, []);
	assert.deepEqual(f.store.state, before);
});

async function phaseFixture() {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const original = f.store.state.records[0];
	assert.ok(original);
	const records: Array<[string, OwnershipRecord["phase"], ResourceRef[]]> = [
		["open-confirmed", "confirmed", original.resources],
		["finished-closed", "closed", original.resources],
		["finished-released", "released", []],
		["finished-input", "confirmed", []],
		["open-unknown", "unknown", []],
		["open-pending", "pending", []],
		["finished-cleanup", "closed", []],
	];
	f.store.state.records = records.map(([callId, phase, resources]) => ({ ...original, callId, phase, resources }));
	f.store.update = async () => {
		throw new Error("Selection and observation must not write ownership.");
	};
	f.transport.calls.length = 0;
	return f;
}

test("pages without recordId or phase select open claims; a phase or record ID also selects finished records", async () => {
	const f = await phaseFixture();
	const open = ["open-confirmed", "open-unknown", "open-pending"];
	for (const op of ["owned", "observe", "reconcile"] as const) {
		const page = await f.core.execute({ op }, context);
		assert.deepEqual(
			page.records?.map((record) => record.recordId),
			open,
			op,
		);
		assert.equal(page.coverage.totalRecords, 3, `${op} counts the selected set`);
		assert.equal(page.coverage.returnedRecords, 3);
		assert.equal(page.coverage.omittedRecords, 0);
		assert.equal(page.coverage.nextOffset, undefined);
	}
	const owned = await f.core.execute({ op: "owned" }, context);
	assert.match((owned.data as { note: string }).note, /open claims only; select a phase to list finished records/);
	const selections: Array<[Record<string, unknown>, string[]]> = [
		[{ phase: "closed" }, ["finished-closed", "finished-cleanup"]],
		[{ phase: "confirmed" }, ["open-confirmed", "finished-input"]],
		[{ phase: "released" }, ["finished-released"]],
		[{ recordId: "finished-input" }, ["finished-input"]],
		[{ recordId: "finished-closed", phase: "closed" }, ["finished-closed"]],
		[{ recordId: "finished-closed", phase: "confirmed" }, []],
	];
	for (const [selector, expected] of selections)
		for (const op of ["owned", "observe"] as const) {
			const page = await f.core.execute({ op, ...selector } as Parameters<typeof f.core.execute>[0], context);
			assert.deepEqual(
				page.records?.map((record) => record.recordId),
				expected,
				`${op} ${JSON.stringify(selector)}`,
			);
			assert.equal(page.coverage.totalRecords, expected.length);
		}
	const exact = await f.core.execute({ op: "reconcile", recordId: "finished-released" }, context);
	assert.deepEqual(
		exact.records?.map((record) => record.recordId),
		["finished-released"],
	);
	f.store.state.records = f.store.state.records.filter((record) => !open.includes(record.callId));
	for (const op of ["owned", "observe", "reconcile"] as const) {
		const empty = await f.core.execute({ op }, context);
		assert.equal(empty.ok, true, `${op} without open claims is an empty page, not an error`);
		assert.deepEqual(empty.records, []);
		assert.equal(empty.coverage.totalRecords, 0);
	}
});

test("observing a finished record without resources is complete; pending and unknown ones stay unresolved", async () => {
	const f = await phaseFixture();
	for (const recordId of ["finished-input", "finished-released", "finished-cleanup"]) {
		const response = await f.core.execute({ op: "observe", recordId }, context);
		assert.equal(response.ok, true, recordId);
		assert.equal(response.outcome, "observed");
		const [report] = (response.data as WorkReports).reports;
		assert.equal(report?.complete, true);
		assert.deepEqual(report?.observations, []);
		assert.equal(report?.error, undefined);
		assert.equal(
			(report as { note?: string } | undefined)?.note,
			"This finished record holds no owned resources to observe.",
		);
	}
	const finishedPage = await f.core.execute({ op: "observe", phase: "confirmed" }, context);
	assert.deepEqual(
		(finishedPage.data as WorkReports).reports.map((report) => [report.recordId, report.complete]),
		[
			["open-confirmed", true],
			["finished-input", true],
		],
	);
	assert.equal(finishedPage.outcome, "observed");
	for (const recordId of ["open-unknown", "open-pending"]) {
		const response = await f.core.execute({ op: "observe", recordId }, context);
		assert.equal(response.ok, false, recordId);
		assert.equal(response.outcome, "observation_incomplete");
		const [report] = (response.data as WorkReports).reports;
		assert.equal(report?.complete, false);
		assert.match(report?.error ?? "", /No acknowledged resource IDs/);
	}
});

function workProcess(index: number) {
	return index === 0 ? { child: { pid: 42 }, last_exit: null } : { last_exit: { exit_code: index === 2 ? 7 : 0 } };
}

type WorkReports = {
	reports: Array<{
		recordId: string;
		phase: string;
		observedAt: string;
		complete: boolean;
		error?: string;
		observations: Array<{
			resource: { blockId?: string };
			presence: string;
			childState: string;
			observedAt: string;
			process?: { child?: { pid: number }; last_exit: { exit_code: number } | null };
			processError?: string;
			status?: unknown;
			statusError?: string;
			capture?: { content: string };
			captureError?: string;
			error?: string;
		}>;
	}>;
};

async function workFixture(maxOutputBytes = 32768) {
	const f = fixture({ maxOutputBytes, maxWaitMs: 1000 });
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const original = f.store.state.records[0];
	assert.ok(original);
	const ids = Array.from({ length: 5 }, (_, index) => `block:33333333-3333-4333-8333-33333333333${index}`);
	f.store.state.records = ids.map((blockId, index) => ({
		...original,
		callId: `work-${index}`,
		resources: [{ kind: "block", sessionId: session, blockId }],
	}));
	f.transport.calls.length = 0;
	f.transport.handler = (method, data) => {
		if (method === "target.resolve" && (data.kinds as string[])[0] === "block") {
			const id = (data.queries as string[])[0];
			return reply({
				results: [
					{
						status: id === ids[3] ? "not_found" : "resolved",
						target: { kind: "block", block_id: id, session_id: session, window_id: window },
					},
				],
			});
		}
		const index = ids.indexOf(String(data.block_id));
		if (method === "com.superlogical.terminal.process") return reply(workProcess(index));
		if (method === "com.superlogical.terminal.program_status")
			return reply({ records: [{ state: "done", title: "not completion evidence" }] });
		if (method === "com.superlogical.terminal.format")
			return index === 4
				? { ...reply({}), outcome: "timeout", exitCode: null }
				: reply({ content: `work-${index}-tail`, total: 11, eof: true });
		return undefined;
	};
	f.store.update = async () => {
		throw new Error("Observation must not write ownership.");
	};
	return { ...f, ids };
}

test("owned observation distinguishes running, exited and absent work without changing claims", async () => {
	const f = await workFixture();
	const before = JSON.stringify(f.store.state);
	const response = await f.core.execute({ op: "observe" }, context);
	assert.equal(response.ok, true);
	assert.equal(response.outcome, "observed");
	assert.equal(response.effects.state, "none");
	assert.equal(response.coverage.totalRecords, 5);
	assert.equal(response.coverage.returnedRecords, 4);
	assert.equal(response.coverage.nextOffset, 4);
	const { reports } = response.data as WorkReports;
	assert.deepEqual(
		reports.map((report) => report.observations[0]?.childState),
		["running", "exited", "exited", "unavailable"],
	);
	assert.equal(reports[3]?.observations[0]?.presence, "absent");
	for (const [index, report] of reports.entries()) {
		assert.equal(report.recordId, `work-${index}`);
		assert.equal(report.phase, "confirmed");
		assert.ok(Number.isFinite(Date.parse(report.observedAt)));
		const observed = report.observations[0];
		assert.equal(observed?.resource.blockId, f.ids[index]);
		assert.ok(Number.isFinite(Date.parse(observed?.observedAt ?? "")));
		if (index === 3) continue;
		const selected = { ...target, block: f.ids[index] };
		const process = await f.core.execute({ op: "inspect", view: "process", target: selected }, context);
		const status = await f.core.execute({ op: "inspect", view: "status", target: selected }, context);
		const capture = await f.core.execute({ op: "inspect", view: "capture", target: selected }, context);
		assert.equal(JSON.stringify(observed?.process), JSON.stringify(process.data));
		assert.equal(JSON.stringify(observed?.status), JSON.stringify(status.data));
		assert.equal(JSON.stringify(observed?.capture), JSON.stringify(capture.data));
		if (index > 0) {
			const waited = await f.core.execute({ op: "wait", condition: "child_exit", target: selected }, context);
			assert.equal(waited.outcome, index === 1 ? "child_completed" : "child_failed");
			assert.equal(observed?.process?.last_exit?.exit_code, index === 1 ? 0 : 7);
		}
	}
	assert.equal(JSON.stringify(f.store.state), before);
	const allowed = new Set([
		"target.resolve",
		"com.superlogical.terminal.process",
		"com.superlogical.terminal.program_status",
		"com.superlogical.terminal.format",
	]);
	assert.ok(f.transport.calls.every((call) => (call.method ? allowed.has(call.method) : call.args.includes("whoami"))));
});

test("owned observation preserves partial evidence and unresolved stored phases", async () => {
	const f = await workFixture();
	const failedOutput = await f.core.execute({ op: "observe", recordId: "work-4" }, context);
	assert.equal(failedOutput.outcome, "observation_incomplete");
	const observed = (failedOutput.data as WorkReports).reports[0]?.observations[0];
	assert.equal(observed?.presence, "present");
	assert.equal(observed?.childState, "exited");
	assert.equal(observed?.process?.last_exit?.exit_code, 0);
	assert.ok(observed?.status);
	assert.match(observed?.captureError ?? "", /timeout/);
	const first = f.store.state.records[0];
	assert.ok(first);
	first.phase = "pending";
	first.resources = [];
	f.transport.calls.length = 0;
	const pending = await f.core.execute({ op: "observe", recordId: "work-0", phase: "pending" }, context);
	assert.equal(pending.ok, false);
	assert.equal((pending.data as WorkReports).reports[0]?.phase, "pending");
	assert.match((pending.data as WorkReports).reports[0]?.error ?? "", /No acknowledged resource IDs/);
	assert.equal(f.transport.calls.length, 0);
	for (const recordId of ["missing", "work", "foreign"]) {
		const empty = await f.core.execute({ op: "observe", recordId }, context);
		assert.equal(empty.ok, true);
		assert.equal(empty.coverage.returnedRecords, 0);
	}
});

test("unavailable and changed servers stay unknown without erasing other observations", async () => {
	for (const failure of ["unavailable", "changed"] as const) {
		const f = await workFixture();
		const first = f.store.state.records[0];
		assert.ok(first);
		first.server = { ...first.server, endpoint: "unix:///unavailable" };
		const run = f.transport.run.bind(f.transport);
		f.transport.run = (args, call) =>
			args.includes("unix:///unavailable")
				? Promise.resolve(
						failure === "unavailable"
							? { ...reply({}), outcome: "spawn_error", exitCode: null, error: "server unavailable" }
							: reply({ endpoint: "unix:///unavailable", host_id: "changed", instance_id: "new-instance" }),
					)
				: run(args, call);
		const response = await f.core.execute({ op: "observe", limit: 2 }, context);
		assert.equal(response.outcome, "observation_incomplete");
		const { reports } = response.data as WorkReports;
		assert.equal(reports[0]?.observations[0]?.presence, "unknown");
		assert.ok(reports[0]?.error);
		assert.equal(reports[1]?.observations[0]?.childState, "exited");
		assert.equal(reports[1]?.observations[0]?.capture?.content, "work-1-tail");
	}
});

test("observation bounds pages and shared field bytes with explicit per-field omissions", async () => {
	const f = await workFixture(4096);
	const handler = f.transport.handler;
	f.transport.handler = (method, data, call) =>
		method === "com.superlogical.terminal.program_status"
			? reply({ records: [{ msg: "x".repeat(5000) }] })
			: handler?.(method, data, call);
	const response = await f.core.execute({ op: "observe", limit: 2, maxBytes: 256 }, context);
	assert.equal(response.ok, false);
	assert.equal(response.coverage.truncated, true);
	assert.equal(response.coverage.returnedRecords, 2);
	assert.equal(response.coverage.nextOffset, 2);
	assert.ok(Buffer.byteLength(JSON.stringify(response)) <= resultByteLimit(4096));
	for (const report of (response.data as WorkReports).reports) {
		assert.ok(report.observations[0]?.process);
		assert.match(report.observations[0]?.statusError ?? "", /byte budget/);
		assert.ok(report.observations[0]?.capture?.content.endsWith("tail"));
	}
	let fieldBytes = 0;
	f.transport.handler = (method, data, call) => {
		if (method === "com.superlogical.terminal.program_status") return reply({ records: [] });
		if (method === "com.superlogical.terminal.format") {
			const max = Number((data.args as { max_bytes: number }).max_bytes);
			return reply({ content: `${"x".repeat(max - 8)}READY`, total: max - 3, eof: true });
		}
		return handler?.(method, data, call);
	};
	const shared = await f.core.execute({ op: "observe", limit: 4 }, context);
	for (const report of (shared.data as WorkReports).reports)
		for (const entry of report.observations) {
			for (const field of [entry.process, entry.status, entry.capture])
				if (field !== undefined) fieldBytes += Buffer.byteLength(JSON.stringify(field));
		}
	assert.ok(fieldBytes <= 4096);
	assert.ok((shared.data as WorkReports).reports[0]?.observations[0]?.capture?.content.endsWith("READY"));
	assert.equal((await f.core.execute({ op: "observe", limit: 5 }, context)).ok, false);
	assert.equal((await f.core.execute({ op: "observe", maxBytes: 255 }, context)).ok, false);
	const next = await f.core.execute({ op: "observe", offset: response.coverage.nextOffset, limit: 1 }, context);
	assert.equal(next.records?.[0]?.recordId, "work-2");
});

test("observation cancellation and one capped page deadline stop reads, not terminal work", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const stop of ["cancel", "deadline"] as const) {
		const f = await workFixture();
		const before = JSON.stringify(f.store.state);
		const handler = f.transport.handler;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let active = 0;
		let maximum = 0;
		f.transport.handler = (method, data, call) => {
			if (method !== "com.superlogical.terminal.process") return handler?.(method, data, call);
			active++;
			maximum = Math.max(maximum, active);
			entered();
			return new Promise((resolve) =>
				call.signal?.addEventListener(
					"abort",
					() => {
						active--;
						resolve({ ...reply({}), outcome: "cancelled", exitCode: null });
					},
					{ once: true },
				),
			);
		};
		const controller = new AbortController();
		const pending = f.core.execute({ op: "observe", timeoutMs: 300000 }, { ...context, signal: controller.signal });
		await started;
		assert.deepEqual(
			f.transport.calls.filter((call) => call.method).map((call) => call.method),
			["target.resolve", "com.superlogical.terminal.process"],
			"no other native read overlaps the blocked process read",
		);
		const count = f.transport.calls.length;
		if (stop === "cancel") controller.abort();
		else t.mock.timers.tick(1000);
		const response = await pending;
		assert.equal(response.outcome, stop === "cancel" ? "cancelled" : "timeout");
		assert.match(response.coverage.note ?? "", /configured 1000 ms cap/);
		assert.equal(response.coverage.note?.match(/The requested 300000 ms deadline/g)?.length, 1);
		assert.equal(maximum, 1);
		assert.equal(active, 0);
		assert.equal(f.transport.calls.length, count, "no later native read starts after interruption");
		assert.equal((response.data as WorkReports).reports.length, 4);
		assert.equal((response.data as WorkReports).reports[1]?.observations[0]?.presence, "unknown");
		assert.equal(JSON.stringify(f.store.state), before);
		assert.equal(
			f.transport.calls.some((call) => call.method === "block.close" || call.method?.endsWith(".write")),
			false,
		);
	}
});

test("owned filtered continuation uses filtered offsets after aggregate reference omission", async () => {
	const f = fixture({ maxOutputBytes: 4096 });
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const original = f.store.state.records[0];
	assert.ok(original);
	const envelope = maximumIdentityEnvelope();
	assert.ok(envelope.target);
	const server = envelope.target.server;
	f.store.state.records = [
		original,
		...Array.from({ length: 4 }, (_, index) => ({
			...original,
			callId: `unknown-${index}`,
			phase: "unknown" as const,
			server,
			resources: envelope.effects.resources ?? [],
		})),
	];
	const before = structuredClone(f.store.state);
	f.transport.calls.length = 0;
	const page = await f.core.execute({ op: "owned", phase: "unknown" }, context);
	assert.equal(page.ok, true);
	assert.equal(page.coverage.totalRecords, 4);
	assert.equal(page.coverage.returnedRecords, 4);
	assert.equal(page.coverage.dataOmitted, true);
	const emitted = page.records?.length ?? 0;
	assert.ok(emitted > 0 && emitted < 4);
	assert.equal(page.coverage.nextOffset, emitted);
	assert.deepEqual(
		page.coverage.omittedRecordIds,
		Array.from({ length: 4 - emitted }, (_, index) => `unknown-${index + emitted}`),
	);
	const next = await f.core.execute(
		{ op: "owned", phase: "unknown", offset: page.coverage.nextOffset, limit: 1 },
		context,
	);
	assert.equal(next.records?.[0]?.recordId, `unknown-${emitted}`);
	assert.deepEqual(f.transport.calls, []);
	assert.deepEqual(f.store.state, before);
});

test("catalogue discovery filters literal names before bounded pages and reads fresh installed order", async () => {
	const f = fixture();
	const longName = `session.${"complete-name.".repeat(20)}open`;
	let installed = [
		"z.method",
		"session.[literal]",
		longName,
		"Session.upper",
		...Array.from({ length: 58 }, (_, index) => `future.method.${index}`),
	];
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) => {
		if (!args.includes("list")) return run(args, call);
		assert.deepEqual(args.slice(-3), ["api", "list", "--quiet"]);
		return Promise.resolve({ ...reply(null), stdout: `${installed.join("\r\n")}\r\n` });
	};
	const before = structuredClone(f.store.state);
	const defaults = await f.core.execute({ op: "native", kind: "catalog" }, context);
	assert.equal(defaults.ok, true);
	assert.deepEqual((defaults.data as { methods: string[] }).methods, installed.slice(0, 50));
	assert.equal((defaults.data as { nextOffset: number }).nextOffset, 50);
	assert.equal(defaults.coverage.truncated, true);
	const first = await f.core.execute({ op: "native", kind: "catalog", query: "session.", limit: 1 }, context);
	assert.deepEqual((first.data as { methods: string[] }).methods, ["session.[literal]"]);
	assert.equal((first.data as { totalMethods: number }).totalMethods, installed.length);
	assert.equal((first.data as { matchedMethods: number }).matchedMethods, 2);
	assert.equal((first.data as { returnedMethods: number }).returnedMethods, 1);
	assert.equal((first.data as { omittedMethods: number }).omittedMethods, 1);
	assert.equal((first.data as { nextOffset: number }).nextOffset, 1);
	const second = await f.core.execute(
		{ op: "native", kind: "catalog", query: "session.", offset: 1, limit: 1 },
		context,
	);
	assert.deepEqual((second.data as { methods: string[] }).methods, [longName]);
	assert.equal((second.data as { nextOffset?: number }).nextOffset, undefined);
	assert.equal((second.data as { omittedMethods: number }).omittedMethods, 1);
	const literal = await f.core.execute({ op: "native", kind: "catalog", query: "[" }, context);
	assert.deepEqual((literal.data as { methods: string[] }).methods, ["session.[literal]"]);
	for (const selector of [{ query: "SESSION" }, { offset: 1048576 }]) {
		const empty = await f.core.execute({ op: "native", kind: "catalog", ...selector }, context);
		assert.equal(empty.ok, true);
		assert.deepEqual((empty.data as { methods: string[] }).methods, []);
		assert.equal((empty.data as { nextOffset?: number }).nextOffset, undefined);
	}
	const all = await f.core.execute({ op: "native", kind: "catalog", limit: 100 }, context);
	assert.deepEqual((all.data as { methods: string[] }).methods, installed);
	assert.equal(all.coverage.truncated, false);
	installed = ["session.newly-installed", "session.[literal]"];
	const fresh = await f.core.execute({ op: "native", kind: "catalog", query: "session.", limit: 1 }, context);
	assert.deepEqual((fresh.data as { methods: string[] }).methods, ["session.newly-installed"]);
	assert.deepEqual(f.store.state, before);
	assert.equal(fresh.effects.state, "none");
});

test("catalogue bounds and kind-specific fields are rejected without native effects", async () => {
	const f = fixture();
	for (const kind of ["describe", "api", "lua", "action"] as const) {
		for (const fields of [{ query: "method" }, { offset: 0 }, { limit: 1 }]) {
			const request = { op: "native" as const, kind, ...fields };
			assert.equal(validateRequest("rex_native", request).ok, false);
			const response = await f.core.execute(request, context);
			assert.equal(response.ok, false);
			assert.match(response.error ?? "", /only to native catalog/);
		}
	}
	assert.deepEqual(f.transport.calls, []);
	for (const fields of [
		{ query: "" },
		{ query: "x".repeat(257) },
		{ offset: -1 },
		{ offset: 1.5 },
		{ offset: 1048577 },
		{ limit: 0 },
		{ limit: 101 },
	]) {
		const request = { op: "native" as const, kind: "catalog" as const, ...fields };
		assert.equal(validateRequest("rex_native", request).ok, false);
		assert.equal((await f.core.execute(request, context)).ok, false);
	}
	assert.equal(
		validateRequest("rex_native", { op: "native", kind: "catalog", query: "[", offset: 0, limit: 100 }).ok,
		true,
	);
	assert.equal(f.store.state.records.length, 0);
});

test("text wait refreshes output when no event announces readiness", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	const caller = new AbortController();
	let captures = 0;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		captures++;
		entered();
		return reply({ content: captures >= 2 ? "service ready" : "starting", eof: true });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "text", text: "service ready", timeoutMs: 2000, target },
		{ ...context, signal: caller.signal },
	);
	t.after(async () => {
		caller.abort();
		await pending;
		f.core.dispose();
	});
	await initial;
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(captures, 1);
	t.mock.timers.tick(250);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(captures, 2, "the wait takes a fresh output snapshot without an event");
	const response = await pending;
	assert.equal(response.outcome, "condition_observed");
	assert.equal(response.ok, true);
});

for (const condition of ["text", "status"] as const)
	test(`${condition} waits ignore unrelated events without spending snapshots`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const f = fixture();
		const caller = new AbortController();
		let eventCall!: CliCall;
		let snapshots = 0;
		let ready = false;
		let entered!: () => void;
		const initial = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const run = f.transport.run.bind(f.transport);
		f.transport.run = (args, call) => {
			if (!args.includes("events")) return run(args, call);
			eventCall = call;
			return new Promise((resolve) =>
				call.signal?.addEventListener("abort", () => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }), {
					once: true,
				}),
			);
		};
		f.transport.handler = (method) => {
			if (!method.endsWith(condition === "text" ? ".format" : ".program_status")) return undefined;
			snapshots++;
			entered();
			return condition === "text"
				? reply({ content: ready ? "READY" : "starting", eof: true })
				: reply({ records: [{ id: "service", state: ready ? "done" : "working" }] });
		};
		const pending = f.core.execute(
			{
				op: "wait",
				condition,
				text: condition === "text" ? "READY" : undefined,
				state: condition === "status" ? "done" : undefined,
				timeoutMs: 15000,
				target,
			},
			{ ...context, signal: caller.signal },
		);
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		t.after(async () => {
			caller.abort();
			await pending;
			f.core.dispose();
		});
		await initial;
		await new Promise<void>((resolve) => setImmediate(resolve));
		const unrelated = [
			JSON.stringify({
				type: "session_event",
				payload: { session_id: session, event: { type: "client_connected", payload: { client_id: "client:probe" } } },
			}),
			JSON.stringify({
				type: "session_event",
				payload: {
					session_id: session,
					event: { type: "client_disconnected", payload: { client_id: "client:probe" } },
				},
			}),
			JSON.stringify({
				type: "session_event",
				payload: { session_id: session, event: { type: "session_view_changed", payload: { revision: 1 } } },
			}),
			terminalEvent("program_status_changed", "block:elsewhere"),
			terminalEvent("title_changed"),
			terminalEvent("progress_report"),
			"{}",
		];
		for (let index = 0; index < 30; index++) {
			eventCall.onLine?.(unrelated[index % unrelated.length]);
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		assert.equal(snapshots, 1);
		assert.equal(settled, false, "unrelated events do not end the wait before its deadline");
		ready = true;
		if (condition === "text") t.mock.timers.tick(250);
		else eventCall.onLine?.(terminalEvent("program_status_changed"));
		assert.equal((await pending).outcome, "condition_observed");
		assert.equal(snapshots, 2);
	});

test("text wait returns on a direct-child exit event without the refresh delay", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	const caller = new AbortController();
	let eventCall!: CliCall;
	let captures = 0;
	let ready = false;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) => {
		if (!args.includes("events")) return run(args, call);
		eventCall = call;
		return new Promise((resolve) =>
			call.signal?.addEventListener("abort", () => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }), {
				once: true,
			}),
		);
	};
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		captures++;
		entered();
		return reply({ content: ready ? "service ready" : "starting", eof: true });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "text", text: "service ready", timeoutMs: 2000, target },
		{ ...context, signal: caller.signal },
	);
	t.after(async () => {
		caller.abort();
		await pending;
		f.core.dispose();
	});
	await initial;
	await new Promise<void>((resolve) => setImmediate(resolve));
	ready = true;
	eventCall.onLine?.(terminalEvent("child_exited"));
	const response = await pending;
	assert.equal(response.outcome, "condition_observed");
	assert.equal(captures, 2, "the event triggers the next snapshot before a timer tick");
});

test("text wait timeout keeps refresh snapshots within the deadline and count cap", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	let captures = 0;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		captures++;
		entered();
		return reply({ content: "not ready", eof: true });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "text", text: "READY", timeoutMs: 1000, maxSnapshots: 6, target },
		context,
	);
	t.after(async () => {
		await pending;
		f.core.dispose();
	});
	await initial;
	await new Promise<void>((resolve) => setImmediate(resolve));
	for (const elapsed of [250, 250, 250, 150]) {
		t.mock.timers.tick(elapsed);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	const response = await pending;
	assert.equal(response.outcome, "not_observed");
	assert.equal((response.data as { ending?: string }).ending, "deadline");
	assert.ok(captures >= 2 && captures <= 6, `captured ${captures} bounded snapshots`);
	const settled = captures;
	t.mock.timers.tick(10000);
	assert.equal(captures, settled, "no refresh survives the completed wait");
});

test("text wait cancellation stops the event source and scheduled refresh", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	const caller = new AbortController();
	let captures = 0;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		captures++;
		entered();
		return reply({ content: "not ready", eof: true });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "text", text: "READY", timeoutMs: 2000, target },
		{ ...context, signal: caller.signal },
	);
	t.after(async () => {
		caller.abort();
		await pending;
		f.core.dispose();
	});
	await initial;
	await new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.tick(100);
	caller.abort();
	const response = await pending;
	assert.equal(response.outcome, "cancelled");
	t.mock.timers.tick(10000);
	assert.equal(captures, 1);
});

test("text wait doubles its first refresh intervals", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	const caller = new AbortController();
	let captures = 0;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		captures++;
		entered();
		return reply({ content: "not ready", eof: true });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "text", text: "READY", timeoutMs: 20000, target },
		{ ...context, signal: caller.signal },
	);
	t.after(async () => {
		caller.abort();
		await pending;
		f.core.dispose();
	});
	await initial;
	await new Promise<void>((resolve) => setImmediate(resolve));
	// Snapshots follow at 250 ms and 750 ms; the even spread of the rest caps the third interval below 1000 ms.
	for (const [elapsed, expected] of [
		[250, 2],
		[250, 2],
		[250, 3],
		[500, 3],
		[500, 4],
	] as const) {
		t.mock.timers.tick(elapsed);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(captures, expected);
	}
});

test("text wait schedules no refresh after its last allowed snapshot", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const mocked = globalThis.setTimeout;
	const delays: unknown[] = [];
	globalThis.setTimeout = ((action: () => void, delay?: number) => {
		delays.push(delay);
		return mocked(action, delay);
	}) as typeof setTimeout;
	t.after(() => {
		globalThis.setTimeout = mocked;
	});
	const f = fixture();
	const caller = new AbortController();
	let captures = 0;
	let afterLast = 0;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		captures++;
		if (captures === 2) afterLast = delays.length;
		entered();
		return reply({ content: "not ready", eof: true });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "text", text: "READY", timeoutMs: 20000, maxSnapshots: 2, target },
		{ ...context, signal: caller.signal },
	);
	let settled = false;
	void pending.then(() => {
		settled = true;
	});
	t.after(async () => {
		caller.abort();
		await pending;
		f.core.dispose();
	});
	await initial;
	await new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.tick(250);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(captures, 2);
	assert.deepEqual(delays.slice(afterLast), [], "the last allowed snapshot arms no refresh timer");
	assert.equal(settled, false, "the wait holds for an event, cancellation or the deadline");
	caller.abort();
	assert.equal((await pending).outcome, "cancelled");
});

function operationTime(total = 1000, caller?: AbortSignal) {
	let now = 0;
	const tasks = new Set<{ at: number; action: () => void }>();
	const clock: BudgetClock = {
		now: () => now,
		schedule(action, milliseconds) {
			const task = { at: now + milliseconds, action };
			tasks.add(task);
			return () => {
				tasks.delete(task);
			};
		},
	};
	const budget = createRexBudget(total, 300000, caller, clock);
	return {
		budget,
		clock,
		advance(milliseconds: number) {
			const end = now + milliseconds;
			for (;;) {
				const task = [...tasks].filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at)[0];
				if (!task) break;
				now = task.at;
				tasks.delete(task);
				task.action();
			}
			now = end;
		},
	};
}

for (const [total, eventAt] of [
	[1000, 850],
	[13500, 12000],
] as const) {
	for (const mode of ["event", "deadline", "source_error"] as const) {
		test(`event observation retains its ${total} ms operation allowance for ${mode}`, async () => {
			const f = fixture();
			const time = operationTime(total);
			let eventCall!: CliCall;
			let endEvent!: (result: CliResult) => void;
			let ready = false;
			let entered!: () => void;
			const initial = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const run = f.transport.run.bind(f.transport);
			f.transport.run = (args, call) => {
				if (!args.includes("events")) return run(args, call);
				eventCall = call;
				return new Promise((resolve) => {
					let done = false;
					const finish = (value: CliResult) => {
						if (done) return;
						done = true;
						cancel();
						call.signal?.removeEventListener("abort", abort);
						resolve(value);
					};
					const abort = () => finish({ ...reply({}), outcome: "cancelled", exitCode: null });
					const reserve = Math.min(1000, Math.max(1, Math.floor(call.timeoutMs / 10)));
					const cancel = time.clock.schedule(
						() => finish({ ...reply({}), outcome: "timeout", exitCode: null }),
						call.timeoutMs - reserve,
					);
					endEvent = finish;
					call.signal?.addEventListener("abort", abort, { once: true });
				});
			};
			f.transport.handler = (method) => {
				if (!method.endsWith(".format")) return undefined;
				entered();
				return reply({ content: ready ? "service ready" : "no marker", eof: true });
			};
			try {
				const pending = f.core.execute(
					{ op: "wait", condition: "text", text: "service ready", timeoutMs: total, target },
					{ ...context, budget: time.budget },
				);
				await initial;
				assert.equal(eventCall.timeoutMs, total);
				assert.equal(eventCall.finaliseSignal, time.budget.finaliseSignal);
				if (mode === "event") {
					time.advance(eventAt);
					ready = true;
					eventCall.onLine?.(terminalEvent("child_exited"));
				} else if (mode === "source_error") {
					time.advance(800);
					endEvent({ ...reply({}), exitCode: 2, stderr: "event source failed" });
				} else time.advance(time.budget.workEndsAt);
				const result = await pending;
				assert.equal(
					result.outcome,
					mode === "event" ? "condition_observed" : mode === "deadline" ? "not_observed" : "observation_failed",
				);
				assert.equal(resultChannels(result).isError, mode === "source_error");
				assert.ok(time.budget.elapsed() <= total);
				assert.ok(f.transport.calls.filter((call) => call.method?.endsWith(".format")).length <= 2);
			} finally {
				time.budget.dispose();
				f.core.dispose();
			}
		});
	}
}

test("a status deadline retains the exact block's last observed nonmatching status", async () => {
	const f = fixture();
	const time = operationTime(120000);
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const snapshot = { records: [{ id: "pi", state: "done" }] };
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".program_status")) return undefined;
		entered();
		return reply(snapshot);
	};
	try {
		const pending = f.core.execute(
			{ op: "wait", condition: "status", state: "idle", timeoutMs: 120000, target },
			{ ...context, budget: time.budget },
		);
		await initial;
		await new Promise<void>((resolve) => setImmediate(resolve));
		time.advance(time.budget.workEndsAt);
		const response = await pending;
		assert.equal(response.ok, false);
		assert.equal(response.outcome, "not_observed");
		assert.equal(response.error, undefined, "a budget ending carries no error");
		assert.equal(response.target?.blockId, block);
		const data = response.data as Record<string, unknown>;
		assert.deepEqual(data.snapshot, snapshot);
		assert.equal(data.condition, "status");
		assert.equal(data.ending, "deadline");
		assert.equal(data.snapshots, 1);
		assert.deepEqual(data.events, []);
		assert.equal(data.eventCount, 0);
		assert.equal(data.observer, "cancelled");
		assert.equal(
			data.meaning,
			"The condition was not observed within this wait's budget. Terminal work continues; this does not establish failure or exit. Inspect the target's current state, then wait again or act.",
		);
		assert.equal(response.coverage.deadline?.effectiveMs, 120000);
		assert.equal(resultChannels(response).isError, false);
	} finally {
		time.budget.dispose();
		f.core.dispose();
	}
});

/** An event source that stays open until the call stops it. */
function holdEvents(f: ReturnType<typeof fixture>, onCall?: (call: CliCall) => void): void {
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) => {
		if (!args.includes("events")) return run(args, call);
		onCall?.(call);
		return new Promise((resolve) =>
			call.signal?.addEventListener("abort", () => resolve({ ...reply({}), outcome: "cancelled", exitCode: null }), {
				once: true,
			}),
		);
	};
}

test("a wait that spends its snapshot limit without the condition is not_observed, not an error", async (t) => {
	const f = fixture();
	const caller = new AbortController();
	let eventCall!: CliCall;
	let snapshots = 0;
	holdEvents(f, (call) => {
		eventCall = call;
	});
	f.transport.handler = (method) => {
		if (!method.endsWith(".program_status")) return undefined;
		snapshots++;
		return reply({ records: [{ id: "build", state: "working" }] });
	};
	const pending = f.core.execute(
		{ op: "wait", condition: "status", state: "done", maxSnapshots: 2, timeoutMs: 15000, target },
		{ ...context, signal: caller.signal },
	);
	t.after(async () => {
		caller.abort();
		await pending;
		f.core.dispose();
	});
	const settle = async (count: number) => {
		while (snapshots < count) await new Promise<void>((resolve) => setImmediate(resolve));
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	await settle(1);
	eventCall.onLine?.(terminalEvent("program_status_changed"));
	await settle(2);
	eventCall.onLine?.(terminalEvent("program_status_changed"));
	const response = await pending;
	assert.equal(response.ok, false);
	assert.equal(response.outcome, "not_observed");
	assert.equal(response.error, undefined);
	const data = response.data as Record<string, unknown>;
	assert.equal(data.ending, "snapshot_limit");
	assert.equal(data.snapshots, 2);
	assert.equal(data.condition, "status");
	assert.equal(data.eventCount, 2);
	assert.match(String(data.meaning), /not observed within this wait's budget/);
	assert.equal(snapshots, 2);
	assert.equal(resultChannels(response).isError, false);
});

test("a snapshot read that runs out of the wait's remaining window ends the wait as not_observed", async () => {
	for (const [timeoutMs, expected] of [
		[1000, "not_observed"],
		[60000, "timeout"],
	] as const) {
		const f = fixture({ maxWaitMs: 60000 });
		holdEvents(f);
		f.transport.handler = (method) =>
			method.endsWith(".format")
				? { ...reply({}), outcome: "timeout", exitCode: null, stderr: "read stopped" }
				: undefined;
		try {
			const response = await f.core.execute(
				{ op: "wait", condition: "text", text: "ready", timeoutMs, target },
				context,
			);
			assert.equal(response.outcome, expected, `${timeoutMs} ms`);
			if (expected === "not_observed") {
				assert.equal((response.data as { ending?: string }).ending, "deadline");
				assert.equal((response.data as { snapshots?: number }).snapshots, 0);
				assert.equal(resultChannels(response).isError, false);
			} else {
				// A read that times out on its own allowance while the wait's window remains is a CLI failure.
				assert.match(response.error ?? "", /read stopped/);
				assert.equal(resultChannels(response).isError, true);
			}
		} finally {
			f.core.dispose();
		}
	}
});

test("caller cancellation during a snapshot read stays a cancelled error", async () => {
	const f = fixture();
	const caller = new AbortController();
	holdEvents(f);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		caller.abort();
		return { ...reply({}), outcome: "cancelled", exitCode: null };
	};
	const response = await f.core.execute(
		{ op: "wait", condition: "text", text: "ready", timeoutMs: 5000, target },
		{ ...context, signal: caller.signal },
	);
	assert.equal(response.outcome, "cancelled");
	assert.match(response.error ?? "", /cancelled before the condition was established/);
	assert.equal(resultChannels(response).isError, true);
	f.core.dispose();
});

test("early cancellation bounds a non-cooperative event process with the same final signal", async () => {
	const f = fixture();
	const caller = new AbortController();
	const time = operationTime(1000, caller.signal);
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.finaliseSignal?.addEventListener(
						"abort",
						() => resolve({ ...reply({}), outcome: "cancelled", signal: "SIGKILL" }),
						{ once: true },
					),
				)
			: run(args, call);
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		entered();
		return reply({ content: "no marker", eof: true });
	};
	try {
		const pending = f.core.execute(
			{ op: "wait", condition: "text", text: "ready", timeoutMs: 1000, target },
			{ ...context, budget: time.budget },
		);
		await initial;
		time.advance(200);
		caller.abort();
		assert.equal(time.budget.endsAt, 300);
		time.advance(100);
		const result = await pending;
		assert.equal(result.outcome, "cancelled");
		assert.equal(time.budget.elapsed(), 300);
	} finally {
		time.budget.dispose();
	}
});

test("escaped Unicode capture continuation cannot match after the shared work cutoff", async () => {
	const f = fixture();
	const time = operationTime();
	let blobs = 0;
	const output = Buffer.from(`${"\\".repeat(20000)}😀ready`);
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) =>
		args.includes("events")
			? new Promise((resolve) =>
					call.signal?.addEventListener("abort", () => resolve({ ...reply({}), outcome: "cancelled" }), { once: true }),
				)
			: run(args, call);
	f.transport.handler = (method, data) => {
		if (method.endsWith(".format")) return reply({ id: 1, total: output.length, content: "old output", eof: false });
		if (method.endsWith(".blob_read")) {
			const args = data.args as { offset: number; max_bytes: number };
			const suffix = output.subarray(args.offset).toString("utf8");
			const eof = Buffer.byteLength(JSON.stringify(suffix)) - 2 <= args.max_bytes;
			blobs++;
			time.advance(900);
			return reply({ id: 1, total: output.length, data: eof ? suffix : "", eof });
		}
		return undefined;
	};
	try {
		const result = await f.core.execute(
			{ op: "wait", condition: "text", text: "ready", timeoutMs: 1000, target },
			{ ...context, budget: time.budget },
		);
		assert.equal(result.outcome, "not_observed", "a capture that the budget interrupts ends the wait with its data");
		assert.equal((result.data as { ending?: string }).ending, "deadline");
		assert.equal((result.data as { snapshots?: number }).snapshots, 0, "the interrupted capture is not evaluated");
		assert.equal((result.data as { snapshot?: unknown }).snapshot, undefined);
		assert.equal(blobs, 1);
		assert.equal(time.budget.elapsed(), 900);
	} finally {
		time.budget.dispose();
		f.core.dispose();
	}
});

test("native child wait leaves response room and a stopped tail preserves exit evidence", async () => {
	const f = fixture();
	const time = operationTime();
	let processes = 0;
	let waitAllowance = 0;
	const run = f.transport.run.bind(f.transport);
	f.transport.run = async (args, call) => {
		if (args.includes("whoami")) time.advance(200);
		if (args.includes("wait")) {
			assert.ok(!args.includes("--for"), "only the transport owns the observer deadline");
			waitAllowance = call.timeoutMs;
			return reply({});
		}
		return run(args, call);
	};
	f.transport.handler = (method) => {
		if (method.endsWith(".process")) return reply({ last_exit: ++processes === 1 ? null : { exit_code: 0 } });
		if (method.endsWith(".format")) {
			time.advance(700);
			return reply({ content: "tail", eof: true });
		}
		return undefined;
	};
	try {
		const result = await f.core.execute(
			{ op: "wait", condition: "child_exit", timeoutMs: 1000, target },
			{ ...context, budget: time.budget },
		);
		assert.ok(waitAllowance > 0 && waitAllowance < 700, "leave time for the process read after the observer");
		assert.equal(result.outcome, "child_completed");
		assert.match(JSON.stringify(result.data), /captureError.*timeout/);
	} finally {
		time.budget.dispose();
		f.core.dispose();
	}
});

test("native child exit reports survive the block closing before reconciliation", async () => {
	for (const code of [0, 7]) {
		const f = fixture();
		let processes = 0;
		const run = f.transport.run.bind(f.transport);
		f.transport.run = (args, call) =>
			args.includes("wait") ? Promise.resolve({ ...reply({ exit_code: code }), exitCode: code }) : run(args, call);
		f.transport.handler = (method) => {
			if (method.endsWith(".process") && ++processes === 1) return reply({ last_exit: null });
			if (method.endsWith(".process") || method.endsWith(".format")) {
				return { ...reply({}), exitCode: 1, stderr: "block not found" };
			}
			return undefined;
		};
		try {
			const result = await f.core.execute({ op: "wait", condition: "child_exit", target }, context);
			assert.equal(result.outcome, code === 0 ? "child_completed" : "child_failed");
			const data = result.data as { process: { last_exit: { exit_code: number } }; captureError?: string };
			assert.equal(data.process.last_exit.exit_code, code);
			assert.match(data.captureError ?? "", /block not found/);
			assert.equal(resultChannels(result).isError, code !== 0);
		} finally {
			f.core.dispose();
		}
	}
});

test("cancelled effect settlement leaves one exact pending claim without a retry", async () => {
	const f = fixture();
	const caller = new AbortController();
	const update = f.store.update.bind(f.store);
	const phases: string[] = [];
	f.store.update = async (owner, change, phase) => {
		phases.push(phase);
		if (phase === "finalise") throw new Error("settlement unavailable");
		return update(owner, change, phase);
	};
	f.transport.handler = (method) => {
		if (method !== "session.create") return undefined;
		caller.abort();
		return reply({ session_id: session });
	};
	const result = await f.core.execute(
		{ op: "create", kind: "session", label: "work" },
		{ ...context, signal: caller.signal },
	);
	assert.equal(result.outcome, "cancelled");
	assert.equal(result.effects.state, "unknown");
	assert.equal(result.effects.recordId, context.callId);
	assert.equal(f.store.state.records[0]?.phase, "pending");
	assert.deepEqual(phases, ["work", "finalise"]);
	assert.equal(f.transport.calls.filter((call) => call.method === "session.create").length, 1);
});

test("cleanup interruption retains the completed close and all uncertain resource IDs", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const record = f.store.state.records[0];
	assert.ok(record);
	record.resources = [
		block,
		"block:44444444-4444-4444-8444-444444444444",
		"block:55555555-5555-4555-8555-555555555555",
	].map((blockId) => ({ kind: "block", sessionId: session, blockId }));
	const caller = new AbortController();
	let closes = 0;
	f.transport.handler = (method, data) => {
		if (method === "target.resolve")
			return reply({
				results: [
					{
						status: "resolved",
						target: { kind: "block", session_id: session, block_id: (data.queries as string[])[0] },
					},
				],
			});
		if (method === "block.close") {
			if (++closes === 2) caller.abort();
			return reply({});
		}
		return undefined;
	};
	const result = await f.core.execute(
		{ op: "cleanup", recordId: context.callId },
		{ ...context, callId: "close-partial", signal: caller.signal },
	);
	assert.equal(result.outcome, "cancelled");
	assert.equal(result.effects.state, "unknown");
	assert.equal(result.effects.recordId, "close-partial");
	assert.equal(closes, 2);
	assert.equal((result.data as { closed: unknown[] }).closed.length, 1);
	assert.deepEqual(result.effects.resources, record.resources);
	assert.equal(f.store.state.records.find((entry) => entry.callId === context.callId)?.phase, "unknown");
});

test("an admitted atomic settlement finishes and reports its deadline overrun", async () => {
	const f = fixture();
	const time = operationTime();
	const update = f.store.update.bind(f.store);
	f.store.update = async (owner, change, phase) => {
		const result = await update(owner, change, phase);
		if (phase === "finalise") time.advance(1200);
		return result;
	};
	try {
		const result = await f.core.execute(
			{ op: "create", kind: "session", label: "work", timeoutMs: 1000 },
			{ ...context, budget: time.budget },
		);
		assert.equal(result.outcome, "created");
		assert.equal(result.effects.state, "confirmed");
		assert.equal(result.coverage.deadline?.elapsedMs, 1200);
		assert.equal(result.coverage.deadline?.overrunMs, 200);
		assert.equal(f.store.state.records[0]?.phase, "confirmed");
	} finally {
		time.budget.dispose();
	}
});

test("an earlier event output limit survives teardown after the work cutoff", async () => {
	const f = fixture();
	const time = operationTime();
	let causeAt = -1;
	let entered!: () => void;
	const initial = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const run = f.transport.run.bind(f.transport);
	f.transport.run = (args, call) => {
		if (!args.includes("events")) return run(args, call);
		return new Promise((resolve) => {
			time.clock.schedule(() => {
				causeAt = time.budget.elapsed();
			}, 800);
			time.clock.schedule(
				() => resolve({ ...reply({}), outcome: "output_limit", truncated: true, exitCode: null }),
				950,
			);
		});
	};
	f.transport.handler = (method) => {
		if (!method.endsWith(".format")) return undefined;
		entered();
		return reply({ content: "no marker", eof: true });
	};
	try {
		const pending = f.core.execute(
			{ op: "wait", condition: "text", text: "ready", timeoutMs: 1000, target },
			{ ...context, budget: time.budget },
		);
		await initial;
		time.advance(950);
		const result = await pending;
		assert.equal(causeAt, 800);
		assert.equal(result.outcome, "observation_failed");
		assert.equal((result.data as { cause: CliResult }).cause.outcome, "output_limit");
		assert.equal(time.budget.elapsed(), 950);
	} finally {
		time.budget.dispose();
	}
});

test("cleanup intent cancellation requests no close and no finalisation admission", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const caller = new AbortController();
	const update = f.store.update.bind(f.store);
	const phases: string[] = [];
	f.store.update = async (owner, change, phase) => {
		phases.push(phase);
		const state = await update(owner, change, phase);
		if (phase === "work") caller.abort();
		return state;
	};
	const result = await f.core.execute(
		{ op: "cleanup", recordId: context.callId },
		{ ...context, callId: "close-not-dispatched", signal: caller.signal },
	);
	assert.equal(result.outcome, "cancelled");
	assert.equal(result.effects.state, "none");
	assert.equal(result.effects.recordId, "close-not-dispatched");
	assert.deepEqual(phases, ["work"]);
	assert.equal(
		f.transport.calls.some((call) => call.method === "block.close"),
		false,
	);
	assert.equal(f.store.state.records.find((record) => record.callId === "close-not-dispatched")?.phase, "pending");
});

test("a rejected cleanup settlement retains uncertainty without another write", async () => {
	const f = fixture();
	await f.core.execute({ op: "create", kind: "session", label: "work" }, context);
	const update = f.store.update.bind(f.store);
	const phases: string[] = [];
	f.store.update = async (owner, change, phase) => {
		phases.push(phase);
		if (phase === "finalise") throw new Error("settlement unavailable");
		return update(owner, change, phase);
	};
	const result = await f.core.execute(
		{ op: "cleanup", recordId: context.callId },
		{ ...context, callId: "close-unsettled" },
	);
	assert.equal(result.outcome, "cleanup_unknown");
	assert.equal(result.effects.state, "unknown");
	assert.equal(result.effects.recordId, "close-unsettled");
	assert.deepEqual(phases, ["work", "finalise"]);
	assert.equal(f.store.state.records.find((record) => record.callId === "close-unsettled")?.phase, "pending");
	assert.equal(f.store.state.records.find((record) => record.callId === context.callId)?.phase, "unknown");
});

test("catalogue command and output-limit errors never become empty successful matches", async () => {
	for (const failure of [
		{ ...reply(null), exitCode: 2, stdout: "partial.method\n", stderr: "catalogue unavailable" },
		{ ...reply(null), outcome: "output_limit" as const, exitCode: null, truncated: true, stdout: "partial.method\n" },
		{ ...reply(null), truncated: true, stdout: "partial.method\n" },
	]) {
		const f = fixture();
		const run = f.transport.run.bind(f.transport);
		f.transport.run = (args, call) => (args.includes("list") ? Promise.resolve(failure) : run(args, call));
		const response = await f.core.execute({ op: "native", kind: "catalog", query: "missing" }, context);
		assert.equal(response.ok, false);
		assert.equal(response.outcome, failure.truncated ? "output_limit" : "cli_failure");
		assert.equal(response.effects.state, "none");
		assert.equal((response.data as { methods?: unknown }).methods, undefined);
		assert.equal(f.store.state.records.length, 0);
	}
});

test("native Lua and action calls may run until their own allowance; other CLI requests keep the connection limit", async () => {
	for (const request of [
		{ op: "native" as const, kind: "lua" as const, code: "return rex.ui ~= nil", timeoutMs: 90000 },
		{ op: "native" as const, kind: "action" as const, action: "dev_layout", timeoutMs: 90000 },
	]) {
		const f = fixture({ maxWaitMs: 300000 });
		const result = await f.core.execute(request, { ...context, callId: `native-${request.kind}` });
		assert.equal(result.ok, true, JSON.stringify(result));
		const run = f.transport.calls.find((call) => call.args.includes("do"));
		assert.ok(run);
		const seconds = Number(/^--timeout=(\d+)s$/.exec(run.args.find((arg) => arg.startsWith("--timeout=")) ?? "")?.[1]);
		assert.ok(
			seconds >= 85 && seconds <= 90,
			`rex do waits for the call's allowance, not the 10 s connection limit: ${seconds}`,
		);
		assert.ok(
			f.transport.calls
				.filter((call) => !call.args.includes("do"))
				.every((call) => call.args.includes("--timeout=10s")),
		);
	}
});
