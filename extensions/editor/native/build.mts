import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const nativePane = "../../../native-pane";
/** The shared Catppuccin palette (assets/themes), copied into the bundle for the app's own theme code. */
const palette = "../../../assets/themes/catppuccin.css";
export const paletteInApp = "Contents/Resources/catppuccin.css";
const exec = promisify(execFile);

export const executableInApp = "Contents/MacOS/Editor";
export const recordInApp = "Contents/Resources/build.json";

function sourceFiles(root: string, dir: string): string[] {
	return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		if (entry.name.startsWith(".")) return [];
		const path = join(dir, entry.name);
		return entry.isDirectory() ? sourceFiles(root, path) : entry.isFile() ? [path] : [];
	});
}

export function editorSourceDigest(sources: string): string {
	const hash = createHash("sha256");
	const inputs = [
		"Package.swift",
		"build.mts",
		join(nativePane, "Package.swift"),
		palette,
		...sourceFiles(sources, "Sources"),
		...sourceFiles(sources, join(nativePane, "Sources")),
	];
	for (const file of inputs.sort()) {
		const bytes = readFileSync(join(sources, file));
		hash.update(`${file}\0${bytes.length}\0`).update(bytes);
	}
	return hash.digest("hex");
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.harness.editor</string>
<key>CFBundleName</key><string>Editor</string>
<key>CFBundleDisplayName</key><string>Editor</string>
<key>CFBundleExecutable</key><string>Editor</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
`;

export interface EditorBuild {
	sources: string;
	app: string;
	scratch: string;
	log: string;
	digest: string;
	/** The machine's shared pane appearance file (docs/conventions/pane-appearance.md), when known. */
	paneAppearance?: string;
}

async function run(log: string, command: string, args: string[], timeout: number): Promise<string> {
	const record = (stdout: unknown, stderr: unknown) => {
		for (const output of [stdout, stderr]) {
			if (typeof output === "string" && output) appendFileSync(log, `${output}\n`);
		}
	};
	try {
		const result = await exec(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 512 * 1024 });
		record(result.stdout, result.stderr);
		return result.stdout.trim();
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
		record(failure.stdout, failure.stderr);
		const reason = failure.killed ? "time limit exceeded" : (failure.code ?? "failed");
		throw new Error(`${command} (${args[0]}): ${reason}`);
	}
}

/** Builds a bundle at a new, private staging path. The caller publishes it afterwards. */
export async function buildEditorApp({
	sources,
	app,
	scratch,
	log,
	digest,
	paneAppearance,
}: EditorBuild): Promise<void> {
	const flags = ["build", "--package-path", sources, "--scratch-path", scratch, "-c", "release", "--product", "Editor"];
	await run(log, "/usr/bin/swift", flags, 300_000);
	const products = await run(log, "/usr/bin/swift", [...flags, "--show-bin-path"], 15_000);
	if (editorSourceDigest(sources) !== digest) throw new Error("Editor sources changed during the build.");
	mkdirSync(app, { mode: 0o700 });
	mkdirSync(dirname(join(app, executableInApp)), { recursive: true });
	mkdirSync(dirname(join(app, recordInApp)), { recursive: true });
	copyFileSync(join(products, "Editor"), join(app, executableInApp));
	copyFileSync(join(sources, palette), join(app, paletteInApp));
	writeFileSync(join(app, "Contents/Info.plist"), plist);
	const record = paneAppearance ? { sourceDigest: digest, paneAppearance } : { sourceDigest: digest };
	writeFileSync(join(app, recordInApp), `${JSON.stringify(record)}\n`);
	await run(log, "/usr/bin/codesign", ["--force", "--sign", "-", app], 15_000);
}
