(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const OVERSCAN = 12;
	// A list of rows of one height that keeps only the rows in view in the page, so a tree of
	// 50,000 entries scrolls and moves as fast as a short one.
	api.createProjectList = (scroller, draw) => {
		const space = document.createElement("div");
		space.className = "vlist-space";
		scroller.append(space);
		let count = 0,
			height = 28,
			frame = 0;
		function measure() {
			const probe = space.firstElementChild as HTMLElement | null;
			const measured = probe?.getBoundingClientRect().height ?? 0;
			if (measured > 0 && Math.abs(measured - height) > 0.5) {
				height = measured;
				return true;
			}
			return false;
		}
		function paint() {
			frame = 0;
			space.style.height = `${count * height}px`;
			const first = Math.max(0, Math.floor(scroller.scrollTop / height) - OVERSCAN),
				last = Math.min(count, Math.ceil((scroller.scrollTop + scroller.clientHeight) / height) + OVERSCAN);
			const rows: HTMLElement[] = [];
			for (let i = first; i < last; i++) {
				const row = draw(i);
				row.style.top = `${i * height}px`;
				rows.push(row);
			}
			space.replaceChildren(...rows);
			if (measure()) paint();
		}
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(paint);
		};
		scroller.addEventListener("scroll", schedule, { passive: true });
		const resize = new ResizeObserver(schedule);
		resize.observe(scroller);
		const list: ProjectList = {
			set(total) {
				count = total;
				paint();
			},
			redraw: paint,
			get rowHeight() {
				return height;
			},
			reveal(index) {
				const top = index * height,
					bottom = top + height;
				if (top < scroller.scrollTop) scroller.scrollTop = top;
				else if (bottom > scroller.scrollTop + scroller.clientHeight)
					scroller.scrollTop = bottom - scroller.clientHeight;
				paint();
			},
			page() {
				return Math.max(1, Math.floor(scroller.clientHeight / height) - 1);
			},
			dispose() {
				if (frame) cancelAnimationFrame(frame);
				scroller.removeEventListener("scroll", schedule);
				resize.disconnect();
				space.remove();
			},
		};
		return list;
	};
})();
