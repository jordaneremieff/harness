(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const SIGN: Record<string, string> = { added: "+", removed: "\u2212", context: " " };
	const STEP = 10;
	const ALL_KEY = "\u2325\u2318A";
	const GLYPHS = {
		below: "M5 4h14 M12 8v12 M8 16l4 4 4-4",
		above: "M5 20h14 M12 16V4 M8 8l4-4 4 4",
		unfold: "M12 9V2 M9 5l3-3 3 3 M12 15v7 M9 19l3 3 3-3 M4 12h3 M10.5 12h3 M17 12h3",
		fold: "M12 2v7 M9 6l3 3 3-3 M12 22v-7 M9 18l3-3 3 3 M4 12h16",
	};
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
	const STATES: Record<string, string> = {
		binary: "Binary file, not shown",
		tooLarge: "Too large to compare here",
		eolOnly: "Only line endings differ",
		unavailable: "Not available locally",
	};
	type Digests = { oldDigest: string; newDigest: string };

	// Changes content surface: the chosen file's unified diff with hunks, gaps that open and close
	// in place, and the Reviewed mark.
	api.createProjectChanges = (ctx) => {
		const { model, syntax } = ctx;
		const scroller = get("#changes-scroll"),
			head = get("#changes-head"),
			body = get("#changes-lines"),
			outdatedSlot = get("#changes-outdated"),
			notices = api.createProjectNotices(get("#changes-notices"));
		const lines = api.createProjectLines(scroller, body);
		new ResizeObserver(() => {
			scroller.style.scrollPaddingTop = `${head.hidden ? 0 : head.offsetHeight}px`;
		}).observe(head);
		api.projectCopy(body, lines, (index) => (rows[index] && rows[index].kind !== "gap" ? rows[index].text : null));
		let compare: ProjectCompare = { kind: "uncommitted" },
			reply: ProjectCompareReply | null = null,
			effective: ProjectCompare | null = null,
			files: ProjectChangedFile[] = [],
			byPath = new Map<string, ProjectChangedFile>(),
			selected: string | undefined,
			diff: ProjectDiffReply | null = null,
			rows: ProjectShownRow[] = [],
			baseTokens: ProjectToken[][] = [],
			full: ProjectDiffRow[] | null = null,
			fullTokens: ProjectToken[][] | null = null,
			fullLoad: Promise<ProjectDiffRow[] | null> | null = null,
			revealed: ProjectRange[] = [],
			baseShown = new Map<number, number>(),
			reviewed: ProjectReviewedItem[] = [],
			loadTicket = 0,
			diffTicket = 0;
		const digests = new Map<string, Digests>(),
			reveals = new Map<string, ProjectRevealed>();
		const shownFile = () => (selected === undefined ? undefined : byPath.get(selected));

		function isReviewed(path: string) {
			const known = digests.get(path);
			return !!known && model.isReviewed(reviewed, path, known.oldDigest, known.newDigest);
		}
		type Counts = { added?: number; removed?: number; binary?: boolean };
		const MISSING = "\u2026";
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
		function mark(path: string) {
			const box = el("input", { type: "checkbox", class: "rv", "aria-label": `Reviewed ${path}` }) as HTMLInputElement;
			box.checked = isReviewed(path);
			box.addEventListener("click", (event) => event.stopPropagation());
			box.addEventListener("change", () => void setReviewed(path, box.checked));
			return box;
		}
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
		function glyph(name: keyof typeof GLYPHS) {
			const svg = icon("doc");
			svg.querySelector("path")?.setAttribute("d", GLYPHS[name]);
			return svg;
		}
		function hunkHeader(row: ProjectShownRow) {
			const after = row.tail && row.base !== undefined ? row.base + 1 : -1,
				hunk = diff?.hunks.find((h) => h.rowIndex === after);
			return hunk ? el("span", { class: "hunk-h" }, hunk.header) : "";
		}
		function gapControl(row: ProjectShownRow, how: "below" | "above") {
			const words = `Show ${STEP} lines ${how}`;
			const b = el(
				"button",
				{ type: "button", class: "gap-i", "data-how": how, "aria-label": words, title: words },
				glyph(how),
			);
			b.addEventListener("click", () => void revealRun(row, how));
			return b;
		}
		function countControl(row: ProjectShownRow) {
			const count = row.count ?? 0,
				words =
					count <= STEP
						? [glyph("unfold"), el("span", {}, `Show ${count} unchanged line${count === 1 ? "" : "s"}`)]
						: [`${count} unchanged lines`];
			const b = el("button", { type: "button", class: "gap-n", "data-how": "all" }, ...words);
			b.addEventListener("click", () => void revealRun(row, "all"));
			return b;
		}
		function gapRow(row: ProjectShownRow) {
			const slot = () => el("span", { class: "gap-i" }),
				controls =
					(row.count ?? 0) <= STEP
						? [countControl(row)]
						: [
								row.start ? slot() : gapControl(row, "below"),
								row.end ? slot() : gapControl(row, "above"),
								countControl(row),
							];
			return el(
				"div",
				{ class: "dl gap", "data-kind": "gap", "data-at": String(row.at) },
				el("span", { class: "gap-c" }, ...controls),
				hunkHeader(row),
			);
		}
		function tokensOf(row: ProjectShownRow) {
			const known = fullTokens ? fullTokens[row.at] : row.base === undefined ? undefined : baseTokens[row.base];
			return known ?? (row.text ? [{ text: row.text }] : []);
		}
		function drawRow(index: number) {
			const row = rows[index];
			if (row.kind === "gap") return gapRow(row);
			const text = el("span", { class: "tx" });
			api.projectText(text, model.segments(tokensOf(row), row.words));
			const element = el("div", { class: "dl", "data-kind": row.kind }, ...numbers(row), text);
			element.dataset.commentRow = `${model.rowSide(row)}:${model.rowNumber(row)}`;
			return element;
		}
		function recolour(index: number, element: HTMLElement) {
			const row = rows[index],
				text = element.querySelector<HTMLElement>(".tx");
			if (!row || row.kind === "gap" || !text) return;
			text.replaceChildren();
			api.projectText(text, model.segments(tokensOf(row), row.words));
		}
		function sideNumber(row: ProjectShownRow, side: "old" | "new") {
			if (row.kind === "gap") return undefined;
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
		function decorations(index: number) {
			const row = rows[index];
			if (!row) return [];
			return (["old", "new"] as const).flatMap((side) => {
				const own = sideNumber(row, side);
				if (own !== undefined) return ctx.review.under(surface, side, own, own);
				if (row.kind !== "gap") return [];
				const from = (nearest(index, -1, side) ?? 0) + 1,
					to = (nearest(index, 1, side) ?? Number.POSITIVE_INFINITY) - 1;
				return ctx.review.under(surface, side, from, to);
			});
		}
		function widen(shown: readonly ProjectDiffRow[]) {
			const widest = shown.reduce(
					(max, row) => Math.max(max, row.old ?? 0, row.new ?? 0, (row.new ?? 0) + (row.count ?? 1) - 1),
					0,
				),
				digits = String(widest).length;
			if (digits > Number(body.style.getPropertyValue("--digits") || 0))
				body.style.setProperty("--digits", String(digits));
		}
		function revealKey(path: string) {
			return `${JSON.stringify(effective)}\u0000${path}`;
		}
		function compose() {
			rows = model.contextRows(diff?.rows ?? [], revealed, full);
			baseShown = new Map();
			rows.forEach((row, index) => {
				if (row.base !== undefined && row.kind !== "gap") baseShown.set(row.base, index);
			});
		}
		function wholeFile(): Promise<ProjectDiffRow[] | null> {
			const shown = diff,
				file = shownFile();
			if (!shown || !file) return Promise.resolve(null);
			if (full) return Promise.resolve(full);
			if (!model.contextGaps(shown.rows).length) return Promise.resolve(shown.rows);
			fullLoad ??= ctx
				.request<ProjectDiffReply>("projectDiff", {
					compare: effective,
					path: file.path,
					...(file.oldPath ? { oldPath: file.oldPath } : {}),
					context: "full",
				})
				.then((wide) => {
					if (shown !== diff) return null;
					if (wide.state !== "text" || wide.oldDigest !== shown.oldDigest || wide.newDigest !== shown.newDigest)
						throw new Error("the file changed since it was shown; Refresh shows it again");
					full = wide.rows;
					fullTokens = model.diffTokens(full, shown.language, syntax);
					widen(full);
					if (rows.length === lines.count) lines.visit(recolour);
					return full;
				})
				.finally(() => {
					fullLoad = null;
				});
			return fullLoad;
		}
		function sameRow(a: ProjectShownRow, b: ProjectShownRow) {
			return a.kind === b.kind && a.at === b.at && a.count === b.count && a.tail === b.tail;
		}
		function apply(next: ProjectRange[], pin?: { index: number; after: () => number }) {
			const before = pin && lines.element(pin.index)?.getBoundingClientRect().top,
				old = rows;
			revealed = model.mergeRanges(next);
			keepReveals();
			compose();
			const span = changedSpan(old, rows);
			lines.splice(span.head, span.remove, span.add);
			if (pin && before !== undefined) hold(pin.after, before);
			drawToggle();
		}
		function hold(after: () => number, top: number) {
			const view = scroller.getBoundingClientRect(),
				inView = top >= view.top && top <= view.bottom;
			for (let pass = 0; pass < 2; pass++) {
				const now = lines.element(after())?.getBoundingClientRect().top;
				if (now === undefined || Math.abs(now - top) < 0.5) return;
				const want = scroller.scrollTop + now - top,
					room = want - (scroller.scrollHeight - scroller.clientHeight);
				if (room > 0 && inView) {
					const kept = Number.parseFloat(body.style.getPropertyValue("--end-room")) || 0;
					body.style.setProperty("--end-room", `${Math.min(kept + Math.ceil(room), scroller.clientHeight)}px`);
				}
				scroller.scrollTop = want;
			}
		}
		function keepReveals() {
			const path = shownFile()?.path;
			if (!path || !diff) return;
			if (revealed.length)
				reveals.set(revealKey(path), { oldDigest: diff.oldDigest, newDigest: diff.newDigest, ranges: revealed });
			else reveals.delete(revealKey(path));
		}
		function changedSpan(old: ProjectShownRow[], next: ProjectShownRow[]) {
			let head = 0,
				tail = 0;
			const most = Math.min(old.length, next.length);
			while (head < most && sameRow(old[head], next[head])) head++;
			while (tail < most - head && sameRow(old[old.length - 1 - tail], next[next.length - 1 - tail])) tail++;
			return { head, remove: old.length - head - tail, add: next.length - head - tail };
		}
		async function ready(needed: boolean) {
			const shown = diff;
			if (!shown) return false;
			if (!needed || full) return true;
			try {
				await wholeFile();
			} catch (error) {
				ctx.toast(`The unchanged lines could not be shown: ${message(error)}`);
				return false;
			}
			return shown === diff;
		}
		let queue: Promise<unknown> = Promise.resolve();
		function serial<T>(run: () => Promise<T>) {
			const next = queue.then(run, run);
			queue = next.catch(() => undefined);
			return next;
		}
		function revealRun(clicked: ProjectShownRow, how: "below" | "above" | "all") {
			const shown = diff,
				key = how === "below" ? clicked.at + (clicked.count ?? 1) - 1 : clicked.at;
			return serial(async () => {
				if (shown !== diff || !(await ready(true)) || shown !== diff) return;
				const place = model.shownIndex(rows, key);
				if (!place.hidden) return;
				const run = rows[place.index],
					last = run.at + (run.count ?? 0) - 1;
				apply([...revealed, model.revealStep(run, how, STEP)], {
					index: place.index,
					after() {
						const stays = model.shownIndex(rows, last);
						return stays.hidden ? stays.index : model.shownIndex(rows, run.at).index;
					},
				});
			});
		}
		function changedLine() {
			const top = lines.firstVisible()?.index ?? 0,
				bottom = scroller.getBoundingClientRect().bottom;
			for (let i = top; i < rows.length; i++) {
				if ((lines.element(i)?.getBoundingClientRect().top ?? bottom) >= bottom) break;
				if (rows[i].kind === "added" || rows[i].kind === "removed") return i;
			}
			return -1;
		}
		function toggleAll() {
			const shown = diff;
			return serial(async () => {
				const base = diff?.rows ?? [];
				if (shown !== diff || !model.contextGaps(base).length) return;
				const showAll = rows.some((row) => row.kind === "gap");
				if (!(await ready(showAll)) || shown !== diff) return;
				apply(showAll ? model.allRanges(base) : [], togglePin(showAll));
			});
		}
		function togglePin(showAll: boolean) {
			const first = lines.firstVisible()?.index ?? 0,
				changed = showAll ? -1 : changedLine(),
				index = changed >= 0 ? changed : first;
			if (index < 0 || !rows[index]) return undefined;
			const at = rows[index].at;
			return { index, after: () => model.shownIndex(rows, at).index };
		}
		function revealLines(from: number, to: number) {
			return revealRanges([[Math.min(from, to), Math.max(from, to)]]);
		}
		function revealRanges(ranges: ProjectRange[]) {
			const shown = diff;
			return serial(async () => {
				if (shown !== diff || !rows.some((row) => row.kind === "gap") || !(await ready(true)) || shown !== diff)
					return false;
				apply([...revealed, ...ranges]);
				return true;
			});
		}
		const allButton = el("button", { type: "button", class: "btn-i all-b", "aria-keyshortcuts": "Alt+Meta+A" });
		allButton.addEventListener("click", () => void toggleAll());
		function drawToggle() {
			const gaps = !!diff && model.contextGaps(diff.rows).length > 0,
				showAll = rows.some((row) => row.kind === "gap"),
				words = showAll ? "Show all lines" : "Collapse to changes";
			allButton.hidden = !gaps;
			allButton.setAttribute("aria-label", words);
			allButton.title = `${words} (${ALL_KEY})`;
			allButton.replaceChildren(glyph(showAll ? "unfold" : "fold"));
		}

		const surface: ProjectReviewSurface = {
			view() {
				const file = shownFile();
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
				return api.projectReviewModel.sideLines((await wholeFile()) ?? [], side);
			},
			language: () => diff?.language ?? "",
			reveal(side, line, from) {
				if (line === null || side === "file") {
					scroller.scrollTop = 0;
					return;
				}
				const hidden = model.hiddenParts(rows, side, Math.min(from ?? line, line), line);
				if (!hidden.length) return centreOn(side, line);
				void revealRanges(hidden).then(() => centreOn(side, line));
			},
			restyle: () => lines.restyle(),
		};
		function centreOn(side: "old" | "new", line: number) {
			const exact = rows.findIndex((row) => sideNumber(row, side) === line),
				after = rows.findIndex((row) => (sideNumber(row, side) ?? 0) > line);
			const index = exact >= 0 ? exact : Math.max(0, after < 0 ? rows.length - 1 : after - 1);
			lines.reveal(index, "centre");
		}
		function chosenRow(index: number, element: HTMLElement) {
			const row = rows[index];
			if (row?.kind === "gap") {
				const last = (row.count ?? 1) - 1;
				return ctx.review.hidden(
					surface,
					[
						{ side: "old", from: row.old ?? 0, to: (row.old ?? 0) + last },
						{ side: "new", from: row.new ?? 0, to: (row.new ?? 0) + last },
					],
					element,
				);
			}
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
			const renamed = file.oldPath ? el("div", { class: "meta" }, `Renamed from ${file.oldPath}`) : "";
			const box = mark(file.path),
				label = el("label", { class: "rv-label" }, box, el("span", {}, "Reviewed"));
			box.setAttribute("aria-label", "Reviewed");
			drawToggle();
			head.replaceChildren(
				el(
					"div",
					{ class: "diff-title", title: file.path },
					tile(file.status),
					el("div", { class: "diff-name" }, fullPath(file.path), renamed),
				),
				el("div", { class: "diff-facts" }, ...counts(file, !model.counted(file)), allButton, label, open),
			);
			head.hidden = false;
		}
		async function drawDiff(file: ProjectChangedFile, shown: ProjectDiffReply) {
			full = null;
			fullTokens = null;
			fullLoad = null;
			rows = [];
			revealed = await keptReveals(file.path, shown);
			if (shown !== diff) return;
			drawHead(file);
			drawOutdated();
			if (shown.state !== "text") {
				lines.set(0, () => el("div"));
				body.replaceChildren(el("div", { class: "file-state" }, el("p", {}, STATES[shown.state])));
				return;
			}
			baseTokens = model.diffTokens(shown.rows, shown.language, syntax);
			compose();
			body.style.removeProperty("--digits");
			body.style.removeProperty("--end-room");
			widen(full ?? shown.rows);
			lines.set(rows.length, drawRow);
			drawToggle();
			if (!rows.length) body.replaceChildren(el("div", { class: "file-state" }, el("p", {}, "Empty file")));
		}
		async function keptReveals(path: string, shown: ProjectDiffReply) {
			const kept = model.keptRanges(reveals.get(revealKey(path)), shown.oldDigest, shown.newDigest);
			if (!kept.length) reveals.delete(revealKey(path));
			return kept.length && (await ready(true)) ? kept : [];
		}
		async function loadDiff(file: ProjectChangedFile) {
			const shown = await ctx.request<ProjectDiffReply>("projectDiff", {
				compare: effective,
				path: file.path,
				...(file.oldPath ? { oldPath: file.oldPath } : {}),
			});
			digests.set(file.path, { oldDigest: shown.oldDigest, newDigest: shown.newDigest });
			return shown;
		}
		async function showDiff(file: ProjectChangedFile, ticket: number) {
			const shown = await loadDiff(file);
			if (ticket !== diffTicket || selected !== file.path) return;
			diff = shown;
			await drawDiff(file, shown);
			if (ticket !== diffTicket || diff !== shown) return;
			scroller.scrollTop = 0;
			scroller.scrollLeft = 0;
		}
		async function select(path: string) {
			const file = byPath.get(path);
			if (!file) return;
			selected = path;
			diff = null;
			outdatedSlot.replaceChildren();
			ctx.update({ path });
			part.place();
			ctx.closeDrawer();
			const ticket = ++diffTicket;
			try {
				await showDiff(file, ticket);
			} catch (error) {
				head.hidden = true;
				lines.set(0, () => el("div"));
				body.replaceChildren(
					el("div", { class: "file-state" }, el("p", {}, `The diff could not be shown: ${message(error)}`)),
				);
			}
		}
		async function digestsOf(path: string) {
			const file = byPath.get(path);
			if (file && !digests.has(path)) await loadDiff(file).catch(() => null);
			return digests.get(path);
		}
		async function postReviewed(path: string, known: Digests, value: boolean) {
			const answer = await ctx
				.request<{ stored: boolean }>("projectSetReviewed", { compare: effective, path, ...known, reviewed: value })
				.catch((error) => {
					ctx.toast(`The Reviewed mark was not stored: ${message(error)}`);
					return null;
				});
			if (answer?.stored) remember(path, value, known);
		}
		async function setReviewed(path: string, value: boolean) {
			if (!effective) return;
			const known = await digestsOf(path);
			if (!known) return ctx.toast("The Reviewed mark needs the diff of this file.");
			await postReviewed(path, known, value);
			const file = shownFile();
			if (file && diff) drawHead(file);
			if (model.sameCompare(ctx.explorer.changes.resolvedCompare() ?? undefined, effective))
				void ctx.explorer.changes.refresh(true);
		}
		function remember(path: string, value: boolean, known: Digests) {
			reviewed = reviewed.filter((item) => item.path !== path);
			if (value) reviewed.push({ path, ...known });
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
			const loaded = await fetchCompare(next);
			if (ticket !== loadTicket) return;
			compare = loaded.next;
			reply = loaded.answer;
			effective = model.resolvedCompare(compare, reply.resolved);
			files = reply.files;
			byPath = new Map(files.map((file) => [file.path, file]));
			digests.clear();
			selected = undefined;
			diff = null;
			ctx.update({ view: "changes", compare, path });
			reviewed = await ctx
				.request<{ items: ProjectReviewedItem[] }>("projectReviewed", { compare: effective })
				.then((answer) => answer.items)
				.catch(() => []);
			if (ticket !== loadTicket) return;
			ctx.changed(new Set(byPath.keys()));
			const tree = model.buildTree(
				files.map((file) => ({ path: file.path, kind: "file" as const })),
				true,
			);
			const first = path && byPath.has(path) ? path : model.fileOrder(tree, [])[0];
			if (files.length) await select(first ?? files[0].path);
			else {
				ctx.update({ path: undefined });
				clearContent("No changes");
				part.place();
			}
		}

		function anchor(): ProjectAnchor | null {
			const top = lines.firstVisible(),
				file = shownFile();
			if (!top || !file) return null;
			const row = rows[top.index];
			if (!row) return null;
			const number = model.rowNumber(row);
			if (number === undefined) return null;
			return {
				path: file.path,
				side: model.rowSide(row),
				number,
				text: row.text,
				offset: top.offset,
			};
		}
		function restore(saved: ProjectAnchor | null) {
			if (!saved || selected !== saved.path) return;
			const candidates = model.diffLines(rows, saved.side),
				at = model.findAnchor(candidates, saved);
			if (at >= 0) lines.reveal(candidates[at].row, "top", saved.offset);
		}
		function hunkStarts() {
			const starts: number[] = [];
			for (const hunk of diff?.hunks ?? []) {
				const index = baseShown.get(hunk.rowIndex);
				if (index === undefined) continue;
				starts.push(rows[index - 1]?.kind === "gap" ? index - 1 : index);
			}
			return starts;
		}
		async function reselect(path?: string) {
			if (path && byPath.has(path) && path !== selected) await select(path);
			part.place();
		}

		const part: ProjectChangesPart = {
			async show(next, path) {
				const git = ctx.info()?.git;
				ctx.update({ view: "changes" });
				if (git && !git.available) {
					clearContent(git.reason ?? "This folder is not a git repository.");
					part.place();
					return;
				}
				const wanted = next ?? ctx.subject().compare ?? compare;
				if (reply && model.sameCompare(wanted, compare)) await reselect(path);
				else await load(wanted, path);
			},
			shownPath: () => shownFile()?.path,
			changedPaths: () => new Set(byPath.keys()),
			hunk(direction) {
				const top = lines.firstVisible(),
					starts = hunkStarts();
				const position = top ? top.index + (top.offset < -2 ? 0.5 : 0) : -1,
					target = model.hunkTarget(starts, position, direction);
				if (target >= 0) lines.reveal(starts[target], "top");
				else part.file(direction);
			},
			file(direction) {
				const explorerTree = ctx.explorer.changes.tree(),
					matches = model.sameCompare(ctx.explorer.changes.resolvedCompare() ?? undefined, effective ?? compare);
				const tree =
					matches && explorerTree
						? explorerTree
						: model.buildTree(
								files.map((file) => ({ path: file.path, kind: "file" as const })),
								true,
							);
				const terms = matches ? ctx.explorer.changes.terms() : [];
				const next = model.stepFile(tree, terms, selected ?? "", direction);
				if (next) void ctx.hostCommand("explorerOpenChange", { compare: effective ?? compare, path: next });
			},
			openInFiles() {
				const file = shownFile();
				if (!file || file.status === "D") return;
				void ctx.hostCommand("explorerOpenPath", { path: file.path, preview: false });
			},
			async enter() {
				ctx.update({ view: "changes", path: shownFile()?.path });
				if (!reply) await part.show();
				else part.place();
			},
			async findLines() {
				if (diff?.state !== "text") return [];
				try {
					return (await wholeFile())?.map((row) => row.text) ?? [];
				} catch (error) {
					ctx.toast(`Find could not read this file: ${message(error)}`);
					return [];
				}
			},
			revealMatch(match) {
				if (!match) return api.projectFind(null, null);
				const line = full?.[match.line],
					place = model.shownIndex(rows, match.line);
				if (place.hidden && line?.new !== undefined) apply([...revealed, [line.new, line.new]]);
				const index = model.shownIndex(rows, match.line);
				if (index.index < 0 || index.hidden) return api.projectFind(null, null);
				api.projectFind(lines.element(index.index), match);
				lines.reveal(index.index, "nearest");
			},
			toggleAll,
			revealLines,
			hiddenRanges: () => model.hiddenRuns(rows),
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
					path = shownFile()?.path ?? ctx.subject().path,
					top = scroller.scrollTop,
					left = scroller.scrollLeft;
				notices.remove("refresh");
				reply = null;
				await load(compare, path);
				scroller.scrollTop = top;
				scroller.scrollLeft = left;
				restore(saved);
			},
			place() {
				const path = shownFile()?.path;
				ctx.place(path ? ctx.absolute(path) : null, model.placeState(ctx.subject(), reply?.resolved));
			},
			scrollPos: () => ({ scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft }),
			restoreScroll(pos) {
				scroller.scrollTop = pos.scrollTop;
				scroller.scrollLeft = pos.scrollLeft;
			},
			reset() {
				++loadTicket;
				compare = { kind: "uncommitted" };
				reply = null;
				effective = null;
				files = [];
				byPath = new Map();
				selected = undefined;
				reveals.clear();
				diff = null;
				rows = [];
				full = null;
				fullTokens = null;
				revealed = [];
				reviewed = [];
				digests.clear();
				notices.clear();
				head.hidden = true;
				lines.set(0, () => el("div"));
				outdatedSlot.replaceChildren();
			},
			comments() {
				ctx.explorer.changes.redraw();
				lines.redecorate();
				drawOutdated();
			},
		};
		return part;
	};
})();
