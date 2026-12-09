(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const OVERSCAN = 12;
	// A list that keeps only the rows in view in the page, so a tree of 50,000 entries scrolls and
	// moves as fast as a short one. A row is as tall as its content: each painted row is measured,
	// and a row not yet painted counts as one line.
	api.createProjectList = (scroller, draw) => {
		const space = document.createElement("div");
		space.className = "vlist-space";
		scroller.append(space);
		let count = 0,
			line = 28,
			heights: number[] = [],
			tops = [0],
			stale = false,
			frame = 0,
			framed = false;
		const heightOf = (index: number) => heights[index] || line;
		/** The top of every row, from the measured heights and the one-line height for the rest. */
		function layout() {
			if (!stale) return;
			tops = new Array(count + 1);
			tops[0] = 0;
			for (let i = 0; i < count; i++) tops[i + 1] = tops[i] + heightOf(i);
			stale = false;
		}
		/** The row at a distance from the top. */
		function indexAt(y: number) {
			layout();
			let low = 0,
				high = Math.max(0, count - 1);
			while (low < high) {
				const middle = (low + high + 1) >> 1;
				if (tops[middle] <= y) low = middle;
				else high = middle - 1;
			}
			return low;
		}
		function render() {
			layout();
			space.style.height = `${tops[count]}px`;
			const first = Math.max(0, indexAt(scroller.scrollTop) - OVERSCAN),
				last = Math.min(count, indexAt(scroller.scrollTop + scroller.clientHeight) + 1 + OVERSCAN);
			const rows: HTMLElement[] = [];
			for (let i = first; i < last; i++) {
				const row = draw(i);
				row.style.top = `${tops[i]}px`;
				rows.push(row);
			}
			space.replaceChildren(...rows);
			return { first, rows };
		}
		/** Records the height of each painted row; true when one differs from what the layout held. */
		function measure(first: number, rows: HTMLElement[]) {
			let changed = false,
				shortest = Number.POSITIVE_INFINITY;
			rows.forEach((row, at) => {
				const height = row.getBoundingClientRect().height;
				if (height <= 0) return;
				shortest = Math.min(shortest, height);
				if (Math.abs(height - heightOf(first + at)) > 0.5) changed = true;
				heights[first + at] = height;
			});
			// The one-line height follows the text size, which a page zoom changes.
			if (shortest < Number.POSITIVE_INFINITY && Math.abs(shortest - line) > 0.5) {
				line = shortest;
				changed = true;
			}
			stale ||= changed;
			return changed;
		}
		/** Paints the rows in view; a row whose height changed moves those below it, and the row at the top keeps its place. */
		function paint() {
			frame = 0;
			for (let pass = 0; pass < 4; pass++) {
				const anchor = indexAt(scroller.scrollTop),
					offset = scroller.scrollTop - tops[anchor];
				const { first, rows } = render();
				if (!measure(first, rows)) return;
				layout();
				if (scroller.scrollTop > 0) scroller.scrollTop = tops[anchor] + offset;
			}
			render();
		}
		// Check mode runs in windows that receive no animation frames.
		const schedule = () => {
			if (frame) return;
			framed = !document.documentElement.hasAttribute("data-check-mode");
			frame = framed ? requestAnimationFrame(paint) : window.setTimeout(paint, 0);
		};
		/** A new width wraps names anew: every row is measured again. */
		const resized = () => {
			heights = [];
			stale = true;
			schedule();
		};
		scroller.addEventListener("scroll", schedule, { passive: true });
		const resize = new ResizeObserver(resized);
		resize.observe(scroller);
		const list: ProjectList = {
			set(total) {
				count = total;
				heights = [];
				stale = true;
				paint();
			},
			redraw: paint,
			reveal(index) {
				for (let pass = 0; pass < 2; pass++) {
					layout();
					const top = tops[index] ?? 0,
						bottom = tops[index + 1] ?? top;
					if (top < scroller.scrollTop) scroller.scrollTop = top;
					else if (bottom > scroller.scrollTop + scroller.clientHeight)
						scroller.scrollTop = Math.min(top, bottom - scroller.clientHeight);
					paint();
				}
			},
			page() {
				return Math.max(1, Math.floor(scroller.clientHeight / line) - 1);
			},
			dispose() {
				if (frame && framed) cancelAnimationFrame(frame);
				else if (frame) clearTimeout(frame);
				scroller.removeEventListener("scroll", schedule);
				resize.disconnect();
				space.remove();
			},
		};
		return list;
	};

	// The folder tree of a panel. Files and Changes both use it; each adds the cells of its rows.
	api.createProjectTree = (options) => {
		const { element: el, icon } = api.uiDOM;
		const { box, filter, model, view } = options;
		box.setAttribute("role", "tree");
		let tree: ProjectTree | null = null,
			rows: ProjectTreeRow[] = [],
			active = 0;

		function drawRow(index: number) {
			const row = rows[index],
				node = (tree as ProjectTree).nodes[row.node];
			const item = el(
				"div",
				{
					class: "tree-row",
					role: "treeitem",
					id: `${options.id}-${index}`,
					"aria-level": String(row.depth + 1),
					"aria-selected": String(node.kind !== "dir" && node.path === options.selected()),
					"data-kind": node.kind,
					"data-row": String(index),
				},
				el("span", { class: "twisty", "aria-hidden": "true" }, node.kind === "dir" ? icon("chev") : ""),
				...options.cells(node, row),
			);
			item.title = options.title?.(node, row) ?? node.path;
			item.style.setProperty("--depth", String(row.depth));
			if (node.kind === "dir") item.setAttribute("aria-expanded", String(row.open));
			if (index === active) item.dataset.active = "";
			return item;
		}
		const list = api.createProjectList(box, drawRow);

		/** Lists the visible rows; the row of `keep`, a folder or a file, stays the active one. */
		function setRows(keep?: { path: string; dir: boolean }) {
			rows = tree ? model.visibleRows(tree, view) : [];
			const same = (row: ProjectTreeRow) => {
				const node = (tree as ProjectTree).nodes[row.node];
				return node.path === keep?.path && (node.kind === "dir") === keep.dir;
			};
			const at = keep ? rows.findIndex(same) : -1;
			active = at >= 0 ? at : Math.min(active, Math.max(0, rows.length - 1));
			options.onRows?.(rows);
			list.set(rows.length);
			describeActive();
		}
		function describeActive() {
			if (rows.length) box.setAttribute("aria-activedescendant", `${options.id}-${active}`);
			else box.removeAttribute("aria-activedescendant");
		}
		function nodeAt(index: number) {
			return tree && rows[index] ? tree.nodes[rows[index].node] : undefined;
		}
		function move(index: number) {
			active = Math.max(0, Math.min(rows.length - 1, index));
			list.reveal(active);
			describeActive();
		}
		/**
		 * Records a folder open or closed: against the filter while one is typed, else against the
		 * default. Back to the default clears every folder of a chain.
		 */
		function setOpen(node: ProjectTreeNode, open: boolean) {
			if (view.terms.length) {
				if (open) view.collapsed.delete(node.path);
				else view.collapsed.add(node.path);
			} else if (open === view.openFolders) for (const path of node.chain ?? [node.path]) view.toggled.delete(path);
			else view.toggled.add(node.path);
		}
		function openAbove(path: string) {
			for (const folder of model.ancestors(path)) {
				const index = tree?.folders.get(folder);
				if (tree && index !== undefined) setOpen(tree.nodes[index], true);
			}
		}
		function toggle(path: string, open: boolean) {
			const index = tree?.folders.get(path);
			if (index === undefined || !tree) return;
			setOpen(tree.nodes[index], open);
			setRows({ path, dir: true });
		}
		const actions: Record<string, (value: never) => unknown> = {
			move: (index: number) => move(index),
			filter: (text: string) => focusFilter(text),
			open: (path: string) => options.open(path),
			expand: (path: string) => toggle(path, true),
			collapse: (path: string) => toggle(path, false),
		};
		function act(action: ProjectTreeAction) {
			if (!action) return false;
			const [kind, value] = Object.entries(action)[0];
			actions[kind](value as never);
			return true;
		}
		function focusFilter(text?: string) {
			filter.focus();
			if (text === undefined) return filter.select();
			filter.value += text;
			applyFilter();
		}
		function applyFilter() {
			view.terms = model.filterTerms(filter.value);
			view.collapsed.clear();
			setRows();
			// The first match is the active row, so Enter opens it.
			if (view.terms.length && tree)
				move(
					Math.max(
						0,
						rows.findIndex((row) => tree?.nodes[row.node].kind !== "dir"),
					),
				);
		}
		box.addEventListener("keydown", (event) => {
			const node = nodeAt(active);
			if (!tree) return;
			if ((node && options.key?.(event, node)) || act(model.treeKey(tree, rows, active, event, list.page())))
				event.preventDefault();
		});
		box.addEventListener("click", (event) => {
			const item = (event.target as Element).closest<HTMLElement>(".tree-row");
			if (!item || !tree) return;
			active = Number(item.dataset.row);
			const row = rows[active],
				node = tree.nodes[row.node];
			describeActive();
			if (node.kind === "dir") toggle(node.path, !row.open);
			else options.open(node.path);
			box.focus({ preventScroll: true });
		});
		filter.addEventListener("input", applyFilter);
		filter.addEventListener("keydown", (event) => {
			if (event.key === "ArrowDown" || event.key === "Enter") {
				event.preventDefault();
				if (event.key === "Enter" && tree && rows[active]) act(model.treeKey(tree, rows, active, event));
				else box.focus();
			} else if (event.key === "Escape" && filter.value) {
				event.preventDefault();
				event.stopPropagation();
				filter.value = "";
				applyFilter();
			}
		});

		return {
			get tree() {
				return tree;
			},
			get size() {
				return rows.length;
			},
			set(next, keep) {
				const node = nodeAt(active);
				tree = next;
				setRows(keep ? { path: keep, dir: false } : node && { path: node.path, dir: node.kind === "dir" });
			},
			activeNode: () => nodeAt(active),
			reveal(path, open = true) {
				if (!tree) return;
				if (open) openAbove(path);
				setRows({ path, dir: false });
				const node = rows[active] && tree.nodes[rows[active].node];
				if (node?.path === path && node.kind !== "dir") list.reveal(active);
			},
			redraw: () => list.redraw(),
			refresh() {
				options.onRows?.(rows);
				list.redraw();
			},
			focusFilter,
			clear() {
				filter.value = "";
				view.terms = [];
				view.collapsed.clear();
				setRows();
			},
		};
	};
})();
