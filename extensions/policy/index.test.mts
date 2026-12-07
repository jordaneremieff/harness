import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, mock, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PACKAGE_CATALOG } from "./catalog.ts";
import registerPolicy from "./index.ts";
import { namedDataRevision, RULES_FILE, type RuleEvent, RuleRegistry, validateRuleEvent } from "./local-rules.ts";
import { fileURLToPath } from "node:url";
import type { Frame } from "./frame.ts";
import { packageRowRevision } from "./rule.ts";
import { PolicyProposeParams } from "./tools.ts";

/** The policy entrypoint; the command and shortcut open its ordinary view. */
const POLICY_ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A small synchronous event bus, as Pi's extension bus delivers publications and frame requests. */
function eventBus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(name: string, handler: (data: unknown) => void) {
			const set = handlers.get(name) ?? new Set();
			set.add(handler);
			handlers.set(name, set);
			return () => set.delete(handler);
		},
		emit(name: string, data: unknown) {
			for (const handler of [...(handlers.get(name) ?? [])]) handler(data);
		},
	};
}

interface RegisteredTool {
	name: string;
	exposure?: string;
	parameters: unknown;
	execute(toolCallId: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<unknown>;
}

class FakePi {
	readonly events = eventBus();
	getCommands() {
		return [...this.commands.keys()].map((name) => ({
			name,
			source: "extension",
			sourceInfo: { path: POLICY_ENTRY, source: "local", scope: "user", origin: "top-level" },
		}));
	}
	readonly handlers = new Map<string, Array<(event: never, ctx: never) => unknown>>();
	readonly commands = new Map<
		string,
		{ handler: (args: string, ctx: never) => Promise<void>; getArgumentCompletions?: (prefix: string) => unknown }
	>();
	readonly shortcuts = new Map<string, Parameters<ExtensionAPI["registerShortcut"]>[1]>();
	readonly tools = new Map<string, RegisteredTool>();
	readonly flags = new Map<string, unknown>();
	readonly entries: Array<{ customType: string; data: unknown }> = [];

	registerFlag(): void {}
	getFlag(name: string): unknown {
		return this.flags.get(name);
	}
	registerTool(tool: RegisteredTool): void {
		this.tools.set(tool.name, tool);
	}
	getAllTools() {
		return [
			{
				name: "bash",
				parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			},
			{
				name: "read",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			},
			...[...this.tools.values()].map((tool) => ({ name: tool.name, parameters: tool.parameters })),
		];
	}
	getActiveTools(): string[] {
		return this.getAllTools().map((tool) => tool.name);
	}
	appendEntry(customType: string, data: unknown): void {
		this.entries.push({ customType, data });
	}
	registerCommand(
		name: string,
		command: {
			handler: (args: string, ctx: never) => Promise<void>;
			getArgumentCompletions?: (prefix: string) => unknown;
		},
	): void {
		this.commands.set(name, command);
	}
	registerShortcut(key: string, shortcut: Parameters<ExtensionAPI["registerShortcut"]>[1]): void {
		this.shortcuts.set(key, shortcut);
	}
	shortcut() {
		const shortcut = this.shortcuts.get("ctrl+alt+p");
		assert.ok(shortcut, "policy shortcut registered");
		return shortcut;
	}
	command() {
		const command = this.commands.get("policy");
		assert.ok(command, "policy command registered");
		return command;
	}
	tool(name: string): RegisteredTool {
		const tool = this.tools.get(name);
		assert.ok(tool, name);
		return tool;
	}
	completions() {
		const complete = this.command().getArgumentCompletions;
		assert.ok(complete, "policy command completions registered");
		return complete;
	}
	on(name: string, handler: (event: never, ctx: never) => unknown): void {
		const entries = this.handlers.get(name) ?? [];
		entries.push(handler);
		this.handlers.set(name, entries);
	}
	async emit(name: string, event: unknown, ctx?: unknown): Promise<unknown> {
		let result: unknown;
		for (const handler of this.handlers.get(name) ?? []) {
			const next = await handler(event as never, ctx as never);
			if (next !== undefined) result = next;
		}
		return result;
	}
}

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
};

function context(notifications: Array<{ message: string; type?: string }>, overrides: Record<string, unknown> = {}) {
	return {
		mode: "tui",
		hasUI: true,
		cwd: "/work/project",
		model: { provider: "openai-codex", id: "gpt-5.6-sol" },
		thinkingLevel: "high",
		sessionManager: { getSessionId: () => "session-1" },
		getSystemPrompt: () => "<project_context>loaded</project_context>",
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
			async custom<T>(
				factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: T) => void) => unknown,
			): Promise<T> {
				return new Promise<T>((resolve) => {
					const component = factory(
						{ terminal: { rows: 40 }, requestRender() {} },
						theme,
						{ getKeys: () => [] },
						resolve,
					) as {
						handleInput(data: string): void;
					};
					component.handleInput("\u001b");
				});
			},
			async select(): Promise<undefined> {
				return undefined;
			},
			async confirm(): Promise<boolean> {
				return false;
			},
			async input(): Promise<undefined> {
				return undefined;
			},
		},
		...overrides,
	};
}

async function setup(mode = "observe") {
	const dir = join(await mkdtemp(join(tmpdir(), "policy-index-")), "policy");
	const previous = process.env.PI_POLICY_DIR;
	process.env.PI_POLICY_DIR = dir;
	const pi = new FakePi();
	pi.flags.set("policy-mode", mode);
	registerPolicy(pi as never);
	if (previous === undefined) delete process.env.PI_POLICY_DIR;
	else process.env.PI_POLICY_DIR = previous;
	const notifications: Array<{ message: string; type?: string }> = [];
	return { dir, pi, notifications, ctx: context(notifications) };
}

async function storedEvents(dir: string): Promise<RuleEvent[]> {
	return (await readFile(join(dir, RULES_FILE), "utf8"))
		.trim()
		.split("\n")
		.map((line) => validateRuleEvent(JSON.parse(line)));
}

