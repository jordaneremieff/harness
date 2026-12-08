import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import lockfile from "proper-lockfile";
import { AppPaneUpdater } from "./app-update.ts";
import {
	EXECUTABLE,
	INSTALL_BUSY,
	INSTALL_NOT_RETRIED,
	INSTALL_UNCHANGED,
	readAppPaneBuild,
	sourceDigest,
	swap,
	updateAppPane,
} from "./native/build.mts";

test("a replaced bundle stays installed if disposal of the previous bundle fails", {
	skip: process.getuid?.() === 0,
}, (t) => {
	const root = mkdtempSync(join(tmpdir(), "app-pane-swap-"));
	const app = join(root, "Installed");
	const staged = join(root, "Staged");
	const previous = `${staged}.previous`;
	t.after(() => {
		for (const path of [join(app, "old"), join(previous, "old")]) if (existsSync(path)) chmodSync(path, 0o700);
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(app);
	mkdirSync(staged);
	mkdirSync(join(app, "old"));
	writeFileSync(join(app, "old", "marker"), "old");
	writeFileSync(join(staged, "new"), "new");
	chmodSync(join(app, "old"), 0o500);
	swap(staged, app);
	assert.equal(readFileSync(join(app, "new"), "utf8"), "new");
	assert.equal(readFileSync(join(previous, "old", "marker"), "utf8"), "old");
});

test("automatic lock contention does not announce an App Pane update", {
	skip: process.platform !== "darwin",
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "app-pane-observer-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const child = Object.assign(new EventEmitter(), { unref() {}, channel: { unref() {} } });
	const start = (() => {
		queueMicrotask(() => {
			child.emit("close", INSTALL_BUSY);
		});
		return child;
	}) as unknown as typeof spawn;
	const reports: unknown[] = [];
	const updater = new AppPaneUpdater(start);
	const app = join(root, "AppPane.app");
	await updater.check(app, {
		notify: (text, level) => reports.push([level, text]),
		status: (text) => reports.push(text),
	});
	assert.deepEqual(reports, []);
	assert.equal(existsSync(`${app}.update.log`), false);
});

test("the detached builder reports a failed install once and skips the same inputs at the next automatic check", {
	skip: process.platform !== "darwin",
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "app-pane-worker-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "empty-bin");
	mkdirSync(bin);
	const app = join(root, "private-apps/AppPane.app");
	const start = ((node: string, args: string[], options: Parameters<typeof spawn>[2]) =>
		spawn(node, args, { ...options, env: { ...process.env, PATH: bin } })) as typeof spawn;
	const reports: Array<{ level: string; text: string }> = [];
	const statuses: Array<string | undefined> = [];
	const ui = {
		notify: (text: string, level: string) => reports.push({ text, level }),
		status: (text?: string) => statuses.push(text),
	};
	await new AppPaneUpdater(start).check(app, ui);
	assert.deepEqual(statuses, ["App Pane update", undefined]);
	assert.deepEqual(
		reports.map(({ level }) => level),
		["info", "error"],
	);
	assert.match(reports[0].text, /started in the background/);
	assert.match(reports[1].text, /spawn swift ENOENT/);
	assert.match(reports[1].text, /delivery owner handles the repair/);
	assert.doesNotMatch(reports[1].text, /\/apps update/);
	assert.ok(reports[1].text.includes(`${app}.update.log`));
	assert.ok(existsSync(`${app}.update.failed`));
	assert.equal(existsSync(app), false);
	const log = readFileSync(`${app}.update.log`, "utf8");
	assert.match(log, /spawn swift ENOENT/);
	assert.doesNotMatch(log, /Retrying/);
	statuses.length = 0;
	reports.length = 0;
	await new AppPaneUpdater(start).check(app, ui);
	assert.deepEqual(statuses, []);
	assert.deepEqual(
		reports.map(({ level }) => level),
		["error"],
	);
	assert.match(reports[0].text, /failed earlier for these sources and was not retried/);
	assert.match(reports[0].text, /delivery owner handles the repair/);
	assert.ok(reports[0].text.includes(`${app}.update.log`));
	assert.equal(readFileSync(`${app}.update.log`, "utf8"), log);
});

test("a bundle without the exact isolation marker remains installed but does not advertise isolation", async (t) => {
	const app = mkdtempSync(join(tmpdir(), "app-pane-marker-"));
	t.after(() => rmSync(app, { recursive: true, force: true }));
	const executable = join(app, EXECUTABLE);
	const manifest = join(app, "Contents/Resources/build.json");
	mkdirSync(dirname(executable), { recursive: true });
	mkdirSync(dirname(manifest), { recursive: true });
	writeFileSync(executable, "Virtual App Pane", { mode: 0o700 });
	const base = {
		contract: 1,
		appPane: 1,
		presentation: 1,
		source: "/fixture",
		sourceDigest: `sha256:${"a".repeat(64)}`,
	};
	for (const windowIsolation of [undefined, "1", 2, 1]) {
		writeFileSync(manifest, JSON.stringify({ ...base, windowIsolation }));
		assert.deepEqual(await readAppPaneBuild(app), {
			...base,
			...(windowIsolation === 1 ? { windowIsolation } : {}),
		});
	}
});

const plistTool = "/usr/libexec/PlistBuddy";
const output = (stdout = "") => ({ stdout, stderr: "" });

function sandbox(base: string) {
	const checkout = join(base, "checkout");
	const root = join(checkout, "extensions/apps/native");
	const app = join(base, "apps/AppPane.app");
	for (const dir of [root, join(checkout, "native-pane")]) {
		mkdirSync(join(dir, "Sources"), { recursive: true });
		writeFileSync(join(dir, "Package.swift"), "Virtual package input.\n");
		writeFileSync(join(dir, "Sources", "source.swift"), "Virtual build input.\n");
	}
	writeFileSync(join(root, "build.mts"), "Virtual builder input.\n");
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
			cwd: checkout,
			encoding: "utf8",
			timeout: 5000,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const commit = (subject: string) => {
		git("add", ".");
		git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", subject);
		return git("rev-parse", "HEAD");
	};
	const bin = join(base, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "AppPane"), "Virtual App Pane", { mode: 0o700 });
	const execute = async (command: string, args: string[]) => {
		if (command === plistTool) return output("local.harness.app-pane");
		if (command === "swift") return output(args.includes("--show-bin-path") ? bin : "Build complete");
		if (command === "codesign") return output();
		throw new Error(`Unexpected program: ${command}`);
	};
	return { app, root, git, commit, execute };
}

test("the installer keeps a clean newer bundle until explicitly asked to replace it", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "app-pane-history-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const { app, root, git, commit, execute } = sandbox(base);
	git("init");
	const older = commit("First App Pane inputs");
	writeFileSync(join(root, "Package.swift"), "New App Pane inputs.\n");
	const newer = commit("New App Pane inputs");
	let builds = 0;
	const options = {
		explicit: false,
		background: true,
		root,
		execute: async (command: string, args: string[]) => {
			if (command === "swift" && !args.includes("--show-bin-path")) builds++;
			return execute(command, args);
		},
	};
	assert.equal(await updateAppPane(app, options), 0);
	const newerDigest = sourceDigest(root);
	const installed = await readAppPaneBuild(app);
	assert.deepEqual(installed?.git, { commit: newer, modified: false });
	assert.equal(installed?.windowIsolation, 1);
	assert.equal(await updateAppPane(app, options), INSTALL_UNCHANGED);
	git("checkout", "--detach", older);
	assert.notEqual(sourceDigest(root), newerDigest);
	assert.equal(await updateAppPane(app, options), INSTALL_UNCHANGED);
	assert.equal(builds, 1);
	assert.equal((await readAppPaneBuild(app))?.sourceDigest, newerDigest);
	assert.equal(await updateAppPane(app, { ...options, explicit: true }), 0);
	assert.deepEqual((await readAppPaneBuild(app))?.git, { commit: older, modified: false });
	git("checkout", "--detach", newer);
	assert.equal(await updateAppPane(app, options), 0);
	git("checkout", "--detach", older);
	writeFileSync(join(root, "Package.swift"), "Locally changed App Pane inputs.\n");
	assert.equal(await updateAppPane(app, options), 0);
	assert.deepEqual((await readAppPaneBuild(app))?.git, { commit: older, modified: true });
});

