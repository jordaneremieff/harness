(() => {
	const root = globalThis as unknown as { reader: ReaderCoreAPI; projectReview?: unknown };
	const api = root.reader;
	const { element: el, icon, button, get } = api.uiDOM;
	const model = api.projectReviewModel;
	const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
	const pointKey = (side: ProjectLineSide | ProjectReviewSide, line: number) => `${side}:${line}`;

	interface Drag {
		surface: ProjectReviewSurface;
		body: HTMLElement;
		side: ProjectLineSide;
		first: number;
		last: number;
		start: HTMLElement;
		moved: boolean;
	}
	/** Where the open card stands: under a line of a shown view, or above the lines of one. */
	type Home = { surface: ProjectReviewSurface; side?: ProjectLineSide; line?: number };
	/** The marks of one shown view: the kind on each line, the marks that end on a line, the chosen lines. */
	interface MarkIndex {
		rows: Map<string, "pending" | "asked">;
		ends: Map<string, ReaderAskMark[]>;
		picked: Set<string>;
	}
	type SelectedRow = { row: Element; span: [number, number]; text: string };
	/** Lines of one side that a row hides. */
	type HiddenRange = { side: ProjectLineSide; from: number; to: number };

	/** The side and line a code row stands for when it is clicked or selected. */
	function rowPoint(row: Element): ProjectPoint | null {
		const [side, line] = (row.getAttribute("data-comment-row") ?? "").split(":");
		const number = Number(line);
		return side && number > 0 ? { side: side as ProjectLineSide, line: number } : null;
	}
	function lineOn(row: Element, side: ProjectLineSide) {
		if (side === "file") return rowPoint(row)?.line;
		const cell = row.querySelector(`[data-comment-side="${side}"]`);
		const number = Number(cell?.getAttribute("data-comment-line"));
		return number > 0 ? number : undefined;
	}
	/** The side and line of a number cell, or of its row for the one-number column of a narrow diff. */
	function cellPoint(target: Element): { row: Element; point: ProjectPoint } | null {
		const cell = target.closest(".no"),
			row = cell?.closest("[data-comment-row]");
		if (!cell || !row) return null;
		const side = cell.getAttribute("data-comment-side"),
			line = Number(cell.getAttribute("data-comment-line"));
		const point = side && line > 0 ? { side: side as ProjectLineSide, line } : rowPoint(row);
		return point ? { row, point } : null;
	}
	/** UTF-16 offset of a boundary point inside a text element. */
	function offsetIn(text: Element, node: Node, offset: number) {
		const range = document.createRange();
		range.setStart(text, 0);
		range.setEnd(node, offset);
		return range.toString().length;
	}
	/** The selected part of a row's text: [start, end] in UTF-16 units. */
	function rowSpan(row: Element, range: Range): SelectedRow | null {
		const tx = row.querySelector(".tx");
		if (!tx) return null;
		const whole = document.createRange();
		whole.selectNodeContents(tx);
		const text = tx.textContent ?? "";
		const start =
			range.compareBoundaryPoints(Range.START_TO_START, whole) <= 0
				? 0
				: offsetIn(tx, range.startContainer, range.startOffset);
		const end =
			range.compareBoundaryPoints(Range.END_TO_END, whole) >= 0
				? text.length
				: offsetIn(tx, range.endContainer, range.endOffset);
		return { row, span: [Math.min(start, text.length), Math.min(end, text.length)], text };
	}
	function codeOf(owner: ReaderAskMark["owner"]) {
		if ("commentId" in owner) return owner.commentState === "open" ? owner.code : undefined;
		return owner.code;
	}

	// The project page's Ask: lines of files and comparisons as anchors for the shared card. The
	// card stands in its own row under its last line; marks sit in the gutter.
	api.createProjectReview = (ctx, changed) => {
		const { host } = ctx;
		const card = get("#askcard"),
			strip = get("#seltools");
		card.classList.add("code-card");
		const cardRow = el("div", { class: "code-row code-ask-row" });
		const bodies = new Map<ProjectReviewSurface, HTMLElement>(),
			tops = new Map<ProjectReviewSurface, HTMLElement>(),
			found = new WeakMap<object, number[]>(),
			replies = new Map<string, { state: ReaderAskState; detail?: string }>(),
			restored = new WeakSet<ReaderThread>(),
			notices = ctx.notices.map((container) => api.createProjectNotices(container)),
			off: (() => void)[] = [];
		let reviewKey = "",
			live = false,
			drag: Drag | null = null,
			lastRow: { surface: ProjectReviewSurface; row: Element } | null = null,
			composing: EventTarget | null = null,
			home: Home | null = null,
			homeKey = "",
			expandedFrom: number | null = null,
			marks = new Map<ProjectReviewSurface, { key: string; index: MarkIndex }>(),
			counts = new Map<string, number>(),
			staleShown = "",
			started = false,
			noticeCount = 0;

		const store = api.createAskStore<ReaderAskDeliveryVersion>({
			packet: (thread, message, version) => model.prompt(thread, message, version.documentKey),
			saved: (_owner, item) => ({
				text: item.text,
				...(item.code ? { code: clone(item.code) } : {}),
				...(item.authoredRevision === undefined ? {} : { authoredRevision: item.authoredRevision }),
			}),
		});
		const sessions: ReaderAskStore = {
			get shown() {
				return store.shown;
			},
			snapshot: store.snapshot,
			register: store.register,
			delivery: store.delivery,
			packet: store.packet,
			releasePacket: store.releasePacket,
			forget: store.forget,
			// A comment keeps its lines; the digest rule decides where it shows.
			restoreRanges() {},
		};
		const whole = (changes: string, file: string) => () =>
			(core.session.current?.about ?? currentAbout())?.subject === "compare" ? changes : file;
		const words: ReaderAskWords = {
			anchoredTitle: "Ask about these lines",
			get wholeTitle() {
				return whole("Ask about these changes", "Ask about this file")();
			},
			anchoredPlaceholder: "Ask about these lines or ask for a change",
			get wholePlaceholder() {
				return whole("Ask about these changes or ask for a change", "Ask about this file or ask for a change")();
			},
			back: "Back to lines",
			emptyActivity: "Select code and choose Ask.",
			quoteTooLong: "Choose fewer lines. A quote is limited to 8 KiB.",
			commentGone: "This comment is no longer open. Select the lines and ask again.",
			batchNeedsAnchor: "Add a comment on code before you send the batch. The overall comment goes with it.",
			notShown:
				"The reader did not send this because the page has not finished showing the project. Your text is kept. Send it again.",
			hold: "Finish typing first, then send again. Your text is kept.",
			ownerChanged: "The batch was not sent because another project opened. Its comments stay with it.",
			changedWhilePreparing:
				"The batch was not sent because its comments changed while the reader prepared it. Your comments are kept. Send it again.",
			ownerChangedBefore: "Another project opened before the batch was sent.",
			batchHint: "Add a comment on code to send this batch.",
		};
		const version = () =>
			reviewKey && core.session.documentKey === reviewKey ? { documentKey: reviewKey } : undefined;
		const surface: ReaderAskSurface = {
			host,
			store: sessions,
			words,
			notice(text, tone = "info", actions = [], id) {
				const key = `ask-${id ?? ++noticeCount}`;
				for (const area of notices) area.show(key, text, tone, actions);
			},
			removeNotice(id) {
				for (const area of notices) area.remove(`ask-${id}`);
			},
			toast: ctx.toast,
			hostCommand: ctx.hostCommand,
			clearSelection() {
				getSelection()?.removeAllRanges();
				hideStrip();
			},
			revision: () => undefined,
			version() {
				const shown = version();
				if (!shown) throw new Error("No project is ready for this question.");
				return shown;
			},
			currentVersion: version,
			presentation: () => reviewKey,
			reviewKey: () => reviewKey || null,
			compositionTarget: () => composing,
			busy: () => false,
			release: () => !composing,
			anchored: (item) => !!item.code,
			anchorOf: (thread) => ({ quote: thread.quote, code: thread.code }),
			preview: (comment) => (comment.code ? model.label(comment.code) : "Whole file"),
			quote: quoteBlock,
			reveal: (comment) => (comment.code ? showCode(comment.code) : undefined),
			restored() {},
			activityItems: () => [askWholeItem(), askSelectionItem()],
			batchProblem(owner) {
				const loose = owner.comments.findIndex((item) => !item.code);
				if (loose >= 0) return `Comment ${loose + 1} is not on code. Remove it, then ask about its file on its own.`;
				return model.sendProblem(owner.comments as ProjectPendingComment[], owner.overall, live);
			},
			blocked: () => (live ? "" : model.notConnected),
			refreshed: () => syncRestored(),
			position: place,
			paint,
		};
		const core = api.createAsk(surface);
		// The card lives in its row, which stands in the lines only while the card is open.
		cardRow.append(card);

		// The anchor block at the top of a card: where the lines are, then the lines.
		function quoteBlock(thread: ReaderThread) {
			const code = thread.code ?? thread.pendingComment?.code;
			if (code)
				return el(
					"div",
					{ class: "quote code-quote-box" },
					el("span", { class: "code-where" }, model.label(code)),
					el("pre", { class: "code-quote" }, code.quote || " "),
				);
			const about = thread.about;
			return el("div", { class: "quote" }, el("span", {}, about ? model.aboutWords(about) : "About this project"));
		}

		// Views: the file or comparison each part shows, and which of them is in front.
		function shownSurface() {
			const front = ctx.shown();
			return [...bodies.keys()].find((s) => bodies.get(s)?.closest(`[data-for="${front}"]`)) ?? null;
		}
		function viewOf(subject: { subject: string; compare?: ProjectCompare; path: string }) {
			for (const s of bodies.keys()) {
				const view = s.view();
				if (view && model.sameSubject({ ...subject, side: "file", digest: "" } as ReaderCodeAnchor, view))
					return { surface: s, view };
			}
			return null;
		}
		function currentAbout(): ReaderAskAbout | undefined {
			const view = shownSurface()?.view();
			if (!view) return undefined;
			return {
				subject: view.subject,
				...(view.compare ? { compare: view.compare } : {}),
				path: view.path,
				...(view.oldPath ? { oldPath: view.oldPath } : {}),
			};
		}
		/** Opens the file or comparison of an anchor, then brings its lines into view. */
		async function showCode(code: ReaderCodeAnchor) {
			if (!viewOf(code) || viewOf(code)?.surface !== shownSurface()) await ctx.open(code);
			const shown = viewOf(code);
			if (!shown) return;
			const end = model.end(code);
			shown.surface.reveal(
				end.side === "both" ? "new" : end.side,
				model.placed(code, shown.view) ? end.line : null,
				code.lines[0],
			);
		}

		// The open card's place: under the last line of its anchor where that is shown and unchanged,
		// otherwise above the lines of the view that shows its file.
		function cardCodes(): ReaderCodeAnchor[] {
			const items = core.activeComments() ?? [core.cardAnchor()];
			return items.flatMap((item) => (item?.code ? [item.code] : []));
		}
		function lineHome(code: ReaderCodeAnchor): Home | null {
			const shown = viewOf(code);
			if (!shown || !model.placed(code, shown.view)) return null;
			const end = model.end(code);
			return { surface: shown.surface, side: end.side as ProjectLineSide, line: end.line };
		}
		// A batch card stands under the last of its comments that the front view shows, so the lines
		// above it stay where they are.
		function cardHome(): Home | null {
			const session = core.session;
			if (!session.visible || !session.current) return null;
			const codes = cardCodes(),
				front = shownSurface(),
				homes = codes.flatMap((code) => lineHome(code) ?? []);
			const placed = homes.filter((h) => h.surface === front).at(-1) ?? homes.at(-1);
			if (placed) return placed;
			const subject = codes[0] ?? session.current.about,
				surface = (subject && viewOf(subject)?.surface) || front;
			return surface ? { surface } : null;
		}
		function place() {
			const next = cardHome();
			const key = next ? `${[...bodies.keys()].indexOf(next.surface)}:${next.side ?? "top"}:${next.line ?? 0}` : "";
			if (key !== homeKey) moveHome(next, key);
			const id = core.session.visible ? core.session.current?.threadId : "";
			if (id) card.dataset.threadId = id;
			else delete card.dataset.threadId;
			fitExpanded();
		}
		function moveHome(next: Home | null, key: string) {
			home = next;
			homeKey = key;
			if (next?.line) cardRow.dataset.anchorEnd = pointKey(next.side as ProjectLineSide, next.line);
			else delete cardRow.dataset.anchorEnd;
			if (!next) cardRow.remove();
			changed();
			if (next?.line) keepInView(next.surface);
		}
		/** A card that opens wholly below the view scrolls into it; otherwise no line moves. */
		function keepInView(target: ProjectReviewSurface) {
			const scroller = bodies.get(target)?.closest<HTMLElement>(".project-scroll");
			if (!scroller) return;
			const view = scroller.getBoundingClientRect(),
				row = cardRow.getBoundingClientRect();
			if (row.top > view.bottom - 48)
				scroller.scrollTop += row.top - view.bottom + Math.min(row.height, view.height / 2);
		}
		// An expanded discussion takes the height of the pane from its row; Back returns to the lines.
		function fitExpanded() {
			const scroller = cardRow.closest<HTMLElement>(".project-scroll");
			if (!card.hasAttribute("data-expanded") || !scroller) {
				card.style.height = "";
				if (expandedFrom !== null && scroller) scroller.scrollTop = expandedFrom;
				expandedFrom = null;
				return;
			}
			if (expandedFrom === null) expandedFrom = scroller.scrollTop;
			card.style.height = `${Math.max(240, scroller.clientHeight - 24)}px`;
			scroller.scrollTop += cardRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
		}

		// Marks: every placed pending comment, asked question and open sent comment of a shown view.
		function eachLine(code: ReaderCodeAnchor, visit: (key: string) => void) {
			for (const span of model.spans(code))
				for (let line = span.lines[0]; line <= span.lines[1]; line++) visit(pointKey(span.side, line));
		}
		function addMark(index: MarkIndex, mark: ReaderAskMark, code: ReaderCodeAnchor) {
			const end = model.end(code),
				key = pointKey(end.side, end.line);
			index.ends.set(key, [...(index.ends.get(key) ?? []), mark]);
			if (core.isOpen(mark)) return;
			const kind = mark.kind === "comment" ? "pending" : "asked";
			eachLine(code, (at) => {
				if (index.rows.get(at) !== "pending") index.rows.set(at, kind);
			});
		}
		/** The anchors of the open card: its question or comment, or the chosen comments of a batch. */
		function chosenCodes() {
			const items = core.activeComments() ?? (core.session.visible ? [core.cardAnchor()] : []);
			return items.flatMap((item) => (item?.code ? [item.code] : []));
		}
		function indexMarks(view: ProjectReviewView, all: ReaderAskMark[]): MarkIndex {
			const index: MarkIndex = { rows: new Map(), ends: new Map(), picked: new Set() };
			for (const mark of all) {
				const code = codeOf(mark.owner);
				if (code && model.placed(code, view)) addMark(index, mark, code);
			}
			for (const code of chosenCodes()) if (model.placed(code, view)) eachLine(code, (at) => index.picked.add(at));
			return index;
		}
		function paint() {
			syncRestored();
			place();
			const all = core.marks();
			marks = new Map();
			for (const target of bodies.keys()) target.restyle();
			// Counts and comments on changed lines draw again only when they changed.
			const next = model.counts(all.flatMap((mark) => codeOf(mark.owner) ?? [])),
				stale = staleKey(all);
			const same = next.size === counts.size && [...next].every(([path, n]) => counts.get(path) === n);
			counts = next;
			if (same && stale === staleShown) return;
			staleShown = stale;
			// The page's views exist once the review is made; until then nothing is drawn.
			if (started) changed();
		}
		/** The anchors and texts of the marks with the shown views' digests: what counts and outdated comments draw from. */
		function staleKey(all: ReaderAskMark[]) {
			const views = [...bodies.keys()].map((target) => target.view()?.digests ?? null);
			return JSON.stringify([
				views,
				all.map((mark) => [codeOf(mark.owner), "text" in mark.owner ? mark.owner.text : ""]),
			]);
		}
		function dragged(target: ProjectReviewSurface, points: ProjectPoint[]) {
			if (drag?.surface !== target) return false;
			const low = Math.min(drag.first, drag.last),
				high = Math.max(drag.first, drag.last);
			return points.some((p) => p.side === drag?.side && p.line >= low && p.line <= high);
		}
		/** The marks of a view, made again when the view shows other content. */
		function marksOf(target: ProjectReviewSurface) {
			const view = target.view();
			if (!view) return undefined;
			const key = JSON.stringify(view),
				known = marks.get(target);
			if (known?.key === key) return known.index;
			const index = indexMarks(view, core.marks());
			marks.set(target, { key, index });
			return index;
		}
		function style(target: ProjectReviewSurface, points: ProjectPoint[], row: HTMLElement) {
			const index = marksOf(target),
				keys = points.map((p) => pointKey(p.side, p.line));
			row.toggleAttribute("data-comment-pick", dragged(target, points) || keys.some((k) => index?.picked.has(k)));
			const kinds = keys.map((k) => index?.rows.get(k));
			const kind = kinds.includes("pending") ? "pending" : kinds.find(Boolean);
			if (kind) row.dataset.commentMark = kind;
			else delete row.dataset.commentMark;
			row.querySelector(".code-mark")?.remove();
			const end = keys.find((k) => index?.ends.get(k)?.some((m) => !core.isOpen(m)));
			const cell = row.querySelector(".sg") ?? row.querySelector(".no");
			if (end && cell) cell.append(markButton(target, end));
		}
		function markButton(target: ProjectReviewSurface, key: string) {
			const here = marksOf(target)?.ends.get(key) ?? [],
				waiting = here.filter((m) => !core.isOpen(m)),
				pending = waiting.some((m) => m.kind === "comment"),
				label = pending ? "Open comment" : "Open question";
			const b = el(
				"button",
				{
					type: "button",
					class: "code-mark",
					"data-mark-kind": pending ? "pending" : "asked",
					"aria-label": label,
					title: label,
				},
				icon(pending ? "pen" : "spark"),
			);
			if (waiting.length > 1) b.dataset.markCount = String(waiting.length);
			b.addEventListener("pointerdown", (event) => event.stopPropagation());
			b.addEventListener("click", (event) => {
				event.stopPropagation();
				core.pick(marksOf(target)?.ends.get(key) ?? [])?.open();
			});
			return b;
		}
		/**
		 * The mark of a row that hides lines: the comments and questions with a line among them that
		 * are not open, by kind and count. It opens them in turn; their lines then show.
		 */
		function hidden(target: ProjectReviewSurface, ranges: HiddenRange[], row: HTMLElement) {
			row.querySelector(".hidden-mark")?.remove();
			const view = target.view(),
				slot = row.querySelector(".gap-c"),
				found = view ? hiddenMarks(view, ranges) : [];
			if (slot && found.length) slot.append(hiddenButton(found));
		}
		function hiddenMarks(view: ProjectReviewView, ranges: HiddenRange[]) {
			const covers = (span: { side: ProjectReviewSide; lines: [number, number] }) =>
				ranges.some((r) => r.side === span.side && span.lines[0] <= r.to && span.lines[1] >= r.from);
			return core.marks().filter((mark) => {
				const code = codeOf(mark.owner);
				return !!code && model.placed(code, view) && !core.isOpen(mark) && model.spans(code).some(covers);
			});
		}
		function hiddenButton(found: ReaderAskMark[]) {
			const n = found.length,
				comments = found.filter((m) => m.kind === "comment").length,
				plural = (word: string) => (n === 1 ? word : `${word}s`),
				noun = !comments ? plural("question") : comments === n ? plural("comment") : "comments and questions",
				label = `Open the ${noun} on hidden lines`,
				kind = comments ? "pending" : "asked";
			const b = el(
				"button",
				{ type: "button", class: "hidden-mark", "aria-label": `${label}: ${n}`, title: label },
				el("span", { class: "code-mark", "data-mark-kind": kind }, icon(comments ? "pen" : "spark")),
				el("span", {}, `${n} ${noun}`),
			);
			b.addEventListener("click", (event) => {
				event.stopPropagation();
				const mark = core.pick(found),
					code = mark && codeOf(mark.owner);
				mark?.open();
				if (code) void showCode(code);
			});
			return b;
		}
		/** The mark that opens from a line: the marks that cover it, after the open card. */
		function markOn(target: ProjectReviewSurface, points: ProjectPoint[]) {
			const view = target.view();
			if (!view) return null;
			const hits = core.marks().filter((mark) => {
				const code = codeOf(mark.owner);
				return (
					!!code &&
					model.placed(code, view) &&
					model
						.spans(code)
						.some((span) =>
							points.some((p) => p.side === span.side && p.line >= span.lines[0] && p.line <= span.lines[1]),
						)
				);
			});
			return core.pick(hits);
		}

		// Sent comments reloaded from the sheet become threads again, with the reply native replays.
		function restoredMessage(threadId: string, text: string): ReaderAskMessage {
			const reply = replies.get(threadId.toLowerCase());
			return { requestId: threadId, text, state: reply?.state ?? "sent", detail: reply?.detail };
		}
		function questionThread(threadId: string, question: ReaderReviewComment): ReaderThread {
			const code = question.code;
			return {
				threadId,
				...(code ? { code, quote: code.quote } : {}),
				...(question.about ? { about: question.about } : {}),
				draft: "",
				messages: [restoredMessage(threadId, question.text)],
			};
		}
		function batchThread(threadId: string, rows: ReaderReviewComment[]): ReaderThread | null {
			const annotations = rows.filter((row) => row.kind === "annotation").sort((a, b) => a.ordinal - b.ordinal);
			if (!annotations.length || annotations.some((row) => !row.code)) return null;
			const overall = rows.find((row) => row.kind === "overall")?.text;
			return {
				threadId,
				comments: annotations.map((row) => ({ text: row.text, code: row.code, quote: row.code?.quote })),
				...(overall ? { overall } : {}),
				draft: "",
				messages: [restoredMessage(threadId, `Batch of ${annotations.length} comments`)],
			};
		}
		function threadFrom(rows: ReaderReviewComment[]): ReaderThread | null {
			const question = rows.find((row) => row.kind === "question");
			return question ? questionThread(rows[0].threadId, question) : batchThread(rows[0].threadId, rows);
		}
		/** The saved rows of threads that this page does not hold, by thread. */
		function unheld() {
			const local = new Set(core.session.threads.map((t) => t.threadId.toLowerCase())),
				groups = new Map<string, ReaderReviewComment[]>();
			for (const row of core.rows().values()) {
				const id = row.threadId.toLowerCase();
				if (!local.has(id)) groups.set(id, [...(groups.get(id) ?? []), row]);
			}
			return [...groups.values()];
		}
		function syncRestored() {
			const threads = unheld().flatMap((rows) => threadFrom(rows) ?? []);
			for (const thread of threads) {
				restored.add(thread);
				core.session.threads.push(thread);
			}
			if (threads.length) core.refresh();
		}
		function receiveReply(value: unknown) {
			const event = value as ReaderPromptEvent;
			if (!reviewKey || (event.documentKey && event.documentKey !== reviewKey)) return;
			const id = event.threadId.toLowerCase();
			const thread = core.session.threads.find((t) => restored.has(t) && t.threadId.toLowerCase() === id);
			if (!thread && core.session.threads.some((t) => t.threadId.toLowerCase() === id)) return;
			replies.set(id, { state: event.state, detail: event.detail });
			const first = thread?.messages[0];
			if (!first || event.requestId.toLowerCase() !== first.requestId.toLowerCase()) return;
			first.state = event.state;
			first.detail = event.detail;
			core.refresh();
		}

		// Starting a card: the lines of a selection, a line, a drag over numbers, or a whole file.
		const sameLines = (a: ReaderCodeAnchor, b: ReaderCodeAnchor) =>
			JSON.stringify({ ...a, before: "", after: "" }) === JSON.stringify({ ...b, before: "", after: "" });
		/** Opens a card on lines; a draft left on the same lines opens again with its text. */
		function open(code: ReaderCodeAnchor, comment: boolean) {
			hideStrip();
			const draft = core.session.threads.find(
				(t) => !t.messages.length && !t.comments && t.code && sameLines(t.code, code),
			);
			if (!draft)
				return core.start({
					threadId: "",
					code,
					quote: code.quote,
					draft: "",
					messages: [],
					...(comment ? { comment } : {}),
				});
			draft.comment = comment || undefined;
			core.openThread(draft);
		}
		async function startLines(
			target: ProjectReviewSurface,
			side: ProjectLineSide,
			first: number,
			last: number,
			comment: boolean,
		) {
			const view = target.view();
			if (!view) return;
			const result = model.anchor(view, side, await target.sideLines(side), first, last);
			if ("problem" in result) ctx.toast(result.problem);
			else open(result.code, comment);
		}
		function askWhole() {
			const about = currentAbout();
			if (!about) return ctx.toast("Open a file to ask about it.");
			hideStrip();
			core.start({ threadId: "", about, draft: "", messages: [] });
		}
		function rowsIn(body: HTMLElement, range: Range) {
			const rows = [...body.querySelectorAll("[data-comment-row]")]
				.filter((row) => range.intersectsNode(row))
				.flatMap((row) => rowSpan(row, range) ?? []);
			return rows.length > 1 ? rows.filter((r) => r.span[1] > r.span[0]) : rows;
		}
		function selectedRows() {
			const selection = getSelection();
			if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
			const range = selection.getRangeAt(0);
			const found = [...bodies].find(([, body]) => body.contains(range.commonAncestorContainer));
			if (!found) return null;
			const rows = rowsIn(found[1], range);
			return rows.length ? { surface: found[0], rows } : null;
		}
		/** A selection of code as an anchor: its side's lines with the selected part, or both sides' rows. */
		async function selectionAnchor(): Promise<{ code: ReaderCodeAnchor } | { problem: string } | null> {
			const selected = selectedRows();
			const view = selected?.surface.view();
			if (!selected || !view) return null;
			const kinds = selected.rows.map(({ row }) => row.getAttribute("data-kind"));
			if (kinds.includes("removed") && kinds.includes("added"))
				return model.anchorBoth(view, selected.rows.map(diffRow), await selected.surface.sideLines("new"));
			const side: ProjectLineSide = view.subject === "file" ? "file" : kinds.includes("removed") ? "old" : "new";
			return sideAnchor(selected.surface, view, side, selected.rows);
		}
		/** The lines a selection touches on one side, with the selected part of their text. */
		async function sideAnchor(
			target: ProjectReviewSurface,
			view: ProjectReviewView,
			side: ProjectLineSide,
			rows: SelectedRow[],
		) {
			const numbered = rows.flatMap((r) => {
				const line = lineOn(r.row, side);
				return line === undefined ? [] : [{ ...r, line }];
			});
			const last = numbered.at(-1);
			if (!last) return { problem: "Select lines of one side to ask about them." };
			const before = numbered.slice(0, -1).reduce((sum, r) => sum + r.text.length + 1, 0);
			const part: [number, number] = [numbered[0].span[0], before + last.span[1]];
			return model.anchor(view, side, await target.sideLines(side), numbered[0].line, last.line, part);
		}
		function diffRow({ row, text }: SelectedRow): ProjectDiffRow {
			const kind = (row.getAttribute("data-kind") ?? "context") as ProjectDiffRow["kind"];
			return { kind, old: lineOn(row, "old"), new: lineOn(row, "new"), text } as ProjectDiffRow;
		}
		async function fromSelection(comment: boolean) {
			const result = await selectionAnchor();
			if (!result) return false;
			if ("problem" in result) ctx.toast(result.problem);
			else open(result.code, comment);
			return true;
		}
		function askSelection() {
			if (selectedRows()) {
				void fromSelection(false);
				return true;
			}
			const point = lastRow && rowPoint(lastRow.row);
			if (!lastRow?.row.isConnected || !point) {
				ctx.toast("Select code to ask about it.");
				return false;
			}
			void startLines(lastRow.surface, point.side, point.line, point.line, false);
			return true;
		}
		function askWholeItem() {
			const changes = currentAbout()?.subject === "compare";
			const item = button(
				changes ? "Ask about these changes" : "Ask about this file",
				"ask",
				() => {
					get("#activity").hidePopover();
					askWhole();
				},
				{ className: "item" },
			);
			item.disabled = !currentAbout();
			return item;
		}
		function askSelectionItem() {
			const selected = !!selectedRows();
			const item = button(
				"Ask about the selection",
				"quote",
				() => {
					get("#activity").hidePopover();
					void fromSelection(false);
				},
				{ className: "item" },
			);
			item.disabled = !selected;
			return item;
		}

		// Copy with location: the path and lines, then the text in a fence in the file's language.
		function fence(text: string, language: string) {
			const longest = Math.max(2, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
			const marks = "`".repeat(longest + 1);
			return `${marks}${language}\n${text}\n${marks}`;
		}
		async function copyLocation() {
			const result = await selectionAnchor();
			if (!result || "problem" in result) return ctx.toast(result ? result.problem : "Select code to copy it.");
			// Rows of both sides are signed rows of a difference, fenced as the message to the agent fences them.
			const language = result.code.side === "both" ? "diff" : (selectedRows()?.surface.language() ?? "");
			void ctx.hostCommand("copy", { text: `${model.label(result.code)}\n${fence(result.code.quote, language)}` });
			ctx.toast("Copied with location");
		}

		// The selection strip: Ask, Comment and Copy with location over a selection of code.
		function hideStrip() {
			strip.removeAttribute("data-open");
		}
		function stripButton(label: string, glyph: string, run: () => void, name: string, className: string) {
			const b = button(label, glyph, run, { className });
			b.dataset.action = name;
			return b;
		}
		function drawStrip() {
			const selection = getSelection();
			if (!selectedRows() || menu.isOpen() || !selection?.rangeCount) return hideStrip();
			const rect = selection.getRangeAt(0).getBoundingClientRect(),
				box = ctx.app.getBoundingClientRect(),
				top = api.uiDOM.chromeBottom() - box.top;
			if (rect.bottom < api.uiDOM.chromeBottom() || rect.top > box.bottom) return hideStrip();
			const ask = stripButton("Ask", "spark", () => void fromSelection(false), "ask", "ask");
			ask.dataset.tip = "Ask about the selection";
			ask.dataset.key = "cmd+D";
			strip.replaceChildren(
				ask,
				stripButton("Comment", "pen", () => void fromSelection(true), "comment", "comment"),
				el("span", { class: "sep" }),
				stripButton("Copy with location", "copy", () => void copyLocation(), "copy-location", "copy-selection"),
			);
			strip.setAttribute("data-open", "");
			const placed = api.uiLogic.stripPlacement(
				{
					top: rect.top - box.top,
					bottom: rect.bottom - box.top,
					left: rect.left - box.left,
					right: rect.right - box.left,
				},
				{ width: strip.offsetWidth, height: strip.offsetHeight },
				{ width: box.width, height: box.height, top },
			);
			strip.style.left = `${placed.left}px`;
			strip.style.top = `${placed.top}px`;
			strip.dataset.side = placed.side;
		}

		// The context menu of code: the reader's own menu, with the actions of a selection or a line.
		type CodeMenu = ReaderMenuPlace & {
			surface: ProjectReviewSurface | null;
			row: Element | null;
			selection: boolean;
			head: boolean;
		};
		const entry = (id: string, label: string, key = "", enabled = true): ReaderMenuEntry => ({
			id,
			label,
			key,
			enabled,
		});
		const separator: ReaderMenuEntry = { id: "", label: "", key: "", enabled: false, separator: true };
		function inputField(target: Element) {
			const field = target.closest<HTMLInputElement | HTMLTextAreaElement>("textarea, input");
			if (!field || (field instanceof HTMLInputElement && !["text", "search", ""].includes(field.type))) return null;
			return field;
		}
		// WebKit selects the word under a secondary click before the menu event. The menu keeps the
		// code selection from before the click, as the document menu keeps the reader's selection; a
		// click outside it, or without one, stays a click on a line.
		// Undefined until a secondary press: a menu from the keyboard keeps the live selection.
		let kept: Range | null | undefined;
		const keepSelection = (event: MouseEvent) => {
			if (event.button !== 2) return;
			const selection = getSelection();
			const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
			const inCode = !!range && [...bodies.values()].some((body) => body.contains(range.commonAncestorContainer));
			kept = inCode && range ? range.cloneRange() : null;
		};
		document.addEventListener("mousedown", keepSelection, true);
		off.push(() => document.removeEventListener("mousedown", keepSelection, true));
		/** True when a point lies on the kept selection, or on a line that it covers whole. */
		function onKept(range: Range, target: Element, x: number, y: number) {
			const near = (r: DOMRect) =>
				r.width > 0 && x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1;
			if ([...range.getClientRects()].some(near)) return true;
			const row = target.closest("[data-comment-row]");
			return (
				!!row && range.intersectsNode(row) && !row.contains(range.startContainer) && !row.contains(range.endContainer)
			);
		}
		function restoreSelection(target: Element, x: number, y: number) {
			const range = kept,
				selection = getSelection();
			kept = undefined;
			if (!selection || range === undefined) return;
			selection.removeAllRanges();
			if (range && onKept(range, target, x, y)) selection.addRange(range);
		}
		function codeTarget(target: Element) {
			for (const [s, body] of bodies) if (body.contains(target) && !target.closest(".code-row, button")) return s;
			return null;
		}
		function describe(target: Element, x: number, y: number): CodeMenu | null {
			const input = inputField(target);
			const base = { point: { x, y }, input, surface: null, row: null, selection: false, head: false };
			if (input) return base;
			if (target.closest("#changes-head")) return { ...base, head: true, surface: surfaceOf(target) };
			const surface = codeTarget(target);
			if (!surface) return null;
			restoreSelection(target, x, y);
			return { ...base, surface, row: target.closest("[data-comment-row]"), selection: !!selectedRows() };
		}
		function surfaceOf(target: Element) {
			const section = target.closest("[data-for]");
			return [...bodies.keys()].find((s) => section?.contains(bodies.get(s) ?? null)) ?? null;
		}
		function inputItems(c: CodeMenu) {
			const field = c.input as HTMLInputElement | HTMLTextAreaElement;
			const selected = (field.selectionEnd ?? 0) > (field.selectionStart ?? 0),
				editable = !field.readOnly && !field.disabled;
			return [
				entry("cut", "Cut", "cmd+X", selected && editable),
				entry("copy", "Copy", "cmd+C", selected),
				entry("paste", "Paste", "cmd+V", editable),
				separator,
				entry("selectAll", "Select All", "cmd+A"),
			];
		}
		function placeItems(c: CodeMenu) {
			const files = c.surface?.view()?.subject === "file";
			if (!files) return [entry("openFiles", "Open in Files", "option+cmd+O")];
			const path = c.surface?.view()?.path ?? "";
			return ctx.changedPaths().has(path) ? [entry("showChanges", "Show in Changes")] : [];
		}
		function wholeItem(c: CodeMenu) {
			return c.surface?.view()?.subject === "file"
				? entry("askFile", "Ask about This File", "cmd+option+M")
				: entry("askChanges", "Ask about These Changes", "cmd+option+M");
		}
		function markItem(c: CodeMenu) {
			const point = c.row && rowPoint(c.row);
			const mark = c.surface && point ? markOn(c.surface, rowPoints(c.row as Element)) : null;
			if (!mark) return [];
			return [
				entry(
					mark.kind === "comment" ? "openComment" : "openQuestion",
					mark.kind === "comment" ? "Open Comment" : "Open Question",
				),
			];
		}
		function firstItems(c: CodeMenu) {
			if (c.selection) return [entry("ask", "Ask about This", "cmd+D"), entry("comment", "Add Comment")];
			if (!c.row) return [wholeItem(c)];
			return [
				entry("askLine", "Ask about This Line", "cmd+D"),
				entry("commentLine", "Add Comment on This Line"),
				wholeItem(c),
			];
		}
		function items(c: CodeMenu): ReaderMenuEntry[] {
			if (c.input) return inputItems(c);
			if (c.head) return [wholeItem(c), separator, ...placeItems(c)];
			const copy = c.selection
				? [separator, entry("copy", "Copy", "cmd+C"), entry("copyLocation", "Copy with Location", "cmd+option+C")]
				: [];
			const place = placeItems(c);
			return [
				...markItem(c),
				...firstItems(c),
				...copy,
				separator,
				entry("find", c.selection ? "Find Selection" : "Find…", "cmd+F"),
				...(place.length ? [separator, ...place] : []),
			];
		}
		function rowPoints(row: Element): ProjectPoint[] {
			return (["old", "new", "file"] as const).flatMap((side) => {
				const line = lineOn(row, side);
				return line === undefined ? [] : [{ side, line }];
			});
		}
		function replaceInput(field: HTMLInputElement | HTMLTextAreaElement, text: string, inputType: string) {
			field.focus({ preventScroll: true });
			field.setRangeText(text, field.selectionStart ?? 0, field.selectionEnd ?? 0, "end");
			field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType, data: text }));
		}
		async function paste(field: HTMLInputElement | HTMLTextAreaElement) {
			const reply = (await ctx.hostCommand("readClipboard")) as { text?: string } | undefined;
			if (typeof reply?.text === "string") replaceInput(field, reply.text, "insertFromPaste");
		}
		async function runInput(id: string, field: HTMLInputElement | HTMLTextAreaElement) {
			const selected = field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0);
			const actions: Record<string, () => unknown> = {
				selectAll: () => field.select(),
				copy: () => ctx.hostCommand("copy", { text: selected }),
				cut: () => {
					void ctx.hostCommand("copy", { text: selected });
					replaceInput(field, "", "deleteByCut");
				},
				paste: () => paste(field),
			};
			await actions[id]?.();
		}
		function lineAction(c: CodeMenu, comment: boolean) {
			const point = c.row && rowPoint(c.row);
			if (c.surface && point) void startLines(c.surface, point.side, point.line, point.line, comment);
		}
		function openPlace(c: CodeMenu) {
			const view = c.surface?.view();
			if (!view) return;
			const point = c.row && rowPoint(c.row);
			const line = c.row ? (lineOn(c.row, "new") ?? point?.line) : undefined;
			if (view.subject === "file") void ctx.showChanges(view.path);
			else void ctx.showFiles(view.path, line);
		}
		async function run(id: string, c: CodeMenu) {
			if (c.input) return runInput(id, c.input);
			const actions: Record<string, () => unknown> = {
				ask: () => fromSelection(false),
				comment: () => fromSelection(true),
				askLine: () => lineAction(c, false),
				commentLine: () => lineAction(c, true),
				askFile: askWhole,
				askChanges: askWhole,
				openComment: () => c.surface && c.row && markOn(c.surface, rowPoints(c.row))?.open(),
				openQuestion: () => c.surface && c.row && markOn(c.surface, rowPoints(c.row))?.open(),
				copy: () =>
					void ctx.hostCommand("copy", { text: api.projectSelectionText() ?? getSelection()?.toString() ?? "" }),
				copyLocation,
				find: () => ctx.find(c.selection ? (getSelection()?.toString() ?? "") : ""),
				openFiles: () => openPlace(c),
				showChanges: () => openPlace(c),
			};
			await actions[id]?.();
		}
		const menu = api.createMenu<CodeMenu>({
			app: ctx.app,
			scrollers: [...document.querySelectorAll(".project-scroll")],
			describe,
			items,
			run,
			opened: hideStrip,
		});

		// Lines from number cells: a click or a drag starts a comment on them, as the gutter button does.
		function dragOver(event: PointerEvent) {
			if (!drag) return;
			const row = (event.target as Element).closest?.("[data-comment-row]");
			const line = row && drag.body.contains(row) ? lineOn(row, drag.side) : undefined;
			if (line === undefined) return;
			drag.moved ||= row !== drag.start;
			drag.last = line;
			drag.surface.restyle();
		}
		function dragEnd() {
			const state = drag;
			drag = null;
			state?.surface.restyle();
			window.removeEventListener("pointerup", dragEnd);
			window.removeEventListener("pointercancel", dragEnd);
			if (!state) return;
			// A click without a drag takes the row's own side: the new side for an unchanged line.
			const point = state.moved ? null : rowPoint(state.start);
			if (point) void startLines(state.surface, point.side, point.line, point.line, true);
			else void startLines(state.surface, state.side, state.first, state.last, true);
		}
		function pointerDown(target: ProjectReviewSurface, body: HTMLElement, event: PointerEvent) {
			const row = (event.target as Element).closest?.("[data-comment-row]");
			if (row) lastRow = { surface: target, row };
			if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
			const at = event.target instanceof Element ? cellPoint(event.target) : null;
			if (!at) return;
			event.preventDefault();
			const { side, line } = at.point;
			drag = { surface: target, body, side, first: line, last: line, start: at.row as HTMLElement, moved: false };
			target.restyle();
			window.addEventListener("pointerup", dragEnd);
			window.addEventListener("pointercancel", dragEnd);
		}
		function attach(target: ProjectReviewSurface, body: HTMLElement) {
			bodies.set(target, body);
			const add = el(
				"button",
				{
					type: "button",
					class: "code-comment-add",
					title: "Comment on this line",
					"aria-label": "Comment on this line",
				},
				icon("plus"),
			);
			add.addEventListener("pointerdown", (event) => event.stopPropagation());
			add.addEventListener("click", () => {
				const point = rowPoint(add.closest("[data-comment-row]") ?? add);
				if (point) void startLines(target, point.side, point.line, point.line, true);
			});
			body.addEventListener("pointerover", (event) => {
				dragOver(event);
				const row = (event.target as Element).closest?.("[data-comment-row]");
				const cell = row?.querySelector(".sg") ?? row?.querySelector(".no");
				if (cell && add.parentElement !== cell) cell.append(add);
			});
			body.addEventListener("pointerleave", () => add.remove());
			body.addEventListener("pointerdown", (event) => pointerDown(target, body, event));
			body.closest(".project-scroll")?.addEventListener("scroll", () => {
				if (strip.hasAttribute("data-open")) drawStrip();
			});
		}

		// Comments on lines that changed since they were made: their lines and text above the code,
		// with Find this text. A pending comment moves to the match he chooses; others only scroll there.
		function outdatedItem(target: ProjectReviewSurface, mark: ReaderAskMark, code: ReaderCodeAnchor) {
			const owner = mark.owner,
				matches = found.get(owner),
				text = "text" in owner ? owner.text : "";
			const openCard = button("Open", "", () => mark.open(), { className: "batch-secondary" });
			openCard.dataset.action = "open";
			const find = button("Find this text", "", () => void findText(target, owner, code), {
				className: "batch-secondary",
			});
			find.dataset.action = "find";
			return el(
				"div",
				{ class: "code-outdated-item", "data-mark-kind": mark.kind === "comment" ? "pending" : "asked" },
				el(
					"div",
					{ class: "code-outdated-head" },
					el("span", { class: "code-target" }, model.label(code)),
					el("pre", { class: "code-quote" }, code.quote || " "),
				),
				el("p", { class: "review-text" }, text),
				el("div", { class: "ask-actions" }, openCard, find),
				matches ? matchList(matches, (line) => void choose(target, mark, code, line)) : "",
			);
		}
		function matchList(matches: number[], pick: (line: number) => void) {
			if (!matches.length) return el("p", { class: "code-match-none" }, "No exact match in this version.");
			return el(
				"div",
				{ class: "code-matches", role: "group", "aria-label": "Matches" },
				...matches.map((line) => {
					const b = button(`Line ${line}`, "", () => pick(line), { className: "batch-secondary" });
					b.dataset.matchLine = String(line);
					return b;
				}),
			);
		}
		async function findText(target: ProjectReviewSurface, owner: object, code: ReaderCodeAnchor) {
			const side = model.end(code).side as ProjectLineSide;
			found.set(owner, model.findQuote(await target.sideLines(side), model.findText(code), !!code.part));
			changed();
		}
		async function choose(target: ProjectReviewSurface, mark: ReaderAskMark, code: ReaderCodeAnchor, line: number) {
			const view = target.view();
			const side = model.end(code).side as ProjectLineSide;
			const pending = mark.kind === "comment" && core.session.comments.includes(mark.owner as ReaderComment);
			if (!view || !pending) return target.reveal(side, line);
			const result = model.reanchor(code, view, await target.sideLines(side), line);
			if ("problem" in result) return ctx.toast(result.problem);
			(mark.owner as ReaderComment).code = result.code;
			(mark.owner as ReaderComment).quote = result.code.quote;
			found.delete(mark.owner);
			core.changed(core.session);
			core.refresh();
			target.reveal(side, result.code.lines[1]);
		}
		function outdatedSection(target: ProjectReviewSurface) {
			const view = target.view();
			if (!view) return null;
			const items = core.marks().flatMap((mark) => {
				const code = codeOf(mark.owner);
				return code && model.sameSubject(code, view) && !model.placed(code, view)
					? [outdatedItem(target, mark, code)]
					: [];
			});
			if (!items.length) return null;
			return el(
				"section",
				{ class: "code-outdated", "aria-label": "Comments on lines that changed" },
				el(
					"h2",
					{},
					items.length === 1
						? "1 comment is on lines that changed"
						: `${items.length} comments are on lines that changed`,
				),
				...items,
			);
		}
		function placeSection(target: ProjectReviewSurface, slot: HTMLElement) {
			const section = outdatedSection(target),
				shown = slot.querySelector(":scope > .code-outdated");
			if (shown && section) shown.replaceWith(section);
			else if (shown) shown.remove();
			else if (section) slot.prepend(section);
		}
		/** The card above the lines moves only when it changes place, so its field keeps the focus. */
		function placeTop(target: ProjectReviewSurface, slot: HTMLElement) {
			const top = tops.get(target) ?? el("div", { class: "code-asks" });
			tops.set(target, top);
			if (home?.surface !== target || home.line) {
				top.remove();
				return;
			}
			if (cardRow.parentElement !== top) top.append(cardRow);
			if (top.parentElement !== slot) slot.append(top);
		}
		function outdated(target: ProjectReviewSurface, slot: HTMLElement) {
			placeSection(target, slot);
			placeTop(target, slot);
		}
		function under(target: ProjectReviewSurface, side: ProjectLineSide, from: number, to: number) {
			if (home?.surface !== target || home.side !== side || home.line === undefined) return [];
			return home.line >= from && home.line <= to ? [cardRow] : [];
		}

		function onSelection() {
			drawStrip();
		}
		document.addEventListener("selectionchange", onSelection);
		// A new width or page zoom moves the selection; the strip follows it.
		const onResize = () => {
			if (strip.hasAttribute("data-open")) drawStrip();
		};
		window.addEventListener("resize", onResize);
		const startComposing = (event: Event) => {
			composing = event.target;
		};
		const endComposing = () => {
			composing = null;
		};
		document.addEventListener("compositionstart", startComposing, true);
		document.addEventListener("compositionend", endComposing, true);
		off.push(
			host.on("promptState", receiveReply),
			() => document.removeEventListener("selectionchange", onSelection),
			() => window.removeEventListener("resize", onResize),
			() => document.removeEventListener("compositionstart", startComposing, true),
			() => document.removeEventListener("compositionend", endComposing, true),
		);
		const asks = () =>
			core.session.threads
				.filter((t) => !t.comments && t.messages.length)
				.map((t) => ({
					threadId: t.threadId,
					...(t.code ? { code: clone(t.code) } : {}),
					...(t.about ? { about: clone(t.about) } : {}),
					messages: t.messages.map((m) => ({
						text: m.text,
						state: m.state,
						...(m.detail ? { detail: m.detail } : {}),
					})),
				}));
		Object.defineProperty(root, "projectReview", {
			configurable: true,
			value: Object.freeze({
				pending: () => core.session.comments.map((item) => ({ text: item.text, code: clone(item.code) })),
				sent: () => clone([...core.rows().values()].filter((row) => row.code)),
				asks,
				parked: () =>
					(core.session.parked ?? []).map((item) => ({
						text: item.text,
						...(item.comment?.code ? { code: clone(item.comment.code) } : {}),
					})),
			}),
		});
		core.refresh();
		started = true;

		return {
			under,
			hidden,
			style,
			outdated,
			count: (path) => counts.get(path) ?? 0,
			attach,
			askSelection,
			askWhole,
			close: () => core.close(),
			show(info) {
				const key = info.reviewKey,
					switched = key !== reviewKey;
				live = info.capabilities.live === true;
				reviewKey = key;
				if (switched) {
					replies.clear();
					if (core.session.documentKey) core.leave(false);
					core.enter(store.show(key));
				}
				core.showOwner(core.session);
			},
			dispose() {
				core.dispose();
				menu.dispose();
				for (const fn of off) fn();
			},
		};
	};
})();
