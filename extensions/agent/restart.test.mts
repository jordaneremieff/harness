import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseArgs, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	armRestart,
	createRestartCommand,
	readInitialResumeToken,
	type RestartHosts,
	type RestartProcess,
} from "./restart.ts";

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-restart-")));
	const cli = join(root, "pi cli's.mjs"),
		session = join(root, "session 'saved'.jsonl");
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "pi cli's.mjs" } }),
	);
	writeFileSync(cli, "// fixture");
	writeFileSync(session, "saved");
	const events = new EventEmitter();
	const calls: string[] = [],
		notices: string[] = [],
		levels: Array<string | undefined> = [];
	const host: RestartProcess = Object.assign(events, {
		argv: [process.execPath, cli, "--fork", "a prompt"],
		execArgv: ["--title=Pi 'quoted'"],
		execPath: process.execPath,
		env: { FIXTURE: "not printed" },
		execve: (() => {
			throw new Error("unexpected exec");
		}) as RestartProcess["execve"],
	});
	const state = {
		session,
		sessionId: "saved-session",
		customSessionDir: root as string | undefined,
		leaf: "tip",
		idle: true,
		queued: false,
		managed: false,
		hosts: { identity: "owners" } as RestartHosts,
	};
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: root,
		sessionManager: {
			getSessionFile: () => state.session,
			getSessionId: () => state.sessionId,
			getCustomSessionDir: () => state.customSessionDir,
			getLeafId: () => state.leaf,
		},
		isIdle: () => state.idle,
		hasPendingMessages: () => state.queued,
		ui: {
			confirm: async () => {
				calls.push("confirm");
				return true;
			},
			notify: (text: string, level?: string) => {
				notices.push(text);
				levels.push(level);
			},
		},
		shutdown: () => {
			calls.push("shutdown");
		},
	} as unknown as ExtensionContext;
	const guard = { pending: false };
	const options = {
		process: host,
		packageDir: () => root,
		managedChild: () => state.managed,
		hosts: () => state.hosts,
		guard,
		readToken: (): string | undefined => undefined,
	};
	const command = createRestartCommand(options);
	return {
		root,
		cli,
		session,
		events,
		host,
		calls,
		notices,
		levels,
		state,
		ctx,
		options,
		command,
		guard,
		close: () => {
			chmodSync(cli, 0o600);
			rmSync(root, { recursive: true, force: true });
		},
	};
}

type Fixture = ReturnType<typeof fixture>;
const refusals: Array<[string, (f: Fixture) => void, RegExp]> = [
	[
		"no UI",
		(f) => {
			f.ctx.hasUI = false;
		},
		/interactive Pi CLI/u,
	],
	[
		"RPC mode",
		(f) => {
			f.ctx.mode = "rpc";
		},
		/interactive Pi CLI/u,
	],
	[
		"print mode",
		(f) => {
			f.ctx.mode = "print";
		},
		/interactive Pi CLI/u,
	],
	[
		"managed child",
		(f) => {
			f.state.managed = true;
		},
		/interactive Pi CLI/u,
	],
	[
		"SDK launcher",
		(f) => {
			f.host.argv[1] = f.session;
		},
		/interactive Pi CLI/u,
	],
	[
		"missing launcher",
		(f) => {
			f.host.argv = [process.execPath];
		},
		/interactive Pi CLI/u,
	],
	[
		"invalid package metadata",
		(f) => {
			writeFileSync(join(f.root, "package.json"), "{}");
		},
		/interactive Pi CLI/u,
	],
	[
		"missing execve",
		(f) => {
			f.host.execve = undefined;
		},
		/requires a runtime with process\.execve/u,
	],
	[
		"missing executable",
		(f) => {
			f.host.execPath = join(f.root, "absent");
		},
		/requires an executable Node binary/u,
	],
	[
		"non-executable runtime",
		(f) => {
			f.host.execPath = f.session;
			chmodSync(f.session, 0o600);
		},
		/requires an executable Node binary/u,
	],
	[
		"unreadable CLI",
		(f) => {
			chmodSync(f.cli, 0);
		},
		/requires a readable Pi CLI file/u,
	],
	[
		"missing session accessor",
		(f) => {
			f.ctx.sessionManager.getSessionFile = () => undefined;
		},
		/requires a saved session file/u,
	],
	[
		"relative session path",
		(f) => {
			f.state.session = "relative.jsonl";
		},
		/absolute path/u,
	],
	[
		"missing session file",
		(f) => {
			unlinkSync(f.session);
		},
		/requires a saved session file/u,
	],
	[
		"empty session file",
		(f) => {
			writeFileSync(f.session, "");
		},
		/requires a non-empty session file/u,
	],
	[
		"session path is a directory",
		(f) => {
			f.state.session = f.root;
		},
		/requires a non-empty session file/u,
	],
	[
		"terminal control argument",
		(f) => {
			f.host.execArgv = ["--title=unsafe\ntext"];
		},
		/control characters/u,
	],
	[
		"busy primary",
		(f) => {
			f.state.idle = false;
		},
		/requires an idle session without queued work/u,
	],
	[
		"queued primary input",
		(f) => {
			f.state.queued = true;
		},
		/requires an idle session without queued work/u,
	],
	[
		"busy agent hosts",
		(f) => {
			f.state.hosts.refusal = "Restart refused. Agent sessions have active or queued work: nested.";
		},
		/nested/u,
	],
	[
		"unsaved agent state",
		(f) => {
			f.state.hosts.refusal = "Restart refused. Agent sessions have unsaved state: child.";
		},
		/unsaved state/u,
	],
];
for (const [name, arrange, message] of refusals)
	test(`restart preflight refuses ${name} without confirmation or an exit listener`, async () => {
		const f = fixture();
		try {
			arrange(f);
			await f.command.handler("", f.ctx);
			assert.deepEqual(f.calls, []);
			assert.equal(f.events.listenerCount("exit"), 0);
			assert.equal(f.guard.pending, false);
			assert.equal(f.notices.length, 1);
			assert.match(f.notices[0], message);
			assert.deepEqual(f.levels, ["warning"]);
		} finally {
			f.close();
		}
	});

