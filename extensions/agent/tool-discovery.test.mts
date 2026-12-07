import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import { allowsDefaultToolSearch, registerDefaultToolSearch, TOOL_SEARCH_BUILTIN } from "./tool-discovery.ts";

const root = "/harness/extensions";
const search = {
	name: "tool_search",
	exposure: "default",
	sourceInfo: { path: TOOL_SEARCH_BUILTIN },
	reachesTools: () => "all",
};
const deferred = (name: string, path = join(root, "google", "index.ts")) => ({
	name,
	exposure: "deferred",
	sourceInfo: { path },
});

const recorded = [{ type: "message", message: { role: "system" } }];

function host(options: { settings?: object; active?: string[]; tools?: object[]; branch?: object[] } = {}) {
	const handlers: ((event: { reason: string }, ctx: object) => void)[] = [];
	const state = { active: options.active ?? ["read"], set: 0 };
	const pi = {
		on: (name: string, handler: (event: { reason: string }, ctx: object) => void) => {
			if (name === "session_start") handlers.push(handler);
		},
		getSettings: () => options.settings ?? {},
		getActiveTools: () => state.active,
		getAllTools: () => options.tools ?? [search, deferred("gmail_search")],
		setActiveTools: (names: string[]) => {
			state.active = names;
			state.set++;
		},
	};
	return {
		pi: pi as unknown as Parameters<typeof registerDefaultToolSearch>[0],
		state,
		start: (reason: string) => {
			for (const handler of handlers)
				handler({ reason }, { sessionManager: { getBranch: () => options.branch ?? [] } });
		},
	};
}

it("a fresh CLI session with deferred harness tools gains the built-in search", (t) => {
	for (const argv of [[], ["--continue"], ["--session-id", "first"]]) {
		const h = host();
		registerDefaultToolSearch(h.pi, root, parseArgs(argv));
		h.start("startup");
		assert.deepEqual(h.state.active, ["read", "tool_search"], argv.join(" "));
	}

	const store = mkdtempSync(join(tmpdir(), "tool-discovery-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	mkdirSync(join(store, "extensions", "google"), { recursive: true });
	writeFileSync(join(store, "extensions", "google", "index.ts"), "");
	symlinkSync(join(store, "extensions"), join(store, "configured"));
	const linked = host({ tools: [search, deferred("gmail_search", join(store, "configured", "google", "index.ts"))] });
	registerDefaultToolSearch(linked.pi, join(store, "extensions"), parseArgs([]));
	linked.start("startup");
	assert.deepEqual(
		linked.state.active,
		["read", "tool_search"],
		"a symlinked configured path names the same extension",
	);
});

it("explicit exclusions, restored loadouts and foreign deferred tools leave the selection alone", () => {
	const cases: [string[], string, Parameters<typeof host>[0]?][] = [
		[["--no-tools"], "startup"],
		[["--tools", "read"], "startup"],
		[["--tools", "-tool_search"], "startup"],
		[["--continue"], "startup", { branch: recorded }],
		[[], "resume"],
		[[], "reload"],
		[[], "startup", { settings: { codemode: { mode: "only" } } }],
		[[], "startup", { settings: { defaultTools: ["read"] } }],
		[[], "startup", { tools: [search, deferred("mcp_tool", "/elsewhere/mcp.ts")] }],
		[[], "startup", { tools: [deferred("gmail_search")] }],
		[[], "startup", { active: ["read", "tool_search"] }],
	];
	for (const [argv, reason, options] of cases) {
		const h = host(options);
		registerDefaultToolSearch(h.pi, root, parseArgs(argv));
		h.start(reason);
		assert.equal(h.state.set, 0, `${argv.join(" ")} ${reason} ${JSON.stringify(options ?? {})}`);
	}
	const sdk = host();
	registerDefaultToolSearch(sdk.pi, root, undefined);
	sdk.start("startup");
	assert.equal(sdk.state.set, 0, "an SDK host keeps its own selection");
});

it("settings modifiers decide default reach for the native host", () => {
	assert.equal(allowsDefaultToolSearch({} as never), true);
	assert.equal(allowsDefaultToolSearch({ defaultTools: ["+web_read"] } as never), true);
	assert.equal(allowsDefaultToolSearch({ defaultTools: ["-tool_search"] } as never), false);
	assert.equal(allowsDefaultToolSearch({ defaultTools: ["-tool_search", "+tool_search"] } as never), true);
	assert.equal(allowsDefaultToolSearch({ defaultTools: ["read"] } as never), false);
	assert.equal(allowsDefaultToolSearch({ codemode: { mode: "only" } } as never), false);
});