test("the lock owner records a failed digest, skips it automatically and clears it on explicit success", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "app-pane-failure-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const { app, root, execute } = sandbox(base);
	let starts = 0;
	const failure = `${app}.update.failed`;
	const log = `${app}.update.log`;
	const options = {
		explicit: false,
		background: true,
		root,
		started: () => {
			starts++;
		},
	};
	const fail = async () => {
		throw new Error("Virtual App Pane compiler failed.");
	};
	mkdirSync(dirname(app));
	const release = await lockfile.lock(app, { realpath: false, stale: 30_000 });
	try {
		assert.equal(await updateAppPane(app, { ...options, execute: fail }), INSTALL_BUSY);
		assert.equal(await updateAppPane(app, { ...options, explicit: true, execute: fail }), INSTALL_BUSY);
		assert.equal(starts, 0);
		assert.equal(existsSync(log), false);
	} finally {
		await release();
	}
	await assert.rejects(updateAppPane(app, { ...options, execute: fail }), /Virtual App Pane compiler failed/);
	assert.equal(readFileSync(failure, "utf8").trim(), sourceDigest(root));
	assert.match(readFileSync(log, "utf8"), /Virtual App Pane compiler failed/);
	assert.equal(await updateAppPane(app, { ...options, execute: fail }), INSTALL_NOT_RETRIED);
	assert.equal(starts, 1);
	writeFileSync(join(root, "Package.swift"), "Changed virtual build input.\n");
	await assert.rejects(updateAppPane(app, { ...options, execute: fail }), /Virtual App Pane compiler failed/);
	assert.equal(starts, 2);
	assert.equal(await updateAppPane(app, { ...options, explicit: true, execute }), 0);
	assert.equal(starts, 3);
	assert.equal(existsSync(failure), false);
	assert.equal((await readAppPaneBuild(app))?.sourceDigest, sourceDigest(root));
});

