import { toToolDeclaration } from "@earendil-works/pi-ai";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

// The parent supplies a fresh empty cwd and agent directory. Only factory registration runs here.
const cwd = process.cwd();
const loader = new DefaultResourceLoader({
	cwd,
	agentDir: cwd,
	settingsManager: SettingsManager.inMemory(),
	additionalExtensionPaths: process.argv.slice(2),
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
	systemPrompt: "Declaration loader",
	appendSystemPrompt: [],
});
await loader.reload();
const { extensions, errors } = loader.getExtensions();
process.stdout.write(
	JSON.stringify({
		errors,
		extensions: extensions.map(({ resolvedPath: path, tools }) => ({
			path,
			tools: [...tools.values()].map(({ definition }) => toToolDeclaration(definition)),
		})),
	}),
);
