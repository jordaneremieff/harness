import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PANE_PROTOCOL } from "./live-protocol.ts";
import { EDITOR_OPEN, PANE_MODE } from "./pane-command.ts";

/**
 * The argument lists that the extension builds for a project, from the command and from an
 * agent's show, end to end. With PI_MARKDOWN_CHECK_APP naming a built reader app, the app parses
 * each list with its own launch parser and opens it offscreen (`--project-check --launch-file`);
 * without it, the lists are checked against a stand-in manifest only.
 */
const built = process.env.PI_MARKDOWN_CHECK_APP;

function repository(): string {
	const dir = mkdtempSync(join(tmpdir(), "project-launch-"));
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", ["-C", dir, ...args], {
			env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
		});
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Check");
	git("config", "user.email", "check@example.invalid");
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\n");
	git("add", "-A");
	git("commit", "-q", "-m", "Add a");
	writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\nexport const b = 3;\n");
	git("commit", "-q", "-am", "Change b");
	return dir;
}

function standInApp(root: string): string {
	const app = join(root, "Stand-in.app");
	mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
	writeFileSync(
		join(app, "Contents", "Resources", "build.json"),
		JSON.stringify({
			contract: 1,
			pane: PANE_MODE,
			paneOpenRequest: 1,
			editorOpen: EDITOR_OPEN,
			paneProtocol: PANE_PROTOCOL,
			projectOpen: 1,
		}),
	);
	return app;
}

/** The argv after the executable, without the one-use live configuration that a pane adds. */
function launchArguments(argv: string[]): string[] {
	const live = argv.indexOf("--live");
	return live < 0 ? argv : [...argv.slice(0, live), ...argv.slice(live + 2)];
}

async function commandArguments(dir: string, app: string, store: string): Promise<string[]> {
	const project = await import("./project.ts");
	const reveal = await import("./reveal.ts");
	const request = await project.commandRequest("changes", `${dir} HEAD`, dir, (path) => path);
	const subject = await project.projectSubject(request);
	const origin = { version: 1, terminal: "Rex", application: { bundleId: "com.superlogical.rex" } };
	let opened: string[] | undefined;
	const notice = await reveal.openProject(subject, AbortSignal.timeout(10_000), {
		runtime: {
			async run(_executable, args, options) {
				if (args[1] === "capture") return { stdout: JSON.stringify(origin) };
				opened = JSON.parse(options.input ?? "null").argv;
				return { stdout: JSON.stringify({ version: 1, outcome: "created", detail: "Created.", receipt: {} }) };
			},
		},
	});
	assert.match(notice, /Rex created a reader pane for the project changes/u);
	assert.ok(opened, "the command asks Rex for a pane that runs the app");
	assert.equal(opened[0], join(app, "Contents", "MacOS", "MarkdownReader"));
	assert.ok(opened.includes("--store") && opened[opened.indexOf("--store") + 1] === store);
	return opened.slice(1);
}

async function showArguments(dir: string, app: string): Promise<string[]> {
	const { showStored } = await import("./live-show.ts");
	const server = createServer((request, response) => {
		request.resume();
		response.setHeader("content-type", "application/json");
		response.end(
			JSON.stringify(
				request.url === "/reserve"
					? { ok: true, path: join(dir, "launch.json"), expiresAt: Date.now() + 60_000 }
					: { ok: true },
			),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const config = {
			version: 1 as const,
			endpoint: `http://127.0.0.1:${address.port}`,
			token: "a".repeat(64),
			live: PANE_PROTOCOL as typeof PANE_PROTOCOL,
			conversation: "check",
			hostPid: process.pid,
		};
		const result = (await showStored(
			undefined,
			{ project: { root: dir, path: "src/a.ts", line: 2 } },
			{ store: { root: "/srv/store" } as never, app, cwd: dir, connection: async () => config },
		)) as { status: string; argv?: string[]; message?: string };
		assert.equal(result.status, "launch", result.message);
		assert.ok(result.argv);
		assert.equal(result.argv[0], join(app, "Contents", "MacOS", "MarkdownReader"));
		assert.deepEqual(result.argv.slice(-2), ["--live", join(dir, "launch.json")]);
		return launchArguments(result.argv.slice(1));
	} finally {
		server.close();
	}
}

test("the command and an agent's show launch the project that they name", async () => {
	const dir = repository();
	const saved = { app: process.env.PI_MARKDOWN_APP, store: process.env.PI_MARKDOWN_DIR };
	const app = built ?? standInApp(dir);
	const store = join(dir, "store");
	process.env.PI_MARKDOWN_APP = app;
	process.env.PI_MARKDOWN_DIR = store;
	try {
		const cases = [
			{
				name: "command changes at a commit",
				argv: await commandArguments(dir, app, store),
				expect: { view: "changes", compareKind: "commit" },
			},
			{
				name: "agent show of a file",
				argv: await showArguments(dir, app),
				expect: { view: "files", path: "src/a.ts" },
			},
		];
		assert.deepEqual(cases[0]?.argv.slice(0, 3), ["--project", "--surface", "pane"]);
		assert.ok(cases[0]?.argv.join(" ").includes("--compare commit:HEAD"));
		assert.deepEqual(cases[1]?.argv.slice(0, 3), ["--project", "--surface", "pane"]);
		assert.ok(cases[1]?.argv.join(" ").includes("--path src/a.ts --line 2"));
		if (!built) return;
		const file = join(dir, "cases.json"),
			out = join(dir, "report.json");
		writeFileSync(file, JSON.stringify({ cases }));
		try {
			execFileSync(join(built, "Contents", "MacOS", "MarkdownReader"), [
				"--project-check",
				"--launch-file",
				file,
				"--out",
				out,
			]);
		} catch {
			// The report names each failed case; a nonzero exit alone says nothing more.
		}
		const report = JSON.parse(readFileSync(out, "utf8")) as {
			checks: { name: string; status: string; detail: string }[];
		};
		assert.equal(report.checks.length, cases.length);
		for (const check of report.checks) assert.equal(check.status, "passed", `${check.name}: ${check.detail}`);
	} finally {
		for (const [key, value] of [
			["PI_MARKDOWN_APP", saved.app],
			["PI_MARKDOWN_DIR", saved.store],
		] as const)
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		rmSync(dir, { recursive: true, force: true });
	}
});
