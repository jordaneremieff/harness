(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const GLYPH: Record<ProjectTreeNode["kind"], string> = { dir: "file", file: "doc", link: "link" };
	const reasonOf = (error: unknown) => String(error instanceof Error ? error.message : error);

	api.createExplorerFiles = (ctx) => {
		const { model } = ctx;
		const treeBox = get("#tree"),
			filter = get<HTMLInputElement>("#tree-filter"),
			note = get("#tree-note");
		const view: ProjectTreeView = { openFolders: false, toggled: new Set(), collapsed: new Set(), terms: [] };
		let loading: Promise<void> | null = null,
			entries: ProjectEntry[] = [],
			listed: ProjectTree | null = null,
			listing = 0,
			activePath: string | undefined,
			changed = new Set<string>(),
			pendingLoaded: string[] = [],
			previewTimer: ReturnType<typeof setTimeout> | undefined;
		const expanding = new Set<string>(),
			loaded = new Set<string>();

		function commentCount(node: ProjectTreeNode) {
			const count = node.kind === "file" ? (ctx.commentCount?.(node.path) ?? 0) : 0;
			return count ? el("span", { class: "comment-count", "aria-label": `${count} comments` }, String(count)) : "";
		}

		function showNote(text: string) {
			note.hidden = !text;
			note.textContent = text;
		}

		const tree = api.createProjectTree({
			box: treeBox,
			filter,
			id: "tree",
			model,
			view,
			selected: () => activePath,
			select(path, reason) {
				clearTimeout(previewTimer);
				if (reason === "click") {
					ctx.closeDrawer();
					void ctx.hostCommand("explorerOpenPath", { path, preview: true });
					return;
				}
				previewTimer = setTimeout(() => {
					void ctx.hostCommand("explorerOpenPath", { path, preview: true });
				}, 60);
			},
			open(path) {
				clearTimeout(previewTimer);
				ctx.closeDrawer();
				void ctx.hostCommand("explorerOpenPath", { path, preview: false });
			},
			onStateChange(fromFilter) {
				ctx.onStateChange(!fromFilter);
			},
			onRows(rows) {
				for (const row of rows) {
					const node = listed?.nodes[row.node];
					if (row.open && node?.lazy) void expand(node.path, true);
				}
			},
			cells: (node) => [
				el("span", { class: "tile", "aria-hidden": "true" }, icon(GLYPH[node.kind])),
				el("span", { class: changed.has(node.path) ? "name changed" : "name" }, node.name),
				node.status === "new" ? el("span", { class: "tag-new" }, "new") : "",
				commentCount(node),
			],
			decorate(item, node) {
				const count = node.kind === "file" ? (ctx.commentCount?.(node.path) ?? 0) : 0;
				if (count) item.dataset.commentCount = String(count);
				if (node.status === "ignored") item.dataset.ignored = "";
			},
		});

		function setListing(next: ProjectEntry[]) {
			entries = next;
			listed = model.buildTree(entries);
			tree.set(listed);
		}

		function applyExpanded(path: string, reply: { entries: ProjectEntry[]; truncated: boolean }, notify: boolean) {
			loaded.add(path);
			if (reply.truncated) showNote(`Showing the first 50,000 entries of ${path}`);
			const opened = entries.map((entry) =>
				entry.path === path && entry.kind === "dir" ? { path, kind: entry.kind, status: entry.status } : entry,
			);
			setListing(opened.concat(reply.entries));
			if (notify) ctx.onStateChange(true);
		}

		async function expand(path: string, notify: boolean) {
			if (loaded.has(path) || expanding.has(path)) return;
			expanding.add(path);
			const ticket = listing;
			try {
				const reply = await ctx.request<{ entries: ProjectEntry[]; truncated: boolean }>("projectTree", { path });
				if (ticket === listing) applyExpanded(path, reply, notify);
			} catch (error) {
				if (ticket === listing) showNote(`${path} could not be listed: ${reasonOf(error)}`);
			} finally {
				expanding.delete(path);
			}
		}

		function syncLoaded(paths: string[]) {
			pendingLoaded = paths;
			if (!listed) return;
			for (const path of paths) {
				if (!loaded.has(path)) void expand(path, false);
			}
		}

		async function loadTree() {
			const ticket = ++listing;
			const reply = await ctx.request<{ entries: ProjectEntry[]; truncated: boolean }>("projectTree");
			if (ticket !== listing) return;
			expanding.clear();
			loaded.clear();
			showNote(reply.truncated ? "Showing the first 50,000 entries" : "");
			setListing(reply.entries);
			syncLoaded(pendingLoaded);
		}

		function ensure() {
			loading ??= loadTree().catch((error) => {
				loading = null;
				showNote(`The folder could not be listed: ${reasonOf(error)}`);
			});
			return loading;
		}

		return {
			ensure,
			async refresh() {
				loading = null;
				await ensure();
			},
			reset() {
				clearTimeout(previewTimer);
				loading = null;
				listing++;
				entries = [];
				listed = null;
				expanding.clear();
				loaded.clear();
				pendingLoaded = [];
				activePath = undefined;
				view.toggled.clear();
				tree.clear();
				tree.set(null);
				showNote("");
			},
			setChanged(paths) {
				changed = paths;
				tree.redraw();
			},
			setActivePath(path) {
				if (activePath === path) return;
				activePath = path;
				tree.redraw();
			},
			state(): ExplorerFilesState {
				return {
					filter: filter.value,
					toggled: [...view.toggled].sort(),
					collapsed: [...view.collapsed].sort(),
					loaded: [...loaded].sort(),
				};
			},
			applyState(next) {
				view.toggled = new Set(next.toggled);
				view.collapsed = new Set(next.collapsed);
				filter.value = next.filter;
				tree.syncFilter();
				syncLoaded(next.loaded);
			},
			focusList() {
				void ensure().then(() => tree.redraw());
				tree.redraw();
				treeBox.focus();
			},
			focusFilter(text) {
				tree.focusFilter(text);
			},
			redraw() {
				tree.redraw();
			},
			dispose() {
				clearTimeout(previewTimer);
			},
		};
	};
})();
