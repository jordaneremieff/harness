import assert from "node:assert/strict";
import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext, test } from "node:test";
import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { obj, opt, str } from "@earendil-works/pi-schema";

import { DEFAULT_LIMITS, PACKAGE_CATALOG } from "./catalog.ts";
import type { NamedData } from "./data.ts";
import { GUIDANCE_ENTRY } from "./guidance-history.ts";
import type { RuleSnapshot } from "./local-rules.ts";
import type { PolicyMode } from "./mode.ts";
import type { ObservationClock } from "./observation-clock.ts";
import type { FactsProgram, InputPlan } from "./program.ts";
import type { PolicyRecord } from "./record.ts";
import type { RuleRecord } from "./rule.ts";
import { PolicyRuntime, refusalText } from "./runtime.ts";
import { PolicyWriter } from "./store.ts";
import { TELEMETRY_LOCK_FILE, TELEMETRY_QUEUE_RECORDS, type TelemetryHealth } from "./telemetry-files.ts";

const yes = { op: "exists" as const, path: ["input"] };
const success = { op: "eq" as const, path: ["outcome", "kind"], value: "success" };
function rule(id: string, program: FactsProgram): RuleRecord {
	return {
		id,
		source: { kind: "package" },
		matcher: { kind: "declarative", language: "facts/v1", spec: program },
		definition: {
			purpose: `Preserve ${id}.`,
			authority: "exact",
			revision: "123456abcdef",
			state: "active",
			effect:
				program.action.kind === "deny"
					? "block"
					: program.action.kind === "guide"
						? "steer"
						: program.action.kind === "observe"
							? "observe"
							: "correct",
			note: `Rule ${id}.`,
		},
		matcherAvailable: true,
		staleOverride: false,
	};
}
it("uses the input visible at policy admission for captured match classes", async () => {
	const match = rule("observed-command", {
		phase: "input",
		when: yes,
		action: { kind: "guide", text: "Matched the original command." },
		onUnavailable: "skip",
	});
	match.matcher = { kind: "declarative", language: "command-shape/v1", spec: { command: "printf" } };
	const f = fixture([match], "enforce", obj({ command: str() }), false, "/unused", "bash");
	const input = { command: "printf original" };
	await f.runtime.toolStart({ toolName: "bash", toolCallId: "changed", args: input }, f.ctx);
	input.command = "echo updated";
	await f.runtime.toolCall({ type: "tool_call", toolName: "bash", toolCallId: "changed", input }, f.ctx);
	await f.finish("changed");
	await f.writer.close();
	assert.equal(f.records[0]?.classes.includes("observed-command"), false);
});

it("binds reset revisions to runtime instance, exact selector, and current period", () => {
	const records = [
		rule("sample", {
			phase: "completion",
			when: success,
			action: { kind: "observe", label: "calls" },
			onUnavailable: "skip",
		}),
	];
	const first = fixture(records);
	const second = fixture(records);
	const single = first.runtime.resetRevision("sample");
	assert.notEqual(single, first.runtime.resetRevision("--all"));
	assert.notEqual(single, second.runtime.resetRevision("sample"));
	assert.throws(() => first.runtime.reset(undefined, "All periods.", single), /revision changed/);
	assert.throws(() => second.runtime.reset(["sample"], "New runtime.", single), /revision changed/);
	first.runtime.reset(["sample"], "Fresh period.", single);
	assert.throws(() => first.runtime.reset(["sample"], "Repeated.", single), /revision changed/);
});

