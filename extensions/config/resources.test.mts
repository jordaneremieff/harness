import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { CONFIG_DIR_NAME, getPackageDir, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import type { ConfigHost } from "./catalogue.ts";
import { ConfigBackend } from "./operations.ts";
import { loadPiSchema } from "./pi-schema.ts";
import type { ResourceItem, ResourcesView } from "./protocol.ts";
import { editorLaunch, resourceChange } from "./resources.ts";
import { publishSettings } from "./settings.ts";

type Handler = (data: unknown) => void;
function fakeBus() {
	const handlers = new Map<string, Set<Handler>>();
	return {
		emit(channel: string, data: unknown) {
			for (const handler of [...(handlers.get(channel) ?? [])]) handler(data);
		},
		on(channel: string, handler: Handler) {
			if (!handlers.has(channel)) handlers.set(channel, new Set());
			handlers.get(channel)?.add(handler);
			return () => handlers.get(channel)?.delete(handler);
		},
	};
}
const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function fixture(trusted = true) {
	const root = mkdtempSync(join(tmpdir(), "config-resources-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const bus = fakeBus();
	const env: Record<string, string> = {};
	const stop = publishSettings(bus, { agentDir, env });
	const host = (): ConfigHost => ({
		kind: "ordinary",
		agentDir,
		cwd,
		projectTrusted: trusted,
		bus,
		env,
		pi: { version: VERSION, packageDir: getPackageDir(), configDir: CONFIG_DIR_NAME, SettingsManager },
	});
	write(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: ["./kit", "./missing"], extensions: ["-builtin:mcp"], skills: ["!skills/ignored"] }),
	);
	write(join(agentDir, "extensions", "a", "index.ts"), "export default () => {};\n");
	write(join(agentDir, "skills", "one", "SKILL.md"), "---\nname: one\n---\nOne.\n");
	write(join(agentDir, "skills", "ignored", "SKILL.md"), "---\nname: ignored\n---\nIgnored.\n");
	write(join(agentDir, "prompts", "hello.md"), "Hello $ARGUMENTS\n");
	write(join(agentDir, "themes", "dark.json"), "{}\n");
	write(join(agentDir, "kit", "package.json"), JSON.stringify({ name: "kit" }));
	write(join(agentDir, "kit", "skills", "alpha", "SKILL.md"), "---\nname: alpha\n---\nAlpha.\n");
	write(join(agentDir, "kit", "prompts", "kit-prompt.md"), "Kit.\n");
	write(join(cwd, CONFIG_DIR_NAME, "settings.json"), "{}");
	write(join(cwd, CONFIG_DIR_NAME, "skills", "proj", "SKILL.md"), "---\nname: proj\n---\nProject.\n");
	const backend = new ConfigBackend(host);
	const local = (items: ResourceItem[]) =>
		items.filter((item) => item.path.startsWith(root) || item.path.startsWith("builtin:"));
	const view = async (): Promise<ResourcesView> => {
		const all = await backend.resources();
		return { ...all, items: local(all.items) };
	};
	return { root, agentDir, backend, view, host, stop };
}

describe("resource resolution", () => {
	it("names the built-in extensions that the installed settings reference declares", () => {
		const { builtins } = loadPiSchema(getPackageDir());
		assert.deepEqual(builtins, ["mcp", "llama.cpp", "codemode", "tool-search"]);
	});

	it("lists what Pi resolves from settings, packages, resource directories and built-ins", async () => {
		const { agentDir, view } = fixture();
		const resources = await view();
		const at = (suffix: string) => resources.items.find((item) => item.path.endsWith(suffix));
		const group = (item: ResourceItem | undefined) => resources.groups.find((group) => group.key === item?.group);

		const extension = at("extensions/a/index.ts");
		assert.equal(extension?.enabled, true);
		assert.equal(extension?.scope, "global");
		assert.equal(extension?.setting, "pi:/extensions");
		assert.equal(extension?.file?.markdown, false);
		assert.equal(group(extension)?.label, `User (${agentDir}/)`);

		const skill = at("skills/one/SKILL.md");
		assert.equal(skill?.name, "one");
		assert.equal(skill?.file?.markdown, true);
		assert.equal(skill?.setting, "pi:/skills");
		assert.equal(at("skills/ignored/SKILL.md")?.enabled, false, "a !pattern excludes a skill");

		assert.equal(at("prompts/hello.md")?.name, "hello.md");
		assert.equal(at("prompts/hello.md")?.file?.markdown, true);
		assert.equal(at("themes/dark.json")?.kind, "themes");

		const mcp = resources.items.find((item) => item.path === "builtin:mcp");
		assert.equal(mcp?.enabled, false, "-builtin:mcp disables a built-in extension");
		assert.equal(mcp?.name, "mcp");
		assert.equal(group(mcp)?.label, "Built-in");
		assert.equal(resources.items.filter((item) => item.path.startsWith("builtin:")).length, 4);

		const alpha = at("kit/skills/alpha/SKILL.md");
		assert.equal(group(alpha)?.origin, "package");
		assert.equal(group(alpha)?.source, "./kit");
		assert.equal(group(alpha)?.label, "./kit (user)");
		assert.equal(alpha?.setting, "pi:/packages");
		assert.equal(at("kit/prompts/kit-prompt.md")?.group, alpha?.group);

		assert.equal(at("skills/proj/SKILL.md")?.scope, "project");
		assert.ok(
			resources.notes.some((note) => note.includes("./missing (user)")),
			"an uninstalled package is reported",
		);
	});

	it("leaves project resources out when the project is not trusted", async () => {
		const { view } = fixture(false);
		const resources = await view();
		assert.ok(!resources.items.some((item) => item.path.endsWith("skills/proj/SKILL.md")));
	});

	it("installs nothing while it resolves", async () => {
		const { backend } = fixture();
		await backend.resources();
		// The missing package stays absent: resolution only reports it.
		const resources = await backend.resources();
		assert.ok(resources.notes.some((note) => note.includes("not installed")));
	});
});

describe("resource switches", () => {
	it("writes a -pattern to the resource list of the settings file that holds the resource", async () => {
		const { backend, view } = fixture();
		const snapshot = backend.snapshot();
		const resources = await view();
		const skill = resources.items.find((item) => item.path.endsWith("skills/one/SKILL.md")) as ResourceItem;
		const change = resourceChange(snapshot, skill, resources, false);
		assert.ok(!("problem" in change), "problem" in change ? change.problem : "");
		assert.deepEqual(change, {
			id: "pi:/skills",
			scope: "global",
			action: "set",
			base: { present: true, value: ["!skills/ignored"] },
			value: ["!skills/ignored", "-skills/one/SKILL.md"],
		});
		const result = await backend.edit({ mode: "commit", changes: [change] });
		assert.equal(result.outcome, "committed");
		const after = await view();
		assert.equal(after.items.find((item) => item.key === skill.key)?.enabled, false);
		// A second switch replaces the first entry for the same file.
		const next = resourceChange(backend.snapshot(), skill, after, true);
		assert.ok(!("problem" in next));
		assert.deepEqual((next as { value: unknown }).value, ["!skills/ignored", "+skills/one/SKILL.md"]);
	});

	it("builds on the value an unsaved draft of the same list already holds", async () => {
		const { backend, view } = fixture();
		const snapshot = backend.snapshot();
		const resources = await view();
		const one = resources.items.find((item) => item.path.endsWith("skills/one/SKILL.md")) as ResourceItem;
		const change = resourceChange(snapshot, one, resources, false);
		assert.ok(!("problem" in change));
		const next = resourceChange(snapshot, one, resources, false, (change as { value: unknown }).value as never);
		assert.ok(!("problem" in next));
		assert.deepEqual((next as { value: unknown }).value, ["!skills/ignored", "-skills/one/SKILL.md"]);
	});

	it("writes the filter of the package that holds the resource", async () => {
		const { backend, view, agentDir } = fixture();
		const snapshot = backend.snapshot();
		const resources = await view();
		const alpha = resources.items.find((item) => item.path.endsWith("kit/skills/alpha/SKILL.md")) as ResourceItem;
		const change = resourceChange(snapshot, alpha, resources, false);
		assert.ok(!("problem" in change), "problem" in change ? change.problem : "");
		assert.deepEqual(change, {
			id: "pi:/packages",
			scope: "global",
			action: "set",
			base: { present: true, value: ["./kit", "./missing"] },
			value: ["./kit", "./missing"].map((source) =>
				source === "./kit" ? { source, skills: ["-skills/alpha/SKILL.md"] } : source,
			),
		});
		const result = await backend.edit({ mode: "commit", changes: [change] });
		assert.equal(result.outcome, "committed");
		const after = await view();
		assert.equal(after.items.find((item) => item.key === alpha.key)?.enabled, false);
		assert.equal(
			after.items.find((item) => item.path.endsWith("kit/prompts/kit-prompt.md"))?.enabled,
			true,
			"the other kind of the package stays loaded",
		);
		// A switch on keeps the package in its filter form, as Pi's own resource screen does.
		const back = resourceChange(backend.snapshot(), alpha, after, true);
		assert.ok(!("problem" in back));
		await backend.edit({ mode: "commit", changes: [back as never] });
		const packages = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).packages;
		assert.deepEqual(packages, [{ source: "./kit", skills: ["+skills/alpha/SKILL.md"] }, "./missing"]);
		assert.equal((await view()).items.find((item) => item.key === alpha.key)?.enabled, true);
	});

	it("writes a built-in switch as the built-in path", async () => {
		const { backend, view } = fixture();
		const resources = await view();
		const mcp = resources.items.find((item) => item.path === "builtin:mcp") as ResourceItem;
		const change = resourceChange(backend.snapshot(), mcp, resources, true);
		assert.ok(!("problem" in change));
		assert.deepEqual((change as { value: unknown }).value, ["+builtin:mcp"]);
	});
});

