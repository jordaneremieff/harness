(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get, icon } = api.uiDOM;
	// The palette lists the drafts and the stored documents of Inbox and Kept, never Trash.
	const PALETTE_ROWS = 100;
	const kindIcon = (kind: string) =>
		({ draft: "pen", response: "response", file: "file", localFile: "file", published: "doc" })[kind] ?? "doc";
	const kindName = (kind: string) =>
		({
			draft: "Draft",
			response: "Agent response",
			file: "File snapshot",
			localFile: "Local file",
			published: "Published document",
		})[kind] ?? "Document";
	api.createViewsUI = (ctx, navigation) => {
		const { controller, host, app } = ctx,
			menu = get("#docmenu"),
			panel = get("#viewpanel"),
			palette = get<HTMLDialogElement>("#palette"),
			overlay = get("#overlay");
		let sequence = 0,
			openSequence = 0,
			kind: string | null = null,
			imageMode = "fit",
			imageIndex = 0,
			openIndex = 0,
			items: ({ row: LibraryRow } | { heading: ReaderHeading })[] = [],
			listings: Promise<LibraryListing[]> | null = null,
			zoom: ReaderZoom = { level: 1, canIn: true, canOut: true };
		const off: (() => void)[] = [];
		function item(label: string, image: string, run: () => void, key = "", attributes: Record<string, string> = {}) {
			const b = button(
				"",
				image,
				() => {
					menu.hidePopover();
					run();
				},
				{ className: "item" },
			);
			b.setAttribute("role", "menuitem");
			for (const [k, v] of Object.entries(attributes)) b.setAttribute(k, v);
			b.append(el("span", { class: "lbl" }, label));
			if (key) b.append(el("kbd", {}, api.uiDOM.keys(key)));
			return b;
		}
		function menuIndex(key: string, index: number, length: number) {
			if (key === "Home") return 0;
			if (key === "End") return length - 1;
			if (key === "ArrowDown") return (index + 1) % length;
			return (Math.max(index, 0) + length - 1) % length;
		}
		function menuKeys(event: KeyboardEvent) {
			if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
			const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
			if (!buttons.length) return;
			event.preventDefault();
			let index = buttons.indexOf(document.activeElement as HTMLButtonElement);
			index = menuIndex(event.key, index, buttons.length);
			buttons[index].focus();
		}
		menu.addEventListener("keydown", menuKeys);
		off.push(() => menu.removeEventListener("keydown", menuKeys));
		function applySettings(patch: Record<string, unknown>) {
			if (patch.zoom) {
				zoom = patch.zoom as ReaderZoom;
				api.uiDOM.showZoom(panel, zoom);
			}
			if (typeof patch.appearance === "string") document.documentElement.dataset.theme = patch.appearance;
			if (typeof patch.darkTheme === "string") document.documentElement.dataset.dark = patch.darkTheme;
			if (typeof patch.codeWrap === "boolean") app.toggleAttribute("data-wrap", patch.codeWrap);
		}
		function openRow(row: LibraryRow) {
			palette.close();
			if (api.libraryModel.stored(row)) void ctx.hostCommand("openDocument", { document: row.id });
			else void ctx.hostCommand("open", { ref: row.ref });
		}
		function fillHeadings(query: string) {
			items = ctx
				.headings()
				.filter((h) => h.text.toLocaleLowerCase().includes(query.slice(1).trim().toLocaleLowerCase()))
				.map((heading) => ({ heading }));
			drawOpen();
		}
		function openError(token: number, list: HTMLElement, error: unknown) {
			if (token === openSequence)
				list.replaceChildren(el("p", { class: "query-error" }, `The open list is unavailable: ${String(error)}`));
		}
		// The palette reads the listings once each time it opens; typing filters their titles.
		function readListings() {
			const ask = (scope: LibraryScope) =>
				host.request("query", { kind: "library", scope, sort: "read" }) as Promise<LibraryListing>;
			return Promise.all([ask("drafts"), ask("inbox"), ask("kept")]);
		}
		async function fillOpen(query: string) {
			const token = ++openSequence,
				list = get("#pal-list");
			items = [];
			openIndex = 0;
			get("#pal-q").removeAttribute("aria-activedescendant");
			if (query.startsWith("#")) {
				fillHeadings(query);
				return;
			}
			if (!list.children.length) list.replaceChildren(el("div", { class: "grp" }, "Reading your documents…"));
			try {
				listings ??= readListings();
				const [drafts, inbox, kept] = await listings,
					model = api.libraryModel,
					stored = (listing: LibraryListing) => listing.rows.filter(model.stored);
				if (token !== openSequence) return;
				showOpenGroups(list, [
					["Drafts", model.filter(drafts.rows, query).slice(0, PALETTE_ROWS)],
					["Recent", model.recent(stored(inbox), stored(kept), query, PALETTE_ROWS)],
				]);
			} catch (error) {
				listings = null;
				openError(token, list, error);
			}
		}
		function showOpenGroups(list: HTMLElement, groups: [string, LibraryRow[]][]) {
			list.replaceChildren();
			for (const [name, rows] of groups) {
				if (rows.length) list.append(el("div", { class: "grp" }, name));
				for (const row of rows) {
					items.push({ row });
					list.append(openOption({ row }, items.length - 1));
				}
			}
			if (!items.length)
				list.append(el("p", { class: "empty" }, "No documents match. The Library searches their text."));
		}
		function openOption(item: { row: LibraryRow } | { heading: ReaderHeading }, index: number) {
			const b = el("button", {
				class: "opt",
				role: "option",
				"aria-selected": String(index === openIndex),
				id: `open-option-${index}`,
				type: "button",
			});
			if ("heading" in item)
				b.append(
					el("span", { class: "hd" }, `H${item.heading.level}`),
					el("span", { class: "lbl" }, item.heading.text),
				);
			else
				b.append(
					el("span", { class: "kind", "data-kind": item.row.kind }, icon(kindIcon(item.row.kind))),
					el("span", { class: "lbl" }, item.row.title),
					el(
						"span",
						{ class: "meta" },
						api.libraryModel.age(
							api.libraryModel.stored(item.row) ? (item.row.readAt ?? item.row.updatedAt) : item.row.age,
							Date.now(),
						),
					),
				);
			b.addEventListener("click", () => chooseOpen(index));
			return b;
		}
		function drawOpen() {
			const list = get("#pal-list");
			list.replaceChildren(el("div", { class: "grp" }, "Headings in this document"));
			items.forEach((item, index) => {
				list.append(openOption(item, index));
			});
			if (!items.length) list.append(el("p", { class: "empty" }, "No matching headings"));
		}
		function chooseOpen(index: number) {
			const item = items[index];
			if (!item) return;
			if ("row" in item) openRow(item.row);
			else {
				palette.close();
				navigation.jump(item.heading.start);
			}
		}
		function openKeys(event: KeyboardEvent) {
			if (event.isComposing) return;
			const delta = { ArrowDown: 1, ArrowUp: -1 }[event.key];
			if (delta) {
				event.preventDefault();
				moveOpen(delta);
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				chooseOpen(openIndex);
			}
		}
		function moveOpen(delta: number) {
			if (!items.length) return;
			openIndex = (openIndex + delta + items.length) % items.length;
			for (const [i, b] of [...get("#pal-list").querySelectorAll<HTMLElement>(".opt")].entries())
				b.setAttribute("aria-selected", String(i === openIndex));
			get(`#open-option-${openIndex}`).scrollIntoView({ block: "nearest" });
			get("#pal-q").setAttribute("aria-activedescendant", `open-option-${openIndex}`);
		}
		function header(title: string) {
			return el(
				"header",
				{ class: "overlay-head" },
				el("h2", {}, title),
				el("span", { class: "spacer" }),
				button("Done", "", () => views.close(), { className: "view-done" }),
			);
		}
		function facts(rows: { label: string; value: string }[]) {
			const list = el("dl", { class: "facts" });
			for (const row of rows) list.append(el("dt", {}, row.label), el("dd", {}, row.value));
			return list;
		}
		async function content(view: string, args: Record<string, unknown>) {
			const body = el("div", { class: `overlay-body ${view}-view` });
			const result = (await host.request("query", { kind: view, ...args })) as Record<string, unknown>;
			return resultContent(view, body, result, args);
		}
		function reviewContent(body: HTMLElement, result: Record<string, unknown>) {
			if (result.summary)
				body.append(
					reviewSummary(
						result.summary as {
							base: number;
							target: number | null;
							changedRegions: number;
							addedLines: number;
							removedLines: number;
							partial: boolean;
						},
					),
				);
			const rendered = el("article", { class: "doc review-doc" });
			api.setRenderedHTML(rendered, String(result.html ?? ""));
			body.append(rendered);
			return body;
		}
		function reviewSummary(summary: {
			base: number;
			target: number | null;
			changedRegions: number;
			addedLines: number;
			removedLines: number;
			partial: boolean;
		}) {
			const target = summary.target === null ? "Your draft" : `Revision ${summary.target}`;
			return el(
				"div",
				{ class: "review-summary" },
				el("h3", {}, `Revision ${summary.base} → ${target}`),
				el(
					"p",
					{},
					`${summary.changedRegions} changed ${summary.changedRegions === 1 ? "passage" : "passages"}, ${summary.addedLines} ${summary.addedLines === 1 ? "line" : "lines"} added, ${summary.removedLines} removed.`,
				),
				summary.partial ? el("p", {}, "This comparison covers part of the source.") : null,
			);
		}
		function detailsContent(body: HTMLElement, result: Record<string, unknown>) {
			body.append(facts((result.rows as { label: string; value: string }[]) ?? []));
			for (const image of (result.images as { index: number; state: string; reason?: string }[]) ?? [])
				body.append(
					button(
						`Image ${image.index} · ${image.state}${image.reason ? `: ${image.reason}` : ""}`,
						"image",
						() => views.show("image", { index: image.index }),
						{ className: "detail-row" },
					),
				);
			return body;
		}
		function imageContent(body: HTMLElement, result: Record<string, unknown>, args: Record<string, unknown>) {
			imageIndex = Number(args.index ?? 0);
			imageMode = String(args.zoom ?? "fit");
			const stage = el("div", { class: "image-stage", "data-zoom": imageMode });
			const address = String(result.address ?? "");
			if (address.startsWith("reader-asset:") || address.startsWith("data:image/"))
				stage.append(
					el("img", {
						src: address,
						alt: String(result.alt ?? "Image inspection"),
						width: String(result.width ?? 0),
						height: String(result.height ?? 0),
					}),
				);
			else stage.append(el("p", {}, "This image is not available for display."));
			body.append(
				el(
					"div",
					{ class: "image-controls" },
					button("Previous", "back", () => views.show("image", { index: Math.max(0, imageIndex - 1) })),
					button("Next", "forward", () => views.show("image", { index: imageIndex + 1 })),
					button("Fit", "", () => views.imageZoom("fit")),
					button("Actual size", "", () => views.imageZoom("actual")),
					button("Copy reference", "copy", () => {
						void ctx.hostCommand("copy", { text: address });
					}),
				),
				stage,
				facts((result.facts as { label: string; value: string }[]) ?? []),
			);
			return body;
		}
		function resultContent(
			view: string,
			body: HTMLElement,
			result: Record<string, unknown>,
			args: Record<string, unknown>,
		) {
			if (view === "review") return reviewContent(body, result);
			if (view === "details") return detailsContent(body, result);
			if (view === "image") return imageContent(body, result, args);
			return body;
		}
		function reviewAgainst() {
			const meta = controller.payload?.meta;
			return meta?.kind === "draft" || meta?.capturedSource ? "base" : "previous";
		}
		type Revision = { n: number; current: boolean };
		// The shown revision and the five newest, newest first; the check marks the shown one.
		function revisionItems(revisions: Revision[]) {
			const latest = Math.max(...revisions.map((revision) => revision.n));
			return [...revisions]
				.sort((a, b) => b.n - a.n)
				.filter((revision, index) => index < 5 || revision.current)
				.map((revision) => {
					const b = item(
						`Revision ${revision.n}`,
						"check",
						() => {
							void ctx.hostCommand("showRevision", { n: revision.n });
						},
						"",
						{ role: "menuitemradio", "aria-checked": String(revision.current) },
					);
					b.querySelector("svg")?.classList.add("tick");
					if (revision.n === latest) b.append(el("span", { class: "meta" }, "latest"));
					return b;
				});
		}
		function revisionFact(shown: unknown, revisions: Revision[]) {
			if (typeof shown !== "number") return "";
			return revisions.length > 1
				? `Revision ${shown} of ${Math.max(...revisions.map((r) => r.n))}`
				: `Revision ${shown}`;
		}
		function wordFact() {
			const words = (controller.doc?.source.match(/\S+/gu) ?? []).length;
			return `${words.toLocaleString("en-AU")} ${words === 1 ? "word" : "words"}`;
		}
		// What the document is, in one block: kind, revision, length and its ID on a line of its own.
		function menuHead(meta: Record<string, unknown>, revisions: Revision[]) {
			const shown = revisions.find((revision) => revision.current)?.n ?? meta.revision,
				id = String(meta.shortId ?? meta.documentId ?? "");
			const facts = [revisionFact(shown, revisions), wordFact()].filter(Boolean);
			return el(
				"div",
				{ class: "menu-head" },
				el("div", { class: "kind-name" }, kindName(String(meta.kind ?? "published"))),
				el("div", { class: "facts" }, facts.join(" · ")),
				...(id ? [el("div", { class: "doc-id" }, id)] : []),
			);
		}
		function hasPassage() {
			const selection = getSelection();
			return (
				!!selection && !selection.isCollapsed && !!selection.anchorNode && get("#doc").contains(selection.anchorNode)
			);
		}
		const unavailable = (available: boolean): Record<string, string> => (available ? {} : { disabled: "" });
		function exportItem(label: string, image: string, format: string, available: boolean) {
			return item(
				label,
				image,
				() => {
					void ctx.hostCommand("export", { format });
				},
				"",
				unavailable(available),
			);
		}
		// A stored document moves to Trash from its menu, and back from Trash the same way.
		// Keep and Move to Trash for a stored document. The menu holds Keep for a narrow bar, which
		// has no room for its toggle.
		function standingItems() {
			const standing = ctx.standing?.current() ?? null;
			if (standing === null) return [];
			const restore = standing === "trash",
				keep = item("Keep", "keep", () => ctx.standing?.keep(), "cmd+K", {
					role: "menuitemcheckbox",
					"aria-checked": String(standing === "kept"),
					...unavailable(!restore),
				});
			keep.id = "m-keep";
			return [
				el("div", { class: "sep" }),
				keep,
				item(
					restore ? "Restore" : "Move to Trash",
					restore ? "restore" : "trash",
					() => ctx.standing?.trash(),
					"cmd+backspace",
				),
			];
		}
		const views: ReaderViewsUI = {
			// Grouped by use, most frequent first. Unavailable commands stay in place, disabled, and
			// commands that ask for more input before they act end with an ellipsis.
			menu() {
				const meta: Record<string, unknown> = controller.payload?.meta ?? {},
					revisions = (meta.revisions as Revision[] | undefined) ?? [],
					stored = typeof meta.revision === "number";
				menu.replaceChildren(
					menuHead(meta, revisions),
					controller.lock === "writing"
						? item("Read", "doc", () => ctx.command("showSource"), "cmd+E")
						: item("Edit in Source", "pen", () => ctx.command("showSource"), "cmd+E"),
					item(
						"Review changes",
						"compare",
						() => views.show("review", { against: reviewAgainst() }),
						"",
						unavailable(reviewAgainst() === "base" || revisions.length > 1),
					),
				);
				if (revisions.length > 1)
					menu.append(
						el("div", { class: "sep" }),
						el("div", { class: "sec" }, "Revisions"),
						...revisionItems(revisions),
					);
				menu.append(
					el("div", { class: "sep" }),
					item("Copy Markdown", "copy", () => ctx.command("copyMarkdown"), "cmd+shift+C"),
					item(
						"Copy passage with source",
						"quote",
						() => ctx.command("copyPassage"),
						"cmd+option+C",
						unavailable(hasPassage()),
					),
					el("div", { class: "sep" }),
					el("div", { class: "sec" }, "Export"),
					exportItem("PDF…", "doc", "pdf", true),
					exportItem("Markdown and images…", "image", "sharing", stored),
					exportItem("Archive with records…", "archive", "archive", stored),
					el("div", { class: "sep" }),
					item("Details", "info", () => views.show("details"), "cmd+I"),
					item("Text and appearance…", "text", () => panel.showPopover()),
					...standingItems(),
					el("div", { class: "sep" }),
					item("Open…", "open", () => views.open(), "cmd+O"),
					item("Library", "library", () => void ctx.hostCommand("showLibrary"), "cmd+shift+L"),
					item("New draft", "new", () => {
						void ctx.hostCommand("newDraft");
					}),
				);
				menu.append(
					el("div", { class: "sep" }),
					item(
						"Return to terminal",
						"terminal",
						() => {
							void ctx.hostCommand("returnFocus");
						},
						"esc",
					),
				);
			},
			appearance() {
				panel.replaceChildren();
				const root = document.documentElement;
				function save(patch: Record<string, unknown>) {
					applySettings(patch);
					void ctx.hostCommand("saveSettings", { patch });
					views.appearance();
				}
				function section(title: string, ...children: Node[]) {
					return el("section", { class: "set-sec" }, el("h3", { class: "set-head" }, title), ...children);
				}
				const modes = el("div", { class: "seg seg-fill", role: "group", "aria-label": "Appearance" });
				for (const [mode, image] of [
					["system", "system"],
					["light", "sun"],
					["dark", "moon"],
				]) {
					const b = button(mode[0].toUpperCase() + mode.slice(1), image, () => save({ appearance: mode }), {
						className: "seg-b",
					});
					b.setAttribute("aria-pressed", String((root.dataset.theme ?? "system") === mode));
					modes.append(b);
				}
				const flavours = el("div", { class: "swatches", role: "radiogroup", "aria-label": "Dark theme" });
				for (const [flavour, name] of [
					["frappe", "Frappé"],
					["macchiato", "Macchiato"],
					["mocha", "Mocha"],
				]) {
					const b = el(
						"button",
						{ type: "button", class: "swatch", role: "radio", "data-flavour": flavour, "data-ctp-dark": flavour },
						el(
							"span",
							{ class: "sw-preview", "aria-hidden": "true" },
							el("span", { class: "sw-aa" }, "Aa"),
							el("span", { class: "sw-dots" }, el("i", {}), el("i", {}), el("i", {})),
						),
						el("span", { class: "sw-name" }, name),
					);
					b.setAttribute("aria-checked", String((root.dataset.dark ?? "frappe") === flavour));
					b.addEventListener("click", () => save({ darkTheme: flavour }));
					flavours.append(b);
				}
				const wrap = el("input", { type: "checkbox", class: "switch", id: "set-wrap" });
				wrap.checked = app.hasAttribute("data-wrap");
				wrap.addEventListener("change", () => {
					applySettings({ codeWrap: wrap.checked });
					void ctx.hostCommand("saveSettings", { patch: { codeWrap: wrap.checked } });
				});
				panel.append(
					section("Appearance", modes),
					section("Dark theme", flavours, el("p", { class: "set-note" }, "Light appearance uses Latte.")),
					section(
						"Text",
						api.uiDOM.zoomRow(zoom, (step) => void ctx.hostCommand("zoom", { step })),
						el("label", { class: "row", for: "set-wrap" }, el("span", { class: "lbl" }, "Wrap code lines"), wrap),
					),
				);
			},
			open() {
				palette.replaceChildren();
				const query = el("input", {
					id: "pal-q",
					placeholder: "Open a document, draft or heading",
					"aria-label": "Search documents",
					autocomplete: "off",
					role: "combobox",
					"aria-expanded": "true",
					"aria-controls": "pal-list",
				});
				query.addEventListener("input", () => void fillOpen(query.value));
				query.addEventListener("keydown", openKeys);
				palette.append(
					el("div", { class: "q" }, icon("search"), query),
					el("div", { class: "list", id: "pal-list", role: "listbox" }),
					el(
						"div",
						{ class: "foot" },
						el("span", {}, "↑↓ choose · return opens · # headings"),
						button(
							"Library",
							"library",
							() => {
								palette.close();
								void ctx.hostCommand("showLibrary");
							},
							{ className: "link" },
						),
					),
				);
				if (!palette.open) palette.showModal();
				query.focus();
				listings = null;
				void fillOpen("");
			},
			show(view, args = {}) {
				const token = ++sequence,
					previousKind = kind;
				kind = view;
				controller.state({ overlay: view });
				void content(view, args)
					.then((body) => {
						if (token !== sequence) return;
						kind = view;
						overlay.replaceChildren(
							header(
								{
									review: "Review changes",
									details: "Document details",
									image: "Image",
								}[view] ?? view,
							),
							body,
						);
						overlay.hidden = false;
						app.dataset.overlay = view;
						navigation.refreshFind();
					})
					.catch((error) => {
						if (token !== sequence) return;
						kind = previousKind;
						controller.state({ overlay: kind });
						ctx.notice(`This view did not open: ${String(error)}`, "warn");
					});
			},
			close() {
				if (palette.open) {
					palette.close();
					return true;
				}
				if (!kind) return false;
				sequence++;
				kind = null;
				overlay.hidden = true;
				overlay.replaceChildren();
				delete app.dataset.overlay;
				// Source stays a view of the page for the host while a layer above it closes.
				controller.state({ overlay: ctx.source.shown ? "source" : null });
				navigation.refreshFind();
				return true;
			},
			imageZoom(mode) {
				if (kind !== "image") return;
				imageMode = mode;
				const stage = overlay.querySelector<HTMLElement>(".image-stage");
				if (stage) stage.dataset.zoom = mode;
			},
			dispose() {
				sequence++;
				for (const fn of off) fn();
			},
		};
		off.push(
			controller.on("document", (payload) => {
				views.close();
				applySettings(payload.settings);
				views.appearance();
			}),
			controller.on("settings", (patch) => {
				applySettings(patch);
				// A zoom step changes the zoom row in place, so the control that asked for it keeps the focus.
				if (Object.keys(patch).some((key) => key !== "zoom")) views.appearance();
			}),
		);
		const toggle = (event: Event) => {
			if ((event as Event & { newState: string }).newState === "open") views.menu();
		};
		menu.addEventListener("beforetoggle", toggle);
		off.push(() => menu.removeEventListener("beforetoggle", toggle));
		views.appearance();
		return views;
	};
})();
