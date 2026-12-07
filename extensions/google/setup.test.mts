import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ACCOUNT, createFake, errorCode, methodCalls } from "./fake-gws.test-support.mts";
import { sha256 } from "./files.ts";
import { ACCOUNT_FILE, GoogleRuntime, SCOPES } from "./gws.ts";
import { ok } from "./result.ts";
import { managedExecutable } from "./settings.ts";
import {
	googleToolRuntime,
	importClient,
	installGws,
	parseSetupArgs,
	type SetupDeps,
	scopesFor,
	setup,
	update,
} from "./setup.ts";

const DESKTOP_CLIENT = {
	installed: {
		client_id: "id.apps.googleusercontent.com",
		client_secret: "secret",
		redirect_uris: ["http://localhost"],
	},
};

function deps(overrides: Partial<SetupDeps> = {}): SetupDeps {
	return {
		fetch: async () => new Response("unused", { status: 404 }),
		platformKey: "test",
		release: { version: "0.22.5", assets: {} },
		log: () => undefined,
		openUrl: () => undefined,
		...overrides,
	};
}

test("scopesFor gives one scope set per service and access level", () => {
	assert.deepEqual(scopesFor(["gmail", "drive"], "read"), [SCOPES.gmailRead, SCOPES.driveRead]);
	assert.deepEqual(scopesFor(["gmail", "sheets", "calendar"], "write"), [
		SCOPES.gmailModify,
		SCOPES.sheets,
		SCOPES.calendar,
	]);
	assert.deepEqual(scopesFor(["docs", "slides", "tasks"], "read"), [
		SCOPES.docsRead,
		SCOPES.slidesRead,
		SCOPES.tasksRead,
	]);
	assert.deepEqual(scopesFor(["docs", "slides", "tasks"], "write"), [SCOPES.docs, SCOPES.slidesRead, SCOPES.tasks]);
	assert.deepEqual(parseSetupArgs([]), {
		client: undefined,
		account: undefined,
		services: ["gmail", "drive", "sheets", "calendar", "docs", "slides", "tasks"],
		access: "read",
	});
	assert.deepEqual(parseSetupArgs(["--services", "docs,tasks", "--access", "write"]).services, ["docs", "tasks"]);
	assert.throws(() => parseSetupArgs(["--services", "gmail,keep"]), /keep/);
	assert.throws(() => parseSetupArgs(["--access", "admin"]), /read or write/);
});

