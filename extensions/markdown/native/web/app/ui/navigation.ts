(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get } = api.uiDOM;
	api.createNavigation = (ctx) => {
		const { app, page, doc, controller, reading } = ctx,
			toc = get("#outline");
		const filter = el("input", {
			placeholder: "Filter headings",
			"aria-label": "Filter headings",
			autocomplete: "off",
		});
		const count = el("span", { class: "count" }),
			rows = el("div", { class: "toc" });
		toc.append(
			el("div", { class: "outline-head" }, el("span", { class: "label" }, "Contents"), count),
			el("label", { class: "filter" }, api.uiDOM.icon("search"), filter),
			rows,
		);
		const field = el("input", {
			"data-role": "find-field",
			placeholder: "Find in document",
			"aria-label": "Find in document",
			autocomplete: "off",
			spellcheck: "false",
		});
		const status = el("span", { class: "count", "data-role": "find-status", "aria-live": "polite" });
		const replacement = el("input", { placeholder: "Replace with", "aria-label": "Replace with", autocomplete: "off" });
		const findbar = el(
			"div",
			{ class: "find", role: "search" },
			el("label", { class: "field" }, api.uiDOM.icon("search"), field, status),
			button("Previous match", "up", () => nav.findNext(-1), { iconOnly: true, key: "cmd+shift+G" }),
			button("Next match", "down", () => nav.findNext(1), { iconOnly: true, key: "cmd+G" }),
			button(
				"Replace",
				"replace",
				() => {
					app.toggleAttribute("data-replace");
					controller.state();
				},
				{ iconOnly: true, key: "cmd+option+F" },
			),
			el(
				"label",
				{ class: "field replace" },
				replacement,
				button("Replace all", "", () => nav.replace()),
			),
			button("Close find", "x", () => nav.closeFind(), { iconOnly: true, key: "esc" }),
		);
		get(".bar").append(findbar);
		// A match is a rendered text range, or a range of the Source field with its exact source offsets.
		type Match = {
			key: string;
			start: number;
			end: number;
			ranges?: Range[];
			sourceStart?: number;
			sourceEnd?: number;
		};
		const asSource = (list: Match[]): ReaderSourceMatch[] =>
			list.flatMap((match) => {
				const { key, start, end } = match;
				return match.sourceStart === undefined
					? []
					: [{ key, start, end, sourceStart: match.sourceStart, sourceEnd: match.sourceEnd ?? 0 }];
			});
		const currentSource = (match: Match | undefined): ReaderSourceMatch | null =>
			match && match.sourceStart !== undefined
				? {
						key: match.key,
						start: match.start,
						end: match.end,
						sourceStart: match.sourceStart,
						sourceEnd: match.sourceEnd ?? 0,
					}
				: null;
		const sourceRange = (match: Match): ReaderRange => ({
			start: match.sourceStart ?? 0,
			end: match.sourceEnd ?? 0,
		});
		let matches: Match[] = [],
			index = 0,
			findOpen = false,
			hover = false;
		let pendingPosition: { blockStart: number; offsetY: number } | null = null;
		let history: { blockStart: number; offsetY: number; scrollTop: number }[] = [],
			cursor = -1;
		const off: (() => void)[] = [];
		function listen(target: EventTarget, type: string, fn: EventListener, options?: AddEventListenerOptions) {
			target.addEventListener(type, fn, options);
			off.push(() => target.removeEventListener(type, fn, options));
		}
		// The stylesheet owns the width at which the outline turns into a sheet over the page.
		function narrow() {
			return getComputedStyle(toc).position === "absolute";
		}
		let blockElements = new Map<number, HTMLElement>(),
			currentRow: HTMLElement | null = null;
		function block(start: number) {
			return blockElements.get(start) ?? [...blockElements.values()].find((node) => Number(node.dataset.end) >= start);
		}
		function overlayBody() {
			return get("#overlay").querySelector<HTMLElement>(".review-doc");
		}
		function overlayMatches(query: string) {
			const root = overlayBody();
			if (!root || !query) return [];
			const source = api.sourceModel
					.textNodes(root)
					.map((node) => node.data)
					.join(""),
				found: Match[] = [];
			for (const { start, end } of api.find.literal(query)(source)) {
				const from = api.sourceModel.point(root, start),
					to = api.sourceModel.point(root, end),
					range = document.createRange();
				range.setStart(from.node, from.offset);
				range.setEnd(to.node, to.offset);
				found.push({ key: "overlay", start, end, ranges: [range] });
			}
			return found;
		}
		// While the query changes, the current match comes into view only when it is outside the
		// visible page, so typing never scrolls a match that the person can already see.
		function revealCurrentMatch() {
			const range = matches[index]?.ranges?.[0];
			if (!range) {
				// A match of the Source field comes into view only from outside it.
				if (ctx.source.shown && matches[index]) ctx.source.reveal(sourceRange(matches[index]));
				return;
			}
			if (overlayBody()) return;
			ctx.reveal?.(range.startContainer);
			const rect = range.getBoundingClientRect(),
				view = page.getBoundingClientRect();
			if (rect.top >= view.top + 50 && rect.bottom <= view.bottom - 8) return;
			findScroll(range);
		}
		function findScroll(range: Range) {
			if (overlayBody()) {
				range.startContainer.parentElement?.scrollIntoView({ block: "center" });
				return;
			}
			ctx.reveal?.(range.startContainer);
			saveJump();
			const rect = range.getBoundingClientRect();
			page.scrollTop += rect.top - page.getBoundingClientRect().top - page.clientHeight * 0.35;
			finishJump();
		}
		// The reading line: the bottom of the chrome above the page.
		function readingTop() {
			return Math.max(page.getBoundingClientRect().top, api.uiDOM.chromeBottom());
		}
		/** The first block whose bottom is below a line: blocks stand in order, so a binary search finds it. */
		function blockAt(top: number) {
			const blocks = doc.children;
			let low = 0,
				high = blocks.length;
			while (low < high) {
				const mid = (low + high) >> 1;
				if (blocks[mid].getBoundingClientRect().bottom > top) high = mid;
				else low = mid + 1;
			}
			return blocks[low] as HTMLElement | undefined;
		}
		function position() {
			const top = readingTop();
			const node = blockAt(top);
			return {
				blockStart: Number(node?.dataset.start ?? 0),
				offsetY: (node?.getBoundingClientRect().top ?? top) - top,
				scrollTop: page.scrollTop,
			};
		}
		function restore(p: { blockStart: number; offsetY: number; scrollTop: number }) {
			const target = block(p.blockStart);
			if (target) page.scrollTop += target.getBoundingClientRect().top - readingTop() - p.offsetY;
			else page.scrollTop = p.scrollTop;
			nav.updateCurrent();
		}
		function saveJump() {
			const p = position();
			if (cursor < 0) {
				history = [p];
				cursor = 0;
			} else {
				history[cursor] = p;
				history = history.slice(0, cursor + 1);
			}
		}
		function finishJump() {
			history.push(position());
			if (history.length > 21) history.shift();
			cursor = history.length - 1;
			drawBack();
		}
		function drawBack() {
			controller.state({ canBack: cursor > 0, canForward: cursor >= 0 && cursor < history.length - 1 });
			const root = get("#jumps");
			root.replaceChildren();
			if (cursor > 0) root.append(button("Back", "back", () => nav.back(), { className: "back" }));
			if (cursor >= 0 && cursor < history.length - 1)
				root.append(button("Forward", "forward", () => nav.back(true), { className: "back" }));
		}
		/** The last heading that starts at or before a point; headings stand in order of their starts. */
		function lastAtOrBefore(hs: ReaderHeading[], start: number) {
			let low = 0,
				high = hs.length;
			while (low < high) {
				const mid = (low + high) >> 1;
				if (hs[mid].start <= start) low = mid + 1;
				else high = mid;
			}
			return low - 1;
		}
		function sectionHits() {
			const counts = new Map<number, number>(),
				hs = ctx.headings(),
				byKey = new Map(controller.blocks.map((b) => [b.key, b]));
			for (const match of matches) {
				const b = byKey.get(match.key);
				if (!b) continue;
				const h = hs[lastAtOrBefore(hs, b.start)];
				if (h) counts.set(h.start, (counts.get(h.start) ?? 0) + 1);
			}
			return counts;
		}
		function hitCounts() {
			const counts = sectionHits();
			for (const row of rows.querySelectorAll<HTMLElement>("[data-heading-start]")) {
				const hits = counts.get(Number(row.dataset.headingStart));
				const num = row.querySelector(".n");
				if (num) num.textContent = findOpen && hits ? String(hits) : "";
				row.toggleAttribute("data-hits", findOpen && !!hits);
			}
		}
		function publishFind() {
			controller.state({
				findOpen,
				...(findOpen ? { find: { query: field.value, count: matches.length, index } } : { find: undefined }),
			});
		}
		function revealMatch() {
			const range = matches[index]?.ranges?.[0];
			if (range) findScroll(range);
			else ctx.source.reveal(sourceRange(matches[index]), { centre: true });
		}
		// The Source field has no text nodes: its matches are marks of the highlight layer.
		function paintSourceMatches() {
			const shown = ctx.source.shown;
			reading.highlight("find", shown ? [] : matches.flatMap((m) => m.ranges ?? []));
			reading.highlight("find-current", shown ? [] : (matches[index]?.ranges ?? []));
			if (shown) ctx.source.markFind(asSource(matches), currentSource(matches[index]));
		}
		function paintFind(scroll = false) {
			paintSourceMatches();
			status.textContent = field.value ? api.uiLogic.findStatus(matches.length, index) : "";
			status.classList.toggle("none", !!field.value && !matches.length);
			hitCounts();
			publishFind();
			if (scroll && matches[index]) revealMatch();
		}
		// The matches of the query in the text on screen: a view, the Source field, or the page.
		function currentMatches(query: string): Match[] {
			if (overlayBody()) return overlayMatches(query);
			if (ctx.source.shown) return ctx.source.find(query);
			return reading.find(query);
		}
		function setWidth(width: number, save = true) {
			const value = Math.min(460, Math.max(120, width));
			app.style.setProperty("--outline-w", `${value}px`);
			get("#grip").setAttribute("aria-valuenow", String(value));
			if (save)
				void ctx.hostCommand("saveSettings", {
					patch: { outlineWidth: value, outlineOpen: app.dataset.outline !== "closed" },
				});
		}
		function outlineLink(h: ReaderHeading, minimum: number) {
			const a = el(
				"a",
				{ href: `#${h.anchor}`, "data-heading-start": String(h.start), "data-level": String(h.level - minimum + 1) },
				el("span", { class: "t" }, h.text),
				el("span", { class: "n" }),
			);
			a.style.setProperty("--lvl", String(h.level - minimum));
			a.addEventListener("click", (event) => {
				event.preventDefault();
				nav.jump(h.start);
				nav.closeSheet();
			});
			return a;
		}
		function setCurrentRow(row: HTMLElement, current: boolean) {
			row.toggleAttribute("aria-current", current);
			row.toggleAttribute("data-role", current);
			if (!current) return;
			row.setAttribute("aria-current", "true");
			row.dataset.role = "outline-current";
			if (hover) return;
			// Only the list scrolls. Scrolling the row into view would also scroll its ancestors, and a
			// closed outline sheet lies outside the window, so the whole page would move.
			const r = row.getBoundingClientRect(),
				box = rows.getBoundingClientRect();
			if (r.top < box.top) rows.scrollTop += r.top - box.top;
			else if (r.bottom > box.bottom) rows.scrollTop += r.bottom - box.bottom;
		}
		function toggleSheet() {
			app.dataset.sheet = app.dataset.sheet === "open" ? "closed" : "open";
			if (app.dataset.sheet === "open") filter.focus({ preventScroll: true });
			return app.dataset.sheet === "open";
		}
		function toggleDock() {
			app.dataset.outline = app.dataset.outline === "closed" ? "open" : "closed";
			void ctx.hostCommand("saveSettings", { patch: { outlineOpen: app.dataset.outline === "open" } });
			return app.dataset.outline === "open";
		}
		// The outline control shows whether the outline is in view: the docked outline on a wide pane,
		// the sheet on a narrow one. A resize across the width that switches them updates it.
		function syncOutlineButton() {
			const shown = narrow() ? app.dataset.sheet === "open" : app.dataset.outline !== "closed";
			get("#b-outline").setAttribute("aria-pressed", String(shown));
		}
		// Source finds the matches of the replacement, each with its exact source range.
		function replacementEdits(source: string) {
			return matches.flatMap((match): ReaderEdit[] => {
				if (match.sourceStart === undefined) return [];
				const start = match.sourceStart,
					end = match.sourceEnd ?? start;
				return [{ start, end, text: replacement.value, expected: source.slice(start, end) }];
			});
		}
		function inSource() {
			if (ctx.source.shown) return true;
			ctx.command("showSource");
			if (!ctx.source.shown) return false;
			nav.refreshFind();
			return true;
		}
		function applyReplacement(doc: ReaderExactDocument, edits: ReaderEdit[]) {
			doc.seal();
			try {
				return controller.change(edits);
			} finally {
				doc.seal();
			}
		}
		function outlineSettings(patch: Record<string, unknown>) {
			if (typeof patch.outlineWidth === "number") setWidth(patch.outlineWidth, false);
			if (typeof patch.outlineOpen === "boolean") app.dataset.outline = patch.outlineOpen ? "open" : "closed";
			syncOutlineButton();
		}
		const nav: ReaderNavigation = {
			rebuild() {
				blockElements = new Map(
					[...doc.children].map((node) => [Number((node as HTMLElement).dataset.start), node as HTMLElement]),
				);
				const headings = ctx.headings(),
					minimum = Math.min(6, ...headings.map((h) => h.level)),
					query = filter.value.trim().toLocaleLowerCase();
				currentRow = null;
				count.textContent = headings.length ? String(headings.length) : "";
				rows.replaceChildren(
					...headings.filter((h) => h.text.toLocaleLowerCase().includes(query)).map((h) => outlineLink(h, minimum)),
				);
				if (!rows.children.length)
					rows.append(
						el("div", { class: "empty" }, headings.length ? "No matching headings" : "This document has no headings"),
					);
				hitCounts();
				nav.updateCurrent();
			},
			updateCurrent() {
				// In Source, a heading has the position of its first character in the field.
				const inSource = ctx.source.shown,
					headings = ctx.headings(),
					top = (i: number) =>
						inSource
							? (ctx.source.bounds({ start: headings[i].start, end: headings[i].start })?.top ?? Infinity)
							: (block(headings[i].start)?.getBoundingClientRect().top ?? Infinity);
				const at = api.uiLogic.currentHeading(
						headings.length,
						top,
						inSource ? (ctx.source.viewTop() ?? 0) : page.getBoundingClientRect().top + 74,
					),
					start = headings[at]?.start;
				// Only the row that stops being current and the row that becomes current change.
				const row = start === undefined ? null : rows.querySelector<HTMLElement>(`[data-heading-start="${start}"]`);
				if (currentRow && currentRow !== row) setCurrentRow(currentRow, false);
				currentRow = row;
				if (row) setCurrentRow(row, true);
			},
			toggleOutline() {
				if (narrow()) toggleSheet();
				else toggleDock();
				syncOutlineButton();
			},
			closeSheet() {
				if (app.dataset.sheet !== "open") return false;
				app.dataset.sheet = "closed";
				syncOutlineButton();
				return true;
			},
			find(args = {}) {
				findOpen = true;
				app.setAttribute("data-find", "");
				if (args.replace && !app.dataset.overlay) app.setAttribute("data-replace", "");
				if (typeof args.query === "string") field.value = args.query;
				else {
					const selection = reading.selection();
					if (selection && selection.text.length < 80 && !selection.text.includes("\n")) field.value = selection.text;
				}
				nav.refreshFind();
				field.focus({ preventScroll: true });
				field.select();
			},
			closeFind() {
				if (!findOpen) return false;
				findOpen = false;
				app.removeAttribute("data-find");
				app.removeAttribute("data-replace");
				reading.highlight("find", []);
				reading.highlight("find-current", []);
				ctx.source.markFind([], null);
				hitCounts();
				publishFind();
				return true;
			},
			findNext(delta) {
				if (!findOpen) nav.find();
				if (!matches.length) return;
				index = (index + delta + matches.length) % matches.length;
				paintFind(true);
			},
			refreshFind() {
				if (!findOpen) return;
				matches = currentMatches(field.value);
				const replace = findbar.querySelector<HTMLButtonElement>('[aria-label="Replace"]');
				if (replace) replace.disabled = !!app.dataset.overlay;
				if (app.dataset.overlay) app.removeAttribute("data-replace");
				index = Math.min(index, Math.max(0, matches.length - 1));
				paintFind();
			},
			// Read takes no edit: a replacement opens Source, and Source replaces the matches.
			replace() {
				if (!controller.doc || app.dataset.overlay || !inSource()) return;
				const edits = replacementEdits(controller.doc.source);
				if (!edits?.length) return;
				if (applyReplacement(controller.doc, edits)?.status === "ok")
					ctx.toast(`Replaced ${edits.length} ${edits.length === 1 ? "match" : "matches"}`);
			},
			jump(start) {
				if (ctx.source.shown) {
					saveJump();
					ctx.source.reveal({ start, end: start }, { centre: true });
					nav.updateCurrent();
					finishJump();
					return;
				}
				const target = block(start);
				if (target) nav.jumpElement(target);
			},
			jumpElement(target) {
				saveJump();
				page.scrollTop += target.getBoundingClientRect().top - page.getBoundingClientRect().top - 70;
				nav.updateCurrent();
				finishJump();
			},
			where() {
				return position();
			},
			place(target) {
				restore({ blockStart: target.blockStart, offsetY: target.offsetY, scrollTop: page.scrollTop });
				return true;
			},
			back(forward = false) {
				if (cursor < 0) return;
				const next = cursor + (forward ? 1 : -1);
				if (next < 0 || next >= history.length) return;
				history[cursor] = position();
				cursor = next;
				restore(history[cursor]);
				drawBack();
			},
			dispose() {
				for (const fn of off) fn();
			},
		};
		listen(filter, "input", () => nav.rebuild());
		listen(filter, "keydown", ((e: KeyboardEvent) => {
			if (e.key === "Enter" && !e.isComposing) {
				e.preventDefault();
				const start = rows.querySelector<HTMLElement>("[data-heading-start]")?.dataset.headingStart;
				if (start !== undefined) {
					nav.jump(Number(start));
					nav.closeSheet();
				}
			}
		}) as EventListener);
		listen(toc, "pointerenter", () => {
			hover = true;
		});
		listen(toc, "pointerleave", () => {
			hover = false;
		});
		listen(field, "input", () => {
			index = 0;
			nav.refreshFind();
			revealCurrentMatch();
		});
		listen(field, "keydown", ((e: KeyboardEvent) => {
			if (e.key === "Enter" && !e.isComposing) {
				e.preventDefault();
				nav.findNext(e.shiftKey ? -1 : 1);
			}
		}) as EventListener);
		listen(get("#scrim"), "click", () => nav.closeSheet());
		listen(window, "resize", syncOutlineButton);
		// The reading position survives a change of the page's width, such as a page zoom: the block at
		// the reading line stays there, and a current Find match stays in view. A scroll that the
		// reflow itself causes, before the width is seen to change, does not move the kept position.
		let kept = position(),
			keptWidth = page.clientWidth;
		listen(
			page,
			"scroll",
			() => {
				app.toggleAttribute("data-scrolled", page.scrollTop > 2);
				nav.updateCurrent();
				const now = position();
				if (page.clientWidth === keptWidth) kept = now;
				controller.state({ scroll: { blockStart: now.blockStart, offsetY: now.offsetY } });
			},
			{ passive: true },
		);
		const reflow = new ResizeObserver(() => {
			if (page.clientWidth === keptWidth) return;
			keptWidth = page.clientWidth;
			// A page read from its start stays at its start.
			if (kept.scrollTop <= 1) page.scrollTop = 0;
			else restore(kept);
			if (app.hasAttribute("data-find")) revealCurrentMatch();
			kept = position();
		});
		reflow.observe(page);
		off.push(() => reflow.disconnect());
		// The Source field scrolls by itself. It reports the same states as the page.
		const sourceField = document.querySelector<HTMLElement>('[data-role="source-input"]');
		if (sourceField)
			listen(
				sourceField,
				"scroll",
				() => {
					app.toggleAttribute("data-scrolled", sourceField.scrollTop > 2);
					nav.updateCurrent();
				},
				{ passive: true },
			);
		const grip = get("#grip");
		let drag: { pointerId: number; width?: number } | undefined;
		listen(grip, "pointerdown", ((e: PointerEvent) => {
			if (drag) return;
			grip.setPointerCapture(e.pointerId);
			drag = { pointerId: e.pointerId };
			app.setAttribute("data-resizing", "");
		}) as EventListener);
		listen(grip, "pointermove", ((e: PointerEvent) => {
			if (drag?.pointerId !== e.pointerId || !grip.hasPointerCapture(e.pointerId)) return;
			const width = e.clientX - app.getBoundingClientRect().left;
			app.dataset.outline = width < 120 ? "closed" : "open";
			drag.width = Math.min(width, app.clientWidth * 0.45);
			setWidth(drag.width, false);
		}) as EventListener);
		const endResize: EventListener = (event) => {
			if (!drag || drag.pointerId !== (event as PointerEvent).pointerId) return;
			const { width } = drag;
			drag = undefined;
			app.removeAttribute("data-resizing");
			if (width !== undefined) setWidth(width);
		};
		listen(grip, "pointerup", endResize);
		listen(grip, "pointercancel", endResize);
		listen(grip, "dblclick", () => setWidth(252));
		listen(grip, "keydown", ((e: KeyboardEvent) => {
			if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
			e.preventDefault();
			const width = Number(grip.getAttribute("aria-valuenow")) + (e.key === "ArrowRight" ? 16 : -16);
			app.dataset.outline = width < 120 ? "closed" : "open";
			setWidth(width);
		}) as EventListener);
		off.push(
			controller.on("document", (payload) => {
				outlineSettings(payload.settings);
				pendingPosition = (payload.position as { blockStart: number; offsetY: number } | undefined) ?? null;
				history = [];
				cursor = -1;
				drawBack();
				nav.closeFind();
				filter.value = "";
			}),
			controller.on("view", () => {
				nav.rebuild();
				nav.refreshFind();
				if (pendingPosition) {
					const restored = pendingPosition;
					pendingPosition = null;
					restore({ ...restored, scrollTop: 0 });
					const { blockStart, offsetY } = position();
					controller.state({ scroll: { blockStart, offsetY } });
				}
				kept = position();
			}),
			controller.on("settings", outlineSettings),
		);
		return nav;
	};
})();
