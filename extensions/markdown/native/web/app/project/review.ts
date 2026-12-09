(() => {
	const root = globalThis as unknown as { reader: ReaderCoreAPI; projectReview?: unknown };
	const api = root.reader;
	const { element: el, icon } = api.uiDOM;
	const model = api.projectReviewModel;
	const hasText = (text: string | undefined) => !!text && /[^\s\u0085]/u.test(text);
	const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
	const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

	/** A comment being written under its lines: a new one, or a pending one being edited. */
	interface Composer {
		code: ReaderCodeAnchor;
		element: HTMLElement;
		field: HTMLTextAreaElement;
		editing?: ProjectPendingComment;
	}
	/** One project's review: the batch being written and the batches sent from this page. */
	interface Owner {
		documentKey: string;
		threads: ReaderThread[];
		pending: ProjectPendingComment[];
		overall: string;
		composers: Composer[];
	}
	/** A sent comment: a saved row of the sheet, or a comment of a batch sent before its row arrived. */
	interface Sent {
		id: string;
		threadId: string;
		ordinal: number;
		text: string;
		code: ReaderCodeAnchor;
		open: boolean;
		row?: ReaderReviewComment;
	}
	interface Drag {
		surface: ProjectReviewSurface;
		body: HTMLElement;
		side: ProjectReviewSide;
		first: number;
		last: number;
		start: HTMLElement;
		moved: boolean;
	}
	type Point = { side: ProjectReviewSide; line: number };

	/** The side and line a code row stands for when it is clicked or selected. */
	function rowPoint(row: Element): Point | null {
		const [side, line] = (row.getAttribute("data-comment-row") ?? "").split(":");
		const number = Number(line);
		return side && number > 0 ? { side: side as ProjectReviewSide, line: number } : null;
	}
	function lineOn(row: Element, side: ProjectReviewSide) {
		if (side === "file") return rowPoint(row)?.line;
		const cell = row.querySelector(`[data-comment-side="${side}"]`);
		const number = Number(cell?.getAttribute("data-comment-line"));
		return number > 0 ? number : undefined;
	}
	/** The side and line of a number cell, or of its row for the one-number column of a narrow diff. */
	function cellPoint(target: Element): { row: Element; point: Point } | null {
		const cell = target.closest(".no"),
			row = cell?.closest("[data-comment-row]");
		if (!cell || !row) return null;
		const side = cell.getAttribute("data-comment-side"),
			line = Number(cell.getAttribute("data-comment-line"));
		const point = side && line > 0 ? { side: side as ProjectReviewSide, line } : rowPoint(row);
		return point ? { row, point } : null;
	}
	function button(label: string, run: () => void, className: string, action?: string) {
		const b = el("button", { type: "button", class: className }, label);
		if (action) b.dataset.action = action;
		b.addEventListener("click", run);
		return b;
	}

	api.createProjectReview = (ctx, changed) => {
		const { host } = ctx;
		const owners = new Map<string, Owner>(),
			surfaces = new Map<ProjectReviewSurface, HTMLElement>(),
			pendingCards = new WeakMap<ProjectPendingComment, HTMLElement>(),
			sentCards = new Map<string, HTMLElement>(),
			found = new WeakMap<object, number[]>(),
			foundSent = new Map<string, number[]>(),
			answers = new Map<string, { state: ReaderAskState; detail?: string }>(),
			packets = new WeakMap<ReaderThread, Record<string, unknown>>(),
			deliveries = new Map<string, { owner: Owner; thread: ReaderThread; message: ReaderAskMessage }>(),
			off: (() => void)[] = [];
		let reviewKey = "",
			live = false,
			owner: Owner = ownerFor(""),
			refusal = "",
			warning: { text: string; action: { label: string; run(): void } } | null = null,
			sending = false,
			drag: Drag | null = null,
			disposed = false;

		function ownerFor(key: string) {
			let known = owners.get(key);
			if (!known) {
				known = { documentKey: key, threads: [], pending: [], overall: "", composers: [] };
				owners.set(key, known);
			}
			return known;
		}
		function redraw() {
			if (disposed) return;
			changed();
			drawTray();
		}

		// The saved sheet: sent comments with their open or closed state, read again when native says it changed.
		const saved = api.createReviewCollection(
			host,
			() => reviewKey || null,
			() => redraw(),
			(text) => ctx.toast(text),
		);
		// The pending batch is kept in native's draft store, so it survives a closed window.
		const recovery = api.createAskRecovery<Owner>(host, {
			snapshot(o) {
				if (!o.pending.length && !hasText(o.overall)) return undefined;
				return { comments: o.pending.map(({ text, code }) => ({ text, code })), overall: o.overall };
			},
			apply(o, draft) {
				o.pending = (draft?.comments ?? []).flatMap((c) => (c.code ? [{ text: c.text, code: c.code }] : []));
				o.overall = draft?.overall ?? "";
				if (o === owner) redraw();
			},
			warn(o, text, action) {
				if (o !== owner) return;
				warning = { text, action };
				drawTray();
			},
			clear(o) {
				if (o !== owner) return;
				warning = null;
				drawTray();
			},
		});
		const delivery = api.createAskDelivery<Owner, ReaderAskDeliveryVersion>(
			{
				get shown() {
					return owner;
				},
				delivery: (requestId, threadId) => deliveries.get(`${requestId}\n${threadId}`),
				packet: (thread) => packets.get(thread) ?? {},
				releasePacket() {},
			},
			() => (live && reviewKey ? { documentKey: reviewKey } : undefined),
			async (packet) => (await host.request("prompt", packet)) as ReaderPromptReceipt,
		);

		// Sent comments: the sheet's rows on code, then this page's batches that have no rows yet.
		function sent(): Sent[] {
			const rows = [...saved.rows.values()].filter((row) => row.code);
			const known = new Set(rows.map((row) => row.threadId.toLowerCase()));
			const out: Sent[] = rows.map((row) => ({
				id: row.commentId,
				threadId: row.threadId,
				ordinal: row.ordinal,
				text: row.text,
				code: row.code as ReaderCodeAnchor,
				open: row.commentState === "open",
				row,
			}));
			for (const thread of owner.threads) if (!known.has(thread.threadId.toLowerCase())) out.push(...unsaved(thread));
			return out;
		}
		function unsaved(thread: ReaderThread): Sent[] {
			return (thread.comments ?? []).flatMap((comment, index) =>
				comment.code
					? [
							{
								id: `${thread.threadId}:${index + 1}`,
								threadId: thread.threadId,
								ordinal: index + 1,
								text: comment.text,
								code: comment.code,
								open: true,
							},
						]
					: [],
			);
		}
		function answer(threadId: string) {
			const thread = owner.threads.find((t) => t.threadId.toLowerCase() === threadId.toLowerCase());
			const message = thread?.messages[0];
			return message ? { state: message.state, detail: message.detail, message } : answers.get(threadId.toLowerCase());
		}

		// Cards. Each keeps its element across redraws, so the rows under the lines move only when they change.
		function head(kind: string, title: string) {
			return el(
				"div",
				{ class: "ask-head" },
				el("span", { class: "kind" }, icon(kind)),
				el("span", { class: "who" }, title),
			);
		}
		function cardFor(cache: HTMLElement | undefined, attrs: Record<string, string>) {
			const row =
				cache ?? el("div", { class: "code-row" }, el("article", { class: "code-card ask-card", "data-open": "" }));
			const card = row.firstElementChild as HTMLElement;
			for (const name of ["data-comment-id", "data-pending-index", "data-closed"]) card.removeAttribute(name);
			for (const [name, value] of Object.entries(attrs)) card.setAttribute(name, value);
			return { row, card };
		}
		function pendingCard(item: ProjectPendingComment) {
			const index = owner.pending.indexOf(item);
			const { row, card } = cardFor(pendingCards.get(item), { "data-pending-index": String(index) });
			pendingCards.set(item, row);
			card.replaceChildren(
				head("pen", `Pending comment ${index + 1}, ${model.lineWords(item.code.lines)}`),
				el(
					"div",
					{ class: "ask-body" },
					el("p", { class: "review-text" }, item.text),
					el(
						"div",
						{ class: "ask-actions" },
						button("Edit", () => edit(item), "batch-secondary", "edit"),
						button("Remove", () => remove(item), "batch-secondary", "remove"),
					),
				),
			);
			return row;
		}
		function stateControl(item: Sent) {
			const label = item.open ? "Close comment" : "Reopen comment";
			const reason = !item.row
				? "Wait for the saved comment."
				: saved.readState !== "ready"
					? "Wait for saved comments to load."
					: "";
			const b = button(
				label,
				() => {
					if (item.row) void saved.set(item.row, item.open ? "closed" : "open");
				},
				"link agent",
				"state",
			);
			b.disabled = !!reason;
			b.title = reason || label;
			return el("span", { class: "comment-state" }, el("small", {}, item.open ? "Open" : "Closed"), b);
		}
		/** The state of the batch and the agent's reply, as the document page's card shows them. */
		function delivered(item: Sent) {
			const known = answer(item.threadId);
			if (!known) return [];
			const status = el(
				"div",
				{ class: `ask-status${known.state === "failed" ? " fail" : ""}`, role: "status" },
				icon(known.state === "answered" ? "check" : "spark"),
				el("span", {}, api.uiLogic.promptLabel(known.state)),
			);
			const parts: Node[] = [status, ...replied(known.state, known.detail)];
			if (known.state === "unknown" && "message" in known) parts.push(...uncertain(known.message));
			return parts;
		}
		function replied(state: ReaderAskState, detail: string | undefined) {
			if (!detail) return [];
			if (state === "unanswered") return [el("p", { class: "send-failure" }, detail)];
			if (state !== "answered") return [];
			return [
				el(
					"div",
					{ class: "reply" },
					el("div", { class: "from" }, "Agent"),
					el("div", { class: "reply-md plain" }, detail),
				),
			];
		}
		function uncertain(message: ReaderAskMessage) {
			const words = message.retryable
				? "Delivery is not confirmed. Retry checks the same request."
				: "Delivery is not confirmed. The reader will not send it twice.";
			const parts: Node[] = [el("p", { class: "send-failure" }, words)];
			const found = [...deliveries.values()].find((d) => d.message === message);
			if (message.retryable && found)
				parts.push(button("Retry", () => void deliver(found.owner, found.thread, message), "link agent", "retry"));
			return parts;
		}
		function sentCard(item: Sent) {
			const { row, card } = cardFor(sentCards.get(item.id), {
				"data-comment-id": item.id,
				...(item.open ? {} : { "data-closed": "" }),
			});
			sentCards.set(item.id, row);
			const body = el("div", { class: "ask-body" });
			if (item.open)
				body.append(
					...delivered(item),
					el("div", { class: "ask-question" }, el("span", { class: "from" }, "You"), item.text),
				);
			body.append(stateControl(item));
			card.replaceChildren(head("spark", `Comment ${item.ordinal}, ${model.lineWords(item.code.lines)}`), body);
			return row;
		}

		/** The lines in words, with their side in a comparison: "lines 4–6, new side". */
		function target(code: ReaderCodeAnchor) {
			const lines = model.lineWords(code.lines);
			return code.subject === "file" ? lines : `${lines}, ${code.side} side`;
		}
		// The composer: its own row under the last chosen line.
		function composer(code: ReaderCodeAnchor, editing?: ProjectPendingComment): Composer {
			const field = el("textarea", {
				rows: "2",
				placeholder: "Comment on these lines",
				"aria-label": `Comment on ${model.lineWords(code.lines)}`,
			}) as HTMLTextAreaElement;
			field.value = editing?.text ?? "";
			const add = button(editing ? "Save" : "Add to review", () => finish(made), "batch-primary", "add"),
				cancel = button("Cancel", () => close(made), "batch-secondary", "cancel");
			const update = () => {
				add.disabled = !field.value.trim();
			};
			update();
			field.addEventListener("input", update);
			field.addEventListener("keydown", (event) => composerKey(event, made, add));
			const element = el(
				"div",
				{ class: "code-row code-composer", "data-anchor-end": `${code.side}:${code.lines[1]}` },
				el(
					"div",
					{ class: "composer" },
					el("span", { class: "code-target" }, target(code)),
					field,
					el("div", { class: "foot" }, el("span", { class: "hint" }, "\u2318\u21a9 adds it"), cancel, add),
				),
			);
			const made: Composer = { code, element, field, editing };
			return made;
		}
		// Escape closes an empty composer; one with text stays. Command-Return adds the comment.
		function composerKey(event: KeyboardEvent, made: Composer, add: HTMLButtonElement) {
			const leave = event.key === "Escape",
				enter = event.key === "Enter" && event.metaKey && !event.altKey && !event.ctrlKey;
			if (event.isComposing || !(leave || enter)) return;
			event.preventDefault();
			event.stopPropagation();
			if (leave && !made.field.value.trim()) close(made);
			if (enter && !add.disabled) finish(made);
		}
		function finish(made: Composer) {
			const text = made.field.value;
			if (!text.trim()) return;
			if (made.editing) {
				made.editing.text = text;
				made.editing.code = made.code;
			} else owner.pending.push({ text, code: made.code });
			refusal = "";
			close(made);
			recovery.changed(owner);
		}
		function close(made: Composer) {
			owner.composers = owner.composers.filter((c) => c !== made);
			redraw();
		}
		function edit(item: ProjectPendingComment) {
			if (owner.composers.some((c) => c.editing === item)) return;
			const made = composer(item.code, item);
			owner.composers.push(made);
			redraw();
			made.field.focus({ preventScroll: true });
		}
		function remove(item: ProjectPendingComment) {
			owner.pending = owner.pending.filter((p) => p !== item);
			owner.composers = owner.composers.filter((c) => c.editing !== item);
			recovery.changed(owner);
			redraw();
		}
		async function start(surface: ProjectReviewSurface, side: ProjectReviewSide, first: number, last: number) {
			const view = surface.view();
			if (!view) return;
			const open = owner.composers.find((c) => !c.editing && model.sameSubject(c.code, view));
			if (open?.field.value.trim()) {
				ctx.toast("Add or cancel the open comment first.");
				open.field.focus();
				return;
			}
			const lines = await surface.sideLines(side);
			const result = model.anchor(view, side, lines, first, last);
			if ("problem" in result) {
				ctx.toast(result.problem);
				return;
			}
			const made = composer(result.code);
			owner.composers = [...owner.composers.filter((c) => c !== open), made];
			redraw();
			made.element.scrollIntoView({ block: "nearest" });
			made.field.focus({ preventScroll: true });
		}

		// Comments under lines: only those of the shown subject whose side still has their digest.
		function editable(view: ProjectReviewView) {
			const edited = new Set(owner.composers.map((c) => c.editing));
			return {
				pending: owner.pending.filter((p) => !edited.has(p) && model.sameSubject(p.code, view)),
				composers: owner.composers.filter((c) => model.sameSubject(c.code, view)),
				sent: sent().filter((s) => model.sameSubject(s.code, view)),
			};
		}
		function under(surface: ProjectReviewSurface, side: ProjectReviewSide, from: number, to: number) {
			const view = surface.view();
			if (!view) return [];
			const here = (code: ReaderCodeAnchor) =>
				code.side === side && code.lines[1] >= from && code.lines[1] <= to && model.placed(code, view);
			const shown = editable(view);
			return [
				...shown.sent.filter((s) => here(s.code)).map(sentCard),
				...shown.pending.filter((p) => here(p.code)).map(pendingCard),
				...shown.composers.filter((c) => here(c.code)).map((c) => c.element),
			];
		}

		// Outdated comments: their side changed since they were made. Their lines and text show at the
		// top of the file; a pending one can move to an exact match of its lines.
		function quoteBlock(code: ReaderCodeAnchor) {
			return el(
				"div",
				{ class: "code-outdated-head" },
				el("span", { class: "code-target" }, `${model.lineWords(code.lines)}, ${model.placeWords(code)}`),
				el("pre", { class: "code-quote" }, code.quote || " "),
			);
		}
		function matchList(matches: number[], choose: (line: number) => void) {
			if (!matches.length) return el("p", { class: "code-match-none" }, "No exact match in this version.");
			return el(
				"div",
				{ class: "code-matches", role: "group", "aria-label": "Matches" },
				...matches.map((line) => {
					const b = button(`Line ${line}`, () => choose(line), "batch-secondary");
					b.dataset.matchLine = String(line);
					return b;
				}),
			);
		}
		function findButton(surface: ProjectReviewSurface, key: object, code: ReaderCodeAnchor) {
			return button(
				"Find this text",
				async () => {
					const lines = await surface.sideLines(code.side);
					found.set(key, model.findQuote(lines, code.quote));
					redraw();
				},
				"batch-secondary",
				"find",
			);
		}
		async function move(surface: ProjectReviewSurface, target: { code: ReaderCodeAnchor }, line: number) {
			const view = surface.view();
			if (!view) return;
			const result = model.reanchor(target.code, view, await surface.sideLines(target.code.side), line);
			if ("problem" in result) {
				ctx.toast(result.problem);
				return;
			}
			target.code = result.code;
			found.delete(target);
			recovery.changed(owner);
			redraw();
			surface.reveal(result.code.side, result.code.lines[1]);
		}
		function outdatedEditable(surface: ProjectReviewSurface, target: ProjectPendingComment | Composer) {
			const matches = found.get(target),
				body = "element" in target ? target.element : el("p", { class: "review-text" }, target.text);
			return el(
				"div",
				{ class: "code-outdated-item" },
				quoteBlock(target.code),
				body,
				findButton(surface, target, target.code),
				matches ? matchList(matches, (line) => void move(surface, target, line)) : "",
			);
		}
		function outdatedSent(surface: ProjectReviewSurface, item: Sent) {
			const matches = foundSent.get(item.id);
			const find = button(
				"Find this text",
				async () => {
					foundSent.set(item.id, model.findQuote(await surface.sideLines(item.code.side), item.code.quote));
					redraw();
				},
				"batch-secondary",
				"find",
			);
			return el(
				"div",
				{ class: "code-outdated-item" },
				quoteBlock(item.code),
				sentCard(item),
				find,
				matches ? matchList(matches, (line) => surface.reveal(item.code.side, line)) : "",
			);
		}
		function outdated(surface: ProjectReviewSurface) {
			const view = surface.view();
			if (!view) return null;
			const shown = editable(view),
				stale = (code: ReaderCodeAnchor) => !model.placed(code, view);
			const items = [
				...shown.sent.filter((s) => stale(s.code)).map((s) => outdatedSent(surface, s)),
				...shown.pending.filter((p) => stale(p.code)).map((p) => outdatedEditable(surface, p)),
				...shown.composers.filter((c) => stale(c.code)).map((c) => outdatedEditable(surface, c)),
			];
			if (!items.length) return null;
			return el(
				"section",
				{ class: "code-outdated", "aria-label": "Comments on lines that changed" },
				el(
					"h2",
					{},
					items.length === 1
						? "1 comment is on lines that changed"
						: `${items.length} comments are on lines that changed`,
				),
				...items,
			);
		}

		// Choosing lines: a click or a drag on line numbers, the gutter button, or Command-D.
		// The chosen lines: those of a drag in progress, else those of each open composer placed on the shown side.
		function picked(surface: ProjectReviewSurface, side: ProjectReviewSide, line: number) {
			const within = (a: number, b: number) => line >= Math.min(a, b) && line <= Math.max(a, b);
			if (drag?.surface === surface) return drag.side === side && within(drag.first, drag.last);
			if (!owner.composers.length) return false;
			const view = surface.view();
			return (
				!!view &&
				owner.composers.some(
					({ code }) => code.side === side && within(code.lines[0], code.lines[1]) && model.placed(code, view),
				)
			);
		}
		function dragOver(event: PointerEvent) {
			if (!drag) return;
			const row = (event.target as Element).closest?.("[data-comment-row]");
			const line = row && drag.body.contains(row) ? lineOn(row, drag.side) : undefined;
			if (line === undefined) return;
			drag.moved ||= row !== drag.start;
			drag.last = line;
			drag.surface.restyle();
		}
		function dragEnd() {
			const state = drag;
			drag = null;
			state?.surface.restyle();
			window.removeEventListener("pointerup", dragEnd);
			window.removeEventListener("pointercancel", dragEnd);
			if (!state) return;
			// A click without a drag takes the row's own side: the new side for an unchanged line.
			const point = state.moved ? null : rowPoint(state.start);
			if (point) void start(state.surface, point.side, point.line, point.line);
			else void start(state.surface, state.side, state.first, state.last);
		}
		function dragStart(surface: ProjectReviewSurface, body: HTMLElement, event: PointerEvent) {
			if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
			const at = event.target instanceof Element ? cellPoint(event.target) : null;
			if (!at) return;
			event.preventDefault();
			const { side, line } = at.point;
			drag = { surface, body, side, first: line, last: line, start: at.row as HTMLElement, moved: false };
			surface.restyle();
			window.addEventListener("pointerup", dragEnd);
			window.addEventListener("pointercancel", dragEnd);
		}
		function attach(surface: ProjectReviewSurface, body: HTMLElement) {
			surfaces.set(surface, body);
			const add = el(
				"button",
				{
					type: "button",
					class: "code-comment-add",
					title: "Comment on this line (\u2318D)",
					"aria-label": "Comment on this line",
				},
				icon("plus"),
			);
			add.addEventListener("pointerdown", (event) => event.stopPropagation());
			add.addEventListener("click", () => {
				const point = rowPoint(add.closest("[data-comment-row]") ?? add);
				if (point) void start(surface, point.side, point.line, point.line);
			});
			body.addEventListener("pointerover", (event) => {
				dragOver(event);
				const row = (event.target as Element).closest?.("[data-comment-row]");
				const cell = row?.querySelector(".sg") ?? row?.querySelector(".no");
				if (cell && add.parentElement !== cell) cell.append(add);
			});
			body.addEventListener("pointerleave", () => add.remove());
			body.addEventListener("pointerdown", (event) => dragStart(surface, body, event));
		}
		// A selection that touches only removed lines is on the old side; any other is on the new side or the file.
		function selected(body: HTMLElement, range: Range) {
			const rows = [...body.querySelectorAll("[data-comment-row]")].filter((row) => range.intersectsNode(row));
			const points = rows.map(rowPoint).filter((point): point is Point => !!point);
			if (!points.length) return null;
			const side = points.find((point) => point.side !== "old")?.side ?? "old";
			const lines = rows.map((row) => lineOn(row, side)).filter((line): line is number => line !== undefined);
			return { side, first: Math.min(...lines), last: Math.max(...lines) };
		}
		function commentSelection() {
			const selection = getSelection();
			if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
			const range = selection.getRangeAt(0),
				inside = range.commonAncestorContainer;
			for (const [surface, body] of surfaces) {
				if (!body.contains(inside)) continue;
				const chosen = selected(body, range);
				if (!chosen) return false;
				void start(surface, chosen.side, chosen.first, chosen.last);
				return true;
			}
			return false;
		}

		// Sending: one batch of every pending comment with the overall comment, as the document page sends.
		function refuse(text: string) {
			refusal = text;
			openTray();
		}
		async function send() {
			const o = owner;
			const problem = model.sendProblem(o.pending, o.overall, live);
			if (problem) return refuse(problem);
			if (sending) return refuse("The review is already on its way to the conversation.");
			const comments = o.pending.slice(),
				overall = o.overall,
				id = crypto.randomUUID();
			const message: ReaderAskMessage = { requestId: id, text: plural(comments.length, "comment"), state: "sending" };
			const thread: ReaderThread = {
				threadId: id,
				draft: "",
				messages: [message],
				comments: comments.map(({ text, code }) => ({ text, code })),
				overall: hasText(overall) ? overall : undefined,
			};
			const packet = model.packet(comments, overall, o.documentKey, id);
			const unchanged = () =>
				!disposed &&
				owner === o &&
				o.overall === overall &&
				o.pending.length === comments.length &&
				o.pending.every((item, index) => item === comments[index]);
			sending = true;
			try {
				const ready = await recovery.prepare(o, undefined, unchanged, () => commit(o, thread, message, packet));
				if (!ready)
					refuse(
						"The review was not sent because the reader could not confirm its saved copy, or the comments changed. Your comments are kept. Send it again.",
					);
			} finally {
				sending = false;
			}
		}
		function commit(o: Owner, thread: ReaderThread, message: ReaderAskMessage, packet: Record<string, unknown>) {
			o.pending = [];
			o.overall = "";
			o.threads.unshift(thread);
			packets.set(thread, packet);
			deliveries.set(`${message.requestId}\n${thread.threadId}`, { owner: o, thread, message });
			refusal = "";
			closeTray();
			redraw();
			void deliver(o, thread, message);
		}
		async function deliver(o: Owner, thread: ReaderThread, message: ReaderAskMessage) {
			const outcome = await delivery.submit(o, thread, message);
			if (outcome !== "attempted" && message.state === "sending") {
				message.state = "failed";
				message.detail =
					outcome === "stale" ? model.notConnected : "The reader could not send the review. Send it again.";
			}
			if (message.state === "failed") restore(o, thread, message);
			redraw();
		}
		/** A batch that the conversation did not take returns its comments to the pending batch. */
		function restore(o: Owner, thread: ReaderThread, message: ReaderAskMessage) {
			const index = o.threads.indexOf(thread);
			if (index < 0) return;
			o.threads.splice(index, 1);
			deliveries.delete(`${message.requestId}\n${thread.threadId}`);
			const back = (thread.comments ?? []).flatMap((c) => (c.code ? [{ text: c.text, code: c.code }] : []));
			o.pending.unshift(...back);
			if (!hasText(o.overall) && thread.overall) o.overall = thread.overall;
			recovery.changed(o);
			if (o !== owner) return;
			refuse(`Not sent. ${message.detail || "The conversation did not accept it."} Your comments are kept.`);
			ctx.toast("The review was not sent. Your comments are kept.");
		}
		function receivePrompt(value: unknown) {
			const event = value as ReaderPromptEvent;
			const result = delivery.update(event);
			if (result) {
				if (result.message.state === "failed") restore(result.owner, result.thread, result.message);
			} else if (event.documentKey !== reviewKey || !reviewKey) return;
			else answers.set(event.threadId.toLowerCase(), { state: event.state, detail: event.detail });
			redraw();
		}

		// The tray: the pending comments of every file and comparison, the overall comment and Send.
		const tray = el("div", {
				class: "batch-tray",
				id: "code-batch-tray",
				role: "group",
				"aria-label": "Pending comments",
			}),
			list = el("section", { class: "batch-list", id: "code-batch-list", popover: "", "aria-label": "Review" });
		tray.hidden = true;
		const trayCount = el("span"),
			trayOpen = el(
				"button",
				{ type: "button", class: "batch-tray-open", id: "code-batch-open" },
				icon("ask"),
				trayCount,
			),
			traySend = el("button", { type: "button", class: "batch-primary", id: "code-batch-send" }, icon("send"), "Send");
		trayOpen.setAttribute("aria-controls", list.id);
		trayOpen.addEventListener("click", () => list.togglePopover());
		traySend.addEventListener("click", () => void send());
		tray.append(trayOpen, traySend);
		const overallField = el("textarea", {
			class: "batch-overall-field",
			placeholder: "Direction or a perspective for every comment (optional)",
			rows: "2",
		}) as HTMLTextAreaElement;
		overallField.addEventListener("input", () => {
			owner.overall = overallField.value;
			refusal = "";
			recovery.changed(owner);
			drawTray(false);
		});
		const listBody = el("ol", { class: "batch-list-body", role: "list" }),
			listNote = el("div", { class: "code-tray-note" }),
			reason = el("span", { class: "send-reason hint" }),
			listSend = button("Send", () => void send(), "batch-primary", "send"),
			removeAll = button("Remove all", () => clearAll(), "batch-secondary", "remove-all");
		list.append(
			el("h2", {}, "Review"),
			el("label", { class: "batch-overall" }, el("span", {}, "Overall comment"), overallField),
			listBody,
			listNote,
			el("div", { class: "batch-list-foot" }, removeAll, reason, listSend),
		);
		list.addEventListener("toggle", () => {
			trayOpen.setAttribute("aria-expanded", String(list.matches(":popover-open")));
			drawTray();
		});
		function clearAll() {
			const count = owner.pending.length;
			owner.pending = [];
			owner.overall = "";
			owner.composers = owner.composers.filter((c) => !c.editing);
			refusal = "";
			recovery.changed(owner);
			closeTray();
			redraw();
			ctx.toast(`Removed ${plural(count, "comment")}.`);
		}
		async function choose(index: number) {
			const item = owner.pending[index];
			if (!item) return;
			closeTray();
			await ctx.open(item.code);
			reveal(item.code);
		}
		/** Scrolls the view that shows a comment's subject to its last line, or to the top when it is outdated. */
		function reveal(code: ReaderCodeAnchor) {
			for (const surface of surfaces.keys()) {
				const view = surface.view();
				if (!view || !model.sameSubject(code, view)) continue;
				surface.reveal(code.side, model.placed(code, view) ? code.lines[1] : null);
			}
		}
		function trayItem(item: ProjectTrayGroup["items"][number]) {
			const open = el(
				"button",
				{ type: "button", class: "batch-row-open batch-entry", "data-tray-index": String(item.index) },
				el("span", { class: "batch-number" }, String(item.index + 1)),
				el(
					"span",
					{ class: "batch-preview" },
					el("span", { class: "batch-quote" }, [item.path, item.lines, item.side].filter(Boolean).join(", ")),
					el("span", { class: "batch-text" }, item.text),
				),
			);
			open.addEventListener("click", () => void choose(item.index));
			const drop = el(
				"button",
				{ type: "button", class: "btn-i batch-row-remove", "aria-label": `Remove comment ${item.index + 1}` },
				icon("x"),
			);
			drop.addEventListener("click", () => {
				const target = owner.pending[item.index];
				if (target) remove(target);
			});
			return el("li", {}, open, drop);
		}
		function drawNote() {
			const parts: Node[] = [];
			if (refusal) parts.push(el("p", { class: "send-failure ask-refused", role: "alert" }, refusal));
			if (warning) {
				const { action } = warning;
				parts.push(
					el("p", { class: "send-failure" }, warning.text),
					button(action.label, () => action.run(), "batch-secondary"),
				);
			}
			listNote.replaceChildren(...parts);
		}
		/** Send waits with its reason in words; the pill shows while anything is pending. */
		function drawControls(count: number) {
			const problem = model.sendProblem(owner.pending, owner.overall, live),
				empty = !count && !hasText(owner.overall);
			tray.hidden = empty;
			trayCount.textContent = plural(count, "comment");
			trayOpen.setAttribute("aria-label", `Pending review: ${plural(count, "comment")}`);
			for (const send of [traySend, listSend]) {
				send.disabled = !!problem;
				send.title = problem || `Send ${plural(count, "comment")}`;
			}
			listSend.textContent = count ? `Send ${plural(count, "comment")}` : "Send";
			removeAll.disabled = empty;
			reason.textContent = problem;
			reason.hidden = !problem;
		}
		function drawTray(full = true) {
			drawControls(owner.pending.length);
			if (overallField.value !== owner.overall) overallField.value = owner.overall;
			drawNote();
			if (!full || !list.matches(":popover-open")) return;
			const groups = model.tray(owner.pending);
			listBody.replaceChildren(
				...groups.flatMap((group) => [
					el("li", { class: "code-tray-group" }, group.words),
					...group.items.map(trayItem),
				]),
				...sentBatches(),
			);
		}
		// Sent batches follow the pending comments: their open comments, then the state and the agent's reply.
		function sentBatches() {
			const batches = new Map<string, Sent[]>();
			for (const item of sent().filter((s) => s.open))
				batches.set(item.threadId, [...(batches.get(item.threadId) ?? []), item]);
			return [...batches.values()].flatMap((items) => {
				const answered = delivered(items[0]);
				return [
					el("li", { class: "code-tray-group" }, `Sent, ${plural(items.length, "comment")}`),
					...items.sort((a, b) => a.ordinal - b.ordinal).map(sentTrayItem),
					...(answered.length ? [el("li", { class: "code-tray-reply" }, ...answered)] : []),
				];
			});
		}
		function sentTrayItem(item: Sent) {
			const open = el(
				"button",
				{ type: "button", class: "batch-row-open batch-entry", "data-sent-id": item.id },
				el("span", { class: "batch-number" }, String(item.ordinal)),
				el(
					"span",
					{ class: "batch-preview" },
					el("span", { class: "batch-quote" }, `${item.code.path}, ${target(item.code)}`),
					el("span", { class: "batch-text" }, item.text),
				),
			);
			open.addEventListener("click", async () => {
				closeTray();
				await ctx.open(item.code);
				reveal(item.code);
			});
			return el("li", {}, open);
		}
		function closeTray() {
			if (list.matches(":popover-open")) list.hidePopover();
		}
		function openTray() {
			if (!list.matches(":popover-open")) list.showPopover();
			drawTray();
		}

		off.push(
			host.on("promptState", receivePrompt),
			host.on("reviewChanged", () => void saved.refresh()),
		);
		const page = document.getElementById("app") ?? document.body;
		page.append(tray, list);
		Object.defineProperty(root, "projectReview", {
			configurable: true,
			value: Object.freeze({
				pending: () => clone(owner.pending),
				sent: () => clone([...saved.rows.values()].filter((row) => row.code)),
			}),
		});

		return {
			under,
			picked,
			outdated,
			count(path) {
				const open = [
					...owner.pending.map((p) => p.code),
					...sent()
						.filter((s) => s.open)
						.map((s) => s.code),
				];
				return model.counts(open).get(path) ?? 0;
			},
			attach,
			commentSelection,
			show(info) {
				const key = info.reviewKey,
					next = info.capabilities.live === true;
				const switched = key !== reviewKey;
				reviewKey = key;
				live = next;
				owner = ownerFor(key);
				if (switched) {
					refusal = "";
					warning = null;
					answers.clear();
					sentCards.clear();
					foundSent.clear();
				}
				void saved.refresh();
				void recovery.open(owner);
				redraw();
			},
			openTray,
			dispose() {
				disposed = true;
				for (const fn of off) fn();
				saved.dispose();
				tray.remove();
				list.remove();
			},
		};
	};
})();
