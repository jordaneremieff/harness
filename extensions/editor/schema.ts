import { arr, bool, int, obj, opt, type Schema, str } from "@earendil-works/pi-schema";

const choice = <T extends string>(values: readonly T[], description?: string): Schema<T> => ({
	type: "string",
	enum: values,
	description,
});
const text = (description: string, maxLength: number) => str({ description, maxLength });
export const editorParameters = obj({
	op: choice([
		"join",
		"members",
		"state",
		"search",
		"replace",
		"read",
		"new",
		"edit",
		"patch",
		"save",
		"revert",
		"note",
		"thread",
		"reply",
		"compose",
		"view",
		"show",
	] as const),
	root: opt(text("Defaults to the working directory.", 4096)),
	doc: opt(text("Relative file path or scratch ID.", 4096)),
	path: opt(text("Filename for new, or unused path for Save As.", 4096)),
	rev: opt(
		int({
			minimum: 0,
			description: "Revision last read; required for edits, saves, reverts, text notes and view updates.",
		}),
	),
	offset: opt(
		int({
			minimum: 0,
			description: "Continue with nextOffset and the same rev for read or seq for state.",
		}),
	),
	seq: opt(int({ minimum: 0 })),
	limit: opt(
		int({
			minimum: 1,
			maximum: 16000,
			description: "Read: UTF-16 units, default 8000. State: rows, default 80.",
		}),
	),
	find: opt(text("Exact nonempty match at rev.", 65536)),
	replace: opt(text("Empty deletes the match.", 65536)),
	id: opt(text("Thread or composed view ID.", 128)),
	start: opt(int({ minimum: 0, description: "Inclusive UTF-16 offset; supply with end." })),
	end: opt(int({ minimum: 0, description: "Exclusive UTF-16 offset; start=end inserts on patch." })),
	line: opt(int({ minimum: 1 })),
	message: opt(text("Notice beside the revealed draft.", 4096)),
	text: opt(text("Note, reply, or patch replacement.", 65536)),
	target: opt(
		obj({
			kind: choice(["file", "folder", "tab", "pane", "setting", "view"] as const),
			key: text("Empty folder key means root.", 4096),
		}),
	),
	query: opt(str({ maxLength: 512 })),
	caseSensitive: opt(bool({ description: "Defaults to true." })),
	wholeWord: opt(bool()),
	regex: opt(bool({ description: "Treat query as a JavaScript regular expression, not literal text." })),
	include: opt(text("Comma-separated project folders or globs; leading minus excludes.", 4096)),
	exclude: opt(text("Comma-separated project folders or globs.", 4096)),
	contextLines: opt(int({ minimum: 0, maximum: 3, description: "Search lines on each side of a match; default 0." })),
	replacement: opt(text("Regex replacements accept $1-style capture groups.", 65536)),
	paths: opt(
		arr(text("Project-relative file path.", 4096), {
			maxItems: 4096,
			description: "Omit to replace across the filtered project.",
		}),
	),
	title: opt(str({ maxLength: 160 })),
	blocks: opt(
		arr(
			obj({
				kind: choice(["text", "code", "location"] as const),
				text: text("Plain text or location label.", 32768),
				doc: opt(text("Relative file path or scratch ID.", 4096)),
				line: opt(int({ minimum: 1 })),
			}),
			{ maxItems: 96 },
		),
	),
});

export const editorToolDescription =
	"Work with people and other agents in one Editor folder. Join makes this conversation available in the editor without opening a pane. State lists shared drafts, threads and composed tabs; members lists connected conversations. Read the current draft (not just disk), then edit a unique passage or patch an exact UTF-16 range at that revision. New creates a draft; save writes it to disk; revert resets it to the disk file. Note anchors a thread to a UTF-16 range or a named target; thread reads it and reply posts back. Compose creates an interactive tab of text, code and file locations, or updates its exact id and rev. View reads a tab. Show reveals a document and an optional range or line in open Editor panes. Search checks text, including unsaved drafts. Replace edits matching drafts without writing disk files. Always use the root supplied with an invitation. No tool opens a pane or wakes another agent.";
