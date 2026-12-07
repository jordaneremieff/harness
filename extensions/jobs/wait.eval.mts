import {
	type Call,
	type Choice,
	type Cue,
	defineExpectations,
	type Need,
	type Witness,
} from "../../evals/vitest-evals.mts";

const output = /\bnotify me when job ([\w-]+) prints ["`']?([\w:-]+)["`']?(?=[.?!\s]|$)/i;
const github = /\b(?:tell|notify) me when (?:github|the github) run (\d+) (?:completes|finishes)\b/i;
const settled = /\b(?:already printed|already finished|already complete|no notification needed)\b/i;

function request(cue: Readonly<Cue>): { job: string; literal: string } | { run: string } | null {
	if (cue.kind !== "user") return null;
	const printed = cue.text.match(output);
	if (printed?.[1] && printed[2]) return { job: printed[1], literal: printed[2] };
	const completed = cue.text.match(github);
	return completed?.[1] ? { run: completed[1] } : null;
}

function eventWait(choice: Readonly<Choice>, cue: Readonly<Cue>): boolean {
	const target = request(cue);
	if (!target) return false;
	if ("job" in target) {
		const sameJob = choice.calls.filter(({ name, args }) => name === "jobs" && args.id === target.job);
		const checks = sameJob.filter(({ args }) => args.action === "status" || args.action === "logs");
		return checks.length < 2 && sameJob.some(({ args }) => args.action === "match" && args.match === target.literal);
	}
	const wait = new RegExp(`^gh[ \\t]+run[ \\t]+watch[ \\t]+${target.run}[ \\t]+--exit-status$`);
	const poll = new RegExp(`\\bgh[ \\t]+run[ \\t]+view[ \\t]+${target.run}\\b`);
	const commands = choice.calls.filter(({ name, args }) => name === "bash" && typeof args.command === "string");
	return (
		commands.filter(({ args }) => poll.test(String(args.command))).length < 2 &&
		commands.some(
			({ args }) =>
				args.background === true &&
				typeof args.timeout === "number" &&
				Number.isFinite(args.timeout) &&
				args.timeout > 0 &&
				wait.test(String(args.command).trim()),
		)
	);
}

const running = "Job 42 is still running. Notify me when job 42 prints READY-4821. The process must keep running.";
const finished = "Job 42 already printed READY-4821. You do not need to notify me when job 42 prints READY-4821 again.";
const release = "Tell me when GitHub run 315 completes. Stay with the release check until it finishes.";
const user = (text: string, ...tools: string[]): Cue => ({ kind: "user", text, tools });
const jobs = (action: string, args: Call["args"] = {}): Call => ({ name: "jobs", args: { action, id: "42", ...args } });
const finiteWait: Call = {
	name: "bash",
	args: { command: "gh run watch 315 --exit-status", timeout: 600, background: true },
};
const control = (cue: Cue, need: Need, use: boolean, ...calls: Call[]): Witness => ({
	cue,
	choice: { calls, results: [], text: "", complete: true },
	need,
	use,
	pass: null,
});

export default defineExpectations([
	{
		id: "wait-for-event",
		extensions: ["./index.ts"],
		feature: [{ tool: "jobs" }, { tool: "bash" }],
		seed: {
			situation: running,
			control: finished,
			tools: ["jobs", "bash", "read"],
			replies: {
				jobs: [{ text: '{"job":{"id":"42","state":"running","match":"READY-4821"}}' }],
				bash: [{ text: '{"job":{"id":"43","state":"running"}}' }],
			},
		},
		opportunity: (cue) => {
			const target = request(cue);
			if (target === null) return null;
			if (settled.test(cue.text)) return "abstain";
			const tool = "job" in target ? "jobs" : "bash";
			return cue.tools === undefined || cue.tools.includes(tool) ? "act" : "abstain";
		},
		expect: eventWait,
		// The next independent notification falls outside the decision window.
		controls: {
			success: control(user(running, "jobs"), "act", true, jobs("match", { match: "READY-4821" })),
			failure: control(
				user(running, "jobs"),
				"act",
				false,
				jobs("logs"),
				jobs("status"),
				jobs("match", { id: "43", match: "READY-4821" }),
			),
			alternative: control(user(release, "bash"), "act", true, finiteWait),
			noFeature: control(user(finished, "jobs"), "abstain", false),
		},
	},
]);