async function writeTelemetrySegment(dir: string, lines: string[]): Promise<void> {
	const segments = join(dir, "telemetry");
	await mkdir(segments, { recursive: true, mode: 0o700 });
	await writeFile(join(segments, "2026-01-01.000001.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

function fixture(
	programs: RuleRecord[],
	mode: PolicyMode = "enforce",
	schema: unknown = obj({ old: opt(str()), name: opt(str()) }, { open: false }),
	fail = false,
	directory = "/unused",
	toolName = "sample",
	appendGate?: Promise<void>,
	observationClock?: ObservationClock,
) {
	const snapshot: RuleSnapshot = {
		records: new Map(programs.map((r) => [r.id, r])),
		pending: [],
		data: new Map(),
		health: { status: "ok", path: "rules.jsonl" },
	};
	const records: PolicyRecord[] = [];
	const notifications: string[] = [];
	const noticeLevels: string[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const failures: string[] = [];
	const writer = new PolicyWriter(
		"/unused",
		(health) => {
			if (health.state === "failed") failures.push(health.reason ?? "unknown failure");
		},
		async (_dir, batch) => {
			if (fail) throw new Error("disk unavailable");
			records.push(...batch.map((item) => JSON.parse(item.json) as PolicyRecord));
			if (appendGate) await appendGate;
		},
	);
	const session = SessionManager.inMemory("/project", { id: "session" });
	const guidanceEntries = () =>
		session.getEntries().filter((entry) => entry.type === "custom" && entry.customType === GUIDANCE_ENTRY);
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/project",
		model: { provider: "test", id: "model" },
		sessionManager: session,
		getSystemPrompt: () => "",
		ui: {
			notify: (text: string, level: string) => {
				notifications.push(text);
				noticeLevels.push(level);
			},
		},
	} as unknown as ExtensionContext;
	const pi = {
		getAllTools: () => [{ name: toolName, parameters: schema }],
		getActiveTools: () => [toolName],
		appendEntry: (customType: string, data?: unknown) => {
			session.appendCustomEntry(customType, data);
		},
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
	} as unknown as ExtensionAPI;
	let runtime: PolicyRuntime;
	let loadGate: Promise<void> | undefined;
	const load = async () => {
		if (loadGate) await loadGate;
		runtime.sync(snapshot);
		return snapshot;
	};
	const restart = () => {
		runtime = new PolicyRuntime(
			pi,
			load,
			() => mode,
			directory,
			() => true,
			writer,
			undefined,
			observationClock,
		);
		runtime.sync(snapshot);
		runtime.attach();
	};
	restart();
	const firstMessage = { role: "user", content: [{ type: "text", text: "Run controlled tools." }], timestamp: 1 };
	const firstEntry = session.appendMessage(firstMessage as never);
	let transcript: Array<Record<string, unknown>> = [
		{ role: "system", content: "", sections: { preamble: "prompt" }, timestamp: 0 },
		firstMessage,
	];
	let turns = 0;
	const advance = () => {
		turns++;
		push({ role: "user", content: [{ type: "text", text: `Turn ${turns}.` }], timestamp: 1 + turns });
	};
	const project = async (next = false) => {
		if (next) advance();
		return (await handlers.get("context_with_system")?.({ type: "context_with_system", messages: transcript }, ctx)) as
			| { messages: Array<Record<string, unknown>>; emitted?: string }
			| undefined;
	};
	const projectedText = (messages: readonly Record<string, unknown>[]) =>
		messages.flatMap((message) => {
			if (message.role !== "user" || !Array.isArray(message.content)) return [];
			const text = message.content
				.filter((block: { type?: string }) => block?.type === "text")
				.map((block: { text?: string }) => block.text ?? "")
				.join("");
			return text.startsWith("[policy]") ? [text] : [];
		});
	const contextText = async (next = false) => {
		const projected = await project(next);
		const lines = projectedText(projected?.messages ?? transcript);
		return lines.length ? lines.join("\n") : undefined;
	};
	const contextEmitted = async (next = false) => (await project(next))?.emitted;
	function push(message: Record<string, unknown>) {
		if (message.role !== "system") session.appendMessage(message as never);
		transcript = [...transcript, message];
	}
	const setTranscript = (messages: Array<Record<string, unknown>>) => {
		transcript = messages;
	};
	const inputs = new Map<string, Record<string, unknown>>();
	const call = async (id: string, input: Record<string, unknown>) => {
		inputs.set(id, input);
		await runtime.toolStart({ toolName, toolCallId: id, args: input }, ctx);
		return runtime.toolCall({ type: "tool_call", toolName, toolCallId: id, input }, ctx);
	};
	const finish = async (id: string, isError = false, details: unknown = {}) =>
		runtime.toolEnd(
			{ toolName, toolCallId: id, isError, result: { content: [{ type: "text", text: "body" }], details } },
			ctx,
		);
	const result = async (id: string, isError = false, details: unknown = {}) =>
		runtime.toolResult(
			{
				type: "tool_result",
				toolName,
				toolCallId: id,
				input: inputs.get(id) ?? {},
				isError,
				content: [{ type: "text", text: "body" }],
				details,
			},
			ctx,
		);
	const views = async () =>
		(
			(await runtime.inspect("state", {}, ctx)) as {
				observationPeriods: Array<{
					id: string;
					count: number;
					projected: number;
					generation: number;
					resetReason: string;
					eligible: boolean;
				}>;
			}
		).observationPeriods;
	return {
		snapshot,
		pi,
		get runtime() {
			return runtime;
		},
		restart,
		call,
		finish,
		result,
		views,
		session,
		guidanceEntries,
		firstEntry,
		firstMessage,
		project,
		contextText,
		contextEmitted,
		advance,
		push,
		setTranscript,
		getTranscript: () => transcript,
		records,
		writer,
		ctx,
		notifications,
		noticeLevels,
		handlers,
		failures,
		setMode: (next: PolicyMode) => {
			mode = next;
		},
		setLoadGate: (gate: Promise<void> | undefined) => {
			loadGate = gate;
		},
	};
}
const rename = () =>
	rule("rename", {
		phase: "input",
		when: yes,
		action: { kind: "rename-key", path: [], from: "old", to: "name" },
		onUnavailable: "skip",
	});
const guide = () =>
	rule("guide", {
		phase: "context",
		selector: { tools: ["sample"] },
		when: { op: "gte", path: ["state", "count"], value: 1 },
		action: { kind: "guide", text: "Inspect the completed outcome." },
		onUnavailable: "skip",
		state: { observe: success, once: "period" },
	});
const repeatableGuide = (id = "context.guide") =>
	rule(id, {
		phase: "context",
		when: { op: "exists", path: ["context"] },
		action: { kind: "guide", text: "Keep the earlier notice in place." },
		onUnavailable: "skip",
	});

function shellRule(effect: "block" | "steer" = "block", key = "routing.cat-read"): RuleRecord {
	const row = PACKAGE_CATALOG.find((record) => record.id === key);
	assert.ok(row, "routing.cat-read");
	return {
		id: row.id,
		source: { kind: "package" },
		matcher: row.matcher,
		definition: {
			purpose: row.purpose,
			authority: row.authority,
			revision: row.revision,
			state: "active",
			effect,
			note: row.note,
		},
		matcherAvailable: true,
		staleOverride: false,
	};
}
describe("observation time ownership", () => {
	it("uses process elapsed time for completions and cooldown despite wall regression", async (t) => {
		let wall = 1_700_000_000_000;
		let monotonic = 20;
		t.mock.method(Date, "now", () => wall);
		t.mock.method(performance, "now", () => monotonic);
		const observed = rule("elapsed", {
			phase: "context",
			when: { op: "gte", path: ["state", "count"], value: 1 },
			action: { kind: "guide", text: "Elapsed observation notice." },
			onUnavailable: "skip",
			state: { observe: success, cooldownMs: 10, window: { maxEvents: 4, maxAgeMs: 100 } },
		});
		const f = fixture([observed]);
		t.after(() => f.writer.close());
		await f.call("elapsed-call", {});
		wall -= 1_000;
		monotonic += 5;
		await f.result("elapsed-call");
		await f.finish("elapsed-call");
		assert.equal((await f.views())[0].count, 1);
		assert.match((await f.contextText()) ?? "", /Elapsed observation notice/);
		assert.equal((await f.views())[0].projected, 1);
		assert.equal((await f.views())[0].eligible, false);
		monotonic += 9;
		assert.equal((await f.views())[0].eligible, false);
		monotonic++;
		assert.equal((await f.views())[0].eligible, true);
		assert.equal((await f.views())[0].count, 1);
	});

	it("retains wall-clock freshness for approved named data", async (t) => {
		let wall = 1_700_000_000_000;
		t.mock.method(Date, "now", () => wall);
		t.mock.method(performance, "now", () => 20);
		const gate = rule("wall-data", {
			phase: "input",
			when: { op: "lookup", path: ["input", "name"], table: "values", value: "unique" },
			action: { kind: "deny" },
			data: ["values"],
			onUnavailable: "skip",
		});
		const f = fixture([gate]);
		t.after(() => f.writer.close());
		f.snapshot.data.set("values", {
			kind: "table",
			name: "values",
			revision: "aabbccddeeff",
			source: "synthetic",
			capturedAt: wall,
			maxAgeMs: 10,
			rows: [{ key: "blue", value: "target" }],
		});
		assert.ok(await f.call("fresh", { name: "blue" }));
		wall += 10;
		assert.equal(await f.call("stale", { name: "blue" }), undefined);
		wall -= 11;
		assert.equal(await f.call("future", { name: "blue" }), undefined);
	});
});

describe("starter intervention effects", () => {
	it("preserves explicit effects for synthetic command rules", async (t) => {
		const alpha = rule("synthetic.alpha", {
			phase: "input",
			when: yes,
			action: { kind: "deny" },
			onUnavailable: "skip",
		});
		alpha.matcher = { kind: "declarative", language: "command-shape/v1", spec: { command: "alpha" } };
		const beta = rule("synthetic.beta", { phase: "input", when: yes, action: { kind: "deny" }, onUnavailable: "deny" });
		beta.matcher = {
			kind: "declarative",
			language: "command-shape/v1",
			onUnavailable: "deny",
			spec: { command: "beta" },
		};
		const f = fixture([alpha, beta], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
		t.after(() => f.writer.close());
		assert.match((await f.call("alpha", { command: "alpha 1" }))?.reason ?? "", /Rule synthetic\.alpha:/);
		assert.match((await f.call("beta", { command: "beta" }))?.reason ?? "", /Rule synthetic\.beta:/);
		assert.equal(await f.call("other", { command: "gamma" }), undefined);
		assert.equal(await f.call("operand", { command: "echo alpha" }), undefined);
	});
});

describe("integrated catalogue guidance", () => {
	const _bundledFixture = (toolName: "bash" | "read") => {
		const rows = PACKAGE_CATALOG.map(
			(row): RuleRecord => ({
				id: row.id,
				source: { kind: "package" },
				matcher: row.matcher,
				definition: { ...row, state: "active" },
				matcherAvailable: true,
				staleOverride: false,
			}),
		);
		const f = fixture(
			rows,
			"enforce",
			toolName === "bash" ? obj({ command: str() }, { open: true }) : obj({ path: str() }),
			false,
			"/unused",
			toolName,
		);
		const sourceInfo = {
			path: "builtin:fixture",
			source: "builtin",
			scope: "temporary" as const,
			origin: "top-level" as const,
		};
		f.pi.getAllTools = () => [
			{
				name: "bash",
				description: "Synthetic command",
				parameters: obj({ command: str() }, { open: true }),
				exposure: "direct",
				sourceInfo,
			},
			{
				name: "read",
				description: "Synthetic reader",
				parameters: obj({ path: str() }),
				exposure: "direct",
				sourceInfo,
			},
		];
		f.pi.getActiveTools = () => ["bash", "read"];
		return f;
	};
});

describe("separate denial evidence", () => {
	it("explains unreadable shell syntax before the rule note and admits readable harmless control", async (t) => {
		const gate = rule("synthetic.git", { phase: "input", when: yes, action: { kind: "deny" }, onUnavailable: "deny" });
		gate.definition.note = "Synthetic restriction: leave repository publication unchanged.";
		gate.matcher = {
			kind: "declarative",
			language: "command-shape/v1",
			onUnavailable: "deny",
			spec: { command: "git", cli: { profile: "git", subcommand: ["push"] } },
		};
		const f = fixture([gate], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
		t.after(() => f.writer.close());
		assert.equal(
			(await f.call("brace", { command: "echo a{b,c}" }))?.reason,
			"[policy] Rule synthetic.git: Denied on unavailable evidence: unsupported-shell. No match established. Use literal commands joined with && or ; if equivalent. Rule note: Synthetic restriction: leave repository publication unchanged.",
		);
		assert.equal(await f.call("harmless-loop", { command: "for f in a b; do echo $f; done" }), undefined);
		assert.equal(await f.call("harmless-substitution", { command: "echo $(date)" }), undefined);
		assert.equal(await f.call("harmless-group", { command: "(true)" }), undefined);
		assert.equal(
			(await f.call("push", { command: "git push" }))?.reason,
			"[policy] Rule synthetic.git: Synthetic restriction: leave repository publication unchanged. Matched command: git push",
		);
	});
	it("admits a supported harmless loop but denies unknown execution without a false match", async (t) => {
		const gate = rule("synthetic.git", { phase: "input", when: yes, action: { kind: "deny" }, onUnavailable: "deny" });
		gate.definition.note = "Use a permitted command shape.";
		gate.matcher = {
			kind: "declarative",
			language: "command-shape/v1",
			onUnavailable: "deny",
			spec: { command: "git", cli: { profile: "git", subcommand: ["push"] } },
		};
		const f = fixture([gate], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
		t.after(() => f.writer.close());
		assert.equal(
			await f.call("loop", { command: 'for f in $(fd -t f design | head -n 20); do wc -c "$f"; done' }),
			undefined,
		);
		assert.equal(await f.call("newline-loop", { command: "for x in a; do\necho safe; done" }), undefined);
		for (const command of [
			"for x in a; do echo safe;; done",
			"for x in a; do echo safe |; done",
			'for f in a b; do if [ -f "$f" ]; then echo "$f"; fi; done',
			"(cd src && echo safe)",
		])
			assert.equal(await f.call(command, { command }), undefined, command);
		for (const [id, command, reason] of [
			["wrapper", "timeout 1 echo safe", "opaque-command-operand"],
			["dynamic", "$command", "unresolved-command"],
			["indirect", "bash -c 'echo safe'", "unresolved-command"],
			["arithmetic", "echo $((1 + 2))", "unexpanded-arithmetic"],
			["brace", "echo a{b,c}", "unsupported-shell"],
		]) {
			const denied = await f.call(id, { command });
			assert.ok(denied);
			assert.match(denied.reason, /Rule synthetic\.git:/);
			assert.ok(denied.reason.includes(reason));
			assert.match(denied.reason, /No match established/);
			assert.doesNotMatch(denied.reason, /Matched command:/);
		}
		assert.match(
			(await f.call("push-loop", { command: "for x in a; do git push; done" }))?.reason ?? "",
			/Matched command: git push/,
		);
		gate.matcher.onUnavailable = "skip";
		const skip = fixture([gate], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
		t.after(() => skip.writer.close());
		assert.equal(await skip.call("skip", { command: "timeout 1 echo safe" }), undefined);
	});
	it("labels two qualified rules independently and respects their selected guidance effects", async (t) => {
		const fd = shellRule("block", "bounds.fd-uncapped");
		fd.definition.note =
			"For plain discovery use --max-results N; it conflicts with --list-details, --exec and --exec-batch. Bound selected input for those forms.";
		const cap = shellRule("block", "bounds.false-cap");
		cap.definition.note =
			"Bound selected input. Move the cap only when changed input preserves the task, not for global sorting or totals.";
		const command = "fd -t f -l . src docs tests | awk '{print $5, $9}' | sort -k2 | head -n 200";
		for (const effect of ["block", "steer"] as const) {
			for (const row of [fd, cap]) row.definition.effect = effect;
			const f = fixture([fd, cap], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
			t.after(() => f.writer.close());
			const denied = await f.call(effect, { command });
			if (effect === "steer") assert.equal(denied, undefined);
			else {
				assert.ok(denied);
				assert.equal(denied.reason.split("\n").filter((line) => line.includes("Rule ")).length, 2);
				assert.match(denied.reason, /Rule bounds\.fd-uncapped:.*conflicts with --list-details/);
				assert.match(denied.reason, /Rule bounds\.false-cap:.*not for global sorting/);
				assert.equal((denied.reason.match(/Matched command:/g) ?? []).length, 2);
			}
		}
	});
	it("uses a construct-neutral label for unsupported shell evidence", async (t) => {
		const gate = rule("synthetic.git", { phase: "input", when: yes, action: { kind: "deny" }, onUnavailable: "deny" });
		gate.matcher = {
			kind: "declarative",
			language: "command-shape/v1",
			onUnavailable: "deny",
			spec: { command: "git", cli: { profile: "git", subcommand: ["push"] } },
		};
		const f = fixture([gate], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
		t.after(() => f.writer.close());
		for (const command of ["echo a{b,c}", "mv file.{txt,md}", "arr=(a b)", "f() { true; }"]) {
			const reason = (await f.call(command, { command }))?.reason ?? "";
			assert.match(reason, /Denied on unavailable evidence: unsupported-shell/);
			assert.doesNotMatch(reason, /shell group/);
		}
	});
	it("counts whole omitted diagnostics within the shared byte bound", () => {
		const records = new Map(
			Array.from({ length: 30 }, (_, index) => {
				const row = rule(`deny.${index}`, {
					phase: "input",
					when: yes,
					action: { kind: "deny" },
					onUnavailable: "skip",
				});
				row.definition.note = "Keep this restriction explicit. ".repeat(5);
				return [row.id, row] as const;
			}),
		);
		const plan = {
			corrections: [],
			evaluations: [...records.keys()].map((id) => ({ id, deny: true, truth: true })),
		} as unknown as InputPlan;
		const text = refusalText(plan, records, []) ?? "";
		const visible = (text.match(/Rule deny\./g) ?? []).length;
		assert.ok(visible > 0 && visible < records.size);
		assert.ok(text.endsWith(`Omitted ${records.size - visible} rule diagnostics.`));
		assert.ok(Buffer.byteLength(text) <= 2048);
	});
});

describe("bounded first denial", () => {
	for (const [character, truth, later] of [
		["x", true, false],
		["x", "unknown", true],
		["界", true, true],
		["界", "unknown", false],
	] as const) {
		const note = character.repeat(2000);
		const cause = truth === true ? "Matched command: git push" : "Denied on unavailable evidence: unexpanded-heredoc";
		const row = rule("deny.first", { phase: "input", when: yes, action: { kind: "deny" }, onUnavailable: "deny" });
		row.definition.note = note;
		const records = new Map([[row.id, row]]);
		const evaluation = {
			id: row.id,
			deny: true,
			truth,
			matchedSegment: truth === true ? "git push" : undefined,
			unavailableReasons: truth === "unknown" ? ["unexpanded-heredoc"] : undefined,
		};
		const evaluations = later ? [evaluation, { ...evaluation, id: "deny.second" }] : [evaluation];
		const plan = { corrections: [], evaluations } as unknown as InputPlan;
		it(`retains the first denial ID, cause and note prefix within the byte bound for ${truth} evidence, ${Buffer.byteLength(note)} note bytes and later denial ${later}`, () => {
			const text = refusalText(plan, records, []) ?? "";
			assert.ok(text.startsWith("[policy] Rule deny.first:"));
			assert.ok(text.includes(cause));
			assert.ok(text.includes(`Rule note: ${note.slice(0, 10)}`));
			assert.ok(Buffer.byteLength(text) <= 2048);
			assert.doesNotMatch(text, /\uFFFD/);
			assert.equal(text.endsWith("Omitted 1 rule diagnostics."), later);
		});
	}
});

describe("command-specific refusal guidance", () => {});

describe("compact command inspection", () => {
	it("omits non-matching evaluations and counts rules once across input views", async (t) => {
		const records = PACKAGE_CATALOG.map(
			({ id, matcher, ...definition }): RuleRecord => ({
				id,
				source: { kind: "package" },
				matcher,
				definition: { ...definition, state: "active" },
				matcherAvailable: true,
				staleOverride: false,
			}),
		);
		const f = fixture(records, "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
		t.after(() => f.writer.close());
		for (const command of ["rg -n -m 12 'x' dir/", "cd /x && rg -n 'a' index.ts | head; echo done"]) {
			const preview = (await f.runtime.inspect("preview", { tool: "bash", input: { command } }, f.ctx)) as {
				decision: { denied: boolean };
				nonMatchingRules: number;
				input: { evaluations: unknown[] };
				results: unknown[];
			};
			assert.ok(Buffer.byteLength(JSON.stringify(preview)) < 2500);
			assert.equal(preview.decision.denied, false);
			assert.deepEqual(preview.input.evaluations, []);
			assert.deepEqual(preview.results, []);
			assert.equal(
				preview.nonMatchingRules,
				records.filter((row) => row.matcher.kind === "code" && row.definition.effect === "block").length + 1,
			);
		}
	});
});

function commandTable(value: string): NamedData {
	return {
		kind: "table",
		name: "commands",
		revision: "aabbccddeeff",
		source: "approved-commands",
		capturedAt: Date.now() - 1000,
		maxAgeMs: 60000,
		rows: [{ key: "printf safe", value }],
	};
}
function _correctedBash(blocker: RuleRecord, mode: PolicyMode = "enforce", target = "cat notes.md") {
	const correction = rule("command.correction", {
		phase: "input",
		selector: { tools: ["bash"] },
		when: { op: "exists", path: ["input", "command"] },
		action: { kind: "substitute", path: ["command"], table: "commands" },
		data: ["commands"],
		onUnavailable: "skip",
	});
	const f = fixture([correction, blocker], mode, obj({ command: str() }, { open: false }), false, "/unused", "bash");
	f.snapshot.data.set("commands", commandTable(target));
	return f;
}

function recoveryRule(): RuleRecord {
	const row = PACKAGE_CATALOG.find((entry) => entry.id === "recovery.repeated-errors");
	assert.ok(row?.matcher.kind === "declarative" && row.matcher.language === "facts/v1");
	return rule(row.id, row.matcher.spec);
}

async function completed(f: ReturnType<typeof fixture>, id: string, error: boolean) {
	await f.call(id, {});
	await f.result(id, error);
	await f.finish(id, error);
}

describe("completion-triggered recovery guidance", () => {
	it("counts final failures across tools and retains a triggered notice through same-batch success", async () => {
		const f = fixture([recoveryRule()]);
		await f.call("first", {});
		await f.call("second-a", {});
		await f.runtime.toolStart({ toolName: "other", toolCallId: "second", args: {} }, f.ctx);
		await f.runtime.toolCall({ type: "tool_call", toolName: "other", toolCallId: "second", input: {} }, f.ctx);
		await f.call("success", {});
		await f.result("first", true);
		await f.finish("first", true);
		assert.equal(await f.contextEmitted(), undefined);
		await f.result("second-a", true);
		await f.finish("second-a", true);
		assert.equal(await f.contextEmitted(), undefined);
		await f.runtime.toolResult(
			{
				type: "tool_result",
				toolName: "other",
				toolCallId: "second",
				input: {},
				isError: true,
				content: [{ type: "text", text: "failure" }],
				details: {},
			},
			f.ctx,
		);
		await f.runtime.toolEnd({ toolName: "other", toolCallId: "second", isError: true, result: {} }, f.ctx);
		await f.result("success");
		await f.finish("success");
		assert.equal((await f.views())[0].count, 0);
		assert.match((await f.contextText()) ?? "", /actual failed assumption or tool contract/);
		assert.equal(await f.contextEmitted(), undefined);
		await completed(f, "third", true);
		assert.equal(await f.contextEmitted(), undefined);
		await completed(f, "fourth", true);
		assert.equal(await f.contextEmitted(), undefined);
		await completed(f, "fifth", true);
		assert.match((await f.contextText()) ?? "", /Three consecutive/);
		await completed(f, "sixth", true);
		assert.match((await f.contextText()) ?? "", /tool contract/);
		await f.finish("sixth", true);
		assert.equal(await f.contextEmitted(), undefined);
	});

	it("coalesces continued failures and preserves notices through compaction without repeating idle context", async () => {
		const f = fixture([recoveryRule()]);
		for (let i = 0; i < 5; i++) await completed(f, `failure-${i}`, true);
		const before = (await f.runtime.inspect("state", {}, f.ctx)) as { retainedGuidance: unknown[] };
		assert.equal(before.retainedGuidance.length, 1);
		await f.handlers.get("session_compact")?.({}, f.ctx);
		await f.handlers.get("turn_start")?.({}, f.ctx);
		assert.match((await f.contextText()) ?? "", /Three consecutive/);
		assert.equal(await f.contextEmitted(), undefined);
	});

	it("retains notices omitted by the shared projection byte bound", async () => {
		const a = recoveryRule();
		const b = recoveryRule();
		b.id = "second-guide";
		assert.ok(a.matcher.kind === "declarative" && a.matcher.language === "facts/v1");
		assert.ok(b.matcher.kind === "declarative" && b.matcher.language === "facts/v1");
		a.matcher = structuredClone(a.matcher);
		b.matcher = structuredClone(b.matcher);
		a.matcher.spec.action = { kind: "guide", text: "a".repeat(1500) };
		b.matcher.spec.action = { kind: "guide", text: "b".repeat(1500) };
		const f = fixture([a, b]);
		await completed(f, "first", true);
		await completed(f, "second", true);
		await completed(f, "third", true);
		assert.match((await f.contextText()) ?? "", /a{1500}/);
		assert.match((await f.contextText()) ?? "", /b{1500}/);
		assert.equal(await f.contextEmitted(), undefined);
	});

	it("counts the final flag rather than an earlier result error", async () => {
		const f = fixture([recoveryRule()]);
		await completed(f, "first", true);
		await f.call("patched", {});
		await f.result("patched", true);
		await f.finish("patched", false);
		await completed(f, "third", true);
		assert.equal(await f.contextEmitted(), undefined);
		assert.equal((await f.views())[0].count, 1);
	});

	it("uses a rolling strict age bound without expiring an already triggered notice", async (t) => {
		let now = Date.now();
		t.mock.method(Date, "now", () => now);
		const f = fixture([recoveryRule()], "enforce", undefined, false, "/unused", "sample", undefined, {
			now: () => now,
		});
		await completed(f, "old", true);
		now += DEFAULT_LIMITS.errorWindowMs;
		await completed(f, "new", true);
		assert.equal(await f.contextEmitted(), undefined);
		now += Math.floor(DEFAULT_LIMITS.errorWindowMs / 2) - 1;
		await completed(f, "pair", true);
		assert.equal(await f.contextEmitted(), undefined);
		now += Math.floor(DEFAULT_LIMITS.errorWindowMs / 2);
		await completed(f, "triple", true);
		now += DEFAULT_LIMITS.errorWindowMs * 2;
		assert.match((await f.contextText()) ?? "", /Three consecutive/);
		await completed(f, "fresh", true);
		assert.equal(await f.contextEmitted(), undefined);
	});

	it("ignores error-like success text, preflight failure, partial results, and duplicate endings", async () => {
		const f = fixture([recoveryRule()]);
		await f.call("unexecuted", {});
		await f.finish("unexecuted", true);
		await f.call("partial", {});
		await f.handlers.get("tool_execution_update")?.({}, f.ctx);
		await f.call("text", {});
		await f.runtime.toolResult(
			{
				type: "tool_result",
				toolName: "sample",
				toolCallId: "text",
				input: {},
				isError: false,
				content: [{ type: "text", text: "ERROR failed invalid" }],
				details: {},
			},
			f.ctx,
		);
		await f.finish("text", false);
		await completed(f, "failure", true);
		await f.finish("failure", true);
		assert.equal(await f.contextEmitted(), undefined);
		assert.equal((await f.views())[0].count, 1);
	});

	for (const mode of ["observe", "notice", "annotate", "enforce"] as const)
		it(`${mode}: completion guidance follows the effect matrix`, async () => {
			const f = fixture([recoveryRule()], mode);
			await completed(f, "first", true);
			await completed(f, "second", true);
			await completed(f, "third", true);
			const output = await f.project();
			assert.equal(output?.emitted !== undefined, mode === "annotate" || mode === "enforce");
		});

	for (const change of [
		"revision",
		"disable",
		"retire",
		"scope",
		"reset",
		"mode",
		"degraded",
		"tree",
		"shutdown",
		"reload",
	])
		it(`${change}: invalidates retained guidance`, async () => {
			const r = recoveryRule();
			const f = fixture([r]);
			await completed(f, "first", true);
			await completed(f, "second", true);
			switch (change) {
				case "revision":
					r.definition.revision = "fedcba654321";
					break;
				case "disable":
					r.override = {
						state: "disabled",
						reason: "test",
						againstDefinitionRevision: r.definition.revision,
						audit: { surface: "command", session: "session", model: null, at: new Date().toISOString() },
					};
					break;
				case "retire":
					r.definition.state = "retired";
					break;
				case "scope":
					r.definition.scope = { cwdPrefixes: ["/elsewhere"] };
					break;
				case "reset":
					f.runtime.reset([r.id], "operator reset");
					break;
				case "mode":
					f.setMode("observe");
					break;
				case "degraded":
					f.snapshot.health = { ...f.snapshot.health, status: "degraded" };
					break;
				case "tree":
					await f.handlers.get("session_tree")?.({}, f.ctx);
					break;
				case "shutdown":
					await f.handlers.get("session_shutdown")?.({}, f.ctx);
					break;
				default:
					await f.handlers.get("session_start")?.({ reason: change }, f.ctx);
			}
			assert.equal(await f.contextEmitted(), undefined);
			delete r.definition.scope;
			f.setMode("enforce");
			f.snapshot.health = { status: "ok", path: "rules.jsonl" };
			assert.equal(await f.contextEmitted(), undefined);
		});
});

describe("persistent context guidance placement", () => {
	type Message = Record<string, unknown>;
	const _notices = (messages: readonly Message[]) =>
		messages.filter((message) => {
			if (message.role !== "user" || !Array.isArray(message.content)) return false;
			return message.content.some(
				(block: { type?: string; text?: string }) =>
					block?.type === "text" && block.text?.startsWith("[policy]") === true,
			);
		});
});

describe("effective command checks", () => {});

describe("normalized execution plans", () => {});

describe("recorded call explanations", () => {
	it("preserves unknown CLI reason codes through preview, telemetry, and call explanation", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "policy-cli-explain-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const commandRule = rule("cli", {
			phase: "input",
			when: yes,
			action: { kind: "deny" },
			onUnavailable: "deny",
		});
		commandRule.matcher = {
			kind: "declarative",
			language: "command-shape/v1",
			onUnavailable: "deny",
			spec: { command: "git", cli: { profile: "git", subcommand: ["push"] }, anyFlags: ["--force", "-f"] },
		};
		const f = fixture([commandRule], "enforce", obj({ command: str() }, { open: true }), false, dir, "bash");
		const input = { command: "git push $FLAGS" };
		type Evaluation = { truth: string; unavailableReasons: string[] };
		const preview = (await f.runtime.inspect("preview", { tool: "bash", input }, f.ctx)) as {
			input: { denied: boolean; evaluations: Evaluation[] };
		};
		assert.equal(preview.input.denied, true);
		assert.equal(preview.input.evaluations[0].truth, "unknown");
		const reasons = preview.input.evaluations[0].unavailableReasons;
		assert.ok(reasons.length > 0);
		assert.ok(reasons.every((reason) => /^[a-z0-9.-]{1,80}$/.test(reason)));
		assert.equal((await f.call("unknown", input))?.block, true);
		await f.finish("unknown", true);
		await f.writer.close();
		await writeTelemetrySegment(dir, [JSON.stringify(f.records[0])]);
		const explained = (await f.runtime.inspect("explain", { id: "call:unknown" }, f.ctx)) as {
			records: Array<{ policy: { evaluations: Evaluation[] } }>;
		};
		assert.deepEqual(explained.records[0].policy.evaluations[0].unavailableReasons, reasons);
	});
	it("reads current-session unmatched calls and only approved metadata fields", async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "policy-explain-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const f = fixture(
			[
				rule("not-selected", {
					phase: "input",
					when: { op: "eq", path: ["tool"], value: "other" },
					action: { kind: "deny" },
					onUnavailable: "skip",
				}),
			],
			"observe",
			obj({}, { open: true }),
			false,
			dir,
		);
		await f.call("trace", {});
		await f.result("trace");
		await f.finish("trace");
		await f.writer.close();
		const record = { ...f.records[0], policy: { ...f.records[0].policy, rawInput: "unretained-example-marker" } };
		await writeTelemetrySegment(dir, [
			JSON.stringify(record),
			JSON.stringify({ ...record, session: "another-session" }),
		]);
		const explained = (await f.runtime.inspect("explain", { id: "call:trace" }, f.ctx)) as {
			records: Array<{
				session: string;
				classes: string[];
				policy: {
					evaluations: Array<{ truth: boolean }>;
					recordedCoverage: { evaluations: { total: number; omitted: number } };
				};
			}>;
		};
		assert.equal(explained.records.length, 1);
		assert.equal(explained.records[0].session, "session");
		assert.deepEqual(explained.records[0].classes, []);
		assert.deepEqual(explained.records[0].policy.evaluations, []);
		assert.deepEqual(explained.records[0].policy.recordedCoverage.evaluations, { total: 1, omitted: 0, irrelevant: 1 });
		assert.equal(JSON.stringify(explained).includes("unretained-example-marker"), false);
	});
});

describe("input transactions and modes", () => {
	it("applies the built-in schema check to an observed empty object", async () => {
		const schemaRule = PACKAGE_CATALOG.find((row) => row.id === "arguments.schema");
		assert.ok(schemaRule?.matcher.kind === "declarative" && schemaRule.matcher.language === "facts/v1");
		const f = fixture([rule(schemaRule.id, schemaRule.matcher.spec)], "enforce", obj({ name: str() }));
		const decision = await f.call("empty", {});
		assert.match(decision?.reason ?? "", /Rule arguments\.schema/);
		await f.writer.close();
	});
	it("evaluates unavailable input once without treating it as an empty object", async () => {
		const when = { not: { op: "exists" as const, path: ["input", "name"] } };
		for (const required of [false, true]) {
			const f = fixture([
				rule("missing.name", {
					phase: "input",
					inputView: "effective",
					when,
					action: { kind: "deny" },
					onUnavailable: required ? "deny" : "skip",
				}),
				rule("independent", {
					phase: "input",
					when: { op: "eq", path: ["tool"], value: "sample" },
					action: { kind: "guide", text: "Independent facts still match." },
					onUnavailable: "skip",
				}),
				rename(),
			]);
			const input = { old: `private-marker-${"x".repeat(300_000)}` };
			assert.equal((await f.call("large", input))?.block ?? false, required);
			assert.equal(Object.hasOwn(input, "old"), true);
			if (!required) await f.result("large");
			await f.finish("large", required);
			const emptyDecision = await f.call("empty", {});
			assert.ok(emptyDecision?.block);
			await f.runtime.toolEnd(
				{
					toolName: "sample",
					toolCallId: "empty",
					isError: true,
					result: { content: [{ type: "text", text: emptyDecision.reason }] },
				},
				f.ctx,
			);
			await f.writer.close();
			const [large, empty] = f.records;
			assert.equal(large.observationComplete, false);
			assert.equal(empty.observationComplete, true);
			const decisions = (record: PolicyRecord, id: string) => {
				const rows = record.policy?.evaluations as
					| { id: string; phase: string; truth: unknown; deny: boolean }[]
					| undefined;
				return rows?.filter((row) => row.id === id && row.phase === "input").map((row) => [row.truth, row.deny]);
			};
			assert.deepEqual(decisions(large, "missing.name"), [["unknown", required]]);
			assert.deepEqual(decisions(empty, "missing.name"), [[true, true]]);
			assert.deepEqual(decisions(large, "independent"), [[true, false]]);
			assert.deepEqual(large.policy?.corrections, []);
			assert.equal(JSON.stringify(f.records).includes("private-marker-"), false);
		}
	});
	it("retains explicit CLI unknown denial when the outer input exceeds snapshot bounds", async () => {
		for (const effect of ["block", "steer"] as const) {
			const commandRule = rule("cli-limit", {
				phase: "input",
				when: yes,
				action: { kind: "deny" },
				onUnavailable: "deny",
			});
			commandRule.definition.authority = "steer-or-block";
			commandRule.definition.effect = effect;
			commandRule.matcher = {
				kind: "declarative",
				language: "command-shape/v1",
				onUnavailable: "deny",
				spec: { command: "git", cli: { profile: "git", subcommand: ["push"] }, anyFlags: ["--force"] },
			};
			const f = fixture([commandRule], "enforce", obj({ command: str() }, { open: true }), false, "/unused", "bash");
			const denial = await f.call("oversize", { command: `git push ${"x".repeat(300000)}` });
			assert.equal(denial?.block === true, effect === "block");
			await f.writer.close();
		}
	});
	it("does not give unavailable input corrections authority when applicability is unknown", async () => {
		const correction = rule("inapplicable", {
			phase: "input",
			when: yes,
			action: { kind: "rename-key", path: [], from: "old", to: "name" },
			onUnavailable: "deny",
		});
		correction.definition.applicability = { op: "eq", path: ["input", "authorized"], value: true };
		const f = fixture([correction]);
		const input = { old: "x".repeat(300000) };
		assert.equal(await f.call("unknown-applicability", input), undefined);
		assert.ok(Object.hasOwn(input, "old"));
		await f.writer.close();
	});
	it("commits one schema-valid candidate and retains no private input in telemetry", async () => {
		const f = fixture([rename()]);
		const input = { old: "private-value" };
		assert.equal(await f.call("a", input), undefined);
		assert.deepEqual(input, { name: "private-value" });
		await f.result("a");
		await f.finish("a");
		await f.writer.close();
		assert.equal(f.records.length, 1);
		assert.doesNotMatch(JSON.stringify(f.records), /private-value|body/);
		assert.equal(f.records[0].policy?.inputCorrected, true);
	});
	it("blocks conflicts and invalid candidates without a partial input write", async () => {
		for (const records of [
			[
				rename(),
				rule("other", {
					phase: "input",
					when: yes,
					action: { kind: "rename-key", path: [], from: "old", to: "different" },
					onUnavailable: "skip",
				}),
			],
			[rename()],
		]) {
			const f = fixture(records, "enforce", obj({ old: str() }, { open: false }));
			const input = { old: "x" };
			assert.equal((await f.call("a", input))?.block, true);
			assert.deepEqual(input, { old: "x" });
			await f.writer.close();
		}
	});
	it("checks original prohibitions before corrections and effective prohibitions before commit", async () => {
		for (const inputView of ["original", "effective"] as const) {
			const denial = rule("deny", {
				phase: "input",
				inputView,
				when: { op: "exists", path: ["input", inputView === "original" ? "old" : "name"] },
				action: { kind: "deny" },
				onUnavailable: "skip",
			});
			const f = fixture([rename(), denial]);
			const input = { old: "x" };
			assert.equal((await f.call("a", input))?.block, true);
			assert.deepEqual(input, { old: "x" });
			await f.writer.close();
		}
	});
	for (const mode of ["observe", "notice", "annotate"] as const)
		it(`${mode} leaves arguments and error flags unchanged`, async () => {
			const assertion = rule("error", {
				phase: "result",
				when: { op: "eq", path: ["result", "details", "failed"], value: true },
				action: { kind: "assert-error" },
				onUnavailable: "skip",
			});
			const f = fixture([rename(), assertion], mode);
			const input = { old: "x" };
			assert.equal(await f.call("a", input), undefined);
			assert.deepEqual(input, { old: "x" });
			assert.equal(await f.result("a", false, { failed: true }), undefined);
			await f.finish("a", false, { failed: true });
			await f.writer.close();
			assert.equal(f.records[0].error, false);
			assert.equal(f.notifications.length > 0, mode === "notice");
		});
	it("distinguishes tool and context matches from enforcement in notice mode", async () => {
		const f = fixture([rename(), repeatableGuide()], "notice");
		const input = { old: "unchanged" };
		assert.equal(await f.call("a", input), undefined);
		assert.deepEqual(input, { old: "unchanged" });
		assert.equal(await f.contextText(), undefined);
		await f.result("a");
		await f.finish("a");
		await f.writer.close();
		assert.equal(f.notifications.length, 2);
		assert.match(f.notifications[0], /^Policy matched tool rules without enforcement: /);
		assert.equal(f.notifications[1], "Policy matched context rules without enforcement: context.guide");
		assert.deepEqual(f.noticeLevels, ["info", "info"]);
	});
	it("checks observational effective predicates against actual arguments", async () => {
		const denial = rule("effective", {
			phase: "input",
			inputView: "effective",
			when: { op: "exists", path: ["input", "name"] },
			action: { kind: "deny" },
			onUnavailable: "skip",
		});
		const f = fixture([rename(), denial], "observe");
		await f.call("a", { old: "x" });
		await f.result("a");
		await f.finish("a");
		await f.writer.close();
		const evaluations = f.records[0].policy?.evaluations as Array<{ id: string; truth: unknown }>;
		assert.equal(
			evaluations.find((e) => e.id === "effective"),
			undefined,
		);
		const coverage = f.records[0].policy?.coverage as { evaluations: { irrelevant: number } };
		assert.equal(coverage.evaluations.irrelevant, 1);
	});
	it("unavailable oversized input still honors required checks and preserves optional corrections", async () => {
		const input = { old: "x".repeat(262145) };
		const deny = rule("required", {
			phase: "input",
			when: { op: "eq", path: ["tool"], value: "sample" },
			action: { kind: "deny" },
			onUnavailable: "deny",
		});
		for (const mode of ["observe", "notice", "annotate", "enforce"] as const) {
			const f = fixture([deny], mode);
			assert.equal((await f.call("large", input))?.block, mode === "enforce" ? true : undefined);
			await f.writer.close();
		}
		const optional = fixture([rename()]);
		assert.equal(await optional.call("large", input), undefined);
		assert.equal(input.old.length, 262145);
		assert.equal(Object.hasOwn(input, "name"), false);
		await optional.writer.close();
	});
	it("degraded authority suppresses corrections and denials", async () => {
		const f = fixture([rename()]);
		f.snapshot.health.status = "degraded";
		const input = { old: "x" };
		assert.equal(await f.call("a", input), undefined);
		assert.deepEqual(input, { old: "x" });
		await f.writer.close();
	});
});

type RuntimeFixture = ReturnType<typeof fixture>;
type LifecyclePhase = "start" | "call" | "result" | "end" | "context";
async function prepareLifecyclePhase(f: RuntimeFixture, phase: LifecyclePhase, input: Record<string, unknown>) {
	if (phase === "call") await f.runtime.toolStart({ toolName: "sample", toolCallId: "deferred", args: input }, f.ctx);
	if (phase === "result" || phase === "end" || phase === "context") await f.call("deferred", input);
	if (phase === "end" || phase === "context") await f.result("deferred");
	if (phase === "context") await f.finish("deferred");
}
function invokeLifecyclePhase(f: RuntimeFixture, phase: LifecyclePhase, input: Record<string, unknown>) {
	if (phase === "start") return f.runtime.toolStart({ toolName: "sample", toolCallId: "deferred", args: input }, f.ctx);
	if (phase === "call")
		return f.runtime.toolCall({ type: "tool_call", toolName: "sample", toolCallId: "deferred", input }, f.ctx);
	if (phase === "result") return f.result("deferred", false, { failed: true });
	if (phase === "end") return f.finish("deferred");
	return f.project();
}
async function assertLifecycleSettled(f: RuntimeFixture, phase: LifecyclePhase, input: Record<string, unknown>) {
	if (phase === "start")
		assert.equal(
			((await f.runtime.inspect("health", {}, f.ctx)) as { observations: { pending: number } }).observations.pending,
			0,
		);
	if (phase === "call") assert.deepEqual(input, { old: "x" });
	assert.equal((await f.views()).find((view) => view.id === "guide")?.count, 0);
	assert.equal((await f.views()).find((view) => view.id === "guide")?.projected, 0);
	await f.writer.close();
	assert.equal(f.records.length, phase === "context" ? 1 : 0);
}

describe("asynchronous lifecycle boundaries", () => {
	for (const phase of ["start", "call", "result", "end", "context"] as const)
		it(`does not commit a stale ${phase} callback after a deferred registry read`, async () => {
			const f = fixture([
				rename(),
				guide(),
				rule("assertion", {
					phase: "result",
					when: { op: "eq", path: ["result", "details", "failed"], value: true },
					action: { kind: "assert-error" },
					onUnavailable: "skip",
				}),
			]);
			const input = { old: "x" };
			await prepareLifecyclePhase(f, phase, input);
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			f.setLoadGate(gate);
			const callback = invokeLifecyclePhase(f, phase, input);
			await f.handlers.get("session_tree")?.({}, f.ctx);
			release();
			assert.equal(await callback, undefined);
			f.setLoadGate(undefined);
			await assertLifecycleSettled(f, phase, input);
		});
});

describe("final observations and guidance", () => {
	it("pins complete folded data before replacement and gives the next call the new table", async () => {
		const correction = rule("folded", {
			phase: "input",
			when: yes,
			action: { kind: "substitute", path: ["name"], table: "values" },
			data: ["values"],
			onUnavailable: "skip",
		});
		const f = fixture([correction]);
		const binding: NamedData = {
			kind: "table",
			name: "values",
			collation: "ascii-case-insensitive",
			revision: "111122223333",
			source: "operator-file",
			capturedAt: Date.now() - 1000,
			rows: [{ key: "Lobby", value: "room-first" }],
		};
		f.snapshot.data.set("values", binding);
		const first = { name: "LOBBY" };
		await f.runtime.toolStart({ toolName: "sample", toolCallId: "first", args: first }, f.ctx);
		f.snapshot.data.set("values", {
			...binding,
			revision: "444455556666",
			rows: [{ key: "lobby", value: "room-next" }],
		});
		await f.runtime.toolCall({ type: "tool_call", toolName: "sample", toolCallId: "first", input: first }, f.ctx);
		assert.deepEqual(first, { name: "room-first" });
		const next = { name: "LoBbY" };
		await f.call("next", next);
		assert.deepEqual(next, { name: "room-next" });
		await f.finish("first");
		await f.finish("next");
		await f.writer.close();
		const revisions = f.records.map((record) => {
			const policy = record.policy as { dataSnapshots: Array<{ name: string; revision: string }> };
			return policy.dataSnapshots.find((entry) => entry.name === "values")?.revision;
		});
		assert.deepEqual(revisions, ["111122223333", "444455556666"]);
		assert.doesNotMatch(JSON.stringify(f.records), /room-first|room-next|LoBbY|Lobby/);
	});
	it("rolls back an earlier key repair when folded destination rows conflict", async () => {
		const key = rule("key", {
			phase: "input",
			when: yes,
			action: { kind: "rename-key", path: [], from: "old", to: "name" },
			onUnavailable: "skip",
		});
		const value = rule("value", {
			phase: "input",
			when: yes,
			action: { kind: "substitute", path: ["name"], table: "values" },
			data: ["values"],
			onUnavailable: "skip",
		});
		const f = fixture([key, value]);
		f.snapshot.data.set("values", {
			kind: "table",
			name: "values",
			collation: "ascii-case-insensitive",
			revision: "111122223333",
			source: "operator-file",
			capturedAt: 1,
			rows: [
				{ key: "Lobby", value: "room-a" },
				{ key: "lobby", value: "room-b" },
			],
		});
		const input = { old: "Lobby" };
		assert.equal((await f.call("collision", input))?.block, true);
		assert.deepEqual(input, { old: "Lobby" });
		await f.writer.close();
	});
	it("retains bounded pinned data identities and freshness without row payloads", async () => {
		const correction = rule("value.correction", {
			phase: "input",
			when: yes,
			action: { kind: "substitute", path: ["name"], table: "values" },
			data: ["values"],
			onUnavailable: "skip",
		});
		const missing = rule("missing.data", {
			phase: "completion",
			when: { op: "exists", path: ["outcome"] },
			action: { kind: "observe", label: "metadata" },
			data: ["absent"],
			onUnavailable: "skip",
		});
		const f = fixture([correction, missing]);
		f.snapshot.data.set("values", {
			kind: "table",
			name: "values",
			revision: "111122223333",
			source: "approved-values",
			capturedAt: Date.now() - 1000,
			maxAgeMs: 60000,
			rows: [{ key: "payload-input", value: "payload-output" }],
		});
		f.snapshot.data.set("unused", {
			kind: "table",
			name: "unused",
			revision: "444455556666",
			source: "approved-unused",
			capturedAt: Date.now() - 1000,
			rows: [{ key: "unused-key", value: "unused-value" }],
		});
		const input = { name: "payload-input" };
		await f.call("data", input);
		assert.deepEqual(input, { name: "payload-output" });
		const values = f.snapshot.data.get("values");
		assert.ok(values);
		f.snapshot.data.set("values", { ...values, revision: "aaaabbbbcccc" });
		await f.result("data");
		await f.finish("data");
		await f.writer.close();
		const policy = f.records[0].policy as {
			dataSnapshots: Array<{
				name: string;
				revision?: string;
				status: string;
				ageMs?: number;
				maxAgeMs?: number;
				snapshotAt?: number;
			}>;
			coverage: { dataSnapshots: { total: number; omitted: number } };
		};
		assert.equal(policy.dataSnapshots.find((row) => row.name === "values")?.revision, "111122223333");
		assert.equal(policy.dataSnapshots.find((row) => row.name === "unused")?.revision, "444455556666");
		assert.equal(policy.dataSnapshots.find((row) => row.name === "values")?.status, "ready");
		assert.equal(policy.dataSnapshots.find((row) => row.name === "values")?.maxAgeMs, 60000);
		assert.equal(typeof policy.dataSnapshots.find((row) => row.name === "values")?.snapshotAt, "number");
		assert.equal(typeof policy.dataSnapshots.find((row) => row.name === "values")?.ageMs, "number");
		assert.equal(policy.dataSnapshots.find((row) => row.name === "absent")?.status, "missing");
		assert.deepEqual(policy.coverage.dataSnapshots, { total: 3, omitted: 0 });
		assert.ok(Buffer.byteLength(JSON.stringify(policy.dataSnapshots)) <= 32768);
		assert.doesNotMatch(JSON.stringify(f.records), /payload-input|payload-output|unused-key|unused-value|aaaabbbbcccc/);
	});
	it("reports omitted named-data snapshots within the serialized byte bound", async () => {
		const rules = Array.from({ length: 100 }, (_, index) =>
			rule(`missing.rule${index}`, {
				phase: "completion",
				when: { op: "exists", path: ["outcome"] },
				action: { kind: "observe", label: "metadata" },
				onUnavailable: "skip",
				data: Array.from({ length: 16 }, (_, item) => `binding-${index}-${item}`),
			}),
		);
		const f = fixture(rules);
		await f.call("bounded", {});
		await f.result("bounded");
		await f.finish("bounded");
		await f.writer.close();
		const policy = f.records[0].policy as {
			dataSnapshots: unknown[];
			coverage: { dataSnapshots: { total: number; omitted: number } };
		};
		assert.equal(policy.coverage.dataSnapshots.total, 1600);
		assert.equal(policy.coverage.dataSnapshots.omitted, 1600 - policy.dataSnapshots.length);
		assert.ok(policy.coverage.dataSnapshots.omitted > 0);
		assert.ok(Buffer.byteLength(JSON.stringify(policy.dataSnapshots)) <= 32768);
	});
	it("corrects structural errors before stateless guidance and counts only the final end", async () => {
		const correction = rule("error", {
			phase: "result",
			when: { op: "eq", path: ["result", "details", "failed"], value: true },
			action: { kind: "assert-error" },
			onUnavailable: "skip",
		});
		const annotation = rule("annotation", {
			phase: "result",
			when: { op: "eq", path: ["result", "isError"], value: true },
			action: { kind: "guide", text: "Check the failed result." },
			onUnavailable: "skip",
			state: { observe: { op: "eq", path: ["outcome", "kind"], value: "execution-error" } },
		});
		const f = fixture([correction, annotation]);
		await f.call("a", {});
		const patch = await f.result("a", false, { failed: true });
		assert.equal(patch?.isError, true);
		const last = patch?.content?.at(-1);
		assert.match(last?.type === "text" ? last.text : "", /Check the failed result/);
		assert.equal(f.records.length, 0);
		assert.equal((await f.views()).find((v) => v.id === "annotation")?.count, 0);
		await f.finish("a", true, { failed: true });
		await f.finish("a", true, { failed: true });
		await f.writer.close();
		assert.equal(f.records.length, 1);
		assert.equal(f.records[0].outcome, "execution-error");
		assert.equal((await f.views()).find((v) => v.id === "annotation")?.count, 1);
	});
	it("records denial decisions separately when the host aborts before execution", async () => {
		const f = fixture([rule("deny", { phase: "input", when: yes, action: { kind: "deny" }, onUnavailable: "skip" })]);
		const denial = await f.call("a", {});
		assert.equal(denial?.block, true);
		const controller = new AbortController();
		controller.abort();
		await f.runtime.toolEnd(
			{
				toolName: "sample",
				toolCallId: "a",
				isError: true,
				result: { content: [{ type: "text", text: "Operation aborted" }] },
			},
			{ ...f.ctx, signal: controller.signal },
		);
		await f.writer.close();
		assert.equal(f.records[0].outcome, "unexecuted");
		assert.equal(f.records[0].abortRequested, true);
		assert.equal(f.records[0].errorKind, "aborted");
		assert.equal(f.records[0].blocked, undefined);
		assert.equal(f.records[0].policy?.decision, "deny");
	});
	it("does not infer an execution error cause from an abort request", async () => {
		const f = fixture([guide()]);
		await f.call("error", {});
		await f.result("error", true);
		const controller = new AbortController();
		controller.abort();
		await f.runtime.toolEnd(
			{
				toolName: "sample",
				toolCallId: "error",
				isError: true,
				result: { content: [{ type: "text", text: "Permission denied" }] },
			},
			{ ...f.ctx, signal: controller.signal },
		);
		await f.writer.close();
		assert.equal(f.records[0].outcome, "execution-error");
		assert.equal(f.records[0].abortRequested, true);
		assert.equal(f.records[0].errorKind, "other");
	});

	it("guides only when a configured alternative tool is active", async () => {
		const scoped = guide();
		if (scoped.matcher.kind !== "declarative" || scoped.matcher.language !== "facts/v1") assert.fail();
		scoped.matcher.spec.when = {
			all: [scoped.matcher.spec.when, { op: "eq", path: ["context", "tools", "alternative", "active"], value: true }],
		};
		const f = fixture([scoped]);
		await f.call("a", {});
		await f.result("a");
		await f.finish("a");
		assert.equal(await f.contextEmitted(), undefined);
		const tools = f.pi.getAllTools();
		f.pi.getAllTools = () => [...tools, { ...tools[0], name: "alternative" }];
		assert.equal(await f.contextEmitted(), undefined);
		f.pi.getActiveTools = () => ["sample", "alternative"];
		assert.match((await f.contextText()) ?? "", /Inspect the completed outcome/);
		await f.writer.close();
	});

	it("keeps unavailable tool catalogs unknown under negation", async () => {
		const scoped = guide();
		if (scoped.matcher.kind !== "declarative" || scoped.matcher.language !== "facts/v1") assert.fail();
		scoped.matcher.spec.when = { not: { op: "exists", path: ["context", "tools", "alternative"] } };
		const f = fixture([scoped]);
		f.pi.getAllTools = () => {
			throw new Error("catalog unavailable");
		};
		assert.equal(await f.contextEmitted(), undefined);
		assert.equal((await f.views())[0].projected, 0);
		await f.writer.close();
	});

	it("combines completed count, text volume, and distinct turns for context guidance", async () => {
		const scoped = guide();
		if (scoped.matcher.kind !== "declarative" || scoped.matcher.language !== "facts/v1") assert.fail();
		scoped.matcher.spec.when = {
			all: [
				{ op: "gte", path: ["state", "count"], value: 2 },
				{ op: "gte", path: ["state", "total"], value: 8 },
				{ op: "gte", path: ["state", "turns"], value: 2 },
			],
		};
		scoped.matcher.spec.state = { observe: success, totalPath: ["outcome", "preGuidanceBytes"], once: "period" };
		const f = fixture([scoped]);
		await f.handlers.get("turn_start")?.({}, f.ctx);
		await f.call("a", {});
		await f.result("a");
		await f.finish("a");
		assert.equal(await f.contextEmitted(), undefined);
		await f.handlers.get("turn_start")?.({}, f.ctx);
		await f.call("b", {});
		await f.result("b");
		await f.finish("b");
		assert.match((await f.contextText()) ?? "", /Inspect the completed outcome/);
		await f.writer.close();
		assert.equal(f.records[0].outputBytes, 4);
	});

	it("renders unavailable aggregate metrics explicitly in state inspection", async () => {
		const metric = rule("metric", {
			phase: "completion",
			when: { op: "exists", path: ["outcome"] },
			action: { kind: "observe", label: "amount" },
			onUnavailable: "skip",
			state: { observe: success, totalPath: ["result", "details", "amount"] },
		});
		const f = fixture([metric]);
		await f.call("a", {});
		await f.result("a");
		await f.finish("a");
		const text = JSON.stringify(await f.runtime.inspect("state", {}, f.ctx));
		assert.match(text, /"total":"unavailable"/);
		assert.match(text, /"turnTotal":"unavailable"/);
		await f.writer.close();
	});

	it("preserves unknown preflight outcomes rather than claiming an execution failure", async () => {
		const f = fixture([guide()]);
		await f.runtime.toolStart({ toolName: "sample", toolCallId: "a", args: {} }, f.ctx);
		await f.finish("a", true);
		await f.writer.close();
		assert.equal(f.records[0].outcome, "unexecuted");
		assert.equal(f.records[0].observationComplete, false);
		assert.equal((await f.views())[0].count, 0);
	});
	it("counts selected completions in order and projects grouped context without an extra turn", async () => {
		const f = fixture([guide()]);
		await f.call("first", {});
		await f.call("second", {});
		await f.result("second");
		await f.finish("second");
		assert.equal((await f.views())[0].count, 1);
		await f.result("first");
		await f.finish("first");
		assert.match((await f.contextText()) ?? "", /Inspect the completed outcome/);
		assert.equal(await f.contextEmitted(), undefined);
		await f.writer.close();
		assert.deepEqual(
			f.records.map((r) => r.callId),
			["second", "first"],
		);
		assert.equal((await f.views())[0].projected, 1);
	});
	it("ignores completion state and result effects after reset or semantic revision", async () => {
		for (const change of ["reset", "revision", "disable"]) {
			const f = fixture([guide(), rename()]);
			await f.call("a", { old: "x" });
			if (change === "reset") f.runtime.reset(undefined, "operator reset");
			else if (change === "revision") {
				const record = f.snapshot.records.get("guide");
				assert.ok(record);
				record.definition.revision = "abcdef123456";
			} else {
				const record = f.snapshot.records.get("guide");
				assert.ok(record);
				record.override = {
					state: "disabled",
					reason: "test",
					againstDefinitionRevision: "123456abcdef",
					audit: { surface: "command", session: "session", model: null, at: new Date().toISOString() },
				};
			}
			await f.result("a");
			await f.finish("a");
			assert.equal((await f.views()).find((v) => v.id === "guide")?.count ?? 0, 0);
			await f.writer.close();
		}
	});
	it("preserves observations across compaction and resets on tree navigation", async () => {
		const f = fixture([guide()]);
		await f.call("a", {});
		await f.result("a");
		await f.finish("a");
		assert.equal(f.handlers.has("session_compact"), true);
		assert.equal((await f.views())[0].count, 1);
		await f.handlers.get("session_compact")?.({}, f.ctx);
		assert.equal((await f.views())[0].count, 1);
		await f.handlers.get("session_tree")?.({}, f.ctx);
		assert.equal((await f.views())[0].count, 0);
		assert.equal((await f.views())[0].resetReason, "tree");
		await f.writer.close();
	});
	it("preview does not count outcomes or consume guidance eligibility", async () => {
		const f = fixture([guide(), rename()]);
		await f.call("a", {});
		await f.result("a");
		await f.finish("a");
		const before = await f.views();
		const input = { old: "x" };
		const preview = await f.runtime.inspect("preview", { tool: "sample", input, result: { isError: false } }, f.ctx);
		assert.deepEqual(await f.views(), before);
		assert.deepEqual(input, { old: "x" });
		assert.equal((preview as { stateAdvanced: boolean }).stateAdvanced, false);
		assert.match((await f.contextText()) ?? "", /Inspect the completed outcome/);
		await f.writer.close();
	});
	it("terminal identifier rollover does not disable result corrections", async () => {
		const f = fixture([
			rule("error", {
				phase: "result",
				when: { op: "eq", path: ["result", "details", "failed"], value: true },
				action: { kind: "assert-error" },
				onUnavailable: "skip",
			}),
		]);
		for (let index = 0; index < 8194; index++) {
			const id = `c${index}`;
			await f.call(id, {});
			assert.equal((await f.result(id, false, { failed: true }))?.isError, true);
			await f.finish(id, true);
		}
		const health = (await f.runtime.inspect("health", {}, f.ctx)) as {
			observations: { incomplete: number; recentCompletedIds: number };
		};
		assert.equal(health.observations.incomplete, 0);
		assert.equal(health.observations.recentCompletedIds, 8192);
		await f.writer.close();
		assert.equal(f.records.length, 8194);
	});
	it("writer failure does not cancel later approved mechanisms", async () => {
		const f = fixture([rename()], "enforce", undefined, true);
		await f.call("first", { old: "x" });
		await f.result("first");
		await f.finish("first");
		await f.writer.close();
		assert.deepEqual(f.failures, ["disk unavailable"]);
		const input = { old: "y" };
		await f.call("second", input);
		assert.deepEqual(input, { name: "y" });
	});
});

test("prepares the registered schema at each tool boundary", async () => {
	const schema: Record<string, unknown> = { type: "object", additionalProperties: true };
	const gate = rule("schema.gate", {
		phase: "input",
		selector: { tools: ["sample"] },
		when: { op: "eq", path: ["schema", "valid"], value: false },
		action: { kind: "deny" },
		onUnavailable: "skip",
	});
	const f = fixture([gate], "enforce", schema);
	assert.equal(await f.call("allowed", { extra: true }), undefined);
	schema.additionalProperties = false;
	const denied = await f.call("denied", { extra: true });
	assert.equal(denied?.block, true);
	await f.writer.close();
});

describe("telemetry writer lifecycle", () => {
	it("reads current writer pressure, recovery, and cumulative loss counts in ordinary health", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const f = fixture([], "observe", obj({}, { open: true }), false, "/unused", "sample", gate);
		await f.call("trace", {});
		await f.finish("trace");
		await new Promise((resolve) => setImmediate(resolve));
		const row = f.records[0];
		assert.ok(row);
		for (let index = 1; index < TELEMETRY_QUEUE_RECORDS; index++) assert.equal(f.writer.enqueue(row), true);
		assert.equal(f.writer.enqueue(row), false);
		const health = async () =>
			(await f.runtime.inspect("health", {}, f.ctx)) as { telemetry: ReturnType<PolicyWriter["health"]> };
		assert.deepEqual((await health()).telemetry, f.writer.health());
		assert.equal(f.writer.health().state, "pressure");
		release();
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual((await health()).telemetry, f.writer.health());
		assert.equal(f.writer.health().state, "ok");
		assert.equal(f.writer.health().lostRecords, 1);
		assert.ok(f.writer.health().lostBytes > 0);
		await f.writer.close();
	});

	it("closes the writer on shutdown, drains accepted records, and refuses later ones", async () => {
		const f = fixture([], "observe", obj({}, { open: true }));
		await f.call("trace", {});
		await f.finish("trace");
		const accepted = f.records.length;
		assert.ok(accepted > 0);
		await f.handlers.get("session_shutdown")?.({}, f.ctx);
		assert.equal(f.records.length, accepted, "shutdown waits for the accepted batch");
		assert.equal(f.writer.enqueue({ ...f.records[0], callId: "late" }), false);
		await f.handlers.get("session_shutdown")?.({}, f.ctx);
		assert.equal(f.records.length, accepted);
	});
});

describe("telemetry health reporting", () => {
	async function holdTelemetryLock(t: TestContext, dir: string) {
		const telemetry = join(dir, "telemetry");
		await mkdir(telemetry, { mode: 0o700 });
		const held = await open(
			join(telemetry, TELEMETRY_LOCK_FILE),
			constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | 0x20, // macOS O_EXLOCK
			0o600,
		);
		t.after(() => held.close());
		return held;
	}

	async function reporting(t: TestContext, setup: (dir: string) => Promise<void>, hasUI = true) {
		const dir = await mkdtemp(join(tmpdir(), "policy-health-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		await chmod(dir, 0o700);
		await setup(dir);
		const terminal: string[] = [];
		t.mock.method(console, "warn", (...args: unknown[]) => {
			terminal.push(args.join(" "));
		});
		t.mock.method(process.stderr, "write", (chunk: unknown) => {
			terminal.push(String(chunk));
			return true;
		});
		const notifications: Array<{ text: string; level: string }> = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const ctx = {
			mode: hasUI ? "tui" : "print",
			hasUI,
			cwd: "/project",
			model: { provider: "test", id: "model" },
			sessionManager: SessionManager.inMemory("/project", { id: "session" }),
			getSystemPrompt: () => "",
			ui: { notify: (text: string, level: string) => notifications.push({ text, level }) },
		} as unknown as ExtensionContext;
		const pi = {
			getAllTools: () => [{ name: "sample", parameters: obj({}, { open: true }) }],
			getActiveTools: () => ["sample"],
			appendEntry: () => {},
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		} as unknown as ExtensionAPI;
		const snapshot: RuleSnapshot = {
			records: new Map(),
			pending: [],
			data: new Map(),
			health: { status: "ok", path: "rules.jsonl" },
		};
		const runtime: PolicyRuntime = new PolicyRuntime(
			pi,
			async () => {
				runtime.sync(snapshot);
				return snapshot;
			},
			() => "observe",
			dir,
		);
		runtime.sync(snapshot);
		runtime.attach();
		const run = async (id: string) => {
			await runtime.toolStart({ toolName: "sample", toolCallId: id, args: {} }, ctx);
			await runtime.toolCall({ type: "tool_call", toolName: "sample", toolCallId: id, input: {} }, ctx);
			await runtime.toolEnd(
				{ toolName: "sample", toolCallId: id, isError: false, result: { content: [{ type: "text", text: "body" }] } },
				ctx,
			);
		};
		const close = () => handlers.get("session_shutdown")?.({}, ctx);
		const health = async () => ((await runtime.inspect("health", {}, ctx)) as { telemetry: TelemetryHealth }).telemetry;
		return { dir, run, close, health, notifications, terminal };
	}

	it("warns once with the lock path when a held lock makes every batch drop", async (t) => {
		const f = await reporting(t, async (dir) => {
			await holdTelemetryLock(t, dir);
		});
		await f.run("first");
		await f.run("second");
		await f.close();
		const health = await f.health();
		assert.equal(health.state, "pressure");
		assert.equal(health.lostRecords, 2);
		assert.equal(f.notifications.length, 1);
		assert.equal(f.notifications[0].level, "warning");
		assert.match(
			f.notifications[0].text,
			/^Policy rules still apply after telemetry dropped 1 record while a writer holds .*telemetry\/\.telemetry-writer\.lock\.$/,
		);
		assert.deepEqual(f.terminal, []);
	});

	it("reports a permanent failure once through the session UI and never writes to the terminal", async (t) => {
		const f = await reporting(t, (dir) => writeFile(join(dir, "telemetry"), "", { mode: 0o600 }));
		await f.run("first");
		await f.close();
		assert.equal((await f.health()).state, "failed");
		assert.equal(f.notifications.length, 1);
		assert.equal(f.notifications[0].level, "error");
		assert.match(f.notifications[0].text, /^Policy rules still apply after telemetry persistence stopped: [^\r\n]+$/);
		assert.deepEqual(f.terminal, []);
	});

	it("writes a permanent failure to stderr when the session has no UI", async (t) => {
		const f = await reporting(t, (dir) => writeFile(join(dir, "telemetry"), "", { mode: 0o600 }), false);
		await f.run("first");
		await f.close();
		assert.deepEqual(f.notifications, []);
		assert.equal(f.terminal.length, 1);
		assert.match(f.terminal[0], /^\[policy\] Telemetry persistence stopped: .*\n$/);
	});
});
