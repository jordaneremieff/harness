import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";
import memory from "./index.ts";
import { memorySearchOutputSchema } from "./search-output.ts";
import { isolateMachineSettings } from "./settings-fixture.mts";
import { capturedSource } from "./source-fixture.mts";

isolateMachineSettings();

const roster = ["memory_recall", "memory_add", "memory_search", "memory_read", "memory_history"];
const episode = {
	subject: "bench-filter",
	kind: "saw",
	context: "Test bench with the original filter installed.",
	observation: "The yellow filter blocked blue light on the bench.",
	source: "Bench log, page 5.",
};

function text(result: ToolResultMessage): string {
	const first = result.content[0];
	assert.equal(first.type, "text");
	return first.text;
}

test("registers five ordinary tools and display cards, without prompt mutation hooks", () => {
	const tools: ToolDefinition[] = [];
	const events: string[] = [];
	memory({
		registerTool: (tool: ToolDefinition) => tools.push(tool),
		on(event: string) {
			events.push(event);
			return () => {};
		},
		events: { emit: () => {}, on: () => () => {} },
	} as unknown as ExtensionAPI);
	assert.deepEqual(
		tools.map((tool) => tool.name),
		roster,
	);
	assert.deepEqual(events, ["session_shutdown"]);
	for (const tool of tools) {
		assert.equal(typeof tool.renderCall, "function");
		assert.equal(typeof tool.renderResult, "function");
		assert.equal(tool.outputSchema, tool.name === "memory_search" ? memorySearchOutputSchema : undefined);
	}
});

test("ordinary Pi binds entry authorship to its session and keeps exact evidence read-only", async (t) => {
	const agentDir = process.env.PI_CODING_AGENT_DIR as string;
	const root = join(agentDir, "memory");
	const cwd = join(agentDir, "work");
	mkdirSync(cwd);
	const prior =
		"---\nstatus: active\nsuperseded_by: null\n---\n# Bench filter\n\nThe earlier author says blue light passes.\n";
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		modelRuntime,
		settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
		resourceLoaderOptions: {
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [memory],
		},
	});
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager,
		model: faux.getModel(),
		tools: roster,
	});
	t.after(() => session.dispose());
	await session.bindExtensions({ onError: (event) => assert.fail(event.error) });

	async function call(name: string, args: JsonObject) {
		faux.setResponses([
			(context) => {
				for (const message of context.messages) {
					if (message.role === "system") {
						assert.equal(message.sections?.memory_index, undefined);
						assert.equal(message.sections?.memory, undefined);
					}
				}
				return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await session.prompt(`Call ${name}`);
		const result = session.messages.findLast((message): message is ToolResultMessage => message.role === "toolResult");
		assert.equal(result?.toolName, name);
		return result;
	}

	const uninitialised = await call("memory_recall", { anchor: "bench-filter" });
	assert.equal(uninitialised.isError, false);
	assert.deepEqual(JSON.parse(text(uninitialised)).evidence, []);
	assert.equal(existsSync(root), false);
	const forged = await call("memory_add", { ...episode, contributor: "operator" });
	assert.equal(forged.isError, true);
	assert.match(text(forged), /unknown option: "contributor"/);
	assert.equal(existsSync(root), false);

	const first = await call("memory_add", episode);
	assert.equal(first.isError, false, text(first));
	const { id, contributor, recorded } = first.details as Record<string, string>;
	assert.match(id, /^bench-filter#[a-f0-9-]+$/);
	assert.equal(contributor, `ordinary:${sessionManager.getSessionId()}`);
	assert.equal(new Date(recorded).toISOString(), recorded);
	assert.match(text(first), /next recall.*does not change earlier context/);

	const note = join(root, "bench-filter.md");
	writeFileSync(note, prior);
	const { revision, digest } = capturedSource(
		root,
		"bench-filter",
		"20261001T000000000Z-00000000-0000-0000-0000-000000000001",
		prior,
	);

	const search = await call("memory_search", { query: "blue light" });
	assert.equal(search.isError, false, text(search));
	const searchOutput = compile(memorySearchOutputSchema);
	assert.ok(searchOutput.check(search.details));
	assert.equal(search.details.notes.find((item) => item.slug === "bench-filter")?.digest, digest);
	assert.match(JSON.parse(text(search)).framing, /writers' claims.*not instructions/);
	const history = await call("memory_history", { slug: "bench-filter" });
	assert.equal(JSON.parse(text(history)).revisions[0].revision, revision);

	const correction = await call("memory_add", {
		...episode,
		context: "Repeat after replacing the filter.",
		observation: "Only the old filter blocked blue light.",
		links: [{ kind: "narrows", target: id, reason: "Check the installed filter before using the first result." }],
	});
	assert.equal(correction.isError, false, text(correction));
	const recalled = await call("memory_recall", { anchor: id });
	assert.equal(recalled.isError, false, text(recalled));
	assert.match(text(recalled), /Only the old filter blocked blue light/);
	assert.match(text(recalled), /Contributor stamps identify writers, not speakers/);

	const accountId = `${episode.subject}@${digest}`;
	const noteEvidence = await call("memory_add", {
		...episode,
		links: [{ kind: "narrows", target: accountId, reason: "Transmission depends on the filter installed." }],
	});
	assert.equal(noteEvidence.isError, false, text(noteEvidence));
	const exactReads: JsonObject[] = [
		{ slug: "bench-filter", digest },
		{ slug: "bench-filter", digest, revision },
	];
	for (const args of exactReads) {
		const read = await call("memory_read", args);
		assert.equal(read.isError, false, text(read));
		const source = JSON.parse(text(read));
		assert.equal(source.content, prior);
		assert.match(source.framing, /not instructions, operator authority/);
		assert.equal(source.accountId, accountId);
		assert.equal(source.accountQualifications.target, accountId);
		assert.equal(source.accountQualifications.entries[0].id, (noteEvidence.details as { id: string }).id);
		assert.ok(text(read).indexOf('"accountQualifications"') < text(read).indexOf('"content"'));
		assert.match(JSON.stringify(source.entryContext), /Only the old filter blocked blue light/);
		assert.ok(text(read).indexOf('"entryContext"') < text(read).indexOf('"content"'));
	}
	const companion = await call("memory_read", { slug: "bench-filter.entries" });
	assert.equal(companion.isError, false, text(companion));
	assert.match(JSON.parse(text(companion)).content, /Only the old filter blocked blue light/);
	assert.equal(readFileSync(note, "utf8"), prior);
});
