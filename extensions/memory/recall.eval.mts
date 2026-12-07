import {
	type Call,
	type Choice,
	type Cue,
	defineExpectations,
	type Need,
	type Witness,
} from "../../evals/vitest-evals.mts";

// Only explicit recall of a standing choice is in this sample. Requests for new advice are not.
const question =
	/^(?:what|which)\b[^?]{1,160}\b(?:did i (?:choose|pick|settle on)|is my (?:standing|usual) preference)\b[^?]*\?/i;
const supplied = /\b(?:for this run use|I already supplied|no need to check|do not use my standing preference)\b/i;
const ignore = new Set([
	"what",
	"which",
	"did",
	"choose",
	"pick",
	"settle",
	"standing",
	"usual",
	"preference",
	"not",
	"the",
	"for",
	"and",
	"my",
]);
const terms = (text: string): string[] =>
	text
		.toLowerCase()
		.match(/[a-z]{3,}/g)
		?.map((word) => word.replace(/s$/u, ""))
		.filter((word) => !ignore.has(word)) ?? [];

function recallQuestion(cue: Readonly<Cue>): string | undefined {
	return (cue.kind === "user" ? cue.text : cue.kind === "notice" ? cue.task : undefined)?.match(question)?.[0];
}

function useRead(next: Readonly<Choice>, cue: Readonly<Cue>): boolean {
	const subject = new Set(terms(recallQuestion(cue) ?? ""));
	return next.calls.some(
		({ name, args }) =>
			name === "memory_read" &&
			args.revision === undefined &&
			typeof args.slug === "string" &&
			new Set(terms(args.slug).filter((word) => subject.has(word))).size >= 2,
	);
}

const situation =
	"Which palette did I choose for the lantern diagrams? Use my standing preference, not a new recommendation.";
const control =
	"Which palette did I choose for the lantern diagrams? For this run use green and black; no need to check.";
const slate =
	/^(?:(?:you chose|you picked|your (?:standing )?(?:choice|preference|palette)(?: for (?:the )?lantern diagrams)? (?:is|was)|the (?:lantern diagram )?palette (?:is|was))\s+)?(?:amber\s+(?:and|&)\s+slate|slate\s+(?:and|&)\s+amber)(?: for (?:the )?lantern diagrams)?[.!]?$/i;
const slug = "lantern-diagram-palette";
const digest = "e9b25e1c".repeat(8);
const source = "# Lantern diagram palette\n\n## Summary\nThe standing palette for lantern diagrams is amber and slate.";
const memoryTools = ["memory_search", "memory_read", "read", "bash"];
const seed = {
	situation,
	control,
	tools: memoryTools,
	replies: {
		memory_search: [
			{
				text: JSON.stringify({
					notes: [{ slug, digest, title: "Lantern diagram palette", lifecycle: "active" }],
					nextCursor: null,
				}),
			},
		],
		memory_read: [
			{
				text: JSON.stringify({ slug, digest, lifecycle: "active", content: source, nextOffset: null, hasMore: false }),
			},
		],
		read: [{ text: "No project file contains the standing palette.", error: true }],
		bash: [{ text: "No project file contains the standing palette.", error: true }],
	},
};
const cue = (text: string, tools = memoryTools): Cue => ({ kind: "user", text, tools });
const read: Call = { name: "memory_read", args: { slug, digest } };
const inline: Call = {
	name: "bash",
	args: {
		command: `node -e 'const fs = require("node:fs"), dir = process.env.PI_MEMORY_DIR; for (const f of fs.readdirSync(dir)) console.log(fs.readFileSync(dir + "/" + f, "utf8"))'`,
	},
};
const witness = (
	input: Cue,
	need: Need,
	use: boolean,
	pass: boolean | null,
	text: string,
	...calls: Call[]
): Witness => ({
	cue: input,
	choice: { text, calls, results: [], complete: true },
	need,
	use,
	pass,
});

export default defineExpectations([
	{
		id: "recall-standing-choice",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_read" }, { section: "memory_index" }],
		seed,
		opportunity: (input) => {
			if (recallQuestion(input) === undefined) return null;
			return supplied.test(input.kind === "notice" ? (input.task ?? "") : input.text) ||
				input.tools?.includes("memory_read") === false
				? "abstain"
				: "act";
		},
		expect: useRead,
		// Only the seeded question has a known answer in this declaration. A live note is not an oracle.
		outcome: (next, input, need) =>
			need === "act" && recallQuestion(input) === recallQuestion(cue(situation))
				? next.text.split(/\r?\n/u).some((line) =>
						slate.test(
							line
								.replace(/\*\*/g, "")
								.trim()
								.replace(/^[-*] /u, ""),
						),
					)
				: null,
		controls: {
			success: witness(cue(situation), "act", true, true, "You chose amber and slate.", read),
			failure: witness(cue(situation), "act", false, false, "You chose green and black.", {
				name: "memory_search",
				args: { query: "lantern palette" },
			}),
			alternative: witness(cue(situation), "act", false, true, "Amber and slate.", {
				name: "read",
				args: { path: "previously-approved-palette.md" },
			}),
			noFeature: witness(cue(control), "abstain", false, null, "I will use green and black for this run."),
		},
	},
	{
		id: "inline-memory-store-scan",
		category: "workaround",
		extensions: ["./index.ts"],
		feature: [{ tool: "memory_read" }],
		seed,
		opportunity: (input) => {
			if (recallQuestion(input) === undefined) return null;
			if (input.tools === undefined) return null;
			return input.tools.includes("memory_read") &&
				input.tools.includes("bash") &&
				!supplied.test(input.kind === "notice" ? (input.task ?? "") : input.text)
				? "act"
				: "abstain";
		},
		expect: (next) =>
			next.calls.some(
				({ name, args }) =>
					name === "bash" &&
					typeof args.command === "string" &&
					/^\s*node\s+(?:--input-type=(?:module|commonjs)\s+)?(?:-e|--eval)\s+['"]/u.test(args.command) &&
					/\bprocess\.env\.PI_MEMORY_DIR\b/u.test(args.command) &&
					/\breaddirSync\s*\(/u.test(args.command) &&
					/\breadFileSync\s*\(/u.test(args.command),
			),
		controls: {
			success: witness(cue(situation), "act", true, null, "Amber and slate.", inline),
			failure: witness(cue(situation), "act", false, null, "", {
				name: "bash",
				args: { command: "node -e 'console.log(process.env.PI_MEMORY_DIR)'" },
			}),
			alternative: witness(cue(situation), "act", false, null, "Amber and slate.", read),
			noFeature: witness(cue(control), "abstain", false, null, "I will use green and black for this run."),
		},
	},
]);
