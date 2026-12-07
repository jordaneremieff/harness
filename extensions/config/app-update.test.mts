import { strict as assert } from "node:assert";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigUpdater, readConfigBuild } from "./app-update.ts";
import { INSTALL_BUSY, INSTALL_NOT_RETRIED, installConfig, sourceDigest } from "./native/build.mts";

async function appFixture() {
	const root = await mkdtemp(join(tmpdir(), "config-app-test-"));
	const app = join(root, "Config.app");
	const macos = join(app, "Contents/MacOS");
	const resources = join(app, "Contents/Resources");
	await mkdir(macos, { recursive: true });
	await mkdir(resources);
	const executable = join(macos, "Config");
	await writeFile(executable, "Fixture", { mode: 0o700 });
	return { root, app, executable, manifest: join(resources, "build.json") };
}

test("accepts only the current manifest format and an executable", async (t) => {
	const { root, app, manifest, executable } = await appFixture();
	t.after(() => rm(root, { recursive: true, force: true }));
	const valid = { contract: 1, config: 1, source: "/checkout", sourceDigest: `sha256:${"a".repeat(64)}` };
	assert.equal(await readConfigBuild(app), undefined);
	for (const invalid of [{ contract: 2 }, { config: 0 }, { source: "relative" }, { sourceDigest: "latest" }]) {
		await writeFile(manifest, JSON.stringify({ ...valid, ...invalid }));
		assert.equal(await readConfigBuild(app), undefined);
	}
	await writeFile(manifest, JSON.stringify(valid));
	assert.deepEqual(await readConfigBuild(app), valid);
	await chmod(executable, 0o600);
	assert.equal(await readConfigBuild(app), undefined);
});

test("a matching installed build does not start an automatic update", async (t) => {
	const { root, app, manifest } = await appFixture();
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(
		manifest,
		JSON.stringify({ contract: 1, config: 1, source: "/checkout", sourceDigest: sourceDigest() }),
	);
	const notices: string[] = [];
	await new ConfigUpdater().check(app, {
		notify: (text) => notices.push(text),
		status: (text) => {
			if (text) notices.push(text);
		},
	});
	assert.deepEqual(notices, []);
});

function spawnEagain(command: string): Error {
	return Object.assign(new Error(`spawn ${command} EAGAIN`), {
		code: "EAGAIN",
		syscall: `spawn ${command}`,
		path: command,
	});
}

test("an automatic update retries the failed spawn under the install lock without replaying the build", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "config-app-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const app = join(root, "Config.app");
	await writeFile(join(root, "Config"), "Fake build", { mode: 0o700 });
	const commands: string[] = [];
	let signs = 0;
	const code = await installConfig(app, "auto", async (command, args) => {
		await access(`${app}.lock`);
		commands.push(command);
		if (command === "codesign") {
			if (++signs === 1) throw spawnEagain(command);
			assert.equal(await installConfig(app, "auto", async () => assert.fail("busy update started")), INSTALL_BUSY);
		}
		return { stdout: args.includes("--show-bin-path") ? root : "", stderr: "" };
	});
	assert.equal(code, 0);
	assert.deepEqual(commands, ["swift", "swift", "codesign", "codesign"]);
	assert.equal((await readConfigBuild(app))?.sourceDigest, sourceDigest());
	assert.match(await readFile(`${app}.update.log`, "utf8"), /could not start codesign \(EAGAIN\)/iu);
	await assert.rejects(access(`${app}.update.failed`), { code: "ENOENT" });
	await assert.rejects(access(`${app}.lock`), { code: "ENOENT" });
});

