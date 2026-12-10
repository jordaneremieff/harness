(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const { element: el, button, get } = api.uiDOM;

	// The standing of a stored document in the person's Library, on the document itself: the Keep
	// toggle in the bar, and the standing in words on the place line when it is not Inbox. A draft
	// or a local file has no standing and shows neither.
	api.createStandingUI = (ctx) => {
		const { controller, host } = ctx,
			off: (() => void)[] = [];
		let standing: LibraryStanding | null = null,
			busy = false;
		const keepButton = button("Keep", "keep", () => views.keep(), { iconOnly: true, key: "cmd+K" });
		keepButton.id = "b-keep";
		// The Keep toggle gives way with the other optional bar controls in a narrow pane; the title
		// menu and Command-K keep it.
		keepButton.classList.add("keep", "hide-narrow");
		const restore = button("Restore", "", () => views.trash(), { className: "restore" });
		restore.id = "b-restore";
		const words = el("span", { class: "place-standing", id: "place-standing", "data-role": "standing" });
		get(".bar").insertBefore(keepButton, get("#b-find"));
		const status = get('[data-role="status"]');
		status.before(words);

		const TIPS: Record<LibraryStanding, string> = { inbox: "Keep", kept: "Kept", trash: "Restore to keep" };
		function show(next: LibraryStanding | null) {
			standing = next;
			keepButton.hidden = next === null;
			keepButton.setAttribute("aria-pressed", String(next === "kept"));
			// A document in Trash is restored before it can be kept.
			keepButton.disabled = next === "trash";
			keepButton.dataset.tip = next ? TIPS[next] : "Keep";
			keepButton.setAttribute("aria-label", next === "kept" ? "Kept" : "Keep");
			const text = api.libraryModel.standingWords(next);
			words.hidden = !text;
			words.dataset.standing = next ?? "";
			words.replaceChildren(...(text ? [el("span", {}, text)] : []), ...(next === "trash" ? [restore] : []));
		}
		function fromPayload() {
			const value = controller.payload?.meta.standing;
			show(value === "inbox" || value === "kept" || value === "trash" ? value : null);
		}
		const done: Record<LibraryStandingAction, string> = {
			keep: "Kept",
			unkeep: "Back in Inbox",
			trash: "Moved to Trash",
			restore: "Restored",
		};
		type Reply =
			| { status: "ok"; results: { document: string; standing: LibraryStanding }[] }
			| { status: "error"; message: string };
		/** The new standing of the document from the reply, or null when the change did not happen. */
		function result(reply: Reply | undefined, id: string) {
			if (!reply) return null;
			if (reply.status === "error") {
				ctx.notice(reply.message, "warn");
				return null;
			}
			return reply.results.find((r) => r.document === id)?.standing ?? null;
		}
		async function set(action: LibraryStandingAction) {
			const meta = controller.payload?.meta,
				id = typeof meta?.documentId === "string" ? meta.documentId : "";
			if (busy || standing === null || !meta || !id) return;
			busy = true;
			try {
				const next = result(
					(await ctx.hostCommand("setStanding", { documents: [id], action })) as Reply | undefined,
					id,
				);
				if (!next) return;
				meta.standing = next;
				show(next);
				ctx.promotePreview?.();
				ctx.toast(done[action], action === "trash" ? { label: "Undo", run: () => void set("restore") } : undefined);
			} finally {
				busy = false;
			}
		}
		const views: ReaderStandingUI = {
			current: () => standing,
			keep() {
				if (standing === "trash") return ctx.toast("Restore this document to keep it.");
				if (standing !== null) void set(standing === "kept" ? "unkeep" : "keep");
			},
			trash() {
				if (standing !== null) void set(standing === "trash" ? "restore" : "trash");
			},
			dispose() {
				for (const fn of off) fn();
				keepButton.remove();
				words.remove();
			},
		};
		off.push(
			controller.on("document", fromPayload),
			controller.on("documentMetadata", fromPayload),
			host.on("standing", (message) => {
				const m = message as { documentKey: string; standing: LibraryStanding };
				const meta = controller.payload?.meta;
				if (!meta || m.documentKey !== meta.documentKey || standing === null) return;
				meta.standing = m.standing;
				show(m.standing);
			}),
		);
		fromPayload();
		return views;
	};
})();
