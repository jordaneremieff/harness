(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get, icon } = api.uiDOM;
	const TEXT_INPUTS = new Set(["text", "search", "url", "email", "tel", "password"]);
	// The page commands of the document surface. A factory keeps each command a small function.
	api.createCommands = (parts) => {
		const {
			controller,
			reading,
			source,
			sourceUI,
			navigation,
			views,
			ask,
			editField,
			notice,
			toast,
			hostCommand,
			textField,
			doc,
			copyPassage,
			closeTopLayer,
			standing,
			toggleExplorer,
			keepLibrary,
			trashLibrary,
		} = parts;
		// The history of the document, or the history of a focused text field of the page.
		function historyStep(kind: "undo" | "redo", whole: boolean) {
			if (!whole && editField(kind)) return;
			const result = controller[kind]();
			if (result?.status === "blocked")
				notice("A later edit overlaps this change. The document stays as it is.", "warn");
		}
		function copyMarkdown() {
			if (!controller.doc) return;
			void hostCommand("copy", { text: controller.doc.source }).then((reply) => {
				if (reply !== undefined) toast("Copied Markdown");
			});
		}
		// The revision that a comparison starts from: the base of a draft, or the previous revision.
		function reviewBase(args: Record<string, unknown>) {
			const draft = controller.payload?.meta.kind === "draft" || controller.payload?.meta.capturedSource;
			return { against: args.against ?? (draft ? "base" : "previous") };
		}
		// Each page command, by name. A command closes over the arguments of its call.
		function commands(args: Record<string, unknown>): Record<string, () => void> {
			const view = (name: string) => () => views.show(name, args);
			return {
				toggleExplorer: () => toggleExplorer?.(),
				find: () => navigation.find(args),
				replace: () => navigation.find({ ...args, replace: true }),
				findNext: () => navigation.findNext(1),
				findPrevious: () => navigation.findNext(-1),
				// The Source field has the history of the document, not the history of a text field.
				undo: () => historyStep("undo", !!args.document),
				redo: () => historyStep("redo", !!args.document),
				askSelection: () => askSelection(),
				askDocument: () => ask.open(),
				copyMarkdown,
				copyPassage,
				open: () => views.open(),
				showReview: () => views.show("review", reviewBase(args)),
				showDetails: view("details"),
				// Without an argument the command passes between Read and Source.
				showSource: () => sourceUI.toggle(typeof args.shown === "boolean" ? args.shown : undefined),
				save: () => void sourceUI.save(),
				keep: () => {
					if (!keepLibrary?.()) standing.keep();
				},
				trash: () => {
					if (!trashLibrary?.()) standing.trash();
				},
				inspectImage: view("image"),
				imageZoom: () => views.imageZoom(String(args.mode ?? "fit")),
				back: () => navigation.back(),
				forward: () => navigation.back(true),
				latest: () => void hostCommand("showLatest"),
				selectAll,
				escape: () => {
					if (!closeTopLayer()) void hostCommand("returnFocus");
				},
			};
		}
		function command(name: string, args: Record<string, unknown> = {}) {
			commands(args)[name]?.();
		}
		function askSelection() {
			const selected = reading.selection();
			if (selected) ask.open(selected);
			else toast("Select text to ask about it.");
		}
		function selectAll() {
			const field = textField();
			if (field) return field.select();
			if (source.shown) return source.selectAll();
			const range = document.createRange();
			range.selectNodeContents(doc);
			const selected = getSelection();
			selected?.removeAllRanges();
			selected?.addRange(range);
		}

		return command;
	};

	api.createUI = (host, controller, reading, source) => {
		// The commands exist after the parts of the page; the controls call them when a person acts.
		let command: ReturnType<typeof api.createCommands>;
		const app = get("#app"),
			page = get("#page"),
			doc = get("#doc"),
			bar = get(".bar"),
			notices = get("#notices"),
			strip = get("#seltools");
		const off: (() => void)[] = [];
		let toastTimer: ReturnType<typeof setTimeout> | undefined,
			tipTimer: ReturnType<typeof setTimeout> | undefined,
			selection: ReaderSelection | null = null,
			disposed = false;
		const title = button("Document menu", "", () => get("#docmenu").togglePopover(), { className: "title" });
		title.id = "b-title";
		title.setAttribute("aria-haspopup", "menu");
		title.setAttribute("aria-controls", "docmenu");
		const glyph = el("span", { class: "kind", id: "kind", "data-kind": "published" }, icon("doc")),
			name = el("span", { class: "name", id: "doc-title" }, "Markdown Reader");
		title.replaceChildren(glyph, name, icon("chev"));
		const status = el("button", { type: "button", class: "status", "data-role": "status", "aria-live": "polite" });
		const connection = el("button", {
			type: "button",
			class: "status connection",
			"data-role": "connection",
			"aria-live": "polite",
		});
		connection.hidden = true;
		const undo = button("Undo", "undo", () => command("undo", { document: true }), { iconOnly: true, key: "cmd+Z" }),
			redo = button("Redo", "redo", () => command("redo", { document: true }), { iconOnly: true, key: "cmd+shift+Z" });
		undo.id = "b-undo";
		redo.id = "b-redo";
		const history = el("span", { class: "history-controls" }, undo, redo);
		const find = button("Find", "search", () => command("find"), { iconOnly: true, key: "cmd+F" });
		find.id = "b-find";
		const appearance = button("Text and appearance", "text", () => get("#viewpanel").togglePopover(), {
			iconOnly: true,
			className: "btn-i hide-narrow",
		});
		appearance.id = "b-view";
		const askButton = button("Ask the agent", "ask", () => get("#activity").togglePopover(), {
			iconOnly: true,
			key: "cmd+option+M",
			className: "btn-i agent",
		});
		askButton.id = "b-ask";
		bar.append(title, el("span", { class: "spacer" }), status, connection, history, find, appearance, askButton);
		function listen(
			target: EventTarget,
			type: string,
			handler: EventListener,
			options?: AddEventListenerOptions | boolean,
		) {
			target.addEventListener(type, handler, options);
			off.push(() => target.removeEventListener(type, handler, options));
		}
		let headingBlocks: ReaderMappedBlock[] | undefined,
			headingRows: ReaderHeading[] = [];
		function sourceHeadingText(block: ReaderMappedBlock) {
			return controller.doc?.source.slice(block.start, block.end).replace(/^#{1,6}\s+|\s+#+$/gu, "") ?? "";
		}
		function headingRow(block: ReaderMappedBlock, nodes: Map<string, HTMLElement>): ReaderHeading[] {
			const matches = /^heading([1-6])$/.exec(block.type);
			if (!matches) return [];
			const heading = nodes.get(block.key)?.querySelector("h1,h2,h3,h4,h5,h6");
			return [
				{
					level: Number(matches[1]),
					text: heading?.textContent?.replace(/\s+/g, " ").trim() || sourceHeadingText(block),
					anchor: heading?.id ?? block.key,
					start: block.start,
				},
			];
		}
		function headings(): ReaderHeading[] {
			if (headingBlocks === controller.blocks) return headingRows;
			headingBlocks = controller.blocks;
			// The page's blocks by key, from one pass: a document with thousands of headings finds each at once.
			const nodes = new Map<string, HTMLElement>();
			for (const node of doc.querySelectorAll<HTMLElement>("[data-block]")) {
				const key = node.dataset.block;
				if (key !== undefined && !nodes.has(key)) nodes.set(key, node);
			}
			headingRows = controller.blocks.flatMap((block) => headingRow(block, nodes));
			return headingRows;
		}
		async function hostCommand(name: string, args: Record<string, unknown> = {}) {
			try {
				return await host.request("command", { name, args });
			} catch (error) {
				notice(`The action did not complete: ${String(error)}`, "warn");
				return undefined;
			}
		}
		function toast(text: string, action?: { label: string; run: () => void }) {
			clearTimeout(toastTimer);
			const box = get("#toast");
			box.replaceChildren(el("span", {}, text));
			if (action) box.append(button(action.label, "", action.run));
			box.hidden = false;
			if (!document.documentElement.hasAttribute("data-check-mode"))
				toastTimer = setTimeout(() => {
					box.hidden = true;
				}, 2000);
		}
		function removeNotice(id?: string) {
			for (const child of [...notices.children]) if ((child as HTMLElement).dataset.noticeId === id) child.remove();
		}
		// A repeated notice updates its count instead of stacking; at most three show.
		function repeatNotice(key: string) {
			const same = [...notices.children].find((child) => (child as HTMLElement).dataset.noticeKey === key) as
				| HTMLElement
				| undefined;
			if (!same) return false;
			const count = Number(same.dataset.count ?? "1") + 1;
			same.dataset.count = String(count);
			const tag = same.querySelector(".count") ?? el("span", { class: "count" });
			tag.textContent = `×${count}`;
			same.querySelector(".tx")?.after(tag);
			notices.append(same);
			return true;
		}
		const noticeIcons: Record<string, string> = { agent: "spark", draft: "pen" };
		function noticeTone(tone: string) {
			return tone === "warning" ? "warn" : tone;
		}
		function notice(text: string, tone = "info", actions: { label: string; run: () => void }[] = [], id?: string) {
			if (id) removeNotice(id);
			const key = `${tone}\u0000${text}`;
			if (repeatNotice(key)) return;
			while (notices.children.length >= 3) notices.firstElementChild?.remove();
			const item = el(
				"div",
				{ class: "notice", "data-role": "notice", "data-tone": noticeTone(tone), role: "status" },
				icon(noticeIcons[tone] ?? "info"),
				el("span", { class: "tx" }, text),
			);
			item.dataset.noticeKey = key;
			if (id) item.dataset.noticeId = id;
			item.append(noticeControls(item, actions));
			notices.append(item);
		}
		function noticeControls(item: HTMLElement, actions: { label: string; run: () => void }[]) {
			const controls = el("span", { class: "acts" });
			for (const action of actions.slice(0, 2))
				controls.append(
					button(action.label, "", () => {
						action.run();
						item.remove();
					}),
				);
			controls.append(button("Dismiss notice", "x", () => item.remove(), { iconOnly: true }));
			return controls;
		}
		const context: ReaderUIContext = {
			host,
			controller,
			reading,
			app,
			page,
			doc,
			headings,
			command: (name, args) => command(name, args),
			hostCommand,
			toast,
			notice,
			removeNotice,
			source,
			onMenuOpen: () => hideSelection(),
			clearSelection() {
				getSelection()?.removeAllRanges();
				selection = null;
				hideSelection();
			},
		};
		let tabs: ReaderTabsUI | undefined;
		const explorer = api.createExplorer({
			host,
			app,
			hasContents: true,
			toast,
			notice,
			removeNotice,
			hostCommand,
			onSync(open, available) {
				tabs?.syncExplorer(open, available);
			},
			onFocusReturn() {
				page.focus({ preventScroll: true });
			},
		});
		tabs = api.createTabs({
			host,
			hostCommand,
			onToggleExplorer: () => explorer.toggle(),
		});
		tabs.syncExplorer(explorer.state.open, explorer.available);
		const navigation = api.createNavigation(context, { closeDrawer: () => explorer.closeDrawer() }),
			codeViews = api.createCodeViews(context, { onChange: () => navigation.refreshFind() }),
			ask = api.createAskUI(context, navigation),
			views = api.createViewsUI(context, navigation, { focusLibrary: () => explorer.focus("library") }),
			contextMenu = api.createContextMenu(context, (id, c) => runMenu(id, c));
		// Read and Source, Save and the draft state.
		const sourceUI = api.createSourceUI(context, navigation, status),
			// The path of the document, Copy path and the save state.
			locationUI = api.createLocationUI(context, () => sourceUI.dirty),
			// Keep and Move to Trash, and the standing on the place line.
			standingUI = api.createStandingUI(context);
		context.standing = standingUI;
		// The commands close over the parts above, so they exist after them.
		command = api.createCommands({
			controller,
			reading,
			source,
			sourceUI,
			navigation,
			views,
			ask,
			editField,
			notice,
			toast,
			hostCommand,
			textField,
			doc,
			copyPassage,
			closeTopLayer,
			standing: standingUI,
			toggleExplorer: () => explorer.toggle(),
			keepLibrary: () => {
				if (!explorer.library.hasFocus()) return false;
				explorer.library.keepSelected();
				return true;
			},
			trashLibrary: () => {
				if (document.activeElement?.id !== "library-list") return false;
				explorer.library.trashSelected();
				return true;
			},
		});
		context.command = command;
		context.reveal = (node) => codeViews.reveal(node);
		context.annotationAt = (x, y) => ask.annotationAt(x, y);
		const findbar = get(".find");
		bar.insertBefore(findbar, bar.querySelector(".spacer"));
		function showKind() {
			const meta = controller.payload?.meta;
			if (!meta) return;
			const copy = meta.capturedSource && controller.lock === "writing",
				kind = copy ? "draft" : String(meta.kind ?? "published");
			const title = String(meta.title ?? "Untitled");
			name.textContent = title + (copy ? " (copy)" : "");
			document.title = title;
			glyph.dataset.kind = { localFile: "file" }[kind] ?? kind;
			glyph.replaceChildren(
				icon({ draft: "pen", file: "file", localFile: "file", response: "response", published: "doc" }[kind] ?? "doc"),
			);
			app.toggleAttribute("data-copy", !!copy);
			copyNotice(!!copy);
		}
		function copyNotice(copy: boolean) {
			if (copy)
				notice(
					"You are writing in a copy. The captured source stays as it was.",
					"draft",
					[
						{
							label: "Show original",
							run: () => {
								views.show("review", { against: "base" });
							},
						},
					],
					"captured-copy",
				);
			else removeNotice("captured-copy");
		}
		function statusLabel(node: HTMLElement, glyph: string, label: string, description: string) {
			node.title = description;
			node.setAttribute("aria-label", description);
			node.replaceChildren(icon(glyph), el("span", { class: "save-word" }, label));
		}
		listen(status, "click", () => notice(status.title, "info", [], "save-detail"));
		listen(connection, "click", () => notice(connection.title, "info", [], "connection-detail"));
		function surfaceState() {
			app.dataset.mode = controller.lock;
			showKind();
			hideSelection();
		}
		function historyLabel(
			description: { origin: "person" | "agent" | "history"; blockStart: number } | null,
			verb: string,
		) {
			if (!description) return verb;
			const section = headings().findLast((h) => h.start <= description.blockStart)?.text ?? "this passage";
			const change =
				description.origin === "agent"
					? "the agent's change"
					: description.origin === "person"
						? "your edit"
						: "the change";
			return `${verb} ${change} in ${section}`;
		}
		function historyState() {
			// Undo and Redo are edits: Read shows no history controls.
			const next = controller.nextHistory(),
				reading = controller.lock === "reading";
			undo.disabled = reading || !next.undo;
			redo.disabled = reading || !next.redo;
			undo.dataset.tip = historyLabel(next.undo, "Undo");
			redo.dataset.tip = historyLabel(next.redo, "Redo");
			undo.setAttribute("aria-label", undo.dataset.tip);
			redo.setAttribute("aria-label", redo.dataset.tip);
			// Idle controls take no room.
			history.classList.toggle("idle", reading);
		}
		function copyPassage() {
			const selected = reading.selection() ?? selection;
			if (!selected || !controller.doc) {
				toast("Select a passage first");
				return;
			}
			const meta: Record<string, unknown> = controller.payload?.meta ?? {},
				source = controller.doc.source,
				first = source.slice(0, selected.start).split(/\r\n|\r|\n/u).length,
				last = source.slice(0, selected.end).split(/\r\n|\r|\n/u).length,
				section = headings()
					.filter((h) => h.start <= selected.start)
					.map((h) => h.text)
					.join(" › ");
			const ref = `Source: ${String(meta.documentId ?? meta.shortId ?? "document")}, revision ${String(meta.revision ?? "draft")}, digest ${String(meta.digest ?? "not supplied")}\n${section ? `${section}\n` : ""}Source lines ${first}–${last}; UTF-16 ${selected.start}–${selected.end}`;
			void hostCommand("copy", { text: `${selected.text}\n\n${ref}` });
			toast("Copied passage with source");
		}
		function hideSelection() {
			strip.removeAttribute("data-open");
		}
		// Read takes no edit: Edit opens Source at the selection or at a passage.
		function editInSource(range?: ReaderRange) {
			const opened = sourceUI.edit(range);
			hideSelection();
			return opened;
		}
		function selectionButtons(selected: ReaderSelection) {
			const askSelected = button("Ask", "spark", () => ask.open(selected), { className: "ask" });
			askSelected.dataset.tip = "Ask about the selection";
			askSelected.dataset.key = "cmd+D";
			strip.replaceChildren(
				askSelected,
				el("span", { class: "sep" }),
				button("Copy with source", "copy", copyPassage, { className: "copy-selection" }),
			);
			if (source.shown) return;
			const edit = button("Edit", "pen", () => editInSource(selected), { className: "selection-edit" });
			edit.dataset.tip = "Edit in Source";
			edit.dataset.key = "cmd+E";
			strip.append(edit);
		}
		// A selection above the bar or below the page has no place for its tools.
		function offPage(rect: DOMRect) {
			return rect.bottom < api.uiDOM.chromeBottom() || rect.top > app.getBoundingClientRect().bottom;
		}
		function selectionRect() {
			const s = getSelection();
			if (!s?.rangeCount || !doc.contains(s.getRangeAt(0).commonAncestorContainer)) return undefined;
			return s.getRangeAt(0).getBoundingClientRect();
		}
		function selectionTools(selected: ReaderSelection | null) {
			selection = selected;
			// Selecting is the most common edit in Source, so no strip floats over it there: Ask stays on
			// its key and the bar, Copy with source in the menus.
			if (!selected || contextMenu.isOpen() || source.shown) return hideSelection();
			const rect = selectionRect();
			if (!rect || offPage(rect)) return hideSelection();
			const box = app.getBoundingClientRect();
			selectionButtons(selected);
			strip.setAttribute("data-open", "");
			strip.dataset.ctx = controller.blocks.some((b) => b.start <= selected.start && b.end >= selected.end)
				? "rendered"
				: "multi";
			const place = api.uiLogic.stripPlacement(
				{
					top: rect.top - box.top,
					bottom: rect.bottom - box.top,
					left: rect.left - box.left,
					right: rect.right - box.left,
				},
				{ width: strip.offsetWidth, height: strip.offsetHeight },
				{ width: box.width, height: box.height, top: api.uiDOM.chromeBottom() - box.top },
			);
			strip.style.left = `${place.left}px`;
			strip.style.top = `${place.top}px`;
			strip.dataset.side = place.side;
		}
		// A focused text field, such as an Ask card's message, keeps the editing keys of a native field:
		// Undo, Redo and Select All act on its text and leave the document as it is.
		// A text field of the page with its own editing history. The Source field is the document
		// itself: its Undo, Redo and Select All belong to the page history and the source editor.
		function textField() {
			const active = document.activeElement;
			if (active instanceof HTMLTextAreaElement) return active.dataset.role === "source-input" ? null : active;
			return active instanceof HTMLInputElement && TEXT_INPUTS.has(active.type) ? active : null;
		}
		// Each text field of the page keeps its own Undo and Redo. The Source field's typing belongs
		// to the page history, which WebKit's single history also holds.
		const fieldHistory = api.createFieldHistory();
		function recordFieldInput(field: HTMLInputElement | HTMLTextAreaElement, kind: string) {
			fieldHistory.record(field, kind);
		}
		function editField(name: "undo" | "redo") {
			const field = textField();
			if (!field) return false;
			fieldHistory.step(field, name);
			return true;
		}
		// Escape closes the topmost layer: menus over the page, then views.
		function closeTopLayer() {
			if (contextMenu.close()) return true;
			const menus = [...document.querySelectorAll<HTMLElement>("[popover]:popover-open")];
			for (const layer of menus) layer.hidePopover();
			if (menus.length) return true;
			// Source is the last layer above the page: Escape returns to Read before the terminal.
			return (
				views.close() ||
				ask.close() ||
				explorer.closeDrawer() ||
				navigation.closeFind() ||
				(source.shown && sourceUI.toggle(false))
			);
		}
		// Actions of the page's context menu. Clipboard actions use the host, as the keys' own
		// clipboard does through WebKit, so the page shows no paste permission prompt.
		async function clipboardText() {
			const reply = (await hostCommand("readClipboard")) as { text?: string } | undefined;
			return typeof reply?.text === "string" ? reply.text : null;
		}
		function copyText(text: string, done = "Copied") {
			if (!text) return;
			void hostCommand("copy", { text });
			toast(done);
		}
		function replaceInput(field: HTMLInputElement | HTMLTextAreaElement, text: string, inputType: string) {
			field.focus({ preventScroll: true });
			field.setRangeText(text, field.selectionStart ?? 0, field.selectionEnd ?? 0, "end");
			field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType, data: text }));
		}
		async function inputAction(id: string, field: HTMLInputElement | HTMLTextAreaElement) {
			const selected = field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0);
			const actions: Record<string, () => void | Promise<void>> = {
				selectAll: () => field.select(),
				copy: () => copyText(selected),
				cut: () => {
					copyText(selected, "Cut");
					replaceInput(field, "", "deleteByCut");
				},
				paste: async () => {
					const text = await clipboardText();
					if (text !== null) replaceInput(field, text, "insertFromPaste");
				},
			};
			const action = actions[id];
			if (!action) return false;
			await action();
			return true;
		}
		function inspectionImage(target: Element, anchor: HTMLAnchorElement | null) {
			if (!anchor) return target.closest<HTMLElement>("img[data-image]");
			if (!anchor.getAttribute("href")?.startsWith("reader-action:inspect-image/")) return null;
			if (anchor.classList.contains("img-open")) return anchor.querySelector<HTMLElement>("img[data-image]");
			if (anchor.classList.contains("img-inspect")) return anchor.closest<HTMLElement>("[data-image]");
			return null;
		}
		function followLink(link: HTMLAnchorElement) {
			const href = link.getAttribute("href") ?? "";
			if (!href.startsWith("#")) {
				void hostCommand("openLink", { href });
				return;
			}
			let id: string;
			try {
				id = decodeURIComponent(href.slice(1));
			} catch {
				return;
			}
			const target = doc.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
			if (target instanceof HTMLElement) navigation.jumpElement(target);
		}
		function copyBlockSource(block: HTMLElement | null) {
			const data = controller.blocks.find((b) => b.key === block?.dataset.block);
			if (data && controller.doc)
				copyText(controller.doc.source.slice(data.start, data.end), "Copied table as Markdown");
		}
		async function runMenu(id: string, c: ReaderMenuContext) {
			// The Source field also takes the document actions that apply to its selection.
			if (c.input && (await inputAction(id, c.input))) return;
			const actions: Record<string, () => void | Promise<void>> = {
				ask: () => ask.open(c.selection),
				askDocument: () => ask.open(),
				openAnnotation: () => {
					ask.openAt(c.point.x, c.point.y);
				},
				copy: () => copyText(getSelection()?.toString() ?? ""),
				copyPassage: () => copyPassage(),
				openLink: () => {
					if (c.link) followLink(c.link);
				},
				copyLink: () => copyText(c.link?.getAttribute("href") ?? "", "Copied link address"),
				inspectImage: () => views.show("image", { index: Number(c.image?.dataset.image ?? 0) }),
				copyImageText: () => copyText(c.image?.getAttribute("alt") || c.image?.getAttribute("aria-label") || ""),
				copyCode: () => {
					const hit = document.elementFromPoint(c.point.x, c.point.y);
					if (!hit || !codeViews.copy(hit))
						c.block?.querySelector<HTMLButtonElement>('[data-role="code-copy"]')?.click();
				},
				copyTable: () => copyBlockSource(c.block),
				find: () => command("find"),
				editInSource: () => {
					const block = controller.blocks.find((b) => b.key === c.block?.dataset.block);
					editInSource(c.selection ?? (block ? { start: block.start, end: block.start } : undefined));
				},
			};
			await actions[id]?.();
		}
		function claims() {
			for (const node of doc.querySelectorAll<HTMLElement>("[data-claim-label]")) {
				node.removeAttribute("data-claim-label");
				node.classList.remove("agent-claimed");
			}
			const ranges: Range[] = [];
			for (const claim of controller.claims.values())
				ranges.push(...claim.ranges.flatMap((range) => paintClaim(range, claim.label)));
			reading.highlight("agent-claim", ranges);
			// Source shows the same claimed passages, and keeps the same hold against them.
			source.markClaims([...controller.claims.values()].flatMap((claim) => claim.ranges));
		}
		function paintClaim(range: ReaderRange, label?: string): Range[] {
			const block = [...doc.children].find(
				(n) =>
					Number((n as HTMLElement).dataset.start) <= range.start &&
					Number((n as HTMLElement).dataset.end) >= range.start,
			) as HTMLElement | undefined;
			if (!block) return [];
			block.classList.add("agent-claimed");
			block.dataset.claimLabel = label ?? "Agent is working here";
			const painted = document.createRange();
			painted.selectNodeContents(block);
			return [painted];
		}
		listen(strip, "pointerdown", (event) => event.preventDefault());
		function runAction(cond: unknown, fn: () => void) {
			if (!cond) return false;
			fn();
			return true;
		}
		const plainMeta = (e: KeyboardEvent) => e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
		function handleExplorerKey(event: KeyboardEvent) {
			if (!plainMeta(event)) return false;
			const actions: Record<string, () => boolean> = {
				k: () => runAction(explorer.library.hasFocus(), () => explorer.library.keepSelected()),
				backspace: () =>
					runAction(document.activeElement?.id === "library-list", () => explorer.library.trashSelected()),
				a: () => explorer.library.selectAll(),
				f: () => runAction(document.activeElement?.closest("#explorer"), () => explorer.focusFilter()),
			};
			return actions[event.key.toLowerCase()]?.() ?? false;
		}
		const EMPTY_COMMANDS = new Set(["open", "toggleExplorer", "escape"]);
		function dispatchKeyCommand(event: KeyboardEvent, isEmpty: boolean) {
			const target = event.target as HTMLElement | null,
				input = !target?.closest('[data-role="source-input"]') && !!target?.closest("input,textarea,select");
			if (event.key === "Escape" && target instanceof HTMLInputElement && target.value && target.closest("#explorer"))
				return false;
			const found = api.uiLogic.keyCommand(event, { input });
			if (!found || (isEmpty && !EMPTY_COMMANDS.has(found.name))) return false;
			command(found.name, found.args);
			return true;
		}
		function onDocumentKeyDown(event: KeyboardEvent) {
			if (event.defaultPrevented) return;
			const isEmpty = app.dataset.view === "empty";
			const handled =
				handleExplorerKey(event) ||
				runAction(!isEmpty && locationUI.matches(event), () => void locationUI.copy()) ||
				dispatchKeyCommand(event, isEmpty);
			if (handled) {
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		}
		listen(document, "keydown", onDocumentKeyDown as EventListener, true);
		listen(page, "scroll", () => hideSelection(), { passive: true });
		listen(
			doc,
			"click",
			((event: MouseEvent) => {
				const target = event.target as Element;
				const anchor = target.closest<HTMLAnchorElement>("a");
				const index = Number(inspectionImage(target, anchor)?.dataset.image || NaN);
				if (Number.isSafeInteger(index) && index >= 0) {
					event.preventDefault();
					event.stopImmediatePropagation();
					views.show("image", { index });
					return;
				}
				const link = target.closest<HTMLAnchorElement>('a[href^="#"]');
				if (link) {
					event.preventDefault();
					event.stopImmediatePropagation();
					followLink(link);
				}
			}) as EventListener,
			true,
		);
		listen(
			document,
			"beforeinput",
			((event: InputEvent) => {
				const field = event.target;
				if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) || field !== textField())
					return;
				if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
					event.preventDefault();
					editField(event.inputType === "historyUndo" ? "undo" : "redo");
					return;
				}
				recordFieldInput(field, event.inputType);
			}) as EventListener,
			true,
		);
		listen(document, "pointerover", ((event: PointerEvent) => {
			const target = (event.target as Element).closest<HTMLElement>("[data-tip]");
			if (!target) return;
			clearTimeout(tipTimer);
			tipTimer = setTimeout(
				() => {
					const tip = get("#tip"),
						r = target.getBoundingClientRect();
					tip.replaceChildren(el("span", {}, target.dataset.tip ?? ""));
					if (target.dataset.key) tip.append(el("kbd", {}, api.uiDOM.keys(target.dataset.key)));
					tip.hidden = false;
					tip.style.left = `${Math.max(8, Math.min(r.left, innerWidth - tip.offsetWidth - 8))}px`;
					tip.style.top = `${Math.min(innerHeight - tip.offsetHeight - 8, r.bottom + 7)}px`;
				},
				document.documentElement.hasAttribute("data-check-mode") ? 0 : 550,
			);
		}) as EventListener);
		// Hover help leaves with the pointer, and with a change of the window's size or zoom, which
		// would leave it placed for the old layout.
		const hideTip = () => {
			clearTimeout(tipTimer);
			get("#tip").hidden = true;
		};
		listen(document, "pointerout", hideTip);
		listen(window, "resize", hideTip);
		off.push(
			controller.on("lock", () => {
				surfaceState();
				historyState();
				sourceUI.sync();
			}),
			controller.on("history", historyState),
			controller.on("change", (change) => {
				if (!change.historyAction) return;
				const description = { origin: change.origin, blockStart: change.edits[0]?.start ?? 0 };
				toast(historyLabel(description, change.historyAction === "redo" ? "Redid" : "Undid"));
			}),
			controller.on("selection", selectionTools),
			controller.on("view", () => {
				codeViews.decorate();
				claims();
			}),
			controller.on("agentOperations", () => sourceUI.sync()),
			controller.on("claims", claims),
			controller.on("ack", showKind),
			controller.on("documentMetadata", showKind),
			controller.on("command", (m) => command(m.name, m.args)),
			controller.on("settings", (patch) => explorer.applySettings(patch)),
			controller.on("error", (error) => notice(`The reader did not complete the change: ${String(error)}`, "warn")),
			controller.on("notice", (m) => {
				if (m.actions?.some((action) => action.id === "releaseHold")) ask.noteHeld();
				notice(
					m.text,
					m.tone,
					m.actions?.map((action) => ({
						label: action.label,
						run: () => {
							if (action.id === "releaseHold") ask.letAgentChange();
							else void hostCommand(action.id);
						},
					})),
				);
			}),
			controller.on("document", (payload) => {
				delete app.dataset.view;
				app.dataset.surface = controller.lock === "writing" ? "source" : "read";
				bar.hidden = false;
				const placeLine = document.getElementById("place-line");
				if (placeLine) {
					placeLine.hidden = false;
					api.uiDOM.holdPlaceLine(placeLine);
				}
				get("#empty-state").hidden = true;
				explorer.applySettings(payload.settings);
				notices.replaceChildren();
				selection = null;
				sourceUI.reset();
				codeViews.decorate();
			}),
		);
		function showEmpty() {
			views.close();
			ask.close();
			navigation.closeFind();
			if (source.shown) source.hide();
			delete app.dataset.replace;
			delete app.dataset.find;
			app.dataset.view = "empty";
			app.dataset.surface = "empty";
			bar.hidden = true;
			const placeLine = document.getElementById("place-line");
			if (placeLine) {
				placeLine.hidden = true;
				api.uiDOM.holdPlaceLine(placeLine);
			}
			get("#empty-state").hidden = false;
			notices.replaceChildren();
			document.title = "Markdown Reader";
		}
		// A page and an executable from different installs cannot work together. The page says so in
		// place of the reader and stops.
		function refuseVersion() {
			document.body.replaceChildren(
				el(
					"main",
					{ class: "version-refused", role: "alert", "data-role": "version-refused" },
					el("p", {}, "The reader was updated. Close this pane, or quit Markdown Reader, and open it again."),
				),
			);
		}
		let activeTab: PaneTabPayload | undefined;
		context.promotePreview = () => {
			if (activeTab?.preview) void hostCommand("tabKeep", { id: activeTab.id });
		};
		off.push(
			host.on("pane", (value) => {
				const pane = value as unknown as PaneMessage;
				activeTab = pane.tabs.find((tab) => tab.active);
				tabs?.update(pane.tabs, pane.explorerAvailable);
			}),
			host.on("empty", showEmpty),
			host.on("versionRefused", refuseVersion),
			host.on("connectionState", (value) => {
				const { detail } = value as { detail: string };
				removeNotice("connection-detail");
				statusLabel(connection, "link", detail, `Conversation: ${detail}`);
				connection.hidden = false;
			}),
			controller.on("saveState", (msg) => {
				sourceUI.saved(msg);
				removeNotice("save-detail");
				if (msg.state === "conflict")
					notice(
						msg.detail ?? "Save stopped because of a conflict. Your changes stay in this draft as unsaved.",
						"warn",
						[{ label: "Show other version", run: () => views.open() }],
						"conflict",
					);
				else removeNotice("conflict");
			}),
		);
		historyState();
		return {
			command,
			dispose() {
				if (disposed) return;
				disposed = true;
				for (const fn of off) fn();
				navigation.dispose();
				codeViews.dispose();
				contextMenu.dispose();
				ask.dispose();
				views.dispose();
				sourceUI.dispose();
				locationUI.dispose();
				standingUI.dispose();
				tabs?.dispose();
				explorer.dispose();
				clearTimeout(toastTimer);
				clearTimeout(tipTimer);
			},
		};
	};
})();
