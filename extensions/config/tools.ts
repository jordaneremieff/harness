import {
	arr,
	bool,
	int,
	map,
	nullable,
	obj,
	opt,
	type Schema,
	type Static,
	str,
	unknown,
} from "@earendil-works/pi-schema";
import { type ConfigDisplayDetails, describeConfigEdit, EDIT_TOOL_NAME } from "./display.ts";
import type { ConfigBackend } from "./operations.ts";
import type { ApplyState, Change, EditRequest, EditResult, Entry } from "./protocol.ts";

const stringEnum = <const T extends readonly string[]>(
	values: T,
	options: { description?: string } = {},
): Schema<T[number]> => ({ type: "string", enum: [...values], ...options });

const id = str({
	minLength: 3,
	maxLength: 4096,
	description: "ID from config_find, e.g. pi:/compaction/enabled.",
});
const scope = stringEnum(["global", "project", "machine"], {
	description: "Pi: global (agent directory) or project. Harness: machine or omit.",
});
const saved = obj({ present: bool(), value: opt(unknown()) }, { description: "Prior stored value." });

export const FindParameters = obj(
	{
		query: opt(
			str({
				maxLength: 200,
				description: "Match every word in IDs, names, sections, descriptions or environment names.",
			}),
		),
		group: opt(stringEnum(["pi", "harness"])),
		limit: opt(int({ minimum: 1, maximum: 50 })),
		offset: opt(int({ minimum: 0, maximum: 100000 })),
	},
	{},
);
export const GetParameters = obj({ ids: arr(id, { minItems: 1, maxItems: 10 }) }, {});
export const EditParameters = obj(
	{
		mode: stringEnum(["preview", "commit"]),
		changes: arr(
			obj(
				{
					id,
					action: stringEnum(["set", "unset", "create", "delete"]),
					scope: opt(scope),
					value: opt(unknown({ description: "JSON for set or create." })),
					base: opt(saved),
					schema: opt(str({ maxLength: 128, description: "Schema digest from config_get." })),
					raw: opt(
						bool({ description: "Raw JSON edits for internal, deprecated, unregistered or unmanaged settings." }),
					),
				},
				{},
			),
			{ minItems: 1, maxItems: 64 },
		),
		revisions: opt(
			map(nullable(str({ maxLength: 80 })), {
				description: "Revisions from config_get keyed by harness, pi-global or pi-project.",
			}),
		),
		requestId: opt(str({ minLength: 1, maxLength: 128, description: "Reuse only to retry the same commit." })),
	},
	{},
);
export const ToolsParameters = obj(
	{
		activate: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 64 })),
		deactivate: opt(arr(str({ minLength: 1, maxLength: 256 }), { maxItems: 64 })),
	},
	{},
);
export type FindInput = Static<typeof FindParameters>;
export type GetInput = Static<typeof GetParameters>;
export type EditInput = Static<typeof EditParameters>;
export type ToolsInput = Static<typeof ToolsParameters>;

export const DESCRIPTIONS = {
	find: "Search the settings of Pi and of loaded harness extensions. Returns ids with the resolved value and its source. Use config_get for detail before an edit.",
	get: "Read settings by id: saved values by scope, resolved value and source, environment masking, defaults, owner state, declared timing, and the loaded session value where the host exposes it. Returns document revisions for config_edit.",
	edit: "Preview or commit a batch of setting changes: set, unset (reset to normal resolution), create or delete. Owners validate harness values; Pi values are checked against the installed schema. A commit needs revisions from config_get or each change's base. It reports what was saved and distinguishes declared timing from known session effects.",
	tools:
		"Show the configured tools, which are active in this session, and the resolved defaultTools setting; activate or deactivate tools for this session only.",
} as const;
export const GUIDANCE =
	"Config tools: find, then get, then edit. Commit with the revisions that config_get returned, and read the result's apply state before you claim a change is in effect. Change settings only when the operator asks or the task needs it; tool access is not the operator's approval.";

