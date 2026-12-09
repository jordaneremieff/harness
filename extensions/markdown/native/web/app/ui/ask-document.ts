(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get, icon } = api.uiDOM;
	// The document page's Ask: passages of the shown Markdown source, followed through its edits, the
	// card beside its passage, the agent's changes to the document and the Source hold.
	api.createAskUI = (ctx, navigation) => {
		const { controller, reading, host, app, doc, page } = ctx,
			card = get("#askcard"),
			activity = get("#activity"),
			tray = get("#ask-batch-tray"),
			batchList = get("#ask-batch-list");
		const sessions = api.createAskSessions();
		let localSource = false;
		const off: (() => void)[] = [];
		type ReviewEntry = { operation: ReaderAgentOperation; edit: ReaderAgentOperation["edits"][number] };
		let mounted: { panel: HTMLElement; entry: ReviewEntry; target: DiffTarget; conflicted: boolean } | null = null;
		let changeIndex = 0,
			review: ReviewEntry[] = [];
		// Save As replaces the destination of this buffer, not its source editor. Finish a marked
		// Ask input in its original field before carrying any definitely unsent text to the new key.
		const delayedDestinations: ReaderDocumentMetadata[] = [];
		const words: ReaderAskWords = {
			anchoredTitle: "Ask about this passage",
			wholeTitle: "Ask about this document",
			anchoredPlaceholder: "Ask about this passage or ask for a change",
			wholePlaceholder: "Ask about this document or ask for a change",
			back: "Back to passage",
			emptyActivity: "Select a passage and choose Ask.",
			quoteTooLong: "Select a shorter passage. The quote is too long.",
			commentGone: "This comment is no longer open. Select the passage and ask again.",
			batchNeedsAnchor: "Add a comment on a passage before you send the batch. The overall comment goes with it.",
			notShown:
				"The reader did not send this because the page has not finished showing the document. Your text is kept. Send it again.",
			hold: "Finish typing in the document first, then send again. Your text is kept.",
			ownerChanged: "The batch was not sent because another document opened. Its comments stay with it.",
			changedWhilePreparing:
				"The batch was not sent because the document or its comments changed while the reader prepared it. Your comments are kept. Send it again.",
			ownerChangedBefore: "Another document opened before the batch was sent.",
			batchHint: "Add a passage comment to send this batch.",
		};
		function revision() {
			const value = controller.payload?.meta.revision;
			return typeof value === "number" && value > 0 ? value : undefined;
		}
		function version(): ReaderPromptVersion {
			const payload = controller.payload,
				doc = controller.doc;
			if (!payload || !doc || payload.meta.documentKey !== core.session.documentKey)
				throw new Error("No document is ready for this question.");
			return { documentKey: core.session.documentKey, presentation: payload.presentation, generation: doc.generation };
		}
		function currentVersion() {
			if (!controller.doc || controller.payload?.meta.documentKey !== core.session.documentKey) return undefined;
			return version();
		}
		const surface: ReaderAskSurface = {
			host,
			store: sessions,
			words,
			notice: ctx.notice,
			removeNotice: ctx.removeNotice,
			toast: ctx.toast,
			hostCommand: ctx.hostCommand,
			clearSelection: () => ctx.clearSelection?.(),
			revision,
			version,
			currentVersion,
			presentation: () => controller.payload?.presentation,
			reviewKey() {
				const payload = controller.payload;
				return payload?.live && typeof payload.meta.documentKey === "string" ? payload.meta.documentKey : null;
			},
			compositionTarget: () => controller.compositionTarget,
			busy: () => delayedDestinations.length > 0,
			release: () => !controller.compositionTarget && (!controller.doc?.active || releaseSource()),
			anchored: (item) => !!item.quote,
			anchorOf: (thread) => ({ quote: thread.quote, range: thread.range, sourceAnchor: thread.sourceAnchor }),
			preview: (comment) => comment.quote ?? "Whole document",
			quote: (thread) =>
				el(
					"div",
					{ class: "quote" },
					el("span", {}, thread.quote ?? `About ${String(controller.payload?.meta.title ?? "this document")}`),
				),
			reveal(comment) {
				const target = comment.range && blockAt(comment.range.start);
				if (target) navigation.jumpElement(target);
				return undefined;
			},
			restored(owner, items, sameVersion) {
				if (!sameVersion) for (const item of items) item.range = undefined;
				const view = currentView();
				if (owner === core.session && view) sessions.render(view);
			},
			activityItems: () => [
				button(
					"Ask about this document",
					"ask",
					() => {
						activity.hidePopover();
						ask.open();
					},
					{ className: "item" },
				),
				selectionAction(),
			],
			changes(thread) {
				const ops = operations(thread),
					count = ops.reduce((n, op) => n + op.edits.length, 0),
					latest = ops.at(-1);
				if (!latest) return { count, actions: null };
				return {
					count,
					actions: el(
						"div",
						{ class: "ask-actions" },
						action("Show changes", () => ask.showChanges(ops[0].operationId)),
						action(undoLabel(latest, ops.length > 1), () => undo(latest.operationId)),
					),
				};
			},
			opening: () => closeReview(),
			dismiss() {
				if (!review.length) return false;
				closeReview();
				return true;
			},
			refreshed() {
				const count = [...controller.agentOperations.values()]
						.filter((op) => op.unread)
						.reduce((n, op) => n + op.edits.length, 0),
					b = get("#b-ask");
				b.querySelector(".dot")?.remove();
				b.querySelector(".change-count")?.remove();
				if (core.session.threads.some(core.waiting)) b.append(el("span", { class: "dot", "aria-hidden": "true" }));
				if (count)
					b.append(el("span", { class: "change-count", "aria-label": `${count} unseen changes` }, String(count)));
				b.setAttribute("aria-label", `Ask the agent${count ? `, ${count} unseen changes` : ""}`);
				markers();
			},
			position,
			paint: paintPassage,
			inputFinished: () => finishDestinations(),
		};
		const core = api.createAsk(surface);
		function operations(thread = core.session.current) {
			return [...controller.agentOperations.values()].filter((op) => !thread || op.threadId === thread.threadId);
		}
		function blockAt(start: number) {
			return [...doc.children].find(
				(n) => Number((n as HTMLElement).dataset.start) <= start && Number((n as HTMLElement).dataset.end) >= start,
			) as HTMLElement | undefined;
		}
		let rendered: { blocks: ReaderMappedBlock[]; view: ReaderPassageView } | undefined;
		function currentView() {
			return rendered?.blocks === controller.blocks ? rendered.view : undefined;
		}
		function installBlocks(blocks: ReaderMappedBlock[]) {
			const source = controller.doc?.source;
			if (source === undefined) return;
			const nodes = new Map(
				Array.from(doc.children, (element) => [(element as HTMLElement).dataset.block, element as HTMLElement]),
			);
			const maps = new Map<string, ReturnType<ReaderSourceModelAPI["map"]>>();
			const view: ReaderPassageView = {
				blocks,
				map(block) {
					const node = nodes.get(block.key);
					if (!node?.isConnected) return undefined;
					let map = maps.get(block.key);
					if (!map) {
						map = api.sourceModel.map(block, source, node);
						maps.set(block.key, map);
					}
					return map;
				},
			};
			rendered = { blocks, view };
			if (sessions.render(view)) core.changed(core.session);
			paintPassage();
			position();
		}
		function passagePoint(offset: number) {
			const node = blockAt(offset),
				block = controller.blocks.find((block) => block.key === node?.dataset.block),
				source = controller.doc?.source;
			if (!node || !block || source === undefined) return null;
			const map = api.sourceModel.map(block, source, node);
			let display = map.boundaries.findIndex((position) => position !== null && position >= offset);
			if (display < 0) display = map.text.length;
			return api.sourceModel.point(node, display);
		}
		function threadRange() {
			const item = core.cardAnchor();
			if (!item) return undefined;
			return item.range ?? operations(core.session.current).at(-1)?.edits[0];
		}
		function rangeFor(range?: ReaderRange) {
			if (!range) return null;
			const start = passagePoint(range.start),
				end = passagePoint(range.end);
			if (!start || !end) return null;
			const result = document.createRange();
			result.setStart(start.node, start.offset);
			result.setEnd(end.node, end.offset);
			return result;
		}
		// In Source the passage sits in the source field; in Read it sits in the rendered page.
		function cardAnchorRect() {
			const range = threadRange();
			if (range && ctx.source.shown) {
				const rect = ctx.source.bounds(range);
				if (rect) return rect;
			}
			const anchor = rangeFor(range);
			return anchor?.getBoundingClientRect() ?? get("#b-ask").getBoundingClientRect();
		}
		function placeExpanded(box: DOMRect, top: number, bottom: number) {
			card.style.top = `${top}px`;
			card.style.left = `${Math.max(0, (box.width - card.offsetWidth) / 2)}px`;
			card.style.height = `${Math.max(0, bottom - top - 6)}px`;
			card.style.maxHeight = "";
			delete card.dataset.side;
		}
		function position() {
			if (!core.session.visible) return;
			const body = card.querySelector<HTMLElement>(".ask-body");
			if (body) positionBody(body);
		}
		function positionBody(body: HTMLElement) {
			// In a very short pane the open card may cover the quiet place line, so its composer fits.
			const box = app.getBoundingClientRect(),
				chrome = box.height <= 300 ? get(".bar").getBoundingClientRect().bottom : api.uiDOM.chromeBottom(),
				top = chrome - box.top,
				bottom = tray.hidden ? box.height : tray.getBoundingClientRect().top - box.top;
			if (card.hasAttribute("data-expanded")) return placeExpanded(box, top + 6, bottom);
			const log = body.querySelector<HTMLElement>(".ask-messages"),
				bodyScroll = body.scrollTop,
				logScroll = log?.scrollTop ?? 0;
			card.style.height = "";
			const rect = cardAnchorRect();
			// Measure before the placement cap shrinks the body. Restore its scroll offsets after layout.
			card.style.maxHeight = "";
			const height = card.offsetHeight;
			const place = api.uiLogic.cardPlacement(
				{ top: rect.top - box.top, bottom: rect.bottom - box.top, left: rect.left - box.left },
				{ width: card.offsetWidth, height, minHeight: height - Math.max(0, body.offsetHeight - 64) },
				{ width: box.width, height: bottom, top },
			);
			card.style.maxHeight = `${place.maxHeight}px`;
			card.style.left = `${place.left}px`;
			card.style.top = `${place.top}px`;
			card.dataset.side = place.side;
			body.scrollTop = bodyScroll;
			if (log) log.scrollTop = logScroll;
		}
		function passageRanges(items: ReaderComment[]) {
			return items.flatMap((item) => {
				const range = rangeFor(item.range);
				return range ? [range] : [];
			});
		}
		// Each pending comment and each question that the conversation did not refuse keeps a mark on
		// its passage; a click on a mark in Reading opens its card again. The open card's own mark gives
		// way to the passage highlight.
		type Mark = ReaderAskMark & { ranges: Range[] };
		let marks: Mark[] = [],
			hovered: Mark | null = null;
		function markRange(owner: ReaderAskMark["owner"]) {
			if ("commentId" in owner) return rangeFor(api.reviewMarkRange(sessions, core.session, owner));
			return rangeFor(owner.range);
		}
		function activePassages(range: Range | null) {
			const batch = core.activeComments();
			if (!batch) return range ? [range] : [];
			return passageRanges(batch);
		}
		function paintPassage() {
			const range = core.session.visible ? rangeFor(threadRange()) : null;
			// In the order that clicks open them: comments as listed, then questions, newest first.
			marks = core.marks().flatMap((mark) => {
				const range = markRange(mark.owner);
				return range ? [{ ...mark, ranges: [range] }] : [];
			});
			const shown = marks.filter((mark) => !core.isOpen(mark));
			for (const kind of ["comment", "asked"])
				reading.highlight(
					kind,
					shown.filter((mark) => mark.kind === kind).flatMap((mark) => mark.ranges),
				);
			reading.highlight("passage", activePassages(range));
			// The hover highlights paint after the marks they strengthen.
			hovered = null;
			paintHover();
		}
		function covers(range: Range, x: number, y: number) {
			return Array.from(range.getClientRects()).some(
				(rect) => rect.width > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
			);
		}
		// The mark that a click at a point opens. Where marks overlap, each click opens the one after
		// the open card, so every card stays reachable; the open card's own passage opens nothing.
		function markAt(x: number, y: number) {
			return core.pick(marks.filter((mark) => mark.ranges.some((range) => covers(range, x, y)))) as Mark | null;
		}
		function paintHover() {
			doc.toggleAttribute("data-over-mark", !!hovered);
			for (const kind of ["comment", "asked"])
				reading.highlight(`${kind}-hover`, hovered?.kind === kind ? hovered.ranges : []);
		}
		function hover(mark: Mark | null) {
			if (mark === hovered) return;
			hovered = mark;
			paintHover();
		}
		function action(label: string, run: () => void) {
			return button(label, "", run, { className: "link agent" });
		}
		function selectionAction() {
			const selection = reading.selection(),
				documentAtOpen = controller.doc,
				generation = documentAtOpen?.generation;
			const item = button(
				"Ask about the selection",
				"quote",
				() => {
					activity.hidePopover();
					if (selection && documentAtOpen === controller.doc && generation === controller.doc?.generation)
						ask.open(selection);
					else ctx.toast("Select text to ask about it.");
				},
				{ className: "item" },
			);
			item.disabled = !selection;
			return item;
		}
		// Source holds its passage against agent changes until the person lets it go.
		function releaseSource() {
			return !ctx.source.shown || ctx.source.release();
		}
		// The held request belongs to the document where the passage was open.
		function noteHeld() {
			const session = core.session;
			session.heldThread =
				[...session.threads].reverse().find((t) => {
					const state = t.messages.at(-1)?.state;
					return !!state && ["sending", "sent", "admitted", "working"].includes(state);
				}) ?? session.heldThread;
		}
		// Let it releases the passage. If the held request has already ended, the agent is asked in
		// the same thread to make the change now; while it still works, its own retry lands.
		function letAgentChange() {
			releaseSource();
			const thread = core.session.heldThread;
			core.session.heldThread = null;
			const state = thread?.messages.at(-1)?.state;
			if (!thread || !state) {
				ctx.toast("The passage is free. Ask the agent again to change it.");
				return;
			}
			if (!["answered", "failed"].includes(state)) return;
			core.openThread(thread);
			core.post(thread, "I closed the passage I had open. Please make the change now.");
		}
		function undoLabel(op: ReaderAgentOperation, latest = false) {
			if (op.edits.length === 1) return latest ? "Undo latest change" : "Undo";
			return latest ? `Undo latest ${op.edits.length} changes` : `Undo ${op.edits.length} changes`;
		}
		function undo(id?: string) {
			if (!id) return;
			const operation = controller.agentOperations.get(id),
				result = controller.undoAgent(id);
			if (result?.status === "ok" && review[changeIndex]?.operation === operation) closeReview();
			if (result?.status === "blocked" || result?.status === "refused") {
				const old = operation?.edits.map((e) => e.oldText).join("\n\n") ?? "";
				ctx.notice("A later edit overlaps this change. The document stays as it is.", "warn", [
					{
						label: "Copy old wording",
						run: () => {
							void ctx.hostCommand("copy", { text: old });
						},
					},
				]);
			}
		}
		function clearDiff() {
			if (!mounted) return;
			mounted.panel.remove();
			for (const block of mounted.target.blocks) block.classList.remove("has-diff", "diff-continuation");
			mounted = null;
		}
		function closeReview() {
			review = [];
			clearDiff();
		}
		function visitChange(index: number, focusLabel?: string) {
			changeIndex = index;
			const { operation } = review[index];
			if (operation.unread) controller.markRead(operation.operationId);
			get("#notices")
				.querySelector(`[data-notice-id="${CSS.escape(`agent-${operation.operationId}`)}"]`)
				?.remove();
			drawDiff();
			const panel = mounted?.panel;
			if (!panel) return;
			const rect = panel.getBoundingClientRect();
			if (rect.top < api.uiDOM.chromeBottom() || rect.bottom > page.getBoundingClientRect().bottom)
				navigation.jumpElement(panel);
			const focus = focusLabel && panel.querySelector<HTMLButtonElement>(`button[aria-label="${focusLabel}"]`);
			(focus || panel).focus({ preventScroll: true });
		}
		type DiffTarget = NonNullable<ReturnType<typeof diffTarget>>;
		function appendVersion(words: HTMLElement, parts: ReaderDiffPart[], side: "removed" | "added") {
			const tag = side === "added" ? "ins" : "del";
			for (const part of parts) {
				if (part.kind === "same") words.append(part.text);
				else if (part.kind === side) words.append(el(tag, {}, part.text));
			}
		}
		function diffRow(label: string, side: "removed" | "added", target: DiffTarget, parts: ReaderDiffPart[] | null) {
			const exact = side === "added" ? target.edit.newText : target.edit.oldText;
			const words = el("div", { class: "diff-words", dir: "auto" }, target.context?.prefix);
			if (parts) appendVersion(words, parts, side);
			else words.append(exact);
			words.append(target.context?.suffix ?? "");
			return el("div", { class: `diff-row ${side}` }, el("span", { class: "diff-label" }, label), words);
		}
		function diffBody(target: DiffTarget) {
			const body = el("div", { class: "diff-body" }),
				{ oldText, newText } = target.edit;
			const parts = api.uiLogic.diffWords(oldText, newText);
			const before = newText ? "Before" : "Removed",
				after = oldText ? "After" : "Added";
			if (oldText) body.append(diffRow(before, "removed", target, parts));
			if (newText) body.append(diffRow(after, "added", target, parts));
			if (!parts)
				body.append(el("p", { class: "diff-note" }, "Long edit. Both versions are shown without word highlights."));
			return body;
		}
		function changeBlocks(edit: ReaderRange) {
			const blocks = Array.from(doc.querySelectorAll<HTMLElement>(":scope > [data-block]"));
			const first =
				blockAt(edit.start) ?? blocks.find((node) => Number(node.dataset.start) >= edit.start) ?? blocks.at(-1);
			if (!first) return [];
			return [
				first,
				...blocks.filter(
					(node) => node !== first && Number(node.dataset.start) < edit.end && Number(node.dataset.end) > edit.start,
				),
			];
		}
		function diffTarget({ operation, edit }: ReviewEntry) {
			if (!controller.doc) return null;
			const blocks = changeBlocks(edit),
				block = blocks[0] ?? doc;
			const context =
				!blocks.length || operation.conflicted
					? null
					: api.uiLogic.changeContext(
							controller.doc.source,
							{
								start: Number(block.dataset.start),
								end: Number(blocks.at(-1)?.dataset.end),
							},
							edit,
						);
			return { blocks, block, context, edit };
		}
		function mountDiff(diff: HTMLElement, target: DiffTarget) {
			if (target.context) {
				target.block.classList.add("has-diff");
				for (const next of target.blocks.slice(1)) next.classList.add("diff-continuation");
			}
			target.block.append(diff);
		}
		// Redrawing replaces the panel's buttons; an unchanged panel stays in place, so a
		// redraw between a press and its release never swallows the click.
		function diffMounted(entry: ReviewEntry, target: DiffTarget) {
			if (!mounted || mounted.entry !== entry || mounted.panel.parentElement !== target.block) return false;
			const previous = mounted.target;
			return (
				mounted.conflicted === entry.operation.conflicted &&
				previous.context?.prefix === target.context?.prefix &&
				previous.context?.suffix === target.context?.suffix &&
				previous.blocks.length === target.blocks.length &&
				target.blocks.every((block, i) => block === previous.blocks[i])
			);
		}
		function conflictWarning() {
			return el("p", { class: "diff-warning" }, "Original agent wording. Later edits overlap this change.");
		}
		function diffPanel(operation: ReaderAgentOperation, target: DiffTarget) {
			const diff = el("section", {
				class: "inline-diff",
				"data-reader-control": "",
				"aria-label": "Agent change",
				tabindex: "-1",
			});
			const head = el(
				"div",
				{ class: "diff-head" },
				el("span", { class: "diff-title" }, icon("spark"), "Passage change"),
			);
			if (review.length > 1) {
				const turn = (delta: number) =>
					visitChange(
						(changeIndex + delta + review.length) % review.length,
						delta < 0 ? "Previous change" : "Next change",
					);
				head.append(
					button("Previous change", "back", () => turn(-1), { iconOnly: true }),
					el("span", { class: "diff-count" }, `${changeIndex + 1} of ${review.length}`),
					button("Next change", "forward", () => turn(1), { iconOnly: true }),
				);
			}
			head.append(button("Close changes", "x", closeReview, { iconOnly: true, key: "esc" }));
			const foot = el("div", { class: "diff-actions" });
			const thread = operation.threadId && core.session.threads.find((t) => t.threadId === operation.threadId);
			if (thread)
				foot.append(button("Back to question", "ask", () => core.openThread(thread), { className: "link agent" }));
			foot.append(button(undoLabel(operation), "undo", () => undo(operation.operationId), { className: "link" }));
			diff.append(head, diffBody(target), foot);
			diff.addEventListener("click", (event) => event.stopPropagation());
			if (operation.conflicted) diff.prepend(conflictWarning());
			return diff;
		}
		function drawDiff() {
			const entry = review[changeIndex];
			if (!entry) return;
			const target = diffTarget(entry);
			if (target && diffMounted(entry, target)) return;
			clearDiff();
			if (!target) return;
			const panel = diffPanel(entry.operation, target);
			mountDiff(panel, target);
			mounted = { panel, target, entry, conflicted: entry.operation.conflicted };
		}
		function markers() {
			for (const marker of doc.querySelectorAll(".change-marker")) marker.remove();
			for (const op of [...controller.agentOperations.values()].filter((op) => op.unread)) {
				const block = blockAt(op.edits[0]?.start ?? -1);
				if (!block) continue;
				const marker = button("Show changes", "spark", () => ask.showChanges(op.operationId), {
					iconOnly: true,
					className: "pin change-marker",
				});
				marker.setAttribute("data-reader-control", "");
				marker.addEventListener("click", (event) => event.stopPropagation());
				block.append(marker);
			}
			drawDiff();
		}
		const ask: ReaderAskUI = {
			noteHeld,
			letAgentChange,
			annotationAt(x, y) {
				const mark = markAt(x, y);
				return mark ? (mark.kind === "comment" ? "comment" : "question") : null;
			},
			openAt(x, y) {
				const mark = markAt(x, y);
				mark?.open();
				return !!mark;
			},
			open(selection) {
				if (!controller.doc || !core.session.documentKey) return;
				const thread: ReaderThread = {
					threadId: "",
					quote: selection?.text,
					range: selection ? { start: selection.start, end: selection.end } : undefined,
					sourceAnchor:
						selection && controller.doc
							? api.uiLogic.capturePassage(controller.doc.source, selection, currentView(), selection.text)
							: undefined,
					authoredRevision: selection ? revision() : undefined,
					draft: "",
					messages: [],
				};
				core.start(thread);
			},
			close: () => core.close(),
			refresh: () => core.refresh(),
			showChanges(id) {
				const all = [...controller.agentOperations.values()];
				const selected = id ? controller.agentOperations.get(id) : all.at(-1);
				if (!selected) return;
				const group = selected.threadId ? all.filter((op) => op.threadId === selected.threadId) : [selected];
				releaseSource();
				core.hide();
				review = group.flatMap((operation) => operation.edits.map((edit) => ({ operation, edit })));
				visitChange(review.findIndex((entry) => entry.operation === selected));
			},
			dispose() {
				core.dispose();
				for (const fn of off) fn();
				observer.disconnect();
			},
		};
		off.push(
			host.on("beforeDocument", () => !delayedDestinations.length),
			controller.on("blocks", installBlocks),
			controller.on("change", (change) => {
				if (!controller.doc) return;
				sessions.change(change.edits, controller.doc.source);
				if (core.hasPending(core.session)) core.changed(core.session);
			}),
			controller.on("ack", onAck),
			controller.on("documentMetadata", onDestination),
			controller.on("agentOperations", () => core.refresh()),
			controller.on("view", () => {
				markers();
				position();
				paintPassage();
			}),
			controller.on("agentChange", (change) => {
				const id = change.operationId ?? change.id,
					operation = controller.agentOperations.get(id);
				if (operation)
					ctx.notice(
						`The agent changed ${operation.edits.length} ${operation.edits.length === 1 ? "passage" : "passages"}`,
						"agent",
						[
							{ label: "Show changes", run: () => ask.showChanges(id) },
							{ label: "Undo", run: () => undo(id) },
						],
						`agent-${id}`,
					);
			}),
			controller.on("document", (payload) => installSession(payload, payload.source, payload.meta.digest)),
		);
		function onAck(ack: Record<string, unknown>) {
			const { payload, doc } = controller;
			if (!payload || !doc || delayedDestinations.length) return;
			const digest = ack.generation === doc.generation ? ack.digest : undefined;
			if (payload.meta.documentKey !== core.session.documentKey) installSession(payload, doc.source, digest);
			updateDigest(digest);
		}
		function updateDigest(digest: unknown) {
			const session = core.session;
			if (typeof digest !== "string" || session.digest === digest) return;
			session.digest = digest;
			if (core.hasPending(session)) core.changed(session);
			paintPassage();
		}
		function privateSource(meta: ReaderCoreDocument["meta"]) {
			return meta.kind === "draft" || meta.kind === "localFile";
		}
		function installSession(payload: ReaderCoreDocument, source: string, digest: unknown) {
			closeReview();
			if (core.session.documentKey !== payload.meta.documentKey) core.leave(false);
			core.enter(sessions.show(payload.meta.documentKey, source, typeof digest === "string" ? digest : undefined));
			localSource = privateSource(payload.meta);
			core.showOwner(core.session);
		}
		function composingAsk() {
			const target = controller.compositionTarget;
			return target instanceof Node && (card.contains(target) || batchList.contains(target));
		}
		function onDestination(change: ReaderDocumentMetadata) {
			delayedDestinations.push(change);
			if (!composingAsk()) finishDestinations();
		}
		function finishDestinations() {
			if (composingAsk()) return;
			for (const change of delayedDestinations.splice(0)) updateDestination(change);
		}
		function destinationSource(change: ReaderDocumentMetadata) {
			if (
				controller.payload?.presentation === change.presentation &&
				core.session.documentKey === change.previousDocumentKey
			)
				return controller.doc?.source;
			return undefined;
		}
		function updateDestination(change: ReaderDocumentMetadata) {
			const source = destinationSource(change),
				{ meta } = change;
			if (source === undefined) return;
			const previous = core.session,
				carry = localSource;
			core.leave(carry);
			core.enter(sessions.show(meta.documentKey, source, previous.digest));
			if (carry) carryUnsent(previous);
			localSource = privateSource(meta);
			const fresh = currentView();
			if (fresh) sessions.render(fresh);
			core.showOwner(core.session);
		}
		function carryUnsent(previous: ReaderAskDocument) {
			const hadBatch = previous.comments.length || previous.parked?.length || previous.overall;
			sessions.moveUnsent(previous, core.session);
			if (!hadBatch) return;
			core.changed(previous);
			core.changed(core.session);
		}
		if (controller.payload) core.reload();
		const scroll = () => position();
		page.addEventListener("scroll", scroll, { passive: true });
		off.push(() => page.removeEventListener("scroll", scroll));
		// A plain click on a mark in Reading opens its card. A drag, a selection, a link and a
		// modified click keep their own meaning, and in Writing a click edits the text.
		function plainReadingClick(event: MouseEvent) {
			const modified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
			if (event.defaultPrevented || event.button !== 0 || modified) return false;
			if (controller.lock !== "reading" || getSelection()?.isCollapsed === false) return false;
			const target = event.target instanceof Element ? event.target : null;
			return !target?.closest("a[href], img, button, input, textarea, [data-reader-control]");
		}
		const openClickedMark = (event: MouseEvent) => {
			const mark = plainReadingClick(event) ? markAt(event.clientX, event.clientY) : null;
			if (!mark) return;
			event.preventDefault();
			mark.open();
		};
		let hoverFrame = 0;
		const trackHover = (event: PointerEvent) => {
			cancelAnimationFrame(hoverFrame);
			if (controller.lock !== "reading" || !marks.length) {
				hover(null);
				return;
			}
			const { clientX, clientY } = event;
			hoverFrame = requestAnimationFrame(() => hover(markAt(clientX, clientY)));
		};
		const endHover = () => {
			cancelAnimationFrame(hoverFrame);
			hover(null);
		};
		doc.addEventListener("click", openClickedMark);
		doc.addEventListener("pointermove", trackHover, { passive: true });
		doc.addEventListener("pointerleave", endHover);
		off.push(() => {
			cancelAnimationFrame(hoverFrame);
			doc.removeEventListener("click", openClickedMark);
			doc.removeEventListener("pointermove", trackHover);
			doc.removeEventListener("pointerleave", endHover);
		});
		const observer = new ResizeObserver(position);
		observer.observe(app);
		observer.observe(card);
		observer.observe(tray);
		core.refresh();
		return ask;
	};
})();
