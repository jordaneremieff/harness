import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import registerRegistry, { RegistryParams, readSnapshot } from "./index.ts";

const sourceInfo = {
	path: "/fixtures/SKILL.md",
	source: "fixture",
	scope: "temporary" as const,
	origin: "top-level" as const,
};
const context = {
	...({ cwd: "/fixtures", mode: "rpc", hasUI: true, isProjectTrusted: () => true } as ExtensionContext),
	tools: [],
	executeTool: async () => {
		throw new Error("Unexpected nested tool call");
	},
} satisfies ExtensionToolContext;

function handlerFor(
	handlers: Map<string, (event: Record<string, unknown>) => Promise<void>>,
	name: string,
): (event: Record<string, unknown>) => Promise<void> {
	const handler = handlers.get(name);
	assert.ok(handler, `handler ${name}`);
	return handler;
}
function fixture() {
	const handlers = new Map<string, (event: Record<string, unknown>) => Promise<void>>();
	const registeredNames: string[] = [];
	const emissions: Array<{ channel: string; data: unknown }> = [];
	let tool: ToolDefinition<typeof RegistryParams, Record<string, unknown>> | undefined;
	const pi = {
		on: (event: string, handler: (event: Record<string, unknown>) => Promise<void>) => {
			handlers.set(event, handler);
		},
		events: {
			emit: (channel: string, data: unknown) => {
				emissions.push({ channel, data });
			},
			on: () => () => {},
		},
		registerTool: (value: NonNullable<typeof tool>) => {
			registeredNames.push(value.name);
			tool = value;
		},
		getAllTools: () => ["one", "two"].map((name) => ({ name, sourceInfo })),
		getActiveTools: () => ["one"],
		getCommands: () => [{ name: "skill:example", source: "skill", sourceInfo }],
	} as unknown as ExtensionAPI;
	registerRegistry(pi);
	assert.deepEqual(registeredNames, ["registry"]);
	assert.ok(tool);
	return { pi, handlers, tool, emissions };
}

