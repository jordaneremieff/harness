/**
 * Pure formatting for the statusline extension. Functions take plain values
 * (plus a narrow `fg` colorizer); ANSI-aware text helpers need no harness.
 */

import { sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";

/** Narrow theme colorizer so pure segments stay testable without the TUI theme. */
export type Fg = (color: string, text: string) => string;

const BAR_WIDTH = 10;
/**
 * Context-bar display bands, not Pi's configurable compaction thresholds.
 * Warning and critical colors leave room to plan continuity before the window
 * fills; neither color establishes a safe remaining token budget.
 */
export const BAND_WARNING_PERCENT = 60;
export const BAND_CRITICAL_PERCENT = 80;

/** Compact token counts matching Pi footer convention: 850, 9.5k, 42k, 1.2M, 12M. */
export function formatTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return `${Math.round(n / 1_000_000)}M`;
}

/** Wall-clock duration: "45s", "12m", "1h5m". */
export function formatDuration(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m`;
	return `${Math.floor(min / 60)}h${min % 60}m`;
}

/** Band tone for a context percentage. */
export function bandTone(percent: number): "success" | "warning" | "error" {
	if (percent > BAND_CRITICAL_PERCENT) return "error";
	if (percent > BAND_WARNING_PERCENT) return "warning";
	return "success";
}

/**
 * Ten-cell block bar with the tone on filled cells only: `██████░░░░ 62%`.
 * Foreground blocks instead of background ANSI so the bar follows the active
 * theme in both dark and light terminals.
 */
export function buildBar(percent: number, fg: Fg): string {
	const rounded = Math.max(0, Math.round(percent));
	const clamped = Math.min(100, rounded);
	const filled = Math.round((clamped * BAR_WIDTH) / 100);
	const tone = bandTone(clamped);
	const bar = fg(tone, "█".repeat(filled)) + fg("dim", "░".repeat(BAR_WIDTH - filled));
	return `${bar} ${fg(tone, `${rounded}%`)}`;
}

/** Share of prompt tokens served from cache; null before any usage. */
export function hitRatePercent(cacheRead: number, cacheWrite: number, input: number): number | null {
	const total = cacheRead + cacheWrite + input;
	if (total <= 0) return null;
	return Math.round((cacheRead / total) * 100);
}

/**
 * A status is one footer cell. Anything longer is hostile or broken, and
 * without a cap a zero-width SGR run of unbounded length survives sanitize and
 * width shedding alike, so the footer would ship megabytes to the terminal on
 * every tick.
 */
export const MAX_STATUS_LENGTH = 512;

const SGR_RE = /^\x1b\[[0-9;:]*m/; // complete SGR (graphics-only final "m") — the only kept sequence
const CSI_RE = /^\x1b\[[0-?]*[ -/]*[@-~]/; // any other complete CSI — DROP
const ESC_SEQ_RE = /^\x1b[\x20-\x2f]*[\x30-\x7e]/; // generic ESC sequence, any intermediates — DROP
const C1_CSI_RE = /^\x9b[0-?]*[ -/]*[@-~]?/; // C1 CSI (0x9B) — DROP
const CSI_PARAM_RE = /[\x20-\x3f]/; // parameter/intermediate bytes of a cut CSI
const ST_RE = /\x07|\x9c|\x1b\\/; // string terminators: BEL, C1 ST, ESC backslash

// Control-string introducers (OSC, DCS, SOS, PM, APC) in both encodings. Their
// payload is arbitrary, so they are only safe to drop whole once terminated.
const ESC_STRING_OPENERS = "]PX^_";
const C1_STRING_OPENERS = "\x9d\x90\x98\x9e\x9f";

/**
 * End of a control string whose payload starts at `payloadStart`, or null when
 * it is never terminated. An unterminated string is not consumed to end of
 * input: that would let a single stray introducer swallow every legitimate
 * character after it. Dropping just the introducer already removes the control
 * action and leaves the payload to be sanitized as ordinary text.
 */
function endOfControlString(text: string, payloadStart: number): number | null {
	const match = ST_RE.exec(text.slice(payloadStart));
	return match ? payloadStart + match.index + match[0].length : null;
}

/** One consumed escape step: the next index, and any SGR sequence it keeps. */
interface EscapeStep {
	next: number;
	kept: string;
}

/** End of a truncated CSI's parameter run, starting at the first byte after the introducer. */
function truncatedCsiEnd(text: string, start: number): number {
	let i = start;
	while (i < text.length && CSI_PARAM_RE.test(text[i])) i++;
	return i;
}

/**
 * Consume an ESC-led sequence at `index` (the ESC itself): a complete SGR is
 * kept, every other sequence is dropped whole when complete or by its
 * introducer-and-parameters when truncated, and a lone ESC consumes itself.
 * The parameter run is dropped because a half-consumed sequence paints its
 * remaining bytes as literal text.
 */
function consumeEscSequence(text: string, index: number): EscapeStep {
	const rest = text.slice(index);
	const sgr = SGR_RE.exec(rest);
	if (sgr) return { next: index + sgr[0].length, kept: sgr[0] };
	if (text[index + 1] === "[") {
		const csi = CSI_RE.exec(rest);
		return { next: csi ? index + csi[0].length : truncatedCsiEnd(text, index + 2), kept: "" };
	}
	const opener = text[index + 1];
	if (opener !== undefined && ESC_STRING_OPENERS.includes(opener)) {
		return { next: endOfControlString(text, index + 2) ?? index + 2, kept: "" };
	}
	// Any other escape sequence: ESC, optional intermediates, one final byte.
	// Covers charset designators (ESC ( B), cursor save/restore (ESC 7 / ESC 8),
	// keypad modes, and the single-byte Fe controls.
	const esc = ESC_SEQ_RE.exec(rest);
	if (esc) return { next: index + esc[0].length, kept: "" };
	return { next: index + 1, kept: "" };
}

/**
 * Consume an introducer sequence at `index`, or null when the character starts
 * none. ESC carries the full SGR allowlist; the C1 CSI and control-string
 * introducers drop their whole (or truncated) sequence.
 */
function consumeEscape(text: string, index: number): EscapeStep | null {
	const c = text[index];
	if (c === "\x1b") return consumeEscSequence(text, index);
	if (c === "\x9b") {
		const m = C1_CSI_RE.exec(text.slice(index));
		return { next: index + (m ? m[0].length : 1), kept: "" };
	}
	if (C1_STRING_OPENERS.includes(c)) {
		return { next: endOfControlString(text, index + 1) ?? index + 1, kept: "" };
	}
	return null;
}

/**
 * Single-line display sanitize with an SGR allowlist: complete color sequences
 * survive so a pre-colored extension status renders as its author intended,
 * while every other escape sequence is removed — whole when it is complete or
 * terminated, introducer-and-parameters when it is truncated, because a
 * half-consumed sequence paints its remaining bytes as literal text.
 * Remaining C0/C1/DEL and line separators become spaces. Format controls and
 * lone surrogates are removed. Whitespace runs collapse, the result is trimmed,
 * and over-long input is cut to MAX_STATUS_LENGTH first.
 *
 * Callers must anchor each status with a reset so kept SGR cannot bleed past
 * its own cell.
 */
export function sanitizeDisplay(input: string, allowSgr = true): string {
	// The sequence matchers read forward from the cursor, so the cap has to bound
	// the string itself; a loop bound alone leaves them free to run past it.
	const text = input.length > MAX_STATUS_LENGTH ? input.slice(0, MAX_STATUS_LENGTH) : input;
	let out = "";
	let i = 0;
	const n = text.length;
	while (i < n) {
		const step = consumeEscape(text, i);
		if (step) {
			if (allowSgr) out += step.kept;
			i = step.next;
			continue;
		}
		const c = text[i];
		// ESC and the C1 introducers are consumed above; the rest of C0/DEL/C1 blanks.
		const code = c.charCodeAt(0);
		out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : c;
		i++;
	}
	return out
		.replace(/[\p{Cf}\p{Cs}]/gu, "")
		.replace(/[ \u2028\u2029]+/gu, " ")
		.trim();
}

export function viewFailure(view: string, error: unknown): string {
	const cause = sanitizeDisplay(error instanceof Error ? error.message : String(error), false)
		.replace(/[\p{Cf}\u2028\u2029]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return cause ? `The ${view} view did not open: ${cause}` : `The ${view} view did not open.`;
}

/** Home-relative folder label, following Pi's footer convention ("~/work/app"). */
export function folderLabel(cwd: string, homeDir: string | undefined): string {
	if (homeDir) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedHome = resolvePath(homeDir);
		if (resolvedCwd === resolvedHome) return "~";
		const prefix = resolvedHome.endsWith("/") ? resolvedHome : `${resolvedHome}/`;
		if (resolvedCwd.startsWith(prefix)) return `~/${resolvedCwd.slice(prefix.length)}`;
	}
	return cwd;
}

function resolvePath(p: string): string {
	// Normalize redundant separators and trailing slash without fs access.
	const parts = p.split("/").filter((s) => s.length > 0 && s !== ".");
	return `/${parts.join("/")}`;
}

export interface Line1Parts {
	model: string;
	contextBar?: string;
	tokens?: string;
	cost?: string;
	duration?: string;
	cacheDot?: string;
	cacheRate?: string;
}

/**
 * Compose line 1, shedding the least actionable segments until it fits
 * `width` (measured with the provided visible-width function). Shed order:
 * cache rate, cache dot, duration, token count, then cost; model and context
 * bar are never shed. Callers apply truncateToWidth as a final guard.
 */
export function composeLine1(
	parts: Line1Parts,
	sep: string,
	width: number,
	visibleWidth: (s: string) => number,
): string {
	const shedOrder: (keyof Line1Parts)[] = ["cacheRate", "cacheDot", "duration", "tokens", "cost"];
	const current: Line1Parts = { ...parts };
	for (;;) {
		const cache = [current.cacheDot, current.cacheRate].filter(Boolean).join(" ");
		const segs = [current.model, current.contextBar, current.tokens, current.cost, current.duration, cache].filter(
			(s): s is string => !!s,
		);
		const line = segs.join(sep);
		if (visibleWidth(line) <= width) return line;
		const next = shedOrder.find((k) => current[k] !== undefined);
		if (!next) return line;
		delete current[next];
	}
}

export interface Line2Project {
	folder: string;
	branch?: string;
}

const RESET = "\x1b[0m";

/** Keep the most specific end of a path, without splitting ANSI or wide glyphs. */
function shortenFolder(folder: string, width: number, visibleWidth: (s: string) => number): string {
	const length = visibleWidth(folder);
	if (length <= width) return folder;
	const tailWidth = Math.max(0, width - 1);
	return `…${sliceByColumn(folder, length - tailWidth, tailWidth, true)}`;
}

/** Preserve the path's last component before shortening the branch, then the component itself. */
function fitProject(project: Line2Project, width: number, visibleWidth: (s: string) => number, fg: Fg): string {
	let { folder, branch } = project;
	const branchWidth = branch !== undefined ? visibleWidth(branch) + 3 : 0;
	const lastComponent = folder.slice(folder.lastIndexOf("/") + 1);
	const specificWidth = Math.min(visibleWidth(folder), visibleWidth(lastComponent) + 1);
	folder = shortenFolder(folder, Math.max(1, specificWidth, width - branchWidth), visibleWidth);
	if (branch !== undefined && visibleWidth(folder) + branchWidth > width) {
		const available = width - visibleWidth(folder) - 3;
		branch = available >= 1 ? truncateToWidth(branch, available, "…") : undefined;
		if (branch === undefined) folder = shortenFolder(project.folder, Math.max(1, width), visibleWidth);
	}
	folder = shortenFolder(
		folder,
		Math.max(1, width - (branch !== undefined ? visibleWidth(branch) + 3 : 0)),
		visibleWidth,
	);
	return `${fg("muted", folder)}${RESET}${branch !== undefined ? `${fg("dim", ` (${branch})`)}${RESET}` : ""}`;
}

/** A visible column span inside the composed line. */
export interface LineSpan {
	x: number;
	width: number;
}

export interface Line2Layout {
	line: string;
	/** Span of the hidden-status count cell when statuses were shed. */
	overflow?: LineSpan & { hidden: number };
	/** Spans of the status cells shown, in the order of the statuses given; shed statuses have none. */
	statuses?: LineSpan[];
}

/**
 * Compose line 2 with complete status cells. Project context shortens before
 * statuses drop from the right behind a +N cell; at extreme widths the count
 * outranks the project. The returned spans let a pointer host hit-test the
 * count and each shown status without parsing the rendered text.
 */
export function composeLine2(
	project: Line2Project,
	statuses: string[],
	sep: string,
	width: number,
	visibleWidth: (s: string) => number,
	fg: Fg,
): Line2Layout {
	for (let count = statuses.length; count >= 0; count--) {
		const hidden = statuses.length - count;
		const countCell = hidden ? `${fg("dim", `+${hidden}`)}${RESET}` : undefined;
		const cells = countCell === undefined ? statuses.slice(0, count) : [...statuses.slice(0, count), countCell];
		const tail = cells.join(sep);
		const budget = width - visibleWidth(tail) - (cells.length ? visibleWidth(sep) : 0);
		const label = fitProject(project, budget, visibleWidth, fg);
		const line = [label, ...cells].join(sep);
		if (visibleWidth(line) <= width) {
			const layout = line2Layout(line, countCell, hidden, visibleWidth);
			const sepWidth = visibleWidth(sep);
			let x = visibleWidth(label) + sepWidth;
			layout.statuses = statuses.slice(0, count).map((cell) => {
				const span = { x, width: visibleWidth(cell) };
				x += span.width + sepWidth;
				return span;
			});
			return layout;
		}
		if (count === 0) return minimalLine2(countCell, label, hidden, width, visibleWidth);
	}
	return { line: "" };
}

/** Attach the count span to a composed line. */
function line2Layout(
	line: string,
	countCell: string | undefined,
	hidden: number,
	visibleWidth: (s: string) => number,
): Line2Layout {
	const result: Line2Layout = { line };
	if (countCell !== undefined && line.endsWith(countCell)) {
		const cellWidth = visibleWidth(countCell);
		result.overflow = { x: visibleWidth(line) - cellWidth, width: cellWidth, hidden };
	}
	return result;
}

/** Nothing left to shed: the count alone when it fits, otherwise the shortened project. */
function minimalLine2(
	countCell: string | undefined,
	label: string,
	hidden: number,
	width: number,
	visibleWidth: (s: string) => number,
): Line2Layout {
	if (countCell !== undefined && visibleWidth(countCell) <= width)
		return line2Layout(countCell, countCell, hidden, visibleWidth);
	if (countCell !== undefined) return { line: truncateToWidth(countCell, Math.max(0, width), "") };
	return { line: truncateToWidth(label, Math.max(0, width), "\u2026") };
}
