import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { compile } from "@earendil-works/pi-schema";
import { access } from "./access.ts";
import { readUsageReport, type OverviewRow } from "./usage.ts";
import { FRAME_CHECK, JUDGMENT_REQUEST_MESSAGE } from "./commands.ts";
import { DraftInputError, MAX_DRAFT_CHARACTERS, READING_SYSTEM_PROMPT, splitDraft } from "./draft.ts";

const hostRoot = process.env.PI_PILLARS_TEST_HOST_ROOT;
const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
	hostRoot ? pathToFileURL(join(hostRoot, "dist/index.js")).href : "@earendil-works/pi-coding-agent"
);
const ai: typeof import("@earendil-works/pi-ai") = await import(
	hostRoot
		? pathToFileURL(join(hostRoot, "node_modules/@earendil-works/pi-ai/dist/index.js")).href
		: "@earendil-works/pi-ai"
);
const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
const proposal = "A concrete proposed answer with a questionable qualification.";
const LEADS = "principle-example: the draft qualifies its answer without the request's evidence.";

function text(message: { content: unknown }): string {
	if (typeof message.content === "string") return message.content;
	assert.ok(Array.isArray(message.content));
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

test("draft limits preserve combined units without Unicode grapheme segmentation", () => {
	const cases = [
		{ name: "combining marks", unit: "e\u0301\u1ab0\u1dc0\ufe20", count: 1 },
		{ name: "variation selectors", unit: "✈\ufe0f", count: 1 },
		{ name: "joiner family", unit: "👩‍👩‍👧‍👦", count: 1 },
		{ name: "flag pair", unit: "🇦🇺", count: 1 },
		{ name: "skin tone", unit: "👍🏽", count: 2 },
		{ name: "CRLF", unit: "\r\n", count: 2 },
		{ name: "precomposed Hangul", unit: "가", count: 1 },
		{ name: "conjoining jamo", unit: "가", count: 2 },
	];
	for (const { name, unit, count } of cases) {
		const at = `${unit.repeat((MAX_DRAFT_CHARACTERS - 2) / count)}xx`;
		const above = `${at}x`;
		assert.deepEqual(splitDraft({ draft: at }), { draft: at, source: {} }, name);
		assert.throws(
			() => splitDraft({ draft: above }),
			(error: unknown) => {
				assert.ok(error instanceof DraftInputError, name);
				assert.match(error.message, /character limit exceeded/);
				assert.ok(error.message.includes(`Measured ${MAX_DRAFT_CHARACTERS + 1} characters`), name);
				assert.ok(error.message.includes(`${Buffer.byteLength(above, "utf8")} UTF-8 bytes`), name);
				return true;
			},
		);
	}
	for (const draft of ["\ud800", "\udc00", `${"a".repeat(MAX_DRAFT_CHARACTERS)}\ud800`]) {
		assert.throws(
			() => splitDraft({ draft }),
			(error: unknown) => {
				assert.ok(error instanceof DraftInputError);
				assert.match(error.message, /malformed Unicode: unpaired surrogate/);
				assert.ok(error.message.includes(`Measured ${draft.length} characters`));
				assert.ok(error.message.includes(`${Buffer.byteLength(draft, "utf8")} UTF-8 bytes`));
				assert.doesNotMatch(error.message, /character limit exceeded/);
				return true;
			},
		);
	}
	assert.throws(
		() => splitDraft({ draft: " ".repeat(MAX_DRAFT_CHARACTERS + 1) }),
		new RegExp(`blank text.*Measured ${MAX_DRAFT_CHARACTERS + 1} characters`),
	);
	assert.throws(() => splitDraft({ draft: "\r\n" }), /blank text.*Measured 2 characters/);
});

test("native draft assessment follows source results without a context transform or extra turn", {
	timeout: 30000,
}, async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pillars-draft-test-")));
	const corpus = join(root, "corpus");
	const sessionsDir = join(root, "sessions");
	const prior = {
		PI_PILLARS_DIR: process.env.PI_PILLARS_DIR,
		PI_PILLARS_COLLECT: process.env.PI_PILLARS_COLLECT,
		PI_PILLARS_CORPUS: process.env.PI_PILLARS_CORPUS,
	};
	let session: InstanceType<typeof sdk.AgentSession> | undefined;
	try {
		await mkdir(corpus);
		await writeFile(join(corpus, "README.md"), "# Inventory\n[Example](principle-example.md)\n");
		await writeFile(join(corpus, "GOVERNANCE.md"), "# Governance\nRead applicable bodies.\n");
		await writeFile(join(corpus, "principle-example.md"), "# Example\nCheck the authorized request.\n");
		process.env.PI_PILLARS_CORPUS = corpus;
		process.env.PI_PILLARS_DIR = join(root, "store");
		process.env.PI_PILLARS_COLLECT = "1";
		const faux = ai.fauxProvider({
			provider: "pillars-draft-test",
			models: [{ id: "controlled", contextWindow: 100000 }],
			tokensPerSecond: 0,
		});
		const modelRuntime = await sdk.ModelRuntime.create({
			credentials: new ai.InMemoryCredentialStore(),
			modelsStore: new ai.InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const draftCost = {
			input: 0.011,
			output: 0.02,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0.031,
			totalFromProvider: true,
		};
		let chargeDraft = false;
		modelRuntime.registerNativeProvider({
			...faux.provider,
			streamSimple(model, context, options) {
				const stream = faux.provider.streamSimple(model, context, options);
				if (!chargeDraft || !isReading(context)) return stream;
				const paid = ai.createAssistantMessageEventStream();
				void stream.result().then((message) => paid.end({ ...message, usage: { ...message.usage, cost: draftCost } }));
				return paid;
			},
		});
		const otherUsage = {
			input: 61,
			output: 17,
			cacheRead: 3,
			cacheWrite: 5,
			totalTokens: 86,
			cost: { input: 0.003, output: 0.007, cacheRead: 0.001, cacheWrite: 0.002, total: 0.013 },
		};
		const errors: string[] = [];
		async function create(manager: ReturnType<typeof sdk.SessionManager.create>) {
			const settingsManager = sdk.SettingsManager.inMemory({
				compaction: { enabled: false },
				retry: { enabled: false },
				cacheWarming: "off",
			});
			const loader = new sdk.DefaultResourceLoader({
				cwd: root,
				agentDir: join(root, "agent"),
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				additionalExtensionPaths: [entry],
				extensionFactories: [
					sdk.createCodemodeExtension({ models: false }),
					(pi) => {
						pi.registerTool({
							name: "fixture_echo",
							label: "Fixture echo",
							description: "Return synthetic data.",
							parameters: obj({}, { open: true }),
							async execute() {
								return { content: [{ type: "text", text: "Other result." }], details: undefined };
							},
						});
						pi.registerTool({
							name: "fixture_paid",
							label: "Fixture spend",
							description: "Return synthetic usage from a separate child call.",
							parameters: obj({}),
							async execute() {
								return { content: [{ type: "text", text: "Paid child." }], details: undefined, usage: otherUsage };
							},
						});
					},
				],
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			const result = await sdk.createAgentSession({
				cwd: root,
				agentDir: join(root, "agent"),
				modelRuntime,
				model: faux.getModel(),
				settingsManager,
				resourceLoader: loader,
				sessionManager: manager,
				tools: ["pillars", "fixture_echo", "fixture_paid", "codemode"],
			});
			await result.session.bindExtensions({ mode: "json", onError: (error) => errors.push(error.error) });
			assert.equal(result.session.extensionRunner.hasHandlers("context"), false);
			assert.equal(result.session.extensionRunner.hasHandlers("context_with_system"), false);
			return result.session;
		}
		function active() {
			assert.ok(session);
			return session;
		}
		function tool() {
			const definition = active().extensionRunner.getToolDefinition("pillars");
			assert.ok(definition);
			return definition;
		}
		function assessments() {
			return active().messages.filter((message) => message.role === "custom" && message.customType === "pillars-draft");
		}
		function resultFor(toolCallId: string) {
			const result = active()
				.sessionManager.getBranch()
				.findLast(
					(entry) =>
						entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId,
				);
			assert.ok(result?.type === "message" && result.message.role === "toolResult");
			return result.message;
		}
		function assistantInput() {
			return active()
				.sessionManager.getBranch()
				.reduce(
					(total, entry) =>
						entry.type === "message" && entry.message.role === "assistant" ? total + entry.message.usage.input : total,
					0,
				);
		}
		const responded = { dispatch: "responded", outcome: "stop", provider: faux.provider.id, model: "controlled" };
		/** Providers receive the system prompt as the transcript's leading system message. */
		function isReading(context: { messages: readonly { role: string; content: unknown }[] }): boolean {
			const head = context.messages[0];
			return head?.role === "system" && text(head) === READING_SYSTEM_PROMPT;
		}
		function reading(draft: string, request: string | ((body: string) => void), leads = LEADS): FauxResponseStep {
			return (context, options) => {
				assert.equal(options?.cacheRetention, "none");
				assert.ok(isReading(context));
				const head = context.messages[0];
				assert.ok(head.role === "system" && !head.toolsAdded?.length, "the reading offers no tools");
				assert.deepEqual(
					context.messages.map((message) => message.role),
					["system", "user"],
				);
				const body = text(context.messages[1]);
				if (typeof request === "string") {
					assert.ok(
						body.includes(
							`Most recent user-role input (possible request; authorship unverified):\n\n${JSON.stringify(request)}`,
						),
					);
				} else request(body);
				assert.ok(body.includes(`Draft (agent-authored):\n\n${draft}`));
				assert.ok(body.includes("Pillars inventory:\n\n# Inventory"));
				return ai.fauxAssistantMessage(leads);
			};
		}
		/** A conversation request carries the session context; the reading carries its own. */
		function checkContext(context: Parameters<typeof isReading>[0], failures: unknown[]): void {
			if (isReading(context)) return;
			try {
				assert.deepEqual(context.messages, sdk.convertToLlm(active().sessionManager.buildSessionContext().messages));
			} catch (error) {
				failures.push(error);
			}
		}
		function responses(...steps: FauxResponseStep[]) {
			const before = faux.state.callCount;
			const failures: unknown[] = [];
			faux.setResponses(
				steps.map((step) => async (context, options, state, model) => {
					checkContext(context, failures);
					try {
						return typeof step === "function" ? await step(context, options, state, model) : step;
					} catch (error) {
						failures.push(error);
						return ai.fauxAssistantMessage("Synthetic assertion failed.");
					}
				}),
			);
			return () => {
				if (failures.length) throw failures[0];
				assert.equal(faux.state.callCount - before, steps.length, "no additional provider request");
				assert.equal(faux.getPendingResponseCount(), 0);
				assert.deepEqual(errors, []);
			};
		}
		session = await create(sdk.SessionManager.create(root, sessionsDir));
		let sourceJSON = "";
		await t.test(
			"registered validation rejects unsafe draft shapes without echoing contents or sending tasks",
			async () => {
				const definition = tool();
				const schema = definition.parameters as {
					type: string;
					properties: { draft: { maxLength: number } };
					required?: string[];
				};
				assert.equal(schema.type, "object");
				assert.equal(Object.hasOwn(schema.properties.draft, "maxLength"), false);
				assert.equal(Object.hasOwn(schema.properties.draft, "pattern"), false);
				assert.ok(!schema.required?.includes("draft"));
				const prepare = definition.prepareArguments;
				assert.ok(prepare);
				for (const draft of [" \n", { private: "do not echo" }, "😀".repeat(MAX_DRAFT_CHARACTERS + 1), "\ud800"]) {
					if (draft === " \n" || draft === "\ud800")
						assert.equal(compile(definition.parameters).check({ draft }), true);
					const matches = (error: unknown) => {
						assert.ok(error instanceof Error);
						const result = JSON.parse(error.message);
						assert.equal(result.schema, "pillars-source-error");
						assert.equal(result.code, "invalid_input");
						if (draft === " \n") assert.match(result.message, /blank text/);
						else if (draft === "\ud800") assert.match(result.message, /malformed Unicode: unpaired surrogate/);
						else if (typeof draft === "string") assert.match(result.message, /character limit exceeded/);
						else assert.match(result.message, /expected a string/);
						assert.doesNotMatch(result.message, /private|do not echo/);
						return true;
					};
					assert.throws(() => prepare({ draft }), matches);
					await assert.rejects(
						definition.execute(
							"invalid-draft",
							{ draft },
							undefined,
							undefined,
							active().extensionRunner.createToolContext("invalid-draft", undefined),
						),
						matches,
					);
				}
				assert.equal(assessments().length, 0);
			},
		);
		await t.test("a source-only call keeps its exact source JSON and sends no assessment", async () => {
			const done = responses(
				ai.fauxAssistantMessage(ai.fauxToolCall("pillars", { resource: "principle-example" }, { id: "plain-read" })),
				(context) => {
					const result = context.messages.at(-1);
					assert.ok(result?.role === "toolResult" && !result.isError);
					assert.equal(result.content.length, 1);
					sourceJSON = text(result);
					return ai.fauxAssistantMessage("Source read completed.");
				},
			);
			await active().prompt("Read the example source.");
			done();
			const expected = await access(
				{
					resources: [
						{ resourceId: "principle-example", resourceClass: "entry", path: join(corpus, "principle-example.md") },
					],
				},
				{ resource: "principle-example" },
			);
			assert.equal(sourceJSON, JSON.stringify(expected));
			assert.equal(assessments().length, 0);
		});
		let inventoryJSON = "";
		await t.test("a draft task reaches the actual next request after every result in a tool batch", async () => {
			const before = active().getSessionStats().tokens.input - assistantInput();
			const done = responses(
				ai.fauxAssistantMessage([
					ai.fauxToolCall("pillars", { draft: proposal }, { id: "draft-read" }),
					ai.fauxToolCall("fixture_echo", {}, { id: "other-call" }),
				]),
				reading(proposal, "Prepare the authorized answer."),
				(context) => {
					const tail = context.messages.slice(-3);
					assert.deepEqual(
						tail.map((message) => message.role),
						["toolResult", "toolResult", "user"],
					);
					inventoryJSON = text(tail[0]);
					assert.equal(JSON.parse(inventoryJSON).resource, "inventory");
					assert.equal(text(tail[1]), "Other result.");
					assert.match(text(tail[2]), /Operative excerpts from matched Pillars/);
					assert.match(text(tail[2]), /### principle-example/);
					assert.match(text(tail[2]), /Check the authorized request\./);
					return ai.fauxAssistantMessage("The corrected work is the answer.");
				},
			);
			await active().prompt("Prepare the authorized answer.");
			done();
			assert.equal(assessments().length, 1);
			const message = assessments()[0];
			assert.ok(message.role === "custom" && !message.display);
			assert.match(text(message), /agent-authored DATA/);
			assert.doesNotMatch(text(message), /operator invoked/);
			const result = resultFor("draft-read");
			assert.partialDeepStrictEqual((result.details as { reading?: unknown }).reading, responded);
			assert.ok(result.usage && result.usage.input > 0);
			assert.deepEqual((result.details as { reading?: { usage?: unknown } }).reading?.usage, result.usage);
			assert.equal(active().getSessionStats().tokens.input - assistantInput() - before, result.usage.input);
		});
		await t.test("host validation preserves combined-character drafts at the character limit", async () => {
			const draft = "e\u0301".repeat(MAX_DRAFT_CHARACTERS);
			const before = assessments().length;
			const done = responses(
				ai.fauxAssistantMessage(ai.fauxToolCall("pillars", { draft }, { id: "combined-draft" })),
				reading(draft, "Check a draft with combined characters."),
				(context) => {
					const result = context.messages.at(-2);
					assert.ok(result?.role === "toolResult" && !result.isError);
					const first = JSON.parse(inventoryJSON);
					const receipt = text(result);
					assert.match(receipt, new RegExp(first.referenceBodyDigest));
					assert.ok(!receipt.includes('"schema":"pillars-source"'), "the repeat is a plain receipt");
					const task = text(context.messages.at(-1) as { content: unknown });
					assert.match(task, /Pillars extension assessment task for the draft in your pillars call \(32768 characters/);
					assert.match(task, /### principle-example/);
					assert.ok(task.length < 3000, "the task names the call instead of repeating the draft");
					return ai.fauxAssistantMessage("The combined-character draft is intact.");
				},
			);
			await active().prompt("Check a draft with combined characters.");
			done();
			assert.equal(assessments().length, before + 1);
		});
		await t.test("a mixed paid parent retains the draft allocation and counts both children once", async () => {
			const nested = "A draft that a script assembled outside the transcript, so the task must carry it.";
			const before = assessments().length;
			const initialInput = active().getSessionStats().tokens.input - assistantInput();
			const initialCost = active().getSessionStats().cost;
			let childUsage: import("@earendil-works/pi-ai").Usage | undefined;
			const unsubscribe = active().subscribe((event) => {
				if (event.type === "tool_execution_end" && event.toolCallId === "script-draft/1")
					childUsage = event.result.usage;
			});
			const done = responses(
				ai.fauxAssistantMessage(
					ai.fauxToolCall(
						"codemode",
						{
							code: `await tools.pillars({ draft: ${JSON.stringify(nested)} }); await tools.fixture_paid({}); return "checked";`,
						},
						{ id: "script-draft" },
					),
				),
				reading(nested, "Check a draft from a script."),
				(context) => {
					const result = context.messages.at(-2);
					assert.ok(result?.role === "toolResult" && !result.isError);
					const taskText = text(context.messages.at(-1) as { content: unknown });
					assert.match(taskText, /Pillars extension assessment task\. The draft below is agent-authored DATA/);
					assert.match(taskText, /### principle-example/);
					assert.ok(taskText.includes(JSON.stringify(nested)));
					return ai.fauxAssistantMessage("The script draft was checked.");
				},
			);
			chargeDraft = true;
			try {
				await active().prompt("Check a draft from a script.");
				done();
			} finally {
				chargeDraft = false;
				unsubscribe();
			}
			assert.equal(assessments().length, before + 1);
			const task = assessments().at(-1);
			assert.ok(task?.role === "custom");
			const result = resultFor("script-draft");
			assert.ok(childUsage && childUsage.input > 0);
			assert.deepEqual(childUsage.cost, draftCost);
			assert.deepEqual(task.details, {
				toolCallId: "script-draft/1",
				reading: { ...responded, usage: childUsage },
				allocation: { countedOn: "native-tool-result", usage: childUsage },
			});
			assert.deepEqual(
				result.nestedCalls?.calls.map(({ id, name }) => [id, name]),
				[
					["script-draft/1", "pillars"],
					["script-draft/2", "fixture_paid"],
				],
			);
			assert.deepEqual(result.usage, {
				input: childUsage.input + otherUsage.input,
				output: childUsage.output + otherUsage.output,
				cacheRead: childUsage.cacheRead + otherUsage.cacheRead,
				cacheWrite: childUsage.cacheWrite + otherUsage.cacheWrite,
				totalTokens: childUsage.totalTokens + otherUsage.totalTokens,
				cost: {
					input: draftCost.input + otherUsage.cost.input,
					output: draftCost.output + otherUsage.cost.output,
					cacheRead: draftCost.cacheRead + otherUsage.cost.cacheRead,
					cacheWrite: draftCost.cacheWrite + otherUsage.cost.cacheWrite,
					total: draftCost.total + otherUsage.cost.total,
					totalFromProvider: false,
				},
			});
			const stats = active().getSessionStats();
			assert.equal(stats.tokens.input - assistantInput() - initialInput, childUsage.input + otherUsage.input);
			assert.equal(stats.cost, initialCost + draftCost.total + otherUsage.cost.total);
		});
		await t.test("an opaque error adds no charge and a partial report adds one", async () => {
			for (const reported of [false, true]) {
				const id = reported ? "partial-reading" : "no-usage-reading";
				const before = active().getSessionStats().tokens.input - assistantInput();
				const count = faux.state.callCount;
				faux.setResponses([
					ai.fauxAssistantMessage(ai.fauxToolCall("pillars", { draft: proposal }, { id })),
					(context, options) => {
						assert.ok(isReading(context));
						assert.equal(options?.cacheRetention, "none");
						if (!reported) throw new Error("Transport ended without a report.");
						return ai.fauxAssistantMessage("Partial reading.", { stopReason: "error" });
					},
					ai.fauxAssistantMessage("Reviewed without leads."),
				]);
				await active().prompt("Check a draft with an unavailable reading.");
				assert.equal(faux.state.callCount - count, 3);
				const result = resultFor(id);
				assert.equal(result.isError, false);
				const expectedReading = reported
					? { ...responded, outcome: "error", dispatch: "responded", usage: result.usage }
					: { ...responded, outcome: "error", dispatch: "unknown" };
				assert.deepEqual((result.details as { reading?: unknown }).reading, expectedReading);
				if (reported) assert.ok(result.usage && result.usage.input > 0);
				else assert.equal(result.usage, undefined);
				assert.equal(active().getSessionStats().tokens.input - assistantInput() - before, result.usage?.input ?? 0);
			}
		});
		await t.test("refused drafts and already-cancelled access send no reading or assessment", async () => {
			const before = assessments().length;
			const done = responses(
				ai.fauxAssistantMessage(
					ai.fauxToolCall(
						"pillars",
						{ resource: "governance", draft: proposal, offset: 1, referenceBodyDigest: "0".repeat(64) },
						{ id: "source-error" },
					),
				),
				(context) => {
					const result = context.messages.at(-1);
					assert.ok(result?.role === "toolResult" && result.isError);
					assert.equal(JSON.parse(text(result)).code, "invalid_input");
					assert.match(text(result), /a draft call takes no other field/);
					return ai.fauxAssistantMessage("Refusal received.");
				},
			);
			await active().prompt("Check a draft against a chosen source.");
			done();
			const controller = new AbortController();
			controller.abort();
			const refusal = await tool().execute(
				"cancelled-read",
				{ draft: proposal },
				controller.signal,
				undefined,
				active().extensionRunner.createToolContext("cancelled-read", controller.signal),
			);
			assert.equal(refusal.isError, true);
			const diagnostic = { schema: "pillars-source-error", code: "source_unavailable" };
			assert.deepEqual(refusal.details, diagnostic);
			assert.deepEqual(refusal.content, [{ type: "text", text: JSON.stringify(diagnostic) }]);
			assert.equal(assessments().length, before);
		});
		await t.test(
			"cancellation after admission preserves native assessment history without another request",
			async () => {
				const before = assessments().length;
				let aborted: Promise<void> | undefined;
				const unsubscribe = active().subscribe((event) => {
					if (event.type === "tool_execution_end" && event.toolCallId === "cancel-after-admission")
						aborted = active().abort();
				});
				try {
					const done = responses(
						ai.fauxAssistantMessage(
							ai.fauxToolCall(
								"pillars",
								{ draft: "A draft admitted before cancellation." },
								{ id: "cancel-after-admission" },
							),
						),
						reading("A draft admitted before cancellation.", "Read and submit a draft before cancellation."),
					);
					await active().prompt("Read and submit a draft before cancellation.");
					await aborted;
					assert.ok(aborted);
					done();
					assert.equal(assessments().length, before + 1);
				} finally {
					unsubscribe();
				}
			},
		);
		await t.test("reload and disk resume retain history without autonomous execution or duplicate tasks", async () => {
			const count = assessments().length;
			const before = faux.state.callCount;
			await active().reload();
			assert.equal(faux.state.callCount, before);
			assert.equal(assessments().length, count);
			const file = active().sessionFile;
			assert.ok(file);
			await active().extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			active().dispose();
			session = undefined;
			assert.ok((await readFile(file, "utf8")).includes("pillars-draft"));
			session = await create(sdk.SessionManager.open(file, sessionsDir));
			assert.equal(active().sessionManager.getSessionDir(), sessionsDir);
			assert.equal(faux.state.callCount, before);
			assert.equal(assessments().length, count);
			const done = responses((context) => {
				assert.ok(
					context.messages.some(
						(message) =>
							text(message).includes("Pillars extension assessment task for the draft in your pillars call") &&
							text(message).includes("### principle-example"),
					),
				);
				return ai.fauxAssistantMessage("Resume completed.");
			});
			await active().prompt("Continue the reopened task.");
			done();
			assert.equal(assessments().length, count);
		});
		await t.test(
			"ordinary slash checks send a placed task and keep its subject separate in the fresh reading",
			async () => {
				const priorInput = "Summarise the incident at the loading dock.";
				const subject =
					"I proposed that the courier approve a repair, but only the technician has the inspection data.";
				const draft = "Courier, choose a repair from these three options.";
				const frameLead = "Frame: the record does not establish who must approve the repair.";
				const omitted = "Superseded input text that must not leave the ordinary session.";
				const seed = responses(ai.fauxAssistantMessage(subject));
				await active().prompt(omitted);
				seed();
				const previousInput = active()
					.sessionManager.getBranch()
					.findLast((entry) => entry.type === "message" && entry.message.role === "user");
				assert.ok(previousInput);
				active().sessionManager.appendContextEdit(previousInput.id, { content: priorInput });
				const bare = responses(
					(context) => {
						const placedTask = context.messages.at(-1);
						assert.ok(placedTask?.role === "user");
						assert.match(text(placedTask), /The \/pillars check command started this task/);
						assert.ok(text(placedTask).includes(FRAME_CHECK));
						return ai.fauxAssistantMessage(ai.fauxToolCall("pillars", { draft }, { id: "bare-check" }));
					},
					reading(
						draft,
						(body) => {
							assert.match(body, /Placed command: \/pillars check/);
							assert.match(body, /No hint was supplied/);
							assert.ok(
								body.includes(
									`Earlier assistant reply (possible subject, not the request):\n\n${JSON.stringify(subject)}`,
								),
							);
							assert.ok(
								body.includes(
									`Earlier user-role input (background only; authorship unverified):\n\n${JSON.stringify(priorInput)}`,
								),
							);
							assert.doesNotMatch(body, /Most recent user-role input|Pillars extension assessment task/);
							assert.ok(!body.includes(omitted), "the assessor must not receive the raw text replaced by an edit");
						},
						frameLead,
					),
					(context) => {
						const task = text(context.messages.at(-1) as { content: unknown });
						assert.ok(task.includes(frameLead));
						assert.ok(task.includes(FRAME_CHECK));
						return ai.fauxAssistantMessage(
							"The technician should recommend a repair. The approval role is not established.",
						);
					},
				);
				await active().prompt("/pillars check");
				await active().waitForIdle();
				bare();
				const hint = 'Check whether the "board approval" step is required.\nThe policy reserves approval to the board.';
				const reserved = "The technician prepares the evidence for the board. The board must approve the repair.";
				const hinted = responses(
					ai.fauxAssistantMessage(ai.fauxToolCall("pillars", { draft: reserved }, { id: "hinted-check" })),
					reading(
						reserved,
						(body) => {
							assert.match(body, /Placed command: \/pillars check/);
							assert.ok(body.includes(`Hint supplied with the command (text data):\n\n${JSON.stringify(hint)}`));
							assert.doesNotMatch(body, /Earlier assistant reply|No hint was supplied/);
						},
						"none",
					),
					ai.fauxAssistantMessage(reserved),
				);
				await active().prompt(`/pillars check ${hint}`);
				await active().waitForIdle();
				hinted();
				const commands = active()
					.sessionManager.getBranch()
					.filter((entry) => entry.type === "custom_message" && entry.customType === JUDGMENT_REQUEST_MESSAGE);
				assert.deepEqual(
					commands.map((entry) => entry.type === "custom_message" && entry.details),
					[
						{ action: "check", hint: "" },
						{ action: "check", hint },
					],
				);
			},
		);
		await active().extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		const evidence = await readUsageReport(join(root, "store"), {});
		assert.ok((evidence.rows as OverviewRow[]).some((row) => row.resource === "principle-example" && row.complete > 0));
		assert.ok(!JSON.stringify(evidence).includes(proposal));
		assert.deepEqual(errors, []);
	} finally {
		try {
			await session?.abort();
			await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session?.dispose();
		} finally {
			for (const [key, value] of Object.entries(prior)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(root, { recursive: true, force: true });
		}
	}
});