function transientSpawnError(command: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`spawn ${command} EAGAIN`), { code: "EAGAIN", syscall: `spawn ${command}` });
}

function processLabel(command: string, args: string[]): string {
	return args.includes("--show-bin-path") ? `${command} --show-bin-path` : command;
}

test("a failed spawn retries only its command without releasing the install lock", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "app-pane-transient-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const { app, root, execute } = sandbox(base);
	const commands: string[] = [];
	let starts = 0;
	const options = {
		explicit: false,
		background: true,
		root,
		started: () => starts++,
		execute: async (command: string, args: string[]) => {
			assert.equal(await lockfile.check(app, { realpath: false, stale: 30_000 }), true);
			commands.push(processLabel(command, args));
			if (commands.length === 2) throw transientSpawnError(command);
			return execute(command, args);
		},
	};
	assert.equal(await updateAppPane(app, options), 0);
	assert.equal(starts, 1);
	assert.deepEqual(commands, ["swift", "swift --show-bin-path", "swift --show-bin-path", "codesign"]);
	assert.equal(existsSync(`${app}.update.failed`), false);
	assert.equal((await readAppPaneBuild(app))?.sourceDigest, sourceDigest(root));
});

test("the retry budget is one per install, and terminal failures suppress the same inputs", async (t) => {
	for (const succeedsOnRetry of [false, true]) {
		await t.test(succeedsOnRetry ? "a later command fails to spawn" : "the same command fails again", async (t) => {
			const base = mkdtempSync(join(tmpdir(), "app-pane-transient-limit-"));
			t.after(() => rmSync(base, { recursive: true, force: true }));
			const { app, root, execute } = sandbox(base);
			const commands: string[] = [];
			const options = {
				explicit: false,
				background: true,
				root,
				execute: async (command: string, args: string[]) => {
					commands.push(processLabel(command, args));
					if (!(succeedsOnRetry && commands.length === 2)) throw transientSpawnError(command);
					return execute(command, args);
				},
			};
			await assert.rejects(updateAppPane(app, options), /spawn swift EAGAIN/);
			assert.deepEqual(commands, succeedsOnRetry ? ["swift", "swift", "swift --show-bin-path"] : ["swift", "swift"]);
			assert.equal(readFileSync(`${app}.update.failed`, "utf8").trim(), sourceDigest(root));
			const log = readFileSync(`${app}.update.log`, "utf8");
			assert.equal(log.match(/Retrying swift once/g)?.length, 1);
			assert.equal(await updateAppPane(app, options), INSTALL_NOT_RETRIED);
			assert.equal(readFileSync(`${app}.update.log`, "utf8"), log);
		});
	}
});

test("process output, an exit code, and a non-spawn EAGAIN do not cause a retry", async (t) => {
	const failures = [
		Object.assign(new Error("spawn swift EAGAIN"), { code: 35, stdout: "EAGAIN", stderr: "EAGAIN" }),
		Object.assign(new Error("read EAGAIN"), { code: "EAGAIN", syscall: "read" }),
	];
	for (const failure of failures) {
		await t.test(failure.message, async (t) => {
			const base = mkdtempSync(join(tmpdir(), "app-pane-permanent-"));
			t.after(() => rmSync(base, { recursive: true, force: true }));
			const { app, root } = sandbox(base);
			let attempts = 0;
			const options = {
				explicit: false,
				background: true,
				root,
				execute: async () => {
					attempts++;
					throw failure;
				},
			};
			await assert.rejects(updateAppPane(app, options), (error) => error === failure);
			assert.equal(readFileSync(`${app}.update.failed`, "utf8").trim(), sourceDigest(root));
			assert.equal(await updateAppPane(app, options), INSTALL_NOT_RETRIED);
			assert.equal(attempts, 1);
		});
	}
});

test("a bundle from another app stays installed even on explicit update", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "app-pane-custom-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const { app, root } = sandbox(base);
	const binary = join(app, EXECUTABLE);
	mkdirSync(dirname(binary), { recursive: true });
	writeFileSync(binary, "Original app", { mode: 0o700 });
	await assert.rejects(
		updateAppPane(app, {
			explicit: true,
			background: true,
			root,
			execute: async (command) => {
				assert.equal(command, plistTool);
				return output("local.custom.app");
			},
		}),
		/Refusing to replace another app/,
	);
	assert.equal(readFileSync(binary, "utf8"), "Original app");
});