async function telemetry(dir: string): Promise<Array<Record<string, unknown>>> {
	const segments = join(dir, "telemetry");
	const files = (await readdir(segments).catch(() => [] as string[]))
		.filter((name) => /^\d{4}-\d{2}-\d{2}\.\d{6}\.jsonl$/.test(name))
		.sort();
	const records: Array<Record<string, unknown>> = [];
	for (const file of files) {
		for (const line of (await readFile(join(segments, file), "utf8")).trim().split("\n")) {
			if (line) records.push(JSON.parse(line) as Record<string, unknown>);
		}
	}
	return records;
}

async function callTool(tool: RegisteredTool, params: unknown, ctx: unknown): Promise<Record<string, unknown>> {
	return (await tool.execute("tool-id", params, undefined, () => {}, ctx)) as Record<string, unknown>;
}

/** Open the policy frame once through `open`, run the script against it, then close it with its Close control. */
async function steerCatRule(pi: Awaited<ReturnType<typeof setup>>["pi"], ctx: unknown, reason: string) {
	const id = "routing.cat-read";
	const control = pi.tool("policy_control");
	const current = await callTool(control, { operation: "inspect", id }, ctx);
	await callTool(
		control,
		{
			operation: "effect",
			id,
			revision: (current.details as { revision: string }).revision,
			effect: "steer",
			reason,
			authorization: "The operator chose the steer effect for this rule.",
		},
		ctx,
	);
}

async function driveFrame(
	ctx: { ui: Record<string, unknown> },
	open: () => unknown,
	script: (frame: Frame) => Promise<void>,
): Promise<void> {
	ctx.ui.custom = async <T,>(
		factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: T) => void) => unknown,
		options?: Parameters<ExtensionContext["ui"]["custom"]>[1],
	): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			assert.equal(options?.blocked, undefined, "browsing and reports do not advertise a blocked session");
			const frame = factory(
				{ terminal: { rows: 40, columns: 120 }, requestRender() {} },
				theme,
				{ getKeys: () => [] },
				resolve,
			) as Frame;
			script(frame).then(
				() => frame.close(),
				(error: unknown) => {
					// Reject first: closing resolves the custom view, and a settled promise ignores a later rejection.
					reject(error);
					frame.close();
				},
			);
		});
	await open();
}

const frameText = (frame: Frame) => frame.render(120).join("\n");

async function until(frame: Frame, pattern: RegExp): Promise<string> {
	for (let attempt = 0; attempt < 400; attempt++) {
		const text = frameText(frame);
		if (pattern.test(text)) return text;
		await turn();
	}
	throw new Error(`the view never showed ${pattern}\n${frameText(frame)}`);
}

/** Run one labelled action of the view the operator reads, as its control would. */
function filterTo(frame: Frame, text: string): void {
	frame.handleInput("/");
	for (const character of text) frame.handleInput(character);
	frame.handleInput("\r");
}

function scopeRight(frame: Frame, steps: number): void {
	frame.handleInput("\u001b[Z");
	for (let step = 0; step < steps; step++) frame.handleInput("\u001b[C");
	frame.handleInput("\r");
}

