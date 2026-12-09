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
		return `${code.side} side of ${compareWords(code.compare)}`;
	}
	function label(code: ReaderCodeAnchor) {
		return `${code.path} ${lineWords(code.lines)}, ${placeWords(code)}`;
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
	function anchor(
		view: ProjectReviewView,
		side: ProjectReviewSide,
		lines: ProjectLine[],
		first: number,
		last: number,
	): { code: ReaderCodeAnchor } | { problem: string } {
		const start = Math.min(first, last),
			end = Math.max(first, last),
			digest = view.digests[side];
		if (!sideFits(view.subject, side) || !digest) return { problem: "This side has no file to comment on." };
		if (start < 1 || end - start >= MAX_LINES) return { problem: `Comment on at most ${MAX_LINES} lines at once.` };
		const byNumber = new Map(lines.map((line) => [line.number, line]));
		const chosen = linesBetween(byNumber, start, end);
		if (chosen.length !== end - start + 1) return { problem: "These lines are not all shown here." };
		const quote = chosen.map((line) => line.text).join("\n");
		if (bytes(quote) > QUOTE) return { problem: "These lines are too long for one comment. Choose fewer lines." };
		const code: ReaderCodeAnchor = {
			subject: view.subject,
			...(view.subject === "compare" && view.compare ? { compare: view.compare } : {}),
			path: view.path,
			side,
			digest,
			lines: [start, end],
			quote,
			before: context(linesBetween(byNumber, start - 2, start - 1)),
			after: contextAfter(linesBetween(byNumber, end + 1, end + 2)),
		};
		return { code };
	}
	function sameSubject(code: ReaderCodeAnchor, view: ProjectReviewView) {
		if (code.subject !== view.subject || code.path !== view.path) return false;
		return code.subject === "file" || compareKey(code.compare) === compareKey(view.compare);
	}
	function placed(code: ReaderCodeAnchor, view: ProjectReviewView) {
		return sameSubject(code, view) && view.digests[code.side] === code.digest;
	}
	function findQuote(lines: ProjectLine[], quote: string) {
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
	function reanchor(code: ReaderCodeAnchor, view: ProjectReviewView, lines: ProjectLine[], start: number) {
		const result = anchor(view, code.side, lines, start, start + code.lines[1] - code.lines[0]);
		if ("code" in result && result.code.quote !== code.quote) return { problem: "These lines no longer match." };
		return result;
	}
	function counts(codes: ReaderCodeAnchor[]) {
		const out = new Map<string, number>();
		for (const code of codes) out.set(code.path, (out.get(code.path) ?? 0) + 1);
		return out;
	}
	function groupWords(code: ReaderCodeAnchor) {
		return code.subject === "file" || !code.compare ? "Files" : compareWords(code.compare);
	}
	/** The pending comments by comparison, Files for files as they are now; each group by path and line. */
	function tray(pending: ProjectPendingComment[]) {
		const groups = new Map<string, ProjectTrayGroup>();
		for (const [index, { code, text }] of pending.entries()) {
			const key = code.subject === "file" ? "" : compareKey(code.compare);
			const group = groups.get(key) ?? { words: groupWords(code), items: [] };
			groups.set(key, group);
			const side = code.subject === "file" ? "" : `${code.side} side`;
			group.items.push({ index, path: code.path, lines: lineWords(code.lines), side, text });
		}
		const order = (a: { index: number; path: string }, b: { index: number; path: string }) =>
			a.path.localeCompare(b.path, "en") ||
			pending[a.index].code.lines[0] - pending[b.index].code.lines[0] ||
			a.index - b.index;
		for (const group of groups.values()) group.items.sort(order);
		return [...groups.values()];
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
	function packet(pending: ProjectPendingComment[], overall: string, documentKey: string, id: string) {
		return {
			requestId: id,
			threadId: id,
			documentKey,
			annotations: pending.map(({ text, code }) => ({ text, code })),
			...(/[^\s\u0085]/u.test(overall) ? { overall } : {}),
		};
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
		tray,
		sendProblem,
		packet,
		notConnected,
	};
})();
