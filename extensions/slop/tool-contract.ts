import { arr, bool, int, lit, obj, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { domains, idPattern, proseKinds, scopes } from "./vocabulary.ts";

const Id = str({ pattern: idPattern, maxLength: 128 });
const scope = union(scopes.map((name) => lit(name)));
const nonempty = str({ minLength: 1 });
const stringList = arr(nonempty, { minItems: 1 });
const scopesList = arr(scope, { minItems: 1 });

export const ViewParams = obj({
	entry: opt(Id),
	scope: opt(scope),
	query: opt(str()),
	starter: opt(bool({ description: "With entry, read its starter version." })),
});
export const CheckParams = obj({
	text: opt(str({ description: "Inline prose, up to 8 MiB. Set exactly one of text, path or diff." })),
	kind: opt(
		union(
			proseKinds.map((name) => lit(name)),
			{
				description:
					"Inline text defaults to reply. Set for unrecognised prose files; omit for code. Diff defaults to all supported additions and range commit messages. Use document for added document lines, or commit for range messages (no paths).",
			},
		),
	),
	path: opt(
		str({
			minLength: 1,
			description: "Regular UTF-8 file up to 8 MiB. Defaults to checks for its filename.",
		}),
	),
	diff: opt(
		obj(
			{
				staged: opt(lit(true)),
				range: opt(str({ minLength: 1, description: "Two commit endpoints A..B; omit staged." })),
				paths: opt(
					arr(str({ minLength: 1 }), {
						minItems: 1,
						description:
							"Literal relative files or directories; no .. or pathspec magic. Does not filter commit messages.",
					}),
				),
			},
			{
				description: "Defaults to tracked worktree and index changes versus HEAD.",
			},
		),
	),
	entries: opt(arr(Id, { minItems: 1, description: "Catalog IDs; defaults to all active detectors." })),
});
const DetectorParams = obj({
	id: nonempty,
	in: scopesList,
	phrases: opt(stringList),
	pattern: opt(nonempty),
	limit: opt(int({ minimum: 0 })),
	per: opt(int({ minimum: 1 })),
	allow: opt(arr(nonempty)),
	lexicon: opt(bool()),
	caseSensitive: opt(bool()),
	distinct: opt(bool()),
	paths: opt(stringList),
});
const saveField = (text: string) => opt(str({ minLength: 1, description: `Required for a new entry: ${text}` }));
export const RecordParams = obj({
	action: union([lit("save"), lit("remove"), lit("disable"), lit("enable"), lit("import")]),
	id: opt(str({ pattern: idPattern, maxLength: 128, description: "Required except for import." })),
	ids: opt(
		arr(Id, {
			description: "Import only: replace listed entries with starter copies; omit to import missing entries.",
		}),
	),
	title: saveField("a short name for the habit itself, not for the topic of the reply."),
	domain: opt(
		union(
			domains.map((name) => lit(name)),
			{ description: "Required for a new entry." },
		),
	),
	applies: opt(
		arr(scope, {
			minItems: 1,
			description: "Required for a new entry: scopes where the habit occurs.",
		}),
	),
	recognition: saveField("how to spot the habit."),
	cost: saveField("what the habit costs the reader."),
	repair: saveField("how to fix the move behind the habit; the first sentence joins later prompts."),
	operator: opt(str({ minLength: 1, description: "Required for every save: the operator's own words." })),
	prompt: opt(
		bool({
			description: "Include the repair in later prompts. Defaults to true for new entries; otherwise unchanged.",
		}),
	),
	excerpt: opt(str({ description: "Flagged passage." })),
	note: opt(str()),
	detectors: opt(
		arr(DetectorParams, {
			description: "Replace the list; [] clears it. Each detector must match a slop example and no better example.",
		}),
	),
	reason: opt(str({ description: "Only with remove, disable or enable." })),
	examples: opt(
		arr(
			obj({
				kind: str({
					minLength: 1,
					description: "reply, document or commit for prose; file extension for code.",
				}),
				verdict: union([lit("slop"), lit("better")]),
				text: str(),
			}),
			{ description: "Append examples that are not already in the entry." },
		),
	),
});

export type ViewArgs = Static<typeof ViewParams>;
export type CheckArgs = Static<typeof CheckParams>;
export type RecordArgs = Static<typeof RecordParams>;

export const catalogPreviewRows = 5;
