(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { get } = api.uiDOM;
	const DEFAULT_WIDTH = 280;
	const MIN_WIDTH = 200;
	const MAX_WIDTH = 460;

	api.createExplorer = (options) => {
		const { host, app } = options;
		const explorerEl = get("#explorer"),
			tabsRow = get("#explorer-tabs"),
			grip = get("#grip"),
			scrim = get("#scrim");

		const hasContents = !!options.hasContents;
		let available = true,
			root: PaneRoot | null = null,
			open = true,
			width = DEFAULT_WIDTH,
			storedSection: ExplorerSection = hasContents ? "contents" : "files",
			applying = false,
			filterTimer: ReturnType<typeof setTimeout> | undefined;

		const off: (() => void)[] = [];

		function listen(target: EventTarget, type: string, handler: EventListener) {
			target.addEventListener(type, handler);
			off.push(() => target.removeEventListener(type, handler));
		}

		function narrow() {
			return typeof matchMedia === "function" ? matchMedia("(width < 680px)").matches : app.clientWidth < 680;
		}

		function shownSection(): ExplorerSection {
			if (!hasContents && storedSection === "contents") return "files";
			return storedSection;
		}

		function clampWidth(value: number) {
			return Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, value)));
		}

		function applyOpenDOM() {
			app.dataset.explorer = available && open ? "open" : "closed";
			explorerEl.hidden = !available;
			grip.hidden = !available || !open;
			options.onSync?.(open, available);
		}

		function applyWidthDOM(value: number) {
			width = clampWidth(value);
			app.style.setProperty("--explorer-w", `${width}px`);
			grip.setAttribute("aria-valuenow", String(width));
		}

		function applySectionDOM() {
			const current = shownSection();
			for (const btn of tabsRow.querySelectorAll<HTMLElement>("[data-section]")) {
				const match = btn.dataset.section === current;
				btn.setAttribute("aria-selected", String(match));
			}
			for (const part of explorerEl.querySelectorAll<HTMLElement>(".explorer-part[data-section]")) {
				part.hidden = part.dataset.section !== current;
			}
		}

		const files = api.createExplorerFiles({
			model: api.projectModel,
			request: <T>(type: string, fields: Record<string, unknown> = {}) => host.request(type, fields) as Promise<T>,
			hostCommand: options.hostCommand,
			closeDrawer,
			commentCount: options.commentCount,
			onStateChange: scheduleMirror,
		});

		const changes = api.createExplorerChanges({
			model: api.projectModel,
			request: <T>(type: string, fields: Record<string, unknown> = {}) => host.request(type, fields) as Promise<T>,
			hostCommand: options.hostCommand,
			toast: options.toast,
			closeDrawer,
			rootGit: () => ({
				ready: root !== null,
				available: root?.git ?? false,
				reason: root?.git === false ? "This folder is not a git repository." : undefined,
			}),
			commentCount: options.commentCount,
			onChangedPaths(paths) {
				files.setChanged(paths);
				options.onChangedPaths?.(paths);
			},
			onStateChange: scheduleMirror,
		});

		const library = api.createExplorerLibrary({
			host,
			hostCommand: options.hostCommand,
			toast: options.toast,
			notice: options.notice,
			removeNotice: options.removeNotice,
			closeDrawer,
			narrow,
			onStateChange: scheduleMirror,
		});

		function currentState(): ExplorerState {
			return {
				open,
				width,
				section: storedSection,
				files: files.state(),
				changes: changes.state(),
				library: library.state(),
			};
		}

		function sendMirror() {
			clearTimeout(filterTimer);
			filterTimer = undefined;
			if (applying) return;
			host.send("explorer", { state: currentState() });
		}

		function scheduleMirror(immediate = true) {
			if (applying) return;
			clearTimeout(filterTimer);
			if (immediate) {
				sendMirror();
				return;
			}
			filterTimer = setTimeout(sendMirror, 150);
		}

		function loadSection(section: ExplorerSection) {
			if (!available || !root) return;
			if (section === "files") void files.ensure();
			else if (section === "changes") void changes.ensure();
			else if (section === "library") void library.ensure();
		}

		function selectSection(section: ExplorerSection, notify = true) {
			if (!hasContents && section === "contents") section = "files";
			storedSection = section;
			applySectionDOM();
			loadSection(shownSection());
			if (notify) sendMirror();
		}

		function closeDrawer() {
			if (app.dataset.drawer !== "open") return false;
			delete app.dataset.drawer;
			options.onFocusReturn?.();
			return true;
		}

		function redrawActiveSection() {
			const section = shownSection();
			if (section === "files") files.redraw();
			else if (section === "changes") changes.redraw();
		}

		function openDrawer() {
			app.dataset.drawer = "open";
			applySectionDOM();
			loadSection(shownSection());
			redrawActiveSection();
			focusActiveList();
		}

		function toggle() {
			if (!available) return;
			if (narrow()) {
				if (!closeDrawer()) openDrawer();
				return;
			}
			open = !open;
			applyOpenDOM();
			sendMirror();
			void options.hostCommand("saveSettings", { patch: { explorerOpen: open } });
		}

		function focusActiveList() {
			const section = shownSection();
			if (section === "files") files.focusList();
			else if (section === "changes") changes.focusList();
			else if (section === "library") library.focusList();
			else if (options.onContentsFocus) options.onContentsFocus();
			else {
				const first = explorerEl.querySelector<HTMLElement>("#outline a, #outline input");
				first?.focus();
			}
		}

		function focus(section: ExplorerSection) {
			if (!available) return;
			storedSection = section;
			if (narrow()) {
				app.dataset.drawer = "open";
			} else if (!open) {
				open = true;
				applyOpenDOM();
				void options.hostCommand("saveSettings", { patch: { explorerOpen: true } });
			}
			applySectionDOM();
			loadSection(shownSection());
			redrawActiveSection();
			focusActiveList();
			sendMirror();
		}

		function focusFilter(text?: string) {
			const section = shownSection();
			if (section === "files") files.focusFilter(text);
			else if (section === "changes") changes.focusFilter(text);
			else if (section === "library") library.focusFilter(text);
			else {
				const input = explorerEl.querySelector<HTMLInputElement>("#outline input");
				input?.focus();
				if (input && text !== undefined) {
					input.value += text;
					input.dispatchEvent(new Event("input"));
				}
			}
		}

		function highlightActiveTab(tab: PaneTabPayload | undefined) {
			const filePath =
				tab && (tab.kind === "code" || tab.kind === "file" || tab.kind === "local-file") ? tab.path : undefined;
			files.setActivePath(filePath);
			changes.setActive(tab);
			library.setActiveTab(tab);
		}

		function syncRootSections(firstRoot: boolean, rootChanged: boolean, gitChanged: boolean) {
			if (firstRoot || rootChanged) loadSection(shownSection());
			if (gitChanged && shownSection() === "changes") void changes.ensure();
			if (firstRoot || gitChanged) void changes.reloadIfPending();
		}

		function handlePane(message: PaneMessage) {
			const prevRoot = root;
			const rootChanged = prevRoot !== null && prevRoot.path !== message.root.path;
			const gitChanged = prevRoot !== null && prevRoot.path === message.root.path && prevRoot.git !== message.root.git;
			const firstRoot = prevRoot === null;
			root = message.root;
			available = message.explorerAvailable;
			if (rootChanged) {
				files.reset();
				changes.reset();
				library.reset();
			} else if (gitChanged) {
				changes.onGitChange();
			}
			applyOpenDOM();
			applySectionDOM();
			syncRootSections(firstRoot, rootChanged, gitChanged);
			highlightActiveTab(message.tabs.find((tab) => tab.active));
		}

		function applyRemoteState(next: ExplorerState) {
			applying = true;
			clearTimeout(filterTimer);
			try {
				open = next.open;
				storedSection = next.section;
				applyWidthDOM(next.width);
				applyOpenDOM();
				applySectionDOM();
				files.applyState(next.files);
				changes.applyState(next.changes);
				library.applyState(next.library);
				loadSection(shownSection());
			} finally {
				applying = false;
			}
		}

		function applySettings(patch: Record<string, unknown>) {
			applying = true;
			try {
				if (typeof patch.explorerWidth === "number") applyWidthDOM(patch.explorerWidth);
				if (typeof patch.explorerOpen === "boolean") {
					open = patch.explorerOpen;
					applyOpenDOM();
				}
			} finally {
				applying = false;
			}
		}

		// Section tabs
		for (const btn of tabsRow.querySelectorAll<HTMLButtonElement>("[data-section]")) {
			btn.addEventListener("click", () => {
				const section = btn.dataset.section as ExplorerSection | undefined;
				if (section) selectSection(section, true);
			});
		}

		// Scrim
		scrim.addEventListener("click", () => closeDrawer());

		// Resize grip
		let dragging: number | null = null;
		grip.addEventListener("pointerdown", (event) => {
			event.preventDefault();
			dragging = event.pointerId;
			grip.setPointerCapture(event.pointerId);
			app.setAttribute("data-resizing", "");
		});
		grip.addEventListener("pointermove", (event) => {
			if (dragging !== event.pointerId) return;
			applyWidthDOM(event.clientX - app.getBoundingClientRect().left);
		});
		const stopDrag = () => {
			if (dragging === null) return;
			dragging = null;
			app.removeAttribute("data-resizing");
			sendMirror();
			void options.hostCommand("saveSettings", { patch: { explorerWidth: width, explorerOpen: open } });
		};
		grip.addEventListener("pointerup", stopDrag);
		grip.addEventListener("pointercancel", stopDrag);
		grip.addEventListener("dblclick", () => {
			applyWidthDOM(DEFAULT_WIDTH);
			sendMirror();
			void options.hostCommand("saveSettings", { patch: { explorerWidth: width, explorerOpen: open } });
		});
		grip.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			event.preventDefault();
			applyWidthDOM(width + (event.key === "ArrowRight" ? 16 : -16));
			sendMirror();
			void options.hostCommand("saveSettings", { patch: { explorerWidth: width, explorerOpen: open } });
		});

		// Host messages
		off.push(
			host.on("pane", (m) => handlePane(m as unknown as PaneMessage)),
			host.on("explorer", (m) => applyRemoteState((m as { state: ExplorerState }).state)),
			host.on("standing", () => {
				void library.refresh();
			}),
			host.on("command", (m) => {
				const c = m as { name: string; args?: Record<string, unknown> };
				if (c.name === "toggleExplorer") toggle();
				else if (c.name === "focusExplorer" && typeof c.args?.section === "string")
					focus(c.args.section as ExplorerSection);
				else if (c.name === "applySettings" && c.args) applySettings(c.args);
			}),
		);

		listen(document, "visibilitychange", () => {
			if (document.visibilityState !== "visible" || !available || !root) return;
			void changes.checkToken();
			void library.checkCounts();
		});

		listen(window, "focus", () => {
			if (!available || !root) return;
			if (shownSection() === "library") void library.checkCounts();
		});

		// Initialize defaults
		const cssWidth = Number.parseFloat(getComputedStyle(app).getPropertyValue("--explorer-w"));
		if (Number.isFinite(cssWidth) && cssWidth > 0) width = clampWidth(cssWidth);
		applyWidthDOM(width);
		applyOpenDOM();
		applySectionDOM();

		return {
			get state() {
				return currentState();
			},
			get root() {
				return root;
			},
			get available() {
				return available;
			},
			files,
			changes,
			library,
			toggle,
			focus,
			closeDrawer,
			applySettings,
			focusFilter,
			onTabChange: highlightActiveTab,
			dispose() {
				clearTimeout(filterTimer);
				for (const fn of off) fn();
				off.length = 0;
				files.dispose();
				changes.dispose();
				library.dispose();
			},
		};
	};
})();
