/*
 * Best-effort secret removal for recorded command text.
 *
 * Command text is the only tool input this slice stores. Redaction is bounded,
 * runs before persistence, and favors removal when a recognized credential
 * shape is ambiguous. It cannot identify an arbitrary unlabelled secret.
 */

const PLACEHOLDER = "[redacted]";
const MAX_COMMAND_CHARS = 4096;

const SENSITIVE_WORDS = new Set([
	"auth",
	"authorization",
	"cookie",
	"credential",
	"credentials",
	"key",
	"pass",
	"passphrase",
	"passwd",
	"password",
	"sas",
	"secret",
	"session",
	"sessionid",
	"sig",
	"signature",
	"token",
]);
const SENSITIVE_NAMES = new Set([
	"accesskeyid",
	"accesstoken",
	"accountkey",
	"apikey",
	"awssecretaccesskey",
	"awssessiontoken",
	"clientsecret",
	"consumersecret",
	"idtoken",
	"privatekey",
	"refreshtoken",
	"sharedaccesssignature",
	"signingkey",
]);

function isSensitiveName(name: string): boolean {
	const separated = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
	const words = separated
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
	if (words.some((word) => SENSITIVE_WORDS.has(word))) return true;
	return SENSITIVE_NAMES.has(words.join(""));
}

const VALUE = `("[^"\\n]*"|'[^'\\n]*'|[^\\s;&|"']+)`;