test("installGws installs a verified archive once and refuses a digest mismatch", async () => {
	const root = await mkdtemp(join(tmpdir(), "google-install-"));
	try {
		const source = join(root, "source");
		await mkdir(source);
		await writeFile(join(source, "gws"), `#!/bin/sh\necho "gws 0.22.5"\n`, { mode: 0o755 });
		const archivePath = join(root, "gws.tar.gz");
		assert.equal(spawnSync("/usr/bin/tar", ["-czf", archivePath, "-C", source, "./gws"]).status, 0);
		const archive = await readFile(archivePath);
		const release = { version: "0.22.5", assets: { test: { name: "gws.tar.gz", sha256: sha256(archive) } } };
		let downloads = 0;
		const fetch = (async () => {
			downloads += 1;
			return new Response(archive);
		}) as typeof globalThis.fetch;
		const executable = join(root, "bin", "0.22.5", "gws");
		assert.deepEqual(await installGws(executable, deps({ fetch, release })), { installed: true });
		assert.equal((await stat(executable)).mode & 0o111, 0o111);
		assert.deepEqual(await installGws(executable, deps({ fetch, release })), { installed: false });
		assert.equal(downloads, 1);
		const wrong = { version: "0.22.5", assets: { test: { name: "gws.tar.gz", sha256: "0".repeat(64) } } };
		const other = join(root, "other", "gws");
		await assert.rejects(
			installGws(other, deps({ fetch, release: wrong })),
			(error: { code?: string }) => error.code === "CHECKSUM_MISMATCH",
		);
		await assert.rejects(stat(other));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an authorised tool use repairs a missing or replaced managed build with the pinned archive", async () => {
	const fake = await createFake({
		scopes: [SCOPES.gmailRead],
		responses: { "gmail users labels list": { stdout: { labels: [] } } },
	});
	try {
		const source = join(fake.root, "source");
		await mkdir(source);
		await copyFile(fake.executable, join(source, "gws"));
		const archivePath = join(fake.root, "gws.tar.gz");
		assert.equal(spawnSync("/usr/bin/tar", ["-czf", archivePath, "-C", source, "./gws"]).status, 0);
		const archive = await readFile(archivePath);
		const { PI_GOOGLE_EXECUTABLE: _override, ...env } = fake.env;
		const executable = managedExecutable(fake.agentDir);
		const requests: string[] = [];
		const runtime = googleToolRuntime(
			fake.agentDir,
			env,
			deps({
				release: { version: "0.22.5", assets: { test: { name: "gws.tar.gz", sha256: sha256(archive) } } },
				fetch: async (url) => {
					requests.push(String(url));
					return new Response(archive);
				},
			}),
		);
		const run = () =>
			runtime.run({ scopes: [SCOPES.gmailRead] }, undefined, async ({ call }) =>
				ok(await call("gmail", ["users", "labels", "list"])),
			);
		assert.equal((await runtime.status()).data?.ready, false);
		assert.equal((await runtime.run({ local: true }, undefined, async () => ok(undefined))).status, "ok");
		await assert.rejects(stat(executable), { code: "ENOENT" });
		assert.deepEqual(requests, []);
		assert.equal((await run()).status, "ok");
		assert.equal((await run()).status, "ok");
		assert.equal(requests.length, 1);
		await writeFile(executable, '#!/bin/sh\necho "gws 0.23.0"\n');
		assert.equal((await runtime.status()).data?.ready, false);
		assert.equal(requests.length, 1);
		assert.equal((await run()).status, "ok");
		assert.deepEqual(
			requests,
			Array(2).fill("https://github.com/googleworkspace/cli/releases/download/v0.22.5/gws.tar.gz"),
		);
		assert.equal(methodCalls(await fake.calls(), "gmail users labels list").length, 3);
		const write = await runtime.run({ scopes: [SCOPES.gmailModify] }, undefined, async () =>
			assert.fail("unexpected dispatch"),
		);
		assert.equal(errorCode(write), "SCOPE_REQUIRED");
	} finally {
		await fake.cleanup();
	}
});

test("automatic repair never downloads for custom paths, redirected paths, unproven versions or missing credentials", async () => {
	const fake = await createFake({ version: "gws 0.23.0\n" });
	try {
		const { PI_GOOGLE_EXECUTABLE: _override, ...env } = fake.env;
		let downloads = 0;
		const installer = deps({
			release: { version: "0.22.5", assets: { test: { name: "fake.tar.gz", sha256: "0".repeat(64) } } },
			fetch: async () => {
				downloads++;
				return new Response("unexpected fetch");
			},
		});
		const run = (runtime: GoogleRuntime) => runtime.run({}, undefined, async () => assert.fail("unexpected dispatch"));
		const original = await readFile(fake.executable, "utf8");
		assert.equal(
			errorCode(await run(googleToolRuntime(fake.agentDir, fake.env, installer))),
			"BACKEND_VERSION_MISMATCH",
		);
		assert.equal(await readFile(fake.executable, "utf8"), original);

		const runtime = googleToolRuntime(fake.agentDir, env, installer);
		const executable = managedExecutable(fake.agentDir);
		await mkdir(dirname(executable), { recursive: true });
		await symlink(fake.executable, executable);
		assert.equal(errorCode(await run(runtime)), "CONFIG_ERROR");
		await rm(executable);
		await writeFile(executable, "#!/bin/sh\nexit 5\n", { mode: 0o755 });
		assert.equal(errorCode(await run(runtime)), "BACKEND_ERROR");
		await writeFile(executable, '#!/bin/sh\necho "unknown build"\n');
		assert.equal(errorCode(await run(runtime)), "BACKEND_ERROR");
		await rm(executable);
		await rm(join(fake.configDir, "credentials.enc"));
		assert.equal(errorCode(await run(runtime)), "AUTH_REQUIRED");
		assert.equal(downloads, 0);
	} finally {
		await fake.cleanup();
	}
});

test("managed downloads use deadlines, reject oversized bodies and cancel their readers", async () => {
	const fake = await createFake();
	try {
		const executable = managedExecutable(fake.agentDir);
		const release = { version: "0.22.5", assets: { test: { name: "gws.tar.gz", sha256: "0".repeat(64) } } };
		const oversizedArchive = new Response("tiny", { headers: { "content-length": String(100 * 1024 * 1024) } });
		await assert.rejects(
			installGws(
				executable,
				deps({
					release,
					fetch: async (_url, init) => {
						assert.ok(init?.signal instanceof AbortSignal);
						return oversizedArchive;
					},
				}),
			),
			{ code: "DOWNLOAD_FAILED", message: /size limit/ },
		);
		assert.equal(oversizedArchive.bodyUsed, true);
		await assert.rejects(stat(executable), { code: "ENOENT" });

		await mkdir(join(executable, ".."), { recursive: true });
		await writeFile(executable, '#!/bin/sh\necho "gws 0.22.5"\n', { mode: 0o755 });
		const { PI_GOOGLE_EXECUTABLE: _override, ...env } = fake.env;
		let pushes = 0;
		let cancelled = false;
		const manifest = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pushes >= 8) return controller.close();
				const text = pushes++ === 0 ? '{"tag_name":"v99.0.0"}' : "";
				controller.enqueue(Buffer.from(text.padEnd(128 * 1024, " ")));
			},
			cancel() {
				cancelled = true;
			},
		});
		let deadline: AbortSignal | null | undefined;
		const report = await update(
			{ agentDir: fake.agentDir, env },
			deps({
				release,
				fetch: async (_url, init) => {
					deadline = init?.signal;
					return new Response(manifest);
				},
			}),
		);
		assert.ok(deadline instanceof AbortSignal);
		assert.equal(report.latest, undefined);
		assert.equal(cancelled, true);
		assert.ok(pushes < 8);
	} finally {
		await fake.cleanup();
	}
});

