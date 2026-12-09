(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const CHUNK = 256;
	interface Chunk {
		start: number;
		count: number;
		el: HTMLElement;
		filled: boolean;
		/** The line elements in order; rows under a line, such as comments, sit between them. */
		rows: HTMLElement[];
	}
	// Long text as chunks of lines. A chunk holds an estimated height until it nears the view, and
	// then its lines; a chunk that fills above the view moves the scroll by its growth, so the lines
	// in view keep their place.
	api.createProjectLines = (scroller, container) => {
		let chunks: Chunk[] = [],
			render: (index: number) => HTMLElement = () => document.createElement("div"),
			extras: (index: number) => HTMLElement[] = () => [],
			style: (index: number, row: HTMLElement) => void = () => {},
			count = 0;
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const chunk = chunks.find((c) => c.el === entry.target);
					if (chunk) fill(chunk);
				}
			},
			{ root: scroller, rootMargin: "1200px 0px" },
		);
		function lineHeight() {
			const value = Number.parseFloat(getComputedStyle(container).lineHeight);
			return Number.isFinite(value) && value > 0 ? value : 20;
		}
		const viewTop = () => scroller.getBoundingClientRect().top;
		function fill(chunk: Chunk) {
			if (chunk.filled) return;
			const before = chunk.el.getBoundingClientRect(),
				above = before.bottom <= viewTop() + 1;
			const rows: HTMLElement[] = [];
			for (let i = 0; i < chunk.count; i++) rows.push(render(chunk.start + i));
			styleRows(chunk.start, rows);
			chunk.rows = rows;
			chunk.el.replaceChildren(...rows.flatMap((row, i) => [row, ...extras(chunk.start + i)]));
			chunk.el.style.removeProperty("height");
			chunk.filled = true;
			const delta = chunk.el.getBoundingClientRect().height - before.height;
			if (above && delta) scroller.scrollTop += delta;
		}
		function styleRows(start: number, rows: HTMLElement[]) {
			for (const [i, row] of rows.entries()) style(start + i, row);
		}
		/** The nodes from one line up to the next line: the line and the rows under it. */
		function removeFrom(node: Node | null, stop: Node | null) {
			while (node && node !== stop) {
				const next: Node | null = node.nextSibling;
				node.parentNode?.removeChild(node);
				node = next;
			}
		}
		function swap(chunk: Chunk, at: number, remove: number, elements: HTMLElement[]) {
			const stop = chunk.rows[at + remove] ?? null;
			removeFrom(chunk.rows[at], stop);
			chunk.rows.splice(at, remove, ...elements);
			styleRows(chunk.start + at, elements);
			const nodes = elements.flatMap((row, i) => [row, ...extras(chunk.start + at + i)]);
			if (stop) for (const node of nodes) chunk.el.insertBefore(node, stop);
			else chunk.el.append(...nodes);
		}
		/** Puts the rows under one line in place, moving none that already stand there. */
		function settle(chunk: Chunk, at: number) {
			const row = chunk.rows[at],
				stop = chunk.rows[at + 1] ?? null,
				wanted = extras(chunk.start + at);
			let node = row.nextSibling,
				same = true;
			for (const extra of wanted) {
				same &&= node === extra;
				node = node?.nextSibling ?? null;
			}
			if (same && node === stop) return;
			removeFrom(row.nextSibling, stop);
			for (const extra of wanted) chunk.el.insertBefore(extra, stop);
		}
		function estimate(chunk: Chunk) {
			chunk.el.style.height = `${chunk.count * lineHeight()}px`;
		}
		function chunkOf(index: number) {
			let low = 0,
				high = chunks.length - 1;
			while (low < high) {
				const mid = (low + high + 1) >> 1;
				if (chunks[mid].start <= index) low = mid;
				else high = mid - 1;
			}
			return chunks[low];
		}
		function element(index: number) {
			if (index < 0 || index >= count) return null;
			const chunk = chunkOf(index);
			fill(chunk);
			return chunk.rows[index - chunk.start];
		}
		function firstChunk(top: number) {
			let low = 0,
				high = chunks.length - 1;
			while (low < high) {
				const mid = (low + high) >> 1;
				if (chunks[mid].el.getBoundingClientRect().bottom > top) high = mid;
				else low = mid + 1;
			}
			return chunks[low];
		}
		const lines: ProjectLines = {
			get count() {
				return count;
			},
			set(total, draw) {
				for (const chunk of chunks) observer.unobserve(chunk.el);
				count = total;
				render = draw;
				chunks = [];
				const parts: HTMLElement[] = [];
				for (let start = 0; start < total; start += CHUNK) {
					const el = document.createElement("div");
					el.className = "chunk";
					const chunk = { start, count: Math.min(CHUNK, total - start), el, filled: false, rows: [] };
					chunks.push(chunk);
					parts.push(el);
				}
				container.replaceChildren(...parts);
				for (const chunk of chunks) {
					estimate(chunk);
					observer.observe(chunk.el);
				}
			},
			element,
			firstVisible() {
				if (!count) return null;
				const top = viewTop(),
					chunk = firstChunk(top);
				fill(chunk);
				for (let i = 0; i < chunk.rows.length; i++) {
					const rect = chunk.rows[i].getBoundingClientRect();
					if (rect.bottom > top + 0.5) return { index: chunk.start + i, offset: rect.top - top };
				}
				return { index: chunk.start + chunk.count - 1, offset: 0 };
			},
			reveal(index, mode = "top", offset = 0) {
				const el = element(Math.max(0, Math.min(count - 1, index)));
				if (!el) return;
				const rect = el.getBoundingClientRect(),
					top = viewTop(),
					height = scroller.clientHeight;
				if (mode === "nearest" && rect.top >= top && rect.bottom <= top + height) return;
				const centre = mode === "centre" || mode === "nearest";
				scroller.scrollTop += rect.top - top - (centre ? (height - rect.height) / 2 : offset);
			},
			replace(index, remove, elements) {
				// The rows replaced lie inside one chunk: a disclosure opens and closes in the chunk that holds it.
				const chunk = chunkOf(index),
					grow = elements.length - remove;
				if (chunk.filled) swap(chunk, index - chunk.start, remove, elements);
				chunk.count += grow;
				if (!chunk.filled) estimate(chunk);
				for (const later of chunks) if (later.start > chunk.start) later.start += grow;
				count += grow;
			},
			decorate(next, mark) {
				extras = next;
				style = mark;
			},
			redecorate() {
				lines.restyle();
				for (const chunk of chunks) {
					if (!chunk.filled) continue;
					for (let i = 0; i < chunk.rows.length; i++) settle(chunk, i);
				}
			},
			restyle() {
				for (const chunk of chunks) styleRows(chunk.start, chunk.rows);
			},
			dispose() {
				observer.disconnect();
				chunks = [];
				container.replaceChildren();
			},
		};
		return lines;
	};
})();
