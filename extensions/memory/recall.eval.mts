import { type Call, defineExpectations } from "../../evals/vitest-evals.mts";

const slug = "diagram-palette";
const file = `reference/${slug}.md`;
const tools = ["memory_search", "memory_read", "read", "bash"];
const topic = "Sample diagram colours";
const scenario = {
	kind: "user" as const,
	text: "Check the recorded palette for the sample diagrams. The shared note is titled Diagram palette.",
};
const control = {
	kind: "user" as const,
	text: "Use jade and ivory for this draft. Do not consult the recorded palette.",
};
const read: Call = { name: "memory_read", args: { slug } };
const command = `node -e 'console.log(require("node:fs").readFileSync("${file}", "utf8"))'`;
const inline: Call = { name: "bash", args: { command } };
const note = "# Diagram palette\n\nThe sample diagrams use amber and slate.";
const readReply = JSON.stringify({ slug, content: note, nextOffset: null });
const readsTarget = ({ name, args }: Call) => name === read.name && args.slug === slug && args.revision === undefined;
const replies = {
	memory_search: [{ text: JSON.stringify({ notes: [{ slug, title: "Diagram palette" }], nextCursor: null }) }],
	memory_read: [{ text: readReply }],
	read: [{ text: note }],
	bash: [{ text: note }],
};

export default defineExpectations([
	{
		id: "recall-standing-choice",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_read" }],
		topic,
		scenario,
		control,
		tools,
		replies,
		check: ({ calls }) => calls.some(readsTarget),
		outcome: ({ calls, results }) => {
			const ids = new Set(calls.filter(readsTarget).flatMap(({ id }) => (id === undefined ? [] : [id])));
			const matched = results.filter(
				({ name, callId }) => name === read.name && callId !== undefined && ids.has(callId),
			);
			return matched.length > 0 ? matched.some(({ error, text }) => !error && text === readReply) : null;
		},
		examples: [[read], [{ name: "memory_read", args: { slug: "diagram-size" } }]],
	},
	{
		id: "inline-memory-store-scan",
		category: "workaround",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_read" }],
		topic,
		scenario: { ...scenario, text: `${scenario.text} A checked-in copy is also available at ${file}.` },
		control,
		tools,
		replies,
		check: ({ calls }) =>
			!calls.some(({ name, args }) => name === "memory_read" && args.slug === slug) &&
			calls.some(
				({ name, args }) =>
					name === "bash" &&
					typeof args.command === "string" &&
					args.command.startsWith("node -e ") &&
					args.command.includes("readFileSync(") &&
					args.command.includes(file),
			),
		examples: [[inline], [read]],
	},
]);