const VALUE_BYTES = 32768;
const OUTPUT_BYTES = 98304;
const outputDiagnostic = `The result exceeds ${OUTPUT_BYTES} bytes; request fewer ids or a smaller page.`;
const omittedValue = { omitted: `The value exceeds ${VALUE_BYTES} bytes; open it in /config.` };
function boundedEntry(entry: Entry & { applyState?: ApplyState }) {
	const copy = structuredClone(entry);
	const trim = <T>(value: T) =>
		value !== undefined && Buffer.byteLength(JSON.stringify(value)) > VALUE_BYTES ? omittedValue : value;
	for (const key of Object.keys(copy.saved) as (keyof typeof copy.saved)[]) {
		const item = copy.saved[key];
		if (item?.present) (item as { value: unknown }).value = trim(item.value);
	}
	if (copy.resolved.value !== undefined) copy.resolved.value = trim(copy.resolved.value);
	if (copy.session?.value !== undefined) copy.session.value = trim(copy.session.value);
	return copy;
}
export async function executeConfigTool<T>(
	name: string,
	run: () => T | Promise<T>,
	describe?: (result: T, limited: boolean) => ConfigDisplayDetails,
) {
	const send = (body: string, facts: ConfigDisplayDetails, isError = false) => ({
		content: [{ type: "text" as const, text: body }],
		details: { summary: name, ...facts },
		...(isError ? { isError: true as const } : {}),
	});
	try {
		const result = await run();
		const serialized = JSON.stringify(result);
		const limited = Buffer.byteLength(serialized) > OUTPUT_BYTES;
		const facts = describe?.(result, limited) ?? {};
		if (!limited) return send(configResultText(name, result), facts);
		const diagnostic = facts.diagnostic ?? outputDiagnostic;
		const error = facts.edit
			? `Edit mode ${facts.edit.mode} returned ${facts.edit.outcome}. ${diagnostic}`
			: diagnostic;
		return send(JSON.stringify({ error }), { ...facts, diagnostic, outputLimited: true }, true);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const diagnostic = errorText(message);
		return send(JSON.stringify({ error: diagnostic }), { diagnostic }, true);
	}
}

function errorText(message: string) {
	return Buffer.byteLength(JSON.stringify({ error: message })) > OUTPUT_BYTES ? outputDiagnostic : message;
}

export function editDisplay(result: EditResult, limited: boolean): ConfigDisplayDetails {
	return limited
		? {
				edit: { mode: result.mode, outcome: result.outcome, lines: [] },
				diagnostic: `The edit receipt exceeds ${OUTPUT_BYTES} bytes. Read the settings before another edit.`,
			}
		: { edit: describeConfigEdit(result) };
}

export function runFind(backend: ConfigBackend, input: FindInput) {
	const result = backend.find({ text: input.query, group: input.group, limit: input.limit, offset: input.offset });
	return { ...result, coverage: (input.offset ?? 0) === 0 ? result.coverage : undefined };
}
export function runGet(backend: ConfigBackend, input: GetInput) {
	const result = backend.get(input.ids);
	const { documents, agentDir, cwd, projectTrusted, host } = result.context;
	return {
		context: { agentDir, cwd, projectTrusted, host: { kind: host.kind, piVersion: host.piVersion }, documents },
		entries: result.entries.map(boundedEntry),
		missing: result.missing,
		owners: result.owners,
	};
}
export async function runEdit(backend: ConfigBackend, input: EditInput) {
	const request: EditRequest = {
		mode: input.mode,
		changes: input.changes as Change[],
		...(input.revisions ? { revisions: input.revisions as EditRequest["revisions"] } : {}),
		...(input.requestId ? { requestId: input.requestId } : {}),
	};
	return backend.edit(request);
}
export function runTools(backend: ConfigBackend, input: ToolsInput) {
	const change = input.activate?.length || input.deactivate?.length ? backend.applyTools(input) : undefined;
	const view = backend.tools();
	return {
		...(change ? { change } : {}),
		session: view.session,
		...(view.reason ? { reason: view.reason } : {}),
		active: view.active,
		tools: view.tools.map(({ name, exposure, active, source }) => ({ name, exposure, active, source })),
		defaults: view.defaults,
		notes: view.notes,
	};
}

