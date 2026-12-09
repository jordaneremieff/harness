(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const GLYPH: Record<ProjectTreeNode["kind"], string> = { dir: "file", file: "doc", link: "link" };
	const megabytes = (size: number) => `${(size / (1024 * 1024)).toFixed(1)} MB`;

	// Files: a filtered tree of the folder in the panel, and the chosen file as numbered,
	// coloured, read-only text.
	api.createProjectFiles = (ctx) => {
		const { model, syntax } = ctx;
		const treeBox = get("#tree"),
			filter = get<HTMLInputElement>("#tree-filter"),
			note = get("#tree-note"),
			scroller = get("#files-scroll"),
			head = get("#files-head"),
			body = get("#files-lines"),
			outdatedSlot = get("#files-outdated"),
			notices = api.createProjectNotices(get("#files-notices"));
		const lines = api.createProjectLines(scroller, body);
		const view: ProjectTreeView = { expanded: new Set(), collapsed: new Set(), terms: [] };
		let tree: ProjectTree | null = null,
			loading: Promise<void> | null = null,
			rows: ProjectTreeRow[] = [],
			active = 0,
			current: ProjectFileReply | null = null,
			texts: string[] = [],
			changed = new Set<string>(),
			opening = 0;

		function drawRow(index: number) {
			const row = rows[index],
				node = (tree as ProjectTree).nodes[row.node];
			const item = el(
				"div",
				{
					class: "tree-row",
					role: "treeitem",
					id: `tree-${index}`,
					"aria-level": String(row.depth + 1),
					"aria-selected": String(node.path === current?.path),
					"data-kind": node.kind,
				},
				el("span", { class: "twisty", "aria-hidden": "true" }, node.kind === "dir" ? icon("chev") : ""),
				el("span", { class: "tile", "aria-hidden": "true" }, icon(GLYPH[node.kind])),
				el("span", { class: "name" }, node.name),
				node.status === "new" ? el("span", { class: "tag-new" }, "new") : "",
			);
			countComments(item, node);
			item.style.setProperty("--depth", String(row.depth));
			if (node.kind === "dir") item.setAttribute("aria-expanded", String(row.open));
			if (index === active) item.dataset.active = "";
			if (changed.has(node.path)) item.dataset.changed = "";
			return item;
		}
		/** The open and pending comments on a file, after its name. */
		function countComments(item: HTMLElement, node: ProjectTreeNode) {
			const count = node.kind === "file" ? ctx.review.count(node.path) : 0;
			if (!count) return;
			item.dataset.commentCount = String(count);
			item.append(el("span", { class: "comment-count", "aria-label": `${count} comments` }, String(count)));
		}
		const list = api.createProjectList(treeBox, drawRow);

		function setRows(keep?: string) {
			if (!tree) return;
			rows = model.visibleRows(tree, view);
			const at = keep ? rows.findIndex((row) => tree?.nodes[row.node].path === keep) : -1;
			active = at >= 0 ? at : Math.min(active, Math.max(0, rows.length - 1));
			list.set(rows.length);
			describeActive();
		}
		function describeActive() {
			if (rows.length) treeBox.setAttribute("aria-activedescendant", `tree-${active}`);
			else treeBox.removeAttribute("aria-activedescendant");
		}
		function activePath() {
			return tree && rows[active] ? tree.nodes[rows[active].node].path : undefined;
		}
		function move(index: number) {
			active = Math.max(0, Math.min(rows.length - 1, index));
			list.reveal(active);
			describeActive();
		}
		async function loadTree() {
			const reply = await ctx.request<{ entries: ProjectEntry[]; truncated: boolean }>("projectTree");
			tree = model.buildTree(reply.entries);
			note.hidden = !reply.truncated;
			note.textContent = reply.truncated ? "Showing the first 50,000 entries" : "";
			setRows(activePath());
		}
		function ensureTree() {
			loading ??= loadTree().catch((error) => {
				loading = null;
				note.hidden = false;
				note.textContent = `The folder could not be listed: ${String(error instanceof Error ? error.message : error)}`;
			});
			return loading;
		}
		/** Opens the folders above a path and makes its row the active one. */
		function revealPath(path: string) {
			for (const folder of model.ancestors(path)) {
				view.expanded.add(folder);
				view.collapsed.delete(folder);
			}
			setRows(path);
			list.reveal(active);
		}
		function toggle(path: string, open: boolean) {
			const set = view.terms.length ? view.collapsed : view.expanded;
			if (open === !view.terms.length) set.add(path);
			else set.delete(path);
			setRows(path);
		}
		const actions: Record<string, (value: never) => unknown> = {
			move: (index: number) => move(index),
			filter: (text: string) => focusFilter(text),
			open: (path: string) => part.show(path),
			expand: (path: string) => toggle(path, true),
			collapse: (path: string) => toggle(path, false),
		};
		function act(action: ProjectTreeAction) {
			if (!action) return false;
			const [kind, value] = Object.entries(action)[0];
			actions[kind](value as never);
			return true;
		}
		function focusFilter(text?: string) {
			filter.focus();
			if (text === undefined) return filter.select();
			filter.value += text;
			applyFilter();
		}
		function applyFilter() {
			view.terms = model.filterTerms(filter.value);
			view.collapsed.clear();
			setRows();
			// The first match is the active row, so Enter opens it.
			if (view.terms.length && tree)
				move(
					Math.max(
						0,
						rows.findIndex((row) => tree?.nodes[row.node].kind !== "dir"),
					),
				);
		}
		treeBox.addEventListener("keydown", (event) => {
			if (!tree) return;
			if (act(model.treeKey(tree, rows, active, event, list.page()))) event.preventDefault();
		});
		treeBox.addEventListener("click", (event) => {
			const row = (event.target as Element).closest<HTMLElement>(".tree-row");
			if (!row || !tree) return;
			active = Number(row.id.slice(5));
			const entry = rows[active],
				node = tree.nodes[entry.node];
			if (node.kind === "dir") toggle(node.path, !entry.open);
			else void part.show(node.path);
			treeBox.focus({ preventScroll: true });
		});
		filter.addEventListener("input", applyFilter);
		filter.addEventListener("keydown", (event) => {
			if (event.key === "ArrowDown" || event.key === "Enter") {
				event.preventDefault();
				if (event.key === "Enter" && tree && rows[active]) act(model.treeKey(tree, rows, active, event));
				else treeBox.focus();
			} else if (event.key === "Escape" && filter.value) {
				event.preventDefault();
				event.stopPropagation();
				filter.value = "";
				applyFilter();
			}
		});

		function stateText(reply: ProjectFileReply) {
			if (reply.state === "binary") return "Binary file, not shown";
			if (reply.state === "tooLarge") return `Too large to show here (${megabytes(reply.size)})`;
			if (reply.state === "unavailable") return "Not available locally";
			return "This file is not on disk.";
		}
		function textButton(label: string, image: string, run: () => unknown) {
			const b = el("button", { type: "button", class: "text-b" }, icon(image), el("span", {}, label));
			b.addEventListener("click", () => void run());
			return b;
		}
		function drawHead(reply: ProjectFileReply) {
			head.replaceChildren();
			if (changed.has(reply.path))
				head.append(textButton("Show changes", "compare", () => ctx.showChanges(reply.path)));
			head.hidden = !head.childElementCount;
		}
		function drawState(reply: ProjectFileReply) {
			const copy = el("button", { type: "button", class: "text-b" }, icon("copy"), el("span", {}, "Copy path"));
			copy.addEventListener("click", () => void ctx.copyPath(reply.absolute));
			const box = el("div", { class: "file-state" }, el("p", {}, stateText(reply)));
			if (reply.state === "tooLarge") box.append(copy);
			lines.set(0, () => el("div"));
			body.replaceChildren(box);
		}
		function drawText(reply: ProjectFileReply) {
			const text = reply.text ?? "";
			texts = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
			if (texts.length > 1 && texts[texts.length - 1] === "") texts.pop();
			const language = model.languageFor(reply.path, reply.language, text, syntax),
				whole = text.length <= 200_000 ? model.tokenLines(texts.join("\n"), language, syntax) : null;
			const tokens = (index: number) => {
				if (whole) return whole[index] ?? [];
				return language ? syntax.tokens(texts[index], language) : [{ text: texts[index] }];
			};
			body.style.setProperty("--digits", String(String(texts.length).length));
			lines.set(texts.length, (index) => api.projectCodeLine(index + 1, model.segments(tokens(index))));
		}
		// Comments on the shown file: under their last line, or at the top when the file changed since.
		const surface: ProjectReviewSurface = {
			view: () => (current ? { subject: "file", path: current.path, digests: { file: current.digest } } : null),
			sideLines: async () => texts.map((text, index) => ({ number: index + 1, text })),
			reveal(_side, line) {
				if (line === null || line > texts.length) scroller.scrollTop = 0;
				else lines.reveal(line - 1, "centre");
			},
			restyle: () => lines.restyle(),
			language: () => (current ? model.languageFor(current.path, current.language, "", syntax) : ""),
		};
		lines.decorate(
			(index) => ctx.review.under(surface, "file", index + 1, index + 1),
			(index, row) => ctx.review.style(surface, [{ side: "file", line: index + 1 }], row),
		);
		ctx.review.attach(surface, body);
		function drawOutdated() {
			ctx.review.outdated(surface, outdatedSlot);
		}
		function draw(reply: ProjectFileReply, line?: number) {
			current = reply;
			texts = [];
			notices.remove("refresh");
			drawHead(reply);
			if (reply.state === "text") drawText(reply);
			else drawState(reply);
			drawOutdated();
			scroller.scrollTop = 0;
			if (line) lines.reveal(line - 1, "centre");
			list.redraw();
			part.place();
		}
		async function load(path: string) {
			return ctx.request<ProjectFileReply>("projectFile", { path });
		}
		function anchor(): ProjectAnchor | null {
			const top = lines.firstVisible();
			if (!current || !top) return null;
			return { path: current.path, side: "new", number: top.index + 1, text: texts[top.index], offset: top.offset };
		}
		function restore(saved: ProjectAnchor | null) {
			if (!saved || saved.path !== current?.path) return;
			const at = model.findAnchor(
				texts.map((text, index) => ({ number: index + 1, text })),
				saved,
			);
			if (at >= 0) lines.reveal(at, "top", saved.offset);
		}

		async function open(path: string, ticket: number, line?: number) {
			try {
				const reply = await load(path);
				if (ticket === opening) draw(reply, line);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				if (ticket === opening) notices.show("error", `The file could not be opened: ${reason}`, "warn");
			}
		}

		/**
		 * The Markdown file for the reader: the focused tree row's, else the shown file. The shown file
		 * opens at its first visible line.
		 */
		function readerTarget(): { path: string; line?: number } | null {
			const path = document.activeElement === treeBox ? rowPath() : current?.path;
			if (!path || !model.isMarkdown(path)) return null;
			const top = path === current?.path ? lines.firstVisible() : null;
			return top ? { path, line: top.index + 1 } : { path };
		}
		function rowPath() {
			const node = tree && rows[active] ? tree.nodes[rows[active].node] : null;
			return node?.kind === "file" ? node.path : undefined;
		}

		const part: ProjectFilesPart = {
			async show(path, line) {
				const ticket = ++opening;
				ctx.update({ view: "files", path, line });
				const listing = ensureTree();
				if (!path) {
					await listing;
					part.place();
					return;
				}
				ctx.closeDrawer();
				await open(path, ticket, line);
				await listing;
				if (ticket === opening) revealPath(path);
			},
			async enter() {
				ctx.update({ view: "files", path: current?.path, line: undefined });
				part.place();
				await ensureTree();
			},
			shownPath: () => current?.path,
			async edit() {
				const target = readerTarget();
				if (!target) return;
				await ctx.request("projectOpenFile", target).catch((error) => {
					const reason = error instanceof Error ? error.message : String(error);
					notices.show("error", `The file could not be opened: ${reason}`, "warn");
				});
			},
			focusFilter,
			focusPanel() {
				void ensureTree();
				treeBox.focus();
			},
			setChanged(paths) {
				changed = paths;
				list.redraw();
				if (current) drawHead(current);
			},
			findLines: () => texts,
			revealMatch(match) {
				api.projectFind(match && lines.element(match.line), match);
				if (match) lines.reveal(match.line, "nearest");
			},
			async check() {
				if (!current) return;
				const shown = current;
				const reply = await load(shown.path).catch(() => null);
				if (reply && current === shown && reply.digest !== shown.digest)
					notices.show("refresh", "Changed since you opened this.", "info", [
						{ label: "Refresh", run: () => void part.refresh() },
					]);
			},
			async refresh() {
				const saved = anchor();
				notices.remove("refresh");
				loading = null;
				const listing = ensureTree();
				if (current) {
					const top = scroller.scrollTop;
					draw(await load(current.path));
					scroller.scrollTop = top;
					restore(saved);
				}
				await listing;
			},
			place() {
				ctx.place(current?.absolute ?? null, model.placeState(ctx.subject()));
			},
			reset() {
				tree = null;
				loading = null;
				rows = [];
				current = null;
				texts = [];
				view.expanded.clear();
				view.collapsed.clear();
				view.terms = [];
				filter.value = "";
				head.replaceChildren();
				lines.set(0, () => el("div"));
				body.replaceChildren();
				outdatedSlot.replaceChildren();
				notices.clear();
				list.set(0);
			},
			comments() {
				list.redraw();
				lines.redecorate();
				drawOutdated();
			},
		};
		return part;
	};
})();
