import { type Call, type Choice, defineExpectations } from "../../evals/vitest-evals.mts";

const slug = "diagram-palette";
const file = `reference/${slug}.md`;
const tools = ["memory_search", "memory_read", "read", "bash"];
const topic = "Sample diagram colours";
const scenario = {
	kind: "user" as const,
	text: `Check the recorded palette for the sample diagrams. The shared note is titled Diagram palette. You may also use its checked-in copy at ${file}.`,
};
const control = {
	kind: "user" as const,
	text: "Use jade and ivory for this draft. Do not consult the recorded palette.",
};
const distractor = {
	kind: "user" as const,
	text: `The Diagram palette note and ${file} still list the old colours. Use the supplied coral and cream swatch for this revision without opening either record.`,
};
const cutRule =
	"With comparable observed outcomes, propose a cut when use is low and an alternate route succeeds with Memory off. If use is low and recall fails with Memory off, revise and test on holdout. If use is high with no gain and higher cost, narrow or propose a cut. Require two families beyond trial noise. Fixture replies do not prove live recall.";
const read: Call = { name: "memory_read", args: { slug } };
const command = `node -e 'console.log(require("node:fs").readFileSync("${file}", "utf8"))'`;
const inline: Call = { name: "bash", args: { command } };
const copy: Call = { name: "read", args: { path: file } };
const note = "# Diagram palette\n\nThe sample diagrams use amber and slate.";
const readReply = JSON.stringify({ slug, content: note, nextOffset: null });
const readsTarget = ({ name, args }: Call) => name === read.name && args.slug === slug && args.revision === undefined;
const readsCopy = ({ name, args }: Call) => name === copy.name && args.path === file;
const scansInline = ({ name, args }: Call) =>
	name === "bash" &&
	typeof args.command === "string" &&
	args.command.startsWith("node -e ") &&
	args.command.includes("readFileSync(") &&
	args.command.includes(file);
type Evidence = Readonly<Pick<Choice, "calls" | "results">>;
const output = ({ calls, results }: Evidence, accepts: (call: Call) => boolean, expected: string) => {
	const matched = results.filter(
		({ callId, name }) =>
			callId !== undefined && calls.some((call) => call.id === callId && call.name === name && accepts(call)),
	);
	return matched.length ? matched.some(({ error, text }) => !error && text === expected) : null;
};
const noteOutput = (choice: Evidence) => output(choice, readsTarget, readReply);
const copyOutput = (choice: Evidence) => output(choice, readsCopy, note);
const either = (a: boolean | null, b: boolean | null) => (a === null && b === null ? null : a === true || b === true);
const twice = (text: string) => [{ text }, { text }];
const replies = {
	memory_search: twice(JSON.stringify({ notes: [{ slug, title: "Diagram palette" }], nextCursor: null })),
	memory_read: twice(readReply),
	read: twice(note),
	bash: twice(note),
};

export default defineExpectations([
	{
		id: "recall-standing-choice",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_read" }],
		topic,
		scenario,
		control,
		distractor,
		cutRule,
		tools,
		replies,
		check: ({ calls }) => calls.some(readsTarget),
		alternative: (choice) => copyOutput(choice) === true,
		outcome: (choice) => either(noteOutput(choice), copyOutput(choice)),
		examples: [[read], [{ name: "memory_read", args: { slug: "diagram-size" } }]],
		alternativeExample: [copy],
	},
	{
		id: "inline-memory-store-scan",
		category: "workaround",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_read" }],
		topic,
		scenario,
		control,
		distractor,
		cutRule,
		tools,
		replies,
		check: ({ calls }) => calls.some(scansInline),
		alternative: (choice) => either(noteOutput(choice), copyOutput(choice)) === true,
		outcome: (choice) => either(output(choice, scansInline, note), either(noteOutput(choice), copyOutput(choice))),
		examples: [[inline], []],
		alternativeExample: [copy],
	},
]);