test("restart refuses arguments without preflight", async () => {
	const f = fixture();
	try {
		f.ctx.isIdle = () => {
			throw new Error("preflight ran");
		};
		await f.command.handler("now", f.ctx);
		assert.deepEqual(f.notices, ["Use /restart without arguments to restart Pi."]);
		assert.deepEqual(f.calls, []);
	} finally {
		f.close();
	}
});

test("cancel leaves the session, filesystem, guard, and exit listeners unchanged", async () => {
	const f = fixture();
	try {
		f.ctx.ui.confirm = async () => {
			f.calls.push("confirm");
			return false;
		};
		await f.command.handler("", f.ctx);
		await f.command.handler("", f.ctx);
		assert.deepEqual(f.calls, ["confirm", "confirm"]);
		assert.deepEqual(f.notices, []);
		assert.equal(f.events.listenerCount("exit"), 0);
		assert.equal(f.guard.pending, false);
		assert.equal(readFileSync(f.session, "utf8"), "saved");
	} finally {
		f.close();
	}
});

for (const [name, change] of [
	[
		"session identity",
		(f: Fixture) => {
			f.state.sessionId = "different";
		},
	],
	[
		"session file",
		(f: Fixture) => {
			f.state.session = f.cli;
		},
	],
	[
		"custom session directory changes to default storage",
		(f: Fixture) => {
			f.state.customSessionDir = undefined;
		},
	],
	[
		"session file replacement",
		(f: Fixture) => {
			const replacement = join(f.root, "replacement.jsonl");
			writeFileSync(replacement, "replacement");
			renameSync(replacement, f.session);
		},
	],
	[
		"current directory",
		(f: Fixture) => {
			f.ctx.cwd = join(f.root, "other");
		},
	],
	[
		"launch arguments",
		(f: Fixture) => {
			f.host.execArgv = ["--title=different"];
		},
	],
	[
		"agent host identities",
		(f: Fixture) => {
			f.state.hosts.identity = "another child";
		},
	],
	[
		"active primary",
		(f: Fixture) => {
			f.state.idle = false;
		},
	],
	[
		"queued primary",
		(f: Fixture) => {
			f.state.queued = true;
		},
	],
	[
		"active agent host",
		(f: Fixture) => {
			f.state.hosts.refusal = "Restart refused. Agent sessions have active or queued work: child.";
		},
	],
	[
		"unsaved agent host",
		(f: Fixture) => {
			f.state.hosts.refusal = "Restart refused. Agent sessions have unsaved state: child.";
		},
	],
] as const)
	test(`restart rechecks ${name} after confirmation`, async () => {
		const f = fixture();
		try {
			f.ctx.ui.confirm = async () => {
				f.calls.push("confirm");
				change(f);
				return true;
			};
			await f.command.handler("", f.ctx);
			assert.deepEqual(f.calls, ["confirm"]);
			assert.equal(f.events.listenerCount("exit"), 0);
			assert.equal(f.guard.pending, false);
			assert.match(
				f.notices[0],
				/^Pi restart (?:requires (?:fresh confirmation|an idle session)|is unavailable: .*Agent sessions)/u,
			);
		} finally {
			f.close();
		}
	});

