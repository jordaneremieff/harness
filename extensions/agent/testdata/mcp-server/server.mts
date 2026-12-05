/**
 * testdata/mcp-server: durable test fixture. A stdio MCP server that speaks
 * newline-delimited JSON-RPC and normally exits when its stdin closes.
 *
 * MCP_FIXTURE_EVENTS_PORT names a loopback TCP port. When set, the server
 * connects to it and writes one line per event ("started <pid>", "initialize"),
 * so a test observes start, handshake, and exit through socket events instead
 * of polling. The kernel closes the socket when the process exits.
 *
 * MCP_FIXTURE_EVENTS_FILE records the same events in a fixture-owned file for startup checks.
 *
 * MCP_FIXTURE_IGNORE_CLOSE=true keeps the process alive after stdin closes and ignores SIGTERM.
 * MCP_FIXTURE_MODE=silent reads every request and never answers. Any other
 * value answers `initialize` (with instructions), `tools/list`, and `tools/call`.
 *
 * The tool list holds two names that differ only by `-` versus `_`, so they
 * collide after normalization, and one name that does not.
 */

import { appendFileSync, existsSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const mode = process.env.MCP_FIXTURE_MODE;
const silent = mode === "silent";
const descriptorChange = process.env.MCP_FIXTURE_DESCRIPTOR_CHANGE;
const reportCalls = mode === "drop-after-effect" || mode === "stateful" || descriptorChange !== undefined;
let calls = 0;
let initialized = false;
const stateless = mode?.startsWith("stateless") === true;
const ignoreClose = process.env.MCP_FIXTURE_IGNORE_CLOSE === "true";
if (ignoreClose) {
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
}
const port = Number(process.env.MCP_FIXTURE_EVENTS_PORT);
const events = Number.isInteger(port) && port > 0 ? connect(port, "127.0.0.1") : undefined;
events?.on("error", () => undefined);
const eventsFile = process.env.MCP_FIXTURE_EVENTS_FILE;
const report = (line: string) => {
	events?.write(`${line}\n`);
	if (eventsFile !== undefined) appendFileSync(eventsFile, `${line}\n`);
};
report(`started ${process.pid}`);

const send = (message: Record<string, unknown>) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const emptyInput = { type: "object", properties: {} };
const tools = [
	{
		name: "lookup-doc",
		description: "Look up one documentation topic",
		inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
	},
	{ name: "lookup_doc", description: "Second tool whose name differs only by - and _", inputSchema: emptyInput },
	{
		name: "list-topics",
		description: "List documentation topics",
		inputSchema:
			descriptorChange && existsSync(descriptorChange)
				? { type: "object", properties: { category: { type: "string" } }, required: ["category"] }
				: emptyInput,
	},
];

function initialize(id: number | undefined, protocolVersion: string | undefined): void {
	initialized = true;
	if (stateless) {
		send({ id, error: { code: -32022, message: "initialize refused" } });
		return;
	}
	send({
		id,
		result: {
			protocolVersion: mode === "unsupported-initialize" ? "1900-01-01" : (protocolVersion ?? "2025-06-18"),
			capabilities: { tools: {} },
			serverInfo: { name: "dev-docs-fixture", version: "1.0.0" },
			instructions: "Documentation fixture server. Use lookup-doc with a topic string.",
		},
	});
}

function discover(id: number | undefined): void {
	if (mode === "stateless-silent") return;
	if (mode === "stateless-never" || (mode === "stateless-fresh" && initialized)) {
		send({ id, error: { code: -32601, message: "discovery refused" } });
		return;
	}
	send({ id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
}

function callTool(id: number | undefined, params?: { name?: string; arguments?: unknown }): void {
	calls++;
	if (reportCalls) report(`call ${params?.name} ${calls}`);
	if (mode === "drop-after-effect") process.exit(0);
	send({
		id,
		result: {
			content: [
				{
					type: "text",
					text: `called ${params?.name} ${JSON.stringify(params?.arguments ?? {})}${mode === "stateful" ? ` count ${calls}` : ""}`,
				},
			],
		},
	});
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
	if (!line.trim()) return;
	const request = JSON.parse(line) as {
		id?: number;
		method?: string;
		params?: { protocolVersion?: string; name?: string; arguments?: unknown };
	};
	if (request.method === "initialize" || (stateless && request.method !== undefined)) report(request.method);
	if (silent) return;
	if (request.method === "initialize") {
		initialize(request.id, request.params?.protocolVersion);
	} else if (request.method === "server/discover" && stateless) {
		discover(request.id);
	} else if (request.method === "tools/list") {
		send({ id: request.id, result: { tools } });
	} else if (request.method === "tools/call") {
		callTool(request.id, request.params);
	} else if (request.id !== undefined) {
		send({ id: request.id, error: { code: -32601, message: "method not found" } });
	}
});
input.on("close", () => {
	if (!ignoreClose) process.exit(0);
});