/** Page through a complete artifact review until it reports every line read. */
describe("registration and lazy catalog use", () => {
	for (const [state, bytes, expected] of [
		["healthy", undefined, /No rule or pending proposal/],
		["degraded", "invalid\n", /registry health: degraded=true/],
		["incomplete", "{", /append in flight/],
	] as const) {
		it(`reports ${state} authority instead of false command lookup absence`, async () => {
			const { dir, pi, notifications, ctx } = await setup();
			await pi.command().handler("show missing.rule", ctx as never);
			if (bytes) await writeFile(join(dir, RULES_FILE), bytes, { mode: 0o600 });
			notifications.length = 0;
			await pi.command().handler("show missing.rule", ctx as never);
			const message = notifications.at(-1)?.message ?? "";
			assert.match(message, expected);
			if (state !== "healthy") assert.doesNotMatch(message, /No rule or pending proposal/);
		});
	}

	it("registers only the unified tools and performs no rule-store I/O at session startup", async () => {
		const { dir, pi, ctx } = await setup();
		assert.deepEqual([...pi.tools.keys()].sort(), [
			"policy_approve",
			"policy_control",
			"policy_propose",
			"policy_rules",
		]);
		for (const tool of pi.tools.values())
			assert.equal(tool.exposure, "deferred", `${tool.name} is discovered on demand`);
		assert.deepEqual([...pi.commands.keys()], ["policy"]);
		assert.equal(pi.handlers.has("user_bash"), false, "Operator shell commands remain outside model-tool policy");
		await pi.emit("session_start", { type: "session_start" }, ctx);
		await assert.rejects(stat(dir), /ENOENT/);
	});

	it("uses closed flat proposal fields without approval or state controls", () => {
		const schema = JSON.parse(JSON.stringify(PolicyProposeParams));
		assert.equal(schema.additionalProperties, false);
		assert.deepEqual(schema.properties.operation.enum, ["add", "replace", "retire", "disable"]);
		const propertyNames = new Set(Object.keys(schema.properties));
		for (const forbidden of ["approve", "reject", "decision", "state", "effect", "enable"]) {
			assert.equal(propertyNames.has(forbidden), false, `${forbidden} must not be exposed`);
		}
	});

	it("returns draft check case names as valid terminal-safe JSON", async () => {
		const { pi, ctx } = await setup();
		const name = "sample\u007f\u0085case";
		const result = await callTool(
			pi.tool("policy_rules"),
			{
				view: "check",
				draft: {
					operation: "add",
					id: "sample-check",
					purpose: "Check input.",
					authority: "exact",
					reason: "Inspect a sample.",
					note: "Sample.",
					match: { command: "printf" },
				},
				cases: [{ name, steps: [{ kind: "call", at: 0, turn: 1, tool: "bash", input: { command: "printf sample" } }] }],
			},
			ctx,
		);
		const text = (result.content as Array<{ text: string }>)[0].text;
		assert.equal(JSON.parse(text).cases[0].name, name);
	});

	it("seeds the absent registry with the complete starter catalog on first use", async () => {
		const { dir, pi, ctx } = await setup();
		await callTool(pi.tool("policy_rules"), {}, ctx);
		const events = await storedEvents(dir);
		assert.equal(events.length, 1);
		assert.equal(events[0].kind, "catalog");
		if (events[0].kind === "catalog") {
			assert.deepEqual(
				events[0].rows,
				[...PACKAGE_CATALOG].sort((a, b) => a.id.localeCompare(b.id)),
			);
		}
	});

	for (const mode of ["annotate", "observe"] as const) {
		it(`updates one bundled guide by exact import without changing ${mode} mode`, async (t) => {
			const { dir, pi, ctx } = await setup(mode);
			t.after(async () => {
				await pi.emit("session_shutdown", {}, ctx);
				await rm(dirname(dir), { recursive: true, force: true });
			});
			const rules = pi.tool("policy_rules");
			const control = pi.tool("policy_control");
			const report = async () => (await callTool(control, { operation: "mode" }, ctx)).details as { mode: string };
			assert.equal((await report()).mode, mode);
			await assert.rejects(stat(dir), /ENOENT/);

			const id = "routing.cat-read";
			const bundled = PACKAGE_CATALOG.find((row) => row.id === id);
			const denial = PACKAGE_CATALOG.find((row) => row.id === "form.find-discovery");
			assert.ok(bundled && denial);
			const { revision: bundledRevision, ...definition } = bundled;
			const older = { ...definition, note: "Use the stored reader note." };
			const registry = new RuleRegistry(dir, { catalog: [{ ...older, revision: packageRowRevision(older) }, denial] });
			await registry.snapshot();
			const before = await readFile(registry.path, "utf8");
			const lookup = await callTool(rules, { view: "catalog", id }, ctx);
			const [{ text }] = lookup.content as Array<{ text: string }>;
			assert.equal(JSON.parse(text).row.revision, bundledRevision);

			const startCtx = {
				...ctx,
				sessionManager: { ...ctx.sessionManager, buildSessionProjection: () => ({ messages: [] }) },
			};
			const note = async () => {
				const event = (await pi.emit("before_agent_start", {}, startCtx)) as
					| { message: { content: string } }
					| undefined;
				return event?.message.content;
			};
			const earlier = await note();
			if (mode === "annotate") assert.ok(earlier?.includes(older.note));
			else assert.equal(earlier, undefined);
			const preview = await callTool(control, { operation: "import-preview", selection: id }, ctx);
			assert.equal(await readFile(registry.path, "utf8"), before);
			await callTool(
				control,
				{
					operation: "import",
					selection: id,
					revision: (preview.details as { revision: string }).revision,
					authorization: "Apply exactly the reader guidance in the inspected plan.",
				},
				ctx,
			);
			const current = await registry.snapshot();
			assert.equal(current.records.get(id)?.definition.revision, bundledRevision);
			assert.equal(current.records.get(denial.id)?.definition.revision, denial.revision);
			assert.equal(current.records.size, 2);
			assert.equal((await report()).mode, mode);
			const capabilities = await callTool(rules, { view: "capabilities" }, ctx);
			const [capabilityPage] = capabilities.content as Array<{ text: string }>;
			assert.equal(JSON.parse(capabilityPage.text).effectiveMode, mode);
			const updated = await note();
			if (mode === "annotate") {
				assert.ok(updated?.includes(bundled.note));
				assert.ok(!updated?.includes(older.note));
			} else assert.equal(updated, undefined);
			const input = { command: "find src -type f | head -n 10" };
			assert.equal(await pi.emit("tool_call", { toolName: "bash", toolCallId: "deny", input }, ctx), undefined);
			assert.deepEqual(input, { command: "find src -type f | head -n 10" });
		});
	}
});

