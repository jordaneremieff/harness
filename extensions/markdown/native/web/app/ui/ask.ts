(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get, icon, keys } = api.uiDOM;
	const primaryKey = keys("cmd+return"),
		secondaryKey = keys("cmd+shift+return");
	// The Ask card, its threads and the pending batch, shared by every page that asks the agent. The
	// surface owns its anchors: where the card stands, how marks paint, what a prompt carries.
	api.createAsk = (surface) => {
		const ctx = surface,
			{ host, words } = surface,
			card = get("#askcard"),
			activity = get("#activity"),
			tray = get("#ask-batch-tray"),
			batchList = get("#ask-batch-list");
		const sessions = surface.store,
			batchLimit = 50,
			utf8 = new TextEncoder();
		let session = sessions.shown,
			disposed = false;
		const receiptJobs = new Set<Promise<void>>();
		// The reason the last send from the open card did not leave the page. The card shows it under
		// the composer until the person types, sends or opens another card.
		let refusal: { thread: ReaderThread; text: string } | null = null;
		const revision = () => surface.revision(),
			version = () => surface.version(),
			position = () => surface.position(),
			paintPassage = () => surface.paint();
		// The native side counts U+0085 as white space, which JavaScript's trim keeps.
		function hasText(text: string) {
			return /[^\s\u0085]/u.test(text);
		}
		function setOverall(text: string, owner = session) {
			if (!hasText(text)) owner.overallRevision = undefined;
			else if (!hasText(owner.overall)) owner.overallRevision = revision();
			owner.overall = text;
		}
		// Text returned to a batch joins the text written since, so no overall comment is lost.
		function restoreOverall(text: string | undefined, authoredRevision: number | undefined, owner: ReaderAskDocument) {
			if (!text || !hasText(text)) return;
			const newer = owner.overall;
			owner.overall = hasText(newer) && newer !== text ? `${text}\n\n${newer}` : text;
			owner.overallRevision = authoredRevision;
		}
		const warnings = new WeakMap<ReaderAskDocument, { text: string; action: { label: string; run(): void } }>();
		const recovering = api.createAskRecovery<ReaderAskDocument>(host, {
			snapshot: sessions.snapshot,
			apply: restorePending,
			warn(owner, text, action) {
				warnings.set(owner, { text, action });
				if (owner === session) showRecoveryWarning(owner);
			},
			clear(owner) {
				warnings.delete(owner);
				if (owner === session) ctx.removeNotice("batch-recovery");
			},
		});
		function unfinishedInput() {
			return disposed || !!surface.compositionTarget() || surface.busy();
		}
		api.flushReviewDrafts = async () => {
			if (unfinishedInput()) return false;
			// A native receipt can put a definitely refused batch back before the window closes.
			do {
				if (!(await recovering.flush())) return false;
				if (!receiptJobs.size) return !unfinishedInput();
				await Promise.allSettled(receiptJobs);
			} while (!disposed);
			return false;
		};
		function showRecoveryWarning(owner: ReaderAskDocument) {
			if (disposed) return;
			const warning = warnings.get(owner);
			if (owner === session && warning) ctx.notice(warning.text, "warn", [warning.action], "batch-recovery");
		}
		function restorePending(owner: ReaderAskDocument, draft?: ReaderReviewDraft) {
			if (disposed) return;
			if (owner.current?.pendingComment) {
				owner.current = null;
				owner.visible = false;
			}
			owner.comments = draft?.comments ?? [];
			owner.overall = draft?.overall ?? "";
			owner.overallRevision = draft?.overallRevision;
			owner.parked = draft?.parked;
			sessions.restoreRanges(owner);
			if (owner === session) {
				syncOverallField();
				ask.refresh();
			}
		}
		function hasPendingPassages(owner: ReaderAskDocument) {
			return owner.comments.length > 0 || (owner.parked?.some((item) => item.comment) ?? false);
		}
		function pendingChanged(owner: ReaderAskDocument) {
			recovering.changed(owner);
		}
		function hasPendingBatch() {
			return session.comments.length > 0 || hasText(session.overall);
		}
		function batchLabel() {
			const count = commentCount(session.comments.length);
			return hasText(session.overall) ? `${count} + overall` : count;
		}
		const off: (() => void)[] = [];
		type Parked = ReaderParkedComment;
		const privateClosed = new WeakMap<ReaderThread, Set<number>>();
		let collection: ReaderCommentState = "open",
			inspected: ReaderReviewComment | Parked | null = null;
		const saved = api.createReviewCollection(
			host,
			() => surface.reviewKey(),
			() => {
				if (saved.readState === "failed")
					ctx.notice("The reader could not refresh saved comments.", "warn", [], "saved-comments-read");
				else ctx.removeNotice("saved-comments-read");
				refreshReview();
			},
			(text) => ctx.notice(text, "warn"),
		);
		function parkedItems() {
			session.parked ??= [];
			return session.parked;
		}
		function park(comment?: ReaderComment) {
			if (!comment) return parkOverallDraft();
			const index = session.comments.indexOf(comment);
			if (index < 0) return;
			parkedItems().push({ comment, text: comment.text, index });
			session.comments.splice(index, 1);
			if (session.current?.pendingComment === comment) {
				session.current = null;
				session.visible = false;
			}
			pendingChanged(session);
			ask.refresh();
		}
		function parkOverallDraft() {
			const text = session.overall;
			if (!hasText(text)) return;
			parkedItems().push({ text, index: -1, authoredRevision: session.overallRevision });
			setOverall("");
			pendingChanged(session);
			ask.refresh();
		}
		function restoreParked(item: Parked) {
			if (!item.comment) {
				if (session.overall) return "Close or remove the current overall comment before reopening this one.";
				session.overall = item.text;
				session.overallRevision = item.authoredRevision;
				return;
			}
			if (session.comments.length >= batchLimit) return "The batch is full. Make room before reopening this comment.";
			session.comments.splice(Math.min(item.index, session.comments.length), 0, item.comment);
		}
		function unpark(item: Parked) {
			const items = parkedItems(),
				i = items.indexOf(item);
			if (i < 0) return;
			const problem = restoreParked(item);
			if (problem) return ctx.notice(problem, "warn");
			items.splice(i, 1);
			inspected = null;
			pendingChanged(session);
			ask.refresh();
		}
		function savedRow(thread: ReaderThread, ordinal: number) {
			return saved.rows.get(`${thread.threadId.toLowerCase()}:${ordinal}`);
		}
		function closed(thread: ReaderThread, ordinal: number) {
			const row = savedRow(thread, ordinal);
			return row ? row.commentState === "closed" : !!privateClosed.get(thread)?.has(ordinal);
		}
		function toggleLocal(thread: ReaderThread, ordinal: number) {
			const set = privateClosed.get(thread) ?? new Set<number>();
			privateClosed.set(thread, set);
			if (!set.delete(ordinal)) {
				set.add(ordinal);
				if (!thread.messages.length && session.current === thread) {
					session.visible = false;
					session.current = null;
				}
			}
			refreshReview();
			if (!thread.messages.length) draw();
		}
		function unavailableReason(thread: ReaderThread, row?: ReaderReviewComment) {
			if (pending(thread)) return "Wait for delivery confirmation.";
			if (thread.messages.length && saved.readState === "pending") return "Wait for saved comments to load.";
			if (thread.messages.length && saved.readState === "failed")
				return "Refresh saved comments before changing their status.";
			if (!row && !saved.privateOnly && thread.messages.some((m) => m.state !== "failed"))
				return "No saved comment is available yet.";
			return "";
		}
		function revisionLabel(revision?: number) {
			return revision ? `Made on revision ${revision}` : "";
		}
		function itemRevision(thread: ReaderThread, ordinal: number) {
			if (ordinal) return thread.comments?.[ordinal - 1]?.authoredRevision;
			return (
				thread.messages[0]?.authoredRevision ??
				thread.pendingComment?.authoredRevision ??
				thread.authoredRevision ??
				thread.draftRevision
			);
		}
		function stateControl(thread: ReaderThread, ordinal: number) {
			const row = savedRow(thread, ordinal),
				state = closed(thread, ordinal) ? "open" : "closed";
			const label = state === "open" ? "Reopen comment" : "Close comment";
			const reason = unavailableReason(thread, row);
			const b = action(
				row || reason ? label : `${label} in pane`,
				() => {
					if (row) void saved.set(row, state);
					else toggleLocal(thread, ordinal);
				},
				"state",
			);
			b.disabled = !!reason;
			b.title = reason || b.textContent || label;
			return el(
				"span",
				{ class: "comment-state" },
				el("small", {}, revisionLabel(row?.madeOnRevision ?? itemRevision(thread, ordinal))),
				b,
			);
		}
		function refreshReview() {
			if (activity.matches(":popover-open")) drawActivity();
			if (session.visible && session.current) {
				const batch = card.querySelector(".batch-request");
				if (batch) batch.replaceWith(sentBatch(session.current));
				const control = card.querySelector(".single-comment-state");
				if (control) control.replaceChildren(stateControl(session.current, 0));
				position();
			}
			paintPassage();
		}
		function activeMessage(thread: ReaderThread) {
			return thread.messages.at(-1);
		}
		function pending(thread: ReaderThread) {
			// A follow-up waits only while the conversation has not taken the last message.
			const state = activeMessage(thread)?.state;
			return state === "sending" || state === "unknown";
		}
		// Each pending comment and each question that the conversation did not refuse keeps a mark on
		// its anchor; the surface paints the marks it can place. A mark opens its card again.
		function commentMark(comment: ReaderComment): ReaderAskMark[] {
			return [{ kind: "comment", owner: comment, open: () => editComment(comment) }];
		}
		function askedMark(thread: ReaderThread): ReaderAskMark[] {
			// A question that the conversation refused was not asked; the Ask menu still lists its card.
			if (!thread.messages.some((message) => message.state !== "failed")) return [];
			if (thread.comments)
				return thread.comments.flatMap((comment, i) => {
					const ordinal = i + 1;
					return closed(thread, ordinal)
						? []
						: [{ kind: "asked" as const, owner: comment, open: () => openThread(thread, true, ordinal) }];
				});
			return closed(thread, 0) ? [] : [{ kind: "asked", owner: thread, open: () => openThread(thread) }];
		}
		function isOpen(mark: ReaderAskMark) {
			const selectedOrdinal = session.current && selectionByThread.get(session.current);
			return (
				session.visible &&
				!!session.current &&
				(mark.owner === session.current ||
					mark.owner === session.current.pendingComment ||
					(typeof selectedOrdinal === "number" && mark.owner === session.current.comments?.[selectedOrdinal - 1]))
			);
		}
		// The anchor of the open card: a question or the pending comment it edits, not a batch.
		function cardAnchor() {
			if (!session.current || session.current.comments || closed(session.current, 0)) return undefined;
			return session.current.pendingComment ?? session.current;
		}
		// The comments of an open sent batch that its card shows: the chosen one, or all that are open.
		function activeComments() {
			const thread = session.current;
			if (!session.visible || !thread?.comments) return null;
			const selectedOrdinal = selectionByThread.get(thread);
			return thread.comments.filter(
				(_, i) => (selectedOrdinal === undefined || i + 1 === selectedOrdinal) && !closed(thread, i + 1),
			);
		}
		// Where marks overlap, each click opens the one after the open card, so every card stays
		// reachable; the open card's own mark alone opens nothing.
		function pick<M extends ReaderAskMark>(hits: M[]) {
			const open = hits.findIndex(isOpen);
			if (open >= 0 && hits.length === 1) return null;
			return hits[(open + 1) % hits.length] ?? null;
		}
		function inspect(row: ReaderReviewComment) {
			activity.showPopover();
			collection = "open";
			inspected = row;
			drawActivity();
		}
		function action(label: string, run: () => void, name?: string) {
			const b = button(label, "", run, { className: "link agent" });
			if (name) b.dataset.action = name;
			return b;
		}
		function tagged<T extends HTMLElement>(node: T, name: string) {
			node.dataset.action = name;
			return node;
		}
		function latestState(thread: ReaderThread) {
			const msg = activeMessage(thread);
			return msg ? api.uiLogic.promptLabel(msg.state) : "New question";
		}
		function restoredRows() {
			const local = new Set(session.threads.map((t) => t.threadId.toLowerCase()));
			return [...saved.rows.values()].filter((row) => !local.has(row.threadId.toLowerCase()));
		}
		function restoredMarks(): ReaderAskMark[] {
			return restoredRows().map((row) => ({ kind: "asked", owner: row, open: () => inspect(row) }));
		}
		function entryButton(title: string, detail: string, open: () => void, data?: Record<string, string>) {
			const b = button("", "spark", open, { className: "thread" });
			for (const [name, value] of Object.entries(data ?? {})) b.setAttribute(name, value);
			b.append(el("span", { class: "tx" }, el("b", {}, title), el("span", {}, detail)));
			return b;
		}
		function inspectButton(item: ReaderReviewComment | Parked) {
			return () => {
				inspected = item;
				drawActivity();
			};
		}
		function detailHead(text: string, quote?: string) {
			activity.replaceChildren(
				action("Back to comments", () => {
					inspected = null;
					drawActivity();
				}),
				el("p", { class: "sec" }, text),
			);
			if (quote) activity.append(el("blockquote", {}, quote));
		}
		function drawSavedInspection(row: ReaderReviewComment) {
			const open = row.commentState === "open";
			detailHead(
				[open ? "Open" : "Closed", row.kind, revisionLabel(row.madeOnRevision)].filter(Boolean).join(" · "),
				row.quote,
			);
			const toggle = action(
				open ? "Close comment" : "Reopen comment",
				() => void saved.set(row, open ? "closed" : "open"),
			);
			toggle.disabled = saved.readState !== "ready";
			activity.append(
				el("p", { class: "review-text" }, row.text),
				el("p", { class: "sec" }, "Read the reply in the original conversation."),
				toggle,
			);
		}
		function drawInspection(item: ReaderReviewComment | Parked) {
			if ("commentId" in item) {
				const row = saved.rows.get(item.commentId);
				if (!row) return false;
				drawSavedInspection(row);
			} else {
				if (!parkedItems().includes(item)) return false;
				detailHead(
					["Closed draft", revisionLabel(item.comment?.authoredRevision ?? item.authoredRevision)]
						.filter(Boolean)
						.join(" · "),
					item.comment?.quote,
				);
				activity.append(
					el("p", { class: "review-text" }, item.text),
					action("Reopen comment", () => unpark(item), "unpark"),
				);
			}
			return true;
		}
		type ActivityEntry = {
			state: ReaderCommentState;
			title: string;
			detail: string;
			open: () => void;
			/** Attributes that name the entry's comment. */
			data?: Record<string, string>;
		};
		function liveEntry(thread: ReaderThread, ordinal: number, title: string): ActivityEntry {
			return {
				state: closed(thread, ordinal) ? "closed" : "open",
				title,
				detail: [
					latestState(thread),
					revisionLabel(savedRow(thread, ordinal)?.madeOnRevision ?? itemRevision(thread, ordinal)),
				]
					.filter(Boolean)
					.join(" · "),
				open: () => {
					activity.hidePopover();
					openThread(thread, true, ordinal);
				},
				data: commentData(savedRow(thread, ordinal)),
			};
		}
		function commentData(row?: ReaderReviewComment): Record<string, string> | undefined {
			return row ? { "data-comment-id": row.commentId } : undefined;
		}
		function threadEntries(thread: ReaderThread) {
			if (!thread.comments) return [liveEntry(thread, 0, thread.messages[0]?.text ?? (thread.draft || "New question"))];
			const entries = thread.comments.map((item, i) => liveEntry(thread, i + 1, `${i + 1}. ${item.text}`));
			if (thread.overall) entries.unshift(liveEntry(thread, 0, `Overall: ${thread.overall}`));
			return entries;
		}
		function activityEntries(): ActivityEntry[] {
			const entries = session.threads.flatMap(threadEntries);
			for (const row of restoredRows())
				entries.push({
					state: row.commentState,
					title: row.text,
					detail: revisionLabel(row.madeOnRevision) || row.kind,
					open: inspectButton(row),
					data: commentData(row),
				});
			for (const [index, item] of parkedItems().entries())
				entries.push({
					state: "closed",
					title: item.text,
					detail: item.comment ? "Pending comment" : "Pending overall",
					open: inspectButton(item),
					data: { "data-parked-index": String(index) },
				});
			return entries;
		}
		function drawFilters(entries: ActivityEntry[]) {
			const nClosed = entries.filter((e) => e.state === "closed").length;
			if (!nClosed) collection = "open";
			if (nClosed)
				activity.append(
					el(
						"div",
						{ class: "review-filters" },
						...(["open", "closed"] as const).map((state) => {
							const b = action(state === "open" ? "Open" : `Closed (${nClosed})`, () => {
								collection = state;
								drawActivity();
							});
							b.dataset.filter = state;
							b.setAttribute("aria-pressed", String(collection === state));
							return b;
						}),
					),
				);
		}
		function drawActivity() {
			if (inspected && drawInspection(inspected)) return;
			activity.replaceChildren(...surface.activityItems(), el("div", { class: "sep" }));
			const entries = activityEntries();
			drawFilters(entries);
			if (collection === "open" && hasPendingBatch())
				activity.append(
					button(
						`Pending batch · ${batchLabel()}`,
						"ask",
						() => {
							activity.hidePopover();
							openBatchList();
						},
						{ className: "item" },
					),
				);
			else if (!entries.length) activity.append(el("div", { class: "sec" }, words.emptyActivity));
			for (const entry of entries.filter((e) => e.state === collection))
				activity.append(entryButton(entry.title, entry.detail, entry.open, entry.data));
		}
		function composerActions(thread: ReaderThread, followUp: boolean) {
			const send = () => {
				if (thread === session.current) void sendMessage();
			};
			if (followUp) return { primary: "Send", run: send, hint: `${primaryKey} send` };
			if (thread.pendingComment)
				return {
					primary: "Done",
					run: () => ask.close(),
					secondary: `Send all ${session.comments.length}`,
					runSecondary: () => void sendBatch(),
					hint: `${primaryKey} done · ${secondaryKey} send`,
				};
			const add = () => addComment(thread);
			// A card opened to comment adds first, as a card does while a batch is pending.
			if (!session.comments.length && !thread.comment)
				return {
					primary: "Send",
					run: send,
					secondary: "Add to batch",
					runSecondary: add,
					hint: `${primaryKey} send · ${secondaryKey} add`,
				};
			return {
				primary: "Add to batch",
				run: add,
				secondary: session.comments.length ? `Send all ${session.comments.length + 1}` : "Add and send",
				runSecondary: () => {
					if (add()) void sendBatch();
				},
				hint: `${primaryKey} add · ${secondaryKey} send`,
			};
		}
		function composerField(thread: ReaderThread, followUp: boolean) {
			const field = el("textarea", {
				"aria-label": followUp ? "Follow-up message" : "Message to the agent",
				placeholder: followUp
					? "Follow up in this conversation"
					: surface.anchored(thread)
						? words.anchoredPlaceholder
						: words.wholePlaceholder,
				rows: "2",
			});
			field.value = thread.pendingComment?.text ?? thread.draft;
			return field;
		}
		function composer(thread: ReaderThread, followUp: boolean) {
			const field = composerField(thread, followUp),
				comment = thread.pendingComment;
			const { primary: label, run, secondary: alternative, runSecondary, hint } = composerActions(thread, followUp);
			const primary =
				label === "Send"
					? button(label, "send", run, { iconOnly: true, key: "cmd+return", className: "ask-primary send" })
					: button(label, "", run, { className: "ask-primary batch-primary" });
			tagged(primary, actionName(label));
			const secondary =
				alternative && runSecondary
					? tagged(
							button(alternative, "", runSecondary, { className: "ask-secondary batch-secondary" }),
							actionName(alternative),
						)
					: null;
			const remove = comment
				? tagged(
						button("Remove", "", () => removeComment(comment), { className: "batch-secondary batch-remove" }),
						"remove",
					)
				: null;
			// A send that waits for an earlier message stays enabled, so a click explains the wait.
			function updateButtons() {
				primary.disabled = !comment && !field.value.trim();
				if (secondary) secondary.disabled = !field.value.trim();
			}
			updateButtons();
			field.addEventListener("input", () => {
				if (comment) {
					comment.text = field.value;
					pendingChanged(session);
				} else {
					if (!hasText(thread.draft) && hasText(field.value)) thread.draftRevision = revision();
					thread.draft = field.value;
				}
				if (refusal?.thread === thread) clearRefusal();
				updateButtons();
			});
			field.addEventListener("keydown", (event) => {
				if (event.key !== "Enter" || !event.metaKey || event.altKey || event.ctrlKey || event.isComposing) return;
				event.preventDefault();
				event.stopPropagation();
				if (event.shiftKey) pressKey(thread, field, secondary, alternative);
				else pressKey(thread, field, primary, label);
			});
			return el(
				"div",
				{ class: `composer${followUp ? " follow-up" : ""}` },
				field,
				el("div", { class: "foot" }, remove, el("span", { class: "hint" }, hint), secondary, primary),
			);
		}
		function actionName(label: string) {
			if (label.startsWith("Send all") || label === "Add and send") return "send-all";
			return ({ Send: "send", Done: "done", "Add to batch": "add" } as Record<string, string>)[label] ?? "";
		}
		// A shortcut for a button that is not available yet says why instead of doing nothing.
		function pressKey(
			thread: ReaderThread,
			field: HTMLTextAreaElement,
			target: HTMLButtonElement | null,
			name?: string,
		) {
			if (!target) return;
			if (target.disabled) refuse(textProblem(field.value, name === "Add to batch"), thread);
			else target.click();
		}
		function threadTitle(thread: ReaderThread) {
			if (thread.comments) return `Batch of ${commentCount(thread.comments.length)}`;
			if (thread.pendingComment) return "Edit batch comment";
			return surface.anchored(thread) ? words.anchoredTitle : words.wholeTitle;
		}
		function discussionSize() {
			const expanded = card.hasAttribute("data-expanded");
			const control = button(
				expanded ? words.back : "Expand discussion",
				expanded ? "back" : "expand",
				() => {
					card.toggleAttribute("data-expanded", !expanded);
					const next = discussionSize();
					control.replaceWith(next);
					position();
					next.focus({ preventScroll: true });
				},
				{ className: "link" },
			);
			control.setAttribute("aria-expanded", String(expanded));
			control.dataset.action = "expand";
			return control;
		}
		function drawHead(thread: ReaderThread) {
			return el(
				"div",
				{ class: "ask-head" },
				el("span", { class: "kind" }, icon("spark")),
				el("span", { class: "who" }, threadTitle(thread)),
				thread.messages.length ? discussionSize() : null,
				tagged(
					button("Dismiss card", "x", () => ask.close(), { iconOnly: true, key: "esc" }),
					"dismiss",
				),
			);
		}
		function commentCount(count: number) {
			return `${count} ${count === 1 ? "comment" : "comments"}`;
		}
		function commentNumber(index: number) {
			return el("span", { class: "batch-number" }, String(index + 1));
		}
		function commentPreview(comment: ReaderComment) {
			return el(
				"span",
				{ class: "batch-preview" },
				el("span", { class: "batch-quote" }, surface.preview(comment)),
				el("span", { class: "batch-text" }, comment.text),
			);
		}
		// The overall comment field stays in place while the list redraws, so a redraw never takes
		// its focus or caret.
		const overallField = el("textarea", {
			class: "batch-overall-field",
			placeholder: "Direction or a perspective for every comment (optional)",
			rows: "2",
		});
		const listBody = el("ol", { class: "batch-list-body", role: "list" }),
			listFoot = el("div", { class: "batch-list-foot" }),
			listRefusal = el("p", { class: "send-failure ask-refused", role: "alert" });
		listRefusal.hidden = true;
		const parkOverall = action("Close overall comment", () => park());
		batchList.replaceChildren(
			el("h2", {}, "Pending batch"),
			el("label", { class: "batch-overall" }, el("span", {}, "Overall comment"), overallField),
			parkOverall,
			listBody,
			listRefusal,
			listFoot,
		);
		overallField.addEventListener("input", () => {
			listRefusal.hidden = true;
			// Input that arrives while the list is closed, such as a late paste after a document
			// switch, belongs to no visible batch.
			if (!batchList.matches(":popover-open")) {
				overallField.value = session.overall;
				return;
			}
			setOverall(overallField.value);
			pendingChanged(session);
			parkOverall.hidden = !hasText(overallField.value);
			refreshTray();
		});
		// Text returned ahead of the text being typed keeps the caret on the same characters.
		function syncOverallField() {
			if (surface.compositionTarget() === overallField) return;
			const text = session.overall,
				before = overallField.value;
			if (before === text) return;
			const { selectionStart: start, selectionEnd: end } = overallField,
				kept = document.activeElement === overallField && text.endsWith(before);
			overallField.value = text;
			if (kept) overallField.setSelectionRange(start + text.length - before.length, end + text.length - before.length);
		}
		overallField.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && event.metaKey && !event.altKey && !event.ctrlKey && !event.isComposing) {
				event.preventDefault();
				event.stopPropagation();
				void sendBatch();
			}
		});
		function drawBatchList() {
			syncOverallField();
			parkOverall.hidden = !hasText(session.overall);
			listBody.replaceChildren();
			for (const [index, comment] of session.comments.entries()) {
				const open = button(
					"",
					"",
					() => {
						batchList.hidePopover();
						const moving = surface.reveal(comment);
						if (moving) void moving.then(() => editComment(comment));
						else editComment(comment);
					},
					{ className: "batch-row-open batch-entry" },
				);
				open.setAttribute("aria-label", `Edit comment ${index + 1}: ${comment.text}`);
				open.dataset.batchIndex = String(index);
				open.replaceChildren(commentNumber(index), commentPreview(comment));
				listBody.append(
					el(
						"li",
						{},
						open,
						action("Close", () => park(comment), "park"),
						button(`Remove comment ${index + 1}`, "x", () => removeComment(comment), {
							iconOnly: true,
							className: "btn-i batch-row-remove",
						}),
					),
				);
			}
			listFoot.replaceChildren(
				tagged(button("Remove all", "", removeAll, { className: "batch-secondary" }), "remove-all"),
				...(session.comments.length ? sendControls() : [el("span", { class: "hint" }, words.batchHint)]),
			);
		}
		// Send in the list, and the reason it waits when the surface cannot send now.
		function sendControls() {
			const send = tagged(
				button(`Send ${commentCount(session.comments.length)}`, "", () => void sendBatch(), {
					className: "batch-primary",
				}),
				"send",
			);
			const blocked = surface.blocked?.();
			if (!blocked) return [send];
			send.disabled = true;
			send.title = blocked;
			return [el("span", { class: "hint send-reason" }, blocked), send];
		}
		function openBatchList() {
			if (!session.comments.length && !hasText(session.overall)) return;
			batchList.togglePopover();
		}
		function editComment(comment: ReaderComment) {
			openThread({ threadId: "", quote: comment.quote, pendingComment: comment, draft: "", messages: [] });
		}
		const trayOpen = button("", "ask", openBatchList, { className: "batch-tray-open" });
		const trayCount = el("span");
		trayOpen.lastElementChild?.replaceWith(trayCount);
		trayOpen.id = "ask-batch-open";
		trayOpen.setAttribute("aria-controls", batchList.id);
		trayOpen.setAttribute("aria-expanded", "false");
		const traySend = button("Send", "send", () => void sendBatch(), { className: "batch-primary" });
		traySend.id = "ask-batch-send";
		tray.append(trayOpen, traySend);
		function refreshTray() {
			tray.hidden = !session.comments.length && !hasText(session.overall);
			const blocked = surface.blocked?.();
			traySend.disabled = !session.comments.length || !!blocked;
			if (blocked !== undefined) traySend.title = blocked;
			const count = commentCount(session.comments.length);
			const described = hasText(session.overall) ? `${count} and an overall comment` : count;
			trayOpen.setAttribute("aria-label", `Pending batch: ${described}`);
			trayCount.textContent = batchLabel();
		}
		function refreshBatch() {
			if (!session.comments.length && !hasText(session.overall)) batchList.hidePopover();
			// The field follows the batch while the list is closed too, so a sent overall comment
			// never comes back as the start of the next one.
			syncOverallField();
			refreshTray();
			if (batchList.matches(":popover-open")) drawBatchList();
		}
		function discardEmptyComment() {
			const comment = session.current?.pendingComment;
			if (comment && !comment.text.trim()) {
				const index = session.comments.indexOf(comment);
				if (index >= 0) {
					session.comments.splice(index, 1);
					pendingChanged(session);
				}
			}
		}
		// A question card closed before anything was typed or sent leaves no entry in the Ask menu.
		function discardEmptyQuestion() {
			const thread = session.current;
			if (
				!thread ||
				closed(thread, 0) ||
				thread.pendingComment ||
				thread.comments ||
				thread.messages.length ||
				thread.draft.trim()
			)
				return;
			const index = session.threads.indexOf(thread);
			if (index >= 0) session.threads.splice(index, 1);
			session.current = null;
		}
		function removeComment(comment: ReaderComment) {
			const index = session.comments.indexOf(comment);
			if (index < 0) return;
			session.comments.splice(index, 1);
			pendingChanged(session);
			if (session.current?.pendingComment === comment) {
				session.current = null;
				session.visible = false;
			}
			ask.refresh();
			if (batchList.matches(":popover-open")) {
				const rows = batchList.querySelectorAll<HTMLButtonElement>(".batch-row-open");
				rows[Math.min(index, rows.length - 1)]?.focus({ preventScroll: true });
			}
		}
		function removeAll() {
			if (surface.compositionTarget() || !currentVersion()) return;
			const owner = session,
				presentation = surface.presentation();
			void prepareBatch(
				owner,
				() => surface.presentation() === presentation,
				() => removedBatch(owner),
				() => {
					if (owner === session && !warnings.has(owner))
						ctx.toast("The batch did not change. Check the pending comments before you try again.");
				},
			);
		}
		async function prepareBatch(
			owner: ReaderAskDocument,
			current: () => boolean,
			commit: () => void,
			refused: () => void,
		) {
			const stillCurrent = () => !disposed && session === owner && !surface.compositionTarget() && current();
			const completed = await recovering.prepare(owner, sessions.snapshot(owner, true), stillCurrent, commit);
			if (completed || disposed) return;
			if (owner === session && warnings.has(owner)) showRecoveryWarning(owner);
			refused();
		}
		function removedBatch(owner: ReaderAskDocument) {
			const removed = owner.comments.splice(0),
				overall = owner.overall,
				authoredRevision = owner.overallRevision,
				atRemoval = version();
			let restored = false;
			setOverall("", owner);
			if (owner.current?.pendingComment) {
				owner.current = null;
				owner.visible = false;
			}
			ask.refresh();
			const also = hasText(overall) ? " and the overall comment" : "";
			ctx.toast(`Removed ${commentCount(removed.length)}${also}.`, {
				label: "Undo",
				run: () => {
					if (restored || disposed) return;
					restored = true;
					undoRemove(owner, removed, overall, authoredRevision, atRemoval);
				},
			});
		}
		function sameVersion(owner: ReaderAskDocument, base: ReaderAskDeliveryVersion) {
			const current = owner === session ? currentVersion() : undefined;
			return (
				current?.documentKey === base.documentKey &&
				current.presentation === base.presentation &&
				current.generation === base.generation
			);
		}
		function undoRemove(
			owner: ReaderAskDocument,
			items: ReaderComment[],
			overall: string,
			authoredRevision: number | undefined,
			base: ReaderAskDeliveryVersion,
		) {
			const same = sameVersion(owner, base),
				returned = items.splice(0);
			owner.comments.unshift(...returned);
			restoreOverall(overall, authoredRevision, owner);
			surface.restored(owner, returned, same);
			pendingChanged(owner);
			if (owner === session) ask.refresh();
		}
		// Every refused send says why: in the open card when it belongs to that card, otherwise in a
		// notice. The text the person wrote stays where it was.
		function refuse(text: string, thread = session.visible ? session.current : null): false {
			if (disposed) return false;
			// The open batch list lies above the card, so a refusal from it shows in the list.
			if (batchList.matches(":popover-open")) {
				listRefusal.textContent = text;
				listRefusal.hidden = false;
				return false;
			}
			if (thread && thread === session.current && session.visible) {
				refusal = { thread, text };
				ctx.removeNotice("ask-refused");
				draw();
			} else ctx.notice(text, "warn", [], "ask-refused");
			return false;
		}
		function clearRefusal() {
			refusal = null;
			card.querySelector(".ask-refused")?.remove();
		}
		function quoteProblem(quote?: string) {
			return quote && utf8.encode(quote).length > 8192 ? words.quoteTooLong : "";
		}
		function textProblem(text: string, adding = false) {
			if (utf8.encode(text).length > 64 * 1024) return "Shorten the comment before sending it. Your text is kept.";
			if (hasText(text)) return "";
			return adding ? "Write a comment before you add it to the batch." : "Write a message before you send it.";
		}
		function addComment(thread: ReaderThread) {
			if (thread !== session.current || !session.threads.includes(thread)) return refuse(words.commentGone);
			const problem =
				textProblem(thread.draft, true) ||
				quoteProblem(thread.quote) ||
				(session.comments.length >= batchLimit ? "The batch is full. Send it before adding another comment." : "");
			if (problem) return refuse(problem, thread);
			session.comments.push({
				text: thread.draft,
				...surface.anchorOf(thread),
				authoredRevision: thread.authoredRevision ?? thread.draftRevision,
			});
			pendingChanged(session);
			session.threads.splice(session.threads.indexOf(thread), 1);
			ctx.clearSelection?.();
			ask.close();
			session.current = null;
			return true;
		}
		function followUpDraft(thread: ReaderThread): ReaderThread | null {
			return thread.draft
				? { threadId: "", draft: thread.draft, draftRevision: thread.draftRevision, messages: [] }
				: null;
		}
		function restoreFollowUp(owner: ReaderAskDocument, thread: ReaderThread) {
			const next = followUpDraft(thread);
			if (next) owner.threads.unshift(next);
			if (owner.heldThread === thread) owner.heldThread = null;
			if (owner.current === thread) {
				owner.current = next;
				owner.visible &&= !!next;
			}
			return next;
		}
		function restoreBatch(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage) {
			const index = owner.threads.indexOf(thread);
			if (index < 0 || !thread.comments) return;
			owner.threads.splice(index, 1);
			owner.comments.unshift(...thread.comments);
			restoreOverall(thread.overall, message.authoredRevision, owner);
			const next = restoreFollowUp(owner, thread);
			sessions.forget(message);
			pendingChanged(owner);
			const detail = message.detail ?? "The conversation did not accept it.";
			if (owner === session)
				ctx.notice(
					`Batch not sent. ${detail} Your comments are kept.${next ? " Your follow-up is a separate draft." : ""}`,
					"warn",
				);
		}
		const sendingBatches = new Set<ReaderAskDocument>(),
			preparingBatches = new Set<ReaderAskDocument>();
		const retryBatch = new WeakMap<ReaderAskMessage, () => Promise<void>>();
		function batchProblem() {
			if (session.current?.pendingComment && !session.current.pendingComment.text.trim()) ask.close();
			if (!session.comments.length)
				return hasText(session.overall) ? words.batchNeedsAnchor : "The batch has no comments to send.";
			if (sendingBatches.has(session) || preparingBatches.has(session))
				return "Wait for the current batch to reach the conversation before sending another.";
			return batchSizeProblem();
		}
		function batchSizeProblem() {
			if (session.comments.length > batchLimit) return "Remove comments until the batch fits, then send it.";
			if (utf8.encode(session.overall).length > 64 * 1024)
				return "Shorten the overall comment before sending the batch.";
			const long = session.comments.findIndex(({ text }) => utf8.encode(text).length > 64 * 1024);
			if (long >= 0) return `Shorten comment ${long + 1} before sending the batch.`;
			return surface.batchProblem?.(session) ?? "";
		}
		async function sendBatch() {
			if (!currentVersion()) return refuse(words.notShown);
			const problem = batchProblem();
			if (problem) return refuse(problem);
			if (!releaseHold()) return;
			const owner = session,
				base = version(),
				thread = batchThread(owner),
				message = thread.messages[0];
			const packet = sessions.packet(thread, message, base);
			if (utf8.encode(JSON.stringify(packet)).length > 256 * 1024 - 128)
				return refuse("The batch is too long. Shorten or remove comments before sending it.");
			preparingBatches.add(owner);
			try {
				await prepareBatch(
					owner,
					() => sameVersion(owner, base),
					() => submitBatch(owner, thread, message),
					() => batchNotSent(owner),
				);
			} finally {
				preparingBatches.delete(owner);
			}
		}
		function batchNotSent(owner: ReaderAskDocument) {
			if (owner !== session) ctx.notice(words.ownerChanged, "warn");
			else if (warnings.has(owner))
				refuse(
					"The batch was not sent because the reader could not confirm its saved copy. Your comments are kept. Check the saved batch, then send again.",
				);
			else refuse(words.changedWhilePreparing);
		}
		function batchThread(owner: ReaderAskDocument): ReaderThread {
			const id = crypto.randomUUID();
			const message: ReaderAskMessage = {
				requestId: id,
				text: `Batch of ${commentCount(owner.comments.length)}`,
				state: "sending",
				authoredRevision: owner.overallRevision,
			};
			return {
				threadId: id,
				comments: [...owner.comments],
				overall: hasText(owner.overall) ? owner.overall : undefined,
				draft: "",
				messages: [message],
			};
		}
		function submitBatch(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage) {
			owner.comments.length = 0;
			setOverall("", owner);
			owner.threads.unshift(thread);
			sessions.register(owner, thread, message);
			const attempt = () => {
				const job = deliverBatch(owner, thread, message);
				receiptJobs.add(job);
				return job.finally(() => receiptJobs.delete(job));
			};
			retryBatch.set(message, attempt);
			openThread(thread, false);
			void attempt();
		}
		// A batch that never left the page returns its comments; a retry that cannot start says why.
		function batchUnsent(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage, detail: string) {
			if (message.state !== "sending") {
				refuse(detail, thread);
				return;
			}
			message.state = "failed";
			message.detail = detail;
			retryBatch.delete(message);
			restoreBatch(owner, thread, message);
			if (owner === session) ask.refresh();
		}
		async function deliverBatch(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage) {
			if (disposed) return;
			const unsent = (detail: string) => batchUnsent(owner, thread, message, detail);
			if (owner !== session) return unsent(words.ownerChangedBefore);
			if (sendingBatches.has(owner)) return unsent("The batch is already on its way to the conversation.");
			sendingBatches.add(owner);
			let outcome: ReaderAskSubmission;
			try {
				outcome = await sendAttempt(owner, thread, message);
			} finally {
				sendingBatches.delete(owner);
			}
			if (outcome !== "attempted") unsent(submissionProblem(outcome, message));
			else batchReceipt(owner, thread, message);
		}
		function batchReceipt(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage) {
			if (!(message.state === "unknown" && message.retryable)) retryBatch.delete(message);
			if (message.state === "failed") restoreBatch(owner, thread, message);
			if (owner === session) ask.refresh();
		}
		function drawStatus(message: ReaderAskMessage, changeCount: number) {
			const glyph =
				({ failed: "info", unanswered: "info", answered: "check" } as Record<string, string>)[message.state] ?? "spark";
			let label = api.uiLogic.promptLabel(message.state);
			if (changeCount) label = `Changed ${changeCount} ${changeCount === 1 ? "passage" : "passages"}`;
			return el(
				"div",
				{ class: `ask-status${message.state === "failed" ? " fail" : ""}`, role: "status" },
				icon(glyph),
				el("span", {}, label),
			);
		}
		function sentComments(thread: ReaderThread) {
			return el(
				"ol",
				{ class: "batch-sent", role: "list" },
				...(thread.comments ?? []).flatMap((item, index) => {
					const ordinal = index + 1;
					if (closed(thread, ordinal) && selectionByThread.get(thread) !== ordinal) return [];
					return [
						el(
							"li",
							{ class: "batch-entry", "data-comment-ordinal": String(ordinal) },
							commentNumber(index),
							commentPreview(item),
							stateControl(thread, ordinal),
						),
					];
				}),
			);
		}
		// A sent batch shows its overall comment above the numbered comments, in the order the agent reads them.
		function sentBatch(thread: ReaderThread) {
			const list = sentComments(thread);
			if (!thread.overall || (closed(thread, 0) && selectionByThread.get(thread) !== 0))
				return el("div", { class: "batch-request" }, list);
			return el(
				"div",
				{ class: "batch-request" },
				el(
					"div",
					{ class: "ask-question batch-overall-sent", "data-comment-ordinal": "0" },
					el("span", { class: "from" }, "Overall comment", stateControl(thread, 0)),
					thread.overall,
				),
				list,
			);
		}
		// An answer is Markdown. Native renders it with the document's renderer, as text that belongs
		// to no file; the plain text shows until the rendering arrives and stays if it fails. Renderings
		// are kept by text, so a card that redraws shows them at once.
		const renderedAnswers = new Map<string, string>(),
			renderingAnswers = new Set<string>(),
			answerText = new WeakMap<HTMLElement, string>();
		const blockParents = new Set(["DIV", "UL", "OL", "BLOCKQUOTE", "FIGURE", "TABLE", "THEAD", "TBODY", "TR"]);
		function fillAnswer(body: HTMLElement, html: string) {
			api.setRenderedHTML(body, html.trim());
			// Line breaks between the renderer's block elements are layout, not answer text.
			const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
			const breaks: Text[] = [];
			for (let node = walker.nextNode(); node; node = walker.nextNode())
				if (!node.nodeValue?.trim() && blockParents.has(node.parentElement?.tagName ?? "")) breaks.push(node as Text);
			for (const node of breaks) node.remove();
			for (const node of body.querySelectorAll("[id]")) node.removeAttribute("id");
			api.highlightCode?.(body);
			body.classList.remove("plain");
		}
		function rememberAnswer(text: string, html: string) {
			renderedAnswers.set(text, html);
			if (renderedAnswers.size > 40) renderedAnswers.delete(renderedAnswers.keys().next().value as string);
		}
		function showRenderedAnswer(text: string, html: string) {
			rememberAnswer(text, html);
			const log = card.querySelector<HTMLElement>(".ask-messages");
			if (!log) return;
			const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
			const bodies = [...log.querySelectorAll<HTMLElement>('[data-role="ask-answer"].plain')].filter(
				(body) => answerText.get(body) === text,
			);
			for (const body of bodies) fillAnswer(body, html);
			if (atEnd || bodies.some((body) => body.parentElement === log.lastElementChild)) showNewest(log);
		}
		async function renderAnswer(text: string) {
			renderingAnswers.add(text);
			try {
				const reply = (await host.request("query", { kind: "markdown", text })) as { html?: unknown } | undefined;
				if (typeof reply?.html === "string") showRenderedAnswer(text, reply.html);
			} catch {
				// The plain text stays.
			} finally {
				renderingAnswers.delete(text);
			}
		}
		function answerBody(text: string) {
			const body = el("div", { class: "reply-md plain", "data-role": "ask-answer" });
			answerText.set(body, text);
			const html = renderedAnswers.get(text);
			if (html !== undefined) fillAnswer(body, html);
			else {
				body.textContent = text;
				if (!renderingAnswers.has(text)) void renderAnswer(text);
			}
			body.addEventListener("click", (event) => {
				const link = (event.target as Element).closest("a[href]");
				if (!link) return;
				event.preventDefault();
				const href = link.getAttribute("href") ?? "";
				if (!href.startsWith("#")) void ctx.hostCommand("openLink", { href });
			});
			return body;
		}

		function promptAnswer(message: ReaderAskMessage) {
			if (!message.detail) return null;
			if (message.state === "answered")
				return el("div", { class: "reply" }, el("div", { class: "from" }, "Agent"), answerBody(message.detail));
			if (message.state === "unanswered") return el("p", { class: "send-failure" }, message.detail);
			return null;
		}
		function drawMessages(thread: ReaderThread) {
			const log = el("div", { class: "ask-messages" });
			for (const [index, m] of thread.messages.entries()) {
				const question =
					index === 0 && thread.comments
						? sentBatch(thread)
						: el("div", { class: "ask-question" }, el("span", { class: "from" }, "You"), m.text);
				const answer = promptAnswer(m);
				log.append(question);
				if (answer) log.append(answer);
			}
			return log;
		}
		function deliveryMessage(body: HTMLElement, message: ReaderAskMessage) {
			const batch = retryBatch.get(message);
			if (message.state === "failed" && !batch)
				body.append(
					el(
						"p",
						{ class: "send-failure" },
						`Not sent: ${message.detail || "the conversation did not accept the message."} Your text is kept.`,
					),
					action("Retry", () => void sendMessage(message), "retry"),
				);
			if (message.state !== "unknown") return;
			body.append(
				el(
					"p",
					{ class: "send-failure" },
					message.retryable
						? "Delivery is not confirmed. Retry checks the same request."
						: "Delivery is not confirmed. Your text is kept. The reader will not send it twice.",
				),
			);
			if (message.retryable) body.append(action("Retry", () => void (batch ? batch() : sendMessage(message)), "retry"));
		}
		function drawConversation(body: HTMLElement, thread: ReaderThread) {
			const message = activeMessage(thread);
			if (!message) return;
			const changes = surface.changes?.(thread);
			body.append(drawStatus(message, changes?.count ?? 0), drawMessages(thread));
			if (changes?.actions) body.append(changes.actions);
			deliveryMessage(body, message);
		}
		function focusedComposer() {
			const field = document.activeElement;
			if (!(field instanceof HTMLTextAreaElement) || !card.contains(field)) return null;
			return { start: field.selectionStart, end: field.selectionEnd };
		}
		// A new message, state or answer brings the end of the conversation into view.
		let shownLatest = "";
		function revealLatest(thread: ReaderThread) {
			const message = activeMessage(thread);
			const latest = `${thread.threadId}:${thread.messages.length}:${message?.state}:${message?.detail?.length ?? 0}`;
			if (latest === shownLatest) return;
			shownLatest = latest;
			const messages = card.querySelector<HTMLElement>(".ask-messages");
			if (messages) showNewest(messages);
		}
		// The newest exchange ends the list. An answer taller than the list shows from its start, so it
		// reads from the top.
		function showNewest(log: HTMLElement) {
			log.scrollTop = log.scrollHeight;
			const last = log.lastElementChild;
			if (!(last instanceof HTMLElement) || !last.classList.contains("reply") || last.offsetHeight <= log.clientHeight)
				return;
			log.scrollTop += last.getBoundingClientRect().top - log.getBoundingClientRect().top;
		}
		function drawQuote(body: HTMLElement, thread: ReaderThread) {
			if (!thread.comments) body.append(surface.quote(thread));
		}
		function drawCardBody(thread: ReaderThread) {
			const body = el("div", { class: "ask-body" });
			drawQuote(body, thread);
			drawConversation(body, thread);
			if (!thread.comments)
				body.append(
					thread.pendingComment
						? action("Close pending comment", () => park(thread.pendingComment), "park")
						: el("div", { class: "single-comment-state" }, stateControl(thread, 0)),
				);
			if (!thread.messages.length && closed(thread, 0)) body.append(el("p", { class: "review-text" }, thread.draft));
			if (refusal?.thread === thread)
				body.append(el("p", { class: "send-failure ask-refused", role: "alert" }, refusal.text));
			return body;
		}
		function cardIsComposing() {
			const target = surface.compositionTarget();
			return target instanceof Node && card.contains(target);
		}
		function renderCard(thread: ReaderThread) {
			const message = activeMessage(thread);
			if (!message) card.removeAttribute("data-expanded");
			const body = drawCardBody(thread);
			card.dataset.state = message?.state ?? "draft";
			card.setAttribute("data-open", "");
			card.replaceChildren(drawHead(thread), body);
			if (message || !closed(thread, 0)) card.append(composer(thread, !!message));
			position();
			revealLatest(thread);
			if (refusal?.thread === thread) body.scrollTop = body.scrollHeight;
		}
		function draw() {
			if (!session.current || !session.visible) {
				card.removeAttribute("data-open");
				paintPassage();
				return;
			}
			if (cardIsComposing()) return;
			const focused = focusedComposer();
			renderCard(session.current);
			paintPassage();
			if (focused) {
				const field = card.querySelector("textarea");
				field?.focus({ preventScroll: true });
				field?.setSelectionRange(focused.start, focused.end);
			}
		}
		const currentVersion = () => surface.currentVersion();
		const delivery = api.createAskDelivery(
			sessions,
			currentVersion,
			async (packet) => (await host.request("prompt", packet)) as ReaderPromptReceipt,
		);
		function receivePrompt(value: unknown) {
			const result = delivery.update(value as ReaderPromptEvent);
			if (!result) return;
			const { owner, thread, message } = result;
			if (message.state === "failed" && thread.comments && thread.messages[0] === message) {
				retryBatch.delete(message);
				restoreBatch(owner, thread, message);
			}
			if (owner === session) ask.refresh();
		}
		function newMessage(thread: ReaderThread) {
			const authoredRevision =
				(!thread.messages.length ? thread.authoredRevision : undefined) ?? thread.draftRevision ?? revision();
			const message: ReaderAskMessage = {
				requestId: crypto.randomUUID(),
				text: thread.draft,
				state: "sending",
				authoredRevision,
			};
			if (!thread.threadId) thread.threadId = message.requestId;
			thread.messages.push(message);
			thread.draft = "";
			thread.draftRevision = undefined;
			sessions.register(session, thread, message);
			return message;
		}
		// The surface may hold input that must settle before a message leaves.
		function releaseHold(thread?: ReaderThread) {
			if (surface.release()) return true;
			return refuse(words.hold, thread);
		}
		const notShown = words.notShown;
		function sendProblem(thread: ReaderThread, retry?: ReaderAskMessage) {
			const last = activeMessage(thread);
			if (retry) return retry === last ? "" : "A newer message follows this one, so the reader does not retry it.";
			return (last && waitProblem(last)) || textProblem(thread.draft) || quoteProblem(thread.quote);
		}
		function waitProblem(last: ReaderAskMessage) {
			if (last.state === "sending")
				return "Your last message is still on its way. Send this one after it arrives. Your text is kept.";
			if (last.state !== "unknown") return "";
			return last.retryable
				? "The reader has not confirmed your last message. Retry it before you send another. Your text is kept."
				: "The reader has not confirmed your last message and will not send it twice. Send this one after the conversation answers. Your text is kept.";
		}
		function submissionProblem(outcome: ReaderAskSubmission, message: ReaderAskMessage) {
			if (outcome === "inFlight") return "The reader is already sending this message.";
			if (outcome === "stale") return notShown;
			if (outcome === "unregistered")
				return "This question is no longer in the Ask list, so the reader did not send it. Ask again.";
			return message.state === "unknown"
				? "The reader will not send this message twice while its delivery is not confirmed."
				: "This message already reached the conversation.";
		}
		// A message that never left the page goes back into the composer as it was.
		function takeBack(thread: ReaderThread, message: ReaderAskMessage) {
			const index = thread.messages.indexOf(message);
			if (index < 0 || message.state !== "sending") return;
			thread.messages.splice(index, 1);
			sessions.forget(message);
			if (!thread.messages.length && thread.threadId === message.requestId) thread.threadId = "";
			thread.draft = message.text + thread.draft;
			thread.draftRevision = message.authoredRevision;
		}
		function readyToSend(owner: ReaderAskDocument, thread: ReaderThread, retry?: ReaderAskMessage) {
			const problem = sendProblem(thread, retry);
			if (problem) return refuse(problem, thread);
			if (!releaseHold(thread)) return false;
			if (owner !== session || session.current !== thread)
				return refuse("Another card opened before your message was sent. Your text is kept in its own card.");
			return !!currentVersion() || refuse(notShown, thread);
		}
		async function sendMessage(retry?: ReaderAskMessage) {
			const owner = session,
				thread = owner.current;
			if (!thread) {
				refuse("Open the question again, then send it.");
				return;
			}
			if (!readyToSend(owner, thread, retry)) return;
			const message = retry ?? newMessage(thread);
			const outcome = await sendAttempt(owner, thread, message);
			if (outcome !== "attempted") stayedInPage(thread, message, outcome, !retry);
			if (thread === session.current) ask.refresh();
		}
		function stayedInPage(
			thread: ReaderThread,
			message: ReaderAskMessage,
			outcome: ReaderAskSubmission,
			created: boolean,
		) {
			if (created) takeBack(thread, message);
			refuse(submissionProblem(outcome, message), thread);
		}
		async function sendAttempt(owner: ReaderAskDocument, thread: ReaderThread, message: ReaderAskMessage) {
			if (refusal?.thread === thread) refusal = null;
			const pending = delivery.submit(owner, thread, message);
			if (owner === session) ask.refresh();
			return pending;
		}
		// A message that the surface sends in an open thread on the person's behalf.
		function post(thread: ReaderThread, text: string) {
			if (!releaseHold()) return;
			const message: ReaderAskMessage = {
				requestId: crypto.randomUUID(),
				text,
				state: "sending",
				authoredRevision: revision(),
			};
			thread.messages.push(message);
			sessions.register(session, thread, message);
			void sendAttempt(session, thread, message).then((outcome) => {
				if (outcome !== "attempted") {
					thread.messages.splice(thread.messages.indexOf(message), 1);
					sessions.forget(message);
					refuse(submissionProblem(outcome, message), thread);
				}
				if (thread === session.current) ask.refresh();
			});
		}
		const selectionByThread = new WeakMap<ReaderThread, number>();
		function openThread(thread: ReaderThread, focus = true, ordinal?: number) {
			card.removeAttribute("data-expanded");
			if (ordinal === undefined) selectionByThread.delete(thread);
			else selectionByThread.set(thread, ordinal);
			surface.opening?.();
			if (session.current !== thread) {
				discardEmptyComment();
				discardEmptyQuestion();
				refusal = null;
			}
			session.current = thread;
			session.visible = true;
			refreshBatch();
			draw();
			if (focus) card.querySelector("textarea")?.focus({ preventScroll: true });
			if (ordinal !== undefined && thread.comments) {
				const log = card.querySelector(".ask-messages"),
					item = card.querySelector(`[data-comment-ordinal="${ordinal}"]`);
				if (log && item) log.scrollTop += item.getBoundingClientRect().top - log.getBoundingClientRect().top;
			}
		}
		function hide() {
			if (session.current?.pendingComment) ask.close();
			discardEmptyQuestion();
			session.visible = false;
			draw();
		}
		function showOwner(owner: ReaderAskDocument) {
			syncOverallField();
			void recovering.open(owner).then(() => showRecoveryWarning(owner));
			void saved.refresh();
			ask.refresh();
		}
		function clearOwnerControls() {
			card.removeAttribute("data-expanded");
			inspected = null;
			collection = "open";
			ctx.removeNotice("batch-recovery");
		}
		function leaveOwner() {
			clearOwnerControls();
			batchList.hidePopover();
			activity.hidePopover();
			if (document.activeElement instanceof HTMLElement && card.contains(document.activeElement))
				document.activeElement.blur();
		}
		const ask: ReaderAskCore = {
			get session() {
				return session;
			},
			rows: () => saved.rows,
			enter(owner) {
				session = owner;
			},
			leave(carry) {
				if (carry) clearOwnerControls();
				else leaveOwner();
			},
			showOwner,
			changed: pendingChanged,
			hasPending: hasPendingPassages,
			waiting: pending,
			marks: () => [
				...session.comments.flatMap(commentMark),
				...session.threads.flatMap(askedMark),
				...restoredMarks(),
			],
			isOpen,
			pick,
			cardAnchor,
			activeComments,
			start(thread) {
				session.threads.unshift(thread);
				openThread(thread);
			},
			openThread,
			post,
			hide,
			reload() {
				void saved.refresh();
			},
			close() {
				if (surface.dismiss?.()) return true;
				if (!session.visible) return false;
				refusal = null;
				discardEmptyComment();
				discardEmptyQuestion();
				if (session.current?.pendingComment) session.current = null;
				session.visible = false;
				card.removeAttribute("data-open");
				refreshBatch();
				paintPassage();
				return true;
			},
			refresh() {
				refreshBatch();
				if (activity.matches(":popover-open")) drawActivity();
				draw();
				surface.refreshed?.();
			},
			dispose() {
				disposed = true;
				for (const fn of off) fn();
				saved.dispose();
			},
		};
		off.push(host.on("promptState", receivePrompt));
		// The final input event commits marked text before the postponed card redraw.
		let compositionFrame = 0;
		const finishCardInput = () => {
			cancelAnimationFrame(compositionFrame);
			compositionFrame = requestAnimationFrame(() => {
				surface.inputFinished?.();
				ask.refresh();
			});
		};
		card.addEventListener("compositionend", finishCardInput);
		batchList.addEventListener("compositionend", finishCardInput);
		off.push(() => {
			card.removeEventListener("compositionend", finishCardInput);
			batchList.removeEventListener("compositionend", finishCardInput);
			cancelAnimationFrame(compositionFrame);
		});
		off.push(host.on("reviewChanged", () => void saved.refresh()));
		const onBatchToggle = (event: ToggleEvent) => {
			const open = event.newState === "open";
			trayOpen.setAttribute("aria-expanded", String(open));
			listRefusal.hidden = true;
			if (open) drawBatchList();
		};
		batchList.addEventListener("beforetoggle", onBatchToggle);
		off.push(() => batchList.removeEventListener("beforetoggle", onBatchToggle));
		const onToggle = (event: ToggleEvent) => {
			if (event.newState === "open") {
				inspected = null;
				collection = "open";
				drawActivity();
			}
		};
		activity.addEventListener("beforetoggle", onToggle);
		off.push(() => activity.removeEventListener("beforetoggle", onToggle));
		return ask;
	};
})();
