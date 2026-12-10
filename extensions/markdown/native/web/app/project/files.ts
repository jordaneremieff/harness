(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, icon, get } = api.uiDOM;
	const megabytes = (size: number) => `${(size / (1024 * 1024)).toFixed(1)} MB`;

	// Files content surface: the chosen file as numbered, coloured, read-only text with review comments.
	api.createProjectFiles = (ctx) => {
		const { model, syntax } = ctx;
		const scroller = get("#files-scroll"),
			head = get("#files-head"),
			body = get("#files-lines"),
			outdatedSlot = get("#files-outdated"),
			notices = api.createProjectNotices(get("#files-notices"));
		const lines = api.createProjectLines(scroller, body);
		api.projectCopy(body, lines, (index) => texts[index] ?? null);
		let current: ProjectFileReply | null = null,
			texts: string[] = [],
			changed = new Set<string>(),
			opening = 0;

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
			scroller.scrollLeft = 0;
			if (line) lines.reveal(line - 1, "centre");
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

		const part: ProjectFilesPart = {
			async show(path, line) {
				const ticket = ++opening;
				ctx.update({ view: "files", path, line });
				if (!path) {
					part.place();
					return;
				}
				ctx.closeDrawer();
				await open(path, ticket, line);
			},
			async enter() {
				ctx.update({ view: "files", path: current?.path, line: undefined });
				part.place();
			},
			shownPath: () => current?.path,
			setChanged(paths) {
				changed = paths;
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
				if (current) {
					const top = scroller.scrollTop,
						left = scroller.scrollLeft;
					draw(await load(current.path));
					scroller.scrollTop = top;
					scroller.scrollLeft = left;
					restore(saved);
				}
				await ctx.explorer.files.refresh();
			},
			place() {
				ctx.place(current?.absolute ?? null, model.placeState(ctx.subject()));
			},
			scrollPos: () => ({ scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft }),
			restoreScroll(pos) {
				scroller.scrollTop = pos.scrollTop;
				scroller.scrollLeft = pos.scrollLeft;
			},
			reset() {
				current = null;
				texts = [];
				head.replaceChildren();
				lines.set(0, () => el("div"));
				body.replaceChildren();
				outdatedSlot.replaceChildren();
				notices.clear();
			},
			comments() {
				ctx.explorer.files.redraw();
				lines.redecorate();
				drawOutdated();
			},
		};
		return part;
	};
})();
