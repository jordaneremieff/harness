import { accountIdentity } from "./note-identity.ts";

export type LinkKind = "confirms" | "contradicts" | "narrows" | "replaces" | "withdraws" | "contrast";

export interface EpisodeLink {
	kind: LinkKind;
	target: string;
	reason: string;
}

/** The writer supplies testimony and its scope, never a contributor identity or a timestamp. */
export interface EpisodeInput {
	subject: string;
	kind: "saw" | "said";
	context: string;
	observation: string;
	source: string;
	check?: string;
	links?: EpisodeLink[];
}

export function accountTarget(input: EpisodeInput): string | undefined {
	return input.links?.find(({ target }) => accountIdentity(target))?.target;
}

export interface Episode extends EpisodeInput {
	id: string;
	contributor: string;
	recorded: string;
}

/** A passage attributed to the author of an ordinary note, not a witnessed episode. */
export interface Account {
	id: string;
	subject: string;
	kind: "account";
	context: string;
	observation: string;
	source: string;
	digest: string;
}

export type RecollectionSource = Episode | Account;

export interface SourceSet<T> {
	items: T[];
	complete: boolean;
}
