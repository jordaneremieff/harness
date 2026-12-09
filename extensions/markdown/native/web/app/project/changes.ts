(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const SIGN: Record<string, string> = { added: "+", removed: "\u2212", context: " " };
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
	const STATES: Record<string, string> = {
		binary: "Binary file, not shown",
		tooLarge: "Too large to compare here",
		eolOnly: "Only line endings differ",
		unavailable: "Not available locally",
	};
	type Digests = { oldDigest: string; newDigest: string };

	// Changes: the comparison picker and the changed files in the panel, and the chosen file's
	// unified diff with hunks, gaps that open and close in place, and the Reviewed mark.
	api.createProjectChanges = (ctx) => {
		const { model, syntax } = ctx;
		const pick = get("#compare-pick"),
			menu = get("#comparemenu"),
			note = get("#changes-note"),
			listBox = get("#changes-list"),
			scroller = get("#changes-scroll"),
			head = get("#changes-head"),
			body = get("#changes-lines"),
			outdatedSlot = get("#changes-outdated"),
			notices = api.createProjectNotices(get("#changes-notices"));
		const lines = api.createProjectLines(scroller, body);
		let commits: ProjectLogReply["commits"] = [],
			compare: ProjectCompare = { kind: "uncommitted" },
			reply: ProjectCompareReply | null = null,
			effective: ProjectCompare | null = null,
			files: ProjectChangedFile[] = [],
			selected = -1,
			diff: ProjectDiffReply | null = null,
			rows: ProjectShownRow[] = [],
			tokens: ProjectToken[][] = [],
			full: ProjectDiffRow[] | null = null,
			reviewed: ProjectReviewedItem[] = [],
			loadTicket = 0,
			diffTicket = 0;
		const digests = new Map<string, Digests>(),
			owners = new WeakMap<HTMLElement, ProjectShownRow>();

		// The changed-file list: a status tile, the path with its folder dimmer, the counts in fixed
		// columns, and the Reviewed mark.
		function isReviewed(path: string) {
			const known = digests.get(path);
			return !!known && model.isReviewed(reviewed, path, known.oldDigest, known.newDigest);
		}
		function counts(file: ProjectChangedFile) {
			// A zero count stays blank, so the columns show only what changed.
			const added = file.added ? `+${file.added}` : "",
				removed = file.removed ? `\u2212${file.removed}` : "";
			return [el("span", { class: "add" }, file.binary ? "bin" : added), el("span", { class: "del" }, removed)];
		}
		function countWidth() {
			const widest = files.reduce((max, file) => Math.max(max, file.added ?? 0, file.removed ?? 0), 0);
			return Math.max(3, String(widest).length + 1);
		}
		/** The file name whole, then its folder in the quiet colour, which elides at its end. */
		function namedPath(path: string) {
			const cut = path.lastIndexOf("/");
			return el(
				"span",
				{ class: "path named" },
				el("span", { class: "name" }, path.slice(cut + 1)),
				cut > 0 ? el("span", { class: "dir" }, path.slice(0, cut)) : "",
			);
		}
		/** The path in reading order, for a title with room for all of it. */
		function fullPath(path: string) {
			const cut = path.lastIndexOf("/") + 1;
			return el(
				"span",
				{ class: "path full" },
				el("span", { class: "dir" }, path.slice(0, cut)),
				el("span", { class: "name" }, path.slice(cut)),
			);
		}
		function tile(status: ProjectChangedFile["status"]) {
			return el(
				"span",
				{ class: "tile", "data-status": status, role: "img", "aria-label": model.statusWord(status) },
				status,
			);
		}
		/** The open and pending comments on a file, in a column of its own; blank without any. */
		function commentCount(path: string) {
			const count = ctx.review.count(path);
			return el(
				"span",
				count ? { class: "comment-count", "aria-label": `${count} comments` } : { class: "comment-count" },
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
		function drawFile(index: number) {
			const file = files[index];
			const row = el(
				"div",
				{
					class: "file-row",
					role: "option",
					id: `change-${index}`,
					"aria-selected": String(index === selected),
					"data-status": file.status,
				},
				tile(file.status),
				namedPath(file.path),
				...counts(file),
				commentCount(file.path),
				mark(file.path),
			);
			const comments = ctx.review.count(file.path);
			if (comments) row.dataset.commentCount = String(comments);
			return row;
		}
		const list = api.createProjectList(listBox, drawFile);
		listBox.addEventListener("click", (event) => {
			const row = (event.target as Element).closest<HTMLElement>(".file-row");
			if (row) void select(Number(row.id.slice(7)));
		});
		listBox.addEventListener("keydown", (event) => {
			const steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: list.page(), PageUp: -list.page() };
			if (event.metaKey || event.altKey || event.ctrlKey) return;
			if (event.key in steps) void select(Math.max(0, Math.min(files.length - 1, selected + steps[event.key])), true);
			else if (event.key === " " && files[selected]) {
				const path = files[selected].path;
				void setReviewed(path, !isReviewed(path));
			} else return;
			event.preventDefault();
		});

		// The diff rows. Numbers and the sign are generated content of empty spans, so a copy takes
		// the text only. A gap opens in place, and its fold closes it from the same spot.
		/** A number cell; a number names the side and line that a comment starts from. */
		function numberCell(side: "old" | "new", value: number | undefined) {
			if (value === undefined) return el("span", { class: `no ${side}`, "data-v": "" });
			const text = String(value);
			return el("span", { class: `no ${side}`, "data-v": text, "data-comment-side": side, "data-comment-line": text });
		}
		function numbers(row: ProjectDiffRow) {
			const one = model.rowNumber(row);
			return [
				numberCell("old", row.old),
				numberCell("new", row.new),
				el("span", { class: "no one", "data-v": one === undefined ? "" : String(one) }),
				el("span", { class: "sg", "data-s": SIGN[row.kind] ?? " " }),
			];
		}
		function hunkHeader(index: number) {
			const hunk = diff?.hunks.find((h) => h.rowIndex === index + 1);
			return hunk ? el("span", { class: "hunk-h" }, hunk.header) : "";
		}
		function disclosure(row: ProjectShownRow, index: number) {
			const open = row.kind === "fold",
				count = row.count ?? 0,
				words = `${open ? "Hide" : "Show"} ${count} unchanged line${count === 1 ? "" : "s"}`;
			const b = el(
				"button",
				{ type: "button", class: "gap-b", "aria-expanded": String(open) },
				icon("chev"),
				el("span", {}, words),
			);
			b.addEventListener("click", () => void (open ? fold(row) : expand(row)));
			return el("div", { class: "dl gap", "data-kind": row.kind }, b, open ? "" : hunkHeader(index));
		}
		function drawRow(index: number) {
			const row = rows[index];
			if (row.kind === "gap" || row.kind === "fold") {
				const element = disclosure(row, index);
				owners.set(element, row);
				return element;
			}
			const text = el("span", { class: "tx" });
			api.projectText(text, model.segments(tokens[index] ?? [], row.words));
			const element = el("div", { class: "dl", "data-kind": row.kind }, ...numbers(row), text);
			element.dataset.commentRow = `${model.rowSide(row)}:${model.rowNumber(row)}`;
			owners.set(element, row);
			return element;
		}
		// Comments on the shown diff: under the last line of each side, or under the gap that hides it.
		function sideNumber(row: ProjectShownRow, side: "old" | "new") {
			if (row.kind === "gap" || row.kind === "fold") return undefined;
			if (row.kind !== "context" && row.kind !== (side === "old" ? "removed" : "added")) return undefined;
			return side === "old" ? row.old : row.new;
		}
		function nearest(index: number, step: 1 | -1, side: "old" | "new") {
			for (let i = index + step; i >= 0 && i < rows.length; i += step) {
				const number = sideNumber(rows[i], side);
				if (number !== undefined) return number;
			}
			return undefined;
		}
		/** The rows under one row: comments ending on its line of each side, or on a line its gap hides. */
		function decorations(index: number) {
			const row = rows[index];
			if (!row || row.kind === "fold") return [];
			return (["old", "new"] as const).flatMap((side) => {
				const own = sideNumber(row, side);
				if (own !== undefined) return ctx.review.under(surface, side, own, own);
				if (row.kind !== "gap") return [];
				const from = (nearest(index, -1, side) ?? 0) + 1,
					to = (nearest(index, 1, side) ?? Number.POSITIVE_INFINITY) - 1;
				return ctx.review.under(surface, side, from, to);
			});
		}
		/** Widens the number columns to the largest line number shown. */
		function widen(shown: ProjectDiffRow[]) {
			const widest = shown.reduce((max, row) => Math.max(max, row.old ?? 0, row.new ?? 0), 0),
				digits = String(widest).length;
			if (digits > Number(body.style.getPropertyValue("--digits") || 0))
				body.style.setProperty("--digits", String(digits));
		}
		function retokenize() {
			tokens = model.diffTokens(rows as ProjectDiffRow[], diff?.language ?? "", syntax);
		}
		function shiftHunks(after: number, by: number) {
			for (const hunk of diff?.hunks ?? []) if (hunk.rowIndex > after) hunk.rowIndex += by;
		}
		async function fullRows() {
			if (full) return full;
			const file = files[selected];
			const wide = await ctx.request<ProjectDiffReply>("projectDiff", {
				compare: effective,
				path: file.path,
				...(file.oldPath ? { oldPath: file.oldPath } : {}),
				context: "full",
			});
			full = wide.state === "text" ? wide.rows : [];
			return full;
		}
		async function expand(gap: ProjectShownRow) {
			const shown = diff;
			let wide: ProjectDiffRow[];
			try {
				wide = await fullRows();
			} catch (error) {
				ctx.toast(`The unchanged lines could not be shown: ${message(error)}`);
				return;
			}
			const index = rows.indexOf(gap);
			if (shown !== diff || index < 0) return;
			const added = model.gapRows(rows as ProjectDiffRow[], index, wide),
				folder: ProjectShownRow = { kind: "fold", count: added.length, gap: gap as ProjectDiffRow, text: "" };
			rows.splice(index, 1, folder, ...added);
			widen(added);
			shiftHunks(index, added.length);
			retokenize();
			const elements = [folder, ...added].map((_, at) => drawRow(index + at));
			lines.replace(index, 1, elements);
		}
		function fold(folder: ProjectShownRow) {
			const index = rows.indexOf(folder);
			if (index < 0 || folder.kind !== "fold") return;
			rows.splice(index, folder.count + 1, folder.gap);
			shiftHunks(index, -folder.count);
			retokenize();
			lines.replace(index, folder.count + 1, [drawRow(index)]);
		}

		const surface: ProjectReviewSurface = {
			view() {
				const file = files[selected];
				if (!file || !diff || !effective) return null;
				return {
					subject: "compare",
					compare: effective,
					path: file.path,
					...(file.oldPath ? { oldPath: file.oldPath } : {}),
					digests: { old: diff.oldDigest, new: diff.newDigest },
				};
			},
			async sideLines(side) {
				if (diff?.state !== "text" || side === "file") return [];
				return api.projectReviewModel.sideLines(await fullRows(), side);
			},
			language: () => diff?.language ?? "",
			reveal(side, line) {
				if (line === null || side === "file") {
					scroller.scrollTop = 0;
					return;
				}
				const exact = rows.findIndex((row) => sideNumber(row, side) === line),
					after = rows.findIndex((row) => (sideNumber(row, side) ?? 0) > line);
				const index = exact >= 0 ? exact : Math.max(0, after < 0 ? rows.length - 1 : after - 1);
				lines.reveal(index, "centre");
			},
			restyle: () => lines.restyle(),
		};
		/** The marks of a row: the lines it shows on each side. */
		function chosenRow(index: number, element: HTMLElement) {
			const row = rows[index];
			const points = row
				? (["old", "new"] as const).flatMap((side) => {
						const line = sideNumber(row, side);
						return line === undefined ? [] : [{ side, line }];
					})
				: [];
			ctx.review.style(surface, points, element);
		}
		lines.decorate(decorations, chosenRow);
		ctx.review.attach(surface, body);
		function drawOutdated() {
			ctx.review.outdated(surface, outdatedSlot);
		}

		function drawHead(file: ProjectChangedFile) {
			const open = el(
				"button",
				{ type: "button", class: "text-b", "data-key": "option+cmd+O" },
				icon("doc"),
				el("span", {}, "Open in Files"),
			);
			open.addEventListener("click", () => part.openInFiles());
			open.disabled = file.status === "D";
			const renamed = file.oldPath ? el("span", { class: "meta" }, `Renamed from ${file.oldPath}`) : "";
			const box = mark(file.path),
				label = el("label", { class: "rv-label" }, box, el("span", {}, "Reviewed"));
			box.setAttribute("aria-label", "Reviewed");
			head.replaceChildren(
				el("div", { class: "diff-title" }, tile(file.status), fullPath(file.path), namedPath(file.path), renamed),
				el("div", { class: "diff-facts" }, ...counts(file), label, open),
			);
			head.hidden = false;
			fitTitle();
		}
		/** The title shows the path in reading order when it fits, else the name first. */
		function fitTitle() {
			const full = head.querySelector<HTMLElement>(".diff-title .full");
			if (!full) return;
			delete head.dataset.short;
			if (full.scrollWidth > full.clientWidth + 0.5) head.dataset.short = "";
		}
		new ResizeObserver(() => fitTitle()).observe(head);
		function drawDiff(file: ProjectChangedFile, shown: ProjectDiffReply) {
			drawHead(file);
			rows = shown.rows.slice();
			full = null;
			drawOutdated();
			if (shown.state !== "text") {
				lines.set(0, () => el("div"));
				body.replaceChildren(el("div", { class: "file-state" }, el("p", {}, STATES[shown.state])));
				return;
			}
			retokenize();
			body.style.removeProperty("--digits");
			widen(shown.rows);
			lines.set(rows.length, drawRow);
			if (!rows.length) body.replaceChildren(el("div", { class: "file-state" }, el("p", {}, "Empty file")));
		}
		async function loadDiff(index: number) {
			const file = files[index],
				ticket = ++diffTicket;
			const shown = await ctx.request<ProjectDiffReply>("projectDiff", {
				compare: effective,
				path: file.path,
				...(file.oldPath ? { oldPath: file.oldPath } : {}),
			});
			digests.set(file.path, { oldDigest: shown.oldDigest, newDigest: shown.newDigest });
			return ticket === diffTicket ? shown : null;
		}
		async function select(index: number, keepFocus = false) {
			if (!files[index]) return;
			selected = index;
			diff = null;
			outdatedSlot.replaceChildren();
			list.reveal(index);
			listBox.setAttribute("aria-activedescendant", `change-${index}`);
			const file = files[index];
			ctx.update({ path: file.path });
			part.place();
			if (!keepFocus) ctx.closeDrawer();
			try {
				const shown = await loadDiff(index);
				if (!shown || selected !== index) return;
				diff = shown;
				drawDiff(file, shown);
				scroller.scrollTop = 0;
				list.redraw();
			} catch (error) {
				head.hidden = true;
				lines.set(0, () => el("div"));
				body.replaceChildren(
					el("div", { class: "file-state" }, el("p", {}, `The diff could not be shown: ${message(error)}`)),
				);
			}
		}
		/** The digests of a file's two sides, from its diff. */
		async function digestsOf(path: string) {
			if (!digests.has(path)) await loadDiff(files.findIndex((file) => file.path === path)).catch(() => null);
			return digests.get(path);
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
			list.redraw();
			const file = files[selected];
			if (file && diff) drawHead(file);
		}
		function remember(path: string, value: boolean, known: Digests) {
			reviewed = reviewed.filter((item) => item.path !== path);
			if (value) reviewed.push({ path, ...known });
		}
		/** Learns the digests of the files with a stored mark, so the list shows each mark truly. */
		async function verifyMarks(ticket: number) {
			const stored = new Set(reviewed.map((item) => item.path));
			for (const [index, file] of files.entries()) {
				if (ticket !== loadTicket) return;
				if (!stored.has(file.path) || digests.has(file.path)) continue;
				await loadDiff(index).catch(() => null);
				list.redraw();
			}
		}

		function drawNote() {
			const git = ctx.info()?.git;
			note.hidden = !(reply?.truncated || (git && !git.available));
			if (git && !git.available) note.textContent = git.reason ?? "This folder is not a git repository.";
			else note.textContent = reply?.truncated ? "Showing the first 5,000 changed files" : "";
		}
		function drawPick() {
			const label = model.pickLabel(compare, reply?.resolved, commits);
			pick.replaceChildren(icon("compare"), el("span", { class: "lbl" }, label), icon("chev"));
		}
		function clearContent(text: string) {
			head.hidden = true;
			outdatedSlot.replaceChildren();
			lines.set(0, () => el("div"));
			body.replaceChildren(el("div", { class: "file-state" }, el("p", {}, text)));
		}
		async function fetchCompare(next: ProjectCompare) {
			const answer = await ctx.request<ProjectCompareReply>("projectCompare", { compare: next });
			const subject = ctx.subject();
			if (subject.compareDefault && next.kind === "uncommitted" && !answer.files.length) {
				ctx.update({ compareDefault: false });
				notices.show("default", "Nothing uncommitted. Showing the last commit.", "info");
				return fetchCompare({ kind: "commit", rev: "HEAD" });
			}
			return { next, answer };
		}
		async function load(next: ProjectCompare, path?: string) {
			const ticket = ++loadTicket;
			compare = next;
			reply = null;
			learnHead();
			drawPick();
			const loaded = await fetchCompare(next);
			if (ticket !== loadTicket) return;
			compare = loaded.next;
			reply = loaded.answer;
			effective = model.resolvedCompare(compare, reply.resolved);
			files = reply.files;
			digests.clear();
			selected = -1;
			diff = null;
			ctx.update({ view: "changes", compare, path });
			drawPick();
			void nameCommit();
			drawNote();
			reviewed = await ctx
				.request<{ items: ProjectReviewedItem[] }>("projectReviewed", { compare: effective })
				.then((answer) => answer.items)
				.catch(() => []);
			if (ticket !== loadTicket) return;
			listBox.style.setProperty("--count-w", `${countWidth()}ch`);
			list.set(files.length);
			ctx.changed(new Set(files.map((file) => file.path)));
			const at = path ? files.findIndex((file) => file.path === path) : -1;
			if (files.length) await select(Math.max(0, at), true);
			else {
				ctx.update({ path: undefined });
				clearContent("No changes");
				part.place();
			}
			void verifyMarks(ticket);
		}

		// The comparison picker: three working-tree choices, recent commits, and two forms.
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
			notices.remove("default");
			void part.show(next).catch((error) => notices.show("error", `The comparison failed: ${message(error)}`, "warn"));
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
		async function log() {
			const answer = await ctx.request<ProjectLogReply>("projectLog");
			learn(answer.commits);
			return answer;
		}
		/** Commits whose subject the picker can name: the head commit and every log read. */
		function learn(list: ProjectLogReply["commits"]) {
			const known = new Set(commits.map((commit) => commit.id));
			for (const commit of list) if (!known.has(commit.id)) commits.push(commit);
		}
		function learnHead() {
			const last = ctx.info()?.git.head;
			if (last) learn([{ ...last, time: 0 }]);
		}
		/** Learns the subject of a shown commit from the log when no earlier read named it. */
		async function nameCommit() {
			const id = reply?.resolved.head.id;
			if (compare.kind !== "commit" || !id || commits.some((commit) => commit.id === id)) return;
			await log().catch(() => null);
			drawPick();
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

		function anchor(): ProjectAnchor | null {
			const top = lines.firstVisible(),
				file = files[selected];
			if (!top || !file) return null;
			const row = rows[top.index];
			const number = model.rowNumber(row as ProjectDiffRow);
			if (number === undefined) return null;
			return {
				path: file.path,
				side: model.rowSide(row as ProjectDiffRow),
				number,
				text: row.text,
				offset: top.offset,
			};
		}
		function restore(saved: ProjectAnchor | null) {
			if (!saved || files[selected]?.path !== saved.path) return;
			const candidates = model.diffLines(rows as ProjectDiffRow[], saved.side),
				at = model.findAnchor(candidates, saved);
			if (at >= 0) lines.reveal(candidates[at].row, "top", saved.offset);
		}
		/** The rows where hunks start, taking the gap above a hunk with it. */
		function hunkStarts() {
			return (diff?.hunks ?? []).map((hunk) => {
				const above = rows[hunk.rowIndex - 1];
				return above && (above.kind === "gap" || above.kind === "fold") ? hunk.rowIndex - 1 : hunk.rowIndex;
			});
		}

		/** Shows another file of the loaded comparison. */
		async function reselect(path?: string) {
			const at = path ? files.findIndex((file) => file.path === path) : -1;
			if (at >= 0 && at !== selected) await select(at, true);
			part.place();
		}

		const part: ProjectChangesPart = {
			async show(next, path) {
				const git = ctx.info()?.git;
				ctx.update({ view: "changes" });
				drawNote();
				if (git && !git.available) {
					clearContent(git.reason ?? "This folder is not a git repository.");
					part.place();
					return;
				}
				const wanted = next ?? ctx.subject().compare ?? compare;
				if (reply && model.sameCompare(wanted, compare)) await reselect(path);
				else await load(wanted, path);
			},
			shownPath: () => files[selected]?.path,
			changedPaths: () => new Set(files.map((file) => file.path)),
			hunk(direction) {
				const top = lines.firstVisible(),
					starts = hunkStarts();
				const position = top ? top.index + (top.offset < -2 ? 0.5 : 0) : -1,
					target = model.hunkTarget(starts, position, direction);
				if (target >= 0) lines.reveal(starts[target], "top");
				else part.file(direction);
			},
			file(direction) {
				const next = selected + direction;
				if (next >= 0 && next < files.length) void select(next, true);
			},
			openInFiles() {
				const file = files[selected];
				if (!file || file.status === "D") return;
				const top = lines.firstVisible();
				let line: number | undefined;
				for (let i = top?.index ?? 0; i < rows.length && line === undefined; i++) {
					const row = rows[i];
					if (row.kind !== "gap" && row.kind !== "fold") line = row.new;
				}
				void ctx.showFiles(file.path, line);
			},
			async enter() {
				ctx.update({ view: "changes", path: files[selected]?.path });
				if (!reply) await part.show();
				else part.place();
			},
			focusPanel() {
				listBox.focus();
			},
			findLines: () => rows.map((row) => row.text),
			revealMatch(match) {
				api.projectFind(match && lines.element(match.line), match);
				if (match) lines.reveal(match.line, "nearest");
			},
			async check() {
				if (!effective || !reply) return;
				const shown = reply;
				const answer = await ctx.request<{ token: string }>("projectToken", { compare: effective }).catch(() => null);
				if (answer && shown === reply && answer.token !== shown.token)
					notices.show("refresh", "Changed since you opened this.", "info", [
						{ label: "Refresh", run: () => void part.refresh() },
					]);
			},
			async refresh() {
				const saved = anchor(),
					path = files[selected]?.path,
					top = scroller.scrollTop;
				notices.remove("refresh");
				reply = null;
				await load(compare, path);
				scroller.scrollTop = top;
				restore(saved);
			},
			place() {
				const path = files[selected]?.path;
				ctx.place(path ? ctx.absolute(path) : null, model.placeState(ctx.subject(), reply?.resolved));
			},
			reset() {
				++loadTicket;
				commits = [];
				compare = { kind: "uncommitted" };
				reply = null;
				effective = null;
				files = [];
				selected = -1;
				diff = null;
				rows = [];
				reviewed = [];
				digests.clear();
				notices.clear();
				head.hidden = true;
				lines.set(0, () => el("div"));
				outdatedSlot.replaceChildren();
				list.set(0);
				drawPick();
			},
			comments() {
				list.redraw();
				lines.redecorate();
				drawOutdated();
			},
		};
		drawPick();
		return part;
	};
})();
