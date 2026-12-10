(() => {
	const root = globalThis as unknown as { reader: ReaderNamespace; readerDeferBoot?: boolean };
	const api = root.reader;
	const { element: el, icon, get } = api.uiDOM;
	const model = api.libraryModel;
	const NARROW = 560;
	const SCOPES: [LibraryScope, string][] = [
		["inbox", "Inbox"],
		["kept", "Kept"],
		["drafts", "Drafts"],
		["trash", "Trash"],
	];
	const KIND_ICONS: Record<string, string> = { published: "doc", response: "response", file: "file", draft: "pen" };
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

	/** An icon-only bar control. Its hover help names the action and its key. */
	function barButton(label: string, image: string, key: string, run: () => void) {
		const b = el(
			"button",
			{ type: "button", class: "btn-i", "aria-label": label, title: key ? `${label} (${key})` : label },
			icon(image),
		);
		b.addEventListener("click", run);
		return b;
	}
	/** A button with words, for the actions over the preview. */
	function textButton(label: string, image: string, run: () => void) {
		const b = el("button", { type: "button", class: "text-b" }, icon(image), el("span", {}, label));
		b.addEventListener("click", run);
		return b;
	}

	api.bootLibrary = (provided) => {
		const host = provided ?? api.createNativeHost(),
			app = get("#app"),
			bar = get(".bar"),
			filter = get<HTMLInputElement>("#library-filter"),
			scopes = get("#scopes"),
			sortButton = get<HTMLButtonElement>("#b-sort"),
			note = get("#library-note"),
			listBox = get("#library-list"),
			head = get("#preview-head"),
			previewScroll = get("#preview-scroll"),
			previewState = get("#preview-state"),
			renderer = api.createBlockRenderer(get("#preview")),
			notices = api.createProjectNotices(get("#library-notices")),
			off: (() => void)[] = [];
		let place: LibraryPlace = { scope: "inbox", sort: "updated", selected: null },
			listing: LibraryListing | null = null,
			search: LibrarySearch | null = null,
			entries: LibraryEntry[] = [],
			selection: LibrarySelection = { keys: [], anchor: -1, focus: -1 },
			preview: LibraryPreview | null = null,
			zoom: ReaderZoom = { level: 1, canIn: true, canOut: true },
			listTicket = 0,
			searchTicket = 0,
			previewTicket = 0,
			searchTimer: ReturnType<typeof setTimeout> | undefined,
			previewTimer: ReturnType<typeof setTimeout> | undefined,
			toastTimer: ReturnType<typeof setTimeout> | undefined,
			busy = false;

		function listen(target: EventTarget, type: string, handler: EventListener) {
			target.addEventListener(type, handler);
			off.push(() => target.removeEventListener(type, handler));
		}
		function toast(text: string, action?: { label: string; run: () => void }) {
			clearTimeout(toastTimer);
			const box = get("#toast");
			box.replaceChildren(el("span", {}, text));
			if (action) box.append(api.uiDOM.button(action.label, "", action.run));
			box.hidden = false;
			if (!document.documentElement.hasAttribute("data-check-mode"))
				toastTimer = setTimeout(() => {
					box.hidden = true;
				}, 2400);
		}
		async function hostCommand(name: string, args: Record<string, unknown> = {}) {
			try {
				return await host.request("command", { name, args });
			} catch (error) {
				notices.show("action", `The action did not complete: ${message(error)}`, "warn");
				return undefined;
			}
		}

		// The rows of the list: the documents of the scope whose titles hold the filter, then the
		// matches in their text under "In text". Only the rows in view are in the page.
		const list = api.createProjectList(
			listBox,
			drawEntry,
			(index) => {
				const entry = entries[index];
				return entry.type === "head" ? "head" : `${entry.type}:${model.key(entry.row)}`;
			},
			(index) => entries[index].type,
		);
		off.push(() => list.dispose());
		const selected = () => new Set(selection.keys);
		const rowOf = (key: string) =>
			entries.find(
				(entry): entry is Exclude<LibraryEntry, { type: "head" }> =>
					entry.type !== "head" && model.key(entry.row) === key,
			)?.row;
		/** The selected stored documents, with their standing as listed. */
		function selectedStored(): { id: string; standing: LibraryStanding }[] {
			return selection.keys.flatMap((key) => {
				const row = rowOf(key);
				return row && "standing" in row ? [{ id: row.id, standing: row.standing }] : [];
			});
		}
		function tile(kind: string) {
			return el("span", { class: "tile", "data-kind": kind, "aria-hidden": "true" }, icon(KIND_ICONS[kind] ?? "doc"));
		}
		function ageOf(row: LibraryRow) {
			if (!model.stored(row)) return model.age(row.age, Date.now());
			return model.age(place.sort === "read" ? row.readAt : row.updatedAt, Date.now());
		}
		type RowEntry = Exclude<LibraryEntry, { type: "head" }>;
		/** The title and, under it, the quiet line of a row, or the excerpt of a match in text. */
		function rowText(entry: RowEntry) {
			const under =
				entry.type === "match"
					? el("span", { class: "excerpt" }, entry.row.excerpt.text)
					: el("span", { class: "meta" }, model.meta(entry.row));
			return el("span", { class: "text" }, el("span", { class: "name" }, entry.row.title || "Untitled"), under);
		}
		/** The right column: the age, or the line of a match, then the Kept mark. */
		function rowSide(entry: RowEntry) {
			const age = entry.type === "match" ? `line ${entry.row.excerpt.line}` : ageOf(entry.row),
				kept = "standing" in entry.row && entry.row.standing === "kept";
			return el(
				"span",
				{ class: "side" },
				el("span", { class: "age" }, age),
				kept ? el("span", { class: "kept", "aria-label": "Kept" }, icon("keep")) : "",
			);
		}
		function drawEntry(index: number) {
			const entry = entries[index];
			if (entry.type === "head") return el("div", { class: "library-group", role: "presentation" }, entry.text);
			const key = model.key(entry.row),
				row = el(
					"div",
					{
						class: "library-row",
						role: "option",
						id: `library-row-${index}`,
						"data-index": String(index),
						"data-kind": entry.row.kind,
						["id" in entry.row ? "data-id" : "data-ref"]: key,
						"aria-selected": String(selected().has(key)),
					},
					tile(entry.row.kind),
					rowText(entry),
					rowSide(entry),
				);
			row.toggleAttribute("data-active", index === selection.focus);
			return row;
		}
		function showList() {
			entries = model.entries(listing?.rows ?? [], filter.value, search);
			list.set(entries.length);
			listBox.setAttribute(
				"aria-activedescendant",
				selection.focus >= 0 && selection.focus < entries.length ? `library-row-${selection.focus}` : "",
			);
			showNote();
			showEmpty();
		}
		function showNote() {
			const lines = [
				listing ? model.boundLine(listing) : "",
				search && filter.value.trim() ? model.searchLine(search) : "",
			];
			const text = lines.filter(Boolean).join(" ");
			note.textContent = text;
			note.hidden = !text;
		}
		const EMPTY: Record<LibraryScope, string> = {
			inbox: "No documents in Inbox. New publications and captures arrive here.",
			kept: "No kept documents. Keep a document to find it here.",
			drafts: "No drafts.",
			trash: "Trash is empty.",
		};
		function showEmpty() {
			const empty = listBox.querySelector(".library-empty");
			if (entries.length || !listing) return empty?.remove();
			const text = filter.value.trim() ? "No documents match." : EMPTY[place.scope];
			if (empty) empty.textContent = text;
			else listBox.append(el("p", { class: "library-empty" }, text));
		}
		function showScopes() {
			scopes.replaceChildren(
				...SCOPES.map(([scope, label]) => {
					const b = el(
						"button",
						{
							type: "button",
							class: "scope",
							role: "tab",
							"data-scope": scope,
							"aria-selected": String(place.scope === scope),
						},
						el("span", { class: "lbl" }, label),
						el("span", { class: "count" }, listing ? listing.counts[scope].toLocaleString("en-AU") : ""),
					);
					b.addEventListener("click", () => void enterScope(scope));
					return b;
				}),
			);
			sortButton.replaceChildren(icon("sort"), el("span", {}, place.sort === "read" ? "Last read" : "Last update"));
			sortButton.setAttribute("aria-label", `Sorted by ${place.sort === "read" ? "last read" : "last update"}`);
		}

		// Reading the listing. A later read wins over one still in flight.
		async function load(keep: { keys: string[]; focus: number } | null = null) {
			const ticket = ++listTicket;
			try {
				const result = (await host.request("query", {
					kind: "library",
					scope: place.scope,
					sort: place.sort,
				})) as unknown as LibraryListing;
				if (ticket !== listTicket) return;
				listing = result;
				listBox.setAttribute("data-loaded", place.scope);
				document.querySelector("#place-state")?.removeAttribute("data-error");
				notices.remove("listing");
				const label = result.store.label;
				get("#doc-title").textContent = "Library";
				get("#b-title").setAttribute("aria-label", `Library of ${label}`);
				showScopes();
				showList();
				restore(keep);
				if (filter.value.trim()) scheduleSearch(0);
			} catch (error) {
				if (ticket !== listTicket) return;
				notices.show("listing", `The Library could not be read: ${message(error)}`, "warn", [
					{ label: "Try again", run: () => void load(keep) },
				]);
			}
		}
		const indexOfKey = (key: string) =>
			entries.findIndex((entry) => entry.type !== "head" && model.key(entry.row) === key);
		/** After a new listing, keeps the selection that is still listed, else the row at the same place. */
		function restore(keep: { keys: string[]; focus: number } | null) {
			const wanted = keep ? keep.keys : [place.selected].filter((key): key is string => !!key),
				indices = wanted.map(indexOfKey).filter((index) => index >= 0);
			if (indices.length) {
				const focus = keep && indices.includes(keep.focus) ? keep.focus : indices[0];
				return choose({ keys: indices.map((i) => model.key((entries[i] as RowEntry).row)), anchor: focus, focus });
			}
			// With no saved selection the first row is chosen, so its document shows beside the list.
			choose(near(keep ? keep.focus : 0));
		}
		/** The row at the place of a row that left the list, or no selection when the list is empty. */
		function near(focus: number): LibrarySelection {
			const at = model.nearest(entries, focus);
			return at >= 0 ? model.select(entries, selection, at, "one") : { keys: [], anchor: -1, focus: -1 };
		}

		// A text search of the scope, a moment after the filter stops changing.
		function scheduleSearch(delay = 250) {
			clearTimeout(searchTimer);
			const text = filter.value.trim();
			if (!text) {
				search = null;
				++searchTicket;
				return;
			}
			searchTimer = setTimeout(() => void runSearch(text.slice(0, 200)), delay);
		}
		async function runSearch(text: string) {
			const ticket = ++searchTicket;
			try {
				const result = (await host.request("query", {
					kind: "librarySearch",
					scope: place.scope,
					text,
				})) as unknown as LibrarySearch;
				if (ticket !== searchTicket) return;
				search = result;
				listBox.setAttribute("data-searched", text);
				const keep = { keys: selection.keys, focus: selection.focus };
				showList();
				restore(keep);
			} catch (error) {
				if (ticket === searchTicket)
					notices.show("search", `The text search did not complete: ${message(error)}`, "warn");
			}
		}

		// The selection: one row, or several for Keep, Move to Trash and Restore together.
		function choose(next: LibrarySelection) {
			selection = next;
			place.selected = selectedStored().length === 1 && next.keys.length === 1 ? next.keys[0] : null;
			list.redraw();
			if (next.focus >= 0) list.reveal(next.focus);
			listBox.setAttribute("aria-activedescendant", next.focus >= 0 ? `library-row-${next.focus}` : "");
			showHead();
			schedulePreview();
		}
		function focusedRow(): LibraryRow | LibrarySearchRow | undefined {
			const entry = entries[selection.focus];
			return entry && entry.type !== "head" && selection.keys.includes(model.key(entry.row)) ? entry.row : undefined;
		}

		// The head over the preview: the title and the actions in words. Keep and Trash act only
		// when every selected row is a stored document.
		function headAction(id: string, label: string, image: string, tip: string, run: () => void) {
			const b = textButton(label, image, run);
			b.id = id;
			b.title = tip;
			return b;
		}
		function standingActions(): HTMLElement[] {
			const rows = selectedStored();
			if (rows.length !== selection.keys.length) return [];
			return [keepAction(model.keepAction(rows)), trashAction(model.trashAction(rows))].filter(
				(b): b is HTMLButtonElement => !!b,
			);
		}
		function keepAction(keep: "keep" | "unkeep" | null) {
			if (!keep) return null;
			const label = keep === "unkeep" ? "Kept" : "Keep",
				b = headAction("a-keep", label, "keep", "Keep (⌘K)", () => void standing(keep));
			b.classList.add("keep");
			b.setAttribute("aria-pressed", String(keep === "unkeep"));
			return b;
		}
		function trashAction(trash: "trash" | "restore" | null) {
			if (!trash) return null;
			const label = trash === "restore" ? "Restore" : "Move to Trash";
			return headAction("a-trash", label, trash, `${label} (⌘⌫)`, () => void standing(trash));
		}
		function showHead() {
			const focused = focusedRow(),
				count = selection.keys.length;
			head.hidden = !count;
			if (!count) return head.replaceChildren();
			const actions = standingActions();
			if (count === 1 && focused) actions.push(headAction("a-open", "Open", "open", "Open (return)", openFocused));
			head.replaceChildren(
				el(
					"h2",
					{ class: "library-title", id: "preview-title" },
					count > 1 ? `${count} documents selected` : focused?.title || "Untitled",
				),
				el("div", { class: "library-actions", role: "group", "aria-label": "Actions" }, ...actions),
			);
		}

		// The preview: the focused stored document rendered read-only as in Read.
		function schedulePreview() {
			clearTimeout(previewTimer);
			const row = focusedRow();
			if (!row || selection.keys.length !== 1 || !("id" in row)) return showPreview(null, row);
			if (preview?.document.id === row.id) return placeLine();
			previewTimer = setTimeout(() => void readPreview(row.id), 60);
		}
		async function readPreview(id: string) {
			const ticket = ++previewTicket;
			try {
				const result = (await host.request("query", {
					kind: "libraryPreview",
					document: id,
				})) as unknown as LibraryPreview;
				if (ticket !== previewTicket) return;
				notices.remove("preview");
				showPreview(result);
			} catch (error) {
				if (ticket !== previewTicket) return;
				showPreview(null);
				notices.show("preview", `The document could not be read: ${message(error)}`, "warn");
			}
		}
		function showPreview(next: LibraryPreview | null, row?: LibraryRow | LibrarySearchRow) {
			++previewTicket;
			const changed = next?.document.id !== preview?.document.id;
			preview = next;
			if (next) renderer.place(next.blocks);
			else renderer.clear();
			const doc = get("#preview");
			if (next) doc.dataset.document = next.document.id;
			else delete doc.dataset.document;
			if (changed) previewScroll.scrollTop = 0;
			previewState.hidden = !!next || !row;
			previewState.textContent =
				row && !("id" in row) ? "A draft opens in the reader. Open it to read and edit it." : "";
			placeLine();
		}

		// The place line: the stored document's path, which is the Copy path control, and its state.
		const location = get<HTMLButtonElement>("#b-copy-path"),
			path = get("#location"),
			state = get("#place-state");
		let refit: ReturnType<typeof setTimeout> | undefined;
		const fit = new ResizeObserver(() => {
			clearTimeout(refit);
			refit = setTimeout(() => {
				api.uiDOM.fitPath(path);
				api.uiDOM.holdPlaceLine(path.closest<HTMLElement>(".place-line") ?? path);
			}, 0);
		});
		fit.observe(location.parentElement ?? location);
		fit.observe(state);
		off.push(() => fit.disconnect());
		function split(absolute: string) {
			const parts = absolute.split("/"),
				keep = Math.min(2, parts.length),
				end = parts.slice(-keep).join("/");
			return { head: absolute.slice(0, Math.max(0, absolute.length - end.length)), end };
		}
		function placeLine() {
			const shown = preview?.document,
				words = shown
					? [`Revision ${shown.revision}`, model.standingWords(shown.standing)].filter(Boolean).join(" · ")
					: "";
			location.disabled = !shown;
			location.hidden = !shown && !listing;
			location.setAttribute("aria-label", shown ? `Copy path ${shown.path}` : "Copy path");
			location.title = "Copy path (⌥⌘C)";
			state.replaceChildren(...(words ? [el("span", {}, words)] : []));
			state.dataset.standing = shown?.standing ?? "";
			const { head: dir, end } = shown ? split(shown.path) : { head: "", end: listing?.store.label ?? "" };
			api.uiDOM.fitPath(path, dir, end);
		}
		async function copyPath() {
			const shown = preview?.document;
			if (shown && (await hostCommand("copy", { text: shown.path })) !== undefined) toast("Copied path");
		}
		location.addEventListener("click", () => void copyPath());

		// Keep, Move to Trash and Restore, on the selected documents.
		async function standing(action: LibraryStandingAction, ids = selectedStored().map((row) => row.id)) {
			if (busy || !ids.length) return;
			busy = true;
			const keep = { keys: selection.keys, focus: selection.focus };
			try {
				const reply = (await hostCommand("setStanding", { documents: ids, action })) as
					| { status: "ok"; results: { document: string; standing: LibraryStanding }[] }
					| { status: "error"; message: string }
					| undefined;
				if (reply && applied(reply)) {
					announce(action, ids);
					await load(keep);
				}
			} finally {
				busy = false;
			}
		}
		function applied(
			reply:
				| { status: "ok"; results: { document: string; standing: LibraryStanding }[] }
				| { status: "error"; message: string },
		) {
			if (reply.status === "error") {
				notices.show("standing", reply.message, "warn");
				return false;
			}
			notices.remove("standing");
			const own = reply.results.find((r) => r.document === preview?.document.id);
			if (preview && own) preview.document.standing = own.standing;
			return true;
		}
		function announce(action: LibraryStandingAction, ids: string[]) {
			const many = ids.length > 1 ? `${ids.length} documents ` : "";
			const words: Record<LibraryStandingAction, string> = {
				keep: `${many}Kept`,
				unkeep: `${many}Back in Inbox`,
				trash: `${many}Moved to Trash`,
				restore: `${many}Restored`,
			};
			toast(
				words[action].replace(/^(\d+ documents )(\w)/u, (_, n: string, c: string) => n + c.toLowerCase()),
				action === "trash" ? { label: "Undo", run: () => void standing("restore", ids) } : undefined,
			);
		}
		function keepSelected() {
			const rows = selectedStored(),
				action = model.keepAction(rows);
			if (action && rows.length === selection.keys.length) void standing(action);
			else if (rows.some((row) => row.standing === "trash")) toast("Restore these documents to keep them.");
		}
		function trashSelected() {
			const rows = selectedStored(),
				action = model.trashAction(rows);
			if (action && rows.length === selection.keys.length) void standing(action);
		}

		// Opening: a stored document becomes the document proper, with Back to Library; a draft opens
		// as a draft.
		function openFocused() {
			const row = focusedRow();
			if (!row) return;
			if ("id" in row) {
				const from: LibraryPlace = { scope: place.scope, sort: place.sort, selected: row.id };
				void hostCommand("openDocument", { document: row.id, from });
			} else void hostCommand("open", { ref: row.ref });
		}

		// Scope, order and filter.
		async function enterScope(scope: LibraryScope) {
			if (place.scope === scope) return;
			place = { ...place, scope, selected: null };
			search = null;
			++searchTicket;
			listing = null;
			entries = [];
			list.set(0);
			choose({ keys: [], anchor: -1, focus: -1 });
			showScopes();
			await load();
		}
		sortButton.addEventListener("click", () => {
			place = { ...place, sort: place.sort === "read" ? "updated" : "read" };
			showScopes();
			void load({ keys: selection.keys, focus: selection.focus });
		});
		filter.addEventListener("input", () => {
			search = null;
			++searchTicket;
			showList();
			restore({ keys: selection.keys, focus: -1 });
			scheduleSearch();
		});
		const FILTER_KEYS: Record<string, () => void> = {
			ArrowDown() {
				if (!entries.length) return;
				listBox.focus();
				if (selection.focus < 0) move(0, false);
			},
			Enter() {
				if (selection.focus < 0) move(0, false);
				openFocused();
			},
		};
		filter.addEventListener("keydown", (event) => {
			if (event.isComposing) return;
			const run = FILTER_KEYS[event.key];
			if (run) {
				event.preventDefault();
				run();
			} else if (event.key === "Escape" && filter.value) {
				event.preventDefault();
				event.stopPropagation();
				filter.value = "";
				filter.dispatchEvent(new Event("input"));
			}
		});

		// The list takes the pointer and the keys of a list: a click selects, Command adds or
		// removes, Shift extends; a double click opens.
		function indexOf(event: Event) {
			const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".library-row");
			return row ? Number(row.dataset.index) : -1;
		}
		listBox.addEventListener("click", (event) => {
			const index = indexOf(event);
			if (index < 0) return;
			const mode = event.shiftKey ? "range" : event.metaKey ? "toggle" : "one";
			choose(model.select(entries, selection, index, mode));
			listBox.focus({ preventScroll: true });
			if (mode === "one" && narrow()) closeDrawer();
		});
		listBox.addEventListener("dblclick", (event) => {
			if (indexOf(event) >= 0) openFocused();
		});
		/** Moves the focus to the next document row from `index` in `step`'s direction. */
		function rowFrom(index: number, step: number) {
			let at = index;
			while (at >= 0 && at < entries.length && entries[at].type === "head") at += step;
			return at >= 0 && at < entries.length ? at : -1;
		}
		function move(index: number, extend: boolean) {
			const step = index < selection.focus ? -1 : 1,
				at = rowFrom(Math.max(0, Math.min(entries.length - 1, index)), step);
			if (at < 0) return;
			choose(model.select(entries, selection, at, extend ? "range" : "one"));
		}
		const LIST_KEYS: Record<string, (extend: boolean) => void> = {
			ArrowDown: (extend) => move(selection.focus + 1, extend),
			ArrowUp: (extend) => move(Math.max(0, selection.focus - 1), extend),
			Home: (extend) => move(0, extend),
			End: (extend) => move(entries.length - 1, extend),
			PageDown: (extend) => move(selection.focus + list.page(), extend),
			PageUp: (extend) => move(Math.max(0, selection.focus - list.page()), extend),
		};
		listBox.addEventListener("keydown", (event) => {
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			const run = LIST_KEYS[event.key];
			if (run) {
				event.preventDefault();
				run(event.shiftKey);
			} else if (event.key === "Enter") {
				event.preventDefault();
				openFocused();
			}
		});
		function selectAll() {
			const field = document.activeElement;
			if (field instanceof HTMLInputElement) return field.select();
			const keys = entries.flatMap((entry) => (entry.type === "head" ? [] : [model.key(entry.row)]));
			choose({ keys: [...new Set(keys)], anchor: rowFrom(0, 1), focus: Math.max(selection.focus, rowFrom(0, 1)) });
		}

		// The panel is docked beside the preview, and a drawer over it in a narrow window.
		const narrow = () => app.clientWidth < NARROW;
		const panelButton = barButton("Library panel", "outline", "⌃⌘S", togglePanel);
		panelButton.id = "b-outline";
		panelButton.setAttribute("aria-controls", "panel");
		panelButton.setAttribute("aria-pressed", "true");
		function panelShown() {
			return narrow() ? app.dataset.drawer === "open" : app.dataset.outline !== "closed";
		}
		function togglePanel() {
			if (!narrow()) app.dataset.outline = app.dataset.outline === "closed" ? "open" : "closed";
			else if (!closeDrawer()) openDrawer();
			panelButton.setAttribute("aria-pressed", String(panelShown()));
		}
		function openDrawer() {
			app.dataset.drawer = "open";
			listBox.focus({ preventScroll: true });
			panelButton.setAttribute("aria-pressed", String(panelShown()));
		}
		function closeDrawer() {
			if (app.dataset.drawer !== "open") return false;
			delete app.dataset.drawer;
			panelButton.setAttribute("aria-pressed", String(panelShown()));
			previewScroll.focus({ preventScroll: true });
			return true;
		}
		/** With nothing selected, a narrow window shows the list rather than an empty preview. */
		function offerList() {
			if (!selection.keys.length && narrow() && app.dataset.drawer !== "open") openDrawer();
		}
		get("#scrim").addEventListener("click", () => closeDrawer());

		// The bar: the panel, the title and its menu, and Text and appearance.
		const title = el(
			"button",
			{ type: "button", class: "title", id: "b-title", "aria-haspopup": "menu", "aria-controls": "docmenu" },
			el("span", { class: "kind", "data-kind": "library" }, icon("library")),
			el("span", { class: "name", id: "doc-title" }, "Library"),
			icon("chev"),
		);
		title.addEventListener("click", () => {
			drawMenu();
			get("#docmenu").togglePopover();
		});
		const viewButton = barButton("Text and appearance", "text", "", () => {
			drawViewPanel();
			get("#viewpanel").togglePopover();
		});
		viewButton.id = "b-view";
		bar.append(panelButton, title, el("span", { class: "spacer" }), viewButton);
		function menuItem(label: string, image: string, run: () => void, meta = "") {
			const b = el(
				"button",
				{ type: "button", class: "item", role: "menuitem" },
				icon(image),
				el("span", { class: "lbl" }, label),
				meta ? el("span", { class: "meta" }, meta) : "",
			);
			b.addEventListener("click", () => {
				get("#docmenu").hidePopover();
				run();
			});
			return b;
		}
		function drawMenu() {
			get("#docmenu").replaceChildren(
				menuItem("Text and appearance…", "text", () => {
					drawViewPanel();
					get("#viewpanel").showPopover();
				}),
				el("div", { class: "sep" }),
				menuItem("Return to terminal", "terminal", () => void hostCommand("returnFocus"), "esc"),
			);
		}

		// Text and appearance, saved through the host like the reader's own settings.
		function applySettings(patch: Record<string, unknown>) {
			const html = document.documentElement;
			if (patch.zoom) {
				zoom = patch.zoom as ReaderZoom;
				api.uiDOM.showZoom(get("#viewpanel"), zoom);
			}
			if (typeof patch.appearance === "string") html.dataset.theme = patch.appearance;
			if (typeof patch.darkTheme === "string") html.dataset.dark = patch.darkTheme;
		}
		function saveSettings(patch: Record<string, unknown>) {
			applySettings(patch);
			void hostCommand("saveSettings", { patch });
			drawViewPanel();
		}
		function section(heading: string, ...children: Node[]) {
			return el("section", { class: "set-sec" }, el("h3", { class: "set-head" }, heading), ...children);
		}
		function choice(
			role: "button" | "radio",
			pressed: boolean,
			run: () => void,
			attributes: Record<string, string>,
			...children: Node[]
		) {
			const b = el(
				"button",
				{ type: "button", ...attributes, [role === "radio" ? "aria-checked" : "aria-pressed"]: String(pressed) },
				...children,
			);
			if (role === "radio") b.setAttribute("role", "radio");
			b.addEventListener("click", run);
			return b;
		}
		function drawViewPanel() {
			const html = document.documentElement,
				modes = el("div", { class: "seg seg-fill", role: "group", "aria-label": "Appearance" }),
				flavours = el("div", { class: "swatches", role: "radiogroup", "aria-label": "Dark theme" });
			for (const [mode, image] of [
				["system", "system"],
				["light", "sun"],
				["dark", "moon"],
			])
				modes.append(
					choice(
						"button",
						(html.dataset.theme ?? "system") === mode,
						() => saveSettings({ appearance: mode }),
						{ class: "seg-b" },
						icon(image),
						el("span", {}, mode[0].toUpperCase() + mode.slice(1)),
					),
				);
			for (const [flavour, name] of [
				["frappe", "Frappé"],
				["macchiato", "Macchiato"],
				["mocha", "Mocha"],
			])
				flavours.append(
					choice(
						"radio",
						(html.dataset.dark ?? "frappe") === flavour,
						() => saveSettings({ darkTheme: flavour }),
						{ class: "swatch", "data-flavour": flavour, "data-ctp-dark": flavour },
						el(
							"span",
							{ class: "sw-preview", "aria-hidden": "true" },
							el("span", { class: "sw-aa" }, "Aa"),
							el("span", { class: "sw-dots" }, el("i", {}), el("i", {}), el("i", {})),
						),
						el("span", { class: "sw-name" }, name),
					),
				);
			get("#viewpanel").replaceChildren(
				section("Appearance", modes),
				section("Dark theme", flavours, el("p", { class: "set-note" }, "Light appearance uses Latte.")),
				section(
					"Text",
					api.uiDOM.zoomRow(zoom, (step) => void hostCommand("zoom", { step })),
				),
			);
		}

		// Keys. Typing in a field stays there; the command keys work everywhere.
		function escapeKey() {
			if (closeDrawer()) return;
			if (document.querySelector(":popover-open")) return;
			void hostCommand("returnFocus");
		}
		function chord(event: KeyboardEvent) {
			const mods = [event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift", event.metaKey && "meta"];
			const key =
				event.altKey && /^(Key|Digit)/u.test(event.code)
					? event.code
					: event.key.length === 1
						? event.key.toLowerCase()
						: event.key;
			return [...mods.filter(Boolean), key].join("+");
		}
		const inField = () => !!document.activeElement?.closest("input, textarea, select");
		const KEYS: Record<string, () => unknown> = {
			"meta+k": keepSelected,
			"meta+Backspace": () => (inField() ? false : trashSelected()),
			"meta+f": () => {
				filter.focus();
				filter.select();
			},
			"meta+a": () => (inField() ? false : selectAll()),
			"alt+meta+KeyC": () => (preview ? copyPath() : undefined),
			"ctrl+meta+s": togglePanel,
			Escape: escapeKey,
		};
		function typeToFilter(event: KeyboardEvent) {
			const command = event.metaKey || event.ctrlKey || event.altKey;
			if (command || event.key.length !== 1 || event.key === " ") return false;
			if ((event.target as HTMLElement | null)?.closest("input, textarea, select, [popover]")) return false;
			if (narrow() && app.dataset.drawer !== "open") openDrawer();
			filter.focus();
			filter.value += event.key;
			filter.dispatchEvent(new Event("input"));
			return true;
		}
		listen(document, "keydown", ((event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			const run = KEYS[chord(event)],
				handled = run ? run() : typeToFilter(event);
			if (handled !== false) event.preventDefault();
		}) as EventListener);
		// Each text field keeps its own Undo and Redo.
		const fieldHistory = api.createFieldHistory();
		listen(document, "beforeinput", ((event: InputEvent) => {
			if (event.target !== filter) return;
			if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") {
				fieldHistory.record(filter, event.inputType);
				return;
			}
			event.preventDefault();
			fieldHistory.step(filter, event.inputType === "historyUndo" ? "undo" : "redo");
		}) as EventListener);

		// The panel's width, as on the project page.
		const grip = get("#grip"),
			panelWidth = Number.parseFloat(getComputedStyle(app).getPropertyValue("--outline-w"));
		grip.setAttribute("aria-valuenow", String(panelWidth));
		function setWidth(width: number) {
			const value = Math.round(Math.max(240, Math.min(460, width)));
			app.style.setProperty("--outline-w", `${value}px`);
			grip.setAttribute("aria-valuenow", String(value));
		}
		let dragging: number | null = null;
		grip.addEventListener("pointerdown", (event) => {
			event.preventDefault();
			dragging = event.pointerId;
			grip.setPointerCapture(event.pointerId);
			app.toggleAttribute("data-resizing", true);
		});
		grip.addEventListener("pointermove", (event) => {
			if (dragging === event.pointerId) setWidth(event.clientX - app.getBoundingClientRect().left);
		});
		const stop = () => {
			dragging = null;
			app.removeAttribute("data-resizing");
		};
		grip.addEventListener("pointerup", stop);
		grip.addEventListener("pointercancel", stop);
		grip.addEventListener("dblclick", () => setWidth(panelWidth));
		grip.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			event.preventDefault();
			setWidth(Number(grip.getAttribute("aria-valuenow")) + (event.key === "ArrowRight" ? 16 : -16));
		});

		// Messages from the host.
		function receivePlace(next: LibraryPlace) {
			const scopeChanged = next.scope !== place.scope;
			place = { ...next };
			if (scopeChanged) {
				listing = null;
				search = null;
				entries = [];
				list.set(0);
			}
			showScopes();
			void load(next.selected ? { keys: [next.selected], focus: -1 } : null).then(offerList);
		}
		function receiveStanding(m: { documentKey: string; standing: LibraryStanding }) {
			const id = model.documentOf(m.documentKey);
			if (id && preview?.document.id === id) {
				preview.document.standing = m.standing;
				placeLine();
			}
			void load({ keys: selection.keys, focus: selection.focus });
		}
		function command(name: string, args: Record<string, unknown>) {
			const actions: Record<string, () => unknown> = {
				applySettings: () => applySettings(args),
				find: () => KEYS["meta+f"](),
				selectAll,
				toggleOutline: togglePanel,
				escape: escapeKey,
			};
			actions[name]?.();
		}
		function refuseVersion() {
			document.body.replaceChildren(
				el(
					"main",
					{ class: "version-refused", role: "alert", "data-role": "version-refused" },
					el("p", {}, "The reader was updated. Close this pane, or quit Markdown Reader, and open it again."),
				),
			);
		}
		off.push(
			host.on("library", (m) => receivePlace(m as unknown as LibraryPlace)),
			host.on("standing", (m) => receiveStanding(m as { documentKey: string; standing: LibraryStanding })),
			host.on("command", (m) => {
				const c = m as { name: string; args?: Record<string, unknown> };
				command(c.name, c.args ?? {});
			}),
			host.on("versionRefused", refuseVersion),
		);
		// Another reader or an agent may change the store while the window is in the background.
		listen(window, "focus", () => {
			if (listing) void load({ keys: selection.keys, focus: selection.focus });
		});

		showScopes();
		placeLine();
		host.send("ready");
		return {
			host,
			dispose() {
				clearTimeout(searchTimer);
				clearTimeout(previewTimer);
				clearTimeout(toastTimer);
				for (const fn of off) fn();
				off.length = 0;
				host.dispose();
			},
		};
	};
	if (!root.readerDeferBoot) api.bootLibrary();
})();