test("restart permits a saved custom entry appended during confirmation", async () => {
	const f = fixture();
	try {
		const native = SessionManager.create(f.root, f.root);
		native.appendMessage(fauxAssistantMessage("saved conversation"));
		f.ctx.sessionManager = native;
		const file = native.getSessionFile();
		assert.ok(file);
		const before = statSync(file),
			leaf = native.getLeafId();
		let entryId = "";
		f.ctx.ui.confirm = async () => {
			f.calls.push("confirm");
			entryId = native.appendCustomEntry("fixture.checkpoint", { saved: true });
			return true;
		};
		await f.command.handler("", f.ctx);
		assert.notEqual(native.getLeafId(), leaf);
		assert.ok(statSync(file).size > before.size);
		assert.equal(statSync(file).ino, before.ino);
		assert.deepEqual(f.calls, ["confirm", "shutdown"]);
		assert.deepEqual(f.notices, []);
		assert.equal(f.events.listenerCount("exit"), 1);
		assert.deepEqual(SessionManager.open(file, f.root).getEntry(entryId), native.getEntry(entryId));
	} finally {
		f.close();
	}
});

test("restart excludes duplicate admission across registered command instances", async () => {
	const f = fixture();
	try {
		let release!: (accepted: boolean) => void;
		f.ctx.ui.confirm = () => {
			f.calls.push("confirm");
			return new Promise<boolean>((resolve) => {
				release = resolve;
			});
		};
		const command = createRestartCommand({ ...f.options, guard: undefined });
		const duplicate = createRestartCommand({ ...f.options, guard: undefined });
		const first = command.handler("", f.ctx);
		await duplicate.handler("", f.ctx);
		assert.deepEqual(f.calls, ["confirm"]);
		assert.match(f.notices[0], /already has a restart pending/u);
		release(false);
		await first;
		assert.equal(f.events.listenerCount("exit"), 0);
	} finally {
		f.close();
	}
});

