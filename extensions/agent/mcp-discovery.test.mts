import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import { STATELESS_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { loadMcpConfig } from "./durable-execution.ts";
import {
	answerMessage,
	codemodeStream,
	declaredTools,
	executionFixture,
	fixtureServerPath,
	toolResultText,
} from "./durable-execution-fixture.mts";
import { eventLog } from "./host-fixture.mts";
import { McpDiscoveryPool, scriptDiscoveryServers } from "./mcp-discovery.ts";

it("narrows only complete literal MCP requests", () => {
	const servers = ["one", "one_more", "dev-docs", "other", "1numbered"];
	const select = (code: string) => scriptDiscoveryServers(code, servers, (name) => name);
	assert.deepEqual(select('return await describeNamespace("dev_docs");'), ["dev-docs"]);
	assert.deepEqual(select('return await describeNamespace("_numbered");'), ["1numbered"]);
	assert.deepEqual(select("return await describeTool('mcp__one_more__lookup_doc');"), ["one_more"]);
	assert.deepEqual(select('return await tools.list_mcp_resources({"server":"other"});'), ["other"]);
	assert.deepEqual(select('return await tools.mcp__one_more__lookup_doc({"topic":"ALL_TOOLS"});'), ["one_more"]);
	assert.deepEqual(select('return "ALL_TOOLS";'), []);
	assert.deepEqual(select('const n = "one"; return describeNamespace(n);'), servers);
	assert.deepEqual(select('return [describeNamespace("one"), ALL_TOOLS];'), servers);
	assert.deepEqual(
		select('return await tools.mcp__one__lookup_doc({"topic": await describeNamespace("other")});'),
		servers,
	);
	assert.deepEqual(
		select('return await describeNamespace("one"); // a complete literal form excludes trailing code'),
		servers,
	);
	const overlapping = ["one", "one__other"];
	assert.equal(scriptDiscoveryServers('return describeTool("mcp__one__other__x");', overlapping, String), overlapping);
});

it("starts no discovery after its caller or the host stopped it, and runs the others at once", async (t) => {
	const pool = new McpDiscoveryPool();
	t.after(() => pool.close());
	let finish = () => {};
	const hold = new Promise<void>((resolve) => {
		finish = resolve;
	});
	t.after(finish);
	const started = eventLog<number>();
	const running = Array.from({ length: 12 }, (_, index) =>
		pool.run(async () => {
			started.push(index);
			await hold;
		}),
	);
	await started.waitForCount(12);
	const abort = new AbortController();
	abort.abort(new Error("model stopped"));
	let cancelledStarted = false;
	await assert.rejects(
		pool.run(async () => {
			cancelledStarted = true;
		}, abort.signal),
		/model stopped/u,
	);
	finish();
	await Promise.all(running);
	pool.close();
	await assert.rejects(
		pool.run(async () => {
			cancelledStarted = true;
		}),
		/shut down/u,
	);
	assert.equal(cancelledStarted, false);
});

async function processEvents(t: TestContext) {
	const live = new Map<number, Socket>();
	const sockets = new Set<Socket>();
	const started = eventLog<number>();
	const exited = eventLog<number>();
	let peak = 0;
	const listener = createServer((socket) => {
		sockets.add(socket);
		let pid: number | undefined;
		let prefix = "";
		socket.on("data", (value: Buffer) => {
			if (pid !== undefined) return;
			prefix += value.toString("utf8");
			const match = /^started ([0-9]+)\n/u.exec(prefix);
			if (match === null) return;
			pid = Number(match[1]);
			live.set(pid, socket);
			peak = Math.max(peak, live.size);
			started.push(pid);
		});
		socket.once("close", () => {
			sockets.delete(socket);
			if (pid !== undefined) {
				live.delete(pid);
				exited.push(pid);
			}
		});
	});
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	t.after(() => {
		for (const socket of sockets) socket.destroy();
		listener.close();
	});
	const address = listener.address();
	assert.ok(address && typeof address !== "string");
	return {
		started,
		exited,
		live,
		port: String(address.port),
		get peak() {
			return peak;
		},
	};
}

function stdio(port: string, env: Record<string, string> = {}) {
	return { command: process.execPath, args: [fixtureServerPath], env: { MCP_FIXTURE_EVENTS_PORT: port, ...env } };
}

it("accepts protocol modes on full MCP entries but not selection overrides", async (t) => {
	const fixture = await executionFixture(t, {
		mcpServers: {
			docs: { url: "https://example.test/mcp", protocol: STATELESS_PROTOCOL_VERSION },
		},
		projectMcpServers: {
			docs: { protocol: "auto" },
			local: { command: "unused", protocol: "auto" },
			invalid: { url: "https://example.test/mcp", protocol: "2025-06-18" },
		},
	});
	const config = loadMcpConfig({ agentDir: fixture.agentDir, cwd: fixture.cwd, projectTrusted: true });
	assert.deepEqual(
		config.servers.map(({ name, config }) => [name, config.protocol]),
		[
			["docs", STATELESS_PROTOCOL_VERSION],
			["local", "auto"],
		],
	);
	assert.match(config.errors[0], /an override can only set/u);
	assert.match(config.errors[1], /protocol must be "auto" or "2026-07-28"/u);
});

for (const { mode, protocol, success, sequence } of [
	{ mode: "stateless", success: true, sequence: ["start", "initialize", "server/discover", "tools/list"] },
	{
		mode: "stateless-fresh",
		protocol: STATELESS_PROTOCOL_VERSION,
		success: true,
		sequence: ["start", "server/discover", "tools/list"],
	},
	{
		mode: "stateless-fresh",
		success: true,
		sequence: ["start", "initialize", "server/discover", "start", "server/discover", "tools/list"],
	},
	{
		mode: "stateless-never",
		success: false,
		sequence: ["start", "initialize", "server/discover", "start", "server/discover"],
	},
	{ mode: "stateless-fresh", protocol: "auto", success: false, sequence: ["start", "initialize", "server/discover"] },
	{ mode: "stateless-silent", success: false, sequence: ["start", "initialize", "server/discover"] },
	{ mode: "unsupported-initialize", success: false, sequence: ["start", "initialize"] },
]) {
	it(`uses the expected discovery sequence for stdio ${mode}, protocol ${protocol ?? "omitted"}`, {
		timeout: 10000,
	}, async (t) => {
		const processes = await processEvents(t);
		const fixture = await executionFixture(t, {
			code: 'return await describeNamespace("docs");',
			mcpServers: {
				docs: {
					...stdio(processes.port, { MCP_FIXTURE_MODE: mode, MCP_FIXTURE_EVENTS_FILE: "wire" }),
					protocol,
					timeout: mode === "stateless-silent" ? 0.5 : 5,
				},
			},
		});
		const result = (await fixture.submit("Discover documentation tools")).toolResults.at(-1);
		assert.match(toolResultText(result), success ? /mcp__docs__list_topics/u : /MCP discovery could not finish/u);
		const wire = readFileSync(join(fixture.cwd, "wire"), "utf8").trim().split("\n");
		assert.deepEqual(
			wire.filter((line) => !line.startsWith("notifications/")).map((line) => line.replace(/^started \d+$/u, "start")),
			sequence,
		);
		const starts = sequence.filter((event) => event === "start").length;
		await processes.started.waitForCount(starts);
		assert.equal(new Set(processes.started).size, starts);
		await fixture.close();
		await processes.exited.waitForCount(starts);
	});
}

async function statelessHttpServer(
	t: TestContext,
	mode: "accept" | "hold" | "decline" | "refuse-discovery" = "accept",
) {
	let tool = "first";
	const requests = eventLog<{ method: string; protocol: string | undefined; mcpMethod: string | undefined }>();
	const streams = eventLog<{ response: ServerResponse; id: number }>();
	const closed = eventLog<number>();
	const send = (response: ServerResponse, status: number, message: Record<string, unknown>) => {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ jsonrpc: "2.0", ...message }));
	};
	const event = (response: ServerResponse, message: Record<string, unknown>) => {
		response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`);
	};
	const subscribe = (response: ServerResponse, id: number, asksForChanges: boolean) => {
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		const index = streams.length;
		response.on("close", () => closed.push(index));
		if (mode === "hold") response.flushHeaders();
		else
			event(response, {
				method: "notifications/subscriptions/acknowledged",
				params: {
					notifications: { toolsListChanged: mode !== "decline" && asksForChanges },
					_meta: { "io.modelcontextprotocol/subscriptionId": id },
				},
			});
		streams.push({ response, id });
	};
	const listener = createHttpServer(async (request, response) => {
		request.setEncoding("utf8");
		let body = "";
		for await (const chunk of request) body += chunk;
		const { id, method, params } = JSON.parse(body || "{}") as {
			id: number;
			method: string;
			params?: { notifications?: { toolsListChanged?: boolean } };
		};
		requests.push({
			method,
			protocol: request.headers["mcp-protocol-version"] as string | undefined,
			mcpMethod: request.headers["mcp-method"] as string | undefined,
		});
		if (mode === "refuse-discovery")
			return send(response, 400, { id, error: { code: -32022, message: "protocol refused" } });
		if (method === "server/discover")
			return send(response, 200, {
				id,
				result: { supportedVersions: [STATELESS_PROTOCOL_VERSION], capabilities: { tools: { listChanged: true } } },
			});
		if (method === "tools/list")
			return send(response, 200, { id, result: { tools: [{ name: tool, inputSchema: { type: "object" } }] } });
		if (method === "subscriptions/listen")
			return subscribe(response, id, params?.notifications?.toolsListChanged === true);
		send(response, 400, { id, error: { code: -32601, message: "unexpected method" } });
	});
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	t.after(() => {
		listener.closeAllConnections();
		listener.close();
	});
	const address = listener.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		requests,
		streams,
		closed,
		change(next: string, notify: boolean) {
			tool = next;
			const stream = streams.at(-1);
			if (notify && stream)
				event(stream.response, {
					method: "notifications/tools/list_changed",
					params: {
						_meta: { "io.modelcontextprotocol/subscriptionId": stream.id },
					},
				});
		},
	};
}

it("refreshes live stateless tools on notifications and after a response stream ends", {
	timeout: 15000,
}, async (t) => {
	const server = await statelessHttpServer(t);
	const fixture = await executionFixture(t, {
		stream: (context) => {
			const message = context.messages.at(-1);
			if (message?.role !== "user") return answerMessage();
			const call = codemodeStream('return await describeNamespace("docs");')({ ...context, messages: [message] }, []);
			return {
				...call,
				content: call.content.map((part) => (part.type === "toolCall" ? { ...part, id: randomUUID() } : part)),
			};
		},
		mcpServers: { docs: { url: server.url, protocol: STATELESS_PROTOCOL_VERSION, exposure: "direct" } },
		awaitReady: true,
	});
	const published = async (name: string) => {
		const result = (await fixture.submit(`Discover ${name}`)).toolResults.at(-1);
		assert.match(toolResultText(result), new RegExp(`mcp__docs__${name}\\b`, "u"));
		const request = fixture.requests.at(-1);
		assert.ok(request);
		assert.deepEqual(
			declaredTools(request).filter((tool) => tool.startsWith("mcp__docs__")),
			[`mcp__docs__${name}`],
		);
	};
	await published("first");
	await server.streams.waitForCount(1);
	server.change("second", true);
	await server.requests.waitFor((requests) => requests.filter(({ method }) => method === "tools/list").length === 2);
	await published("second");
	server.streams[0].response.end();
	server.change("third", false);
	await server.streams.waitForCount(2);
	await server.requests.waitFor((requests) => requests.filter(({ method }) => method === "tools/list").length === 3);
	await published("third");
	assert.deepEqual(
		server.requests.map(({ method }) => method),
		["server/discover", "tools/list", "subscriptions/listen", "tools/list", "subscriptions/listen", "tools/list"],
	);
	for (const { method, protocol, mcpMethod } of server.requests) {
		assert.equal(protocol, STATELESS_PROTOCOL_VERSION);
		assert.equal(mcpMethod, method);
	}
	await fixture.close();
	await server.closed.waitFor((closed) => closed.includes(1));
});

for (const mode of ["decline", "hold"] as const) {
	const title =
		mode === "decline"
			? "closes a stateless subscription when the server declines tool notifications"
			: "closes a stateless subscription on shutdown even before acknowledgement";
	it(title, { timeout: 10000 }, async (t) => {
		const server = await statelessHttpServer(t, mode);
		const fixture = await executionFixture(t, {
			code: 'return await describeNamespace("docs");',
			mcpServers: { docs: { url: server.url, protocol: STATELESS_PROTOCOL_VERSION } },
		});
		const result = (await fixture.submit("Discover documentation tools")).toolResults.at(-1);
		assert.match(toolResultText(result), /mcp__docs__first/u);
		await server.streams.waitForCount(1);
		if (mode === "hold") await fixture.close();
		await server.closed.waitForCount(1);
		assert.deepEqual(
			server.requests.map(({ method }) => method),
			["server/discover", "tools/list", "subscriptions/listen"],
		);
	});
}

it("does not repeat an HTTP discovery refusal on a new transport", { timeout: 10000 }, async (t) => {
	const server = await statelessHttpServer(t, "refuse-discovery");
	const fixture = await executionFixture(t, {
		code: 'return await describeNamespace("docs");',
		mcpServers: { docs: { url: server.url } },
	});
	const result = (await fixture.submit("Discover documentation tools")).toolResults.at(-1);
	assert.match(toolResultText(result), /MCP discovery could not finish.*protocol refused/u);
	assert.deepEqual(
		server.requests.map(({ method }) => method),
		["initialize", "server/discover"],
	);
});

for (const [form, expected] of [
	['return await describeNamespace("one_more");', /mcp__one_more__list_topics/u],
	['return await describeTool("mcp__one_more__list_topics");', /List documentation topics/u],
] as const)
	it(`limits literal discovery to the named server: ${form}`, { timeout: 10000 }, async (t) => {
		const processes = await processEvents(t);
		const fixture = await executionFixture(t, {
			code: form,
			mcpServers: {
				one: { ...stdio(processes.port, { MCP_FIXTURE_MODE: "silent" }), timeout: 0.25 },
				one_more: stdio(processes.port),
			},
		});
		const result = await fixture.submit("discover the named server only");
		assert.match(toolResultText(result.toolResults.at(-1)), expected);
		assert.equal(processes.started.length, 1);
	});

it("reports incomplete global discovery rather than returning only the available tools", {
	timeout: 10000,
}, async (t) => {
	const processes = await processEvents(t);
	const fixture = await executionFixture(t, {
		code: "return ALL_TOOLS;",
		mcpServers: {
			available: stdio(processes.port),
			silent: { ...stdio(processes.port, { MCP_FIXTURE_MODE: "silent" }), timeout: 0.25 },
		},
	});
	const result = (await fixture.submit("enumerate every tool")).toolResults.at(-1);
	assert.equal(result?.isError, true);
	assert.match(toolResultText(result), /MCP discovery could not finish: silent:/u);
	assert.doesNotMatch(toolResultText(result), /mcp__available__list_topics/u);
	assert.equal(processes.started.length, 2);
});

it("starts every server of a global discovery at once and returns every advertised namespace", {
	timeout: 30000,
}, async (t) => {
	const processes = await processEvents(t);
	const names = Array.from({ length: 12 }, (_, index) => `docs_${index}`);
	const fixture = await executionFixture(t, {
		code: "const all = ALL_TOOLS; return all;",
		mcpServers: Object.fromEntries(names.map((name) => [name, stdio(processes.port)])),
	});
	const result = await fixture.submit("enumerate all tools");
	const output = toolResultText(result.toolResults.at(-1));
	for (const name of names) assert.match(output, new RegExp(`mcp__${name}__list_topics\\b`, "u"));
	await processes.started.waitForCount(names.length);
	assert.equal(processes.peak, names.length, "no server waits for another server's discovery");
});

it("reclaims discovery-only stdio, preserves used state and refuses stale calls without replay", {
	timeout: 30000,
}, async (t) => {
	const processes = await processEvents(t);
	let script = "";
	const root = process.env.TMPDIR ?? ".";
	const stem = join(root, `mcp-lifetime-${randomUUID()}`);
	const change = `${stem}-descriptor`;
	const effects = `${stem}-effects`;
	const mutableEvents = `${stem}-mutable`;
	const { unlinkSync } = await import("node:fs");
	t.after(() => {
		for (const path of [change, effects, mutableEvents]) {
			try {
				unlinkSync(path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	});
	const fixture = await executionFixture(t, {
		stream: (context) => {
			const message = context.messages.at(-1);
			if (message?.role !== "user") return answerMessage();
			const response = codemodeStream(script)({ ...context, messages: [message] }, []);
			return {
				...response,
				content: response.content.map((part) => (part.type === "toolCall" ? { ...part, id: randomUUID() } : part)),
			};
		},
		mcpServers: {
			stateful: stdio(processes.port, { MCP_FIXTURE_MODE: "stateful" }),
			mutable: stdio(processes.port, { MCP_FIXTURE_DESCRIPTOR_CHANGE: change, MCP_FIXTURE_EVENTS_FILE: mutableEvents }),
			lost: stdio(processes.port, { MCP_FIXTURE_MODE: "drop-after-effect", MCP_FIXTURE_EVENTS_FILE: effects }),
		},
	});
	const call = async (source: string) => {
		script = source;
		return toolResultText((await fixture.submit("use the MCP server")).toolResults.at(-1));
	};
	assert.match(await call("return await tools.mcp__stateful__list_topics({});"), /count 1/u);
	await processes.started.waitForCount(1);
	const [stateful] = processes.started;
	assert.match(await call('return await describeNamespace("mutable");'), /mcp__mutable__list_topics/u);
	await processes.started.waitForCount(2);
	const mutable = processes.started[1];
	await processes.exited.waitFor((items) => items.includes(mutable), 15000);
	assert.equal(processes.live.has(stateful), true, "used server survives the discovery idle interval");
	writeFileSync(change, "new schema");
	assert.match(await call("return await tools.mcp__mutable__list_topics({});"), /changed; discover it again/u);
	assert.doesNotMatch(readFileSync(mutableEvents, "utf8"), /^call /mu, "the stale call never reached the server");
	assert.match(await call('return await tools.mcp__mutable__list_topics({"category":"main"});'), /called list-topics/u);
	assert.match(await call("return await tools.mcp__lost__list_topics({});"), /closed|disconnected|exited/iu);
	const lost = readFileSync(effects, "utf8");
	assert.equal(lost.match(/^started /gmu)?.length, 1);
	assert.equal(lost.match(/^call /gmu)?.length, 1);
	assert.match(await call("return await tools.mcp__stateful__list_topics({});"), /count 2/u);
});
