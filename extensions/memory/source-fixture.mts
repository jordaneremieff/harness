import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function digestOf(source: string): string {
	return createHash("sha256").update(source).digest("hex");
}

export function capturedSource(root: string, slug: string, identity: string, source: string) {
	const digest = digestOf(source);
	const revision = `${identity}-${digest}`;
	const directory = join(root, ".memory-history", slug);
	mkdirSync(directory, { recursive: true });
	const path = join(directory, `${revision}.md`);
	writeFileSync(path, source);
	return { digest, revision, directory, path };
}
