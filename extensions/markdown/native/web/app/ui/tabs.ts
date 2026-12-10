(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;

	const TAB_ICONS: Record<PaneTabKind, string> = {
		published: "doc",
		response: "response",
		file: "file",
		"local-file": "file",
		scratchpad: "pen",
		copy: "pen",
		code: "code",
		comparison: "compare",
	};

	const TAB_DATA_KIND: Record<PaneTabKind, string> = {
		published: "published",
		response: "response",
		file: "file",
		"local-file": "file",
		scratchpad: "draft",
		copy: "draft",
		code: "code",
		comparison: "compare",
	};

	api.createTabs = ({ hostCommand, onToggleExplorer }) => {
		const bar = get("#tabs"),
			menu = get("#tabsmenu");
		let current: PaneTabPayload[] = [],
			explorerShown = true,
			explorerEnabled = true;

		const explorerButton = el(
			"button",
			{
				type: "button",
				class: "btn-i explorer-toggle",
				id: "b-explorer",
				"aria-label": "Explorer",
				"aria-controls": "explorer",
				"aria-pressed": "true",
				title: "Show or hide Explorer (⌃⌘S)",
			},
			icon("outline"),
		);
		explorerButton.addEventListener("click", onToggleExplorer);

		const list = el("div", { class: "tabs-list", role: "presentation" });

		const allButton = el(
			"button",
			{
				type: "button",
				class: "btn-i tabs-all",
				id: "b-all-tabs",
				"aria-label": "All tabs",
				"aria-haspopup": "menu",
				"aria-controls": "tabsmenu",
				title: "All tabs",
			},
			icon("chev"),
		);
		allButton.addEventListener("click", () => {
			drawMenu();
			menu.togglePopover();
		});

		const newButton = el(
			"button",
			{
				type: "button",
				class: "btn-i tabs-new",
				id: "b-new-tab",
				"aria-label": "New tab",
				title: "New scratchpad (⌘N)",
			},
			icon("plus"),
		);
		newButton.addEventListener("click", () => void hostCommand("tabNew"));

		bar.replaceChildren(explorerButton, list, allButton, newButton);

		function updateDensity() {
			const count = current.length;
			if (!count || !list.clientWidth) {
				delete bar.dataset.density;
				return;
			}
			const each = list.clientWidth / count;
			if (each < 24) bar.dataset.density = "minimal";
			else if (each < 48) bar.dataset.density = "tight";
			else delete bar.dataset.density;
		}

		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(updateDensity) : undefined;
		observer?.observe(list);

		function tabButton(tab: PaneTabPayload) {
			const title = tab.title || "Untitled";
			const close = el(
				"span",
				{
					role: "button",
					class: "tab-close",
					"aria-label": `Close ${title}`,
					title: "Close tab (⌘W)",
				},
				icon("x"),
			);
			close.addEventListener("click", (event) => {
				event.stopPropagation();
				void hostCommand("tabClose", { id: tab.id });
			});

			const end = el("span", { class: "tab-end" }, el("span", { class: "tab-dot", "aria-hidden": "true" }), close);

			const attrs: Record<string, string> = {
				type: "button",
				role: "tab",
				class: "tab",
				"aria-selected": String(tab.active),
				"data-tab-id": tab.id,
				"data-kind": TAB_DATA_KIND[tab.kind] ?? "doc",
				title,
			};
			if (tab.preview) attrs["data-preview"] = "true";
			if (tab.dirty) attrs["data-dirty"] = "true";

			const button = el(
				"button",
				attrs,
				el("span", { class: "tab-kind", "aria-hidden": "true" }, icon(TAB_ICONS[tab.kind] ?? "doc")),
				el("span", { class: "tab-title" }, title),
				end,
			);
			button.addEventListener("click", () => {
				if (!tab.active) void hostCommand("tabActivate", { id: tab.id });
			});
			button.addEventListener("dblclick", () => {
				if (tab.preview) void hostCommand("tabKeep", { id: tab.id });
			});
			button.addEventListener("mousedown", (event) => {
				if (event.button === 1) event.preventDefault();
			});
			button.addEventListener("auxclick", (event) => {
				if (event.button !== 1) return;
				event.preventDefault();
				void hostCommand("tabClose", { id: tab.id });
			});
			return button;
		}

		function drawMenu() {
			if (!current.length) {
				menu.replaceChildren(el("div", { class: "sec" }, "No open tabs"));
				return;
			}
			menu.replaceChildren(
				...current.map((tab) => {
					const title = tab.title || "Untitled";
					const b = el(
						"button",
						{
							type: "button",
							class: "item tab-menu-item",
							role: "menuitemradio",
							"aria-checked": String(tab.active),
							...(tab.preview ? { "data-preview": "true" } : {}),
						},
						el(
							"span",
							{ class: "tab-kind", "data-kind": TAB_DATA_KIND[tab.kind] ?? "doc", "aria-hidden": "true" },
							icon(TAB_ICONS[tab.kind] ?? "doc"),
						),
						el("span", { class: "lbl" }, title),
						tab.dirty ? el("span", { class: "tab-menu-dot", "aria-label": "Unsaved edits" }) : "",
						el("span", { class: "tick" }, icon("check")),
					);
					b.addEventListener("click", () => {
						menu.hidePopover();
						void hostCommand("tabActivate", { id: tab.id });
					});
					return b;
				}),
			);
		}

		function syncExplorerButton() {
			explorerButton.hidden = !explorerEnabled;
			explorerButton.setAttribute("aria-pressed", String(explorerShown));
		}

		function render() {
			list.replaceChildren(...current.map(tabButton));
			allButton.disabled = current.length === 0;
			syncExplorerButton();
			updateDensity();
		}

		render();

		return {
			update(tabs, explorerAvailable) {
				current = tabs;
				explorerEnabled = explorerAvailable;
				render();
			},
			syncExplorer(open, available) {
				explorerShown = open;
				explorerEnabled = available;
				syncExplorerButton();
			},
			dispose() {
				observer?.disconnect();
			},
		};
	};
})();
