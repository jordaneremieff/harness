(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const CHUNK = 256;
	interface Chunk {
		start: number;
		count: number;
		el: HTMLElement;
		filled: boolean;
	}
	// Long text as chunks of lines. A chunk holds an estimated height until it nears the view, and
	// then its lines; a chunk that fills above the view moves the scroll by its growth, so the lines
	// in view keep their place.
	api.createProjectLines = (scroller, container) => {
		let chunks: Chunk[] = [],
			render: (index: number) => HTMLElement = () => document.createElement("div"),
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
			chunk.el.replaceChildren(...rows);
			chunk.el.style.removeProperty("height");
			chunk.filled = true;
			const delta = chunk.el.getBoundingClientRect().height - before.height;
			if (above && delta) scroller.scrollTop += delta;
		}
		function swap(chunk: Chunk, at: number, remove: number, elements: HTMLElement[]) {
			const first = chunk.el.children[at] as HTMLElement;
			for (let i = 1; i < remove; i++) chunk.el.children[at + 1]?.remove();
			first.replaceWith(...elements);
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
			return chunk.el.children[index - chunk.start] as HTMLElement;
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
					const chunk = { start, count: Math.min(CHUNK, total - start), el, filled: false };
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
				for (let i = 0; i < chunk.el.children.length; i++) {
					const rect = chunk.el.children[i].getBoundingClientRect();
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
			dispose() {
				observer.disconnect();
				chunks = [];
				container.replaceChildren();
			},
		};
		return lines;
	};
})();
