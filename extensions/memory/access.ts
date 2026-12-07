import { readEpisodes, readQualifications } from "./episodes.ts";
import { type Recollection, recollect, type SceneQuery } from "./recollection.ts";
import { readAccounts } from "./retrieval.ts";

/** The two source kinds share a search space, not an authority or an on-disk representation. */
export async function recallMemory(
	root: string,
	query: SceneQuery,
	signal?: AbortSignal,
	allowUninitialised = false,
): Promise<Recollection> {
	const [episodes, accounts] = await Promise.all([
		readEpisodes(root, signal, allowUninitialised),
		readAccounts(root, signal, allowUninitialised),
	]);
	signal?.throwIfAborted();
	const ordered = [...accounts.items].sort((a, b) => Number(b.id === query.anchor) - Number(a.id === query.anchor));
	const qualifications = readQualifications(
		root,
		ordered.map(({ id }) => id),
		signal,
	);
	return recollect(
		[...episodes.items, ...accounts.items, ...qualifications.items],
		query,
		episodes.complete && accounts.complete && qualifications.complete,
	);
}

/** Subject context is not a relation to any selected note revision. */
export async function entryContext(
	root: string,
	slug: string,
	signal?: AbortSignal,
	allowUninitialised = false,
): Promise<Recollection | { complete: false; notice: string } | undefined> {
	if (slug.toLowerCase() === "readme") return undefined;
	const subject = slug.replace(/\.entries$/, "");
	const episodes = await readEpisodes(root, signal, allowUninitialised);
	signal?.throwIfAborted();
	if (!episodes.items.some((entry) => entry.subject === subject)) {
		return episodes.complete ? undefined : { complete: false, notice: "Some witness files could not be inspected." };
	}
	return recollect(episodes.items, { anchor: subject }, episodes.complete);
}