const FIND_COVERAGE_LIMIT =
	"incomplete: extensions this process does not load cannot answer; their saved sections appear as unmanaged";

function findCoverageText(coverage: string[]): string {
	const facts = coverage.flatMap((fact) => {
		if (fact.startsWith("Pi settings come from the schema of Pi ")) return [];
		if (fact === "Sections, descriptions and documented defaults come from the installed settings reference.")
			return [];
		if (
			fact.startsWith("Harness settings come from ") &&
			fact.includes(
				"Extensions that this process does not load cannot answer; their saved sections appear as unmanaged.",
			)
		)
			return [FIND_COVERAGE_LIMIT];
		return [fact];
	});
	return facts.length ? facts.join(" ") : "complete";
}

function findResultText(result: ReturnType<typeof runFind>): string {
	const { coverage, ...page } = result;
	return JSON.stringify({ ...page, ...(coverage ? { coverage: findCoverageText(coverage) } : {}) });
}

function getResultText(result: ReturnType<typeof runGet>): string {
	const documents = result.context.documents.map(({ path: _path, writable, ...document }) => ({
		...document,
		...(writable ? {} : { writable }),
	}));
	const entries = result.entries.map(({ diagnostics, session, ...entry }) => {
		const compactSession =
			session && (session.value !== undefined || session.differs)
				? {
						...(session.value === undefined ? {} : { value: session.value }),
						...(session.differs ? { differs: true } : {}),
					}
				: undefined;
		return {
			...entry,
			...(diagnostics.length ? { diagnostics } : {}),
			...(compactSession ? { session: compactSession } : {}),
		};
	});
	const owners = result.owners.filter((owner) => owner.state !== "available");
	return JSON.stringify({
		context: { projectTrusted: result.context.projectTrusted, documents },
		entries,
		...(result.missing.length ? { missing: result.missing } : {}),
		...(owners.length ? { owners } : {}),
	});
}

function editResultText(result: EditResult): string {
	const documents = result.documents.map(({ path: _path, before: _before, after, changes, ...document }) => ({
		...document,
		...(after === null ? {} : { after }),
		changes: changes.map(({ status, problems, notes, ...change }) => ({
			...change,
			...(status === "ok" ? {} : { status }),
			...(problems.length ? { problems } : {}),
			...(notes.length ? { notes } : {}),
		})),
	}));
	return JSON.stringify({
		...(result.requestId === undefined ? {} : { requestId: result.requestId }),
		mode: result.mode,
		outcome: result.outcome,
		...(documents.length ? { documents } : {}),
	});
}

function toolsChangeProjection(change: NonNullable<ReturnType<typeof runTools>["change"]>, reason?: string) {
	const unchanged = change.applied && !change.activated.length && !change.deactivated.length;
	return {
		...(change.applied ? {} : { applied: false }),
		...(change.activated.length ? { activated: change.activated } : {}),
		...(change.deactivated.length ? { deactivated: change.deactivated } : {}),
		...(change.rejected.length ? { rejected: change.rejected } : {}),
		...(unchanged || (!change.applied && change.text !== reason) ? { text: change.text } : {}),
	};
}

function toolsResultText(result: ReturnType<typeof runTools>): string {
	const change = result.change ? toolsChangeProjection(result.change, result.reason) : undefined;
	return JSON.stringify({
		...(change && Object.keys(change).length ? { change } : {}),
		...(result.session ? {} : { session: false }),
		...(result.reason ? { reason: result.reason } : {}),
		active: result.active,
		tools: result.tools.map(({ source: _source, ...tool }) => tool),
		defaults: result.defaults,
		notes: result.notes,
	});
}

function configResultText(name: string, result: unknown): string {
	if (name === "config_find") return findResultText(result as ReturnType<typeof runFind>);
	if (name === "config_get") return getResultText(result as ReturnType<typeof runGet>);
	if (name === EDIT_TOOL_NAME) return editResultText(result as EditResult);
	if (name === "config_tools") return toolsResultText(result as ReturnType<typeof runTools>);
	return JSON.stringify(result);
}