describe("panel command and shortcut", () => {
	it("opens with only extension context and leaves existing rules unchanged in enforce mode", async () => {
		const { dir, pi, ctx, notifications } = await setup("enforce");
		await new RuleRegistry(dir).snapshot();
		const before = await readFile(join(dir, RULES_FILE), "utf8");
		const signal = new AbortController().signal;
		await pi.shortcut().handler({ ...ctx, signal, isIdle: () => false } as unknown as ExtensionContext);
		assert.equal(signal.aborted, false);
		assert.deepEqual(notifications, []);
		assert.deepEqual(pi.entries, []);
		assert.equal(await readFile(join(dir, RULES_FILE), "utf8"), before);
		assert.deepEqual(await readdir(dir), [RULES_FILE]);
	});

	it("keeps the view's filter and selection between command and shortcut opens", async () => {
		const { pi, ctx } = await setup();
		let first = "";
		await driveFrame(
			ctx,
			() => pi.command().handler("", ctx as never),
			async (frame) => {
				await until(frame, /\d+ rules/);
				filterTo(frame, "routing");
				frame.handleInput("\u001b[B");
				first = await until(frame, /routing\./);
			},
		);
		await driveFrame(
			ctx,
			() => pi.shortcut().handler(ctx as unknown as ExtensionContext),
			async (frame) => {
				assert.equal(await until(frame, /routing\./), first, "the reopened view shows the same filter and selection");
			},
		);
	});

	it("opens one frame for overlapping command and shortcut opens and reads the registry once", async (t) => {
		const { pi, ctx } = await setup();
		const original = RuleRegistry.prototype.snapshot;
		let reads = 0;
		const snapshot = mock.method(RuleRegistry.prototype, "snapshot", async function (this: RuleRegistry) {
			reads++;
			return original.call(this);
		});
		t.after(() => snapshot.mock.restore());
		let frames = 0;
		await driveFrame(
			ctx,
			() => pi.command().handler("", ctx as never),
			async (frame) => {
				frames++;
				await until(frame, /\d+ rules/);
				await pi.shortcut().handler(ctx as unknown as ExtensionContext);
				await pi.command().handler("", ctx as never);
				assert.equal(frame.viewTitle, "Policy", "a second open leaves the open Policy view in place");
			},
		);
		assert.equal(frames, 1, "no second frame opened");
		assert.equal(reads, 1, "the open view reads the registry once");
		await driveFrame(
			ctx,
			() => pi.shortcut().handler(ctx as unknown as ExtensionContext),
			async (frame) => {
				frames++;
				await until(frame, /\d+ rules/);
			},
		);
		assert.equal(frames, 2);
		assert.equal(reads, 2, "a new frame reads again");
	});

	it("retains a command report until an open Policy panel closes", async () => {
		const { pi, ctx, notifications } = await setup();
		let report: Promise<void> | undefined;
		let reportDrawn = false;
		await driveFrame(
			ctx,
			() => pi.command().handler("", ctx as never),
			async (frame) => {
				if (frame.viewTitle === "Policy") {
					await until(frame, /\d+ rules/);
					report = pi.command().handler("mode", ctx as never);
					await turn();
					assert.equal(frame.viewTitle, "Policy");
					assert.equal(reportDrawn, false);
				} else {
					assert.match(frameText(frame), /Policy report: \/policy mode/);
					assert.match(frameText(frame), /applies no mechanism/);
					reportDrawn = true;
				}
			},
		);
		assert.ok(report);
		await report;
		assert.equal(reportDrawn, true);
		assert.deepEqual(notifications, []);
	});

	it("shows a registry read failure in the view, reports a UI failure, and opens again afterwards", async (t) => {
		const { pi, ctx, notifications } = await setup();
		const original = RuleRegistry.prototype.snapshot;
		let reads = 0;
		const snapshot = mock.method(RuleRegistry.prototype, "snapshot", async function (this: RuleRegistry) {
			if (++reads === 1) throw new Error("snapshot unavailable");
			return original.call(this);
		});
		t.after(() => snapshot.mock.restore());
		await driveFrame(
			ctx,
			() => pi.shortcut().handler(ctx as unknown as ExtensionContext),
			async (frame) => {
				await until(frame, /could not be read: snapshot unavailable/);
			},
		);
		assert.deepEqual(notifications, [], "a read failure stays in the view");
		ctx.ui.custom = async () => {
			throw new Error("panel unavailable");
		};
		await pi.command().handler("", ctx as never);
		assert.deepEqual(notifications.at(-1), {
			message: "Policy registry action failed: panel unavailable",
			type: "error",
		});
		await driveFrame(
			ctx,
			() => pi.shortcut().handler(ctx as unknown as ExtensionContext),
			async (frame) => {
				await until(frame, /\d+ rules/);
			},
		);
		assert.equal(reads, 2);
	});

	it("rejects invalid mode configuration through both entrypoints before store access", async (t) => {
		const { dir, pi, ctx, notifications } = await setup("invalid");
		const warn = mock.method(console, "warn", () => {});
		t.after(() => warn.mock.restore());
		await pi.shortcut().handler(ctx as unknown as ExtensionContext);
		await pi.command().handler("", ctx as never);
		assert.equal(notifications.length, 2);
		assert.ok(
			notifications.every(({ message, type }) => /mode configuration is invalid/.test(message) && type === "error"),
		);
		await pi.emit("session_start", { type: "session_start" }, ctx);
		assert.equal(warn.mock.callCount(), 0, "a TUI session never receives a direct console write");
		assert.equal(notifications.length, 3);
		assert.deepEqual(notifications[2], { message: notifications[2].message, type: "error" });
		assert.match(notifications[2].message, /^Policy mode configuration is invalid: /);
		await assert.rejects(stat(dir), /ENOENT/);
	});

	it("closes the current Policy frame on session shutdown", async () => {
		const { pi, ctx } = await setup();
		await driveFrame(
			ctx,
			() => pi.command().handler("", ctx as never),
			async (frame) => {
				await until(frame, /\d+ rules/);
				await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
				assert.equal(frame.viewTitle, undefined);
			},
		);
	});

	it("opens the dedicated view with a valid mode and loads the store", async () => {
		const { dir, pi, ctx } = await setup("observe");
		await driveFrame(
			ctx,
			() => pi.command().handler("", ctx as never),
			async (frame) => {
				const text = await until(frame, /\d+ rules/);
				assert.match(text.split("\n")[0], /Policy.*This session/, "the view title names Policy and its target");
				assert.equal(frame.capturesViewportInput, true);
			},
		);
		assert.ok((await stat(dir)).isDirectory(), "the store directory is created on first use");
	});

	for (const [mode, hasUI] of [
		["rpc", true],
		["json", false],
		["print", false],
		["tui", false],
	] as const) {
		it(`keeps the panel out of ${mode} mode with hasUI=${hasUI}`, async (t) => {
			const { dir, pi, notifications } = await setup();
			const ctx = context(notifications, { mode, hasUI });
			ctx.ui.custom = async () => assert.fail("No custom UI outside a usable TUI");
			const errors: string[] = [];
			const stderr = mock.method(process.stderr, "write", (value: string) => {
				errors.push(value);
				return true;
			});
			t.after(() => stderr.mock.restore());
			await pi.command().handler("", ctx as never);
			await pi.shortcut().handler(ctx as unknown as ExtensionContext);
			const messages = hasUI
				? notifications.map(({ message }) => message)
				: mode === "json"
					? pi.entries.map(({ data }) => (data as { text: string }).text)
					: errors;
			assert.equal(messages.length, 2);
			assert.ok(messages.every((text) => /requires TUI mode.*\/policy list/.test(text)));
			await assert.rejects(stat(dir), /ENOENT/);
		});
	}
});

