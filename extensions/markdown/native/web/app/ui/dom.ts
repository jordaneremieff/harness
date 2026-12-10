/// <reference lib="dom" />
(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const paths: Record<string, string> = {
		outline: "M4 4h16v16H4z M10 4v16 M6 8h2 M6 12h2 M6 16h2",
		search: "M16 16l5 5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
		pen: "M4 20l1-5L16 4l4 4L9 19z M14 6l4 4",
		check: "M5 12l5 5L20 6",
		x: "M6 6l12 12 M18 6 6 18",
		chev: "m7 10 5 5 5-5",
		up: "m7 14 5-5 5 5",
		down: "m7 10 5 5 5-5",
		back: "m14 6-6 6 6 6",
		forward: "m10 6 6 6-6 6",
		ask: "M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2 M12 8v6 M9 11h6",
		spark: "M12 3c.6 5 2 6.4 7 7-5 .6-6.4 2-7 7-.6-5-2-6.4-7-7 5-.6 6.4-2 7-7 M19 16v5 M16.5 18.5h5",
		copy: "M9 9h11v11H9z M15 9V4H4v11h5",
		quote: "M10 7H5v6h5v1c0 2-2 3-4 3 M20 7h-5v6h5v1c0 2-2 3-4 3",
		bold: "M7 5h6a3.5 3.5 0 0 1 0 7H7z M7 12h7a3.5 3.5 0 0 1 0 7H7z",
		italic: "M10 5h8 M6 19h8 M15 5 9 19",
		code: "m8 7-5 5 5 5 M16 7l5 5-5 5",
		link: "M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2 M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2",
		doc: "M6 3h8l5 5v13H6z M14 3v6h5 M9 13h7 M9 17h5",
		file: "M3 7h7l2 2h9v11H3z M3 7V5h7l2 2",
		text: "M3 19 8 5l5 14 M5 14h6 M15 19l3-8 3 8 M16 16h4",
		minus: "M5 12h14",
		plus: "M5 12h14 M12 5v14",
		send: "M12 20V4 M6 10l6-6 6 6",
		undo: "m9 5-5 5 5 5 M4 10h10a5 5 0 0 1 0 10h-3",
		redo: "m15 5 5 5-5 5 M20 10H10a5 5 0 0 0 0 10h3",
		info: "M12 11v6 M12 7h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
		clock: "M12 6v6l4 3 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
		compare: "M3 4h8v16H3z M13 4h8v16h-8z M5 9h4 M15 9h4 M5 13h4 M15 13h4",
		export: "M12 15V3 M7 8l5-5 5 5 M5 13v8h14v-8",
		archive: "M3 4h18v4H3z M5 8v12h14V8 M10 12h4",
		terminal: "M3 5h18v14H3z m4 4 4 3-4 3 M13 15h4",
		open: "M3 19V5h7l2 2h8v4 M3 19l3-8h16l-3 8z",
		new: "M6 3h8l5 5v13H6z M12 10v7 M9 13.5h6",
		save: "M5 3h11l3 3v15H5z M8 3v5h7V3 M8 21v-7h8v7",
		image: "M3 5h18v14H3z m1 12 5-5 4 4 3-3 4 4 M8 8h.01",
		response: "M12 3c.5 5 2 6.5 7 7-5 .5-6.5 2-7 7-.5-5-2-6.5-7-7 5-.5 6.5-2 7-7",
		sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4",
		moon: "M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5",
		system: "M3 4h18v12H3z M8 20h8 M12 16v4",
		expand: "M14 4h6v6 M20 4l-7 7 M10 20H4v-6 M4 20l7-7",
		keep: "M6 3h12v18l-6-4.5L6 21z",
		trash: "M4 7h16 M10 11v6 M14 11v6 M6 7l1 13h10l1-13 M9 7V4h6v3",
		restore: "M4 12a8 8 0 1 0 2.3-5.7 M4 3v4h4",
		library: "M4 4h4v16H4z M10 4h4v16h-4z M16 5.2l3.4-.9 3.1 15.5-3.4.9z",
		sort: "M7 4v16 M3 16l4 4 4-4 M14 6h7 M14 11h5 M14 16h3",
		more: "M6 12h.01 M12 12h.01 M18 12h.01",
	};
	function element<K extends keyof HTMLElementTagNameMap>(
		tag: K,
		attrs: Record<string, string> = {},
		...children: (Node | string | null | undefined)[]
	) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
		for (const child of children) if (child !== null && child !== undefined) node.append(child);
		return node;
	}
	function icon(name: string) {
		const ns = "http://www.w3.org/2000/svg",
			svg = document.createElementNS(ns, "svg"),
			path = document.createElementNS(ns, "path");
		svg.setAttribute("class", "i");
		svg.setAttribute("viewBox", "0 0 24 24");
		svg.setAttribute("aria-hidden", "true");
		path.setAttribute("d", paths[name] ?? paths.doc);
		svg.append(path);
		return svg;
	}
	function button(
		label: string,
		image: string,
		action: () => void,
		options: { iconOnly?: boolean; key?: string; className?: string } = {},
	) {
		const b = element("button", {
			type: "button",
			class: options.className ?? (options.iconOnly ? "btn-i" : "link"),
			"aria-label": label,
		});
		if (image) b.append(icon(image));
		if (options.iconOnly) {
			b.dataset.tip = label;
			if (options.key) b.dataset.key = options.key;
		} else b.append(element("span", {}, label));
		b.addEventListener("click", action);
		return b;
	}
	function keys(combination: string) {
		const parts = combination.toLowerCase().split("+");
		const key = parts.pop() ?? "";
		const named: Record<string, string> = {
			esc: "esc",
			escape: "esc",
			return: "return",
			enter: "return",
			tab: "tab",
			up: "↑",
			down: "↓",
			left: "←",
			right: "→",
			backspace: "⌫",
		};
		return [
			...["cmd", "control", "option", "shift"].filter(
				(modifier) => parts.includes(modifier) || (modifier === "control" && parts.includes("ctrl")),
			),
			named[key] ?? key.toUpperCase(),
		].join("+");
	}
	// The largest k in 0…max for which fits(k) holds, or -1; fits is true up to some k and false after.
	function largest(max: number, fits: (k: number) => boolean) {
		if (!fits(0)) return -1;
		let low = 0,
			high = max;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (fits(mid)) low = mid;
			else high = mid - 1;
		}
		return low;
	}
	const px = (value: string) => Number.parseFloat(value) || 0;
	// The width the path may take: the line's content box less every other shown item, the gaps and
	// the spacer's minimum, then less the button's own padding and its copy glyph. It depends on the
	// line, never on the path's current text, so a fit can be computed without touching the page.
	function pathRoom(path: HTMLElement): number {
		const button = path.parentElement,
			line = button?.parentElement;
		if (!button || !line) return path.clientWidth;
		const ls = getComputedStyle(line),
			bs = getComputedStyle(button);
		const room = line.clientWidth - px(ls.paddingLeft) - px(ls.paddingRight) - siblings(line, button, ls);
		const own = px(bs.paddingLeft) + px(bs.paddingRight) + px(bs.marginLeft) + px(bs.marginRight);
		const glyph = [...button.children].find((c) => c !== path && getComputedStyle(c).display !== "none");
		return room - own - (glyph ? glyph.getBoundingClientRect().width + px(bs.columnGap) : 0) - 1;
	}
	// On one row, the room that the line's other shown items and the gaps between them take.
	function siblings(line: Element, button: Element, ls: CSSStyleDeclaration): number {
		if (ls.flexWrap !== "nowrap") return 0;
		const shown = [...line.children].filter((c) => getComputedStyle(c).display !== "none");
		let taken = px(ls.columnGap) * Math.max(0, shown.length - 1);
		for (const child of shown)
			if (child !== button)
				taken += child.classList.contains("spacer")
					? px(getComputedStyle(child).minWidth)
					: child.getBoundingClientRect().width;
		return taken;
	}
	// Changes a span's words in its existing text node: a new node under a pressed pointer would make
	// WebKit drop the click that the press began.
	function setText(el: HTMLElement, text: string) {
		const node = el.firstChild;
		if (node instanceof Text && node === el.lastChild) {
			if (node.data !== text) node.data = text;
		} else if (el.textContent !== text) el.textContent = text;
	}
	// The folders and tail (the last two components) that fit the room: folders give way from their
	// end, then the tail from its start down to the file name. A file name that does not fit on one
	// line stays whole and wraps: the third value asks for the wrap.
	function cut(
		folders: string,
		tail: string,
		room: number,
		width: (text: string) => number,
	): [string, string, boolean] {
		if (width(folders + tail) <= room) return [folders, tail, false];
		const kept = largest(folders.length, (k) => width((k ? `${folders.slice(0, k)}…` : "") + tail) <= room);
		if (kept >= 0) return [kept > 0 ? `${folders.slice(0, kept)}…` : "", tail, false];
		const file = tail.slice(tail.lastIndexOf("/") + 1),
			n = largest(tail.length, (k) => width(`…${tail.slice(tail.length - k)}`) <= room);
		if (n >= file.length) return ["", `…${tail.slice(tail.length - n)}`, false];
		return ["", file === tail ? file : `…/${file}`, true];
	}
	// Text is measured in a hidden run of the page's own type, not on a canvas: at a page zoom the
	// page lays text out at the zoomed font size, whose advances a canvas measure does not follow.
	let ruler: HTMLElement | undefined;
	function measurer(path: HTMLElement) {
		if (!ruler?.isConnected) {
			ruler = element("span", { "aria-hidden": "true" });
			ruler.style.cssText =
				"position:fixed;left:0;top:0;visibility:hidden;white-space:pre;pointer-events:none;contain:layout style";
			document.body.append(ruler);
		}
		const box = ruler,
			style = getComputedStyle(path);
		box.style.font = style.font;
		box.style.letterSpacing = style.letterSpacing;
		box.style.fontVariant = style.fontVariant;
		return (text: string) => {
			box.textContent = text;
			return box.getBoundingClientRect().width;
		};
	}
	// A path in the room its line leaves it: the last two components stay whole while they fit and
	// the folders before them give way first, ending in "…" against the name; only when the two
	// components alone do not fit do they give way from their start, so the file name stays. Text is
	// measured off the line and written only when it changes, so a refit never disturbs a click.
	function fitPath(path: HTMLElement, head?: string, end?: string) {
		const dir = path.querySelector<HTMLElement>(".dir"),
			tail = path.querySelector<HTMLElement>(".tail");
		if (!dir || !tail) return;
		if (head !== undefined) dir.dataset.full = head;
		if (end !== undefined) tail.dataset.full = end;
		const folders = dir.dataset.full ?? "",
			name = tail.dataset.full ?? "";
		const [shownDir, shownName, wrap] = cut(folders, name, pathRoom(path), measurer(path));
		setText(dir, shownDir);
		setText(tail, shownName);
		path.toggleAttribute("data-wrap", wrap);
	}
	// The zoom row of the text and appearance panel: Smaller, the level, Bigger. The host owns the
	// page zoom; each control asks it for one step, and the row shows the state that the host reports.
	function zoomRow(state: ReaderZoom, step: (step: 1 | -1 | 0) => void) {
		const control = (role: string, label: string, key: string, value: 1 | -1 | 0, content: Node | string) => {
			const b = element(
				"button",
				{ type: "button", "data-role": role, title: `${label} (${key})`, "aria-label": label },
				content,
			);
			b.addEventListener("click", () => step(value));
			return b;
		};
		const row = element(
			"div",
			{ class: "row zoom-row" },
			element("span", { class: "lbl" }, "Zoom"),
			element(
				"span",
				{ class: "stepper", role: "group", "aria-label": "Zoom" },
				control("zoom-out", "Smaller Text", "⌘−", -1, icon("minus")),
				control("zoom-level", "Default Text Size", "⌘0", 0, ""),
				control("zoom-in", "Bigger Text", "⌘=", 1, icon("plus")),
			),
		);
		showZoom(row, state);
		return row;
	}
	function showZoom(root: ParentNode, state: ReaderZoom) {
		const part = (role: string) => root.querySelector<HTMLButtonElement>(`[data-role="${role}"]`);
		const level = part("zoom-level"),
			smaller = part("zoom-out"),
			bigger = part("zoom-in");
		if (level) {
			const percent = `${Math.round(state.level * 100)}%`;
			setText(level, percent);
			level.setAttribute("aria-label", `Zoom ${percent}, Default Text Size`);
		}
		// A step to the end of the range disables its button; the focus moves to the other one.
		const ends: [HTMLButtonElement | null, boolean, HTMLButtonElement | null][] = [
			[smaller, !state.canOut, bigger],
			[bigger, !state.canIn, smaller],
		];
		for (const [button, end, other] of ends) {
			if (!button) continue;
			if (end && button === document.activeElement) other?.focus();
			button.disabled = end;
		}
	}
	// The chrome above the content is the bar and the place line under it; the line grows when a
	// file name wraps, so #app takes the line's height for every offset that reads --bar-h.
	function holdPlaceLine(line: HTMLElement) {
		const app = document.getElementById("app"),
			shown = !line.hidden && getComputedStyle(line).display !== "none",
			height = shown ? `${line.offsetHeight}px` : "0px";
		if (app && app.style.getPropertyValue("--place-h") !== height) app.style.setProperty("--place-h", height);
	}
	api.uiDOM = {
		keys,
		fitPath,
		holdPlaceLine,
		zoomRow,
		showZoom,
		element,
		icon,
		button,
		clear: (el) => el.replaceChildren(),
		// The bottom of the page chrome: the tab row, the command bar, and the place line when shown.
		chromeBottom: () => {
			const tabs = document.getElementById("tabs")?.getBoundingClientRect().bottom ?? 0,
				bar = document.querySelector<HTMLElement>(".bar"),
				line = document.getElementById("place-line");
			const barBottom =
				bar && !bar.hidden && getComputedStyle(bar).display !== "none" ? bar.getBoundingClientRect().bottom : 0;
			const lineBottom =
				line && !line.hidden && getComputedStyle(line).display !== "none" ? line.getBoundingClientRect().bottom : 0;
			return Math.max(tabs, barBottom, lineBottom);
		},
		get: <T extends HTMLElement = HTMLElement>(selector: string) => {
			const el = document.querySelector<T>(selector);
			if (!el) throw new Error(`Missing reader element: ${selector}`);
			return el;
		},
	};
})();