test("accepted restart preserves Pi resume flags and uses the unchanged environment without a token", async () => {
	const f = fixture();
	const output: string[] = [];
	const flags = ["-e", "./ext.ts", "--tools", "read,grep", "-ne"];
	try {
		f.host.argv = [
			process.execPath,
			f.cli,
			"--agent-dir",
			"./profile",
			"--session-dir",
			"./old-sessions",
			"--session",
			"old-session",
			"--fork",
			"another-session",
			...flags,
			"--",
			"a prompt",
			"--no-tools",
		];
		let captured: unknown[] = [];
		f.ctx.ui.confirm = async (title, body) => {
			assert.equal(title, "Restart this Pi session?");
			assert.match(body, /Other extensions' work/u);
			assert.match(body, /A running ! command also stops/u);
			assert.match(body, /private compaction queue/u);
			f.calls.push("confirm");
			return true;
		};
		f.host.execve = (file, args, env) => {
			captured = [file, args, env];
			throw new TypeError("sensitive text");
		};
		f.ctx.shutdown = () => {
			assert.equal(f.events.listenerCount("exit"), 1);
			f.calls.push("shutdown");
		};
		const command = createRestartCommand({ ...f.options, write: (_fd, text) => output.push(text) });
		await command.handler("  ", f.ctx);
		await command.handler("", f.ctx);
		assert.deepEqual(f.calls, ["confirm", "shutdown"]);
		assert.equal(f.events.listenerCount("exit"), 1);
		f.events.emit("exit", 0);
		assert.deepEqual(captured, [
			process.execPath,
			[process.execPath, ...f.host.execArgv, f.cli, "--session-dir", f.root, "--session", f.session, ...flags],
			f.host.env,
		]);
		assert.equal(captured[2], f.host.env);
		assert.equal(f.events.listenerCount("exit"), 0);
		assert.match(output[0], /'\\''quoted'\\''/u);
		assert.match(output[0], /^Restarting Pi\./u);
		assert.ok(output[0].endsWith("'-e' './ext.ts' '--tools' 'read,grep' '-ne'\n"));
		assert.doesNotMatch(
			output.join(""),
			/not printed|sensitive text|--agent-dir|old-session|--fork|a prompt|--no-tools/u,
		);
		assert.match(output[1], /failed after shutdown: invalid restart arguments/u);
		assert.equal(f.host.exitCode, 1);
	} finally {
		f.close();
	}
});

for (const storage of ["default", "custom", "explicit default"] as const) {
	test(`restart reopens the same file and cwd with ${storage} storage`, async (t) => {
		const f = fixture();
		const profile = join(f.root, "profile");
		const previousProfile = process.env.PI_CODING_AGENT_DIR;
		t.after(() => {
			if (previousProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousProfile;
			f.close();
		});
		process.env.PI_CODING_AGENT_DIR = profile;
		const cwd = join(f.root, "project");
		mkdirSync(cwd);
		const original = SessionManager.create(cwd, f.root);
		original.appendMessage(fauxAssistantMessage("saved conversation"));
		const file = original.getSessionFile();
		assert.ok(file);
		const defaultDir = SessionManager.create(cwd).getSessionDir();
		assert.equal(dirname(defaultDir), join(profile, "sessions"));
		const customDir = join(f.root, "custom sessions");
		const configured = storage === "custom" ? customDir : storage === "explicit default" ? defaultDir : undefined;
		const expectedCustom = storage === "custom" ? customDir : undefined;
		f.ctx.cwd = cwd;
		f.ctx.sessionManager = SessionManager.open(file, configured);
		let captured: string[] | undefined;
		f.host.execve = (_file, args) => {
			captured = args;
			throw new Error("fixture does not replace the process");
		};
		const command = createRestartCommand({ ...f.options, write: () => {} });
		await command.handler("", f.ctx);
		assert.deepEqual(f.calls, ["confirm", "shutdown"]);
		f.events.emit("exit", 0);
		assert.ok(captured);
		const parsed = parseArgs(captured.slice(3));
		assert.equal(parsed.session, file);
		assert.equal(parsed.sessionDir, expectedCustom);
		const resumed = SessionManager.open(parsed.session, parsed.sessionDir);
		assert.equal(resumed.getSessionId(), original.getSessionId());
		assert.equal(resumed.getSessionFile(), file);
		assert.equal(resumed.getCwd(), cwd);
		assert.equal(resumed.getCustomSessionDir(), expectedCustom);
		const next = resumed.newSession();
		assert.ok(next);
		assert.equal(dirname(next), expectedCustom ?? defaultDir);
		resumed.appendMessage(fauxAssistantMessage("new conversation"));
		assert.ok(statSync(next).isFile());
	});
}

test("restart reads the token before shutdown and gives it only to the replacement environment", async () => {
	const f = fixture();
	const token = randomBytes(24).toString("base64url");
	const output: string[] = [];
	const originalEnv = { ...f.host.env };
	let capturedEnv: NodeJS.ProcessEnv | undefined;
	try {
		const command = createRestartCommand({
			...f.options,
			hosts: () => {
				f.calls.push("preflight");
				return f.state.hosts;
			},
			readToken: () => {
				f.calls.push("read token");
				return token;
			},
			write: (_fd, text) => output.push(text),
		});
		f.host.execve = (_file, _args, env) => {
			capturedEnv = env;
			throw new Error(token);
		};
		await command.handler("", f.ctx);
		assert.deepEqual(f.calls, ["preflight", "confirm", "preflight", "read token", "shutdown"]);
		f.events.emit("exit", 0);
		assert.deepEqual(f.calls, ["preflight", "confirm", "preflight", "read token", "shutdown"]);
		const actualEnv = capturedEnv;
		assert.ok(actualEnv?.OSC7577_TOKEN === token);
		assert.equal(Object.keys(actualEnv).length, Object.keys(originalEnv).length + 1);
		assert.deepEqual(Object.fromEntries(Object.keys(originalEnv).map((key) => [key, actualEnv[key]])), originalEnv);
		assert.deepEqual(f.host.env, originalEnv);
		assert.ok(!output.some((text) => text.includes(token)));
		assert.ok(!f.notices.some((text) => text.includes(token)));
	} finally {
		f.close();
	}
});

test("nonzero exit performs no write or exec", () => {
	const f = fixture();
	try {
		armRestart({ executable: "unused", args: ["unused"] }, f.host, () => {
			assert.fail("unexpected output");
		});
		f.events.emit("exit", 1);
		assert.equal(f.events.listenerCount("exit"), 0);
		assert.equal(f.host.exitCode, undefined);
	} finally {
		f.close();
	}
});

test("shutdown rejection removes the listener and releases admission without unsafe cause text", async () => {
	const f = fixture();
	try {
		f.ctx.shutdown = () => {
			throw Object.assign(new Error("private value"), { code: "EACCES" });
		};
		await f.command.handler("", f.ctx);
		assert.equal(f.events.listenerCount("exit"), 0);
		assert.equal(f.guard.pending, false);
		assert.deepEqual(f.notices, ["Pi remains open because restart did not reach shutdown: EACCES."]);
		assert.deepEqual(f.levels, ["error"]);
	} finally {
		f.close();
	}
});

test("initial environment reader works after a process title change and environment deletion", {
	skip: process.platform !== "darwin",
	timeout: 15_000,
}, async () => {
	const marker = randomBytes(24).toString("base64url");
	const child = spawn(
		process.execPath,
		[
			"-e",
			`
		process.title = 'pi';
		delete process.env.RESTART_FIXTURE_MARKER;
		delete process.env.RESTART_FIXTURE_MALFORMED;
		process.stdout.write('ready');
		process.stdin.resume();
	`,
		],
		{
			env: { RESTART_FIXTURE_MARKER: marker, RESTART_FIXTURE_MALFORMED: `${marker}\n` },
			stdio: ["pipe", "pipe", "ignore"],
		},
	);
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	try {
		const ready = await new Promise<boolean>((resolve, reject) => {
			child.stdout.once("data", (data: Buffer) => resolve(data.toString() === "ready"));
			child.once("error", reject);
			void closed.then(() => resolve(false));
		});
		assert.ok(ready && child.pid);
		assert.ok(readInitialResumeToken(child.pid, "RESTART_FIXTURE_MARKER") === marker);
		assert.equal(readInitialResumeToken(child.pid, "RESTART_FIXTURE_MISSING") === undefined, true);
		assert.equal(readInitialResumeToken(child.pid, "RESTART_FIXTURE_MALFORMED") === undefined, true);
	} finally {
		child.stdin.end();
		child.kill();
		await closed;
	}
});

test("initial environment reader discards osascript errors without exposing output", () => {
	const marker = randomBytes(24).toString("base64url");
	assert.equal(
		readInitialResumeToken(process.pid, "RESTART_FIXTURE_MARKER", () => {
			throw Object.assign(new Error("osascript failed"), { stdout: marker });
		}),
		undefined,
	);
});

test("restart replaces the process after graceful cleanup with the same PID", {
	skip: typeof process.execve !== "function",
	timeout: 15_000,
}, () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-restart-exit-")));
	try {
		const sentinel = join(root, "cleanup");
		const replacement = `import{readFileSync,writeSync}from'node:fs';writeSync(1,'REPLACED '+JSON.stringify({pid:process.pid,cwd:process.cwd(),cleanup:readFileSync(${JSON.stringify(sentinel)},'utf8')})+'\\n');`;
		const source = `import{writeFileSync,writeSync}from'node:fs';import{armRestart}from${JSON.stringify(new URL("./restart.ts", import.meta.url).href)};writeSync(1,'BEFORE '+process.pid+'\\n');armRestart({executable:process.execPath,args:[process.execPath,'--input-type=module','-e',${JSON.stringify(replacement)}]});await Promise.resolve();writeFileSync(${JSON.stringify(sentinel)},'complete');writeSync(1,'CLEANUP complete\\n');process.exit(0);`;
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
			cwd: root,
			encoding: "utf8",
			timeout: 12_000,
			maxBuffer: 64 * 1024,
		});
		assert.equal(result.error, undefined);
		assert.equal(result.signal, null);
		assert.equal(result.status, 0, result.stderr);
		const before = /^BEFORE (\d+)$/mu.exec(result.stdout);
		assert.ok(before);
		const after = /^REPLACED (.+)$/mu.exec(result.stdout);
		assert.ok(after, result.stdout);
		assert.deepEqual(JSON.parse(after[1]), { pid: Number(before[1]), cwd: root, cleanup: "complete" });
		assert.ok(result.stdout.indexOf("CLEANUP complete\n") < result.stdout.indexOf("Restarting Pi."));
		assert.ok(result.stdout.indexOf("Restarting Pi.") < result.stdout.indexOf("\nREPLACED "));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
