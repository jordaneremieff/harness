(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get, icon } = api.uiDOM;
	const TEXT_INPUTS = new Set(["text", "search", "url", "email", "tel", "password"]);
	// The page commands of the document surface. A factory keeps each command a small function.
	api.createCommands = (parts) => {
		const {
			controller,
			editor,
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
		} = parts;
		// The lock that a page command asks for, or the other lock when it names none.
		function setLock(requested: unknown) {
			const named = requested === "reading" || requested === "writing";
			// With the Source editor, Read and Source take the place of the lock.
			if (sourceUI?.capable) {
				const shown = named ? requested === "writing" : undefined;
				return sourceUI.toggle(shown);
			}
			const other: "reading" | "writing" = controller.lock === "reading" ? "writing" : "reading";
			controller.setLock(named ? (requested as "reading" | "writing") : other);
		}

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
				// With the Source editor, Read and Source take the place of the lock.
				toggleLock: () => setLock(args.lock),
				toggleOutline: () => navigation.toggleOutline(),
				find: () => navigation.find(args),
				replace: () => navigation.find({ ...args, replace: true }),
				findNext: () => navigation.findNext(1),
				findPrevious: () => navigation.findNext(-1),
				// The Source field has the history of the document, not the history of a text field.
				undo: () => historyStep("undo", !!args.document),
				redo: () => historyStep("redo", !!args.document),
				format: () => {
					if (controller.lock === "writing") editor.format(args as { command: string; level?: number });
				},
				askSelection: () => askSelection(),
				askDocument: () => ask.open(),
				copyMarkdown,
				copyPassage,
				open: () => views.open(),
				showReview: () => views.show("review", reviewBase(args)),
				showDetails: view("details"),
				showSource: () => showSource(),
				save: () => void sourceUI?.save(),
				showLibrary: view("library"),
				inspectImage: view("image"),
				imageZoom: () => views.imageZoom(String(args.mode ?? "fit")),
				zoomIn: () => views.textZoom(0.05),
				zoomOut: () => views.textZoom(-0.05),
				zoomReset: () => views.textZoom(null),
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
			const selected = editor.selection();
			if (selected) ask.open(selected);
			else toast("Select text to ask about it.");
		}
		// With the Source editor, the source is the editable surface, not a read-only view.
		function showSource() {
			if (sourceUI?.capable) sourceUI.toggle();
			else views.show("source");
		}
		function selectAll() {
			const field = textField();
			if (field) return field.select();
			if (source?.shown) return source.selectAll();
			const range = document.createRange();
			range.selectNodeContents(doc);
			const selected = getSelection();
			selected?.removeAllRanges();
			selected?.addRange(range);
		}

		return command;
	};

	api.createUI = (host, controller, editor, source) => {
		// The commands exist after the parts of the page; the controls call them when a person acts.
		let command: ReturnType<typeof api.createCommands>;
		const app = get("#app"),
			page = get("#page"),
			doc = get("#doc"),
			bar = get(".bar"),
			notices = get("#notices"),
			strip = get("#seltools");
		const off: (() => void)[] = [];
		let linkAnchor: { top: number; scrollTop: number } | null = null;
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
		const lock = button("Edit", "pen", () => command("toggleLock"), { iconOnly: true, key: "cmd+E" });
		lock.classList.add("edit-lock");
		lock.id = "b-edit";
		lock.dataset.role = "lock";
		lock.setAttribute("aria-pressed", "false");
		const outline = button("Contents", "outline", () => command("toggleOutline"), {
			iconOnly: true,
			key: "cmd+control+S",
		});
		outline.id = "b-outline";
		outline.setAttribute("aria-controls", "outline");
		outline.setAttribute("aria-pressed", "true");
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
		bar.append(
			outline,
			title,
			el("span", { class: "spacer" }),
			status,
			connection,
			history,
			lock,
			find,
			appearance,
			askButton,
		);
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
		function headingRow(block: ReaderMappedBlock): ReaderHeading[] {
			const matches = /^heading([1-6])$/.exec(block.type);
			if (!matches) return [];
			const node = doc.querySelector<HTMLElement>(`[data-block="${CSS.escape(block.key)}"]`);
			const heading = node?.querySelector("h1,h2,h3,h4,h5,h6");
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
			headingRows = controller.blocks.flatMap(headingRow);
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
			editor,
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
		const navigation = api.createNavigation(context),
			codeViews = api.createCodeViews(context, { onChange: () => navigation.refreshFind() }),
			ask = api.createAskUI(context, navigation),
			views = api.createViewsUI(context, navigation),
			contextMenu = api.createContextMenu(context, (id, c) => runMenu(id, c));
		// Read and Source, Save and the draft state, when the document has the Source editor.
		const sourceUI = source ? api.createSourceUI(context, navigation, status) : undefined,
			// The path of the document and Copy path, when the host reports where the document lives.
			locationUI = api.createLocationUI(context, () => sourceUI?.dirty);
		// The commands close over the parts above, so they exist after them.
		command = api.createCommands({
			controller,
			editor,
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
		function saveStatus(state: ReaderSaveState["state"], detail?: string) {
			const label = { saving: "Saving", saved: "Saved", retrying: "Retrying save", conflict: "Autosave stopped" }[
				state
			];
			status.dataset.state = state;
			statusLabel(status, state === "saved" ? "check" : "info", label, detail ? `${label}: ${detail}` : label);
		}
		listen(status, "click", () => notice(status.title, "info", [], "save-detail"));
		listen(connection, "click", () => notice(connection.title, "info", [], "connection-detail"));
		function lockState() {
			const writing = controller.lock === "writing";
			app.dataset.mode = controller.lock;
			lock.setAttribute("aria-pressed", String(writing));
			const label = writing ? "Done editing" : "Edit";
			lock.setAttribute("aria-label", label);
			lock.dataset.tip = label;
			lock.querySelector("svg")?.replaceWith(icon(writing ? "check" : "pen"));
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
			const next = controller.nextHistory();
			undo.disabled = !next.undo;
			redo.disabled = !next.redo;
			undo.dataset.tip = historyLabel(next.undo, "Undo");
			redo.dataset.tip = historyLabel(next.redo, "Redo");
			undo.setAttribute("aria-label", undo.dataset.tip);
			redo.setAttribute("aria-label", redo.dataset.tip);
			// Idle controls take no room; they sit left of the edit control, which therefore stays put.
			history.classList.toggle("idle", controller.lock === "reading" && !next.undo && !next.redo);
		}
		function copyPassage() {
			const selected = editor.selection() ?? selection;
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
		function editSelection(format?: string) {
			const selected = editor.selection() ?? selection;
			if (!selected) return false;
			// A host with the Source editor takes the document edits in Source, not in the block.
			if (sourceUI?.capable) return editInSource(selected);
			return editBlock(selected, format);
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
			if (source?.shown) return;
			if (controller.lock === "reading" || sourceUI?.capable) {
				strip.append(button("Edit", "pen", () => editSelection(), { className: "selection-edit" }));
				return;
			}
			if (!controller.blocks.some((b) => b.start <= selected.start && b.end >= selected.end)) return;
			for (const [format, key] of [
				["bold", "cmd+B"],
				["italic", "cmd+I"],
				["code", "cmd+shift+K"],
				["link", "cmd+K"],
			])
				strip.append(
					button(format[0].toUpperCase() + format.slice(1), format, () => editSelection(format), {
						iconOnly: true,
						key,
					}),
				);
		}
		// A selection inside one block opens that block at the selection.
		function editBlock(selected: ReaderSelection, format?: string) {
			const block = controller.blocks.find((b) => b.start <= selected.start && b.end >= selected.end);
			if (!block) return refuseBlockEdit();
			const oneOff = controller.lock === "reading",
				map = new api.exact.LineMap(controller.doc?.source.slice(block.start, block.end) ?? ""),
				at = api.sourceModel.sourceToDisplay(map, selected.start - block.start);
			const opened = editor.open(block.key, at, {
				oneOff,
				selection: { start: selected.start, end: selected.end },
			});
			if (opened && format) editor.format(format);
			if (opened) hideSelection();
			return opened;
		}
		function refuseBlockEdit() {
			toast("Select text within one block to edit it here.");
			return false;
		}
		// A selection above the bar or below the page has no place for its tools.
		function offPage(rect: DOMRect) {
			return rect.bottom < api.uiDOM.chromeBottom() || rect.top > app.getBoundingClientRect().bottom;
		}
		function editInSource(selected: ReaderSelection) {
			const opened = sourceUI?.edit(selected) ?? false;
			hideSelection();
			return opened;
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
			if (!selected || contextMenu.isOpen() || source?.shown) return hideSelection();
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
		// Each text field of the page keeps its own Undo and Redo, as a Mac text field does. WebKit
		// keeps one history for the whole page, which also holds the Source field's typing, so the
		// page records the fields' own steps. Typing runs coalesce into one step.
		type FieldState = { value: string; start: number; end: number };
		type FieldHistory = { undo: FieldState[]; redo: FieldState[]; kind: string; at: number };
		const fieldHistories = new WeakMap<HTMLInputElement | HTMLTextAreaElement, FieldHistory>();
		function fieldHistory(field: HTMLInputElement | HTMLTextAreaElement) {
			let history = fieldHistories.get(field);
			if (!history) {
				history = { undo: [], redo: [], kind: "", at: 0 };
				fieldHistories.set(field, history);
			}
			return history;
		}
		function fieldState(field: HTMLInputElement | HTMLTextAreaElement): FieldState {
			return { value: field.value, start: field.selectionStart ?? 0, end: field.selectionEnd ?? 0 };
		}
		function recordFieldInput(field: HTMLInputElement | HTMLTextAreaElement, kind: string) {
			const history = fieldHistory(field),
				now = Date.now(),
				typing = kind === "insertText" || kind === "insertCompositionText";
			if (!(typing && history.kind === kind && now - history.at < 1500)) history.undo.push(fieldState(field));
			if (history.undo.length > 200) history.undo.shift();
			history.redo.length = 0;
			history.kind = kind;
			history.at = now;
		}
		function editField(name: "undo" | "redo") {
			const field = textField();
			if (!field) return false;
			const history = fieldHistory(field),
				from = name === "undo" ? history.undo : history.redo,
				to = name === "undo" ? history.redo : history.undo,
				state = from.pop();
			if (!state) return true;
			to.push(fieldState(field));
			history.kind = "";
			field.value = state.value;
			field.setSelectionRange(state.start, state.end);
			field.dispatchEvent(new Event("input", { bubbles: true }));
			return true;
		}
		// Escape closes the topmost layer: menus over the page, then the open block, then views.
		function closeTopLayer() {
			if (contextMenu.close()) return true;
			const menus = [...document.querySelectorAll<HTMLElement>("[popover]:popover-open")];
			for (const layer of menus) layer.hidePopover();
			if (menus.length) return true;
			if (!source?.shown && controller.doc?.active) {
				editor.close();
				get("#linkcard").hidden = true;
				return true;
			}
			// Source is the last layer above the page: Escape returns to Read before the terminal.
			return (
				views.close() ||
				ask.close() ||
				navigation.closeSheet() ||
				navigation.closeFind() ||
				(source?.shown === true && sourceUI?.toggle(false) === true)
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
		function formatAction(id: string) {
			const command =
				id === "heading" ? { command: "heading", level: 2 } : id === "bodyText" ? { command: "heading", level: 0 } : id;
			if (!editor.hasCaret() && !editSelection()) return;
			editor.format(command);
		}
		function editHere(c: ReaderMenuContext) {
			const key = c.block?.dataset.block;
			if (!key) return;
			if (sourceUI?.capable) {
				const block = controller.blocks.find((b) => b.key === key);
				if (block) sourceUI.edit({ start: block.start, end: block.start });
				return;
			}
			const oneOff = controller.lock === "reading";
			const hit = document.elementFromPoint(c.point.x, c.point.y);
			if (hit && codeViews.edit(hit, { oneOff })) return;
			editor.open(key, { x: c.point.x, y: c.point.y }, { oneOff });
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
				cut: () => copyText(editor.cut() ?? "", "Cut"),
				paste: async () => {
					const text = await clipboardText();
					if (text !== null) editor.paste(text);
				},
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
				editSelection: () => void editSelection(),
				editHere: () => editHere(c),
				find: () => command("find"),
				toggleLock: () => command("toggleLock"),
			};
			const action = actions[id];
			if (action) await action();
			else formatAction(id);
		}
		function claims() {
			for (const node of doc.querySelectorAll<HTMLElement>("[data-claim-label]")) {
				node.removeAttribute("data-claim-label");
				node.classList.remove("agent-claimed");
			}
			const ranges: Range[] = [];
			for (const claim of controller.claims.values())
				ranges.push(...claim.ranges.flatMap((range) => paintClaim(range, claim.label)));
			editor.highlight("agent-claim", ranges);
			// Source shows the same claimed passages, and keeps the same hold against them.
			source?.markClaims([...controller.claims.values()].flatMap((claim) => claim.ranges));
		}
		function paintClaim(range: ReaderRange, label?: string): Range[] {
			const block = [...doc.children].find(
				(n) =>
					Number((n as HTMLElement).dataset.start) <= range.start &&
					Number((n as HTMLElement).dataset.end) >= range.start,
			) as HTMLElement | undefined;
			if (!block || block.dataset.role === "block-editor") return [];
			block.classList.add("agent-claimed");
			block.dataset.claimLabel = label ?? "Agent is working here";
			const painted = document.createRange();
			painted.selectNodeContents(block);
			return [painted];
		}
		listen(strip, "pointerdown", (event) => event.preventDefault());
		listen(
			document,
			"keydown",
			((event: KeyboardEvent) => {
				if (event.defaultPrevented) return;
				// Copy path works from each surface and each field. It takes the key before a field does.
				if (locationUI.matches(event)) {
					event.preventDefault();
					event.stopImmediatePropagation();
					void locationUI.copy();
					return;
				}
				const target = event.target as HTMLElement | null,
					// The Source field is the document itself, not a text field of the page controls.
					field = !!target?.closest('[data-role="source-input"]'),
					input = !field && !!target?.closest("input,textarea,select");
				const found = api.uiLogic.keyCommand(event, {
					writing: controller.lock === "writing" && !field,
					input,
					source: !!source?.capable,
				});
				if (!found) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				command(found.name, found.args);
			}) as EventListener,
			true,
		);
		listen(
			page,
			"scroll",
			() => {
				hideSelection();
				const card = get("#linkcard");
				if (card.hidden || !linkAnchor) return;
				const top = linkAnchor.top + linkAnchor.scrollTop - page.scrollTop;
				card.hidden = top < 50 || top + card.offsetHeight > app.clientHeight - 8;
				card.style.top = `${top}px`;
			},
			{ passive: true },
		);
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
				if (link && controller.lock === "reading") {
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
		listen(document, "pointerout", () => {
			clearTimeout(tipTimer);
			get("#tip").hidden = true;
		});
		off.push(
			controller.on("lock", () => {
				lockState();
				historyState();
				sourceUI?.sync();
			}),
			controller.on("history", historyState),
			controller.on("change", (change) => {
				get("#linkcard").hidden = true;
				if (!change.historyAction) return;
				const description = { origin: change.origin, blockStart: change.edits[0]?.start ?? 0 };
				toast(historyLabel(description, change.historyAction === "redo" ? "Redid" : "Undid"));
			}),
			controller.on("selection", selectionTools),
			controller.on("view", () => {
				codeViews.decorate();
				claims();
			}),
			controller.on("agentOperations", () => sourceUI?.sync()),
			controller.on("claims", claims),
			controller.on("ack", showKind),
			controller.on("documentMetadata", showKind),
			controller.on("command", (m) => {
				// The block editor owns native format commands; local keys still use command().
				if (m.name !== "format") command(m.name, m.args);
			}),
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
			controller.on("document", () => {
				get("#linkcard").hidden = true;
				linkAnchor = null;
				notices.replaceChildren();
				selection = null;
				if (!sourceUI?.reset()) saveStatus("saved");
				codeViews.decorate();
			}),
		);
		off.push(
			host.on("connectionState", (value) => {
				const { detail } = value as { detail: string };
				removeNotice("connection-detail");
				statusLabel(connection, "link", detail, `Conversation: ${detail}`);
				connection.hidden = false;
			}),
			controller.on("saveState", (msg) => {
				if (!sourceUI?.saved(msg)) saveStatus(msg.state, msg.detail);
				removeNotice("save-detail");
				if (msg.state === "conflict")
					notice(
						msg.detail ??
							(sourceUI?.capable
								? "Save stopped because of a conflict. Your changes stay in this draft as unsaved."
								: "Autosave stopped because of a conflict."),
						"warn",
						[{ label: "Show other version", run: () => views.open() }],
						"conflict",
					);
				else removeNotice("conflict");
			}),
			controller.on("link", (value) => {
				if (!value.href) return;
				const card = get("#linkcard");
				card.replaceChildren(
					el("span", {}, value.href),
					button("Open", "", () => {
						void hostCommand("openLink", { href: value.href });
					}),
				);
				const r = value.element.getBoundingClientRect(),
					box = app.getBoundingClientRect();
				card.hidden = false;
				card.style.left = `${Math.max(12, Math.min(r.left - box.left, box.width - card.offsetWidth - 12))}px`;
				const top = Math.max(50, r.top - box.top - card.offsetHeight - 8);
				linkAnchor = { top, scrollTop: page.scrollTop };
				card.style.top = `${top}px`;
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
				sourceUI?.dispose();
				locationUI.dispose();
				clearTimeout(toastTimer);
				clearTimeout(tipTimer);
			},
		};
	};
})();
