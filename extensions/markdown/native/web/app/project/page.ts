(() => {
	const root = globalThis as unknown as { reader: ReaderNamespace; readerDeferBoot?: boolean };
	const api = root.reader;
	const { element: el, icon, get } = api.uiDOM;
	const BRANCH = "M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M18 9a9 9 0 0 1-9 9";
	const OPEN_READER = "M6 3h8l5 5v4 M14 3v6h5 M6 3v18h5 M13 21l1-3 6-6 2 2-6 6z";
	const NARROW = 560;
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

	function glyph(path: string) {
		const svg = icon("doc");
		svg.querySelector("path")?.setAttribute("d", path);
		return svg;
	}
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

	api.bootProject = (provided) => {
		const host = provided ?? api.createNativeHost(),
			model = api.projectModel,
			app = get("#app"),
			bar = get(".bar"),
			off: (() => void)[] = [];
		let info: ProjectInfo | null = null,
			subject: ProjectSubject = { root: "/", view: "files" },
			zoom: ReaderZoom = { level: 1, canIn: true, canOut: true },
			toastTimer: ReturnType<typeof setTimeout> | undefined,
			checking = false;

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
			toastTimer = setTimeout(() => {
				box.hidden = true;
			}, 2400);
		}
		async function hostCommand(name: string, args: Record<string, unknown> = {}) {
			try {
				return await host.request("command", { name, args });
			} catch (error) {
				toast(`The action did not complete: ${message(error)}`);
				return undefined;
			}
		}

		// The place line: the path is the Copy path control, then the state of the view in words.
		const location = get<HTMLButtonElement>("#b-copy-path"),
			path = get("#location"),
			state = get("#place-state");
		let placed: string | null = null;
		// Refit when the line's width, the zoom or the state's words change the room the path has.
		// The refit changes the sizes it observes, so it runs in the next task, outside the observer's
		// delivery, which would otherwise report a loop on each width or zoom change.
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
		for (const glyph of location.querySelectorAll(".copy-glyph")) fit.observe(glyph);
		function place(absolute: string | null, words: string) {
			placed = absolute;
			readerButton.hidden = !(subject.view === "files" && absolute && model.isMarkdown(subject.path ?? ""));
			const { head, end } = model.elide(absolute ?? info?.rootDisplay ?? "");
			location.hidden = !absolute && !info;
			location.disabled = !absolute;
			location.setAttribute("aria-label", absolute ? `Copy path ${absolute}` : "Copy path");
			location.title = "Copy path (⌥⌘C)";
			state.replaceChildren(subject.view === "changes" ? glyph(BRANCH) : "", el("span", {}, words));
			state.dataset.view = subject.view;
			// Last, once the state's words and the copy glyph take their room.
			api.uiDOM.fitPath(path, head, end);
		}
		async function copyPath(absolute: string) {
			if ((await hostCommand("copy", { text: absolute })) !== undefined) toast("Copied path");
		}
		location.addEventListener("click", () => {
			if (placed) void copyPath(placed);
		});

		// The panel is docked beside the content, and a drawer over it in a narrow window.
		const narrow = () => app.clientWidth < NARROW;
		function togglePanel() {
			if (!narrow()) app.dataset.outline = app.dataset.outline === "closed" ? "open" : "closed";
			else if (!closeDrawer()) openDrawer();
			panelButton.setAttribute("aria-pressed", String(panelShown()));
		}
		function openDrawer() {
			app.dataset.drawer = "open";
			part().focusPanel();
		}
		/**
		 * Files with no file open has only its tree to show: in a narrow window, entering it opens
		 * the drawer on the tree rather than an empty page. Changes always shows a file or says why
		 * it has none.
		 */
		function offerTree() {
			if (subject.view !== "files" || files.shownPath() || !narrow() || app.dataset.drawer === "open") return;
			openDrawer();
			panelButton.setAttribute("aria-pressed", String(panelShown()));
		}
		function panelShown() {
			return narrow() ? app.dataset.drawer === "open" : app.dataset.outline !== "closed";
		}
		// A closed drawer hands the focus to the content it covered.
		function closeDrawer() {
			if (app.dataset.drawer !== "open") return false;
			delete app.dataset.drawer;
			panelButton.setAttribute("aria-pressed", String(panelShown()));
			get(subject.view === "files" ? "#files-scroll" : "#changes-scroll").focus({ preventScroll: true });
			return true;
		}

		// Comments on code: one review per project, shown under the lines of Files and Changes.
		const review = api.createProjectReview(
			{
				app,
				host,
				toast,
				hostCommand,
				notices: [get("#files-notices"), get("#changes-notices")],
				shown: () => subject.view,
				open: openCode,
				showFiles: (path, line) => ctx.showFiles(path, line),
				showChanges: (path) => ctx.showChanges(path),
				changedPaths: () => changes.changedPaths(),
				find(text) {
					openFind();
					if (!text) return;
					findInput.value = text;
					search();
				},
			},
			() => {
				files.comments();
				changes.comments();
			},
		);
		off.push(() => review.dispose());
		async function openCode(code: { subject: "file" | "compare"; compare?: ProjectCompare; path: string }) {
			if (code.subject === "file") {
				setView("files");
				await files.show(code.path);
			} else {
				setView("changes");
				await changes.show(code.compare, code.path);
			}
		}

		const ctx: ProjectContext = {
			app,
			host,
			review,
			model,
			syntax: api.syntax,
			request: <T>(type: string, fields: Record<string, unknown> = {}) => host.request(type, fields) as Promise<T>,
			hostCommand,
			toast,
			info: () => info,
			subject: () => subject,
			update(patch) {
				const next: Record<string, unknown> = { ...subject, ...patch };
				for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
				subject = next as unknown as ProjectSubject;
			},
			place,
			closeDrawer,
			changed: (paths) => files.setChanged(paths),
			async showFiles(path, line) {
				setView("files");
				await files.show(path, line);
			},
			async showChanges(path) {
				setView("changes");
				await changes.show(undefined, path);
			},
			absolute: (path) => `${subject.root.replace(/\/$/u, "")}/${path}`,
			copyPath,
		};

		// The bar: panel, title and its menu, Files | Changes, Find, View and Ask.
		const panelButton = barButton("Files panel", "outline", "⌃⌘S", togglePanel);
		panelButton.id = "b-outline";
		panelButton.setAttribute("aria-controls", "panel");
		panelButton.setAttribute("aria-pressed", "true");
		const title = el(
			"button",
			{
				type: "button",
				class: "title",
				id: "b-title",
				"aria-haspopup": "menu",
				"aria-controls": "docmenu",
			},
			el("span", { class: "kind", "data-kind": "file" }, icon("file")),
			el("span", { class: "name", id: "doc-title" }, "Project"),
			icon("chev"),
		);
		title.addEventListener("click", () => {
			drawMenu();
			get("#docmenu").togglePopover();
		});
		const filesButton = el(
				"button",
				{ type: "button", class: "seg-b", id: "b-files", "aria-pressed": "true", "aria-keyshortcuts": "Meta+1" },
				"Files",
			),
			changesButton = el(
				"button",
				{ type: "button", class: "seg-b", id: "b-changes", "aria-pressed": "false", "aria-keyshortcuts": "Meta+2" },
				"Changes",
			),
			switcher = el(
				"div",
				{ class: "seg", id: "surface-switch", role: "group", "aria-label": "View" },
				filesButton,
				changesButton,
			);
		filesButton.addEventListener("click", () => void enter("files"));
		changesButton.addEventListener("click", () => void enter("changes"));
		// A Markdown file in Files opens in the document reader; for any other file the action is hidden.
		const readerButton = barButton("Open in reader", "doc", "⌘E", () => void files.edit());
		readerButton.id = "b-open-reader";
		readerButton.replaceChildren(glyph(OPEN_READER));
		readerButton.hidden = true;
		const findButton = barButton("Find", "search", "⌘F", () => openFind());
		findButton.id = "b-find";
		const viewButton = barButton("Text and appearance", "text", "", () => {
			drawViewPanel();
			get("#viewpanel").togglePopover();
		});
		viewButton.id = "b-view";
		const askButton = barButton("Ask the agent", "ask", "", () => get("#activity").togglePopover());
		askButton.id = "b-ask";
		askButton.classList.add("agent");

		// Find: a literal search of the shown lines, without case.
		const findInput = el("input", {
				type: "search",
				"aria-label": "Find",
				placeholder: "Find",
				spellcheck: "false",
			}) as HTMLInputElement,
			findCount = el("span", { class: "count", "aria-live": "polite" }),
			findBar = el(
				"div",
				{ class: "find", role: "search" },
				el("label", { class: "field" }, icon("search"), findInput, findCount),
				barButton("Previous match", "up", "⇧⌘G", () => step(-1)),
				barButton("Next match", "down", "⌘G", () => step(1)),
				barButton("Close Find", "x", "esc", () => closeFind()),
			);
		let matches: { line: number; start: number; end: number }[] = [],
			matchIndex = -1,
			searchTicket = 0;
		const part = () => (subject.view === "files" ? files : changes);
		/** Matches in the lines the view searches; a later search wins over one still reading its lines. */
		async function search() {
			const ticket = ++searchTicket,
				shown = part(),
				lines = await shown.findLines();
			if (ticket !== searchTicket || shown !== part()) return;
			matches = model.find(lines, findInput.value);
			matchIndex = matches.length ? 0 : -1;
			showMatch();
		}
		function showMatch() {
			findCount.textContent = findInput.value
				? matches.length
					? `${matchIndex + 1} of ${matches.length}`
					: "None"
				: "";
			findCount.classList.toggle("none", !!findInput.value && !matches.length);
			part().revealMatch(matches[matchIndex] ?? null);
		}
		function step(direction: 1 | -1) {
			if (!app.hasAttribute("data-find")) return openFind();
			if (!matches.length) return;
			matchIndex = (matchIndex + direction + matches.length) % matches.length;
			showMatch();
		}
		function openFind() {
			app.toggleAttribute("data-find", true);
			findInput.focus();
			findInput.select();
			if (findInput.value) void search();
		}
		function closeFind() {
			if (!app.hasAttribute("data-find")) return false;
			app.removeAttribute("data-find");
			files.revealMatch(null);
			matches = [];
			++searchTicket;
			return true;
		}
		findInput.addEventListener("input", () => void search());
		findInput.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				step(event.shiftKey ? -1 : 1);
			} else if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				closeFind();
			}
		});
		bar.append(
			panelButton,
			title,
			findBar,
			el("span", { class: "spacer" }),
			switcher,
			readerButton,
			findButton,
			viewButton,
			askButton,
		);

		function drawAsk() {
			const reason = info?.capabilities.live === true ? "" : api.projectReviewModel.notConnected;
			askButton.title = "Ask the agent";
			if (reason) askButton.setAttribute("aria-description", reason);
			else askButton.removeAttribute("aria-description");
		}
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
			const items: Node[] = [menuItem("Open Folder…", "open", () => void hostCommand("openFolder"), "⇧⌘O")];
			// The panel's own bar button gives way in a narrow window; the menu always reaches it.
			items.push(
				menuItem("Text and appearance…", "text", () => {
					drawViewPanel();
					get("#viewpanel").showPopover();
				}),
			);
			const recent = (info?.recent ?? []).filter((item) => item.root !== subject.root);
			if (recent.length) items.push(el("div", { class: "sep" }), el("div", { class: "sec" }, "Recent"));
			for (const item of recent)
				items.push(
					menuItem(item.name || item.root, "file", () => void hostCommand("openProject", { root: item.root })),
				);
			items.push(
				el("div", { class: "sep" }),
				menuItem("Return to terminal", "terminal", () => void hostCommand("returnFocus"), "esc"),
			);
			get("#docmenu").replaceChildren(...items);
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
			if (typeof patch.codeWrap === "boolean") app.toggleAttribute("data-wrap", patch.codeWrap);
		}
		function saveSettings(patch: Record<string, unknown>) {
			applySettings(patch);
			void hostCommand("saveSettings", { patch });
		}
		function section(heading: string, ...children: Node[]) {
			return el("section", { class: "set-sec" }, el("h3", { class: "set-head" }, heading), ...children);
		}
		function drawViewPanel() {
			const html = document.documentElement,
				modes = el("div", { class: "seg seg-fill", role: "group", "aria-label": "Appearance" });
			for (const [mode, image] of [
				["system", "system"],
				["light", "sun"],
				["dark", "moon"],
			]) {
				const b = el(
					"button",
					{ type: "button", class: "seg-b", "aria-pressed": String((html.dataset.theme ?? "system") === mode) },
					icon(image),
					el("span", {}, mode[0].toUpperCase() + mode.slice(1)),
				);
				b.addEventListener("click", () => {
					saveSettings({ appearance: mode });
					drawViewPanel();
				});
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
					{
						type: "button",
						class: "swatch",
						role: "radio",
						"data-flavour": flavour,
						"data-ctp-dark": flavour,
						"aria-checked": String((html.dataset.dark ?? "frappe") === flavour),
					},
					el(
						"span",
						{ class: "sw-preview", "aria-hidden": "true" },
						el("span", { class: "sw-aa" }, "Aa"),
						el("span", { class: "sw-dots" }, el("i", {}), el("i", {}), el("i", {})),
					),
					el("span", { class: "sw-name" }, name),
				);
				b.addEventListener("click", () => {
					saveSettings({ darkTheme: flavour });
					drawViewPanel();
				});
				flavours.append(b);
			}
			const wrap = el("input", { type: "checkbox", class: "switch", id: "set-wrap" }) as HTMLInputElement;
			wrap.checked = app.hasAttribute("data-wrap");
			wrap.addEventListener("change", () => saveSettings({ codeWrap: wrap.checked }));
			get("#viewpanel").replaceChildren(
				section("Appearance", modes),
				section("Dark theme", flavours, el("p", { class: "set-note" }, "Light appearance uses Latte.")),
				section(
					"Text",
					api.uiDOM.zoomRow(zoom, (step) => void hostCommand("zoom", { step })),
					el("label", { class: "row", for: "set-wrap" }, el("span", { class: "lbl" }, "Wrap long lines"), wrap),
				),
			);
		}

		const files = api.createProjectFiles(ctx),
			changes = api.createProjectChanges(ctx);
		function setView(view: ProjectSubject["view"]) {
			if (subject.view !== view) closeFind();
			ctx.update({ view });
			app.dataset.view = view;
			app.dataset.surface = view;
			filesButton.setAttribute("aria-pressed", String(view === "files"));
			changesButton.setAttribute("aria-pressed", String(view === "changes"));
		}
		async function enter(view: ProjectSubject["view"]) {
			setView(view);
			await part().enter();
			offerTree();
		}
		function reset() {
			files.reset();
			changes.reset();
			closeFind();
		}
		function navigate(next: ProjectSubject) {
			if (next.root !== subject.root) reset();
			subject = { ...next };
			setView(next.view);
			const shown =
				next.view === "files"
					? files.show(next.path, next.line).then(offerTree)
					: changes.show(next.compare ?? { kind: "uncommitted" }, next.path);
			void shown.catch((error) => toast(message(error)));
		}
		function receiveProject(message: ProjectInfo) {
			if (info && info.subject.root !== message.subject.root) reset();
			info = message;
			get("#doc-title").textContent = message.title;
			document.title = message.title;
			drawAsk();
			review.show(message);
			navigate(message.subject);
		}
		function command(name: string, args: Record<string, unknown>) {
			const actions: Record<string, () => unknown> = {
				applySettings: () => applySettings(args),
				find: openFind,
				askSelection: () => review.askSelection(),
				askDocument: () => review.askWhole(),
				selectAll,
				findNext: () => step(1),
				findPrevious: () => step(-1),
				toggleOutline: togglePanel,
				escape: escapeKey,
			};
			actions[name]?.();
		}
		off.push(
			host.on("project", (m) => receiveProject(m as unknown as ProjectInfo)),
			host.on("projectNavigate", (m) => navigate((m as { subject: ProjectSubject }).subject)),
			host.on("command", (m) => {
				const c = m as { name: string; args?: Record<string, unknown> };
				command(c.name, c.args ?? {});
			}),
		);

		// Keys. Typing in a field stays there; the command keys work everywhere.
		function escapeKey() {
			if (closeFind() || closeDrawer()) return;
			if (document.querySelector(":popover-open")) return;
			if (review.close()) return;
			void hostCommand("returnFocus");
		}
		/** The modifiers and key of an event as one name, such as "alt+meta+ArrowDown". */
		function chord(event: KeyboardEvent) {
			const mods = [event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift", event.metaKey && "meta"];
			return [...mods.filter(Boolean), keyName(event)].join("+");
		}
		// Letters and digits go by the character, except with Option, which composes another
		// character: then the physical key names them.
		function keyName(event: KeyboardEvent) {
			if (event.altKey && /^(Key|Digit)/u.test(event.code)) return event.code;
			if (/^[a-z]$/iu.test(event.key)) return `Key${event.key.toUpperCase()}`;
			return /^\d$/u.test(event.key) ? `Digit${event.key}` : event.key;
		}
		const inChanges = (run: () => unknown) => () => (subject.view === "changes" ? run() : false);
		const inField = () => !!document.activeElement?.closest("input, textarea, select");
		/** Select All in a field selects its text; elsewhere it selects every line of the shown view. */
		function selectAll() {
			const field = document.activeElement;
			if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field.select();
			const range = document.createRange(),
				selection = getSelection();
			range.selectNodeContents(get(`#${subject.view}-lines`));
			selection?.removeAllRanges();
			selection?.addRange(range);
		}
		const KEYS: Record<string, () => unknown> = {
			"alt+meta+KeyC": () => (placed ? copyPath(placed) : undefined),
			"alt+ArrowDown": inChanges(() => changes.hunk(1)),
			"alt+ArrowUp": inChanges(() => changes.hunk(-1)),
			"alt+meta+ArrowDown": inChanges(() => changes.file(1)),
			"alt+meta+ArrowUp": inChanges(() => changes.file(-1)),
			"alt+meta+KeyO": inChanges(() => changes.openInFiles()),
			"alt+meta+KeyA": inChanges(() => changes.toggleAll()),
			"ctrl+meta+KeyS": togglePanel,
			"shift+meta+KeyO": () => hostCommand("openFolder"),
			"meta+Digit1": () => enter("files"),
			"meta+Digit2": () => enter("changes"),
			"meta+KeyR": () => part().refresh(),
			"meta+KeyE": () => (subject.view === "files" ? files.edit() : false),
			"meta+KeyD": () => review.askSelection(),
			"alt+meta+KeyM": () => review.askWhole(),
			"meta+KeyF": openFind,
			"meta+KeyA": () => (inField() ? false : selectAll()),
			"meta+KeyG": () => step(1),
			"shift+meta+KeyG": () => step(-1),
			Escape: escapeKey,
		};
		function key(event: KeyboardEvent) {
			if (event.defaultPrevented) return;
			const run = KEYS[chord(event)],
				handled = run ? run() : typeToFilter(event);
			if (handled !== false) event.preventDefault();
		}
		function typeToFilter(event: KeyboardEvent) {
			const target = event.target as HTMLElement | null;
			// A key with Command, Control or Option is a command, which the View menu or the keys above own.
			const command = event.metaKey || event.ctrlKey || event.altKey;
			if (command || event.key.length !== 1 || event.key === " ") return false;
			if (target?.closest("input, textarea, select, [popover], [role=tree]")) return false;
			part().focusFilter(event.key);
			return true;
		}
		listen(document, "keydown", key as EventListener);

		// Each text field keeps its own Undo and Redo. WebKit's one history for the page would undo
		// typing in whichever field had it, also a field the page has since cleared, such as the
		// overall comment of a sent batch.
		const fieldHistory = api.createFieldHistory();
		function textField(target: EventTarget | null) {
			if (target instanceof HTMLTextAreaElement) return target;
			return target instanceof HTMLInputElement && ["text", "search", ""].includes(target.type) ? target : null;
		}
		listen(document, "beforeinput", ((event: InputEvent) => {
			const field = textField(event.target);
			if (!field) return;
			if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") {
				fieldHistory.record(field, event.inputType);
				return;
			}
			event.preventDefault();
			const focused = textField(document.activeElement);
			if (focused) fieldHistory.step(focused, event.inputType === "historyUndo" ? "undo" : "redo");
		}) as EventListener);

		// A changed file on disk shows the refresh notice when the window comes back; the content
		// stays until Refresh.
		async function check() {
			if (checking || !info) return;
			checking = true;
			try {
				await part().check();
			} finally {
				checking = false;
			}
		}
		listen(window, "focus", () => void check());

		get("#scrim").addEventListener("click", () => closeDrawer());
		const grip = get("#grip"),
			// The panel's default width is the stylesheet's; a double click on the grip returns to it.
			panelWidth = Number.parseFloat(getComputedStyle(app).getPropertyValue("--outline-w"));
		grip.setAttribute("aria-valuenow", String(panelWidth));
		grip.setAttribute("aria-valuemin", "240");
		function setWidth(width: number) {
			const value = Math.round(Math.max(240, Math.min(460, width)));
			app.style.setProperty("--outline-w", `${value}px`);
			grip.setAttribute("aria-valuenow", String(value));
		}
		let dragging: number | null = null;
		grip.addEventListener("pointerdown", (event) => {
			// A drag of the edge moves it; it selects no text in the panel.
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

		setView("files");
		place(null, "");
		drawAsk();
		host.send("ready");
		return {
			host,
			dispose() {
				for (const fn of off) fn();
				off.length = 0;
				host.dispose();
			},
		};
	};
	if (!root.readerDeferBoot) api.bootProject();
})();