describe("telemetry operator command", () => {
	it("reports an explicit date range without creating a rule or telemetry store", async () => {
		const { dir, pi, ctx, notifications } = await setup();
		await driveFrame(
			ctx,
			() => pi.command().handler("telemetry 2026-02-01 2026-02-02", ctx as never),
			async (frame) => {
				assert.match(frameText(frame), /Policy report: \/policy telemetry/);
				assert.match(frameText(frame), /2026-02-01 through 2026-02-02/);
				assert.match(frameText(frame), /unavailable/);
			},
		);
		assert.deepEqual(notifications, []);
		assert.deepEqual(pi.entries, []);
		await assert.rejects(stat(dir), /ENOENT/);
		assert.deepEqual(await pi.completions()("tele"), [{ value: "telemetry", label: "telemetry" }]);
	});

	it("rejects missing, invalid, reversed, and overlong ranges", async () => {
		const { dir, pi, ctx, notifications } = await setup();
		for (const args of [
			"telemetry",
			"telemetry 2026-02-30 2026-03-01",
			"telemetry 2026-03-01 2026-02-01",
			"telemetry 2026-01-01 2026-03-01",
		]) {
			await pi.command().handler(args, ctx as never);
			assert.equal(notifications.at(-1)?.type, args === "telemetry" ? "warning" : "error");
		}
		await assert.rejects(stat(dir), /ENOENT/);
	});

	it("uses protocol notifications in RPC and non-context entries in JSON mode", async () => {
		const { pi, notifications } = await setup();
		await pi
			.command()
			.handler("telemetry 2026-02-01 2026-02-01", context(notifications, { mode: "rpc", hasUI: true }) as never);
		assert.match(notifications.at(-1)?.message ?? "", /Policy telemetry/);
		await pi
			.command()
			.handler("telemetry 2026-02-01 2026-02-01", context(notifications, { mode: "json", hasUI: false }) as never);
		const entry = pi.entries.at(-1);
		assert.ok(entry);
		assert.equal(entry.customType, "policy_command");
		assert.match((entry.data as { text: string }).text, /Policy telemetry/);
	});
});

describe("capabilities operator command", () => {
	it("prints one page of the tool catalog and continues only from a valid cursor", async () => {
		const { pi, ctx, notifications } = await setup();
		await pi.command().handler("capabilities", { ...ctx, mode: "rpc" } as never);
		const page = JSON.parse(notifications.at(-1)?.message ?? "") as {
			schemas: { tools: Array<{ name: string }> };
			page: { nextCursor: string | null; total: number };
		};
		assert.deepEqual(
			page.schemas.tools.map((tool) => tool.name),
			pi
				.getAllTools()
				.map((tool) => tool.name)
				.sort(),
		);
		assert.equal(page.page.nextCursor, null);
		await pi.command().handler("capabilities not-a-cursor", ctx as never);
		assert.equal(notifications.at(-1)?.type, "error");
		assert.match(notifications.at(-1)?.message ?? "", /cursor is malformed/);
		await pi.command().handler("capabilities one two", ctx as never);
		assert.match(notifications.at(-1)?.message ?? "", /Usage: \/policy capabilities \[cursor\]/);
	});
});

