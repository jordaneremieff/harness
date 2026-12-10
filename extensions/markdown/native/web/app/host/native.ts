(() => {
	type Fields = Record<string, unknown>;
	const root = globalThis as unknown as {
		reader: ReaderNamespace;
		webkit?: { messageHandlers?: { reader?: { postMessage(message: ReaderHostMessage): unknown } } };
	};
	if (!root.reader) root.reader = {} as ReaderNamespace;
	const api = root.reader;
	const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));
	const SOURCE = 2 * 1024 * 1024,
		META = 256 * 1024,
		BODY = 16 * 1024 * 1024,
		EDIT = 5 * 1024 * 1024,
		// A path on disk in UTF-8 bytes: above the system's limit of 1,024 with room to spare.
		PATH = 4200;
	const encoder = new TextEncoder();
	function ensure(condition: unknown, message = "Malformed reader message."): asserts condition {
		if (!condition) throw new TypeError(message);
	}
	function object(value: unknown): Fields {
		ensure(value !== null && typeof value === "object" && !Array.isArray(value));
		return value as Fields;
	}
	function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
		return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
	}
	function number(value: unknown): value is number {
		return typeof value === "number" && Number.isFinite(value);
	}
	function string(value: unknown, max = META, empty = false): value is string {
		return (
			typeof value === "string" && (empty || value.length > 0) && value.length <= max && !/[\uD800-\uDFFF]/u.test(value)
		);
	}
	function one(value: unknown, values: readonly unknown[]) {
		return values.includes(value);
	}
	function optional(value: unknown, test: (v: unknown) => boolean) {
		return value === undefined || test(value);
	}
	function bytes(value: unknown) {
		const encoded = JSON.stringify(value);
		ensure(typeof encoded === "string");
		return encoder.encode(encoded).length;
	}
	const DRAFT = 4 * 1024 * 1024;
	function keys(fields: Fields, allowed: string[]) {
		ensure(Object.keys(fields).every((key) => allowed.includes(key)));
	}
	function wireText(value: unknown, max: number, empty = false): value is string {
		return string(value, max, empty) && encoder.encode(value).length <= max;
	}
	function passageAnchor(value: unknown, quote: unknown, located: unknown) {
		const a = object(value);
		keys(a, ["text", "contexts", "headings", "rendered"]);
		ensure(wireText(a.text, 16384) && wireText(quote, 8192) && Array.isArray(a.contexts) && a.contexts.length <= 2);
		if (located !== undefined) {
			const r = range(located);
			ensure(r.end - r.start === a.text.length);
		}
		for (const item of a.contexts) {
			const c = object(item);
			keys(c, ["before", "after"]);
			ensure(string(c.before, 64, true) && string(c.after, 64, true) && /[^\s\u0085]/u.test(c.before + c.after));
		}
		if (a.headings !== undefined)
			ensure(Array.isArray(a.headings) && a.headings.length <= 6 && a.headings.every((h) => string(h, 256, true)));
		if (a.rendered !== undefined) {
			const r = object(a.rendered);
			keys(r, ["before", "text", "after"]);
			ensure(r.text === quote && string(r.before, 256, true) && string(r.after, 256, true));
		}
	}
	const draftRevision = (n: unknown) => integer(n) && n > 0;
	// A review of a project uses its own key in place of a document key: "project:" and the root.
	function projectKey(value: unknown): value is string {
		return typeof value === "string" && value.startsWith("project:") && absolutePath(value.slice(8));
	}
	function reviewKey(value: unknown) {
		return wireText(value, 36) || projectKey(value);
	}
	/** Lines of one side of a file or a comparison, with their digest and exact text. */
	function lineRange(value: unknown) {
		ensure(Array.isArray(value) && value.length === 2 && integer(value[0]) && integer(value[1]));
		ensure(value[0] >= 1 && value[0] <= value[1] && value[1] - value[0] < 500);
	}
	/** The other side of a comparison: both sides' rows, or the earlier path of the old side. */
	function codeSides(c: Fields) {
		if (c.subject === "file") return ensure(c.side === "file" && c.compare === undefined && c.oldPath === undefined);
		ensure(one(c.side, ["old", "new", "both"]));
		projectCompare(c.compare);
		ensure(optional(c.oldPath, relativePath) && (c.oldPath === undefined || c.side === "old"));
		if (c.side !== "both") return ensure(c.oldDigest === undefined && c.oldLines === undefined);
		ensure(typeof c.oldDigest === "string" && DIGEST.test(c.oldDigest) && c.part === undefined);
		lineRange(c.oldLines);
	}
	function codeAnchor(value: unknown) {
		const c = object(value);
		keys(c, [
			"subject",
			"compare",
			"path",
			"oldPath",
			"side",
			"digest",
			"oldDigest",
			"lines",
			"oldLines",
			"part",
			"quote",
			"before",
			"after",
		]);
		ensure(one(c.subject, ["file", "compare"]) && relativePath(c.path) && typeof c.digest === "string");
		ensure(DIGEST.test(c.digest));
		codeSides(c);
		lineRange(c.lines);
		if (c.part !== undefined) {
			const part = c.part;
			ensure(Array.isArray(part) && part.length === 2 && integer(part[0]) && integer(part[1]) && part[0] < part[1]);
		}
		ensure(wireText(c.quote, 8192, true) && wireText(c.before, 8192, true) && wireText(c.after, 8192, true));
		return c;
	}
	/** A question about a whole file, or about its changes in a comparison. */
	function askAbout(value: unknown) {
		const a = object(value);
		keys(a, ["subject", "compare", "path", "oldPath"]);
		ensure(one(a.subject, ["file", "compare"]) && relativePath(a.path) && optional(a.oldPath, relativePath));
		if (a.subject === "compare") projectCompare(a.compare);
		else ensure(a.compare === undefined && a.oldPath === undefined);
		return a;
	}
	function draftComment(value: unknown) {
		const c = object(value);
		keys(c, ["text", "quote", "authoredRevision", "range", "sourceAnchor", "anchorDigest", "code"]);
		ensure(
			wireText(c.text, 64 * 1024, true) &&
				optional(c.quote, (q) => wireText(q, 8192)) &&
				optional(c.authoredRevision, draftRevision),
		);
		if (c.code !== undefined) {
			codeAnchor(c.code);
			ensure([c.quote, c.range, c.sourceAnchor, c.anchorDigest].every((field) => field === undefined));
		}
		ensure(
			optional(c.anchorDigest, (d) => typeof d === "string" && /^sha256:[0-9a-f]{64}$/u.test(d) && d.length === 71),
		);
		if (c.range !== undefined) {
			keys(object(c.range), ["start", "end"]);
			range(c.range);
		}
		if (c.sourceAnchor !== undefined) passageAnchor(c.sourceAnchor, c.quote, c.range);
		return c;
	}
	function reviewDraft(value: unknown) {
		const d = object(value);
		keys(d, ["comments", "overall", "overallRevision", "parked"]);
		ensure(
			Array.isArray(d.comments) && wireText(d.overall, 64 * 1024, true) && optional(d.overallRevision, draftRevision),
		);
		const parked = d.parked === undefined ? [] : d.parked;
		ensure(
			Array.isArray(parked) &&
				d.comments.length + parked.length <= 512 &&
				(d.comments.length || parked.length || d.overall),
		);
		for (const item of d.comments) draftComment(item);
		for (const item of parked) {
			const p = object(item);
			ensure(wireText(p.text, 64 * 1024, true));
			if (p.comment !== undefined) {
				keys(p, ["text", "index", "comment"]);
				ensure(integer(p.index, 511) && draftComment(p.comment).text === p.text);
			} else {
				keys(p, ["text", "index", "authoredRevision"]);
				ensure(p.index === -1 && optional(p.authoredRevision, draftRevision));
			}
		}
	}
	function draftMetadata(fields: Fields) {
		const metadata = { ...fields };
		if (fields.draft !== undefined) ensure(bytes(fields.draft) <= DRAFT, "Review draft exceeds its byte limit.");
		delete metadata.draft;
		return metadata;
	}
	function groupLimit(message: Fields, bodyField?: string) {
		const metadata = { ...message };
		if (message.type === "document") {
			ensure(typeof message.source === "string");
			ensure(encoder.encode(message.source).length <= SOURCE, "Reader source exceeds its byte limit.");
			delete metadata.source;
			// The outline comes from the rendering, as the blocks do, and takes the same bound.
			ensure(bytes(message.headings) <= BODY, "Reader outline exceeds its byte limit.");
			delete metadata.headings;
		}
		if (bodyField && message[bodyField] !== undefined) {
			const value = message[bodyField];
			ensure(
				(bodyField === "html" && typeof value === "string" ? encoder.encode(value).length : bytes(value)) <= BODY,
				"Reader rendering exceeds its byte limit.",
			);
			delete metadata[bodyField];
		}
		if (message.type === "edits" || message.type === "agentApply") {
			ensure(bytes(message.edits) <= EDIT, "Reader edits exceed their byte limit.");
			delete metadata.edits;
		}
		ensure(bytes(metadata) <= META, "Reader metadata exceeds its byte limit.");
	}
	// The version of the envelope that the page and the native shell both speak. Each half refuses
	// every other version, so a page and an executable from different installs never mix.
	const ENVELOPE = 7;
	// An envelope of another version: the page and the native shell came from different installs.
	function otherVersion(value: unknown) {
		const v = value && typeof value === "object" ? (value as Fields).v : undefined;
		return Number.isSafeInteger(v) && v !== ENVELOPE;
	}
	function envelope(value: unknown): ReaderHostMessage {
		const m = object(value);
		ensure(m.v === ENVELOPE && string(m.type, 80) && optional(m.id, (v) => string(v, 200)), "Unknown reader envelope.");
		return m as ReaderHostMessage;
	}
	function range(value: unknown, max = SOURCE) {
		const r = object(value);
		ensure(integer(r.start, max) && integer(r.end, max) && r.start <= r.end, "Invalid reader range.");
		return r as unknown as ReaderRange;
	}
	function edits(value: unknown) {
		ensure(Array.isArray(value) && value.length > 0 && value.length <= 1024, "Invalid reader edits.");
		let end = -1,
			start = -1;
		for (const valueEdit of value) {
			const e = object(valueEdit),
				r = range(e);
			ensure(string(e.text, SOURCE, true) && string(e.expected, SOURCE, true));
			ensure(e.expected.length === r.end - r.start && r.start >= end && r.start !== start, "Unordered reader edits.");
			end = r.end;
			start = r.start;
		}
	}
	const blockTypes = [
		"paragraph",
		"heading1",
		"heading2",
		"heading3",
		"heading4",
		"heading5",
		"heading6",
		"list",
		"quote",
		"code",
		"table",
		"rule",
		"html",
		"footnotes",
		"other",
	];
	function map(value: unknown, block: ReaderRange) {
		ensure(Array.isArray(value) && value.length <= SOURCE);
		let renderedEnd = 0;
		for (const item of value) {
			ensure(Array.isArray(item) && item.length === 4 && item.every((n) => integer(n, SOURCE)));
			const [r, n, s, m] = item as number[];
			ensure(r >= renderedEnd && s >= block.start && s + m <= block.end, "Invalid reader inline map.");
			renderedEnd = r + n;
		}
	}
	function block(value: unknown, max: number, complete: boolean) {
		const b = object(value),
			r = range(b, max);
		ensure(string(b.key, 200) && one(b.type, blockTypes));
		ensure(optional(b.html, (v) => string(v, BODY, true)) && (!complete || typeof b.html === "string"));
		if (b.map !== undefined) map(b.map, r);
		return b as unknown as ReaderBlock;
	}
	function blocks(value: unknown, max = SOURCE, complete = false) {
		ensure(Array.isArray(value) && value.length <= 100000);
		let end = 0;
		const keys = new Set<string>();
		for (const valueBlock of value) {
			const b = block(valueBlock, max, complete);
			ensure(b.start >= end && !keys.has(b.key), "Unordered reader blocks.");
			end = b.end;
			keys.add(b.key);
		}
	}
	// The page zoom of the web view: its level as a fraction (1 is 100%, from 25% to 500%) and whether
	// a step either way remains.
	function zoom(value: unknown) {
		const z = object(value);
		keys(z, ["level", "canIn", "canOut"]);
		const level = z.level;
		return (
			number(level) && level >= 0.25 && level <= 5 && typeof z.canIn === "boolean" && typeof z.canOut === "boolean"
		);
	}
	function settings(value: unknown, complete = false) {
		const s = object(value);
		if (complete)
			ensure(["zoom", "codeWrap", "appearance", "explorerWidth", "explorerOpen"].every((key) => s[key] !== undefined));
		ensure(
			optional(s.zoom, zoom) &&
				optional(s.codeWrap, (v) => typeof v === "boolean") &&
				optional(s.appearance, (v) => one(v, ["system", "light", "dark"])) &&
				optional(s.darkTheme, (v) => one(v, ["frappe", "macchiato", "mocha"])),
		);
		ensure(optional(s.explorerWidth, number) && optional(s.explorerOpen, (v) => typeof v === "boolean"));
		ensure(s.outlineWidth === undefined && s.outlineOpen === undefined);
	}
	// The place of the document on disk, or the reason that it has none. The shape is closed.
	function location(value: unknown) {
		const l = object(value);
		if (l.kind === "none") {
			keys(l, ["kind", "reason"]);
			ensure(string(l.reason, 1024));
			return;
		}
		keys(l, ["kind", "path", "display", "revision"]);
		ensure(one(l.kind, ["file", "revision"]) && wireText(l.path, PATH) && l.path.startsWith("/"));
		ensure(string(l.display, PATH) && (l.kind === "revision" ? revision(l.revision) : l.revision === undefined));
	}
	function meta(value: unknown, complete: boolean) {
		const m = object(value);
		ensure((!complete && m.documentKey === undefined) || string(m.documentKey, 200));
		// A local file's ID is its path and its short ID its name, so both take the bound of a path.
		ensure(wireText(m.documentId, PATH) && one(m.kind, ["response", "file", "published", "draft", "localFile"]));
		ensure(
			string(m.title, META, true) &&
				wireText(m.shortId, PATH) &&
				(m.revision === null || integer(m.revision)) &&
				string(m.digest, 200) &&
				typeof m.capturedSource === "boolean",
		);
		if (m.location !== undefined) location(m.location);
		ensure(m.back === undefined);
		// A stored document has a standing in the person's Library; a draft or a local file has none.
		ensure((!complete && m.standing === undefined) || m.standing === null || one(m.standing, STANDINGS));
		ensure(Array.isArray(m.revisions));
		for (const row of m.revisions) {
			const r = object(row);
			ensure(integer(r.n) && typeof r.current === "boolean");
		}
	}
	function documentMessage(m: Fields) {
		ensure(typeof m.source === "string" && string(m.source, SOURCE, true) && integer(m.generation));
		ensure(string(m.presentation, 200));
		if (m.base !== undefined) {
			const base = object(m.base);
			ensure(
				string(base.presentation, 200) && integer(base.generation) && m.generation === Number(base.generation) + 1,
			);
		}
		meta(m.meta, true);
		settings(m.settings, true);
		blocks(m.blocks, m.source.length, true);
		ensure(typeof m.live === "boolean");
		ensure(Array.isArray(m.headings));
		for (const item of m.headings) {
			const h = object(item);
			ensure(
				integer(h.level, 6) &&
					h.level > 0 &&
					string(h.text, META, true) &&
					string(h.anchor, 1000, true) &&
					integer(h.start, m.source.length),
			);
		}
		if (m.position !== undefined) {
			const p = object(m.position);
			ensure(integer(p.blockStart, m.source.length) && number(p.offsetY));
		}
	}
	function identity(m: Fields) {
		ensure(string(m.operationId, 200));
		ensure(optional(m.threadId, (v) => string(v, 200)));
	}
	function claim(m: Fields) {
		ensure(string(m.claimId, 200) && Array.isArray(m.ranges) && m.ranges.length <= 16 && number(m.expiresAt));
		ensure(optional(m.label, (v) => string(v, 80, true)));
		for (const item of m.ranges) range(item);
	}
	const EXPLORER_SECTIONS = ["files", "changes", "library", "contents"];
	const pageCommands = [
		"back",
		"forward",
		"undo",
		"redo",
		"find",
		"findNext",
		"findPrevious",
		"replace",
		"toggleExplorer",
		"focusExplorer",
		"askSelection",
		"askDocument",
		"copyMarkdown",
		"copyPassage",
		"open",
		"selectAll",
		"escape",
		"applySettings",
		"refreshRender",
		"showReview",
		"showDetails",
		"inspectImage",
		"showSource",
		"imageZoom",
		"save",
	];
	function nativeCommand(m: Fields) {
		ensure(one(m.name, pageCommands));
		const args = m.args === undefined ? {} : object(m.args);
		if (m.name === "showSource") ensure(optional(args.shown, (v) => typeof v === "boolean"));
		if (m.name === "applySettings") settings(args);
		if (m.name === "imageZoom") ensure(one(args.mode, ["fit", "actual"]));
		if (m.name === "inspectImage") ensure(integer(args.index) && optional(args.zoom, (v) => one(v, ["fit", "actual"])));
		if (m.name === "toggleExplorer") keys(args, []);
		if (m.name === "focusExplorer") {
			keys(args, ["section"]);
			ensure(one(args.section, EXPLORER_SECTIONS));
		}
	}
	function native(value: unknown) {
		const m = envelope(value);
		groupLimit(m, m.type === "document" ? "blocks" : undefined);
		ensure(Object.hasOwn(nativeValidators, m.type), "Unknown native message type.");
		const validate = nativeValidators[m.type];
		validate(m);
		return m;
	}
	const nativeValidators: Record<string, (m: Fields) => void> = {
		document: documentMessage,
		reviewChanged() {},
		documentMetadata(m) {
			ensure(string(m.presentation, 200) && string(m.previousDocumentKey, 200));
			meta(m.meta, true);
		},
		ack(m) {
			ensure(string(m.presentation, 200));
			ensure(integer(m.generation) && string(m.digest, 200));
			if (m.meta !== undefined) meta(m.meta, false);
		},
		refused(m) {
			ensure(string(m.presentation, 200));
			ensure(integer(m.generation));
		},
		agentApply(m) {
			identity(m);
			ensure(integer(m.baseGeneration) && optional(m.basePresentation, (v) => string(v, 200)));
			edits(m.edits);
		},
		claim,
		release(m) {
			ensure(string(m.claimId, 200));
		},
		promptState(m) {
			ensure(
				string(m.requestId, 200) &&
					string(m.threadId, 200) &&
					one(m.state, ["sending", "sent", "admitted", "working", "answered", "unanswered", "failed", "unknown"]) &&
					optional(m.detail, (v) => string(v, META, true)),
			);
		},
		connectionState(m) {
			ensure(string(m.detail, 8192));
		},
		saveState(m) {
			ensure(string(m.presentation, 200) && optional(m.revision, revision));
			ensure(
				one(m.state, ["saving", "saved", "retrying", "conflict"]) && optional(m.detail, (v) => string(v, 8192, true)),
			);
			ensure(typeof m.dirty === "boolean");
		},
		command: nativeCommand,
		notice(m) {
			ensure(string(m.tone, 80) && string(m.text, 8192, true) && Array.isArray(m.actions));
			for (const item of m.actions) {
				const a = object(item);
				ensure(string(a.id, 200) && string(a.label, 1000));
			}
		},
	};
	function state(m: Fields) {
		ensure(one(m.lock, ["reading", "writing"]) && one(m.overlay, [null, "review", "image", "details", "source"]));
		for (const key of ["canBack", "canForward", "canUndo", "canRedo", "hasSelection", "findOpen", "editingPending"])
			ensure(typeof m[key] === "boolean");
		if (m.held !== undefined) range(m.held);
		if (m.activeBlock !== undefined) range(m.activeBlock);
		const scroll = object(m.scroll);
		ensure(integer(scroll.blockStart) && number(scroll.offsetY));
		if (m.selection !== undefined) {
			const s = object(m.selection);
			range(s);
			ensure(string(s.text, META, true));
		}
		if (m.find !== undefined) {
			const f = object(m.find);
			ensure(string(f.query, META, true) && integer(f.count) && integer(f.index));
		}
	}
	const hostCommands = [
		"openLink",
		"copy",
		"returnFocus",
		"export",
		"open",
		"showRevision",
		"showLatest",
		"pickImage",
		"newDraft",
		"saveSettings",
		"zoom",
		"readClipboard",
		"setReviewComment",
		"setReviewDraft",
		"save",
		"tabActivate",
		"tabClose",
		"tabKeep",
		"tabNew",
		"explorerOpenPath",
		"explorerOpenChange",
		"explorerOpenLibrary",
		"toggleExplorer",
	];
	function hostCommand(m: Fields) {
		ensure(one(m.name, hostCommands));
		const a = m.args === undefined ? {} : object(m.args);
		if (m.name === "setReviewDraft") keys(m, ["v", "type", "id", "name", "args"]);
		// Save takes no arguments, like the clipboard commands.
		if (m.name === "save") ensure(Object.keys(a).length === 0);
		const test = hostCommandValidators[String(m.name)];
		if (test) test(a);
	}
	const hostCommandValidators: Record<string, (a: Fields) => void> = {
		setReviewDraft(a) {
			keys(a, ["documentKey", "expectedVersion", "draft"]);
			ensure(reviewKey(a.documentKey) && integer(a.expectedVersion, Number.MAX_SAFE_INTEGER - 1));
			if (a.draft !== undefined) reviewDraft(a.draft);
		},
		setReviewComment: (a) =>
			ensure(
				reviewKey(a.documentKey) &&
					string(a.commentId, 39) &&
					one(a.commentState, ["open", "closed"]) &&
					integer(a.expectedVersion) &&
					a.expectedVersion > 0,
			),
		openLink: (a) => ensure(string(a.href, META)),
		copy: (a) => ensure(string(a.text, META, true) && Object.keys(a).length === 1),
		export: (a) => ensure(one(a.format, ["archive", "sharing", "pdf"])),
		open: (a) => ensure(string(a.ref, 8192)),
		showRevision: (a) => ensure(integer(a.n)),
		showLatest: (a) => ensure(Object.keys(a).length === 0),
		tabActivate: (a) => {
			keys(a, ["id"]);
			ensure(string(a.id, 200));
		},
		tabClose: (a) => {
			keys(a, ["id"]);
			ensure(string(a.id, 200));
		},
		tabKeep: (a) => {
			keys(a, ["id"]);
			ensure(string(a.id, 200));
		},
		tabNew: (a) => keys(a, []),
		explorerOpenPath: (a) => {
			keys(a, ["path", "preview"]);
			ensure(relativePath(a.path) && typeof a.preview === "boolean");
		},
		explorerOpenChange: (a) => {
			keys(a, ["compare", "path"]);
			projectCompare(a.compare);
			ensure(optional(a.path, relativePath));
		},
		explorerOpenLibrary: (a) => {
			keys(a, ["ref", "preview"]);
			ensure(string(a.ref, 8192) && typeof a.preview === "boolean");
		},
		toggleExplorer: (a) => keys(a, []),
		pickImage(a) {
			ensure(integer(a.generation));
			range(a.range);
		},
		// The page zoom never changes through saved settings: the host owns it, and Zoom asks it for a step.
		saveSettings(a) {
			keys(a, ["patch"]);
			const patch = object(a.patch);
			keys(patch, ["codeWrap", "appearance", "darkTheme", "explorerWidth", "explorerOpen"]);
			settings(patch);
		},
		zoom(a) {
			keys(a, ["step"]);
			ensure(one(a.step, [1, -1, 0]));
		},
	};
	function query(m: Fields) {
		ensure(
			one(m.kind, ["review", "reviewComments", "reviewDraft", "details", "image", "markdown", ...LIBRARY_QUERIES]),
		);
		if (m.kind === "reviewDraft") {
			keys(m, ["v", "type", "id", "kind", "documentKey"]);
			ensure(reviewKey(m.documentKey));
		}
		if (m.kind === "reviewComments") ensure(reviewKey(m.documentKey));
		if (m.kind === "review") ensure(one(m.against, ["previous", "base"]) || integer(m.against));
		if (m.kind === "image") ensure(integer(m.index));
		if (m.kind === "markdown") ensure(string(m.text, META, true));
		if (LIBRARY_QUERIES.includes(String(m.kind))) libraryQueries[String(m.kind)](m);
	}
	function revision(value: unknown) {
		return integer(value) && value > 0;
	}
	function annotation(m: Fields, nonblank = false) {
		ensure(optional(m.authoredRevision, revision));
		ensure(string(m.text, META, !nonblank) && (!nonblank || m.text.trim()));
		ensure(optional(m.quote, (v) => string(v, META, true)));
		if (m.quoteRange !== undefined) range(m.quoteRange);
		if (m.passageAnchor !== undefined) {
			ensure(m.quoteRange !== undefined);
			passageAnchor(m.passageAnchor, m.quote, m.quoteRange);
		}
	}
	// Native refuses an overall comment over 64 KiB of UTF-8 or of white space alone, U+0085 included.
	function overall(value: unknown) {
		return string(value) && /[^\s\u0085]/u.test(value) && encoder.encode(value).length <= 64 * 1024;
	}
	/**
	 * A question from the project page: the first names its lines or its file and opens its thread;
	 * a follow-up carries only its text.
	 */
	function codeQuestion(m: Fields) {
		keys(m, ["v", "type", "id", "requestId", "threadId", "documentKey", "text", "code", "about"]);
		ensure(string(m.requestId, 200) && string(m.threadId, 200) && string(m.text, META) && m.text.trim());
		ensure(m.code === undefined || m.about === undefined);
		if (m.code === undefined && m.about === undefined) return ensure(m.requestId !== m.threadId);
		ensure(m.requestId === m.threadId);
		if (m.code !== undefined) codeAnchor(m.code);
		else askAbout(m.about);
	}
	/** A batch of comments on code from the project page: one request names its thread, and no generation. */
	function codePrompt(m: Fields) {
		if (m.annotations === undefined) return codeQuestion(m);
		keys(m, ["v", "type", "id", "requestId", "threadId", "documentKey", "annotations", "overall", "authoredRevision"]);
		ensure(string(m.requestId, 200) && m.threadId === m.requestId && optional(m.authoredRevision, revision));
		ensure(optional(m.overall, overall));
		ensure(Array.isArray(m.annotations) && m.annotations.length > 0 && m.annotations.length <= 50);
		for (const item of m.annotations) {
			const a = object(item);
			keys(a, ["text", "code", "authoredRevision"]);
			ensure(string(a.text, META) && a.text.trim() && optional(a.authoredRevision, revision));
			codeAnchor(a.code);
		}
	}
	function prompt(m: Fields) {
		if (projectKey(m.documentKey)) return codePrompt(m);
		ensure(string(m.documentKey, 200) && string(m.presentation, 200));
		ensure(string(m.requestId, 200) && string(m.threadId, 200) && integer(m.generation));
		if (m.annotations === undefined) {
			ensure(m.overall === undefined);
			return annotation(m);
		}
		ensure(m.authoredRevision === undefined || (m.overall !== undefined && revision(m.authoredRevision)));
		ensure(
			m.text === undefined && m.quote === undefined && m.quoteRange === undefined && m.passageAnchor === undefined,
		);
		ensure(optional(m.overall, overall));
		ensure(Array.isArray(m.annotations) && m.annotations.length > 0 && m.annotations.length <= 50);
		for (const item of m.annotations) annotation(object(item), true);
	}
	const pageValidators: Record<string, (m: Fields) => void> = {
		ready: (m) => keys(m, ["v", "type", "id"]),
		state,
		edits(m) {
			ensure(string(m.presentation, 200));
			ensure(
				integer(m.baseGeneration) &&
					m.generation === m.baseGeneration + 1 &&
					one(m.origin, ["person", "agent", "history"]),
			);
			ensure(optional(m.operationId, (v) => string(v, 200)));
			edits(m.edits);
		},
		agentRefused(m) {
			ensure(string(m.operationId, 200) && one(m.reason, ["held", "stale"]));
			if (m.range !== undefined) range(m.range);
		},
		render: (m) => ensure(integer(m.generation) && optional(m.full, (v) => typeof v === "boolean")),
		lock: (m) => {
			keys(m, ["v", "type", "lock"]);
			ensure(one(m.lock, ["reading", "writing"]));
		},
		prompt,
		command: hostCommand,
		query,
	};
	function page(value: unknown) {
		const m = envelope(value);
		if (m.type === "command" && m.name === "setReviewDraft") groupLimit({ ...m, args: draftMetadata(object(m.args)) });
		else groupLimit(m);
		ensure(Object.hasOwn(pageValidators, m.type), "Unknown page message type.");
		const validate = pageValidators[m.type];
		validate(m);
		return m;
	}
	function reviewSummary(value: unknown) {
		const s = object(value);
		ensure(
			integer(s.base) &&
				(s.target === null || integer(s.target)) &&
				optional(s.targetLabel, (v) => string(v, 8192, true)),
		);
		for (const field of ["changedRegions", "addedLines", "removedLines", "assetChanges"]) ensure(integer(s[field]));
		ensure(typeof s.partial === "boolean" && string(s.line, 8192, true));
	}
	function labelledRows(value: unknown) {
		ensure(Array.isArray(value));
		for (const row of value) {
			const r = object(row);
			ensure(string(r.label, 8192, true) && string(r.value, 8192, true));
		}
	}
	function store(value: unknown) {
		ensure(string(object(value).label, 8192));
	}
	function reviewLocation(r: Fields) {
		if (r.sourceAnchor !== undefined)
			ensure(
				string(r.sourceAnchor, SOURCE) &&
					integer(r.start, SOURCE) &&
					integer(r.end, SOURCE) &&
					r.end - r.start === r.sourceAnchor.length,
			);
		if (r.anchorDigest !== undefined)
			ensure(typeof r.anchorDigest === "string" && /^sha256:[0-9a-f]{64}$/u.test(r.anchorDigest));
		if (r.passageAnchor !== undefined) {
			ensure(r.sourceAnchor !== undefined && object(r.passageAnchor).text === r.sourceAnchor);
			passageAnchor(r.passageAnchor, r.quote, { start: r.start, end: r.end });
		}
	}
	function reviewCommentsReply(m: Fields) {
		if (m.pending !== undefined) {
			keys(m, ["v", "type", "id", "ok", "pending"]);
			ensure(m.pending === true);
			return;
		}
		ensure(
			typeof m.available === "boolean" &&
				integer(m.revision) &&
				Array.isArray(m.comments) &&
				m.comments.length <= 16384,
		);
		for (const item of m.comments) {
			const r = object(item);
			ensure(
				string(r.commentId, 39) &&
					string(r.threadId, 36) &&
					integer(r.ordinal, 50) &&
					r.commentId === `${r.threadId}:${r.ordinal}`,
			);
			ensure(
				one(r.kind, ["question", "annotation", "overall"]) &&
					one(r.commentState, ["open", "closed"]) &&
					integer(r.version) &&
					r.version > 0 &&
					string(r.text, 128 * 1024),
			);
			ensure(optional(r.madeOnRevision, (v) => integer(v) && v > 0));
			if (r.about !== undefined) {
				// A question about a whole file has no lines and no passage.
				askAbout(r.about);
				ensure(r.kind === "question" && r.code === undefined && r.quote === undefined);
				ensure([r.sourceAnchor, r.passageAnchor, r.start, r.end, r.anchorDigest].every((field) => field === undefined));
				continue;
			}
			if (r.code === undefined) {
				ensure(optional(r.quote, (v) => string(v, 8192)));
				reviewLocation(r);
				continue;
			}
			// A comment on code has its lines in place of a passage, and their text as its quote; a blank line has none.
			ensure(codeAnchor(r.code).quote === (r.quote ?? ""));
			ensure([r.sourceAnchor, r.passageAnchor, r.start, r.end, r.anchorDigest].every((field) => field === undefined));
		}
	}
	function reviewDraftReply(m: Fields) {
		keys(m, ["v", "type", "id", "ok", "available", "version", "draft"]);
		ensure(typeof m.available === "boolean" && integer(m.version) && (m.available || m.version === 0));
		if (m.draft !== undefined) {
			ensure(m.available && m.version > 0);
			reviewDraft(m.draft);
		}
	}
	function detailsReply(m: Fields) {
		labelledRows(m.rows);
		ensure(Array.isArray(m.images));
		for (const image of m.images) {
			const r = object(image);
			ensure(integer(r.index) && string(r.state, 80) && optional(r.reason, (v) => string(v, 8192, true)));
		}
	}
	function queryReply(m: Fields, fields: Fields) {
		if (fields.kind === "reviewDraft") return reviewDraftReply(m);
		if (fields.kind === "reviewComments") return reviewCommentsReply(m);
		if (fields.kind === "markdown") {
			ensure(string(m.html, BODY, true));
			return;
		}
		if (fields.kind === "review") {
			ensure(string(m.html, BODY, true));
			reviewSummary(m.summary);
			return;
		}
		if (fields.kind === "details") return detailsReply(m);
		if (fields.kind === "image") {
			ensure(string(m.address, META, true) && number(m.width) && number(m.height));
			labelledRows(m.facts);
			return;
		}
		if (Object.hasOwn(libraryReplies, String(fields.kind))) libraryReplies[String(fields.kind)](m, fields);
	}
	// The field of a query reply that carries its body, which has the body limit.
	const QUERY_BODIES: Record<string, string> = {
		reviewComments: "comments",
		review: "html",
		markdown: "html",
		library: "rows",
	};
	function replyBody(kind: string, fields: Fields) {
		if (kind === "render") return "blocks";
		if (kind === "query")
			return Object.hasOwn(QUERY_BODIES, String(fields.kind)) ? QUERY_BODIES[String(fields.kind)] : undefined;
		if (kind === "command" && fields.name === "readClipboard") return "text";
		return undefined;
	}
	function imageReply(m: Fields) {
		if (m.cancelled) {
			ensure(m.cancelled === true);
			return;
		}
		ensure(integer(m.generation));
		edits(m.edits);
	}
	function reviewDraftReceipt(m: Fields, fields: Fields) {
		keys(m, ["v", "type", "id", "ok", "status", "version", "message"]);
		ensure(
			one(m.status, ["stored", "stale", "busy", "error"]) &&
				optional(m.version, integer) &&
				optional(m.message, (v) => wireText(v, 8192)),
		);
		if (m.status === "stored") {
			const expected = object(fields.args).expectedVersion;
			ensure(integer(expected) && m.version === expected + 1);
		}
	}
	// An explicit Save answers with a receipt. The unsaved state of the draft still comes from saveState.
	function validateSaveReceipt(m: Fields) {
		ensure(optional(m.status, (v) => one(v, ["saved", "clean", "conflict", "failed"])));
		ensure(optional(m.message, (v) => string(v, 8192, true)) && optional(m.revision, revision));
	}
	const commandReplies: Record<string, (m: Fields, fields: Fields) => void> = {
		setReviewDraft: reviewDraftReceipt,
		save: (m) => validateSaveReceipt(m),
		setReviewComment: (m) => commentReceipt(m),
		pickImage: (m) => imageReply(m),
		readClipboard: (m) => clipboardText(m),
		zoom: (m) => ensure(m.status === "ok"),
	};
	function commandReply(m: Fields, fields: Fields) {
		const name = String(fields.name);
		if (Object.hasOwn(commandReplies, name)) commandReplies[name](m, fields);
	}
	function commentReceipt(m: Fields) {
		const message = optional(m.message, (v) => string(v, 8192));
		ensure(one(m.status, ["commentSet", "stale", "busy", "error"]) && message);
	}
	// The text of a clipboard read keeps the document source bound.
	function clipboardText(m: Fields) {
		ensure(
			typeof m.text === "string" && encoder.encode(m.text).length <= SOURCE,
			"Clipboard text exceeds its byte limit.",
		);
	}
	function promptReply(m: Fields) {
		ensure(typeof m.accepted === "boolean" && optional(m.detail, (v) => string(v, 8192, true)));
		if (m.fresh !== undefined)
			ensure(typeof m.fresh === "boolean" && !m.accepted && m.uncertain === undefined && string(m.detail, 8192));
		if (m.uncertain === undefined) ensure(m.retryable === undefined);
		else ensure(m.uncertain === true && !m.accepted && typeof m.retryable === "boolean");
	}
	// A project: a folder on disk, shown as Files and Changes. Paths are root-relative with "/".
	const DIGEST = /^sha256:[0-9a-f]{64}$/u,
		FULL_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u,
		PROJECT_FILE = 2 * 1024 * 1024;
	function relativePath(value: unknown): value is string {
		return (
			wireText(value, 4096) &&
			!value.startsWith("/") &&
			value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
		);
	}
	function absolutePath(value: unknown): value is string {
		return wireText(value, 4200) && value.startsWith("/");
	}
	function rev(value: unknown): value is string {
		return typeof value === "string" && /^[A-Za-z0-9._/@^~{}-]{1,200}$/u.test(value) && !value.startsWith("-");
	}
	function projectCompare(value: unknown) {
		const c = object(value);
		ensure(one(c.kind, ["uncommitted", "staged", "unstaged", "commit", "range", "branch"]));
		if (c.kind === "commit") {
			keys(c, ["kind", "rev"]);
			ensure(rev(c.rev));
		} else if (c.kind === "range" || c.kind === "branch") {
			keys(c, ["kind", "base", "head"]);
			ensure(rev(c.base) && rev(c.head));
		} else keys(c, ["kind"]);
	}
	function projectSubject(value: unknown) {
		const s = object(value);
		keys(s, ["root", "view", "path", "line", "compare", "compareDefault"]);
		ensure(absolutePath(s.root) && one(s.view, ["files", "changes"]) && optional(s.path, relativePath));
		ensure(optional(s.line, (v) => integer(v) && v > 0) && optional(s.compareDefault, (v) => typeof v === "boolean"));
		if (s.compare !== undefined) projectCompare(s.compare);
	}
	function projectMessage(m: Fields) {
		projectSubject(m.subject);
		ensure(projectKey(m.reviewKey));
		ensure(string(m.title, 1024, true) && string(m.rootDisplay, 4200, true));
		const g = object(m.git);
		ensure(typeof g.available === "boolean" && optional(g.reason, (v) => string(v, 8192, true)));
		if (g.head !== undefined) {
			const h = object(g.head);
			ensure(string(h.id, 64) && FULL_ID.test(h.id) && string(h.short, 64) && string(h.subject, 8192, true));
		}
		const c = object(m.capabilities);
		ensure(optional(c.live, (v) => typeof v === "boolean"));
		if (m.recent === undefined) return;
		ensure(Array.isArray(m.recent) && m.recent.length <= 10);
		for (const item of m.recent) {
			const r = object(item);
			ensure(absolutePath(r.root) && string(r.name, 1024, true));
		}
	}
	Object.assign(nativeValidators, {
		project: projectMessage,
		projectNavigate: (m: Fields) => projectSubject(m.subject),
	});
	const projectCompareRequest = (m: Fields) => projectCompare(m.compare);
	Object.assign(pageValidators, {
		projectTree(m: Fields) {
			keys(m, ["v", "type", "id", "path"]);
			ensure(optional(m.path, relativePath));
		},
		projectLog: (m: Fields) => keys(m, ["v", "type", "id"]),
		projectFile(m: Fields) {
			keys(m, ["v", "type", "id", "path", "side"]);
			ensure(relativePath(m.path) && optional(m.side, (v) => one(v, ["head", "index", "worktree"]) || rev(v)));
		},
		projectCompare: projectCompareRequest,
		projectToken: projectCompareRequest,
		projectReviewed: projectCompareRequest,
		projectDiff(m: Fields) {
			keys(m, ["v", "type", "id", "compare", "path", "oldPath", "context"]);
			projectCompare(m.compare);
			ensure(relativePath(m.path) && optional(m.oldPath, relativePath));
			ensure(optional(m.context, (v) => v === "full" || integer(v, 100000)));
		},
		projectSetReviewed(m: Fields) {
			keys(m, ["v", "type", "id", "compare", "path", "oldDigest", "newDigest", "reviewed"]);
			projectCompare(m.compare);
			ensure(relativePath(m.path) && projectDigest(m.oldDigest) && projectDigest(m.newDigest));
			ensure(typeof m.reviewed === "boolean");
		},
	});
	hostCommands.push("openFolder", "openProject");
	Object.assign(hostCommandValidators, {
		openFolder: (a: Fields) => keys(a, []),
		openProject(a: Fields) {
			keys(a, ["root"]);
			ensure(absolutePath(a.root));
		},
	});
	/** The digest of one side, or an empty string for a side that has no file. */
	function projectDigest(value: unknown) {
		return value === "" || (typeof value === "string" && DIGEST.test(value));
	}
	const PROJECT_BODIES: Record<string, string[]> = {
		projectTree: ["entries"],
		projectFile: ["text"],
		projectCompare: ["files"],
		projectDiff: ["rows", "hunks"],
		projectReviewed: ["items"],
	};
	function projectLimit(m: Fields, kind: string) {
		const metadata = { ...m };
		for (const field of PROJECT_BODIES[kind] ?? []) {
			if (metadata[field] === undefined) continue;
			ensure(bytes(metadata[field]) <= BODY, "Project reply exceeds its byte limit.");
			delete metadata[field];
		}
		ensure(bytes(metadata) <= META, "Reader metadata exceeds its byte limit.");
	}
	function treeReply(m: Fields) {
		ensure(Array.isArray(m.entries) && m.entries.length <= 50000 && typeof m.truncated === "boolean");
		for (const item of m.entries) {
			const e = object(item);
			ensure(relativePath(e.path) && one(e.kind, ["file", "dir", "link"]) && optional(e.size, integer));
			ensure(optional(e.status, (v) => one(v, ["new", "ignored"])) && optional(e.lazy, (v) => v === true));
		}
	}
	function fileReply(m: Fields, fields: Fields) {
		ensure(m.path === fields.path && absolutePath(m.absolute) && integer(m.size));
		ensure(one(m.state, ["text", "binary", "tooLarge", "missing", "unavailable"]) && string(m.language, 200, true));
		ensure(projectDigest(m.digest));
		ensure(optional(m.text, (v) => string(v, PROJECT_FILE, true)) && (m.state !== "text" || m.text !== undefined));
		ensure(optional(m.lines, (v) => integer(v) || Array.isArray(v)));
	}
	function projectSide(value: unknown) {
		const s = object(value);
		ensure(string(s.kind, 80) && optional(s.id, (v) => typeof v === "string" && FULL_ID.test(v)));
		ensure(string(s.label, 1024, true));
	}
	function compareReply(m: Fields) {
		const r = object(m.resolved);
		projectSide(r.base);
		projectSide(r.head);
		ensure(typeof m.truncated === "boolean" && string(m.token, 8192, true));
		ensure(Array.isArray(m.files) && m.files.length <= 5000);
		for (const item of m.files) {
			const f = object(item);
			ensure(relativePath(f.path) && optional(f.oldPath, relativePath) && one(f.status, ["A", "M", "D", "R", "T"]));
			ensure(optional(f.added, integer) && optional(f.removed, integer));
			ensure(optional(f.binary, (v) => typeof v === "boolean"));
		}
	}
	function diffRow(value: unknown) {
		const r = object(value);
		ensure(one(r.kind, ["context", "removed", "added", "gap"]) && string(r.text, PROJECT_FILE, true));
		const line = (v: unknown) => integer(v) && v > 0;
		ensure(optional(r.old, line) && optional(r.new, line) && optional(r.count, integer));
		ensure(r.kind !== "gap" || integer(r.count));
		if (r.words === undefined) return;
		ensure(Array.isArray(r.words));
		for (const word of r.words) {
			ensure(Array.isArray(word) && word.length === 2 && integer(word[0]) && integer(word[1]));
			ensure(word[0] <= word[1] && word[1] <= r.text.length);
		}
	}
	function diffReply(m: Fields) {
		ensure(Array.isArray(m.rows) && m.rows.length <= 200000 && Array.isArray(m.hunks));
		for (const row of m.rows) diffRow(row);
		for (const item of m.hunks) {
			const h = object(item);
			ensure(integer(h.rowIndex, m.rows.length - 1) && string(h.header, 8192, true));
		}
		ensure(string(m.language, 200, true) && projectDigest(m.oldDigest) && projectDigest(m.newDigest));
		ensure(one(m.state, ["text", "binary", "tooLarge", "eolOnly", "unavailable"]));
	}
	function logReply(m: Fields) {
		ensure(Array.isArray(m.commits) && m.commits.length <= 50);
		for (const item of m.commits) {
			const c = object(item);
			ensure(typeof c.id === "string" && FULL_ID.test(c.id) && string(c.short, 64) && string(c.subject, 8192, true));
			ensure(number(c.time));
		}
		const name = (v: unknown) => v === null || rev(v);
		ensure(optional(m.branch, name) && optional(m.defaultBase, name));
	}
	function reviewedReply(m: Fields) {
		ensure(Array.isArray(m.items) && m.items.length <= 5000);
		for (const item of m.items) {
			const r = object(item);
			ensure(relativePath(r.path) && projectDigest(r.oldDigest) && projectDigest(r.newDigest));
		}
	}
	const projectReplies: Record<string, (m: Fields, fields: Fields) => void> = {
		projectTree: treeReply,
		projectFile: fileReply,
		projectCompare: compareReply,
		projectDiff: diffReply,
		projectToken: (m) => ensure(string(m.token, 8192, true)),
		projectLog: logReply,
		projectReviewed: reviewedReply,
		projectSetReviewed: (m) => ensure(typeof m.stored === "boolean"),
	};
	function replyLimit(m: Fields, kind: string, fields: Fields) {
		if (Object.hasOwn(projectReplies, kind)) projectLimit(m, kind);
		else if (m.ok && kind === "query" && fields.kind === "reviewDraft") groupLimit(draftMetadata(m));
		else groupLimit(m, replyBody(kind, fields));
	}
	function reply(value: unknown, id: string, kind: string, fields: Fields) {
		const m = envelope(value);
		ensure(m.type === "reply" && m.id === id && typeof m.ok === "boolean", "Unexpected reader reply.");
		replyLimit(m, kind, fields);
		if (!m.ok) {
			ensure(string(m.error, 8192));
			throw new Error(m.error);
		}
		if (kind === "render") {
			ensure(integer(m.generation));
			blocks(m.blocks);
		}
		if (kind === "prompt") promptReply(m);
		if (kind === "query") queryReply(m, fields);
		if (kind === "command") commandReply(m, fields);
		if (Object.hasOwn(projectReplies, kind)) projectReplies[kind](m, fields);
		return m;
	}
	// The Library: the stored documents of the person's store by standing, drafts, and repository documents.
	const STANDINGS = ["inbox", "kept", "trash"],
		SCOPES = ["inbox", "kept", "drafts", "repository", "trash"],
		SORTS = ["updated", "read"],
		STORED = ["published", "response", "file"],
		LIBRARY_QUERIES = ["library", "librarySearch"],
		LIBRARY_ROWS = 2000;
	function documentId(value: unknown): value is string {
		return typeof value === "string" && /^md-[0-9a-f]{20}$/u.test(value);
	}
	const libraryQueries: Record<string, (m: Fields) => void> = {
		library(m) {
			keys(m, ["v", "type", "id", "kind", "scope", "sort"]);
			ensure(one(m.scope, SCOPES) && one(m.sort, SORTS));
		},
		librarySearch(m) {
			keys(m, ["v", "type", "id", "kind", "scope", "text"]);
			ensure(one(m.scope, SCOPES) && string(m.text, 200) && m.text.trim());
		},
	};
	const isoTime = (v: unknown) => string(v, 64) && !Number.isNaN(Date.parse(v));
	function storedRow(value: unknown) {
		const r = object(value);
		keys(r, ["id", "ref", "kind", "title", "folder", "revision", "updatedAt", "readAt", "standing"]);
		ensure(documentId(r.id) && string(r.ref, 8192) && one(r.kind, STORED) && string(r.title, 8192, true));
		ensure((r.folder === null || string(r.folder, 4096)) && revision(r.revision) && isoTime(r.updatedAt));
		ensure((r.readAt === null || isoTime(r.readAt)) && one(r.standing, STANDINGS));
	}
	function draftRow(value: unknown, match = false) {
		const r = object(value);
		keys(r, ["ref", "kind", "title", "subtitle", "age", ...(match ? ["excerpt"] : [])]);
		ensure(string(r.ref, 8192) && r.kind === "draft" && string(r.title, 8192, true));
		ensure(string(r.subtitle, 8192, true) && isoTime(r.age));
		if (match) excerpt(r.excerpt);
	}
	function repositoryRow(value: unknown, match = false) {
		const r = object(value);
		if (match) {
			keys(r, ["ref", "kind", "path", "title", "excerpt"]);
			ensure(string(r.ref, 8192) && r.kind === "repository" && relativePath(r.path) && string(r.title, 8192, true));
			return excerpt(r.excerpt);
		}
		keys(r, ["ref", "kind", "path", "title", "updatedAt", "readAt"]);
		ensure(string(r.ref, 8192) && r.kind === "repository" && relativePath(r.path) && string(r.title, 8192, true));
		ensure(isoTime(r.updatedAt) && (r.readAt === null || isoTime(r.readAt)));
	}
	function excerpt(value: unknown) {
		const e = object(value);
		keys(e, ["line", "text"]);
		ensure(integer(e.line) && e.line > 0 && string(e.text, 8192, true));
	}
	function libraryRowByScope(scope: unknown, row: unknown, match = false) {
		if (scope === "drafts") return draftRow(row, match);
		if (scope === "repository") return repositoryRow(row, match);
		if (!match) return storedRow(row);
		const r = object(row);
		keys(r, ["id", "ref", "kind", "title", "standing", "excerpt"]);
		ensure(
			documentId(r.id) &&
				string(r.ref, 8192) &&
				one(r.kind, STORED) &&
				string(r.title, 8192, true) &&
				one(r.standing, STANDINGS),
		);
		excerpt(r.excerpt);
	}
	const libraryReplies: Record<string, (m: Fields, fields: Fields) => void> = {
		library(m, fields) {
			keys(m, ["v", "type", "id", "ok", "rows", "counts", "shown", "total", "bounded", "store"]);
			const c = object(m.counts);
			keys(c, ["inbox", "kept", "drafts", "repository", "trash"]);
			ensure(SCOPES.every((scope) => integer(c[scope])));
			ensure(integer(m.shown) && integer(m.total) && m.shown <= m.total && typeof m.bounded === "boolean");
			store(m.store);
			ensure(Array.isArray(m.rows) && m.rows.length <= LIBRARY_ROWS && m.rows.length <= m.shown);
			for (const row of m.rows) libraryRowByScope(fields.scope, row, false);
		},
		librarySearch(m, fields) {
			keys(m, ["v", "type", "id", "ok", "rows", "searched", "candidates", "complete"]);
			ensure(integer(m.searched) && integer(m.candidates) && typeof m.complete === "boolean");
			ensure(Array.isArray(m.rows) && m.rows.length <= LIBRARY_ROWS);
			for (const item of m.rows) libraryRowByScope(fields.scope, item, true);
		},
	};
	function standingReply(m: Fields, fields: Fields) {
		if (m.status === "error") {
			keys(m, ["v", "type", "id", "ok", "status", "message"]);
			return ensure(string(m.message, 8192));
		}
		keys(m, ["v", "type", "id", "ok", "status", "results"]);
		const asked = object(fields.args).documents as string[];
		ensure(m.status === "ok" && Array.isArray(m.results) && m.results.length === asked.length);
		for (const item of m.results) {
			const r = object(item);
			keys(r, ["document", "standing", "changed"]);
			ensure(asked.includes(String(r.document)) && one(r.standing, STANDINGS) && typeof r.changed === "boolean");
		}
	}
	const TAB_KINDS = ["published", "response", "file", "scratchpad", "copy", "local-file", "code", "comparison"];
	const TAB_KEYS = [
		"id",
		"kind",
		"title",
		"dirty",
		"active",
		"preview",
		"documentId",
		"path",
		"filePath",
		"repositoryPath",
		"compare",
	];
	function paneTab(value: unknown) {
		const t = object(value);
		keys(t, TAB_KEYS);
		ensure(
			string(t.id, 200) &&
				one(t.kind, TAB_KINDS) &&
				string(t.title, META, true) &&
				typeof t.dirty === "boolean" &&
				typeof t.active === "boolean" &&
				typeof t.preview === "boolean",
		);
		ensure(
			optional(t.documentId, (v) => wireText(v, PATH)) &&
				optional(t.path, relativePath) &&
				optional(t.filePath, absolutePath) &&
				optional(t.repositoryPath, relativePath),
		);
		if (t.compare !== undefined) projectCompare(t.compare);
		return t;
	}
	function paneMessage(m: Fields) {
		keys(m, ["v", "type", "tabs", "root", "explorerAvailable"]);
		ensure(Array.isArray(m.tabs) && m.tabs.length <= 500 && typeof m.explorerAvailable === "boolean");
		const r = object(m.root);
		keys(r, ["path", "display", "git"]);
		ensure(absolutePath(r.path) && string(r.display, PATH, true) && typeof r.git === "boolean");
		let activeCount = 0,
			previewCount = 0;
		for (const item of m.tabs) {
			const t = paneTab(item);
			if (t.active) activeCount++;
			if (t.preview) previewCount++;
		}
		ensure(activeCount <= 1 && previewCount <= 1);
	}
	function relativePathList(value: unknown, max = 50000) {
		ensure(Array.isArray(value) && value.length <= max && value.every(relativePath));
	}
	function explorerFilesState(value: unknown) {
		const f = object(value);
		keys(f, ["filter", "toggled", "collapsed", "loaded"]);
		ensure(string(f.filter, META, true));
		relativePathList(f.toggled);
		relativePathList(f.collapsed);
		relativePathList(f.loaded);
	}
	function explorerChangesState(value: unknown) {
		const c = object(value);
		keys(c, ["compare", "filter", "toggled", "collapsed"]);
		ensure(string(c.filter, META, true));
		if (c.compare !== null) projectCompare(c.compare);
		relativePathList(c.toggled);
		relativePathList(c.collapsed);
	}
	function explorerLibraryState(value: unknown) {
		const l = object(value);
		keys(l, ["scope", "sort", "filter", "selected"]);
		ensure(one(l.scope, SCOPES) && one(l.sort, SORTS) && string(l.filter, META, true));
		ensure(Array.isArray(l.selected) && l.selected.length <= LIBRARY_ROWS && l.selected.every((s) => string(s, 8192)));
	}
	function explorerState(value: unknown) {
		const s = object(value);
		keys(s, ["open", "width", "section", "files", "changes", "library"]);
		ensure(typeof s.open === "boolean" && number(s.width) && s.width >= 0 && one(s.section, EXPLORER_SECTIONS));
		explorerFilesState(s.files);
		explorerChangesState(s.changes);
		explorerLibraryState(s.library);
	}
	function explorerMessage(m: Fields) {
		keys(m, ["v", "type", "state"]);
		explorerState(m.state);
	}
	Object.assign(nativeValidators, {
		pane: paneMessage,
		explorer: explorerMessage,
		empty: (m: Fields) => keys(m, ["v", "type"]),
		standing(m: Fields) {
			keys(m, ["v", "type", "documentKey", "standing"]);
			ensure(string(m.documentKey, 200) && one(m.standing, STANDINGS));
		},
	});
	Object.assign(pageValidators, {
		explorer: explorerMessage,
	});
	hostCommands.push("setStanding");
	Object.assign(hostCommandValidators, {
		setStanding(a: Fields) {
			keys(a, ["documents", "action"]);
			ensure(Array.isArray(a.documents) && a.documents.length > 0 && a.documents.length <= 500);
			ensure(a.documents.every(documentId) && new Set(a.documents).size === a.documents.length);
			ensure(one(a.action, ["keep", "unkeep", "trash", "restore"]));
		},
	});
	Object.assign(commandReplies, {
		setStanding: standingReply,
	});
	api.bridge = { native, page, reply };
	let nextHost = 0;
	api.createNativeHost = (transport) => {
		const hostId = ++nextHost,
			handlers = new Map<string, Set<(message: unknown) => unknown>>();
		let sequence = 0,
			disposed = false;
		const post = (message: ReaderHostMessage) => {
			ensure(!disposed, "Reader host is disposed.");
			if (typeof transport === "function") return transport(message);
			if (transport) return transport.postMessage(message);
			const handler = root.webkit?.messageHandlers?.reader;
			ensure(handler, "Reader transport is unavailable.");
			return handler.postMessage(message);
		};
		function allowsDocument(message: ReaderHostMessage) {
			for (const allow of handlers.get("beforeDocument") ?? []) if (allow(message) === false) return false;
			return true;
		}
		// Another version of the envelope ends the page: its document and controls stay unusable,
		// and the page says what happened.
		let refused = false;
		function refuseVersion(value: unknown) {
			if (refused || !otherVersion(value)) return refused;
			refused = true;
			for (const fn of handlers.get("versionRefused") ?? []) fn({});
			return true;
		}
		function prepare(value: unknown) {
			if (refuseVersion(value)) return null;
			try {
				const message = native(value);
				return message.type === "document" && !allowsDocument(message) ? null : message;
			} catch (error) {
				console.warn(`[reader] ${asError(error).message}`);
				return null;
			}
		}
		function dispatch(message: ReaderHostMessage) {
			let accepted = message.type !== "documentMetadata";
			for (const fn of handlers.get(message.type) ?? []) {
				const receipt = fn(message);
				if (message.type === "documentMetadata" && receipt === true) accepted = true;
				if ((message.type === "documentMetadata" || message.type === "ack") && receipt === false) return false;
			}
			return accepted;
		}
		const receive = (value: unknown) => {
			if (disposed) return false;
			const message = prepare(value);
			if (!message) return false;
			// Native retains the old document on false. Once installation starts, errors must propagate.
			// Once a mutation reaches a listener, an exception is not proof of refusal.
			if (["document", "documentMetadata", "agentApply"].includes(message.type)) return dispatch(message);
			try {
				return dispatch(message);
			} catch (error) {
				console.warn(`[reader] ${asError(error).message}`);
				return false;
			}
		};
		const pending = new Set<(error: Error) => void>();
		const host: ReaderHost & { receive(message: unknown): boolean } = {
			receive,
			on(type, handler) {
				let set = handlers.get(type);
				if (!set) {
					set = new Set();
					handlers.set(type, set);
				}
				set.add(handler);
				return () => set.delete(handler);
			},
			send(type, fields = {}) {
				if (refused) return;
				const result = post(page({ ...fields, v: ENVELOPE, type }));
				// The reply of the native shell, if any, still names its envelope version.
				if (result !== undefined)
					void Promise.resolve(result).then(refuseVersion, (error) => console.warn(`[reader] ${String(error)}`));
			},
			request(type, fields = {}) {
				const id = `reader-${hostId}-${++sequence}`;
				return new Promise((resolve, reject) => {
					const fail = (error: Error) => {
						pending.delete(fail);
						reject(error);
					};
					pending.add(fail);
					try {
						if (refused) throw new Error("The reader was updated.");
						const value = post(page({ ...fields, v: ENVELOPE, type, id }));
						Promise.resolve(value).then(
							(result) => {
								if (disposed) return;
								try {
									if (refuseVersion(result)) throw new Error("The reader was updated.");
									const validated = reply(result, id, type, fields);
									pending.delete(fail);
									resolve(validated);
								} catch (error) {
									fail(asError(error));
								}
							},
							(error) => fail(asError(error)),
						);
					} catch (error) {
						fail(asError(error));
					}
				});
			},
			dispose() {
				if (disposed) return;
				disposed = true;
				handlers.clear();
				for (const fail of pending) fail(new Error("Reader host is disposed."));
				pending.clear();
				if (api.receive === receive) api.receive = () => false;
			},
		};
		api.receive = receive;
		return host;
	};
	api.receive = () => false;
})();
