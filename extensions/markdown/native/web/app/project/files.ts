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
		api.projectCopy(body, lines, (index) => texts[index] ?? null);
		const view: ProjectTreeView = { openFolders: false, toggled: new Set(), collapsed: new Set(), terms: [] };
		let loading: Promise<void> | null = null,
			current: ProjectFileReply | null = null,
			texts: string[] = [],
			changed = new Set<string>(),
			opening = 0;
		// The listing as native sent it, with the entries of each ignored folder opened since; a
		// lazy folder asks native for its entries once, the first time it shows open.
		let entries: ProjectEntry[] = [],
			listed: ProjectTree | null = null,
			listing = 0;
		const expanding = new Set<string>();

		const tree = api.createProjectTree({
			box: treeBox,
			filter,
			id: "tree",
			model,
			view,
			selected: () => current?.path,
			open: (path) => void part.show(path),
			onRows(rows) {
				for (const row of rows) {
					const node = listed?.nodes[row.node];
					if (row.open && node?.lazy) void expand(node.path);
				}
			},
			cells: (node) => [
				el("span", { class: "tile", "aria-hidden": "true" }, icon(GLYPH[node.kind])),
				el("span", { class: changed.has(node.path) ? "name changed" : "name" }, node.name),
				node.status === "new" ? el("span", { class: "tag-new" }, "new") : "",
				commentCount(node),
			],
			decorate(item, node) {
				const count = node.kind === "file" ? ctx.review.count(node.path) : 0;
				if (count) item.dataset.commentCount = String(count);
				if (node.status === "ignored") item.dataset.ignored = "";
			},
		});
		/** The open and pending comments on a file, after its name. */
		function commentCount(node: ProjectTreeNode) {
			const count = node.kind === "file" ? ctx.review.count(node.path) : 0;
			return count ? el("span", { class: "comment-count", "aria-label": `${count} comments` }, String(count)) : "";
		}

		function setListing(next: ProjectEntry[]) {
			entries = next;
			listed = model.buildTree(entries);
			tree.set(listed);
		}
		async function loadTree() {
			const ticket = ++listing;
			const reply = await ctx.request<{ entries: ProjectEntry[]; truncated: boolean }>("projectTree");
			if (ticket !== listing) return;
			expanding.clear();
			note.hidden = !reply.truncated;
			note.textContent = reply.truncated ? "Showing the first 50,000 entries" : "";
			setListing(reply.entries);
		}
		/** Lists the entries of an opened lazy folder into the tree. A folder that fails stays empty until the next listing. */
		async function expand(path: string) {
			if (expanding.has(path)) return;
			expanding.add(path);
			const ticket = listing;
			const reply = await ctx
				.request<{ entries: ProjectEntry[]; truncated: boolean }>("projectTree", { path })
				.catch((error: unknown) => {
					if (ticket === listing) showNote(`${path} could not be listed: ${reasonOf(error)}`);
					return null;
				});
			if (!reply || ticket !== listing) return;
			if (reply.truncated) showNote(`Showing the first 50,000 entries of ${path}`);
			const opened = entries.map((entry) =>
				entry.path === path && entry.kind === "dir" ? { path, kind: entry.kind, status: entry.status } : entry,
			);
			setListing(opened.concat(reply.entries));
		}
		function showNote(text: string) {
			note.hidden = false;
			note.textContent = text;
		}
		const reasonOf = (error: unknown) => String(error instanceof Error ? error.message : error);
		function ensureTree() {
			loading ??= loadTree().catch((error) => {
				loading = null;
				note.hidden = false;
				note.textContent = `The folder could not be listed: ${String(error instanceof Error ? error.message : error)}`;
			});
			return loading;
		}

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
			// Another file opens at its top and left edge.
			scroller.scrollTop = 0;
			scroller.scrollLeft = 0;
			if (line) lines.reveal(line - 1, "centre");
			tree.redraw();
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
			const node = tree.activeNode();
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
				if (ticket === opening) tree.reveal(path);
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
			focusFilter: (text) => tree.focusFilter(text),
			focusPanel() {
				void ensureTree();
				treeBox.focus();
			},
			setChanged(paths) {
				changed = paths;
				tree.redraw();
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
					const top = scroller.scrollTop,
						left = scroller.scrollLeft;
					draw(await load(current.path));
					scroller.scrollTop = top;
					scroller.scrollLeft = left;
					restore(saved);
				}
				await listing;
			},
			place() {
				ctx.place(current?.absolute ?? null, model.placeState(ctx.subject()));
			},
			reset() {
				loading = null;
				listing++;
				entries = [];
				listed = null;
				expanding.clear();
				current = null;
				texts = [];
				view.toggled.clear();
				tree.clear();
				tree.set(null);
				head.replaceChildren();
				lines.set(0, () => el("div"));
				body.replaceChildren();
				outdatedSlot.replaceChildren();
				notices.clear();
			},
			comments() {
				tree.redraw();
				lines.redecorate();
				drawOutdated();
			},
		};
		return part;
	};
})();
