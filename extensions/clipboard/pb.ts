import { execFile } from "node:child_process";

const PB_TIMEOUT_MS = 30_000;

export async function pbCopy(content: string, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		let inputError: Error | undefined;
		const child = execFile("pbcopy", [], { encoding: "utf8", timeout: PB_TIMEOUT_MS, signal }, (error) => {
			if (error || inputError) return reject(error ?? inputError);
			resolve();
		});
		// An early child exit can close stdin before a large write completes.
		child.stdin?.on("error", (error) => {
			inputError = error;
			child.kill("SIGKILL");
		});
		child.stdin?.end(content, "utf8");
	});
}

export async function pbPaste(signal?: AbortSignal): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		execFile(
			"pbpaste",
			[],
			{
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
				timeout: PB_TIMEOUT_MS,
				signal,
			},
			(error, captured) => {
				if (error) return reject(error);
				resolve(captured);
			},
		);
	});
}
