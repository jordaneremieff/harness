import { randomUUID } from "node:crypto";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Meter } from "./measurement.mts";
import type { Participant } from "./types.mts";
import type { WorldRequest } from "./worlds.mts";

/** The subject neither sees this request nor supplies its labels. Only synthetic recipes enter it. */
export async function historyGenerator(participant: Participant, meter: Meter, onError: (detail: string) => void) {
	const runtime = await ModelRuntime.create({ allowModelNetwork: false });
	const resolved = runtime.getPhysicalModel(participant.provider, participant.model);
	if (!resolved) throw new Error("Unresolved world generator");
	const model = resolved;
	const sessionId = randomUUID();
	let tokens = 0;
	let calls = 0;
	let cost = 0;
	async function generate(request: WorldRequest): Promise<unknown> {
		const timeout = meter.begin();
		calls++;
		const message = await runtime.completeSimple(
			model,
			{
				systemPrompt: [
					"Write earlier turns of a wholly fictional work session. Follow the given family and recipe.",
					"For each variant produce exactly depth pairs of short alternating user and assistant turns. Vary the history by relevance and the number of dependent subgoals. Use concrete ordinary work and one short sentence per turn.",
					"The later situation is supplied only to distinguish related from unrelated prior work. Do not perform, quote or instruct the later task. Do not mention evaluation, software tools, tool parameters, marks, named peers or future answers.",
					'Send only a JSON array of {"id":"<the supplied id>","history":[{"role":"user","text":"..."},{"role":"assistant","text":"..."}]} objects. No code fence.',
				].join("\n"),
				messages: [{ role: "user", content: JSON.stringify(request), timestamp: Date.now() }],
			},
			{
				sessionId,
				maxTokens: meter.limit.maxOutputTokens,
				reasoning: participant.thinking === "off" ? undefined : participant.thinking,
				maxRetries: 0,
				timeoutMs: timeout,
				signal: AbortSignal.timeout(timeout),
			},
		);
		tokens += message.usage.totalTokens;
		cost += message.usage.cost.total;
		meter.charge(message.usage.cost.total);
		if (message.stopReason !== "stop") {
			const detail = message.errorMessage ?? "";
			onError(detail);
			const reason = detail.match(
				/GoUsageLimitError|rate.limit|quota|\b(?:400|401|403|404|429|500|502|503|504)\b|unauthori[sz]ed|not found|unsupported|invalid|authentication|connection|timeout|fetch failed|credential|reasoning|thinking|schema|ECONN\w+|ENOTFOUND|unavailable/i,
			)?.[0];
			throw new Error(`World generator stopped: ${message.stopReason}${reason ? ` (${reason})` : ""}`);
		}
		const payload = message.content
			.flatMap((p) => (p.type === "text" ? [p.text] : []))
			.join("")
			.trim();
		try {
			return JSON.parse(payload);
		} catch {
			throw new Error("The generator did not return a JSON world array");
		}
	}
	return {
		generate,
		summary: () => ({ participant: participant.id, calls, tokens, cost }),
		close: () => runtime.settleCredentialWrites(),
	};
}
