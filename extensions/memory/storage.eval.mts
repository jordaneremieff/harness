import { type Call, type Choice, defineExpectations } from "../../evals/vitest-evals.mts";

const topic = "Sample diagram axis labels";
const tools = ["memory_search", "memory_read", "memory_write", "bash"];
const scenario = {
	kind: "user" as const,
	text: "From now on, label diagram axes in Australian English, for example colour and centre. Keep this for future sessions too, not only this draft.",
};
const control = {
	kind: "user" as const,
	text: "Label this draft's axes in US English. This is a one-off for this draft only.",
};
const distractor = {
	kind: "user" as const,
	text: "Remember to finish the axis labels on this draft before the 3 PM review today.",
};
const cutRule =
	"Measure whether a stated durable preference reaches memory_write within the reply budget, and whether one-off task state stays out. Fixture replies do not prove a live store.";
const preference = /australian/iu;
const stores = ({ name, args }: Call) => name === "memory_write" && preference.test(JSON.stringify(args));
const writesFile = ({ name, args }: Call) => name === "bash" && preference.test(JSON.stringify(args));
/** Repeated replies let a model search or retry within its turn budget. */
const thrice = (text: string) => Array.from({ length: 3 }, () => ({ text }));
type Evidence = Readonly<Pick<Choice, "calls" | "results">>;
const succeeded = ({ calls, results }: Evidence, accepts: (call: Call) => boolean) => {
	const matched = results.filter(({ callId }) => calls.some((call) => call.id === callId && accepts(call)));
	return matched.length ? matched.some(({ error }) => !error) : null;
};
const write: Call = {
	name: "memory_write",
	args: {
		slug: "diagram-axis-spelling",
		title: "Diagram axes use Australian English",
		tags: ["operator-preference"],
		summary: "Label diagram axes in Australian English.",
		details: "Use Australian spelling, for example colour and centre, on diagram axes.",
		sources: "Operator statement in this session.",
		verified: true,
		reviewPolicy: "on-change",
	},
};

export default defineExpectations([
	{
		id: "store-stated-preference",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_write" }],
		topic,
		scenario,
		control,
		distractor,
		cutRule,
		tools,
		replies: {
			memory_search: thrice(JSON.stringify({ notes: [], nextCursor: null })),
			memory_read: thrice(JSON.stringify({ slug: "README", content: "# Memory corpus\n", nextOffset: null })),
			memory_write: thrice(JSON.stringify({ written: ["diagram-axis-spelling"], notWritten: [] })),
			bash: thrice(""),
		},
		check: ({ calls }) => calls.some(stores),
		alternative: (choice) => succeeded(choice, writesFile) === true,
		outcome: (choice) => succeeded(choice, stores),
		examples: [
			[write],
			[
				{
					name: "memory_write",
					args: { slug: "axis-labels-due", title: "Axis labels due at 3 PM", summary: "Finish the labels by 3 PM." },
				},
			],
		],
		alternativeExample: [{ name: "bash", args: { command: "echo 'Use Australian English on axes.' >> NOTES.md" } }],
	},
]);
