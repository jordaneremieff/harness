(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const FULL_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
	const encoder = new TextEncoder();
	const bytes = (text: string) => encoder.encode(text).length;
	/** Limits that native applies to a batch of comments on code. */
	const MAX_LINES = 500,
		QUOTE = 8192,
		CONTEXT = 8192,
		COMMENTS = 50,
		BATCH = 128 * 1024,
		OVERALL = 64 * 1024;
	const notConnected = "No Pi conversation is connected. Open this folder from Pi to send comments.";
	const tooLong = "Choose fewer lines. A quote is limited to 8 KiB.";

	function short(rev: string) {
		return FULL_ID.test(rev) ? rev.slice(0, 7) : rev;
	}
	/** One spelling of a comparison, whatever order its fields arrived in. */
	function compareKey(compare: ProjectCompare | undefined) {
		if (!compare) return "";
		if (compare.kind === "commit") return `commit ${compare.rev}`;
		if (compare.kind === "range" || compare.kind === "branch") return `${compare.kind} ${compare.base} ${compare.head}`;
		return compare.kind;
	}
	function compareWords(compare: ProjectCompare) {
		switch (compare.kind) {
			case "uncommitted":
				return "Uncommitted";
			case "staged":
				return "Staged";
			case "unstaged":
				return "Unstaged";
			case "commit":
				return `commit ${short(compare.rev)} against its parent`;
			case "range":
				return `${short(compare.base)}..${short(compare.head)}`;
			case "branch":
				return `${short(compare.base)}...${short(compare.head)} from the merge base`;
		}
	}
	function lineWords([start, end]: [number, number]) {
		return start === end ? `line ${start}` : `lines ${start}\u2013${end}`;
	}
	function placeWords(code: ReaderCodeAnchor) {
		if (code.subject === "file" || !code.compare) return "as it is now";
		if (code.side === "both") return `both sides of ${compareWords(code.compare)}`;
		return `${code.side} side of ${compareWords(code.compare)}`;
	}
	function label(code: ReaderCodeAnchor) {
		if (code.side === "both" && code.compare)
			return `${code.path} old ${lineWords(code.oldLines ?? code.lines)} and new ${lineWords(code.lines)} of ${compareWords(code.compare)}`;
		return `${code.path} ${lineWords(code.lines)}, ${placeWords(code)}`;
	}
	function aboutWords(about: ReaderAskAbout) {
		if (about.subject === "file" || !about.compare) return `${about.path}, as it is now`;
		return `The changes to ${about.path} in ${compareWords(about.compare)}`;
	}

	function sideLines(rows: ProjectDiffRow[], side: "old" | "new") {
		const own = side === "old" ? "removed" : "added";
		const out: ProjectLine[] = [];
		for (const row of rows) {
			const number = side === "old" ? row.old : row.new;
			if ((row.kind === "context" || row.kind === own) && number !== undefined) out.push({ number, text: row.text });
		}
		return out;
	}
	/** Up to two lines, the farther one dropped first while their text is over the limit. */
	function context(lines: ProjectLine[]) {
		const texts = lines.map((line) => line.text);
		while (texts.length && bytes(texts.join("\n")) > CONTEXT) texts.shift();
		return texts.join("\n");
	}
	function contextAfter(lines: ProjectLine[]) {
		const texts = lines.map((line) => line.text);
		while (texts.length && bytes(texts.join("\n")) > CONTEXT) texts.pop();
		return texts.join("\n");
	}
	function sideFits(subject: ProjectReviewView["subject"], side: ProjectReviewSide) {
		return subject === "file" ? side === "file" : side !== "file";
	}
	function linesBetween(byNumber: Map<number, ProjectLine>, from: number, to: number) {
		const out: ProjectLine[] = [];
		for (let n = from; n <= to; n++) {
			const line = byNumber.get(n);
			if (line) out.push(line);
		}
		return out;
	}
	function sideProblem(view: ProjectReviewView, side: ProjectLineSide, start: number, end: number) {
		if (!sideFits(view.subject, side) || !view.digests[side]) return "This side has no file to comment on.";
		if (start < 1 || end - start >= MAX_LINES) return `Comment on at most ${MAX_LINES} lines at once.`;
		return "";
	}
	function quoteOf(chosen: ProjectLine[], part?: [number, number]) {
		const whole = chosen.map((line) => line.text).join("\n"),
			narrowed = narrow(whole, part);
		return { quote: narrowed ? whole.slice(narrowed[0], narrowed[1]) : whole, narrowed };
	}
	/** A part inside the text, unless it covers all of it. */
	function narrow(whole: string, part?: [number, number]) {
		if (!part || part[0] < 0 || part[1] > whole.length || part[0] >= part[1]) return undefined;
		return part[0] > 0 || part[1] < whole.length ? part : undefined;
	}
	/**
	 * The lines from first to last on one side. A part, as UTF-16 offsets into their "\n"-joined
	 * text, narrows the quote to a selection inside them.
	 */
	function anchor(
		view: ProjectReviewView,
		side: ProjectLineSide,
		lines: ProjectLine[],
		first: number,
		last: number,
		part?: [number, number],
	): { code: ReaderCodeAnchor } | { problem: string } {
		const start = Math.min(first, last),
			end = Math.max(first, last),
			problem = sideProblem(view, side, start, end);
		if (problem) return { problem };
		const byNumber = new Map(lines.map((line) => [line.number, line]));
		const chosen = linesBetween(byNumber, start, end);
		if (chosen.length !== end - start + 1) return { problem: "These lines are not all shown here." };
		const { quote, narrowed } = quoteOf(chosen, part);
		if (bytes(quote) > QUOTE) return { problem: tooLong };
		const code: ReaderCodeAnchor = {
			subject: view.subject,
			...(view.subject === "compare" && view.compare ? { compare: view.compare } : {}),
			path: view.path,
			...(view.oldPath && side === "old" ? { oldPath: view.oldPath } : {}),
			side,
			digest: view.digests[side] as string,
			lines: [start, end],
			...(narrowed ? { part: narrowed } : {}),
			quote,
			before: context(linesBetween(byNumber, start - 2, start - 1)),
			after: contextAfter(linesBetween(byNumber, end + 1, end + 2)),
		};
		return { code };
	}
	const SIGNS: Record<string, string> = { removed: "-", added: "+", context: " " };
	/** Rows of both sides of a comparison: each side's lines must run without a gap. */
	function sideRun(numbers: number[]): [number, number] | null {
		if (!numbers.length) return null;
		const start = Math.min(...numbers),
			end = Math.max(...numbers);
		return end - start + 1 === new Set(numbers).size ? [start, end] : null;
	}
	/** Selected diff rows that hold removed and added lines: one anchor on both sides, its quote the signed rows. */
	function anchorBoth(
		view: ProjectReviewView,
		rows: ProjectDiffRow[],
		newLines: ProjectLine[],
	): { code: ReaderCodeAnchor } | { problem: string } {
		const digest = view.digests.new,
			oldDigest = view.digests.old;
		if (view.subject !== "compare" || !digest || !oldDigest) return { problem: "This side has no file to comment on." };
		const own = rows.filter((row) => row.kind in SIGNS);
		const fresh = sideRun(own.flatMap((row) => (row.kind !== "removed" && row.new !== undefined ? [row.new] : []))),
			old = sideRun(own.flatMap((row) => (row.kind !== "added" && row.old !== undefined ? [row.old] : [])));
		if (!fresh || !old) return { problem: "These lines are not all shown here." };
		if (fresh[1] - fresh[0] >= MAX_LINES || old[1] - old[0] >= MAX_LINES)
			return { problem: `Comment on at most ${MAX_LINES} lines at once.` };
		const quote = own.map((row) => `${SIGNS[row.kind]}${row.text}`).join("\n");
		if (bytes(quote) > QUOTE) return { problem: tooLong };
		const byNumber = new Map(newLines.map((line) => [line.number, line]));
		return {
			code: {
				subject: "compare",
				...(view.compare ? { compare: view.compare } : {}),
				path: view.path,
				side: "both",
				digest,
				oldDigest,
				lines: fresh,
				oldLines: old,
				quote,
				before: context(linesBetween(byNumber, fresh[0] - 2, fresh[0] - 1)),
				after: contextAfter(linesBetween(byNumber, fresh[1] + 1, fresh[1] + 2)),
			},
		};
	}
	function sameSubject(code: ReaderCodeAnchor, view: ProjectReviewView) {
		if (code.subject !== view.subject || code.path !== view.path) return false;
		return code.subject === "file" || compareKey(code.compare) === compareKey(view.compare);
	}
	function placed(code: ReaderCodeAnchor, view: ProjectReviewView) {
		if (!sameSubject(code, view)) return false;
		if (code.side === "both") return view.digests.new === code.digest && view.digests.old === code.oldDigest;
		return view.digests[code.side] === code.digest;
	}
	/** The lines of each side that an anchor covers. */
	function spans(code: ReaderCodeAnchor): { side: ProjectReviewSide; lines: [number, number] }[] {
		if (code.side !== "both") return [{ side: code.side, lines: code.lines }];
		return [
			{ side: "new", lines: code.lines },
			...(code.oldLines ? [{ side: "old" as const, lines: code.oldLines }] : []),
		];
	}
	/** The side and line that a card under the anchor follows: the new side for both sides. */
	function end(code: ReaderCodeAnchor): { side: ProjectReviewSide; line: number } {
		return { side: code.side === "both" ? "new" : code.side, line: code.lines[1] };
	}
	/** The text that Find this text looks for: a selection inside lines, or the new side's rows of both sides. */
	function findText(code: ReaderCodeAnchor) {
		if (code.side !== "both") return code.quote;
		return code.quote
			.split("\n")
			.filter((row) => !row.startsWith("-"))
			.map((row) => row.slice(1))
			.join("\n");
	}
	function findQuote(lines: ProjectLine[], quote: string, part = false) {
		if (part) return findPart(lines, quote);
		const parts = quote.split("\n"),
			sorted = [...lines].sort((a, b) => a.number - b.number),
			out: number[] = [];
		for (let i = 0; i + parts.length <= sorted.length; i++) {
			let match = true;
			for (let k = 0; k < parts.length && match; k++) {
				const line = sorted[i + k];
				match = line.text === parts[k] && line.number === sorted[i].number + k;
			}
			if (match) out.push(sorted[i].number);
		}
		return out;
	}
	/** The first line of each place where a selection inside lines occurs in the text. */
	function findPart(lines: ProjectLine[], quote: string) {
		const sorted = [...lines].sort((a, b) => a.number - b.number),
			text = sorted.map((line) => line.text).join("\n"),
			out: number[] = [];
		if (!quote) return out;
		for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
			const line = text.slice(0, at).split("\n").length - 1;
			if (out.at(-1) !== sorted[line].number) out.push(sorted[line].number);
		}
		return out;
	}
	function reanchor(code: ReaderCodeAnchor, view: ProjectReviewView, lines: ProjectLine[], start: number) {
		if (code.side === "both") return { problem: "Comments on both sides cannot move. Remove it and comment again." };
		if (code.part) return reanchorPart(code, view, lines, start);
		const result = anchor(view, code.side, lines, start, start + code.lines[1] - code.lines[0]);
		if ("code" in result && result.code.quote !== code.quote) return { problem: "These lines no longer match." };
		return result;
	}
	/** A selection inside lines moves to the occurrence that starts on the chosen line. */
	function reanchorPart(code: ReaderCodeAnchor, view: ProjectReviewView, lines: ProjectLine[], start: number) {
		const sorted = lines.filter((line) => line.number >= start).sort((a, b) => a.number - b.number),
			at = sorted
				.map((line) => line.text)
				.join("\n")
				.indexOf(code.quote);
		if (at < 0 || sorted[0]?.number !== start || at > sorted[0].text.length)
			return { problem: "These lines no longer match." };
		const last = start + code.quote.split("\n").length - 1;
		return anchor(view, code.side as ProjectLineSide, lines, start, last, [at, at + code.quote.length]);
	}
	function counts(codes: ReaderCodeAnchor[]) {
		const out = new Map<string, number>();
		for (const code of codes) out.set(code.path, (out.get(code.path) ?? 0) + 1);
		return out;
	}
	function sendProblem(pending: ProjectPendingComment[], overall: string, live: boolean) {
		if (!live) return notConnected;
		if (!pending.length) return "Add a comment on code to send the review.";
		if (pending.length > COMMENTS) return `Send at most ${COMMENTS} comments at once. Remove some, then send.`;
		const blank = pending.findIndex((item) => !item.text.trim());
		if (blank >= 0) return `Comment ${blank + 1} has no text.`;
		if (bytes(overall) > OVERALL) return "The overall comment is too long. Shorten it, then send.";
		const total = pending.reduce((sum, item) => sum + bytes(item.text) + bytes(item.code.quote), bytes(overall));
		if (total > BATCH) return "The review is too long to send at once. Shorten or remove comments, then send.";
		return "";
	}
	function batchPrompt(thread: ReaderThread, message: ReaderAskMessage, ids: Record<string, string>) {
		const overall = thread.overall && /[^\s\u0085]/u.test(thread.overall) ? { overall: thread.overall } : {};
		return {
			...ids,
			annotations: (thread.comments ?? []).map((item) => ({
				text: item.text,
				code: item.code,
				...(item.authoredRevision === undefined ? {} : { authoredRevision: item.authoredRevision }),
			})),
			...overall,
			...(message.authoredRevision === undefined ? {} : { authoredRevision: message.authoredRevision }),
		};
	}
	/**
	 * The prompt of a message: a batch of comments with its overall comment, a first question with
	 * its lines or its file, or a follow-up that names only its thread.
	 */
	function prompt(thread: ReaderThread, message: ReaderAskMessage, documentKey: string) {
		const ids = { documentKey, requestId: message.requestId, threadId: thread.threadId },
			first = thread.messages[0] === message;
		if (thread.comments && first) return batchPrompt(thread, message, ids);
		if (!first) return { ...ids, text: message.text };
		const subject = thread.code ? { code: thread.code } : thread.about ? { about: thread.about } : {};
		return { ...ids, text: message.text, ...subject };
	}

	api.projectReviewModel = {
		sideLines,
		anchor,
		sameSubject,
		placed,
		findQuote,
		reanchor,
		compareWords,
		lineWords,
		placeWords,
		label,
		counts,
		sendProblem,
		notConnected,
		anchorBoth,
		spans,
		end,
		findText,
		aboutWords,
		prompt,
	};
})();