describe("Pi adapter", () => {
	it("rejects invalid selectors before read access to the ordinary host", async () => {
		const { pi, tool } = fixture();
		let reads = 0;
		const all = pi.getAllTools;
		pi.getAllTools = () => {
			reads++;
			return all();
		};
		for (const params of [{ kind: "model", contains: "sample" }, { cursor: "malformed" }] as const) {
			const result = await tool.execute("invalid", params, undefined, undefined, context);
			assert.equal(result.details?.outcome, "invalid_arguments");
		}
		assert.equal(reads, 0);
	});

	it("flags invalid queries but preserves structured data and limited-coverage status", async () => {
		const { tool } = fixture();
		const invalid = await tool.execute("invalid", { cursor: "malformed" }, undefined, undefined, context);
		assert.equal(invalid.details?.outcome, "invalid_arguments");
		assert.equal(invalid.isError, true);
		assert.deepEqual(invalid.structuredContent, JSON.parse(JSON.stringify(invalid.details)));
		for (const [params, outcome] of [
			[{ kind: "tool", name: "absent" }, "missing"],
			[{ kind: "setting" }, "unavailable"],
		] as const) {
			const result = await tool.execute("coverage", params, undefined, undefined, context);
			assert.equal(result.details?.outcome, outcome);
			assert.equal(result.isError, false);
		}
		const partialContext = {
			...context,
			modelRegistry: {
				getAll: () => [],
				getAvailable: () => [],
				getError: () => "catalogue error",
				getRegisteredProviderIds: () => [],
			},
		} as unknown as ExtensionToolContext;
		const partial = await tool.execute("partial", { kind: "model" }, undefined, undefined, partialContext);
		assert.equal(partial.details?.outcome, "partial");
		assert.equal(partial.isError, false);
	});
	it("emits one durable contribution for the entrypoint path", () => {
		const emissions = fixture().emissions.filter((emission) => emission.channel === "durable:contribution");
		assert.equal(emissions.length, 1);
		assert.equal(emissions[0].channel, "durable:contribution");
		const contribution = emissions[0].data as { name?: string; source?: string; create?: unknown };
		assert.equal(contribution.name, "registry");
		assert.equal(contribution.source, fileURLToPath(new URL("./index.ts", import.meta.url)));
		assert.equal(typeof contribution.create, "function");
	});
	it("registers the tool and executes without a UI or model", async () => {
		const { tool } = fixture();
		assert.equal(tool.name, "registry");
		assert.equal(tool.exposure, "deferred");
		assert.equal(tool.label, "Registry");
		assert.ok(tool.description.trim().length > 0);
		assert.ok(tool.promptSnippet?.trim().length);
		assert.ok(tool.promptGuidelines?.length);
		assert.ok(tool.promptGuidelines?.every((guideline) => guideline.includes("registry")));
		assert.match(tool.description, /chat model catalog/);
		assert.match(tool.promptSnippet, /chat models/);
		assert.match(
			JSON.stringify(RegistryParams.properties.kind),
			/"description":"Resource kind\. model queries chat models only/,
		);
		const result = await tool.execute("lookup", {}, undefined, undefined, { ...context, hasUI: false });
		assert.equal(result.details?.outcome, "host_summary");
		assert.equal(result.content[0].type, "text");
		if (result.content[0].type === "text") assert.match(result.content[0].text, /^registry outcome=host_summary\n/);
		assert.equal((RegistryParams as unknown as Record<string, unknown>).additionalProperties, false);
	});
	it("reads fresh context only for a valid host summary, never for resource pages", async () => {
		const { tool } = fixture();
		let calls = 0;
		let tokens: number | null = 7500;
		const ctx = {
			...context,
			model: { provider: "fixture", id: "selected" } as NonNullable<ExtensionContext["model"]>,
			thinkingLevel: "high",
			getContextUsage: () => {
				calls += 1;
				return { tokens, contextWindow: 10000, percent: tokens === null ? null : tokens / 100 };
			},
		} satisfies ExtensionToolContext;
		const first = await tool.execute("host", {}, undefined, undefined, ctx);
		assert.ok(first.details);
		assert.equal((first.details.context as { tokens: number }).tokens, 7500);
		assert.match(JSON.stringify(first.content), /not a safe remaining budget/);
		tokens = null;
		const second = await tool.execute("host", {}, undefined, undefined, ctx);
		assert.ok(second.details);
		assert.equal((second.details.context as { state: string }).state, "unknown");
		assert.equal(calls, 2);
		const page = await tool.execute("page", { kind: "tool", limit: 1 }, undefined, undefined, ctx);
		await tool.execute("page", { cursor: page.details?.cursor as string }, undefined, undefined, ctx);
		await tool.execute("invalid", { kind: "invalid" } as never, undefined, undefined, ctx);
		assert.equal(calls, 2);
	});
	it("copies selected observation metadata and clears it at both lifecycle boundaries", async () => {
		const { tool, handlers } = fixture();
		await handlerFor(handlers, "session_start")({});
		const options = {
			cwd: "/fixtures",
			customPrompt: "private prompt",
			appendSystemPrompt: "private append",
			contextFiles: [{ path: "/fixtures/AGENTS.md", content: "private context" }],
			selectedTools: ["one"],
			skills: [
				{
					name: "example",
					filePath: sourceInfo.path,
					baseDir: "/fixtures",
					disableModelInvocation: true,
					sourceInfo: { ...sourceInfo },
				},
			],
		};
		await handlerFor(handlers, "before_agent_start")({ systemPromptOptions: options, prompt: "private event" });
		options.skills[0].disableModelInvocation = false;
		options.skills[0].sourceInfo.path = "/changed";
		const result = await tool.execute("lookup", { name: "example" }, undefined, undefined, context);
		assert.ok(result.details);
		assert.equal((result.details.records as { modelInvocable: { value: boolean } }[])[0].modelInvocable.value, false);
		assert.doesNotMatch(JSON.stringify(result), /private prompt|private append|private context|private event/);
		await handlerFor(handlers, "session_shutdown")({});
		const stopped = await tool.execute("lookup", {}, undefined, undefined, context);
		assert.equal(stopped.details?.outcome, "cancelled");
		await handlerFor(handlers, "session_start")({});
		const restarted = await tool.execute("lookup", {}, undefined, undefined, context);
		assert.equal(restarted.details?.observed, false);
	});
	it("retains the ordinary observation time until the next prompt-input event", async (t) => {
		const { tool, handlers } = fixture();
		let clock = 1000;
		t.mock.method(Date, "now", () => clock);
		const options = {
			cwd: "/fixtures",
			contextFiles: [{ path: "/fixtures/AGENTS.md", content: "private context" }],
			skills: [{ name: "example", filePath: sourceInfo.path, baseDir: "/fixtures", sourceInfo }],
		};
		await handlerFor(handlers, "before_agent_start")({ systemPromptOptions: options });
		clock = 2000;
		const result = await tool.execute("skill", { kind: "skill" }, undefined, undefined, context);
		assert.ok(result.details);
		const skill = (
			result.details.records as { at: number; modelInvocable: { at: number }; baseDir: { at: number } }[]
		)[0];
		assert.equal(skill.at, 2000);
		assert.equal(skill.modelInvocable.at, 1000);
		assert.equal(skill.baseDir.at, 1000);
		const paths = await tool.execute("paths", { kind: "context_file" }, undefined, undefined, context);
		assert.ok(paths.details);
		assert.equal((paths.details.records as { at: number }[])[0].at, 1000);
		await handlerFor(handlers, "before_agent_start")({ systemPromptOptions: options });
		const refreshed = await tool.execute("paths", { kind: "context_file" }, undefined, undefined, context);
		assert.ok(refreshed.details);
		assert.equal((refreshed.details.records as { at: number }[])[0].at, 2000);
	});
	it("invalidates a cursor across both reset and fresh extension instances", async () => {
		const first = fixture();
		const result = await first.tool.execute("lookup", { kind: "tool", limit: 1 }, undefined, undefined, context);
		const cursor = result.details?.cursor as string;
		assert.equal(typeof cursor, "string");
		await handlerFor(first.handlers, "session_start")({});
		const reset = await first.tool.execute("lookup", { cursor }, undefined, undefined, context);
		assert.equal(reset.details?.outcome, "stale_cursor");
		const second = fixture();
		const fresh = await second.tool.execute("lookup", { cursor }, undefined, undefined, context);
		assert.equal(fresh.details?.outcome, "stale_cursor");
	});
	it("does not probe host metadata after cancellation", async () => {
		const { tool, pi, handlers } = fixture();
		const probes: string[] = [];
		pi.getAllTools = () => {
			probes.push("tools");
			return [];
		};
		pi.getActiveTools = () => {
			probes.push("active");
			return [];
		};
		pi.getCommands = () => {
			probes.push("commands");
			return [];
		};
		const ctx = new Proxy(context, {
			get(target, key, receiver) {
				probes.push(String(key));
				return Reflect.get(target, key, receiver);
			},
		});
		const result = await tool.execute("cancelled", { kind: "model" }, AbortSignal.abort(), undefined, ctx);
		assert.equal(result.details?.outcome, "cancelled");
		assert.equal(result.isError, true);
		assert.deepEqual(result.structuredContent, JSON.parse(JSON.stringify(result.details)));
		assert.deepEqual(probes, []);
		await handlerFor(handlers, "session_shutdown")({});
		const stopped = await tool.execute("stopped", { kind: "model" }, undefined, undefined, ctx);
		assert.equal(stopped.details?.outcome, "cancelled");
		assert.equal(stopped.isError, true);
		assert.deepEqual(probes, []);
	});
	it("reports each failed host accessor independently", () => {
		const { pi } = fixture();
		pi.getAllTools = () => {
			throw new Error("tool surface unavailable");
		};
		pi.getActiveTools = () => {
			throw new Error("active surface unavailable");
		};
		const snapshot = readSnapshot(pi, null, 1);
		assert.deepEqual(snapshot.availability, { tools: false, activeTools: false, commands: true });
		pi.getCommands = () => {
			throw new Error("commands unavailable");
		};
		assert.equal(readSnapshot(pi, null, 1).availability.commands, false);
	});
});
