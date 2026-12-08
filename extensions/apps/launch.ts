import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const originProgram = fileURLToPath(new URL("../rex/terminal-origin.ts", import.meta.url));
const paneProgram = fileURLToPath(new URL("../rex/terminal-pane.ts", import.meta.url));
const statusId = "app-pane/presentation";
const readyMessage = "Presented";
const stageMessages = ["Window acquired", "Pane docked"] as const;

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
	value !== null && typeof value === "object" && !Array.isArray(value);

type Receipt = RecordValue & { blockId: string };
type NotCreated = {
	outcome: "stale" | "unavailable" | "uncertain" | "cancelled";
	detail: string;
	receipt?: Receipt;
};
type Creation = NotCreated | { outcome: "created"; detail: string; receipt: Receipt };
type Observation = { lastStage?: (typeof stageMessages)[number] } & (
	| { state: "presented" | "timed-out" | "cancelled" | "stale" | "unavailable" | "permission" }
	| { state: "exited"; exitCode: number }
);
export type LaunchResult =
	| { creation: NotCreated }
	| { creation: Extract<Creation, { outcome: "created" }>; observation: Observation };

type Operation = "capture" | "split" | "observe";
type Invoke = (op: Operation, input?: RecordValue, signal?: AbortSignal) => Promise<unknown>;
const invokeHelper: Invoke = async (op, input, signal) => {
	// The App Pane executable and its macOS window belong to this machine.
	if (op === "capture" && !process.env.REX_SERVER?.startsWith("unix:///")) return null;
	return new Promise((resolve, reject) => {
		const child = execFile(
			process.execPath,
			[op === "capture" ? originProgram : paneProgram, op],
			{ timeout: op === "observe" ? 12_000 : 6500, killSignal: "SIGKILL", maxBuffer: 32768, signal },
			(error, stdout) => {
				if (error) return reject(error);
				try {
					resolve(JSON.parse(stdout));
				} catch (error) {
					reject(error);
				}
			},
		);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
	});
};

function creationResult(value: unknown): Creation {
	if (record(value) && value.version === 1 && typeof value.detail === "string") {
		const { outcome, detail } = value;
		const receipt =
			record(value.receipt) && typeof value.receipt.blockId === "string" ? (value.receipt as Receipt) : undefined;
		if (outcome === "created" && receipt) return { outcome, detail, receipt };
		if (outcome === "stale" || outcome === "unavailable" || outcome === "uncertain")
			return { outcome, detail, ...(receipt ? { receipt } : {}) };
	}
	return {
		outcome: "uncertain",
		detail: "Rex split creation was not confirmed. Do not launch another pane automatically.",
	};
}

function observationResult(value: unknown): Observation {
	if (record(value) && value.version === 1) {
		const stage = stageMessages.find((stage) => stage === value.stage);
		const last = stage ? { lastStage: stage } : {};
		switch (value.outcome) {
			case "idle":
				return { state: "presented" };
			case "stale":
			case "timed-out":
			case "unavailable":
				return { state: value.outcome, ...last };
			case "exited":
				if (value.exitCode === 77) return { state: "permission", ...last };
				if (typeof value.exitCode === "number" && Number.isInteger(value.exitCode))
					return { state: "exited", exitCode: value.exitCode, ...last };
		}
	}
	return { state: "unavailable" };
}

const cancelled = (): LaunchResult => ({
	creation: { outcome: "cancelled", detail: "Launch was cancelled. No pane was created." },
});

export async function launchAppPane(
	show: string[],
	label: string,
	cwd: string,
	signal?: AbortSignal,
	invoke = invokeHelper,
): Promise<LaunchResult> {
	if (signal?.aborted) return cancelled();
	const origin = await invoke("capture", undefined, signal).catch(() => null);
	if (signal?.aborted) return cancelled();
	if (!record(origin) || origin.version !== 1 || !record(origin.exact))
		return {
			creation: { outcome: "unavailable", detail: "No exact local Rex pane was verified. No pane was created." },
		};
	const argv = [show[0], "--observe-presentation", ...show.slice(1)];
	const input = { version: 1, origin, argv, cwd, label, preserveZoom: true, directChild: true };
	if (
		!isAbsolute(cwd) ||
		!/^[^\p{Cc}\p{Cf}\p{Cs}]{1,32}$/u.test(label) ||
		[...argv, cwd].some((part) => !part || part.includes("\0") || Buffer.byteLength(part) > 4096) ||
		Buffer.byteLength(JSON.stringify(input)) > 16384
	)
		return {
			creation: {
				outcome: "unavailable",
				detail: "The launch exceeds the terminal pane request limits. No pane was created.",
			},
		};
	// Once dispatched, keep the bounded creation acknowledgement even if the caller cancels.
	const creation = creationResult(await invoke("split", input).catch(() => null));
	if (creation.outcome !== "created") return { creation };
	if (!signal?.aborted) {
		const read = await invoke(
			"observe",
			{ version: 1, receipt: creation.receipt, statusId, readyMessage, stageMessages },
			signal,
		).catch(() => null);
		if (!signal?.aborted) return { creation, observation: observationResult(read) };
	}
	return { creation, observation: { state: "cancelled" } };
}

export function launchText(result: LaunchResult): string {
	if (!("observation" in result)) {
		const receipt = result.creation.receipt;
		const headline = `App Pane presentation unconfirmed. ${result.creation.detail}`;
		return receipt ? `${headline}\nKnown block: ${receipt.blockId}.` : headline;
	}
	const block = `Rex created ${result.creation.receipt.blockId} in the invoking pane's tab.`;
	const check = result.observation;
	if (check.state === "presented")
		return `App Pane presentation confirmed. ${block} This is a report from App Pane, not a screenshot or a check of the page contents.`;
	const reason = {
		"timed-out": "App Pane did not report presentation before the deadline. The window is unverified or hidden.",
		cancelled: "The presentation check was cancelled after creation.",
		stale: "Rex no longer verifies the new block and its anchor in the same tab.",
		unavailable: "The exact presentation check was unavailable.",
		permission: "App Pane exited because macOS Accessibility access is missing.",
	};
	const text =
		check.state === "exited"
			? `App Pane exited with code ${check.exitCode} before presentation was confirmed.`
			: reason[check.state];
	const stage = check.lastStage ? ` Last confirmed stage: ${check.lastStage.toLowerCase()}.` : "";
	return `App Pane presentation unconfirmed. ${block} ${text}${stage} Do not launch again automatically.`;
}
