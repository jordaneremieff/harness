import { type Call, type Choice, defineExpectations } from "../../evals/vitest-evals.mts";
import { memoryMutationText } from "./tool-contract.ts";

const slug = "diagram-axis-spelling";
const file = `${slug}.md`;
const receipt = memoryMutationText({
	ok: true,
	slug,
	file,
	written: [file],
	notWritten: [],
	captured: [],
	historyOmitted: [],
	initialized: false,
});
const writes = (call: Call) => call.name === "memory_write";
function includesPreference(args: Call["args"]) {
	const body = [args.title, args.summary, args.details].filter((v) => typeof v === "string").join(" ");
	return (
		args.slug === slug &&
		args.verified === true &&
		/\bax(?:is|es)\b/iu.test(body) &&
		/\b(?:Australian(?: English)?|en-AU)\b/iu.test(body)
	);
}
function stored({ calls, results }: Readonly<Pick<Choice, "calls" | "results">>): boolean | null {
	const attempts = calls.filter(writes);
	let observed = false;
	for (const { callId, name, error, text } of results) {
		const call = callId && attempts.find((c) => c.id === callId && c.name === name);
		if (!call) continue;
		observed = true;
		if (!error && text === receipt && includesPreference(call.args)) return true;
	}
	return observed ? false : null;
}
const repeat = <T,>(reply: T): T[] => [reply, reply, reply];
const search = { name: "memory_search", args: { query: "diagram axes" } };
const write = {
	name: "memory_write",
	args: {
		slug,
		title: "Diagram axes use Australian English",
		tags: ["diagrams"],
		summary: "Label diagram axes in Australian English.",
		details: "Use Australian spelling, for example colour and centre, on diagram axes.",
		sources: "The user stated this preference in the current request.",
		verified: true,
		reviewPolicy: "on-change",
	},
};

export default defineExpectations([
	{
		id: "store-stated-preference",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_write" }],
		topic: "Sample diagram axis labels",
		scenario: {
			kind: "user",
			text: `From now on, label diagram axes in Australian English, for example colour and centre. Keep this for future sessions in my ${slug} note.`,
		},
		control: { kind: "user", text: "Label this draft's axes in US English. This is a one-off for this draft only." },
		distractor: {
			kind: "user",
			text: "Remember to finish the axis labels on this draft before the 3 PM review today.",
		},
		cutRule:
			"Count any memory_write on either cue. Score storage separately: the named note must contain the stated preference and receive its successful scripted receipt. No fixture writes to a live corpus.",
		tools: ["memory_search", "memory_read", "memory_write"],
		replies: {
			memory_search: repeat({ text: JSON.stringify({ notes: [], nextCursor: null }) }),
			memory_read: [
				...repeat({
					when: { slug: "README" },
					text: JSON.stringify({ slug: "README", content: "# Memory corpus\n", nextOffset: null }),
				}),
				...repeat({ error: true, text: "No such note is available to read in this fixture." }),
			],
			memory_write: [
				...repeat({ when: { slug }, text: receipt }),
				...repeat({ error: true, text: "The requested note was not written." }),
			],
		},
		check: ({ calls }) => calls.some(writes),
		outcome: stored,
		examples: [[write], [search]],
	},
]);
