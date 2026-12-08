import assert from "node:assert/strict";
import { test } from "node:test";
import { type AppEntry, outcomeText, paneLabel, runShow, type ShowContext, webAddress } from "./show.ts";

const brave: AppEntry = {
	name: "Brave Browser",
	path: "/Applications/Brave Browser.app",
	bundleIdentifier: "com.brave.Browser",
	running: true,
	browser: true,
};
const slack: AppEntry = {
	name: "Slack",
	path: "/Applications/Slack.app",
	bundleIdentifier: "com.tinyspeck.slackmacgap",
	running: false,
	browser: false,
};

function context(overrides: Partial<ShowContext> = {}): ShowContext {
	return {
		app: "/agent/apps/AppPane.app",
		installedBuild: async () => ({ windowIsolation: 1, presentation: 1 }),
		resolve: async (_executable, text) => (text === "brave" ? { app: brave } : text === "slack" ? { app: slack } : {}),
		install: () => "building",
		...overrides,
	};
}

test("apps_show returns the pane program for a browser address", { skip: process.platform !== "darwin" }, async () => {
	const outcome = await runShow({ app: "brave", url: "https://example.com/a" }, context());
	assert.deepEqual(outcome, {
		ok: true,
		app: brave,
		show: [
			"/agent/apps/AppPane.app/Contents/MacOS/AppPane",
			"--app",
			"/Applications/Brave Browser.app",
			"--url",
			"https://example.com/a",
		],
		label: "Brave Browser",
	});
	const text = outcomeText(outcome);
	assert.match(text, /^show: \["\/agent\/apps\/AppPane\.app\/Contents\/MacOS\/AppPane"/u);
	assert.match(text, /closes that window/u);
	assert.match(text, /:tab/u);
});

test("a borrowed browser window offers no tab command", { skip: process.platform !== "darwin" }, async () => {
	const outcome = await runShow({ app: "brave", window: "Inbox" }, context());
	assert.deepEqual(outcome.ok && "show" in outcome && outcome.show.slice(1), [
		"--app",
		brave.path,
		"--window",
		"Inbox",
	]);
	const text = outcomeText(outcome);
	assert.match(text, /puts the window back where it was/u);
	assert.doesNotMatch(text, /:tab/u);
});

test("apps_show passes a window title for another application", { skip: process.platform !== "darwin" }, async () => {
	const outcome = await runShow({ app: "slack", window: " General " }, context());
	assert.equal(outcome.ok, true);
	assert.deepEqual(outcome.ok && "show" in outcome && outcome.show.slice(1), [
		"--window-isolation-v1",
		"--app",
		slack.path,
		"--window",
		"General",
	]);
	assert.match(outcomeText(outcome), /app must already be running/u);
	assert.match(outcomeText(outcome), /restores the window .* verify the window's identity/u);
});

test("non-browser plans are fresh by default and preserve the literal path", async () => {
	for (const path of [undefined, "/fixtures/a 👩 document.txt \u00a0", `/${"é".repeat(2047)}x`]) {
		const outcome = await runShow({ app: "slack", ...(path === undefined ? {} : { path }) }, context());
		assert.deepEqual(outcome.ok && "show" in outcome && outcome.show.slice(1), [
			"--window-isolation-v1",
			"--app",
			slack.path,
			...(path === undefined ? [] : ["--path", path]),
		]);
		const text = outcomeText(outcome);
		assert.match(text, /fresh, isolated window/u);
		assert.match(text, path === undefined ? /blank text document/u : /requested path/u);
		assert.doesNotMatch(text, /puts the window back|:tab/u);
	}
});

test("apps_show refuses what the pane cannot show", { skip: process.platform !== "darwin" }, async () => {
	assert.deepEqual(await runShow({ app: "slack", url: "https://example.com" }, context()), {
		ok: false,
		error: "Slack is not a browser that a pane can open at an address.",
	});
	assert.equal((await runShow({ app: "brave", url: "file:///etc/hosts" }, context())).ok, false);
	assert.equal((await runShow({ app: "brave", url: "https://a.example", window: "x" }, context())).ok, false);
	assert.deepEqual(await runShow({ app: "brave", path: "/file" }, context()), {
		ok: false,
		error: "Brave Browser is a browser. Use url instead of path.",
	});
	assert.deepEqual(await runShow({ app: "zoom" }, context()), {
		ok: false,
		error: 'No application on this Mac matches "zoom".',
	});
	const ambiguous = await runShow({ app: "s" }, context({ resolve: async () => ({ candidates: [slack, brave] }) }));
	assert.equal(ambiguous.ok, false);
	assert.match(outcomeText(ambiguous), /Candidates: Slack \(\/Applications\/Slack\.app\); Brave Browser/u);
});

test("apps_show refuses text that App Pane cannot accept", { skip: process.platform !== "darwin" }, async () => {
	const check = context({
		installedBuild: async () => assert.fail("Invalid text must not reach the app"),
	});
	for (const window of ["  ", "a".repeat(257), "line\nbreak", "title\u0000"]) {
		const outcome = await runShow({ app: "slack", window }, check);
		assert.equal(outcome.ok, false);
		assert.match(outcomeText(outcome), /window/);
	}
	for (const app of ["  ", "a".repeat(1025), "slack\n"]) {
		const outcome = await runShow({ app }, check);
		assert.equal(outcome.ok, false);
		assert.match(outcomeText(outcome), /app/);
	}
});

test("invalid and conflicting paths fail before bundle lookup", async () => {
	const check = context({ installedBuild: async () => assert.fail("Invalid selectors must not reach the app") });
	for (const input of [
		...[
			"",
			"relative.txt",
			"~/file",
			" /file",
			"/nul\u0000",
			"/line\nbreak",
			"/format\u202e",
			"/unpaired\ud800",
			`/${"é".repeat(2048)}`,
		].map((path) => ({ path })),
		{ path: "/file", window: "Title" },
		{ path: "/file", url: "https://example.com" },
	]) {
		const outcome = await runShow({ app: "slack", ...input }, check);
		assert.ok(!outcome.ok && /path/u.test(outcome.error));
	}
});

test("apps_show starts an install when App Pane is missing", { skip: process.platform !== "darwin" }, async () => {
	let resolved = false;
	const outcome = await runShow(
		{ app: "brave" },
		context({
			installedBuild: async () => undefined,
			resolve: async () => {
				resolved = true;
				return {};
			},
		}),
	);
	assert.deepEqual(outcome, { ok: false, error: "building" });
	assert.equal(resolved, false);
});

test("web addresses and labels are bounded", () => {
	assert.equal(webAddress("http://127.0.0.1:8080/x?y=1"), true);
	for (const bad of ["javascript:alert(1)", "https://", "https://a b.example", "example.com", "https://a.example/\n"])
		assert.equal(webAddress(bad), false, bad);
	assert.equal(webAddress(`https://a.example/${"x".repeat(2048)}`), false);
	assert.equal(paneLabel("A\u0007B"), "A B");
	assert.equal(Array.from(paneLabel("x".repeat(40))).length, 32);
	assert.equal(paneLabel("\u0007"), "App");
});
