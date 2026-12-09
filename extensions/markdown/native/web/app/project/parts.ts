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