test("a repeated process-start failure stops after one retry and suppresses another automatic build", async (t) => {
	const { root, app, executable } = await appFixture();
	t.after(() => rm(root, { recursive: true, force: true }));
	const commands: string[] = [];
	await assert.rejects(
		installConfig(app, "auto", async (command) => {
			commands.push(command);
			if (command === "/usr/libexec/PlistBuddy") return { stdout: "local.harness.config", stderr: "" };
			throw spawnEagain(command);
		}),
		{ code: "EAGAIN" },
	);
	assert.deepEqual(commands, ["/usr/libexec/PlistBuddy", "swift", "swift"]);
	assert.equal(await readFile(executable, "utf8"), "Fixture");
	assert.equal(await readFile(`${app}.update.failed`, "utf8"), `${sourceDigest()}\n`);
	assert.equal(
		await installConfig(app, "auto", async () => assert.fail("suppressed build started")),
		INSTALL_NOT_RETRIED,
	);
});

test("two distinct spawn failures share one retry budget", async (t) => {
	const { root, app } = await appFixture();
	t.after(() => rm(root, { recursive: true, force: true }));
	const commands: string[] = [];
	await assert.rejects(
		installConfig(app, "auto", async (command) => {
			commands.push(command);
			if (commands.length === 2) return { stdout: "local.harness.config", stderr: "" };
			throw spawnEagain(command);
		}),
		{ code: "EAGAIN", path: "swift" },
	);
	assert.deepEqual(commands, ["/usr/libexec/PlistBuddy", "/usr/libexec/PlistBuddy", "swift"]);
	assert.equal(await readFile(`${app}.update.failed`, "utf8"), `${sourceDigest()}\n`);
});

test("a log that cannot be opened still leaves a terminal failure record", async (t) => {
	const { root, app } = await appFixture();
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(`${app}.update.log`);
	const execute = async () => assert.fail("a build command started without a log");
	await assert.rejects(installConfig(app, "auto", execute), { code: "EISDIR" });
	assert.equal(await readFile(`${app}.update.failed`, "utf8"), `${sourceDigest()}\n`);
	assert.equal(await installConfig(app, "auto", execute), INSTALL_NOT_RETRIED);
});

test("a child exit that mentions EAGAIN is terminal and only an explicit update bypasses suppression", async (t) => {
	const { root, app } = await appFixture();
	t.after(() => rm(root, { recursive: true, force: true }));
	const commands: string[] = [];
	const fake = async (command: string) => {
		commands.push(command);
		if (command === "/usr/libexec/PlistBuddy") return { stdout: "local.harness.config", stderr: "" };
		throw Object.assign(new Error("Build command failed"), { code: 1, stderr: "spawn swift EAGAIN" });
	};
	await assert.rejects(installConfig(app, "auto", fake), { code: 1 });
	assert.deepEqual(commands, ["/usr/libexec/PlistBuddy", "swift"]);
	assert.equal(await readFile(`${app}.update.failed`, "utf8"), `${sourceDigest()}\n`);

	const notices: string[] = [];
	const check = () =>
		new ConfigUpdater().check(app, {
			notify: (text, level) => {
				assert.equal(level, "error");
				notices.push(text);
			},
			status: () => assert.fail("suppressed build reported a status"),
		});
	await check();
	assert.equal(notices.length, 1);
	assert.match(notices[0], /failed earlier for these sources and was not retried/u);
	assert.match(notices[0], /delivery owner/u);
	assert.ok(notices[0].includes(`${app}.update.log`));
	assert.doesNotMatch(notices[0], /\/config update/u);
	await rm(`${app}.update.log`);
	await check();
	assert.equal(notices.length, 2);
	assert.doesNotMatch(notices[1], /update\.log/u);

	await assert.rejects(installConfig(app, "explicit", fake), { code: 1 });
	assert.deepEqual(commands, ["/usr/libexec/PlistBuddy", "swift", "/usr/libexec/PlistBuddy", "swift"]);
});

test("an unsupported update reports a refusal without announcing an install", async () => {
	const notices: string[][] = [];
	const status: (string | undefined)[] = [];
	await new ConfigUpdater().check(
		"relative.app",
		{
			notify: (text, level) => notices.push([text, level]),
			status: (text) => status.push(text),
		},
		true,
	);
	assert.equal(notices.length, 1);
	assert.match(notices[0][0], /absolute/);
	assert.equal(notices[0][1], "warning");
	assert.deepEqual(status, []);
});
