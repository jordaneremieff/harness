(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon } = api.uiDOM;

	/** Coloured text: one span for each syntax kind or changed word, plain text between them. */
	function fillText(target: HTMLElement, segments: ProjectSegment[]) {
		for (const segment of segments) {
			if (!segment.kind && !segment.word) {
				target.append(segment.text);
				continue;
			}
			const span = document.createElement("span");
			span.className = [segment.kind ? `syn-${segment.kind}` : "", segment.word ? "w" : ""].join(" ").trim();
			span.textContent = segment.text;
			target.append(span);
		}
	}
	// The number is generated content of an empty span, so a selection and a copy take the text only.
	// The number cell and the line name the line that a comment starts from.
	api.projectCodeLine = (number, segments) => {
		const text = el("span", { class: "tx" }),
			value = String(number);
		fillText(text, segments);
		return el(
			"div",
			{ class: "ln", "data-comment-row": `file:${value}` },
			el("span", { class: "no", "data-v": value, "data-comment-side": "file", "data-comment-line": value }),
			text,
		);
	};
	api.projectText = fillText;

	/** A DOM range over UTF-16 offsets of the text inside an element. */
	api.projectRange = (root, start, end) => {
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT),
			range = document.createRange();
		let offset = 0,
			started = false;
		for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
			const length = node.data.length;
			if (!started && start <= offset + length) {
				range.setStart(node, start - offset);
				started = true;
			}
			if (started && end <= offset + length) {
				range.setEnd(node, end - offset);
				return range;
			}
			offset += length;
		}
		return null;
	};

	// Copy from long text. Lines far from the view are not drawn, so the copied text comes from the
	// view's own lines between the selection's two ends, a line per row as a copy of drawn rows
	// gives it: the first and last line from the selected column, rows without text left out.
	// Text of the page outside the lines keeps its own copy.
	interface End {
		index: number;
		column: number;
	}
	function column(row: HTMLElement, node: Node, offset: number) {
		const text = row.querySelector(".tx");
		if (!text) return 0;
		if (!text.contains(node))
			return text.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING ? Infinity : 0;
		const range = document.createRange();
		range.setStart(text, 0);
		range.setEnd(node, offset);
		return range.toString().length;
	}
	function end(container: HTMLElement, lines: ProjectLines, node: Node, offset: number): End {
		if (node !== container && !container.contains(node)) {
			const after = container.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING;
			return after ? { index: lines.count, column: 0 } : { index: 0, column: 0 };
		}
		const at = lines.position(node, offset);
		if (!at) return { index: 0, column: 0 };
		return { index: at.index, column: at.row ? column(at.row, node, offset) : 0 };
	}
	function outside(range: Range, container: HTMLElement, before: boolean) {
		const part = document.createRange();
		if (before) {
			if (container.contains(range.startContainer)) return "";
			part.setStart(range.startContainer, range.startOffset);
			part.setEndBefore(container);
		} else {
			if (container.contains(range.endContainer)) return "";
			part.setStartAfter(container);
			part.setEnd(range.endContainer, range.endOffset);
		}
		return part.collapsed ? "" : part.toString().trim();
	}
	function copied(range: Range, container: HTMLElement, lines: ProjectLines, text: (index: number) => string | null) {
		const from = end(container, lines, range.startContainer, range.startOffset),
			to = end(container, lines, range.endContainer, range.endOffset),
			last = Math.min(to.index, lines.count - 1),
			out: string[] = [];
		for (let index = from.index; index <= last; index++) {
			const line = text(index);
			if (line === null) continue;
			const stop = index === to.index ? to.column : line.length;
			out.push(line.slice(index === from.index ? from.column : 0, stop));
		}
		return [outside(range, container, true), out.join("\n"), outside(range, container, false)]
			.filter(Boolean)
			.join("\n");
	}
	const views: { container: HTMLElement; lines: ProjectLines; text: (index: number) => string | null }[] = [];
	api.projectCopy = (container, lines, text) => {
		views.push({ container, lines, text });
	};
	api.projectSelectionText = () => {
		const selection = getSelection();
		if (!selection?.rangeCount || selection.isCollapsed) return null;
		const range = selection.getRangeAt(0),
			view = views.find((v) => range.intersectsNode(v.container) && !v.container.closest("[hidden]"));
		return view ? copied(range, view.container, view.lines, view.text) : null;
	};
	document.addEventListener("copy", (event) => {
		const text = api.projectSelectionText();
		if (text === null || !event.clipboardData) return;
		event.clipboardData.setData("text/plain", text);
		event.preventDefault();
	});

	// The current Find match: a highlight over its text where the platform has highlights, and a
	// marked line in every case.
	let marked: HTMLElement | null = null;
	api.projectFind = (line, match) => {
		marked?.removeAttribute("data-match");
		marked = line;
		const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights,
			HighlightType = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
		registry?.delete("project-find");
		if (!line || !match) return;
		line.dataset.match = "";
		const text = line.querySelector(".tx"),
			range = text && api.projectRange(text, match.start, match.end);
		if (range && registry && HighlightType) registry.set("project-find", new HighlightType(range));
	};

	// Notices take a row of their own above the content, so none covers the text.
	api.createProjectNotices = (container) => {
		const shown = new Map<string, HTMLElement>();
		const notices: ProjectNotices = {
			show(id, text, tone, actions = []) {
				const buttons = actions.map((action) => {
					const b = el("button", { type: "button" }, action.label);
					b.addEventListener("click", action.run);
					return b;
				});
				const close = el("button", { type: "button", class: "btn-i", "aria-label": "Dismiss" }, icon("x"));
				close.addEventListener("click", () => notices.remove(id));
				const row = el(
					"div",
					{ class: "notice", "data-tone": tone, role: "status" },
					icon(tone === "warn" ? "info" : "clock"),
					el("div", { class: "tx" }, text),
					el("div", { class: "acts" }, ...buttons, close),
				);
				shown.get(id)?.remove();
				shown.set(id, row);
				container.append(row);
			},
			remove(id) {
				shown.get(id)?.remove();
				shown.delete(id);
			},
			clear() {
				for (const row of shown.values()) row.remove();
				shown.clear();
			},
		};
		return notices;
	};
})();
