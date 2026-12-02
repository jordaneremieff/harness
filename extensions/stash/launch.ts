/** Structural copies of the package-level independent-command contract. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { DistillSource } from "./distill.ts";
import { type HandoverLink, readHandoverLink } from "./handover.ts";
import { mergeRedactionReports, readRedactionReport, redactSecretsWithReport } from "./redact.ts";
import { readSettings, type ReadOptions } from "./settings.ts";

export type WriterExecution = { model?: string; thinkingLevel?: ModelThinkingLevel };

export interface IndependentCommandInput {
	invocationId: string;
	creatorId: string;
	cwd: string;
	name?: string;
	execution?: WriterExecution;
	command: { name: string; args?: string; data?: JsonValue };
}

export interface IndependentCommandReceipt {
	sessionId: string;
	cwd: string;
	admission: { name: string; conversationId: number; identity: string; text: string };
}

export type IndependentCommandLaunch = {
	(input: IndependentCommandInput): Promise<IndependentCommandReceipt>;
	readonly supportsExecutionOverride?: true;
};

export function readWriterExecution(options: ReadOptions): WriterExecution | undefined {
	const { values, records } = readSettings(options);
	const invalid = records.filter(
		(record) => record.status === "invalid" && (record.key === "writerModel" || record.key === "writerThinkingLevel"),
	);
	if (invalid.length) throw new Error(`Invalid stash writer settings: ${invalid.map(({ name }) => name).join(", ")}.`);
	const { writerModel: model, writerThinkingLevel: thinkingLevel } = values;
	return model === undefined && thinkingLevel === undefined
		? undefined
		: { ...(model === undefined ? {} : { model }), ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
}

export function launchCreation(
	launch: IndependentCommandLaunch,
	input: DistillInput,
	invocationId: string,
	execution?: WriterExecution,
): Promise<IndependentCommandReceipt> {
	if (execution !== undefined && launch.supportsExecutionOverride !== true)
		throw new Error(
			"The independent launch provider does not support stash writer overrides. Restart Pi with matching Stash and Agent extensions.",
		);
	return launch({
		invocationId,
		creatorId: input.sessionId,
		cwd: input.project,
		name: `Stash: ${input.hint.slice(0, 120)}`,
		...(execution === undefined ? {} : { execution }),
		command: { name: "stash", args: "new", data: JSON.parse(JSON.stringify(input)) as JsonValue },
	});
}

/** Optional branch metadata from the invocation workspace. */
export function captureBranch(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["branch", "--show-current"],
			{ cwd, signal, timeout: 5000, maxBuffer: 65_536 },
			(error, stdout) => {
				resolve(error ? undefined : stdout.trim() || undefined);
			},
		);
	});
}

/** Source and publication destination belong to the invocation, never the model. */
export type DistillInput = DistillSource & {
	hint: string;
	hintDigest: string;
	project: string;
	branch?: string;
	sessionId: string;
	storeDir: string;
	handoverLink?: HandoverLink;
};

/** Bind retries to the original hint without retaining removed credential bytes. */
export function captureHint(hint: string): Pick<DistillInput, "hint" | "hintDigest" | "redactions"> {
	const scanned = redactSecretsWithReport(hint);
	return {
		hint: scanned.text,
		hintDigest: createHash("sha256").update(hint).digest("hex"),
		redactions: scanned.report,
	};
}

/** Discover before launch so absence or duplicate providers cause no launch effect. */
export function independentLauncher(events: ExtensionAPI["events"]): IndependentCommandLaunch {
	const providers: IndependentCommandLaunch[] = [];
	events.emit("durable:launch-provider", {
		provide: (launch: IndependentCommandLaunch) => providers.push(launch),
	});
	if (providers.length !== 1 || typeof providers[0] !== "function") {
		throw new Error("Stash creation requires exactly one independent Durable host provider.");
	}
	return providers[0];
}

function readHintDigest(value: unknown): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
		throw new Error("Invalid stash creation hint digest.");
	return value;
}

function readDistillLink(link: JsonValue | undefined, sessionId: unknown): Pick<DistillInput, "handoverLink"> {
	if (link === undefined) return {};
	if (link && typeof link === "object" && !Array.isArray(link)) {
		const handoverLink = readHandoverLink(link.operatorSource, link.threadId);
		if (handoverLink && handoverLink.operatorSource.sessionId === sessionId) return { handoverLink };
	}
	throw new Error("Invalid stash creation handover link.");
}

/** Validate structured command input before any worker configuration or admission. */
export function readDistillInput(data: JsonValue | undefined): DistillInput {
	if (data === null || typeof data !== "object" || Array.isArray(data))
		throw new Error("Invalid stash creation input.");
	for (const field of ["hint", "project", "sessionId", "storeDir"] as const) {
		if (typeof data[field] !== "string" || !data[field].trim()) throw new Error(`Invalid stash creation ${field}.`);
	}
	if (typeof data.transcript !== "string") throw new Error("Invalid stash creation transcript.");
	if (!Array.isArray(data.artifacts) || !data.artifacts.every((item) => typeof item === "string"))
		throw new Error("Invalid stash creation references.");
	if (data.branch !== undefined && typeof data.branch !== "string") throw new Error("Invalid stash creation branch.");
	if (!isAbsolute(data.project as string) || !isAbsolute(data.storeDir as string))
		throw new Error("Stash creation requires absolute project and store paths.");
	const link = readDistillLink(data.handoverLink, data.sessionId);
	const hintDigest = readHintDigest(data.hintDigest);
	const prior = readRedactionReport(data.redactions);
	const hint = redactSecretsWithReport(data.hint as string);
	const transcript = redactSecretsWithReport(data.transcript);
	const artifacts = (data.artifacts as string[]).map(redactSecretsWithReport);
	return {
		hint: hint.text,
		hintDigest,
		transcript: transcript.text,
		artifacts: artifacts.map((item) => item.text),
		redactions: mergeRedactionReports(prior, hint.report, transcript.report, ...artifacts.map((item) => item.report)),
		project: data.project as string,
		sessionId: data.sessionId as string,
		storeDir: data.storeDir as string,
		...(data.branch === undefined ? {} : { branch: data.branch as string }),
		...link,
	};
}
