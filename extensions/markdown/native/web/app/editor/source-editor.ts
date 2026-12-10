(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	type Token = { text: string; kind: string };
	type Change = ReaderRange & { text: string };
	// `lang` names the language of the fenced block open at the start, so a chunk that starts
	// inside a block colours by it.
	type Boundary = { start: number; code: boolean; lang: string };
	type Chunk = {
		start: number;
		end: number;
		code: boolean;
		lang: string;
		tokens: Token[];
		el: HTMLElement;
		marked: boolean;
	};
	type Anchor = { source: number; top: number };
	const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
	const fenceLanguage = (open: RegExpExecArray | null) => (open ? (open[2].trim().split(/\s+/)[0] ?? "") : "");
	const MARKS = ["", "claim", "find", "find-current"];
	// A stretch of text without a blank line splits at line starts, so one key stroke tokenises
	// again a bounded text.
	const CHUNK_LIMIT = 6000;
	const clamp = (n: number, max: number) => Math.max(0, Math.min(max, n));
	function lineEnd(text: string, at: number) {
		const eol = text.indexOf("\n", at);
		return eol < 0 ? text.length : eol;
	}
	function closesFence(open: RegExpExecArray | null, m: RegExpExecArray | null) {
		if (!m || m[2].trim()) return false;
		return !open || (m[1][0] === open[1][0] && m[1].length >= open[1].length);
	}
	// Blank, fence or text: the kind of the line that holds a position. Chunk starts change only when
	// the kind of the changed line changes, or when a line break changes.
	function lineKind(text: string, at: number) {
		const start = text.lastIndexOf("\n", at - 1) + 1,
			line = text.slice(start, lineEnd(text, start));
		if (/^[ \t]*$/.test(line)) return "blank";
		return /^ {0,3}(?:`{3,}|~{3,})/.test(line) ? "fence" : "text";
	}
	const offset = (m: RegExpMatchArray) => m.index ?? 0;
	// A blank line contributes the start of the line after it, when that line has text.
	function afterBlank(text: string, at: number, empty: Set<number>) {
		const next = lineEnd(text, at) + 1;
		return next < text.length && !empty.has(next) ? [next] : [];
	}
	// The start of the line after a closing fence.
	function afterFence(text: string, at: number) {
		const next = lineEnd(text, at) + 1;
		return next < text.length ? [next] : [];
	}
	function nextFence(open: RegExpExecArray | null, m: RegExpExecArray | null) {
		if (!open) return m;
		return closesFence(open, m) ? null : open;
	}
	// The chunks of the highlight layer start at each line that follows a blank line. Each records
	// whether a fenced code block is open there, so a chunk tokenises by itself.
	function boundaries(text: string): Boundary[] {
		const blanks = [...text.matchAll(/^[ \t]*(?=\n|$)/gm)].map(offset),
			fences = [...text.matchAll(/^ {0,3}(?=`{3,}|~{3,})/gm)].map(offset),
			empty = new Set(blanks);
		const points = [
			...blanks.flatMap((at) => afterBlank(text, at, empty)).map((start) => ({ start, fence: false })),
			...fences.flatMap((at) => afterFence(text, at)).map((start) => ({ start, fence: false })),
			...fences.map((start) => ({ start, fence: true })),
		].sort((a, b) => a.start - b.start);
		const out: Boundary[] = [{ start: 0, code: false, lang: "" }];
		let open: RegExpExecArray | null = null,
			cursor = 0;
		// A long stretch between two starts splits at line starts.
		const split = (to: number) => {
			while (to - cursor > CHUNK_LIMIT) {
				const eol = text.indexOf("\n", cursor + CHUNK_LIMIT);
				if (eol < 0 || eol + 1 >= to) break;
				cursor = eol + 1;
				out.push({ start: cursor, code: open !== null, lang: fenceLanguage(open) });
			}
		};
		for (const point of points) {
			split(point.start);
			const line = FENCE.exec(text.slice(point.start, lineEnd(text, point.start)));
			if (point.fence) open = nextFence(open, line);
			else {
				out.push({ start: point.start, code: open !== null, lang: fenceLanguage(open) });
				cursor = point.start;
			}
		}
		split(text.length);
		return out;
	}
	// The fenced code blocks of one chunk, with their fence lines. A chunk that starts inside a
	// block ends it at its closing fence.
	function fenced(chunk: string, code: boolean): [number, number][] {
		const out: [number, number][] = [];
		let open: RegExpExecArray | null = null,
			start = code ? 0 : -1;
		for (let pos = 0; pos < chunk.length; pos = lineEnd(chunk, pos) + 1) {
			const m = FENCE.exec(chunk.slice(pos, lineEnd(chunk, pos)));
			if (start < 0 && m) {
				start = pos;
				open = m;
			} else if (start >= 0 && closesFence(open, m)) {
				// The closing fence and its line break belong to the code.
				out.push([start, Math.min(chunk.length, lineEnd(chunk, pos) + 1)]);
				start = -1;
				open = null;
			}
		}
		if (start >= 0) out.push([start, chunk.length]);
		return out;
	}
	// Kinds are colour classes only. No kind changes weight, style or size, so the coloured layer
	// keeps the glyph advances of the transparent field above it.
	function regroup(text: string, kinds: string[]): Token[] {
		const out: Token[] = [];
		for (let i = 0; i < text.length; ) {
			let j = i + 1;
			while (j < text.length && kinds[j] === kinds[i]) j++;
			out.push({ text: text.slice(i, j), kind: kinds[i] });
			i = j;
		}
		return out;
	}
	function paintLines(text: string, kinds: string[], pattern: RegExp, kind: string, all = false) {
		for (const match of text.matchAll(pattern)) {
			const start = match.index ?? 0;
			for (let i = start; i < start + match[0].length; i++) if (all || kinds[i] === "plain") kinds[i] = kind;
		}
	}
	const TABLE_ROW = /^ {0,3}\|.*\|[ \t]*$/gm;
	// Pipes of a table row are marks; a delimiter row is a mark as a whole.
	function tableKind(char: string, delimiter: boolean, kind: string) {
		if (delimiter || char === "|") return "mark";
		return kind === "plain" ? "table" : kind;
	}
	function paintTables(text: string, kinds: string[]) {
		for (const match of text.matchAll(TABLE_ROW)) {
			const start = match.index ?? 0,
				delimiter = /^[\s|:-]+$/.test(match[0]);
			for (let i = 0; i < match[0].length; i++) kinds[start + i] = tableKind(match[0][i], delimiter, kinds[start + i]);
		}
	}
	// Inline marks of the source model, then the line-level structure: headings, quotes, list
	// markers and table pipes.
	function prose(text: string): Token[] {
		if (!text) return [];
		const kinds: string[] = [];
		for (const token of api.sourceModel.tokens(text)) kinds.push(...Array<string>(token.text.length).fill(token.kind));
		paintLines(text, kinds, /^ {0,3}#{1,6}(?:[ \t].*)?$/gm, "heading");
		paintLines(text, kinds, /^ {0,3}>.*$/gm, "quote");
		paintLines(text, kinds, /^ {0,3}(?:>[ \t]?)+/gm, "marker", true);
		// A link's destination is dim; its text keeps the link colour.
		paintLines(text, kinds, /(?<=\])\([^()\s]*(?:\s+"[^"]*")?\)/g, "url", true);
		paintTables(text, kinds);
		paintLines(text, kinds, /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?=[ \t])/gm, "marker", true);
		return regroup(text, kinds);
	}
	// The code between fences takes the tokens of its labelled or detected language.
	function body(text: string, language: string): Token[] {
		const syntax = api.syntax;
		if (!syntax || text.length > 200_000) return [{ text, kind: "code-block" }];
		return syntax
			.tokens(text, language || syntax.detect(text) || "")
			.map((token) => ({ text: token.text, kind: token.kind ? `code-block syn-${token.kind}` : "code-block" }));
	}
	// The start of a closing fence line at the block end, or the block length.
	function closingStart(block: string, bodyStart: number) {
		const last = block.lastIndexOf("\n", block.length - 2) + 1;
		return last >= bodyStart && FENCE.test(block.slice(last, lineEnd(block, last))) ? last : block.length;
	}
	// The opening fence: its marks dim, its language word distinct.
	function fenceLine(line: string): Token[] {
		const m = /^( {0,3}(?:`{3,}|~{3,})[ \t]*)(\S*)(.*)$/s.exec(line);
		if (!m) return [{ text: line, kind: "fence" }];
		return [
			{ text: m[1], kind: "fence" },
			{ text: m[2], kind: "fence-lang" },
			{ text: m[3], kind: "fence" },
		].filter((token) => token.text);
	}
	// A fence line is a mark; the code between them is coloured by its language. A chunk that
	// starts inside a block has no opening fence and takes the language of the block it continues.
	function code(block: string, continued = ""): Token[] {
		const first = lineEnd(block, 0),
			open = FENCE.exec(block.slice(0, first));
		const bodyStart = open ? Math.min(block.length, first + 1) : 0,
			bodyEnd = closingStart(block, bodyStart),
			language = open ? fenceLanguage(open) : continued;
		const out = [
			...(open ? fenceLine(block.slice(0, bodyStart)) : []),
			...body(block.slice(bodyStart, bodyEnd), language),
			{ text: block.slice(bodyEnd), kind: "fence" },
		];
		return out.filter((token) => token.text);
	}
	// A chunk that starts at the document start takes YAML front matter between --- lines.
	function frontMatter(chunk: string): number {
		if (!chunk.startsWith("---\n")) return 0;
		const close = chunk.search(/\n(?:---|\.\.\.)[ \t]*(?:\n|$)/);
		return close < 0 ? 0 : lineEnd(chunk, close + 1) + (chunk[lineEnd(chunk, close + 1)] === "\n" ? 1 : 0);
	}
	// Front matter: dim --- marks around YAML coloured as Read colours its front matter figure.
	function frontTokens(chunk: string, front: number): Token[] {
		const close = chunk.lastIndexOf("\n", front - 2) + 1;
		return [
			{ text: chunk.slice(0, 4), kind: "fence" },
			...body(chunk.slice(4, close), "yaml"),
			{ text: chunk.slice(close, front), kind: "fence" },
		];
	}
	// Prose and fenced code of one stretch that has no front matter.
	function blocks(chunk: string, inCode: boolean, language: string): Token[] {
		const out: Token[] = [];
		let at = 0;
		for (const [start, end] of fenced(chunk, inCode)) {
			if (start > at) out.push(...prose(chunk.slice(at, start)));
			out.push(...code(chunk.slice(start, end), start === 0 && inCode ? language : ""));
			at = end;
		}
		if (at < chunk.length) out.push(...prose(chunk.slice(at)));
		return out;
	}
	function tokenize(chunk: string, inCode: boolean, atStart = false, language = ""): Token[] {
		const front = atStart && !inCode ? frontMatter(chunk) : 0;
		const out = front
			? [...frontTokens(chunk, front), ...blocks(chunk.slice(front), false, "")]
			: blocks(chunk, inCode, language);
		return out.filter((token) => token.text);
	}
	// A change that keeps the kind of its line, other than a fence line, only moves the chunk starts.
	function layoutAfter(laid: Boundary[], before: string, after: string, edit: Change | null): Boundary[] {
		const moved =
			edit &&
			before &&
			!edit.text.includes("\n") &&
			!before.slice(edit.start, edit.end).includes("\n") &&
			lineKind(before, edit.start) === lineKind(after, edit.start) &&
			// An edit on a fence line can open or close a block: its info text decides.
			lineKind(after, edit.start) !== "fence"
				? edit
				: null;
		if (!moved) return boundaries(after);
		const delta = moved.text.length - (moved.end - moved.start);
		// A start at the changed place stays: the text typed there joins the chunk that starts there.
		return laid.map((b) => (b.start > moved.start ? { ...b, start: b.start + delta } : b));
	}
	type Laid = { start: number; end: number; code: boolean; lang: string };
	// For each new chunk, the index of the earlier chunk it keeps, or -1 when it tokenises again.
	// `region` is the changed range of the old text. A chunk keeps its drawing only when its whole
	// range lies outside that range and its range and fence state are the same after the change.
	function reusePlan(points: Boundary[], before: Laid[], oldText: string, newText: string, region: ReaderRange | null) {
		const ends = points.map((_, i) => (i + 1 < points.length ? points[i + 1].start : newText.length)),
			plan = points.map(() => -1),
			delta = newText.length - oldText.length;
		if (!region) return plan;
		const same = (c: Laid, i: number, shift: number) =>
			points[i].start === c.start + shift &&
			ends[i] === c.end + shift &&
			points[i].code === c.code &&
			points[i].lang === c.lang;
		let first = 0;
		while (
			first < points.length &&
			first < before.length &&
			before[first].end <= region.start &&
			same(before[first], first, 0)
		)
			plan[first] = first++;
		let tail = points.length,
			old = before.length;
		while (tail > first && old > first && before[old - 1].start >= region.end && same(before[old - 1], tail - 1, delta))
			plan[--tail] = --old;
		const middle = before.map((_, i) => i).slice(first, old);
		for (let i = first; i < tail; i++) {
			const at = middle.findIndex(
				(j) =>
					before[j].code === points[i].code &&
					before[j].lang === points[i].lang &&
					oldText.slice(before[j].start, before[j].end) === newText.slice(points[i].start, ends[i]),
			);
			if (at >= 0) plan[i] = middle.splice(at, 1)[0];
		}
		return plan;
	}
	api.sourceLayout = { boundaries, tokenize, layoutAfter, reusePlan };

	api.createSourceEditor = (controller, options = {}) => {
		const owner = globalThis.document,
			win = owner.defaultView;
		const pick = <T extends HTMLElement>(selector: string, provided: T | undefined) =>
			provided ?? (owner.querySelector(selector) as T | null);
		const dom = {
			section: pick<HTMLElement>('[data-role="source-editor"]', options.section),
			input: pick<HTMLTextAreaElement>('[data-role="source-input"]', options.input),
			layer: pick<HTMLElement>('[data-role="source-highlight"]', options.layer),
		};
		if (!dom.section || !dom.input || !dom.layer) throw new Error("The reader page has no Source surface.");
		const { section, input, layer } = dom,
			app = owner.querySelector<HTMLElement>("#app");
		// A field ends with an empty line. The layer closes with one line break of its own.
		const tailLine = owner.createElement("br"),
			// An empty text node marks where the chunks end, so placement can test the order cheaply.
			tailBreak = owner.createTextNode("");
		let shown = false,
			composing = false,
			applying = false,
			disposed = false,
			released = false,
			queued = false,
			pad = 0;
		let map = new api.exact.LineMap(""),
			text = "",
			laidText = "",
			base = "";
		let laid: Boundary[] = [];
		let lines: number[] = [];
		let external: ReaderEdit[] | null = null;
		let marks: Uint8Array | null = null;
		let selected: ReaderSelection | null = null;
		const claims: ReaderRange[] = [],
			found: ReaderRange[] = [];
		let current: ReaderRange | null = null;
		const chunks: Chunk[] = [],
			off: (() => void)[] = [];
		const toDisplay = (position: number) => api.sourceModel.sourceToDisplay(map, position);
		function listen(target: EventTarget, type: string, fn: EventListener) {
			target.addEventListener(type, fn);
			off.push(() => target.removeEventListener(type, fn));
		}
		// Check mode receives no animation frames.
		function later(run: () => void) {
			if (queued) return;
			queued = true;
			const done = () => {
				queued = false;
				if (!disposed) run();
			};
			if (typeof win?.requestAnimationFrame === "function" && !owner.documentElement?.hasAttribute("data-check-mode"))
				win.requestAnimationFrame(done);
			else win?.setTimeout(done, 0);
		}
		function refresh() {
			if (!controller.doc) return;
			map = new api.exact.LineMap(controller.doc.source);
			text = map.display;
			lines = [];
		}
		// The field is the scroller. The layer follows it.
		function follow() {
			if (layer.scrollTop !== input.scrollTop) layer.scrollTop = input.scrollTop;
			if (layer.scrollLeft !== input.scrollLeft) layer.scrollLeft = input.scrollLeft;
		}
		function field() {
			return {
				start: clamp(input.selectionStart ?? 0, text.length),
				end: clamp(input.selectionEnd ?? 0, text.length),
				direction: (input.selectionDirection ?? "none") as "none" | "forward" | "backward",
			};
		}

		// The highlight layer

		function layout(edit: Change | null) {
			laid = layoutAfter(laid, laidText, text, edit);
			return laid;
		}
		function buildMarks() {
			const ranges: [ReaderRange, number][] = [
				...claims.map(
					(range) => [{ start: toDisplay(range.start), end: toDisplay(range.end) }, 1] as [ReaderRange, number],
				),
				...found.map((range) => [range, 2] as [ReaderRange, number]),
			];
			if (current) ranges.push([current, 3]);
			if (!ranges.length) return null;
			const array = new Uint8Array(text.length);
			for (const [range, kind] of ranges)
				array.fill(kind, clamp(range.start, array.length), clamp(range.end, array.length));
			return array;
		}
		function hasMarks(chunk: Chunk) {
			if (!marks) return false;
			for (let i = chunk.start; i < chunk.end && i < marks.length; i++) if (marks[i]) return true;
			return false;
		}
		function markAt(at: number) {
			return marks && at < marks.length ? marks[at] : 0;
		}
		function span(kind: string, mark: number, value: string) {
			const node = owner.createElement("span");
			node.className = mark ? `${kind} ${MARKS[mark]}` : kind;
			node.textContent = value;
			return node;
		}
		// One span for each run of one token kind and one decoration. The spans add no text.
		function draw(chunk: Chunk) {
			const fragment = owner.createDocumentFragment();
			let from = chunk.start;
			for (const token of chunk.tokens) {
				const stop = from + token.text.length;
				for (let at = from; at < stop; ) {
					const kind = markAt(at);
					let end = at + 1;
					while (end < stop && markAt(end) === kind) end++;
					fragment.append(span(token.kind, kind, token.text.slice(at - from, end - from)));
					at = end;
				}
				from = stop;
			}
			chunk.el.replaceChildren(fragment);
			chunk.marked = hasMarks(chunk);
		}
		function reuse(chunk: Chunk, range: Boundary, end: number) {
			chunk.start = range.start;
			chunk.end = end;
			return chunk;
		}
		function create(range: Boundary, end: number): Chunk {
			const chunk: Chunk = {
				start: range.start,
				end,
				code: range.code,
				lang: range.lang,
				tokens: tokenize(text.slice(range.start, end), range.code, range.start === 0, range.lang),
				el: owner.createElement("span"),
				marked: false,
			};
			chunk.el.className = "chunk";
			draw(chunk);
			return chunk;
		}
		// Chunks before the first change keep their place. Chunks after it shift by its length.
		// Only the changed middle is tokenised again.
		function rebuild(edit: Change | null) {
			const region = edit ?? (laidText ? api.exact.diff(laidText, text) : null),
				points = layout(edit),
				before = chunks.splice(0),
				plan = reusePlan(points, before, laidText, text, region),
				kept = new Set<Chunk>(),
				fresh = new Set<Chunk>();
			points.forEach((range, i) => {
				const end = i + 1 < points.length ? points[i + 1].start : text.length;
				if (plan[i] < 0) {
					const chunk = create(range, end);
					fresh.add(chunk);
					chunks.push(chunk);
				} else {
					kept.add(before[plan[i]]);
					chunks.push(reuse(before[plan[i]], range, end));
				}
			});
			drop(before.filter((c) => !kept.has(c)));
			laidText = text;
			marks = buildMarks();
			for (const chunk of chunks) if (!fresh.has(chunk) && (chunk.marked || hasMarks(chunk))) draw(chunk);
			place();
		}
		// The chunks of the changed middle that no text kept leave the layer before placement. A
		// stale chunk left in place would make placement move every chunk after it, and each move
		// styles and lays out that chunk again.
		function drop(unused: Chunk[]) {
			for (const chunk of unused) chunk.el.remove();
		}
		function place() {
			let cursor = layer.firstChild;
			for (const chunk of chunks) {
				if (chunk.el === cursor) cursor = cursor.nextSibling;
				else layer.insertBefore(chunk.el, cursor);
			}
			while (cursor && cursor !== tailLine) {
				const next = cursor.nextSibling;
				cursor.remove();
				cursor = next;
			}
			const last = chunks.at(-1)?.el ?? null;
			if (tailBreak.previousSibling !== last || tailBreak.nextSibling !== tailLine) layer.append(tailBreak, tailLine);
		}
		function repaint() {
			// Through a composition the layer still shows the text of the document before it.
			if (!shown || composing) return;
			marks = buildMarks();
			for (const chunk of chunks) if (chunk.marked || hasMarks(chunk)) draw(chunk);
		}
		function pointAt(position: number) {
			const at = clamp(position, text.length);
			let lo = 0,
				hi = chunks.length - 1,
				chunk: Chunk | undefined;
			while (lo <= hi) {
				const mid = (lo + hi) >> 1;
				if (chunks[mid].start <= at) {
					chunk = chunks[mid];
					lo = mid + 1;
				} else hi = mid - 1;
			}
			return chunk?.el.isConnected ? api.sourceModel.point(chunk.el, at - chunk.start) : null;
		}
		// The client rectangle of a display range, measured on the layer. The layer has the geometry
		// of the field, because the text of the field is transparent.
		function rect(start: number, end: number): DOMRect | null {
			if (!shown) return null;
			const a = pointAt(start),
				b = pointAt(Math.max(start, end));
			if (!a || !b) return null;
			const range = owner.createRange();
			range.setStart(a.node, a.offset);
			range.setEnd(b.node, b.offset);
			return range.getBoundingClientRect();
		}
		function lineStarts() {
			if (lines.length) return lines;
			lines = [0];
			for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines.push(i + 1);
			return lines;
		}
		// The first visible line, by its start offset in the display text.
		function offsetAtY(y: number): number {
			const starts = lineStarts();
			let lo = 0,
				hi = starts.length - 1,
				best = 0;
			while (lo <= hi) {
				const mid = (lo + hi) >> 1,
					r = rect(starts[mid], starts[mid]);
				if (r && r.top <= y) {
					best = mid;
					lo = mid + 1;
				} else hi = mid - 1;
			}
			return starts[best];
		}
		// The first visible line, when the field is scrolled to it.
		// Reveal places a passage at this line, and the first visible line is measured at it, so a
		// switch to Read and back keeps the same passage at the top.
		const READ_MARGIN = 12;
		function readingLine() {
			return input.getBoundingClientRect().top + pad + READ_MARGIN;
		}
		function anchor(before: ReaderLineMap): Anchor | null {
			if (!shown || input.scrollTop <= 0) return null;
			const at = offsetAtY(readingLine()),
				r = rect(at, at);
			return r ? { source: before.toSource(at), top: r.top } : null;
		}

		// The document and the field

		// The selection of the field as exact source offsets, with its text.
		function passage() {
			const { start, end } = field(),
				from = map.toSource(Math.min(start, end)),
				to = map.toSource(Math.max(start, end)),
				backward = input.selectionDirection === "backward";
			if (from === to || !controller.doc) return { from, to, selected: null };
			return {
				from,
				to,
				selected: {
					text: controller.doc.source.slice(from, to),
					start: from,
					end: to,
					anchor: backward ? to : from,
					focus: backward ? from : to,
				},
			};
		}
		function report() {
			if (!shown || !controller.doc || composing) return;
			const { from, to, selected: now } = passage();
			selected = now;
			controller.state({
				hasSelection: !!selected,
				selection: selected ? { text: selected.text, start: from, end: to } : undefined,
			});
			// An open Source holds its selection against agent changes.
			controller.hold(released ? null : { start: from, end: to });
			controller.emit("selection", selected);
		}
		// The document refused an input. The field returns to the exact text of the document.
		function refuse() {
			refresh();
			const { end, direction } = field();
			if (input.value !== text) input.value = text;
			input.setSelectionRange(end, end, direction);
			rebuild(null);
			follow();
		}
		// A composition that saw other edits applies after them, at its moved place.
		function moved(change: Change, pending: ReaderEdit[]): ReaderEdit {
			const doc = controller.doc;
			if (!doc) throw new Error("The document is not open.");
			const [edit] = api.exact.mapEdits([map.toSourceEdit(change)], pending);
			return { start: edit.start, end: edit.end, text: edit.text, expected: doc.source.slice(edit.start, edit.end) };
		}
		function send(edit: ReaderEdit) {
			applying = true;
			try {
				return controller.change([edit]);
			} catch (error) {
				controller.emit("error", error);
				return undefined;
			} finally {
				applying = false;
			}
		}
		function settle(change: Change) {
			refresh();
			if (input.value !== text) {
				sync([]);
				return;
			}
			// No scroll read here: it would force a layout inside the key stroke. A caret that moves
			// the field's scroll fires its own scroll event, and the layer follows then.
			rebuild(change);
		}
		// One input of the field is one exact edit. A composition applies at its end.
		function apply(from: string, value: string, pending: ReaderEdit[] | null) {
			if (!controller.doc || value === from) return false;
			const change = api.exact.diff(from, value);
			const result = send(pending ? moved(change, pending) : map.toSourceEdit(change));
			if (result?.status !== "ok") {
				refuse();
				return false;
			}
			if (pending) sync(pending);
			else settle(change);
			report();
			return true;
		}
		function selectionThrough(before: ReaderLineMap, edits: ReaderEdit[]) {
			const { start, end, direction } = field(),
				a = toDisplay(api.exact.through(before.toSource(start), edits)),
				b = toDisplay(api.exact.through(before.toSource(end), edits));
			const placed: Placed = { start: Math.min(a, b), end: Math.max(a, b), direction };
			return placed;
		}
		// The first visible line stays where it was, through the edits that moved it.
		function keepLine(keep: Anchor, edits: ReaderEdit[]) {
			const line = toDisplay(api.exact.through(keep.source, edits)),
				top = rect(line, line)?.top;
			if (top !== undefined) input.scrollTop += top - keep.top;
		}
		// Another origin changed the document: an agent, history or Replace. The field takes the new
		// text. Its selection and its first visible line move through the same edits.
		type Placed = { start: number; end: number; direction: "none" | "forward" | "backward" };
		function takeNewText(selection: Placed) {
			input.value = text;
			input.setSelectionRange(selection.start, selection.end, selection.direction);
		}
		function sync(edits: ReaderEdit[]) {
			if (!controller.doc) return;
			const before = map,
				keep = anchor(before),
				selection = selectionThrough(before, edits),
				scroll = input.scrollTop;
			refresh();
			if (!shown) return;
			takeNewText(selection);
			rebuild(null);
			input.scrollTop = scroll;
			if (keep) keepLine(keep, edits);
			follow();
			report();
		}
		function begin() {
			composing = true;
			released = false;
			base = input.value;
			external = null;
			if (controller.doc) controller.doc.composing = true;
			controller.state();
		}
		function end() {
			if (!composing) return;
			composing = false;
			if (controller.doc) controller.doc.composing = false;
			apply(base, input.value, external);
			external = null;
			controller.state();
		}
		function install() {
			pad = Number.parseFloat(win?.getComputedStyle(input).paddingTop ?? "") || 0;
			refresh();
			input.value = text;
			input.scrollTop = 0;
			chunks.splice(0);
			laidText = "";
			layer.replaceChildren();
			rebuild(null);
			input.setSelectionRange(0, 0);
		}
		function show(): boolean {
			if (!controller.doc) return false;
			if (shown) return true;
			if (controller.doc.composing) return false;
			released = false;
			external = null;
			shown = true;
			controller.renderPause = 400;
			section.hidden = false;
			if (app) app.dataset.surface = "source";
			install();
			controller.setLock("writing");
			controller.state({ overlay: "source" });
			input.focus({ preventScroll: true });
			follow();
			report();
			return true;
		}
		function hide(): boolean {
			if (!shown) return true;
			if (controller.doc?.composing) return false;
			shown = false;
			controller.renderPause = 0;
			// Read shows the current text: a render that waited for a pause in typing runs now.
			controller.requestRender();
			selected = null;
			if (owner.activeElement === input) input.blur();
			section.hidden = true;
			if (app) delete app.dataset.surface;
			controller.setLock("reading");
			controller.hold(null);
			controller.emit("selection", null);
			controller.state({ overlay: null, hasSelection: false, selection: undefined });
			return true;
		}
		// The scroll that brings a rectangle into view: to the top edge, to the centre, or by need.
		function scrollBy(r: DOMRect, box: DOMRect, options: { centre?: boolean; top?: boolean }): number {
			const upper = box.top + pad + READ_MARGIN,
				lower = box.bottom - pad - READ_MARGIN;
			if (options.top) return r.top - upper;
			if (options.centre) return (r.top + r.bottom) / 2 - (upper + lower) / 2;
			if (r.top < upper) return r.top - upper;
			if (r.bottom > lower) return r.bottom - lower;
			return 0;
		}
		// `keep` scrolls only: a passage freed with Let it stays free until the person's next move.
		function reveal(range: ReaderRange, options: { centre?: boolean; top?: boolean; keep?: boolean } = {}): boolean {
			if (!shown) return false;
			if (!options.keep) released = false;
			const a = clamp(toDisplay(range.start), text.length),
				b = clamp(toDisplay(range.end), text.length);
			input.setSelectionRange(a, b, "none");
			const r = rect(a, b);
			if (r) input.scrollTop += scrollBy(r, input.getBoundingClientRect(), options);
			follow();
			report();
			return true;
		}
		function find(query: string): ReaderSourceMatch[] {
			const out: ReaderSourceMatch[] = [];
			if (!query || !shown || !controller.doc) return out;
			const blocks = controller.blocks;
			let b = 0;
			for (const range of api.find.literal(query)(text)) {
				const sourceStart = map.toSource(range.start),
					sourceEnd = map.toSource(range.end);
				while (blocks[b] && blocks[b].end < sourceStart) b++;
				out.push({ key: blocks[b]?.key ?? "", start: range.start, end: range.end, sourceStart, sourceEnd });
			}
			return out;
		}
		listen(input, "input", (event) => {
			if (composing || (event as InputEvent).isComposing) {
				if (!composing) begin();
				return;
			}
			released = false;
			apply(text, input.value, null);
		});
		listen(input, "compositionstart", () => {
			if (!composing) begin();
		});
		listen(input, "compositionend", () => end());
		listen(input, "beforeinput", (event) => {
			const type = (event as InputEvent).inputType;
			if (type !== "historyUndo" && type !== "historyRedo") return;
			// The page history is the only history of the document. A history step that reaches the
			// field while another field has the focus is not the person's request for this document.
			event.preventDefault();
			if (!composing && owner.activeElement === input) controller[type === "historyUndo" ? "undo" : "redo"]();
		});
		listen(input, "scroll", follow);
		// The passage stays free after "Let it" until the next key, pointer or input of the person.
		function rearm() {
			if (!released) return;
			released = false;
			report();
		}
		// Focus that returns to the field after Let it is not the person's next move.
		for (const type of ["keydown", "pointerdown", "keyup", "pointerup"]) listen(input, type, rearm);
		listen(input, "keydown", () => later(report));
		listen(owner, "selectionchange", () => {
			if (shown && !composing) report();
		});
		off.push(
			controller.on("change", (change) => {
				if (applying) return;
				if (composing) {
					external ??= [];
					external.push(...change.edits.map((edit) => ({ ...edit })));
					return;
				}
				sync(change.edits);
			}),
			controller.on("document", () => {
				if (shown) hide();
			}),
		);
		return {
			get shown() {
				return shown;
			},
			get composing() {
				return composing;
			},
			get scrollTop() {
				return input.scrollTop;
			},
			set scrollTop(value: number) {
				input.scrollTop = value;
				follow();
			},
			text() {
				return text;
			},
			selectAll() {
				if (!shown) return false;
				input.setSelectionRange(0, text.length);
				follow();
				report();
				return true;
			},
			show,
			hide,
			setShown(value: boolean) {
				return value ? show() : hide();
			},
			selection() {
				return shown && !composing && selected ? { ...selected } : null;
			},
			position() {
				if (!shown || composing) return null;
				const { start, end } = field();
				return map.toSource(Math.min(start, end));
			},
			bounds(range: ReaderRange) {
				return rect(toDisplay(range.start), toDisplay(range.end));
			},
			viewTop() {
				return input.getBoundingClientRect().top + pad;
			},
			topOffset() {
				if (!shown) return 0;
				return map.toSource(offsetAtY(readingLine() + 1));
			},
			reveal,
			find,
			markFind(matches, currentMatch) {
				found.splice(0, found.length, ...matches.map((match) => ({ start: match.start, end: match.end })));
				current = currentMatch ? { start: currentMatch.start, end: currentMatch.end } : null;
				later(repaint);
			},
			markClaims(ranges) {
				claims.splice(0, claims.length, ...ranges.map((range) => ({ start: range.start, end: range.end })));
				later(repaint);
			},
			release() {
				if (!shown) return false;
				released = true;
				report();
				return true;
			},
			dispose() {
				if (disposed) return;
				if (shown) hide();
				disposed = true;
				for (const fn of off) fn();
			},
		};
	};
})();