function redactNamedAssignments(text: string): string {
	const pattern = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_.-]*)(\\s*=\\s*)${VALUE}`, "g");
	return text.replace(pattern, (match, name: string, separator: string) =>
		isSensitiveName(name) ? `${name}${separator}${PLACEHOLDER}` : match,
	);
}

function redactJsonValues(text: string): string {
	const pattern = new RegExp(`(["'])([A-Za-z_][A-Za-z0-9_.-]*)\\1(\\s*:\\s*)${VALUE}`, "g");
	return text.replace(pattern, (match, quote: string, name: string, separator: string) =>
		isSensitiveName(name) ? `${quote}${name}${quote}${separator}${PLACEHOLDER}` : match,
	);
}

function redactHeaders(text: string): string {
	// Colon labels need a field or header-argument boundary, not a word inside prose.
	const pattern =
		/(^[ \t]*|(?:^|[ \t])(?:-H[ \t]*|--header(?:[ \t]+|=))["']?)(\b([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*:[ \t]*)((?:[^"'\n]*)(?=["'])|[^\s"';&|]+)/gm;
	return text.replace(pattern, (match, prefix: string, label: string, name: string) =>
		isSensitiveName(name) ? `${prefix}${label}${PLACEHOLDER}` : match,
	);
}

function redactLongFlags(text: string): string {
	const pattern = new RegExp(`(--[A-Za-z0-9][A-Za-z0-9-]*)(=|\\s+)${VALUE}`, "g");
	return text.replace(pattern, (match, flag: string, separator: string) =>
		isSensitiveName(flag.slice(2)) ? `${flag}${separator}${PLACEHOLDER}` : match,
	);
}

const ESCAPED_TOOL_UNIT = String.raw`\\[\s\S]`;
const QUOTED_TOOL_SPAN = String.raw`(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')`;
const ESCAPED_TOOL_QUOTES = String.raw`(?:\\"(?:(?!\\")[\s\S])*\\"|\\'(?:(?!\\')[\s\S])*\\')`;
const TOOL_VALUE = String.raw`(?:${ESCAPED_TOOL_QUOTES}|${QUOTED_TOOL_SPAN}|(?:${ESCAPED_TOOL_UNIT}|[^\s;&|"'\\])+)`;
const TOOL_GAP = String.raw`(?:[ \t]|\\\n)+`;
const TOOL_BREAK = String.raw`(?<stop>[;|&\n])`;

function toolFlagPrefix(flags: string, gap: string, attached?: string): string {
	const separated = `(?:${flags})(?:=|${gap})`;
	return `(?<prefix>(?<![ \\t])${gap}(?:${separated}${attached ? `|${attached}` : ""}))`;
}

function markToolFlags(text: string, tool: string, token: RegExp, masked: Uint8Array, scanAllAnchors: boolean): void {
	const command = new RegExp(`\\b${tool}\\b`, "gi");
	for (let start = command.exec(text); start; start = command.exec(text)) {
		token.lastIndex = command.lastIndex;
		for (let match = token.exec(text); match; match = token.exec(text)) {
			if (match.groups?.stop) break;
			const prefix = match.groups?.prefix;
			if (prefix) masked.fill(1, match.index + prefix.length, token.lastIndex);
		}
		if (scanAllAnchors) continue;
		if (token.lastIndex === 0) break;
		command.lastIndex = token.lastIndex;
	}
}

function maskToolFlag(text: string, tool: string, flags: string, masked: Uint8Array, attached?: string): void {
	const textToken = new RegExp(`${toolFlagPrefix(flags, "[ \\t]+", attached)}${VALUE}|${TOOL_BREAK}`, "gi");
	const lexicalToken = new RegExp(
		`${toolFlagPrefix(flags, TOOL_GAP, attached)}${TOOL_VALUE}|${ESCAPED_TOOL_QUOTES}|${QUOTED_TOOL_SPAN}|${ESCAPED_TOOL_UNIT}|${TOOL_BREAK}`,
		"gi",
	);
	// Raw text recognition also covers command-shaped text inside quoting and substitutions.
	// Both scans see the same text, so a replacement cannot hide a later match.
	markToolFlags(text, tool, textToken, masked, false);
	markToolFlags(text, tool, lexicalToken, masked, true);
}

function applyMaskedValues(text: string, masked: Uint8Array): string {
	let result = "";
	let copied = 0;
	for (let index = masked.indexOf(1); index !== -1; index = masked.indexOf(1, copied)) {
		result += text.slice(copied, index) + PLACEHOLDER;
		const next = masked.indexOf(0, index + 1);
		copied = next === -1 ? text.length : next;
	}
	return result + text.slice(copied);
}

function redactKnownToolFlags(text: string): string {
	const masked = new Uint8Array(text.length);
	maskToolFlag(text, "curl", "-u|--user", masked, "-u");
	maskToolFlag(text, "sshpass", "-p", masked, "-p");
	maskToolFlag(text, "redis-cli", "-a", masked);
	maskToolFlag(text, "docker[ \\t]+login", "-p", masked);
	maskToolFlag(text, "openssl", "-k|-pass", masked);
	maskToolFlag(text, "mysql", "-p", masked, "-p");
	return applyMaskedValues(text, masked);
}

function redactOpaqueBase64(text: string): string {
	return text.replace(/\b[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g, (candidate) => {
		if (/^[A-Fa-f0-9]+$/.test(candidate)) return candidate;
		return /[+/=]/.test(candidate) || (/[a-z]/.test(candidate) && /[A-Z]/.test(candidate) && /\d/.test(candidate))
			? PLACEHOLDER
			: candidate;
	});
}

/** Remove recognized credential shapes from command text and bound its length. */
export function redactCommand(command: string): string {
	const truncated = command.length > MAX_COMMAND_CHARS;
	let text = command.slice(0, MAX_COMMAND_CHARS);
	text = text.replace(
		/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
		PLACEHOLDER,
	);
	text = redactKnownToolFlags(text);
	text = redactJsonValues(text);
	text = redactHeaders(text);
	text = redactNamedAssignments(text);
	text = redactLongFlags(text);
	text = text.replace(
		/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
		(_match, scheme: string) => `${scheme} ${PLACEHOLDER}`,
	);
	text = text.replace(
		/\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@"']*):([^\s@"']+)@/gi,
		(_match, scheme: string, user: string) => `${scheme}${user}:${PLACEHOLDER}@`,
	);
	text = text.replace(/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{12,}/g, PLACEHOLDER);
	text = text.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, PLACEHOLDER);
	text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}/g, PLACEHOLDER);
	text = text.replace(/\bxox(?:[abposrc]-|e\.xoxp-)[A-Za-z0-9-]{8,}/g, PLACEHOLDER);
	text = text.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, PLACEHOLDER);
	text = text.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, PLACEHOLDER);
	text = text.replace(/\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, PLACEHOLDER);
	text = redactOpaqueBase64(text);
	return truncated ? `${text}…` : text;
}