test("importClient accepts only a Desktop app client and stores it privately", async () => {
	const root = await mkdtemp(join(tmpdir(), "google-client-"));
	try {
		const web = join(root, "web.json");
		await writeFile(web, JSON.stringify({ web: { client_id: "x", client_secret: "y" } }));
		await assert.rejects(importClient(join(root, "config"), web), /Desktop app/);
		const desktop = join(root, "desktop.json");
		await writeFile(desktop, JSON.stringify(DESKTOP_CLIENT));
		await importClient(join(root, "config"), desktop);
		const stored = join(root, "config", "client_secret.json");
		assert.deepEqual(JSON.parse(await readFile(stored, "utf8")), DESKTOP_CLIENT);
		assert.equal((await stat(stored)).mode & 0o777, 0o600);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("client import refuses an oversized local file before replacing the private copy", async () => {
	const fake = await createFake();
	try {
		const source = join(fake.root, "desktop.json");
		const stored = join(fake.configDir, "client_secret.json");
		await writeFile(stored, "keep the earlier copy");
		await writeFile(source, JSON.stringify(DESKTOP_CLIENT).padEnd(128 * 1024, " "));
		await assert.rejects(importClient(fake.configDir, source), { code: "SIZE_LIMIT" });
		assert.equal(await readFile(stored, "utf8"), "keep the earlier copy");
	} finally {
		await fake.cleanup();
	}
});

test("setup signs in with the chosen scopes and records the account for later operations", async () => {
	const fake = await createFake({ responses: { "gmail users labels list": { stdout: { labels: [] } } } });
	try {
		const env: Record<string, string> = { ...fake.env };
		delete env.PI_GOOGLE_EXPECTED_ACCOUNT;
		const before = await new GoogleRuntime(fake.agentDir, env).run({}, undefined, async () => ({
			schemaVersion: 1,
			status: "ok",
		}));
		assert.equal(before.error?.code, "SETUP_REQUIRED");
		const clientFile = join(fake.root, "client.json");
		await writeFile(clientFile, JSON.stringify(DESKTOP_CLIENT));
		const report = await setup(
			{
				agentDir: fake.agentDir,
				env,
				client: clientFile,
				account: ACCOUNT,
				services: ["gmail", "calendar"],
				access: "read",
			},
			deps(),
		);
		assert.equal(report.account, ACCOUNT);
		assert.equal(report.installed, false);
		const [login] = methodCalls(await fake.calls(), "auth login");
		assert.deepEqual(login.args.slice(2), ["--scopes", scopesFor(["gmail", "calendar"], "read").join(",")]);
		const runtime = new GoogleRuntime(fake.agentDir, env);
		const result = await runtime.run({}, undefined, async ({ auth }) => ({
			schemaVersion: 1,
			status: "ok",
			data: auth.account,
		}));
		assert.equal(result.data, ACCOUNT);
		await assert.rejects(
			setup(
				{ agentDir: fake.agentDir, env, account: "someone@example.org", services: ["gmail"], access: "read" },
				deps(),
			),
			(error: { code?: string }) => error.code === "WRONG_ACCOUNT",
		);
		const auth = (await fake.calls()).filter(({ args }) => args[0] === "auth").map(({ args }) => args[1]);
		assert.deepEqual(auth.slice(-4), ["logout", "login", "status", "logout"]);
		await assert.rejects(stat(join(fake.configDir, "pi-extension", ACCOUNT_FILE)), { code: "ENOENT" });
	} finally {
		await fake.cleanup();
	}
});

test("tools report SETUP_REQUIRED before setup", async () => {
	const fake = await createFake();
	try {
		await rm(fake.configDir, { recursive: true, force: true });
		assert.equal(errorCode(await fake.tool("gmail_search", { query: "x" })), "SETUP_REQUIRED");
	} finally {
		await fake.cleanup();
	}
});
