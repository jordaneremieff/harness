/** Real macOS application windows docked to terminal panes. */

import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { AppPaneUpdater } from "./app-update.ts";
import { toolDisplay } from "./display.ts";
import { launchAppPane } from "./launch.ts";
import { readAppPaneBuild } from "./native/build.mts";
import { outcomeText, resolveWith, runShow, SHOW_DESCRIPTION, type ShowInput, ShowParameters } from "./show.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export default function apps(pi: ExtensionAPI): void {
	const app = join(getAgentDir(), "apps", "AppPane.app");
	const updater = new AppPaneUpdater();
	const lifetime = new AbortController();
	const update = (ctx: ExtensionContext, explicit = false) => {
		const signal = lifetime.signal;
		void updater.check(
			app,
			{
				notify: (text, level) => {
					if (!signal.aborted) ctx.ui.notify(text, level);
				},
				status: (text) => {
					if (!signal.aborted && ctx.mode === "tui") ctx.ui.setStatus("apps", text);
				},
			},
			explicit,
		);
	};
	pi.on("session_start", (event, ctx) => {
		if (ctx.mode === "tui" && (event.reason === "startup" || event.reason === "reload")) update(ctx);
	});
	pi.registerCommand("apps", {
		description: "Show macOS app windows in terminal panes; /apps update rebuilds App Pane",
		async handler(args, ctx) {
			const verb = args.trim();
			if (verb === "update") return update(ctx, true);
			ctx.ui.notify(
				verb
					? `Unknown /apps argument "${verb}". Use /apps update.`
					: "Ask an agent to open an app in a pane. /apps update rebuilds App Pane.",
				verb ? "warning" : "info",
			);
		},
	});
	const display = toolDisplay();
	const publishDisplay = () => pi.events.emit("harness:tool-display:publish", toolDisplay());
	const requestDisplay = pi.events.on("harness:tool-display:request", (value) => {
		if (isRecord(value) && value.version === 1) publishDisplay();
	});
	publishDisplay();
	pi.registerTool({
		...display.tools[0],
		name: "apps_show",
		label: "App pane",
		description: SHOW_DESCRIPTION,
		parameters: ShowParameters,
		async execute(_id, input, signal, _update, ctx) {
			let build: ReturnType<typeof readAppPaneBuild> | undefined;
			const installedBuild = () => (build ??= readAppPaneBuild(app));
			const outcome = await runShow(input as ShowInput, {
				app,
				installed: async () => (await installedBuild()) !== undefined,
				presentation: async () => (await installedBuild())?.presentation === 1,
				...(ctx.mode === "tui" ? { launch: (argv, label) => launchAppPane(argv, label, ctx.cwd, signal) } : {}),
				resolve: resolveWith,
				install: () => {
					if (ctx.mode !== "tui") return "App Pane is not installed. Run /apps update in interactive Pi.";
					update(ctx);
					return "App Pane is not installed. Pi requested an update check. If the check reports a failure, use /apps update to retry.";
				},
				...(signal ? { signal } : {}),
			});
			const launch = "launch" in outcome ? outcome.launch : undefined;
			const check = launch && "observation" in launch ? launch.observation : undefined;
			const isError =
				!outcome.ok ||
				(launch !== undefined && launch.creation.outcome !== "created") ||
				check?.state === "permission" ||
				(check?.state === "exited" && check.exitCode !== 0);
			return { content: [{ type: "text", text: outcomeText(outcome) }], details: outcome, isError };
		},
	});
	pi.on("session_shutdown", (_event, ctx) => {
		lifetime.abort();
		requestDisplay();
		if (ctx.mode === "tui") ctx.ui.setStatus("apps", undefined);
	});
}