describe("open in the Markdown editor", () => {
	function withEditor(backend: ConfigBackend, root: string, marker: unknown) {
		const app = join(root, "Markdown Reader.app");
		write(join(app, "Contents", "Resources", "build.json"), JSON.stringify(marker));
		const snapshot = backend.snapshot();
		const entry = (id: string, value: string) => ({
			id,
			group: "harness" as const,
			category: "markdown",
			path: [id.split("/")[1] ?? ""],
			label: id,
			description: "",
			kind: "setting" as const,
			value: { type: "string" as const },
			scopes: ["machine" as const],
			owner: "markdown",
			ownerState: "available" as const,
			saved: {},
			resolved: { value, source: "default" as const },
			apply: { timing: "use" as const, text: "" },
			diagnostics: [],
		});
		snapshot.entries.set("harness:/markdown/app", entry("harness:/markdown/app", app));
		snapshot.entries.set("harness:/markdown/dir", entry("harness:/markdown/dir", join(root, "store")));
		return { app, snapshot };
	}

	it("launches the reader window with the arguments for a local file", async () => {
		const { backend, root, view } = fixture();
		const { app, snapshot } = withEditor(backend, root, { contract: 1, editorOpen: 1 });
		const resources = await view();
		const prompt = resources.items.find((item) => item.path.endsWith("prompts/hello.md")) as ResourceItem;
		const launch = editorLaunch(snapshot, prompt);
		assert.ok(!("problem" in launch), "problem" in launch ? launch.problem : "");
		assert.deepEqual(launch.argv, [
			"/usr/bin/open",
			"-n",
			"-a",
			app,
			"--args",
			"--editor",
			"--surface",
			"window",
			"--store",
			join(root, "store"),
			"--intent",
			"file",
			prompt.path,
		]);
	});

	it("refuses a file that is not Markdown and a reader that cannot edit a local file", async () => {
		const { backend, root, view } = fixture();
		const { snapshot } = withEditor(backend, root, { contract: 1 });
		const resources = await view();
		const theme = resources.items.find((item) => item.path.endsWith("themes/dark.json")) as ResourceItem;
		const refused = editorLaunch(snapshot, theme);
		assert.ok("problem" in refused);
		const prompt = resources.items.find((item) => item.path.endsWith("prompts/hello.md")) as ResourceItem;
		const old = editorLaunch(snapshot, prompt);
		assert.ok("problem" in old && old.problem.includes("cannot edit a local file"));
	});

	it("reports the editor as unknown when the Markdown owner is not loaded", async () => {
		const { view } = fixture();
		const resources = await view();
		assert.equal(resources.editor.available, false);
		assert.match(resources.editor.reason, /Markdown extension is not loaded/u);
	});
});
