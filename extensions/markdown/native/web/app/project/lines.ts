(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const CHUNK = 256;
	/** Drawn lines farther than this from the view return to an empty chunk of their measured height. */
	const KEEP = 2400;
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
	// in view keep their place. A scroll fills the chunks in view at once, so a jump through a long
	// text shows its lines in the same frame, and empties the chunks far from the view again, so
	// the page holds a band of lines around the view whatever the length. A chunk that holds the
	// selection, the focus or the Find match stays drawn.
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
		// A head that sticks at the top of the scroller covers its first pixels; the scroller's
		// scroll-padding-top says how many, and the lines in view start below it.
		const covered = () => Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
		const viewTop = () => scroller.getBoundingClientRect().top + covered();
		function fillView() {
			if (!chunks.length) return;
			const top = viewTop(),
				bottom = top + scroller.clientHeight;
			for (let i = chunks.indexOf(firstChunk(top)); i >= 0 && i < chunks.length; i++) {
				if (chunks[i].el.getBoundingClientRect().top > bottom) break;
				fill(chunks[i]);
			}
		}
		function far(chunk: Chunk, top: number, bottom: number) {
			const rect = chunk.el.getBoundingClientRect();
			return rect.bottom < top - KEEP || rect.top > bottom + KEEP;
		}
		function held(chunk: Chunk) {
			const selection = getSelection(),
				inside = (node: Node | null | undefined) => !!node && chunk.el.contains(node);
			return (
				inside(selection?.anchorNode) ||
				inside(selection?.focusNode) ||
				inside(document.activeElement) ||
				!!chunk.el.querySelector("[data-match]")
			);
		}
		/** Empties the drawn chunks far from the view; each keeps its measured height, so nothing moves. */
		function releaseFar() {
			const top = viewTop(),
				bottom = top + scroller.clientHeight;
			const gone = chunks.filter((chunk) => chunk.filled && far(chunk, top, bottom) && !held(chunk));
			const heights = gone.map((chunk) => chunk.el.getBoundingClientRect().height);
			gone.forEach((chunk, at) => {
				chunk.el.style.height = `${heights[at]}px`;
				chunk.el.replaceChildren();
				chunk.rows = [];
				chunk.filled = false;
			});
		}
		function onScroll() {
			fillView();
			releaseFar();
		}
		scroller.addEventListener("scroll", onScroll, { passive: true });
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
		function makeChunk(start: number, size: number): Chunk {
			const el = document.createElement("div");
			el.className = "chunk";
			return { start, count: size, el, filled: false, rows: [] };
		}
		/** Chunks of lines that render as they near the view. */
		function emptyChunks(start: number, total: number) {
			const out: Chunk[] = [];
			for (let at = 0; at < total; at += CHUNK) {
				const chunk = makeChunk(start + at, Math.min(CHUNK, total - at));
				estimate(chunk);
				out.push(chunk);
			}
			return out;
		}
		/** A drawn chunk of lines, each with the rows under it, marked for its place from `start`. */
		function filledChunk(start: number, rows: HTMLElement[], reuse?: HTMLElement): Chunk {
			const chunk = reuse
				? { start, count: rows.length, el: reuse, filled: true, rows }
				: makeChunk(start, rows.length);
			chunk.rows = rows;
			chunk.filled = true;
			styleRows(start, rows);
			chunk.el.replaceChildren(...rows.flatMap((row, i) => [row, ...extras(start + i)]));
			chunk.el.style.removeProperty("height");
			return chunk;
		}
		/**
		 * The parts of a replaced range of chunks, in order: the lines kept before and after it as
		 * they were, drawn elements or a count still to draw, and the new lines between them. A few
		 * new lines draw at once; many draw as they near the view.
		 */
		function pieces(a: Chunk, b: Chunk, index: number, remove: number, add: number) {
			const out: (HTMLElement[] | number)[] = [],
				headCount = index - a.start,
				tailCount = Math.max(0, b.start + b.count - (index + remove));
			const kept = (chunk: Chunk, from: number, size: number) =>
				chunk.filled ? chunk.rows.slice(from, from + size) : size;
			if (headCount) out.push(kept(a, 0, headCount));
			if (add > CHUNK) out.push(add);
			else if (add) out.push(Array.from({ length: add }, (_, i) => render(index + i)));
			if (tailCount) out.push(kept(b, b.count - tailCount, tailCount));
			return out;
		}
		/** Chunks for the parts from the first chunk's start: drawn neighbours join, counts become estimates. */
		function assemble(parts: (HTMLElement[] | number)[], a: Chunk) {
			const made: Chunk[] = [];
			let start = a.start,
				reuse: HTMLElement | undefined = a.el;
			for (let i = 0; i < parts.length; i++) {
				let part = parts[i];
				if (typeof part === "number") {
					made.push(...emptyChunks(start, part));
					start += part;
					continue;
				}
				while (Array.isArray(parts[i + 1])) part = part.concat(parts[++i] as HTMLElement[]);
				made.push(filledChunk(start, part, reuse));
				reuse = undefined;
				start += part.length;
			}
			return made;
		}
		/** Puts new chunks in the place of chunks `first` to `last` and moves the later ones by `grow` lines. */
		function swap(first: number, last: number, made: Chunk[], grow: number) {
			const gone = chunks.splice(first, last - first + 1, ...made),
				later = chunks.slice(first + made.length);
			count += grow;
			for (const chunk of later) chunk.start += grow;
			mount(gone, made, later[0]?.el ?? null);
		}
		/** Replaces the elements of the chunks gone with those of the chunks made, before `anchor`. */
		function mount(gone: Chunk[], made: Chunk[], anchor: HTMLElement | null) {
			const kept = new Set(made.map((chunk) => chunk.el));
			for (const chunk of gone) observer.unobserve(chunk.el);
			for (const chunk of gone.filter((old) => !kept.has(old.el))) chunk.el.remove();
			for (const chunk of made) container.insertBefore(chunk.el, anchor);
			for (const chunk of made) observer.observe(chunk.el);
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
		/** The line element of a chunk that holds a node. */
		function rowOf(chunk: Chunk, node: Node) {
			let row = node;
			while (row.parentNode !== chunk.el) row = row.parentNode as Node;
			return row as HTMLElement;
		}
		/**
		 * The line of a child of a drawn chunk: the line itself, or for a row under a line, such as
		 * a comment, the line after it with no column, so a selection there starts or ends between lines.
		 */
		function lineAt(chunk: Chunk, child: HTMLElement) {
			const own = chunk.rows.indexOf(child);
			if (own >= 0) return { index: own, row: child as HTMLElement | null };
			let index = 0;
			for (let node = child.previousSibling; node; node = node.previousSibling) {
				const at = chunk.rows.indexOf(node as HTMLElement);
				if (at >= 0) {
					index = at + 1;
					break;
				}
			}
			return { index, row: null };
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
				chunks = emptyChunks(0, total);
				container.replaceChildren(...chunks.map((chunk) => chunk.el));
				for (const chunk of chunks) observer.observe(chunk.el);
			},
			element,
			position(node, offset) {
				if (node === container) return { index: chunks[offset]?.start ?? count, row: null };
				const chunk = chunks.find((c) => c.el === node || c.el.contains(node));
				if (!chunk) return null;
				if (node === chunk.el) return { index: chunk.start + (chunk.filled ? offset : 0), row: null };
				const at = lineAt(chunk, rowOf(chunk, node));
				return { index: chunk.start + at.index, row: at.row };
			},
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
					height = scroller.clientHeight - covered();
				if (mode === "nearest" && rect.top >= top && rect.bottom <= top + height) return;
				const centre = mode === "centre" || mode === "nearest";
				scroller.scrollTop += rect.top - top - (centre ? (height - rect.height) / 2 : offset);
			},
			splice(index, remove, add) {
				if (!chunks.length) return lines.set(add, render);
				const first = chunks.indexOf(chunkOf(Math.min(index, count - 1))),
					last = chunks.indexOf(chunkOf(Math.min(Math.max(index, index + remove - 1), count - 1)));
				swap(
					first,
					last,
					assemble(pieces(chunks[first], chunks[last], index, remove, add), chunks[first]),
					add - remove,
				);
			},
			visit(update) {
				for (const chunk of chunks) {
					if (!chunk.filled) continue;
					for (let i = 0; i < chunk.rows.length; i++) update(chunk.start + i, chunk.rows[i]);
				}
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
				scroller.removeEventListener("scroll", onScroll);
				chunks = [];
				container.replaceChildren();
			},
		};
		return lines;
	};
})();