describe("unified tools and command gates", () => {
	it("validates command previews with the same bounded inspection contract as the tool", async () => {
		const { dir, pi, ctx, notifications } = await setup("enforce");
		const command = pi.command();
		const input = { tool: "read", input: { path: "sample.txt" }, result: { isError: false } };
		await driveFrame(
			ctx,
			() => command.handler(`preview ${JSON.stringify(input)}`, ctx as never),
			async (frame) => {
				assert.match(frameText(frame), /Policy report: \/policy preview/);
				assert.match(frameText(frame), /"preview": true/);
			},
		);
		assert.equal(notifications.length, 0);
		assert.deepEqual(pi.entries, []);
		const before = await storedEvents(dir);
		for (const invalid of [
			null,
			[],
			{ ...input, view: "health" },
			{ ...input, unexpected: true },
			{ ...input, input: Object.fromEntries(Array.from({ length: 129 }, (_, n) => [`key${n}`, n])) },
			{ ...input, result: null },
			{ ...input, result: {} },
			{ ...input, result: { isError: "false" } },
			{ ...input, result: { isError: false, usage: { totalTokens: 1 } } },
			{ ...input, result: { isError: false, content: [{ type: "image", data: "sample" }] } },
			{ ...input, result: { isError: false, content: [{ type: "text", text: "body", extra: true }] } },
			{ ...input, result: { isError: false, details: "x".repeat(65_536) } },
		]) {
			await command.handler(`preview ${JSON.stringify(invalid)}`, ctx as never);
			assert.equal(notifications.at(-1)?.type, "error");
			assert.doesNotMatch(notifications.at(-1)?.message ?? "", /"preview": true/);
		}
		assert.deepEqual(await storedEvents(dir), before, "Preview validation never changes authority");
	});

	it("completes names for read-only data inspection", async () => {
		const { dir, pi } = await setup();
		const completions = async (prefix: string) =>
			((await pi.completions()(prefix)) as Array<{ value: string }>).map((item) => item.value);
		assert.deepEqual(await completions("data show "), []);
		const data = {
			name: "rooms",
			kind: "table" as const,
			source: "test",
			capturedAt: 1,
			rows: [{ key: "lobby", value: "1" }],
		};
		await new RuleRegistry(dir).setData({ ...data, revision: namedDataRevision(data) }, null, {
			surface: "command",
			at: "2026-09-14T00:00:00.000Z",
			session: "test",
			model: null,
		});
		assert.deepEqual(await completions("data show ro"), ["data show rooms"]);
	});

	it("policy_rules reports record definitions, overrides, proposals, context, and health", async () => {
		const { pi, ctx } = await setup();
		await steerCatRule(pi, ctx, "operator calibration");
		const proposed = await callTool(
			pi.tool("policy_propose"),
			{
				operation: "add",
				id: "local.pending",
				purpose: "Keep search output bounded.",
				authority: "steer-or-block",
				reason: "Inspect this proposal",
				note: "Use a bounded local command.",
				match: { command: "scan" },
			},
			ctx,
		);
		const proposalId = (proposed.details as { proposalId: string }).proposalId;
		const result = await callTool(pi.tool("policy_rules"), {}, ctx);
		const text = (result.content as Array<{ text: string }>)[0].text;
		assert.match(text, /SESSION CONTEXT/);
		assert.match(text, /model provider: openai-codex/);
		assert.match(
			text,
			/routing\.cat-read \| source=package \| purpose=.+ \| authority=steer-or-block \| matcher=code:routing\.cat-read/,
		);
		assert.match(text, /state=active \| effect=steer \| override reason=operator calibration/);
		assert.match(text, /definition: revision=[0-9a-f]{12} state=active effect=block/);
		assert.match(text, /override audit: control-tool .*session=session-1 model=openai-codex\/gpt-5\.6-sol/);
		assert.match(text, /override against revision: [0-9a-f]{12}/);
		assert.match(
			text,
			new RegExp(`${proposalId} \\| add \\| local\\.pending \\| revision=[0-9a-f]{12} \\| Inspect this proposal`),
		);
		assert.match(text, /PENDING PROPOSALS/);
		assert.match(text, /registry health: degraded=false \| ok/);
	});

	it("agent add remains inert until exact operator approval, then declarative matching joins package dispatch", async () => {
		const { pi, ctx } = await setup("enforce");
		const propose = pi.tool("policy_propose");
		const result = await callTool(
			propose,
			{
				operation: "add",
				id: "local.scan",
				purpose: "Keep search output bounded.",
				authority: "steer-or-block",
				reason: "Bound scans",
				note: "Use a bounded scan command.",
				match: { command: "scan", flags: ["--all"], operands: { min: 1 } },
				suggestion: { command: "scan", flags: ["--limit", "50"] },
				scope: { modelProviders: ["openai-codex"], models: ["openai-codex/gpt-5.6-sol"], cwdPrefixes: ["/work"] },
			},
			ctx,
		);
		const approval = result.details as { proposalId: string; proposalRevision: string; state: string };
		assert.equal(approval.state, "pending");
		assert.equal(
			await pi.emit(
				"tool_call",
				{ toolName: "bash", toolCallId: "before", input: { command: "scan --all target" } },
				ctx,
			),
			undefined,
		);

		await callTool(
			pi.tool("policy_approve"),
			{
				proposalId: approval.proposalId,
				proposalRevision: approval.proposalRevision,
				effect: "block",
				authorization: "The operator approved this exact proposal as a block.",
			},
			ctx,
		);
		const blocked = (await pi.emit(
			"tool_call",
			{ toolName: "bash", toolCallId: "after", input: { command: "scan --all target" } },
			ctx,
		)) as { block?: boolean; reason?: string };
		assert.equal(blocked.block, true);
		assert.match(blocked.reason ?? "", /bounded scan/);
	});

	it("keeps a rule named all distinct from the explicit whole-runtime reset", async () => {
		const { pi, ctx } = await setup();
		const proposed = await callTool(
			pi.tool("policy_propose"),
			{
				operation: "add",
				id: "all",
				purpose: "Keep search output bounded.",
				authority: "steer-or-block",
				reason: "Use a distinct rule identity.",
				note: "Keep rule identity separate from command flags.",
				match: { command: "sample" },
			},
			ctx,
		);
		const { proposalId, proposalRevision } = proposed.details as { proposalId: string; proposalRevision: string };
		await callTool(
			pi.tool("policy_approve"),
			{
				proposalId,
				proposalRevision,
				effect: "block",
				authorization: "The operator approved this exact proposal.",
			},
			ctx,
		);
		const reset = async (id: string, reason: string) => {
			const preview = await callTool(pi.tool("policy_control"), { operation: "reset-preview", id }, ctx);
			const { revision } = preview.details as { revision: string };
			await callTool(
				pi.tool("policy_control"),
				{
					operation: "reset",
					id,
					revision,
					reason,
					authorization: "The operator requested this reset.",
				},
				ctx,
			);
		};
		const periods = async () => {
			const result = await callTool(pi.tool("policy_rules"), { view: "state" }, ctx);
			return (
				JSON.parse((result.content as Array<{ text: string }>)[0].text) as {
					observationPeriods: Array<{ id: string; generation: number }>;
				}
			).observationPeriods;
		};
		const before = await periods();
		await reset("all", "Selected rule.");
		const selected = await periods();
		assert.notEqual(
			selected.find((entry) => entry.id === "all")?.generation,
			before.find((entry) => entry.id === "all")?.generation,
		);
		const other = before.find((entry) => entry.id !== "all");
		assert.ok(other);
		assert.equal(selected.find((entry) => entry.id === other.id)?.generation, other.generation);
		await reset("--all", "Whole runtime.");
		assert.notEqual((await periods()).find((entry) => entry.id === other.id)?.generation, other.generation);
	});

	it("the agent can only leave a disable proposal pending", async () => {
		const { pi, ctx } = await setup();
		const result = await callTool(
			pi.tool("policy_propose"),
			{ operation: "disable", id: "routing.cat-read", reason: "Context-specific false positive" },
			ctx,
		);
		const proposalId = (result.details as { proposalId: string }).proposalId;
		const rules = await callTool(pi.tool("policy_rules"), {}, ctx);
		assert.match((rules.content as Array<{ text: string }>)[0].text, new RegExp(proposalId));
	});

	it("completes rule, pending proposal and catalog references for inspection", async () => {
		const { pi, ctx } = await setup();
		const complete = pi.completions();
		const completions = async (prefix: string): Promise<string[]> =>
			((await complete(prefix)) as Array<{ value: string }>).map((item) => item.value);
		await callTool(pi.tool("policy_rules"), {}, ctx);
		const proposed = await callTool(
			pi.tool("policy_propose"),
			{
				operation: "add",
				id: "local.scan",
				purpose: "Keep search output bounded.",
				authority: "steer-or-block",
				reason: "Complete this proposal",
				note: "Use a bounded scan.",
				match: { command: "scan" },
			},
			ctx,
		);
		const { proposalId } = proposed.details as { proposalId: string };

		assert.ok((await completions("sh")).includes("show"));
		assert.ok((await completions("show rou")).includes("show routing.cat-read"));
		assert.ok((await completions("show ")).includes(`show ${proposalId}`));
		const shown = (await complete("show local.scan")) as Array<{ value: string; label: string; description: string }>;
		assert.deepEqual(shown, [
			{ value: `show ${proposalId}`, label: "local.scan · pending add", description: "Keep search output bounded." },
		]);
		assert.ok((await completions("catalog ")).includes("catalog routing.cat-read"));
	});

	it("emits successful and failed command text as JSON custom entries without a UI", async () => {
		const { pi, ctx, notifications } = await setup();
		const command = pi.command();
		const jsonCtx = { ...ctx, mode: "json", hasUI: false };
		await command.handler("mode", jsonCtx as never);
		await command.handler("mode extra", jsonCtx as never);
		assert.deepEqual(notifications, []);
		assert.deepEqual(pi.entries, [
			{
				customType: "policy_command",
				data: {
					text: "observe (--policy-mode)\nRecords every tool call and applies no mechanism.\nRule store healthy.",
				},
			},
			{ customType: "policy_command", data: { text: "Usage: /policy mode" } },
		]);
	});

	it("writes successful and failed command text to print-mode streams without a UI", async () => {
		const { pi, ctx, notifications } = await setup();
		const command = pi.command();
		const printCtx = { ...ctx, mode: "print", hasUI: false };
		const stdout: string[] = [];
		const stderr: string[] = [];
		const originalStdoutWrite = process.stdout.write;
		const originalStderrWrite = process.stderr.write;
		process.stdout.write = ((chunk: string | Uint8Array) => {
			stdout.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			await command.handler("mode", printCtx as never);
			await command.handler("mode extra", printCtx as never);
		} finally {
			process.stdout.write = originalStdoutWrite;
			process.stderr.write = originalStderrWrite;
		}
		assert.deepEqual(notifications, []);
		assert.deepEqual(pi.entries, []);
		assert.equal(
			stdout.join(""),
			"observe (--policy-mode)\nRecords every tool call and applies no mechanism.\nRule store healthy.\n",
		);
		assert.equal(stderr.join(""), "Usage: /policy mode\n");
	});

	it("lists exact help and rejects state mutation through the inspection verb", async () => {
		const { pi, ctx, notifications } = await setup();
		const command = pi.command();
		await driveFrame(
			ctx,
			() => command.handler("help", ctx as never),
			async (frame) => {
				assert.match(frameText(frame), /\/policy list/);
				assert.ok(frame.viewActions.some((action) => action.label === "Copy report"));
			},
		);
		assert.deepEqual(notifications, []);
		assert.deepEqual(pi.entries, []);
		await command.handler("state routing.cat-read active", ctx as never);
		assert.deepEqual(notifications.at(-1), { message: "Usage: /policy state", type: "warning" });
	});
});

describe("catalog command inspection", () => {
	it("inspects bundled rows without a UI", async () => {
		const { pi, notifications } = await setup();
		const ctx = context(notifications, { mode: "json", hasUI: false });
		const command = pi.command();
		await command.handler("catalog routing.cat-read", ctx as never);
		assert.match(JSON.stringify(pi.entries.at(-1)?.data), /bundled starter catalog/);
		const inspected = await callTool(pi.tool("policy_rules"), { view: "catalog", id: "routing.cat-read" }, ctx);
		assert.match(JSON.stringify(inspected), /routing.cat-read/);
	});
});

describe("dispatch and telemetry", () => {
	it("preserves built-in blocking and records unified classes plus healthy rule-store status", async () => {
		const { dir, pi, ctx } = await setup("enforce");
		let reads = 0;
		const input = {
			get command() {
				reads++;
				return reads === 1 ? "find src -type f | head -n 10" : "npm test";
			},
		};
		const blocked = (await pi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input }, ctx)) as {
			block: boolean;
			reason: string;
		};
		assert.equal(reads, 1);
		assert.equal(blocked.block, true);
		assert.match(blocked.reason, /Rule form\.find-discovery:/);
		await pi.emit(
			"tool_execution_end",
			{ toolCallId: "c1", isError: true, result: { content: [{ type: "text", text: blocked.reason }] } },
			ctx,
		);
		await pi.emit("session_shutdown", {}, ctx);
		const records = await telemetry(dir);
		assert.equal(records.length, 1);
		assert.deepEqual(records[0].classes, ["form.find-discovery"]);
		assert.equal(records[0].blocked, true);
		assert.equal(records[0].ruleStoreDegraded, false);
		assert.equal(records[0].captured, "find src -type f | head -n 10");
	});

	it("prevents a disabled package rule from affecting enforcement", async () => {
		const { pi, ctx } = await setup("enforce");
		const control = pi.tool("policy_control");
		const inspected = await callTool(control, { operation: "inspect", id: "form.find-discovery" }, ctx);
		await callTool(
			control,
			{
				operation: "disable",
				id: "form.find-discovery",
				revision: (inspected.details as { revision: string }).revision,
				reason: "Intentional exception.",
				authorization: "The operator asked to disable this rule.",
			},
			ctx,
		);
		assert.equal(
			await pi.emit(
				"tool_call",
				{ toolName: "bash", toolCallId: "c1", input: { command: "find src -type f | head -n 10" } },
				ctx,
			),
			undefined,
		);
	});

	it("loads no fallback rules and records degradation on every telemetry row", async () => {
		const dir = join(await mkdtemp(join(tmpdir(), "policy-index-degraded-")), "policy");
		await mkdir(dir, { mode: 0o700 });
		await writeFile(
			join(dir, RULES_FILE),
			`${JSON.stringify({ kind: "catalog", rows: PACKAGE_CATALOG, audit: { surface: "package" } })}\n{"bad":true}\n`,
			{ mode: 0o600 },
		);
		const previous = process.env.PI_POLICY_DIR;
		process.env.PI_POLICY_DIR = dir;
		const pi = new FakePi();
		pi.flags.set("policy-mode", "enforce");
		registerPolicy(pi as never);
		if (previous === undefined) delete process.env.PI_POLICY_DIR;
		else process.env.PI_POLICY_DIR = previous;
		const notifications: Array<{ message: string; type?: string }> = [];
		const ctx = context(notifications);
		for (let index = 1; index <= 3; index++) {
			const callId = `c${index}`;
			assert.equal(
				await pi.emit(
					"tool_call",
					{ toolName: "bash", toolCallId: callId, input: { command: `cat notes-${index}.md` } },
					ctx,
				),
				undefined,
			);
			await pi.emit(
				"tool_result",
				{ toolCallId: callId, content: [{ type: "text", text: "content" }], isError: false, usage: {} },
				ctx,
			);
			await pi.emit(
				"tool_execution_end",
				{
					toolName: "bash",
					toolCallId: callId,
					isError: false,
					result: { content: [{ type: "text", text: "content" }] },
				},
				ctx,
			);
		}
		await pi.emit("session_shutdown", {}, ctx);
		assert.equal(notifications.filter((entry) => /rule store unreadable/i.test(entry.message)).length, 1);
		assert.equal(notifications.filter((entry) => /Policy matched .*routing\.cat-read/.test(entry.message)).length, 0);
		const records = await telemetry(dir);
		assert.equal(records.length, 3);
		assert.ok(records.every((record) => record.ruleStoreDegraded === true));
		assert.ok(records.every((record) => record.blocked === undefined));
		assert.ok(records.every((record) => record.notified === undefined));
	});

	it("annotates steer rules once per session and never annotates an errored result", async () => {
		const { pi, ctx } = await setup("enforce");
		await steerCatRule(pi, ctx, "Lower cost.");
		await pi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "cat notes.md" } }, ctx);
		const first = (await pi.emit(
			"tool_result",
			{ toolCallId: "c1", content: [{ type: "text", text: "ok" }], isError: false, usage: {} },
			ctx,
		)) as { content: Array<{ text: string }> };
		assert.match(first.content.at(-1)?.text ?? "", /^\[policy\]/);
		await pi.emit("tool_call", { toolName: "bash", toolCallId: "c2", input: { command: "cat other.md" } }, ctx);
		assert.equal(
			await pi.emit(
				"tool_result",
				{ toolCallId: "c2", content: [{ type: "text", text: "ok" }], isError: false, usage: {} },
				ctx,
			),
			undefined,
		);
		await pi.emit(
			"tool_call",
			{ toolName: "bash", toolCallId: "c3", input: { command: "cat third.md" } },
			{ ...ctx, sessionManager: { getSessionId: () => "session-2" } },
		);
		assert.equal(
			await pi.emit(
				"tool_result",
				{ toolCallId: "c3", content: [{ type: "text", text: "failed" }], isError: true, usage: {} },
				ctx,
			),
			undefined,
		);
	});
});

