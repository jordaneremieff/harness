(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const MINUTE = 60_000,
		HOUR = 60 * MINUTE,
		DAY = 24 * HOUR;
	const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	const KINDS: Record<string, string> = {
		published: "Published",
		response: "Response capture",
		file: "File capture",
		draft: "Draft",
	};
	const fold = (text: string) => text.toLocaleLowerCase("en-AU");
	const stored = (row: LibraryRow): row is LibraryStoredRow => row.kind !== "draft" && row.kind !== "repository";
	const key = (row: LibraryRow | LibrarySearchRow) => ("id" in row ? row.id : row.ref);
	const time = (iso: string | null) => (iso ? Date.parse(iso) : Number.NaN);
	/** Indices of the entries that are rows of documents, which a selection may hold. */
	const selectable = (entry: LibraryEntry | undefined) => !!entry && entry.type !== "head";
	const entryKey = (entry: LibraryEntry) => (entry.type === "head" ? "" : key(entry.row));

	function age(iso: string | null, now: number) {
		const at = time(iso);
		if (Number.isNaN(at)) return "";
		const since = now - at;
		if (since < MINUTE) return "now";
		if (since < HOUR) return `${Math.floor(since / MINUTE)} min`;
		if (since < DAY) return `${Math.floor(since / HOUR)} h`;
		if (since < 7 * DAY) return `${Math.floor(since / DAY)} d`;
		const date = new Date(at),
			day = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
		return date.getFullYear() === new Date(now).getFullYear() ? day : `${day} ${date.getFullYear()}`;
	}
	function filter<T extends { title: string }>(rows: T[], text: string) {
		const want = fold(text.trim());
		return want ? rows.filter((row) => fold(row.title).includes(want)) : rows;
	}
	function select(
		entries: LibraryEntry[],
		current: LibrarySelection,
		index: number,
		mode: "one" | "toggle" | "range",
	): LibrarySelection {
		if (!selectable(entries[index])) return current;
		const chosen = entryKey(entries[index]);
		if (mode === "toggle") {
			const keys = current.keys.includes(chosen) ? current.keys.filter((k) => k !== chosen) : [...current.keys, chosen];
			return { keys, anchor: index, focus: index };
		}
		if (mode === "range" && selectable(entries[current.anchor])) {
			const from = Math.min(current.anchor, index),
				to = Math.max(current.anchor, index),
				keys = entries
					.slice(from, to + 1)
					.filter(selectable)
					.map(entryKey);
			return { keys: [...new Set(keys)], anchor: current.anchor, focus: index };
		}
		return { keys: [chosen], anchor: index, focus: index };
	}

	api.libraryModel = {
		key,
		stored,
		age,
		meta(row) {
			if (row.kind === "draft") return row.subtitle || KINDS.draft;
			if (row.kind === "repository") return row.path;
			const where = row.folder ?? KINDS[row.kind];
			return `${where} · revision ${row.revision}`;
		},
		filter,
		entries(rows, text, search) {
			const titled: LibraryEntry[] = filter(rows, text).map((row) => ({ type: "row", row }));
			if (!search || !text.trim()) return titled;
			const listed = new Set(titled.map(entryKey)),
				more = search.rows.filter((row) => !listed.has(key(row)));
			if (!more.length) return titled;
			return [
				...titled,
				{ type: "head", text: "In text" },
				...more.map((row): LibraryEntry => ({ type: "match", row })),
			];
		},
		recent(inbox, kept, text, limit) {
			const seen = new Set<string>(),
				rows = [...inbox, ...kept].filter((row) => !seen.has(row.id) && seen.add(row.id));
			const order = (row: LibraryStoredRow) => [time(row.readAt), time(row.updatedAt)];
			return filter(rows, text)
				.toSorted((a, b) => {
					const [ar, au] = order(a),
						[br, bu] = order(b);
					if (Number.isNaN(ar) !== Number.isNaN(br)) return Number.isNaN(ar) ? 1 : -1;
					return (Number.isNaN(ar) ? 0 : br - ar) || bu - au || a.id.localeCompare(b.id);
				})
				.slice(0, limit);
		},
		select,
		nearest(entries, index) {
			const at = Math.min(Math.max(index, 0), entries.length - 1);
			for (let i = at; i < entries.length; i++) if (selectable(entries[i])) return i;
			for (let i = at - 1; i >= 0; i--) if (selectable(entries[i])) return i;
			return -1;
		},
		keepAction(rows) {
			if (!rows.length || rows.some((row) => row.standing === "trash")) return null;
			return rows.every((row) => row.standing === "kept") ? "unkeep" : "keep";
		},
		trashAction(rows) {
			if (!rows.length) return null;
			const trashed = rows.filter((row) => row.standing === "trash").length;
			if (trashed === rows.length) return "restore";
			return trashed ? null : "trash";
		},
		boundLine(listing) {
			if (!listing.bounded) return "";
			const n = (value: number) => value.toLocaleString("en-AU");
			return `Showing ${n(listing.shown)} of ${n(listing.total)} documents. The Library reads at most 2,000 entries of the store.`;
		},
		searchLine(search) {
			if (search.complete) return "";
			return `Searched the text of ${search.searched.toLocaleString("en-AU")} of ${search.candidates.toLocaleString("en-AU")} documents.`;
		},
		standingWords(standing) {
			return standing === "kept" ? "Kept" : standing === "trash" ? "In Trash" : "";
		},
		documentOf(documentKey) {
			const match = /^(?:store:[^:]+:)?(md-[0-9a-f]{20})$/u.exec(documentKey);
			return match ? match[1] : null;
		},
	};
})();
