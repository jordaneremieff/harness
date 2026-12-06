import { toCodemodeIdentifier } from "@earendil-works/pi-codemode";
import { mcpNamespace } from "@earendil-works/pi-mcp";

type ScriptDiscovery =
	| { readonly kind: "all" | "none" }
	| { readonly kind: "namespace" | "server" | "tool"; readonly name: string };

const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const RETURN_HELPER =
	/^return[ \t]+(?:await[ \t]+)?(describeNamespace|describeTool)\s*\(\s*(["'])([A-Za-z0-9_-]+)\2\s*\)\s*;?$/u;
const RETURN_CALL = /^return[ \t]+(?:await[ \t]+)?tools\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([\s\S]*)\)\s*;?$/u;
const RETURN_JSON = /^return[ \t]+([\s\S]+?)\s*;?$/u;

function parseJson(input: string): unknown {
	try {
		return JSON.parse(input);
	} catch {
		return undefined;
	}
}

/** Specialise only complete source forms that cannot execute other discovery or tool calls. */
function scriptDiscovery(source: string): ScriptDiscovery {
	const code = source.trim();
	const helper = RETURN_HELPER.exec(code);
	if (helper !== null) return { kind: helper[1] === "describeNamespace" ? "namespace" : "tool", name: helper[3] };
	const call = RETURN_CALL.exec(code);
	if (call !== null) {
		const input = parseJson(call[2]);
		if (input === null || typeof input !== "object" || Array.isArray(input)) return { kind: "all" };
		const name = call[1];
		if (!RESOURCE_TOOLS.has(name)) return { kind: "tool", name };
		const server = Object.hasOwn(input, "server") ? (input as { server?: unknown }).server : undefined;
		return typeof server === "string" ? { kind: "server", name: server } : { kind: "all" };
	}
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
			return servers.filter((server) => toCodemodeIdentifier(nameOf(server)) === identifier);
		}
		case "tool": {
			if (!scope.name.startsWith("mcp__")) return [];
			// Pi MCP may shorten names at its 64-character tool-name limit, including the server prefix.
			if (scope.name.length >= 64) return servers;
			const matches = servers.filter((server) => scope.name.startsWith(`${mcpNamespace(nameOf(server))}__`));
			return matches.length === 1 ? matches : servers;
		}
	}
}
