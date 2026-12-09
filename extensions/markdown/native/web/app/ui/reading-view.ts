(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;

	// Read: the rendered document in the document column. It maps a selection to exact source
	// offsets for Ask, Copy and Copy with source, finds and marks text, and keeps the passage on
	// screen in place while an agent's change redraws the blocks above it. It never changes the
	// document; Source takes every edit.
	api.createReadingView = (controller, root, options = {}) => {
		const model = api.sourceModel,
			host = controller.host,
			owner = root.ownerDocument,
			source = options.source;
		const win = owner.defaultView;
		if (!win) throw new Error("The reading view requires a document with an attached window.");
		const nodes = new Map<string, HTMLElement>();
		const html = new WeakMap<HTMLElement, string>();
		const off: (() => void)[] = [];
		let disposed = false;
		let anchor: { el: HTMLElement; top: number } | null = null;
		root.dataset.role = "document";

		function listen(target: EventTarget, type: string, fn: EventListener) {
			target.addEventListener(type, fn);
			off.push(() => target.removeEventListener(type, fn));
		}
		function blockFor(el: HTMLElement) {
			return controller.blocks.find((b) => b.key === el.dataset.block);
		}
		// The first block in view keeps its place on screen while the blocks change around it.
		function holdStart() {
			if (anchor) return;
			const top = options.scroll?.getBoundingClientRect().top ?? 0;
			const el = [...root.children].find((n) => n.getBoundingClientRect().bottom > top) as HTMLElement | undefined;
			if (el) anchor = { el, top: el.getBoundingClientRect().top };
		}
		function holdEnd() {
			if (!anchor) return;
			const before = anchor;
			anchor = null;
			if (!before.el.isConnected) return;
			const delta = before.el.getBoundingClientRect().top - before.top;
			if (!delta) return;
			if (options.scroll) options.scroll.scrollTop += delta;
			else win?.scrollBy(0, delta);
		}
		// A table sits in a frame that scrolls sideways when its words cannot fit the column. A code
		// token or other token longer than a typical identifier, such as a URL, may wrap, so one long
		// token does not widen its column, and a cell that holds a sentence keeps a reading width even
		// when the table must scroll.
		// The frame and the marks add no text, so visible-text offsets are unchanged.
		function markTable(table: Element) {
			for (const code of table.querySelectorAll<HTMLElement>("code"))
				code.toggleAttribute("data-wrap", /\S{25}/u.test(code.textContent ?? ""));
			for (const cell of table.querySelectorAll<HTMLElement>("td, th")) {
				const text = cell.textContent ?? "";
				cell.toggleAttribute("data-prose", text.trim().split(/\s+/u).length >= 5);
				cell.toggleAttribute("data-long", /\S{25}/u.test(text));
			}
		}
		function frameTable(el: HTMLElement) {
			const table = el.querySelector(":scope > table");
			if (!table) return;
			const frame = owner.createElement("div");
			frame.className = "table-frame";
			table.before(frame);
			frame.append(table);
			markTable(table);
		}
		function setBody(el: HTMLElement, body: string) {
			if (html.get(el) === body) return;
			api.setRenderedHTML(el, body);
			el.style.removeProperty("--need");
			if (el.dataset.type === "table") frameTable(el);
			if (el.querySelector("figure.code")) api.highlightCode?.(el);
			html.set(el, body);
		}
		function blockElement(block: ReaderMappedBlock) {
			let el = nodes.get(block.key);
			if (!el) {
				el = owner.createElement("div");
				el.dataset.block = block.key;
				el.className = "reader-block";
				nodes.set(block.key, el);
			}
			el.dataset.start = String(block.start);
			el.dataset.end = String(block.end);
			el.dataset.type = block.type;
			setBody(el, block.html ?? "");
			return el;
		}
		// Blocks are patched by key, so an unchanged block keeps its DOM identity and its selection.
		function placeBlocks() {
			const elements = controller.blocks.map(blockElement),
				kept = new Set(elements);
			for (const [key, el] of nodes)
				if (!kept.has(el)) {
					el.remove();
					nodes.delete(key);
				}
			let next: HTMLElement | null = null;
			for (const el of elements.toReversed()) {
				if (el.parentNode !== root || el.nextSibling !== next) root.insertBefore(el, next);
				next = el;
			}
		}
		// The stylesheet widens a code block or table beyond the prose measure when its unwrapped width
		// needs it. Each rendered body is measured once, all blocks in one layout, and the width is kept
		// in root font units, so a text size change keeps it valid.
		function measureWideBlocks() {
			const pending = [
				...root.querySelectorAll<HTMLElement>(':scope > [data-type="code"], :scope > [data-type="table"]'),
			].filter((el) => !el.style.getPropertyValue("--need"));
			if (!pending.length || !win) return;
			root.setAttribute("data-measuring", "");
			const widths = pending.map((el) => el.getBoundingClientRect().width);
			root.removeAttribute("data-measuring");
			const rem = Number.parseFloat(win.getComputedStyle(owner.documentElement).fontSize) || 16;
			pending.forEach((el, i) => {
				if (widths[i] > 0) el.style.setProperty("--need", `${(widths[i] / rem).toFixed(3)}rem`);
			});
		}
		function patch() {
			if (disposed) return;
			holdStart();
			placeBlocks();
			measureWideBlocks();
			holdEnd();
			controller.emit("view", null);
		}
		function sourcePoint(node: Node, offset: number): number | null {
			const el = (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest<HTMLElement>("[data-block]");
			if (!el || !root.contains(el)) return null;
			const at = model.offset(el, node, offset),
				block = blockFor(el);
			if (at === null || !block || !controller.doc) return null;
			return model.map(block, controller.doc.source, el).boundaries[at] ?? null;
		}
		// A selection edge that no block maps, such as the start of a heading or a point between
		// blocks where a triple-click ends, snaps to the nearest block edge inside the selection:
		// a start to the next block's start, an end to the previous block's end.
		function edgeSource(node: Node, offset: number, side: "start" | "end") {
			const mapped = sourcePoint(node, offset);
			if (mapped !== null) return mapped;
			const blocks = [...root.querySelectorAll<HTMLElement>("[data-block]")];
			const probe = owner.createRange();
			const placed = (el: HTMLElement) => {
				probe.selectNodeContents(el);
				return probe.comparePoint(node, offset);
			};
			const el = side === "end" ? blocks.findLast((b) => placed(b) > 0) : blocks.find((b) => placed(b) < 0);
			const block = el && blockFor(el);
			if (!block) return null;
			return side === "end" ? block.end : block.start;
		}
		function selectionEdges(s: Selection, anchor: Node, focus: Node) {
			const range = s.getRangeAt(0),
				anchorFirst = range.startContainer === anchor && range.startOffset === s.anchorOffset;
			return [
				edgeSource(anchor, s.anchorOffset, anchorFirst ? "start" : "end"),
				edgeSource(focus, s.focusOffset, anchorFirst ? "end" : "start"),
			] as const;
		}
		function selection(): ReaderSelection | null {
			// While Source is shown, the selection of its field is the selection of the document.
			if (source?.shown) return source.selection();
			const s = win?.getSelection();
			if (!s?.rangeCount || !s.anchorNode || !s.focusNode || s.isCollapsed) return null;
			const [a, f] = selectionEdges(s, s.anchorNode, s.focusNode);
			if (a === null || f === null || a === f) return null;
			return { text: s.toString(), start: Math.min(a, f), end: Math.max(a, f), anchor: a, focus: f };
		}
		// WebKit can keep painting a removed highlight on screen until its text repaints. Each block
		// that held a removed range is repainted once: a visually neutral filter for one task.
		const painted = new Map<string, Range[]>();
		function rangeBlock(range: Range) {
			const node = range.commonAncestorContainer;
			const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
			return element?.closest<HTMLElement>("[data-block]") ?? null;
		}
		function repaintAfterHighlight(ranges: Range[]) {
			const blocks = new Set<HTMLElement>();
			for (const range of ranges) {
				const element = rangeBlock(range);
				if (element?.isConnected) blocks.add(element);
			}
			for (const block of blocks) block.setAttribute("data-repaint", "");
			if (blocks.size)
				setTimeout(() => {
					for (const block of blocks) block.removeAttribute("data-repaint");
				}, 0);
		}
		const view: ReaderReadingView = {
			selection,
			index() {
				return [...root.children].map((node) => {
					const el = node as HTMLElement,
						block = blockFor(el);
					return {
						key: el.dataset.block ?? "",
						text: model
							.textNodes(el)
							.map((n) => n.data)
							.join(""),
						start: block?.start ?? 0,
						end: block?.end ?? 0,
						ranges: (a: number, b: number) => {
							const x = model.point(el, a),
								y = model.point(el, b),
								range = owner.createRange();
							range.setStart(x.node, x.offset);
							range.setEnd(y.node, y.offset);
							return [range];
						},
					};
				});
			},
			find(query) {
				if (!query) return [];
				const results: { key: string; start: number; end: number; ranges: Range[] }[] = [];
				const matches = api.find.literal(query);
				for (const item of view.index())
					for (const { start, end } of matches(item.text))
						results.push({ key: item.key, start, end, ranges: item.ranges(start, end) });
				return results;
			},
			highlight(name, ranges) {
				const w = win as unknown as {
					CSS: { highlights: Map<string, unknown> };
					Highlight: new (...ranges: Range[]) => unknown;
				};
				const previous = painted.get(name) ?? [];
				if (ranges.length) w.CSS.highlights.set(name, new w.Highlight(...ranges));
				else w.CSS.highlights.delete(name);
				painted.set(name, ranges);
				repaintAfterHighlight(previous);
			},
			dispose() {
				if (disposed) return;
				disposed = true;
				for (const fn of off) fn();
			},
		};
		function eventElement(event: Event) {
			const node = event.target as Node | null;
			return node?.nodeType === 1 ? (node as Element) : node?.parentElement;
		}
		listen(owner, "selectionchange", () => {
			// Source reports the selection of its field.
			if (source?.shown) return;
			const selected = selection();
			controller.emit("selection", selected);
			controller.state({
				hasSelection: !!selected,
				selection: selected ? { text: selected.text, start: selected.start, end: selected.end } : undefined,
			});
		});
		function documentTarget(event: Event) {
			if (event.defaultPrevented) return null;
			const target = eventElement(event);
			return target?.closest("[data-reader-control]") ? null : target;
		}
		function openLink(link: Element) {
			const href = link.getAttribute("href");
			if (!href?.startsWith("reader-action:")) void host.request("command", { name: "openLink", args: { href } });
		}
		// A link opens through the host; a task box is a picture of the source, not a control.
		listen(root, "click", ((event: MouseEvent) => {
			const target = documentTarget(event),
				link = target?.closest("a");
			if (!target || !(link || target.matches("input[type=checkbox]"))) return;
			event.preventDefault();
			if (link) openLink(link);
		}) as EventListener);
		off.push(
			controller.on("document", () => {
				anchor = null;
				nodes.clear();
				root.replaceChildren();
			}),
			controller.on("blocks", patch),
			controller.on("beforeBlocks", holdStart),
			controller.on("beforeChange", holdStart),
			controller.on("change", holdEnd),
		);
		if (controller.doc) patch();
		return view;
	};
})();
