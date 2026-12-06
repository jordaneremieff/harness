/**
 * A detached storage host runs in plain Node, outside Pi's extension loader.
 * Bind the Agent's peer imports before its first load so Node resolves them
 * from the caller's Pi installation, not the checkout's `node_modules`.
 */
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The packages this repository declares as peers: the Pi installation supplies them, never the checkout. */
export const INSTALLATION_PACKAGES: readonly string[] = Object.freeze([
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-tui",
]);

/** True for a bare specifier that names a peer package or one of its subpaths. */
export function isInstallationImport(specifier: string): boolean {
	return INSTALLATION_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

/**
 * Resolve peer package imports from modules under `sourceRoot` against the Pi
 * installation at `packageDir`, the root directory of its coding agent package.
 */
export function bindInstallationPackages(packageDir: string, sourceRoot: URL): void {
	const installation = pathToFileURL(join(packageDir, "package.json")).href;
	const scope = sourceRoot.href.endsWith("/") ? sourceRoot.href : `${sourceRoot.href}/`;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (!isInstallationImport(specifier) || context.parentURL?.startsWith(scope) !== true)
				return nextResolve(specifier, context);
			return nextResolve(specifier, { ...context, parentURL: installation });
		},
	});
}