describe("view controls reach the owner operations", () => {
	const open = (pi: Awaited<ReturnType<typeof setup>>["pi"], ctx: Awaited<ReturnType<typeof setup>>["ctx"]) => () =>
		pi.shortcut().handler(ctx as unknown as ExtensionContext);

	it("reads State and Data through owner operations", async () => {
		const { pi, ctx, notifications } = await setup("enforce");
		await driveFrame(ctx, open(pi, ctx), async (frame) => {
			await until(frame, /\d+ rules/);
			scopeRight(frame, 4);
			await until(frame, /observationPeriods/);
			frame.handleInput("\u001b[Z");
			frame.handleInput("\u001b[D");
			frame.handleInput("\r");
			await until(frame, /\d+ named data/);
		});
		assert.deepEqual(
			notifications.filter((entry) => entry.type === "error"),
			[],
		);
	});
});

test("captures the configured telemetry retention when its writer starts", async () => {
	const base = await mkdtemp(join(tmpdir(), "policy-index-retention-"));
	const priorHarness = process.env.PI_HARNESS_FILE;
	const priorDir = process.env.PI_POLICY_DIR;
	const path = join(base, "harness.json");
	await writeFile(
		path,
		JSON.stringify({ version: 1, policy: { mode: "observe", telemetryMaxBytes: 33554432, telemetryMaxAgeDays: 1 } }),
	);
	process.env.PI_HARNESS_FILE = path;
	let fixture: Awaited<ReturnType<typeof setup>>;
	const priorHarnessFile = process.env.PI_HARNESS_FILE;
	try {
		fixture = await setup("observe");
	} finally {
		if (priorHarnessFile === undefined) delete process.env.PI_HARNESS_FILE;
		else process.env.PI_HARNESS_FILE = priorHarnessFile;
	}
	try {
		await mkdir(join(fixture.dir, "telemetry"), { recursive: true, mode: 0o700 });
		await writeFile(join(fixture.dir, "telemetry", "2020-01-01.000001.jsonl"), "", { mode: 0o600 });
		await fixture.pi.emit(
			"tool_call",
			{ toolName: "bash", toolCallId: "retention", input: { command: "ls" } },
			fixture.ctx,
		);
		await fixture.pi.emit(
			"tool_execution_end",
			{ toolCallId: "retention", isError: false, result: { content: [{ type: "text", text: "listed" }] } },
			fixture.ctx,
		);
		await fixture.pi.emit("session_shutdown", {}, fixture.ctx);
		const day = new Date();
		const name = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}.000001.jsonl`;
		assert.deepEqual((await readdir(join(fixture.dir, "telemetry"))).sort(), [".telemetry-writer.lock", name]);
		assert.equal((await telemetry(fixture.dir)).length, 1);
	} finally {
		await rm(base, { recursive: true, force: true });
		if (priorHarness === undefined) delete process.env.PI_HARNESS_FILE;
		else process.env.PI_HARNESS_FILE = priorHarness;
		if (priorDir === undefined) delete process.env.PI_POLICY_DIR;
		else process.env.PI_POLICY_DIR = priorDir;
	}
});
