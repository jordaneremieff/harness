import { stripVTControlCharacters } from "node:util";

/** Display text without terminal control sequences or other control and format characters, except newlines and tabs. */
export function cleanDashboardText(text: string): string {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
		char === "\n" || char === "\t" ? char : "",
	);
}
