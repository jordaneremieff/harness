/** Shared parameter schemas for the stash tools on both entrypoints. */
import { arr, bool, int, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import { STASH_STATES } from "./format.ts";
import { THREAD_ID_PATTERN } from "./handover.ts";

/** Plain `{ type: "string", enum: [...] }` so providers without anyOf/const support accept the declaration. */
const StringEnum = <T extends readonly string[]>(values: T, options?: { description?: string }): Schema<T[number]> => ({
	type: "string",
	enum: values,
	...(options?.description ? { description: options.description } : {}),
});

/** The handover fields. `described` is false for a tool whose description refers to the stash_write arguments. */
const writeFields = (described: boolean) => {
	const text = (description: string) => (described ? { description } : {});
	const itemList = (description: string) =>
		opt(arr(str({ maxLength: 20_000 }), { ...text(description), maxItems: 200 }));
	return {
		checkpoint: opt(
			bool(text("Write to the checkpoint directory. List with collection checkpoints. No handover pickup.")),
		),
		title: str({ maxLength: 200 }),
		summary: str({
			...text("Current state, work done and what matters, in self-contained prose."),
			maxLength: 100_000,
		}),
		decisions: itemList("Decisions and their reasons."),
		openLoops: itemList("Unresolved questions and blockers."),
		nextActions: itemList("Steps in pickup order."),
		files: itemList("Paths needed for pickup."),
		tags: opt(arr(str({ maxLength: 80 }), { ...text("Tag by subject, not by consumer."), maxItems: 50 })),
	};
};

export const WriteParams = obj(writeFields(true), { open: true });
/** stash_preview takes the stash_write arguments; that schema states what each field means. */
export const PreviewParams = obj(writeFields(false), { open: true });
export const OrdinaryWriteParams = obj(
	{
		...writeFields(true),
		threadId: opt(
			str({
				description: "Verified pickup only; never infer the thread address.",
				pattern: THREAD_ID_PATTERN,
			}),
		),
	},
	{ open: true },
);

const stateSchema = StringEnum(STASH_STATES);

const collectionSchema = opt(StringEnum(["handovers", "checkpoints"] as const, { description: "Default: handovers." }));

export const ListParams = obj(
	{
		collection: collectionSchema,
		limit: opt(int({ description: "Default: 10.", minimum: 1, maximum: 50 })),
		tag: opt(str({ maxLength: 80 })),
		state: opt(stateSchema),
		query: opt(
			str({
				description:
					"Literal match with Unicode simple case folding, no normalisation. Nonblank Unicode, at most 256 UTF-16 units, no controls or line separators.",
				minLength: 1,
				maxLength: 256,
			}),
		),
		cursor: opt(
			str({
				description: "Reuse nextCursor with the same query and filters. Restart if inventory changes.",
				minLength: 1,
				maxLength: 1024,
			}),
		),
	},
	{ open: true },
);

export const ReadParams = obj(
	{
		collection: collectionSchema,
		id: str({
			description: "ID from stash_list. For checkpoints, keep the checkpoint: prefix and use collection checkpoints.",
			minLength: 1,
			maxLength: 211,
			pattern: "^(checkpoint:)?[A-Za-z0-9._-]+$",
		}),
	},
	{ open: true },
);

export const EditParams = obj(
	{
		id: str({
			description: "ID or unique prefix from stash_read.",
			minLength: 1,
			maxLength: 200,
			pattern: "^[A-Za-z0-9._-]+$",
		}),
		expectedDigest: str({
			description: "Latest stash_read SHA-256; covers the artifact and lifecycle state.",
			pattern: "^[a-f0-9]{64}$",
		}),
		edits: arr(
			obj(
				{
					oldText: str({
						description: "Exact text that occurs once in the body, outside the title heading.",
						minLength: 1,
						maxLength: 100_000,
					}),
					newText: str({
						description: "Empty deletes the match. Include the anchor to append to it.",
						maxLength: 100_000,
					}),
				},
				{ open: true },
			),
			{
				description: "Nonoverlapping replacements against the original body.",
				minItems: 1,
				maxItems: 32,
			},
		),
		allowActive: opt(
			bool({
				description: "Set true for edits that serve an active handover. Closed handovers refuse.",
			}),
		),
	},
	{ open: true },
);

export const CompleteParams = obj(
	{
		id: str({
			description: "ID or unique prefix.",
			minLength: 1,
			maxLength: 200,
			pattern: "^[A-Za-z0-9._-]+$",
		}),
		outcome: str({ minLength: 1, maxLength: 20_000 }),
	},
	{ open: true },
);

export const RotateParams = obj(
	{
		id: str({
			description: "ID or unique prefix from stash_list.",
			minLength: 1,
			maxLength: 200,
			pattern: "^[A-Za-z0-9._-]+$",
		}),
	},
	{ open: true },
);
