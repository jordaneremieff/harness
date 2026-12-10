(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const model = api.libraryModel;
	const SCOPES: [LibraryScope, string][] = [
		["inbox", "Inbox"],
		["kept", "Kept"],
		["drafts", "Drafts"],
		["repository", "Repository"],
		["trash", "Trash"],
	];
	const KIND_ICONS: Record<string, string> = {
		published: "doc",
		response: "response",
		file: "file",
		draft: "pen",
		repository: "file",
	};
	const EMPTY: Record<LibraryScope, string> = {
		inbox: "No documents in Inbox. New publications and captures arrive here.",
		kept: "No kept documents. Keep a document to find it here.",
		drafts: "No drafts.",
		repository: "No repository documents in .pi/markdown/.",
		trash: "Trash is empty.",
	};
	const REPO_REFUSAL = "Repository documents are files. Move or delete them in the folder.";
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

	api.createExplorerLibrary = (ctx) => {
		const filter = get<HTMLInputElement>("#library-filter"),
			scopes = get("#scopes"),
			sortButton = get<HTMLButtonElement>("#b-sort"),
			note = get("#library-note"),
			listBox = get("#library-list");

		let scope: LibraryScope = "inbox",
			sort: LibrarySort = "updated",
			listing: LibraryListing | null = null,
			search: LibrarySearch | null = null,
			entries: LibraryEntry[] = [],
			selection: LibrarySelection = { keys: [], anchor: -1, focus: -1 },
			activeTab: PaneTabPayload | undefined,
			listTicket = 0,
			searchTicket = 0,
			loadedOnce = false,
			busy = false,
			searchTimer: ReturnType<typeof setTimeout> | undefined,
			previewTimer: ReturnType<typeof setTimeout> | undefined;

		type RowEntry = Exclude<LibraryEntry, { type: "head" }>;

		const list = api.createProjectList(
			listBox,
			drawEntry,
			(index) => {
				const entry = entries[index];
				return entry.type === "head" ? "head" : `${entry.type}:${model.key(entry.row)}`;
			},
			(index) => entries[index].type,
		);

		const selectedSet = () => new Set(selection.keys);
		const rowOf = (key: string) =>
			entries.find((entry): entry is RowEntry => entry.type !== "head" && model.key(entry.row) === key)?.row;

		function selectedStored(): { id: string; standing: LibraryStanding }[] {
			return selection.keys.flatMap((key) => {
				const row = rowOf(key);
				return row && "standing" in row ? [{ id: row.id, standing: row.standing }] : [];
			});
		}

		function isTabActive(row: LibraryRow | LibrarySearchRow): boolean {
			if (!activeTab) return false;
			if ("id" in row && activeTab.documentId) return row.id === activeTab.documentId;
			if (row.kind === "repository" && activeTab.repositoryPath) return row.path === activeTab.repositoryPath;
			return false;
		}

		function ageOf(row: LibraryRow) {
			if (row.kind === "draft") return model.age(row.age, Date.now());
			return model.age(sort === "read" ? row.readAt : row.updatedAt, Date.now());
		}

		function tile(kind: string) {
			return el("span", { class: "tile", "data-kind": kind, "aria-hidden": "true" }, icon(KIND_ICONS[kind] ?? "doc"));
		}

		function rowText(entry: RowEntry) {
			const under =
				entry.type === "match"
					? el("span", { class: "excerpt" }, entry.row.excerpt.text)
					: el("span", { class: "meta" }, model.meta(entry.row));
			return el("span", { class: "text" }, el("span", { class: "name" }, entry.row.title || "Untitled"), under);
		}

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
			const key = model.key(entry.row);
			const attrs: Record<string, string> = {
				class: "library-row",
				role: "option",
				id: `library-row-${index}`,
				"data-index": String(index),
				"data-kind": entry.row.kind,
				"data-ref": entry.row.ref,
				"aria-selected": String(selectedSet().has(key)),
			};
			if ("id" in entry.row) attrs["data-id"] = entry.row.id;
			if (entry.row.kind === "repository") attrs["data-path"] = entry.row.path;
			const row = el("div", attrs, tile(entry.row.kind), rowText(entry), rowSide(entry));
			row.toggleAttribute("data-active", index === selection.focus);
			row.toggleAttribute("data-tab-active", isTabActive(entry.row));
			return row;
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

		function showEmpty() {
			const empty = listBox.querySelector(".library-empty");
			if (entries.length || !listing) return empty?.remove();
			const text = filter.value.trim() ? "No documents match." : EMPTY[scope];
			if (empty) empty.textContent = text;
			else listBox.append(el("p", { class: "library-empty" }, text));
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

		function showScopes() {
			scopes.replaceChildren(
				...SCOPES.map(([itemScope, label]) => {
					const b = el(
						"button",
						{
							type: "button",
							class: "scope",
							role: "tab",
							"data-scope": itemScope,
							"aria-selected": String(scope === itemScope),
						},
						el("span", { class: "lbl" }, label),
						el("span", { class: "count" }, listing ? listing.counts[itemScope].toLocaleString("en-AU") : ""),
					);
					b.addEventListener("click", () => void enterScope(itemScope));
					return b;
				}),
			);
			sortButton.replaceChildren(icon("sort"), el("span", {}, sort === "read" ? "Last read" : "Last update"));
			sortButton.setAttribute("aria-label", `Sorted by ${sort === "read" ? "last read" : "last update"}`);
		}

		const indexOfKey = (key: string) =>
			entries.findIndex((entry) => entry.type !== "head" && model.key(entry.row) === key);

		function applySelection(next: LibrarySelection, notify: boolean) {
			selection = next;
			list.redraw();
			if (next.focus >= 0) list.reveal(next.focus);
			listBox.setAttribute("aria-activedescendant", next.focus >= 0 ? `library-row-${next.focus}` : "");
			if (notify) ctx.onStateChange(false);
		}

		function restore(keep: { keys: string[]; focus: number } | null, notify = false) {
			if (!keep?.keys.length) {
				applySelection({ keys: [], anchor: -1, focus: -1 }, notify);
				return;
			}
			const indices = keep.keys.map(indexOfKey).filter((index) => index >= 0);
			if (indices.length) {
				const focus = indices.includes(keep.focus) ? keep.focus : indices[0];
				applySelection(
					{ keys: indices.map((i) => model.key((entries[i] as RowEntry).row)), anchor: focus, focus },
					notify,
				);
				return;
			}
			const at = model.nearest(entries, keep.focus);
			applySelection(
				at >= 0 ? model.select(entries, selection, at, "one") : { keys: [], anchor: -1, focus: -1 },
				notify,
			);
		}

		async function load(keep: { keys: string[]; focus: number } | null = null) {
			const ticket = ++listTicket;
			try {
				const result = (await ctx.host.request("query", {
					kind: "library",
					scope,
					sort,
				})) as unknown as LibraryListing;
				if (ticket !== listTicket) return;
				listing = result;
				loadedOnce = true;
				listBox.setAttribute("data-loaded", scope);
				ctx.removeNotice?.("library-listing");
				showScopes();
				showList();
				restore(keep, false);
				if (filter.value.trim()) scheduleSearch(0);
			} catch (error) {
				if (ticket !== listTicket) return;
				ctx.notice(
					`The Library could not be read: ${message(error)}`,
					"warn",
					[{ label: "Try again", run: () => void load(keep) }],
					"library-listing",
				);
			}
		}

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
				const result = (await ctx.host.request("query", {
					kind: "librarySearch",
					scope,
					text,
				})) as unknown as LibrarySearch;
				if (ticket !== searchTicket) return;
				search = result;
				listBox.setAttribute("data-searched", text);
				const keep = { keys: selection.keys, focus: selection.focus };
				showList();
				restore(keep, false);
			} catch (error) {
				if (ticket === searchTicket)
					ctx.notice(`The text search did not complete: ${message(error)}`, "warn", [], "library-search");
			}
		}

		function focusedRow(): LibraryRow | LibrarySearchRow | undefined {
			const entry = entries[selection.focus];
			return entry && entry.type !== "head" && selection.keys.includes(model.key(entry.row)) ? entry.row : undefined;
		}

		function previewRow(row: LibraryRow | LibrarySearchRow | undefined, immediate: boolean) {
			clearTimeout(previewTimer);
			if (!row || row.kind === "draft") return;
			const send = () => void ctx.hostCommand("explorerOpenLibrary", { ref: row.ref, preview: true });
			if (immediate) send();
			else previewTimer = setTimeout(send, 60);
		}

		function openFocused() {
			clearTimeout(previewTimer);
			const row = focusedRow();
			if (!row) return;
			ctx.closeDrawer();
			void ctx.hostCommand("explorerOpenLibrary", { ref: row.ref, preview: false });
		}

		async function standing(action: LibraryStandingAction, ids = selectedStored().map((row) => row.id)) {
			if (busy || !ids.length) return;
			busy = true;
			const keep = { keys: selection.keys, focus: selection.focus };
			try {
				const reply = (await ctx.hostCommand("setStanding", { documents: ids, action })) as
					| { status: "ok"; results: { document: string; standing: LibraryStanding }[] }
					| { status: "error"; message: string }
					| undefined;
				if (reply && reply.status === "ok") {
					ctx.removeNotice?.("library-standing");
					announce(action, ids);
					await load(keep);
				} else if (reply?.status === "error") {
					ctx.notice(reply.message, "warn", [], "library-standing");
				}
			} finally {
				busy = false;
			}
		}

		function announce(action: LibraryStandingAction, ids: string[]) {
			const many = ids.length > 1 ? `${ids.length} documents ` : "";
			const words: Record<LibraryStandingAction, string> = {
				keep: `${many}Kept`,
				unkeep: `${many}Back in Inbox`,
				trash: `${many}Moved to Trash`,
				restore: `${many}Restored`,
			};
			ctx.toast(
				words[action].replace(/^(\d+ documents )(\w)/u, (_, n: string, c: string) => n + c.toLowerCase()),
				action === "trash" ? { label: "Undo", run: () => void standing("restore", ids) } : undefined,
			);
		}

		function keepSelected() {
			if (scope === "repository") {
				if (selection.keys.length) ctx.toast(REPO_REFUSAL);
				return;
			}
			const rows = selectedStored(),
				action = model.keepAction(rows);
			if (action && rows.length === selection.keys.length) void standing(action);
			else if (rows.some((row) => row.standing === "trash")) ctx.toast("Restore these documents to keep them.");
		}

		function trashSelected() {
			if (scope === "repository") {
				if (selection.keys.length) ctx.toast(REPO_REFUSAL);
				return;
			}
			const rows = selectedStored(),
				action = model.trashAction(rows);
			if (action && rows.length === selection.keys.length) void standing(action);
		}

		async function enterScope(next: LibraryScope) {
			if (scope === next) return;
			scope = next;
			search = null;
			++searchTicket;
			listing = null;
			entries = [];
			list.set(0);
			applySelection({ keys: [], anchor: -1, focus: -1 }, false);
			showScopes();
			ctx.onStateChange(true);
			await load();
		}

		sortButton.addEventListener("click", () => {
			sort = sort === "read" ? "updated" : "read";
			showScopes();
			ctx.onStateChange(true);
			void load({ keys: selection.keys, focus: selection.focus });
		});

		filter.addEventListener("input", () => {
			search = null;
			++searchTicket;
			showList();
			restore({ keys: selection.keys, focus: selection.focus }, false);
			ctx.onStateChange(false);
			scheduleSearch();
		});

		function rowFrom(index: number, step: number) {
			let at = index;
			while (at >= 0 && at < entries.length && entries[at].type === "head") at += step;
			return at >= 0 && at < entries.length ? at : -1;
		}

		function move(index: number, extend: boolean, preview = true) {
			const step = index < selection.focus ? -1 : 1,
				at = rowFrom(Math.max(0, Math.min(entries.length - 1, index)), step);
			if (at < 0) return;
			applySelection(model.select(entries, selection, at, extend ? "range" : "one"), true);
			if (!extend && preview) previewRow(focusedRow(), false);
		}

		function clearFilter() {
			filter.value = "";
			filter.dispatchEvent(new Event("input"));
		}

		function focusFirstRow() {
			if (!entries.length) return;
			listBox.focus();
			if (selection.focus < 0) move(0, false);
		}

		function openFromFilter() {
			if (selection.focus < 0) move(0, false, false);
			openFocused();
		}

		const FILTER_KEYS: Record<string, (event: KeyboardEvent) => void> = {
			ArrowDown: (event) => {
				event.preventDefault();
				focusFirstRow();
			},
			Enter: (event) => {
				event.preventDefault();
				openFromFilter();
			},
			Escape: (event) => {
				if (!filter.value) return;
				event.preventDefault();
				event.stopPropagation();
				clearFilter();
			},
		};

		function onFilterKey(event: KeyboardEvent) {
			if (!event.isComposing) FILTER_KEYS[event.key]?.(event);
		}

		filter.addEventListener("keydown", onFilterKey);

		function indexOf(event: Event) {
			const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".library-row");
			return row ? Number(row.dataset.index) : -1;
		}

		function previewClicked() {
			const row = focusedRow();
			previewRow(row, true);
			if (row && row.kind !== "draft" && ctx.narrow()) ctx.closeDrawer();
		}

		function onListClick(event: MouseEvent) {
			const index = indexOf(event);
			if (index < 0) return;
			const mode = event.shiftKey ? "range" : event.metaKey ? "toggle" : "one";
			applySelection(model.select(entries, selection, index, mode), true);
			listBox.focus({ preventScroll: true });
			if (mode === "one") previewClicked();
		}

		listBox.addEventListener("click", onListClick);

		listBox.addEventListener("dblclick", (event) => {
			if (indexOf(event) >= 0) openFocused();
		});

		const LIST_KEYS: Record<string, (extend: boolean) => void> = {
			ArrowDown: (extend) => move(selection.focus + 1, extend),
			ArrowUp: (extend) => move(Math.max(0, selection.focus - 1), extend),
			Home: (extend) => move(0, extend),
			End: (extend) => move(entries.length - 1, extend),
			PageDown: (extend) => move(selection.focus + list.page(), extend),
			PageUp: (extend) => move(Math.max(0, selection.focus - list.page()), extend),
		};

		function onListCommand(event: KeyboardEvent) {
			if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
			const key = event.key.toLowerCase();
			if (key !== "k" && event.key !== "Backspace") return;
			event.preventDefault();
			event.stopPropagation();
			if (key === "k") keepSelected();
			else trashSelected();
		}

		function onListKey(event: KeyboardEvent) {
			if (event.metaKey || event.ctrlKey || event.altKey) return onListCommand(event);
			const run = LIST_KEYS[event.key];
			if (run) {
				event.preventDefault();
				run(event.shiftKey);
			} else if (event.key === "Enter") {
				event.preventDefault();
				openFocused();
			} else if (event.key.length === 1 && event.key !== " ") {
				event.preventDefault();
				filter.focus();
				filter.value += event.key;
				filter.dispatchEvent(new Event("input"));
			}
		}

		listBox.addEventListener("keydown", onListKey);

		function selectAll() {
			if (document.activeElement === filter) {
				filter.select();
				return true;
			}
			if (document.activeElement !== listBox) return false;
			const keys = entries.flatMap((entry) => (entry.type === "head" ? [] : [model.key(entry.row)]));
			const first = rowFrom(0, 1);
			applySelection({ keys: [...new Set(keys)], anchor: first, focus: Math.max(selection.focus, first) }, true);
			return true;
		}

		showScopes();

		return {
			async ensure() {
				if (loadedOnce) return;
				await load(selection.keys.length ? { keys: selection.keys, focus: selection.focus } : null);
			},
			async refresh() {
				if (!loadedOnce) return;
				await load({ keys: selection.keys, focus: selection.focus });
			},
			async checkCounts() {
				if (!loadedOnce || !listing) return;
				const before = JSON.stringify(listing.counts);
				const next = (await ctx.host
					.request("query", { kind: "library", scope, sort })
					.catch(() => null)) as LibraryListing | null;
				if (!next) return;
				if (JSON.stringify(next.counts) !== before || next.shown !== listing.shown || next.total !== listing.total) {
					listing = next;
					showScopes();
					showList();
					restore({ keys: selection.keys, focus: selection.focus }, false);
				}
			},
			reset() {
				clearTimeout(searchTimer);
				clearTimeout(previewTimer);
				++listTicket;
				++searchTicket;
				listing = null;
				search = null;
				loadedOnce = false;
				entries = [];
				selection = { keys: [], anchor: -1, focus: -1 };
				list.set(0);
				showScopes();
			},
			setActiveTab(tab) {
				activeTab = tab;
				list.redraw();
			},
			state(): ExplorerLibraryState {
				return {
					scope,
					sort,
					filter: filter.value,
					selected: [...selection.keys],
				};
			},
			applyState(next) {
				const reloadNeeded = next.scope !== scope || next.sort !== sort;
				const filterChanged = next.filter !== filter.value;
				scope = next.scope;
				sort = next.sort;
				filter.value = next.filter;
				showScopes();
				if (reloadNeeded) {
					search = null;
					++searchTicket;
					listing = null;
					entries = [];
					list.set(0);
					if (loadedOnce) void load({ keys: next.selected, focus: -1 });
					else selection = { keys: [...next.selected], anchor: -1, focus: -1 };
					return;
				}
				if (filterChanged) {
					search = null;
					++searchTicket;
					showList();
					if (filter.value.trim() && loadedOnce) scheduleSearch(0);
				}
				restore({ keys: next.selected, focus: selection.focus }, false);
			},
			hasFocus: () => document.activeElement === listBox || document.activeElement === filter,
			keepSelected,
			trashSelected,
			selectAll,
			focusList() {
				void (loadedOnce ? Promise.resolve() : load()).then(() => {
					listBox.focus();
				});
			},
			focusFilter(text) {
				filter.focus();
				if (text === undefined) filter.select();
				else {
					filter.value += text;
					filter.dispatchEvent(new Event("input"));
				}
			},
			dispose() {
				clearTimeout(searchTimer);
				clearTimeout(previewTimer);
				list.dispose();
			},
		};
	};
})();
