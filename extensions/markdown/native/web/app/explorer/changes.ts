(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const MISSING = "\u2026";
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
	type Digests = { oldDigest: string; newDigest: string };

	api.createExplorerChanges = (ctx) => {
		const { model } = ctx;
		const pick = get("#compare-pick"),
			menu = get("#comparemenu"),
			filter = get<HTMLInputElement>("#changes-filter"),
			note = get("#changes-note"),
			listBox = get("#changes-list");

		let commits: ProjectLogReply["commits"] = [],
			compare: ProjectCompare = { kind: "uncommitted" },
			hasCompare = false,
			reply: ProjectCompareReply | null = null,
			effective: ProjectCompare | null = null,
			files: ProjectChangedFile[] = [],
			byPath = new Map<string, ProjectChangedFile>(),
			highlightedPath: string | undefined,
			sums: ProjectFolderSum[] = [],
			commentSums: number[] = [],
			reviewed: ProjectReviewedItem[] = [],
			loadTicket = 0,
			loading: Promise<void> | null = null,
			keyTimer: ReturnType<typeof setTimeout> | undefined;

		const digests = new Map<string, Digests>(),
			kept = new Map<string, { toggled: Set<string>; paths: Set<string> }>();
		const view: ProjectTreeView = { openFolders: true, toggled: new Set(), collapsed: new Set(), terms: [] };

		function isReviewed(path: string) {
			const known = digests.get(path);
			return !!known && model.isReviewed(reviewed, path, known.oldDigest, known.newDigest);
		}

		type Counts = { added?: number; removed?: number; binary?: boolean };
		function countTexts(item: Counts, missing = false) {
			const added = item.binary ? "bin" : item.added ? `+${item.added}` : "";
			return [missing ? added + MISSING : added, item.removed ? `\u2212${item.removed}` : ""];
		}

		function counts(item: Counts, missing = false) {
			const [added, removed] = countTexts(item, missing);
			const add = el("span", { class: "add" }, missing ? added.slice(0, -1) : added);
			if (missing) add.append(el("span", { class: "nc" }, MISSING));
			return [add, el("span", { class: "del" }, removed)];
		}

		function rowTexts(node: ProjectTreeNode, row: ProjectTreeRow) {
			const file = node.kind === "dir" ? undefined : byPath.get(node.path),
				sum = node.kind === "dir" && !row.open ? sums[row.node] : undefined;
			if (file) return countTexts(file, !model.counted(file));
			return sum?.files ? countTexts(sum, sum.uncounted > 0) : null;
		}

		function columnTexts(node: ProjectTreeNode, row: ProjectTreeRow) {
			const texts = rowTexts(node, row);
			if (!texts) return null;
			const comments = rowComments(node, row),
				sum = sums[row.node];
			return {
				add: texts[0],
				del: texts[1],
				cc: comments ? String(comments) : "",
				rv: node.kind === "dir" ? `${sum.reviewed}/${sum.files}` : "",
			};
		}

		function widenColumns(rows: readonly ProjectTreeRow[]) {
			const tree = filesTree.tree;
			const shown = tree ? rows.map((row) => columnTexts(tree.nodes[row.node], row)) : [];
			for (const key of ["add", "del", "cc", "rv"] as const) {
				const widest = Math.max(0, ...shown.map((cells) => (cells ? [...cells[key]].length : 0)));
				listBox.style.setProperty(`--${key}-w`, `${widest}ch`);
			}
		}

		function fileNotes(file: ProjectChangedFile) {
			const notes = file.oldPath ? [`Renamed from ${file.oldPath}`] : [];
			if (!model.counted(file))
				notes.push("Lines not counted: a large comparison counts the lines of its first files only.");
			return notes;
		}

		function folderNotes(sum: ProjectFolderSum | undefined) {
			if (!sum?.uncounted) return [];
			const many = sum.uncounted === 1 ? "1 file" : `${sum.uncounted} files`;
			return [`The sums leave out ${many} whose lines were not counted.`];
		}

		function rowTitle(node: ProjectTreeNode, row: ProjectTreeRow) {
			const file = node.kind === "dir" ? undefined : byPath.get(node.path);
			return [node.path, ...(file ? fileNotes(file) : folderNotes(sums[row.node]))].join("\n");
		}

		function addComments(tree: ProjectTree, path: string) {
			const count = ctx.commentCount?.(path) ?? 0,
				index = tree.index.get(path);
			if (!count || index === undefined) return;
			for (let at = tree.nodes[index].parent; at >= 0; at = tree.nodes[at].parent)
				commentSums[at] = (commentSums[at] ?? 0) + count;
		}

		function resum(tree = filesTree.tree) {
			sums = tree ? model.folderSums(tree, files, isReviewed) : [];
			commentSums = [];
			if (tree) for (const file of files) addComments(tree, file.path);
		}

		function rowComments(node: ProjectTreeNode, row: ProjectTreeRow) {
			if (node.kind !== "dir") return byPath.has(node.path) ? (ctx.commentCount?.(node.path) ?? 0) : 0;
			return row.open ? 0 : (commentSums[row.node] ?? 0);
		}

		function tile(status: ProjectChangedFile["status"]) {
			return el(
				"span",
				{ class: "tile", "data-status": status, role: "img", "aria-label": model.statusWord(status) },
				status,
			);
		}

		function commentCount(count: number) {
			return el(
				"span",
				count ? { class: "cc comment-count", "aria-label": `${count} comments` } : { class: "cc comment-count" },
				count ? String(count) : "",
			);
		}

		function mark(path: string) {
			const box = el("input", { type: "checkbox", class: "rv", "aria-label": `Reviewed ${path}` }) as HTMLInputElement;
			box.checked = isReviewed(path);
			box.addEventListener("click", (event) => event.stopPropagation());
			box.addEventListener("change", () => void setReviewed(path, box.checked));
			return box;
		}

		function fileCells(file: ProjectChangedFile) {
			return [
				tile(file.status),
				el("span", { class: "name" }, file.path.slice(file.path.lastIndexOf("/") + 1)),
				el(
					"span",
					{ class: "cells" },
					...counts(file, !model.counted(file)),
					commentCount(ctx.commentCount?.(file.path) ?? 0),
					el("span", { class: "rv-cell" }, mark(file.path)),
				),
			];
		}

		function folderCells(node: ProjectTreeNode, row: ProjectTreeRow) {
			const cells: (Node | string)[] = [
				el("span", { class: "tile", "aria-hidden": "true" }, icon("file")),
				el("span", { class: "name" }, node.name),
			];
			const sum = sums[row.node];
			if (row.open || !sum) return cells;
			const words = `${sum.reviewed} of ${sum.files} reviewed`;
			return [
				...cells,
				el(
					"span",
					{ class: "cells" },
					...counts(sum, sum.uncounted > 0),
					commentCount(commentSums[row.node] ?? 0),
					el(
						"span",
						{ class: "rv-cell" },
						el("span", { class: "frac", "aria-label": words }, `${sum.reviewed}/${sum.files}`),
					),
				),
			];
		}

		function openChange(path: string) {
			clearTimeout(keyTimer);
			if (!byPath.has(path)) return;
			void ctx.hostCommand("explorerOpenChange", { compare: effective ?? compare, path });
		}

		const filesTree = api.createProjectTree({
			box: listBox,
			filter,
			id: "change",
			model,
			view,
			selected: () => highlightedPath,
			select(path, reason) {
				clearTimeout(keyTimer);
				if (reason === "click") {
					ctx.closeDrawer();
					openChange(path);
					return;
				}
				keyTimer = setTimeout(() => openChange(path), 60);
			},
			open(path) {
				ctx.closeDrawer();
				openChange(path);
			},
			onStateChange(fromFilter) {
				ctx.onStateChange(!fromFilter);
			},
			onRows: widenColumns,
			decorate(item, node, row) {
				const count = rowComments(node, row);
				if (count) item.dataset.commentCount = String(count);
			},
			title: rowTitle,
			cells(node, row) {
				const file = node.kind === "dir" ? undefined : byPath.get(node.path);
				return file ? fileCells(file) : folderCells(node, row);
			},
			key(event, node) {
				const modified = event.metaKey || event.altKey || event.ctrlKey;
				if (event.key !== " " || modified || node.kind === "dir" || !byPath.has(node.path)) return false;
				void setReviewed(node.path, !isReviewed(node.path));
				return true;
			},
		});

		function redrawTree() {
			resum();
			filesTree.refresh();
		}

		async function digestsOf(path: string) {
			const file = byPath.get(path);
			if (file && !digests.has(path)) {
				const diff = await ctx
					.request<ProjectDiffReply>("projectDiff", {
						compare: effective,
						path: file.path,
						...(file.oldPath ? { oldPath: file.oldPath } : {}),
					})
					.catch(() => null);
				if (diff) digests.set(file.path, { oldDigest: diff.oldDigest, newDigest: diff.newDigest });
			}
			return digests.get(path);
		}

		function remember(path: string, value: boolean, known: Digests) {
			reviewed = reviewed.filter((item) => item.path !== path);
			if (value) reviewed.push({ path, ...known });
		}

		async function setReviewed(path: string, value: boolean) {
			if (!effective) return;
			const known = await digestsOf(path);
			if (!known) return ctx.toast("The Reviewed mark needs the diff of this file.");
			const answer = await ctx
				.request<{ stored: boolean }>("projectSetReviewed", { compare: effective, path, ...known, reviewed: value })
				.catch((error) => {
					ctx.toast(`The Reviewed mark was not stored: ${message(error)}`);
					return null;
				});
			if (answer?.stored) remember(path, value, known);
			redrawTree();
		}

		async function verifyMarks(ticket: number) {
			const pending = files.filter((file) => !digests.has(file.path) && reviewed.some((r) => r.path === file.path));
			for (const file of pending) {
				if (ticket !== loadTicket) return;
				await digestsOf(file.path);
				if (ticket === loadTicket) redrawTree();
			}
		}

		function drawNote() {
			const git = ctx.rootGit();
			if (!git.ready) {
				note.hidden = true;
				note.textContent = "";
				return;
			}
			note.hidden = !(reply?.truncated || !git.available);
			if (!git.available) note.textContent = git.reason ?? "This folder is not a git repository.";
			else note.textContent = reply?.truncated ? "Showing the first 5,000 changed files" : "";
		}

		function drawPick() {
			const label = model.pickLabel(compare, reply?.resolved, commits);
			pick.replaceChildren(icon("compare"), el("span", { class: "lbl" }, label), icon("chev"));
		}

		function learn(list: ProjectLogReply["commits"]) {
			const known = new Set(commits.map((commit) => commit.id));
			for (const commit of list) if (!known.has(commit.id)) commits.push(commit);
		}

		async function log() {
			const answer = await ctx.request<ProjectLogReply>("projectLog");
			learn(answer.commits);
			return answer;
		}

		async function nameCommit() {
			const id = reply?.resolved.head.id;
			if (compare.kind !== "commit" || !id || commits.some((commit) => commit.id === id)) return;
			await log().catch(() => null);
			drawPick();
		}

		function showTree() {
			const key = JSON.stringify(compare),
				before = kept.get(key),
				toggled = before?.toggled ?? new Set<string>();
			for (const file of files)
				if (before && !before.paths.has(file.path))
					for (const folder of model.ancestors(file.path)) toggled.delete(folder);
			kept.set(key, { toggled, paths: new Set(byPath.keys()) });
			view.toggled = toggled;
			view.collapsed.clear();
			const tree = model.buildTree(
				files.map((file) => ({ path: file.path, kind: "file" as const })),
				true,
			);
			resum(tree);
			filesTree.set(tree);
		}

		async function load(next: ProjectCompare, notify = false) {
			const ticket = ++loadTicket;
			compare = next;
			hasCompare = true;
			reply = null;
			drawPick();
			const git = ctx.rootGit();
			if (!git.ready) {
				files = [];
				byPath.clear();
				drawNote();
				showTree();
				loading = null;
				return;
			}
			if (!git.available) {
				files = [];
				byPath.clear();
				drawNote();
				showTree();
				ctx.onChangedPaths?.(new Set());
				loading = null;
				return;
			}
			const answer = await ctx.request<ProjectCompareReply>("projectCompare", { compare: next });
			if (ticket !== loadTicket) return;
			reply = answer;
			effective = model.resolvedCompare(compare, reply.resolved);
			files = reply.files;
			byPath = new Map(files.map((file) => [file.path, file]));
			digests.clear();
			drawPick();
			void nameCommit();
			drawNote();
			reviewed = await ctx
				.request<{ items: ProjectReviewedItem[] }>("projectReviewed", { compare: effective })
				.then((r) => r.items)
				.catch(() => []);
			if (ticket !== loadTicket) return;
			showTree();
			ctx.onChangedPaths?.(new Set(byPath.keys()));
			if (notify) ctx.onStateChange(true);
			void verifyMarks(ticket);
		}

		// Comparison picker popover
		function menuItem(label: string, run: () => void, checked = false, glyph = "") {
			const b = el(
				"button",
				{ type: "button", class: "item", role: "menuitemradio", "aria-checked": String(checked) },
				glyph ? icon(glyph) : "",
				el("span", { class: "lbl" }, label),
				el("span", { class: "tick" }, icon("check")),
			);
			b.addEventListener("click", run);
			return b;
		}

		function choose(next: ProjectCompare) {
			menu.hidePopover();
			loading = load(next, true)
				.then(() => {
					const tree = filesTree.tree;
					const first = tree ? model.fileOrder(tree, [])[0] : files[0]?.path;
					void ctx.hostCommand("explorerOpenChange", { compare: next, ...(first ? { path: first } : {}) });
				})
				.catch((error) => {
					loading = null;
					note.hidden = false;
					note.textContent = `The comparison failed: ${message(error)}`;
				});
		}

		function backItem() {
			const back = el(
				"button",
				{ type: "button", class: "item" },
				icon("back"),
				el("span", { class: "lbl" }, "Comparisons"),
			);
			back.addEventListener("click", mainMenu);
			return back;
		}

		function mainMenu() {
			const items: Node[] = [];
			for (const kind of ["uncommitted", "staged", "unstaged"] as const)
				items.push(menuItem(model.compareLabel({ kind }), () => choose({ kind }), compare.kind === kind));
			items.push(el("div", { class: "sep" }));
			items.push(menuItem("Recent commits", () => void commitsMenu(), compare.kind === "commit", "clock"));
			items.push(menuItem("Branch against base…", () => void formMenu("branch"), compare.kind === "branch", "compare"));
			items.push(menuItem("Range…", () => void formMenu("range"), compare.kind === "range", "compare"));
			menu.replaceChildren(...items);
			(menu.querySelector("button") as HTMLElement | null)?.focus();
		}

		async function commitsMenu() {
			menu.replaceChildren(backItem(), el("div", { class: "sec" }, "Loading…"));
			const answer = await log().catch((error) => {
				menu.replaceChildren(backItem(), el("div", { class: "sec" }, message(error)));
				return null;
			});
			if (!answer) return;
			const items = answer.commits.map((commit) => {
				const b = el(
					"button",
					{ type: "button", class: "item commit" },
					el("span", { class: "sha" }, commit.short),
					el("span", { class: "lbl" }, commit.subject),
				);
				b.addEventListener("click", () => choose({ kind: "commit", rev: commit.id }));
				return b;
			});
			menu.replaceChildren(backItem(), el("div", { class: "sep" }), ...items);
			(items[0] ?? menu.querySelector("button"))?.focus();
		}

		function field(label: string, value: string) {
			const input = el("input", {
				type: "text",
				spellcheck: "false",
				autocapitalize: "off",
				value,
			}) as HTMLInputElement;
			input.value = value;
			return { input, row: el("label", { class: "rev-field" }, el("span", {}, label), input) };
		}

		async function formMenu(kind: "branch" | "range") {
			const answer = await log().catch(() => null);
			const typed = compare.kind === kind ? compare : null,
				base = field("Base", typed?.base ?? answer?.defaultBase ?? ""),
				headField = field("Head", typed?.head ?? answer?.branch ?? "HEAD"),
				error = el("p", { class: "rev-error", role: "alert" });
			const go = el("button", { type: "submit", class: "text-b primary" }, "Compare");
			const form = el("form", { class: "rev-form" }, base.row, headField.row, error, go);
			form.addEventListener("submit", (event) => {
				event.preventDefault();
				const a = base.input.value.trim(),
					b = headField.input.value.trim();
				if (!model.validRev(a) || !model.validRev(b)) {
					error.textContent = "Use a branch, tag or commit name.";
					return;
				}
				choose({ kind, base: a, head: b });
			});
			menu.replaceChildren(
				backItem(),
				el("div", { class: "sec" }, kind === "branch" ? "Branch against base" : "Range"),
				form,
			);
			base.input.focus();
		}

		pick.addEventListener("click", () => {
			mainMenu();
			menu.togglePopover();
		});

		function ensure() {
			loading ??= load(compare).catch((error) => {
				loading = null;
				note.hidden = false;
				note.textContent = `The comparison failed: ${message(error)}`;
			});
			return loading;
		}

		drawPick();

		return {
			ensure,
			async refresh(force = false) {
				if (!force && !loading) return;
				loading = null;
				await ensure();
			},
			async checkToken() {
				if (!effective || !reply) return;
				const shown = reply;
				const answer = await ctx.request<{ token: string }>("projectToken", { compare: effective }).catch(() => null);
				if (answer && shown === reply && answer.token !== shown.token) {
					loading = null;
					await ensure();
				}
			},
			reset() {
				clearTimeout(keyTimer);
				++loadTicket;
				loading = null;
				commits = [];
				compare = { kind: "uncommitted" };
				hasCompare = false;
				reply = null;
				effective = null;
				files = [];
				byPath = new Map();
				highlightedPath = undefined;
				kept.clear();
				view.toggled = new Set();
				filesTree.clear();
				filesTree.set(null);
				reviewed = [];
				digests.clear();
				note.hidden = true;
				note.textContent = "";
				drawPick();
			},
			onGitChange() {
				clearTimeout(keyTimer);
				++loadTicket;
				loading = null;
				commits = [];
				reply = null;
				effective = null;
				files = [];
				byPath = new Map();
				reviewed = [];
				digests.clear();
				filesTree.clear();
				filesTree.set(null);
				drawPick();
				drawNote();
				if (!ctx.rootGit().available) ctx.onChangedPaths?.(new Set());
			},
			async reloadIfPending() {
				if (!hasCompare || loading) return;
				const git = ctx.rootGit();
				if (!git.ready || !git.available) return;
				await ensure();
			},
			setCompare(next) {
				if (hasCompare && model.sameCompare(next, compare) && loading) return;
				compare = next;
				hasCompare = true;
				if (!ctx.rootGit().ready) {
					loading = null;
					drawPick();
					drawNote();
					return;
				}
				loading = load(next, false).catch((error) => {
					loading = null;
					note.hidden = false;
					note.textContent = `The comparison failed: ${message(error)}`;
				});
			},
			setActive(tab) {
				const matches =
					tab?.kind === "comparison" &&
					tab.compare &&
					(model.sameCompare(effective ?? undefined, tab.compare) || model.sameCompare(compare, tab.compare));
				const next = matches ? tab.path : undefined;
				if (highlightedPath === next) return;
				highlightedPath = next;
				filesTree.redraw();
			},
			changedPaths: () => new Set(byPath.keys()),
			resolvedCompare: () => effective ?? (hasCompare ? compare : null),
			tree: () => filesTree.tree,
			terms: () => view.terms,
			isReviewed,
			setReviewed,
			redraw: redrawTree,
			state(): ExplorerChangesState {
				return {
					compare: hasCompare ? compare : null,
					filter: filter.value,
					toggled: [...view.toggled].sort(),
					collapsed: [...view.collapsed].sort(),
				};
			},
			applyState(next) {
				view.toggled = new Set(next.toggled);
				view.collapsed = new Set(next.collapsed);
				filter.value = next.filter;
				filesTree.syncFilter();
				if (next.compare && (!hasCompare || !model.sameCompare(next.compare, compare))) {
					compare = next.compare;
					hasCompare = true;
					drawPick();
					if (loading) {
						loading = null;
						void ensure();
					}
				}
			},
			focusList() {
				void ensure().then(() => filesTree.redraw());
				filesTree.redraw();
				listBox.focus();
			},
			focusFilter(text) {
				filesTree.focusFilter(text);
			},
			dispose() {
				clearTimeout(keyTimer);
			},
		};
	};
})();
