import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { CONFIG_DIR_NAME, getPackageDir, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import type { ConfigHost } from "./catalogue.ts";
import { rexPane } from "./command.ts";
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
			resources.notes.some((note) => note.includes("./missing")),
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
		assert.ok(resources.notes.some((note) => note.includes("not installed in their configured form")));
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

describe("resource switches that keep what Pi loads", () => {
	function bare(globalSettings: object, projectSettings: object = {}) {
		const root = mkdtempSync(join(tmpdir(), "config-resource-switch-"));
		roots.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		const bus = fakeBus();
		publishSettings(bus, { agentDir, env: {} });
		write(join(agentDir, "settings.json"), JSON.stringify(globalSettings));
		write(join(cwd, CONFIG_DIR_NAME, "settings.json"), JSON.stringify(projectSettings));
		const backend = new ConfigBackend(() => ({
			kind: "ordinary",
			agentDir,
			cwd,
			projectTrusted: true,
			bus,
			env: {},
			pi: { version: VERSION, packageDir: getPackageDir(), configDir: CONFIG_DIR_NAME, SettingsManager },
		}));
		const listed = async () => (await backend.resources()).items.filter((item) => item.path.startsWith(root));
		const flip = async (match: (item: ResourceItem) => boolean, enabled: boolean) => {
			const item = (await listed()).find(match);
			assert.ok(item, "the resource is listed");
			const change = await backend.resourceToggle({ key: item.key, enabled });
			assert.equal((await backend.edit({ mode: "commit", changes: [change] })).outcome, "committed");
			return { change, after: (await listed()).find((next) => next.key === item.key) };
		};
		return { root, agentDir, cwd, backend, listed, flip };
	}

	it("keeps a settings path entry and adds the override beside it", async () => {
		const user = bare({ extensions: ["custom/foo.ts"] });
		write(join(user.agentDir, "custom", "foo.ts"), "export default () => {};\n");
		const off = await user.flip((item) => item.path.endsWith("custom/foo.ts"), false);
		assert.deepEqual(off.change.value, ["custom/foo.ts", "-custom/foo.ts"]);
		assert.equal(off.after?.enabled, false, "the resource stays listed, switched off");
		const on = await user.flip((item) => item.path.endsWith("custom/foo.ts"), true);
		assert.deepEqual(on.change.value, ["custom/foo.ts", "+custom/foo.ts"]);
		assert.equal(on.after?.enabled, true);

		const project = bare({}, { prompts: ["extra/p.md"] });
		write(join(project.cwd, CONFIG_DIR_NAME, "extra", "p.md"), "Hi\n");
		const projectOff = await project.flip((item) => item.path.endsWith("extra/p.md"), false);
		assert.equal(projectOff.change.scope, "project");
		assert.deepEqual(projectOff.change.value, ["extra/p.md", "-extra/p.md"]);
		assert.equal(projectOff.after?.enabled, false);
	});

	it("replaces every override form that Pi matches for the same file", async () => {
		const fixture = bare({});
		const skill = join(fixture.cwd, CONFIG_DIR_NAME, "skills", "proj", "SKILL.md");
		write(join(fixture.cwd, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ skills: [`-${skill}`] }));
		write(skill, "---\nname: proj\n---\nP.\n");
		const absolute = await fixture.flip((item) => item.path === skill, true);
		assert.deepEqual(absolute.change.value, ["+skills/proj/SKILL.md"]);
		assert.equal(absolute.after?.enabled, true);

		const directory = bare({ skills: ["-skills/one"] });
		write(join(directory.agentDir, "skills", "one", "SKILL.md"), "---\nname: one\n---\nOne.\n");
		const one = await directory.flip((item) => item.name === "one", true);
		assert.deepEqual(one.change.value, ["+skills/one/SKILL.md"]);
		assert.equal(one.after?.enabled, true);
	});

	it("names the first file switched on under an empty package filter", async () => {
		const fixture = bare({ packages: [{ source: "./kit", skills: [] }] });
		write(join(fixture.agentDir, "kit", "package.json"), JSON.stringify({ name: "kit" }));
		write(join(fixture.agentDir, "kit", "skills", "alpha", "SKILL.md"), "---\nname: alpha\n---\nA.\n");
		write(join(fixture.agentDir, "kit", "skills", "beta", "SKILL.md"), "---\nname: beta\n---\nB.\n");
		const alpha = await fixture.flip((item) => item.name === "alpha", true);
		assert.deepEqual(alpha.change.value, [{ source: "./kit", skills: ["skills/alpha/SKILL.md"] }]);
		const state = Object.fromEntries((await fixture.listed()).map((item) => [item.name, item.enabled]));
		assert.deepEqual(state, { alpha: true, beta: false });
	});

	it("says what loads once the drafts are saved", async () => {
		const fixture = bare({});
		write(join(fixture.agentDir, "skills", "one", "SKILL.md"), "---\nname: one\n---\nOne.\n");
		const resources = await fixture.backend.resources({ global: { skills: ["-skills/one/SKILL.md"] } });
		const one = resources.items.find((item) => item.name === "one");
		assert.equal(one?.enabled, true);
		assert.equal(one?.draft, false);
		const removed = await fixture.backend.resources({ global: { skills: null } });
		assert.equal(removed.items.find((item) => item.name === "one")?.draft, true);
		assert.equal((await fixture.backend.resources()).items.find((item) => item.name === "one")?.draft, undefined);
	});

	it("offers Edit only for Markdown files and names packages that need an install", async () => {
		const fixture = bare({ skills: ["notes.txt"], packages: ["git:example.invalid/none/repo"] });
		write(join(fixture.agentDir, "notes.txt"), "plain\n");
		const listed = await fixture.backend.resources();
		const notes = listed.items.find((item) => item.path.endsWith("notes.txt"));
		assert.equal(notes?.file?.markdown, false);
		assert.ok(listed.notes.some((note) => note.includes("git:example.invalid/none/repo")));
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

	it("runs the reader's pane editor for a local file", async () => {
		const { backend, root, view } = fixture();
		const { app, snapshot } = withEditor(backend, root, { contract: 1, editorOpen: 1, pane: 1 });
		const resources = await view();
		const prompt = resources.items.find((item) => item.path.endsWith("prompts/hello.md")) as ResourceItem;
		const launch = editorLaunch(snapshot, prompt);
		assert.ok(!("problem" in launch), "problem" in launch ? launch.problem : "");
		assert.deepEqual(launch.argv, [
			join(app, "Contents", "MacOS", "MarkdownReader"),
			"--editor",
			"--surface",
			"pane",
			"--store",
			join(root, "store"),
			"--intent",
			"file",
			prompt.path,
		]);
	});

	it("refuses a file that is not Markdown and a reader that cannot edit a local file in a pane", async () => {
		const { backend, root, view } = fixture();
		const { snapshot } = withEditor(backend, root, { contract: 1, editorOpen: 1 });
		const resources = await view();
		const theme = resources.items.find((item) => item.path.endsWith("themes/dark.json")) as ResourceItem;
		const refused = editorLaunch(snapshot, theme);
		assert.ok("problem" in refused);
		const prompt = resources.items.find((item) => item.path.endsWith("prompts/hello.md")) as ResourceItem;
		const old = editorLaunch(snapshot, prompt);
		assert.ok("problem" in old && old.problem.includes("cannot edit a local file in a pane"));
	});

	it("refuses Edit outside a Rex pane and opens nothing else", async () => {
		const { backend, root, view } = fixture();
		const { snapshot } = withEditor(backend, root, { contract: 1, editorOpen: 1, pane: 1 });
		const resources = await view();
		const prompt = resources.items.find((item) => item.path.endsWith("prompts/hello.md")) as ResourceItem;
		const opened = backend.snapshot;
		backend.snapshot = () => snapshot;
		try {
			await assert.rejects(backend.resourceOpen(prompt.key, undefined), /not in a Rex pane/u);
		} finally {
			backend.snapshot = opened;
		}
	});

	it("accepts only a well-formed Rex pane route from the app", () => {
		assert.deepEqual(rexPane({ server: "unix:///tmp/rex.sock", block: "block:01a2" }), {
			server: "unix:///tmp/rex.sock",
			block: "block:01a2",
		});
		for (const value of [
			undefined,
			{ server: "unix:///tmp/rex.sock" },
			{ server: "", block: "block:1" },
			{ server: "unix:///tmp/rex.sock", block: "session:1" },
			{ server: "unix:///tmp/rex.sock\n", block: "block:1" },
			{ server: "unix:///tmp/rex.sock", block: "block:1 2" },
		])
			assert.equal(rexPane(value), undefined);
	});

	it("reports the editor as unknown when the Markdown owner is not loaded", async () => {
		const { view } = fixture();
		const resources = await view();
		assert.equal(resources.editor.available, false);
		assert.match(resources.editor.reason, /Markdown extension is not loaded/u);
	});
});
