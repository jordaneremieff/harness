import { toCodemodeIdentifier } from "@earendil-works/pi-codemode";
import { mcpNamespace } from "@earendil-works/pi-mcp";

type ScriptDiscovery =
	| { readonly kind: "all" | "none" }
	| { readonly kind: "namespace" | "server" | "tool"; readonly name: string };

const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const RETURN_HELPER =
	/^return[ \t]+(?:await[ \t]+)?(describeNamespace|describeTool)\s*\(\s*(["'])([A-Za-z0-9_-]+)\2\s*\)\s*;?$/u;
const RETURN_API_STRING = /^return[ \t]+(?:await[ \t]+)?api\s*\(\s*(["'])([A-Za-z0-9_.-]+)\1\s*\)\s*;?$/u;
const RETURN_API_OBJECT = /^return[ \t]+(?:await[ \t]+)?api\s*\(\s*(\{[\s\S]*\})\s*\)\s*;?$/u;
const RETURN_CALL = /^return[ \t]+(?:await[ \t]+)?tools\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([\s\S]*)\)\s*;?$/u;
const RETURN_JSON = /^return[ \t]+([\s\S]+?)\s*;?$/u;

function comparable(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

function parseJson(input: string): unknown {
	try {
		return JSON.parse(input);
	} catch {
		return undefined;
	}
}

function apiDiscovery(code: string): ScriptDiscovery | undefined {
	const apiString = RETURN_API_STRING.exec(code);
	if (apiString !== null) {
		const target = apiString[2];
		if (target.toLowerCase().startsWith("mcp__") && target.indexOf("__", 5) !== -1)
			return { kind: "tool", name: target };
		const dotted = target.indexOf(".");
		return { kind: "namespace", name: dotted === -1 ? target : target.slice(0, dotted) };
	}
	const apiObject = RETURN_API_OBJECT.exec(code);
	if (apiObject === null) return undefined;
	const parsed = parseJson(apiObject[1]);
	if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
		const ns = (parsed as { namespace?: unknown }).namespace;
		if (typeof ns === "string" && ns.trim() !== "") return { kind: "namespace", name: ns.trim() };
	}
	return { kind: "all" };
}

function callDiscovery(code: string): ScriptDiscovery | undefined {
	const call = RETURN_CALL.exec(code);
	if (call === null) return undefined;
	const input = parseJson(call[2]);
	if (input === null || typeof input !== "object" || Array.isArray(input)) return { kind: "all" };
	const name = call[1];
	if (!RESOURCE_TOOLS.has(name.toLowerCase())) return { kind: "tool", name };
	const server = Object.hasOwn(input, "server") ? (input as { server?: unknown }).server : undefined;
	return typeof server === "string" ? { kind: "server", name: server } : { kind: "all" };
}

/** Specialise only complete source forms that cannot execute other discovery or tool calls. */
function scriptDiscovery(source: string): ScriptDiscovery {
	const code = source.trim();
	const helper = RETURN_HELPER.exec(code);
	if (helper !== null) return { kind: helper[1] === "describeNamespace" ? "namespace" : "tool", name: helper[3] };
	const fromApi = apiDiscovery(code);
	if (fromApi !== undefined) return fromApi;
	const fromCall = callDiscovery(code);
	if (fromCall !== undefined) return fromCall;
	const literal = RETURN_JSON.exec(code);
	return literal !== null && parseJson(literal[1]) !== undefined ? { kind: "none" } : { kind: "all" };
}

export function scriptDiscoveryServers<T>(
	source: string,
	servers: readonly T[],
	nameOf: (server: T) => string,
): readonly T[] {
	const scope = scriptDiscovery(source);
	switch (scope.kind) {
		case "all":
			return servers;
		case "none":
			return [];
		case "server":
			return servers.filter((server) => nameOf(server) === scope.name);
		case "namespace": {
			const identifier = toCodemodeIdentifier(scope.name);
			const key = comparable(scope.name);
			const matches = servers.filter((server) => {
				const raw = nameOf(server);
				const ns = mcpNamespace(raw);
				return toCodemodeIdentifier(raw) === identifier || comparable(raw) === key || comparable(ns) === key;
			});
			return matches.length > 0 ? matches : servers;
		}
		case "tool": {
			const lowered = scope.name.toLowerCase();
			if (!lowered.startsWith("mcp__") && !comparable(scope.name).startsWith("mcp")) return [];
			// Pi MCP may shorten names at its 64-character tool-name limit, including the server prefix.
			if (scope.name.length >= 64) return servers;
			const exact = servers.filter((server) => lowered.startsWith(`${mcpNamespace(nameOf(server)).toLowerCase()}__`));
			if (exact.length === 1) return exact;
			if (exact.length > 1) return servers;
			const folded = comparable(scope.name);
			const relaxed = servers.filter((server) => folded.startsWith(comparable(mcpNamespace(nameOf(server)))));
			return relaxed.length === 1 ? relaxed : servers;
		}
	}
}
