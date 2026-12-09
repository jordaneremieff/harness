(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get } = api.uiDOM;
	type Left = { read: ReaderPosition; scrollTop: number; position: number };
	type Receipt = { status?: string; message?: string };
	const same = (a: ReaderPosition, b: ReaderPosition) =>
		a.blockStart === b.blockStart && Math.abs(a.scrollTop - b.scrollTop) < 1;

	// Read and Source, Save and the draft state.
	api.createSourceUI = (ctx, navigation, status) => {
		const { app, controller, host } = ctx,
			source = ctx.source;
		const read = el("button", { type: "button", class: "seg-b", id: "b-read", "aria-pressed": "false" }, "Read"),
			write = el("button", { type: "button", class: "seg-b", id: "b-source", "aria-pressed": "false" }, "Source"),
			switcher = el("div", { class: "seg", id: "surface-switch", role: "group", "aria-label": "View" }, read, write),
			saveButton = button("Save", "save", () => void views.save(), {
				iconOnly: true,
				key: "cmd+S",
				className: "btn-i save-btn",
			});
		saveButton.id = "b-save";
		saveButton.dataset.role = "save";
		get("#b-find").before(switcher, saveButton);
		read.addEventListener("click", () => views.toggle(false));
		write.addEventListener("click", () => views.toggle(true));
		let dirty: boolean | undefined,
			last: ReaderSaveState | undefined,
			saving = false;
		let left: Left | null = null;
		// Read and Source are one document in two surfaces: one control is on.
		function draw() {
			const open = source.shown;
			read.setAttribute("aria-pressed", String(!open));
			write.setAttribute("aria-pressed", String(open));
			if (!open) app.dataset.surface = "read";
			const state = last?.state;
			saveButton.disabled = saving || !(dirty === true || state === "conflict" || state === "retrying");
			saveButton.setAttribute("aria-busy", String(saving));
			// The bar shows only the glyph; the words of the state stay in the place line.
			saveButton.dataset.tip = "Save";
			saveButton.setAttribute("aria-label", dirty ? "Save, edited and not saved" : "Save");
			saveButton.dataset.dirty = String(dirty === true);
			status.dataset.dirty = dirty === undefined ? "unknown" : String(dirty);
			app.toggleAttribute("data-dirty", dirty === true);
		}
		// The words of the status control for one state of the draft.
		// Words carry the state; the glyph and colour only repeat it.
		const WORDS: Record<string, [string, string]> = {
			saving: ["Saving…", "clock"],
			conflict: ["Conflict, not saved", "info"],
			retrying: ["Not saved, retry Save", "info"],
		};
		// The state of a page the host has not reported on: the place it was opened from says it.
		function unreported() {
			const place = ctx.controller.payload?.meta.location;
			if (place?.kind === "none") return { label: "Not saved yet", glyph: "pen" };
			if (place?.kind === "revision") return { label: `Saved, revision ${place.revision}`, glyph: "check" };
			return { label: "Saved", glyph: "check" };
		}
		function stateWords(message: ReaderSaveState | undefined) {
			if (!message) return unreported();
			const { state, dirty: reported, revision } = message;
			if (!reported && ctx.controller.payload?.meta.location?.kind === "none")
				return { label: "Not saved yet", glyph: "pen" };
			const [label, glyph] =
				WORDS[state] ??
				(reported ? ["Edited, not saved", "pen"] : [revision ? `Saved, revision ${revision}` : "Saved", "check"]);
			return { label, glyph };
		}
		function showState(message: ReaderSaveState | undefined) {
			const state = message?.state ?? "saved",
				{ label, glyph } = stateWords(message);
			status.dataset.state = state;
			status.title = message?.detail ? `${label}: ${message.detail}` : label;
			status.setAttribute("aria-label", status.title);
			status.replaceChildren(api.uiDOM.icon(glyph), el("span", { class: "save-word" }, label));
		}
		// The reading position passes to Source: a place left before, the selected passage, or the
		// first passage in view.
		function arrive(again: Left | null, start: number) {
			if (again) {
				source.scrollTop = again.scrollTop;
				source.reveal({ start: again.position, end: again.position });
				return;
			}
			source.reveal({ start, end: start }, { top: true });
		}
		function open() {
			queueMicrotask(() => fitNotices());
			// Read is measured before Source covers it: the passage the person sees at the top.
			const where = navigation.where(),
				again = left && same(left.read, where) ? left : null,
				start = ctx.reading.selection()?.start ?? where.blockStart;
			if (!source.show()) return false;
			arrive(again, start);
			draw();
			return true;
		}
		function close() {
			const top = source.topOffset(),
				scroll = source.scrollTop,
				position = source.position() ?? 0;
			if (!source.hide()) return false;
			queueMicrotask(() => fitNotices());
			// The first line of Source passes to Read: its passage comes to the top of the page.
			const block = controller.blocks.findLast((b) => b.start <= top);
			navigation.place({ blockStart: block?.start ?? 0, offsetY: 0 });
			left = { read: navigation.where(), scrollTop: scroll, position };
			draw();
			return true;
		}
		// The receipt of Save in words. The unsaved state itself comes from the host afterwards.
		function report(status: string | undefined, message: string | undefined) {
			if (status === "conflict")
				ctx.notice(`Save stopped: ${message ?? "the destination changed."}`, "warn", [], "save-result");
			else if (status === "failed")
				ctx.notice(`The changes were not saved. ${message ?? ""}`, "warn", [], "save-result");
			else if (status === "clean") ctx.toast("No changes to save");
			// The state line says Saved; a toast would outlive it and contradict a later edit.
			else ctx.removeNotice("save-result");
		}
		const views: ReaderSourceUI = {
			get dirty() {
				return dirty;
			},
			toggle(value) {
				const next = value ?? !source.shown;
				if (next === source.shown) return true;
				return next ? open() : close();
			},
			edit(range) {
				if (!source.shown && !open()) return false;
				if (range) source.reveal(range, { centre: true });
				return true;
			},
			async save() {
				if (saving) return;
				saving = true;
				draw();
				try {
					// Only this command writes the destination. Input and staging keep the draft private.
					const reply = (await host.request("command", { name: "save" })) as Receipt;
					report(reply.status, reply.message);
				} catch (error) {
					ctx.notice(`The changes were not saved: ${String(error)}`, "warn", [], "save-result");
				} finally {
					saving = false;
					draw();
				}
			},
			saved(message) {
				last = message;
				dirty = message.dirty;
				draw();
				showState(message);
			},
			reset() {
				last = undefined;
				dirty = undefined;
				saving = false;
				left = null;
				draw();
				showState(undefined);
			},
			sync() {
				draw();
			},
			dispose() {
				stopNotices();
			},
		};
		// In Source the notices take their own room between the place line and the field, so no
		// notice covers the text. The caret stays in view when the field gets shorter.
		const notices = get("#notices");
		let noticeHeight = -1;
		function keepCaret() {
			if (!source.shown) return;
			const selected = source.selection(),
				at = source.position();
			if (selected) source.reveal({ start: selected.start, end: selected.end }, { keep: true });
			else if (at !== null) source.reveal({ start: at, end: at }, { keep: true });
		}
		function fitNotices() {
			const shown = source.shown && notices.childElementCount > 0,
				height = shown ? Math.ceil(notices.getBoundingClientRect().height) : 0;
			if (height === noticeHeight) return;
			// The text keeps its place on screen: the field scrolls by the room the notices take.
			const delta = noticeHeight < 0 ? 0 : height - noticeHeight;
			noticeHeight = height;
			app.style.setProperty("--notices-h", `${height}px`);
			if (source.shown && delta) source.scrollTop = Math.max(0, source.scrollTop + delta);
			keepCaret();
		}
		const noticeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => fitNotices()) : undefined;
		noticeObserver?.observe(notices);
		const noticeChildren = new MutationObserver(() => fitNotices());
		noticeChildren.observe(notices, { childList: true });
		function stopNotices() {
			noticeObserver?.disconnect();
			noticeChildren.disconnect();
		}
		draw();
		return views;
	};

	// The place of the document: one quiet line under the command bar, in Read and in Source. The
	// path takes the free width and its last two components stay whole; Copy path follows it; the
	// save state in words sits at the right.
	api.createLocationUI = (ctx, dirty) => {
		const bar = get(".bar"),
			status = get('[data-role="status"]'),
			directory = el("span", { class: "dir" }),
			tail = el("span", { class: "tail" }),
			glyph = el("span", { class: "copy-glyph" }, api.uiDOM.icon("copy")),
			pathText = el("span", { class: "path", id: "location", "data-role": "location" }, directory, tail),
			// The path itself is the Copy path control: one target, the path text and a copy glyph.
			copyButton = el(
				"button",
				{ type: "button", class: "location copy-path", id: "b-copy-path", "data-role": "copy-path" },
				pathText,
				glyph,
			),
			text = copyButton,
			line = el("div", { class: "place-line", id: "place-line", "data-role": "place-line" });
		copyButton.addEventListener("click", () => void views.copy());
		copyButton.dataset.key = "cmd+option+C";
		line.append(copyButton, el("span", { class: "spacer" }), status);
		// Refit when the line's width, the zoom or the state's words change the room the path has.
		const fit = new ResizeObserver(() => {
			api.uiDOM.fitPath(pathText);
			api.uiDOM.holdPlaceLine(line);
		});
		fit.observe(line);
		fit.observe(status);
		fit.observe(glyph);
		bar.after(line);
		const off: (() => void)[] = [];
		let place: ReaderLocation | undefined;
		// The last two components stay whole; the folders before them give way with an ellipsis.
		function split(path: string) {
			const parts = path.split("/"),
				keep = Math.min(2, parts.length);
			// The tail keeps its leading separator, so an elided head still reads as one path: "…/dir/file".
			const end = parts.slice(-keep).join("/"),
				cut = Math.max(0, path.length - end.length - (parts.length > keep ? 1 : 0));
			return { head: path.slice(0, cut), end: path.slice(cut) };
		}
		function describe(current: ReaderLocation | undefined) {
			if (!current || current.kind === "none") {
				const reason = current?.kind === "none" ? current.reason : "";
				text.hidden = !current;
				glyph.hidden = true;
				copyButton.disabled = true;
				api.uiDOM.fitPath(pathText, "", reason);
				delete copyButton.dataset.tip;
				copyButton.setAttribute("aria-label", reason || "Location");
				return;
			}
			const { head, end } = split(current.display || current.path);
			text.hidden = false;
			glyph.hidden = false;
			copyButton.disabled = false;
			api.uiDOM.fitPath(pathText, head, end);
			copyButton.dataset.tip = "Copy path";
			copyButton.setAttribute("aria-label", `Copy path ${current.path}`);
		}
		function draw() {
			describe(place);
		}
		// The words of the confirmation: what was copied, and what is not in that file.
		function copied(current: ReaderLocation): string {
			if (current.kind === "revision") return `Copied path of saved revision ${current.revision}`;
			return "Copied path";
		}
		const views: ReaderLocationUI = {
			present() {
				return !!place;
			},
			matches(event) {
				// The physical key keeps the shortcut on layouts where Option+C is a composed letter.
				return (
					!!place &&
					!event.defaultPrevented &&
					event.metaKey &&
					event.altKey &&
					!event.ctrlKey &&
					!event.shiftKey &&
					event.code === "KeyC"
				);
			},
			async copy() {
				if (!place) return;
				if (place.kind === "none") {
					ctx.notice(place.reason, "info");
					return;
				}
				// The host receives the absolute path exactly: no shortening, quotes or line break.
				if ((await ctx.hostCommand("copy", { text: place.path })) !== undefined)
					ctx.toast(`${copied(place)}.${dirty() ? " Unsaved edits are not in that file." : ""}`);
			},
			refresh() {
				place = ctx.controller.payload?.meta.location;
				draw();
			},
			dispose() {
				for (const fn of off) fn();
				off.splice(0);
				fit.disconnect();
				line.remove();
			},
		};
		const changed = () => views.refresh();
		for (const type of ["document", "documentMetadata", "ack"] as const) off.push(ctx.controller.on(type, changed));
		views.refresh();
		return views;
	};
})();
