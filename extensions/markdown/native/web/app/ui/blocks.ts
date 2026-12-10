(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;

	// The rendered blocks of a document in a column: Read and the Library's preview draw with it.
	// Blocks are patched by key, so an unchanged block keeps its DOM identity and its selection.
	api.createBlockRenderer = (root) => {
		const owner = root.ownerDocument,
			win = owner.defaultView,
			nodes = new Map<string, HTMLElement>(),
			html = new WeakMap<HTMLElement, string>();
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
		function placeBlocks(blocks: ReaderMappedBlock[]) {
			const elements = blocks.map(blockElement),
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
		return {
			place(blocks) {
				placeBlocks(blocks);
				measureWideBlocks();
			},
			clear() {
				nodes.clear();
				root.replaceChildren();
			},
		};
	};
})();
