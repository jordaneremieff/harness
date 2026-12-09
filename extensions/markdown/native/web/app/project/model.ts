(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	const REV = /^[A-Za-z0-9._/@^~{}-]{1,200}$/u;
	const FULL_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

	function validRev(value: string) {
		return REV.test(value) && !value.startsWith("-");
	}
	function relativePath(value: string) {
		if (!value || value.length > 4096 || value.startsWith("/")) return false;
		return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
	}

	// The tree: directories before files, each group by name without case and with numbers in
	// numeric order, then by exact name.
	const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
	function byName(a: ProjectTreeNode, b: ProjectTreeNode) {
		const dir = Number(b.kind === "dir") - Number(a.kind === "dir");
		if (dir) return dir;
		const order = collator.compare(a.name, b.name);
		if (order || a.name === b.name) return order;
		return a.name < b.name ? -1 : 1;
	}
	/** Adds an entry and the folders above it. A folder and a file of one path are two nodes. */
	function addNode(tree: ProjectTree, entry: ProjectEntry): number {
		const map = entry.kind === "dir" ? tree.folders : tree.index,
			known = map.get(entry.path);
		if (known !== undefined) return known;
		const cut = entry.path.lastIndexOf("/"),
			parentPath = cut < 0 ? "" : entry.path.slice(0, cut);
		// A listing cut at its limit can name a file whose directory it did not reach.
		const parent = parentPath ? addNode(tree, { path: parentPath, kind: "dir" }) : -1;
		const node: ProjectTreeNode = {
			path: entry.path,
			lower: entry.path.toLowerCase(),
			name: entry.path.slice(cut + 1),
			kind: entry.kind,
			depth: 0,
			parent,
			children: [],
		};
		if (entry.size !== undefined) node.size = entry.size;
		if (entry.status !== undefined) node.status = entry.status;
		const index = attach(tree, node);
		map.set(entry.path, index);
		return index;
	}
	/** Adds a node under its parent, at the parent's depth plus one, and returns its index. */
	function attach(tree: ProjectTree, node: ProjectTreeNode) {
		node.depth = node.parent < 0 ? 0 : tree.nodes[node.parent].depth + 1;
		const index = tree.nodes.push(node) - 1;
		(node.parent < 0 ? tree.roots : tree.nodes[node.parent].children).push(index);
		return index;
	}
	/**
	 * The tree of a listing. With `compact`, a folder whose only child is a folder shares one node
	 * with it, named by the chain ('a/b/c'); the node takes the deepest folder's path and lists the
	 * chain's paths, and every folder of the chain finds it among the folders.
	 */
	function buildTree(entries: ProjectEntry[], compact = false): ProjectTree {
		const tree: ProjectTree = { nodes: [], roots: [], index: new Map(), folders: new Map() };
		for (const entry of entries) addNode(tree, entry);
		const order = (list: number[]) => list.sort((a, b) => byName(tree.nodes[a], tree.nodes[b]));
		order(tree.roots);
		for (const node of tree.nodes) if (node.children.length > 1) order(node.children);
		return compact ? compacted(tree) : tree;
	}
	function soleFolder(tree: ProjectTree, node: ProjectTreeNode) {
		const only = node.children.length === 1 ? tree.nodes[node.children[0]] : undefined;
		return node.kind === "dir" && only?.kind === "dir" ? only : undefined;
	}
	/** A node and the single folders below it, one under the other. */
	function chainFrom(full: ProjectTree, first: number) {
		const chain = [full.nodes[first]];
		for (let next = soleFolder(full, chain[0]); next; next = soleFolder(full, next)) chain.push(next);
		return chain;
	}
	function compacted(full: ProjectTree): ProjectTree {
		const tree: ProjectTree = { nodes: [], roots: [], index: new Map(), folders: new Map() };
		const place = (first: number, parent: number) => {
			const chain = chainFrom(full, first),
				node = chain[chain.length - 1];
			const copy: ProjectTreeNode = { ...node, name: chain.map((link) => link.name).join("/"), parent, children: [] };
			if (chain.length > 1) copy.chain = chain.map((link) => link.path);
			const at = attach(tree, copy);
			for (const link of chain) (node.kind === "dir" ? tree.folders : tree.index).set(link.path, at);
			for (const child of node.children) place(child, at);
		};
		for (const root of full.roots) place(root, -1);
		return tree;
	}

	// The filter: whitespace separates fragments, and every fragment must match the path, in any
	// order. A fragment matches where the path contains it, or where one path component holds its
	// letters in order, so "ctrl" finds "controller.ts".
	function filterTerms(query: string) {
		return query.toLowerCase().split(/\s+/u).filter(Boolean);
	}
	/** Whether the text holds the term's characters in order, by code point. */
	function inOrder(text: string, term: string) {
		const letters = [...term];
		let at = 0;
		for (const char of text) if (char === letters[at] && ++at === letters.length) return true;
		return false;
	}
	function fragment(lower: string, term: string) {
		return lower.includes(term) || (!term.includes("/") && lower.split("/").some((part) => inOrder(part, term)));
	}
	function matches(lower: string, terms: string[]) {
		return terms.every((term) => fragment(lower, term));
	}
	/** Whether a folder is open. A chain of folders is toggled when any folder of it is. */
	function isOpen(node: ProjectTreeNode, view: ProjectTreeView) {
		if (node.kind !== "dir") return false;
		if (view.terms.length) return !view.collapsed.has(node.path);
		const toggled = (node.chain ?? [node.path]).some((path) => view.toggled.has(path));
		return view.openFolders !== toggled;
	}
	/** Marks each matching file and link, and every directory above one. */
	function shown(tree: ProjectTree, terms: string[]) {
		const marks = new Uint8Array(tree.nodes.length);
		tree.nodes.forEach((node, index) => {
			if (node.kind === "dir" || !matches(node.lower, terms)) return;
			for (let at = index; at >= 0 && !marks[at]; at = tree.nodes[at].parent) marks[at] = 1;
		});
		return marks;
	}
	function visibleRows(tree: ProjectTree, view: ProjectTreeView): ProjectTreeRow[] {
		const rows: ProjectTreeRow[] = [],
			marks = view.terms.length ? shown(tree, view.terms) : null;
		const stack = [...tree.roots].reverse();
		while (stack.length) {
			const index = stack.pop() as number,
				node = tree.nodes[index];
			if (marks && !marks[index]) continue;
			const open = isOpen(node, view);
			rows.push({ node: index, depth: node.depth, open });
			if (open) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
		}
		return rows;
	}
	/** The files in the order the tree shows them with every folder open, among the filter's matches. */
	function fileOrder(tree: ProjectTree, terms: string[]) {
		const open: ProjectTreeView = { openFolders: true, toggled: new Set(), collapsed: new Set(), terms };
		const out: string[] = [];
		for (const row of visibleRows(tree, open))
			if (tree.nodes[row.node].kind !== "dir") out.push(tree.nodes[row.node].path);
		return out;
	}
	/**
	 * The file after or before one in the tree's order, among the filter's matches. The file need
	 * not match: the step starts from its place in the full order.
	 */
	function stepFile(tree: ProjectTree, terms: string[], from: string, direction: 1 | -1) {
		const all = fileOrder(tree, []),
			matched = terms.length ? new Set(fileOrder(tree, terms)) : null;
		for (let at = all.indexOf(from) + direction; at >= 0 && at < all.length; at += direction)
			if (!matched || matched.has(all[at])) return all[at];
		return undefined;
	}
	/** Whether native counted a changed file's lines, or found it binary. */
	function counted(file: ProjectChangedFile) {
		return file.added !== undefined || file.removed !== undefined || file.binary === true;
	}
	/** One file's share of its folders' sums. */
	function fileSum(file: ProjectChangedFile, reviewed: boolean): ProjectFolderSum {
		return {
			added: file.added ?? 0,
			removed: file.removed ?? 0,
			files: 1,
			reviewed: reviewed ? 1 : 0,
			uncounted: counted(file) ? 0 : 1,
		};
	}
	function addSum(sum: ProjectFolderSum, own: ProjectFolderSum) {
		for (const key of Object.keys(own) as (keyof ProjectFolderSum)[]) sum[key] += own[key];
	}
	/**
	 * The sums of each folder's changed files: added and removed lines, files, files marked
	 * reviewed, and files whose lines native did not count, which the sums leave out. A file node's
	 * own entry stays zero.
	 */
	function folderSums(
		tree: ProjectTree,
		files: ProjectChangedFile[],
		reviewed: (path: string) => boolean,
	): ProjectFolderSum[] {
		const sums = tree.nodes.map(() => ({ added: 0, removed: 0, files: 0, reviewed: 0, uncounted: 0 }));
		for (const file of files) {
			const index = tree.index.get(file.path),
				own = fileSum(file, reviewed(file.path));
			if (index === undefined) continue;
			for (let at = tree.nodes[index].parent; at >= 0; at = tree.nodes[at].parent) addSum(sums[at], own);
		}
		return sums;
	}
	function parentRow(tree: ProjectTree, rows: ProjectTreeRow[], active: number) {
		const parent = tree.nodes[rows[active].node].parent;
		if (parent < 0) return null;
		for (let i = active - 1; i >= 0; i--) if (rows[i].node === parent) return { move: i };
		return null;
	}
	function horizontal(tree: ProjectTree, rows: ProjectTreeRow[], active: number, key: string): ProjectTreeAction {
		const row = rows[active],
			node = tree.nodes[row.node];
		if (key === "ArrowRight") {
			if (node.kind !== "dir") return null;
			if (!row.open) return { expand: node.path };
			return rows[active + 1]?.depth > row.depth ? { move: active + 1 } : null;
		}
		if (row.open) return { collapse: node.path };
		return parentRow(tree, rows, active);
	}
	function vertical(rows: ProjectTreeRow[], active: number, key: string, page: number): ProjectTreeAction {
		const last = rows.length - 1,
			steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page };
		if (key === "Home") return { move: 0 };
		if (key === "End") return { move: last };
		return { move: Math.max(0, Math.min(last, active + steps[key])) };
	}
	const VERTICAL = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"]);
	/** The tree keys: Up and Down move, Right expands or enters, Left collapses or goes up, Enter opens, and typing filters. */
	function treeKey(
		tree: ProjectTree,
		rows: ProjectTreeRow[],
		active: number,
		key: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean },
		page = 10,
	): ProjectTreeAction {
		if (key.metaKey || key.ctrlKey || key.altKey || !(rows.length || key.key.length === 1)) return null;
		if (key.key.length === 1 && key.key !== " ") return { filter: key.key };
		const at = Math.max(0, Math.min(rows.length - 1, active));
		if (VERTICAL.has(key.key)) return vertical(rows, at, key.key, page);
		if (key.key === "ArrowRight" || key.key === "ArrowLeft") return horizontal(tree, rows, at, key.key);
		return key.key === "Enter" ? enter(tree, rows[at]) : null;
	}
	function enter(tree: ProjectTree, row: ProjectTreeRow): ProjectTreeAction {
		const node = tree.nodes[row.node];
		if (node.kind !== "dir") return { open: node.path };
		return row.open ? { collapse: node.path } : { expand: node.path };
	}
	function ancestors(path: string) {
		const parts = path.split("/"),
			out: string[] = [];
		for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
		return out;
	}

	// Revisions in words: a full id reads as its short form, a typed name as typed.
	function shortRev(rev: string) {
		return FULL_ID.test(rev) ? rev.slice(0, 7) : rev;
	}
	function sideName(typed: string, side: ProjectSide | undefined) {
		if (!FULL_ID.test(typed)) return typed;
		return side?.label && !FULL_ID.test(side.label) ? side.label : shortRev(typed);
	}
	/** The state of the shown view in words, for the place line. */
	function placeState(subject: ProjectSubject, resolved?: ProjectCompareReply["resolved"]) {
		if (subject.view === "files") return "Read-only";
		const compare = subject.compare ?? { kind: "uncommitted" };
		switch (compare.kind) {
			case "uncommitted":
				return "Uncommitted";
			case "staged":
				return "Staged";
			case "unstaged":
				return "Not staged";
			case "commit":
				return `${shortRev(resolved?.head.id ?? compare.rev)} against parent`;
			case "range":
				return `${sideName(compare.base, resolved?.base)}..${sideName(compare.head, resolved?.head)}`;
			case "branch":
				return `Branch ${sideName(compare.head, resolved?.head)} against ${sideName(compare.base, undefined)}`;
		}
	}
	/** The comparison with the full ids that native resolved, which every later request uses. */
	function resolvedCompare(compare: ProjectCompare, resolved: ProjectCompareReply["resolved"]): ProjectCompare {
		const base = resolved.base.id,
			head = resolved.head.id;
		if (compare.kind === "commit") return { kind: "commit", rev: head ?? compare.rev };
		if (compare.kind === "range" || compare.kind === "branch")
			return { kind: compare.kind, base: base ?? compare.base, head: head ?? compare.head };
		return { kind: compare.kind };
	}
	/**
	 * The picker's name for the shown comparison. A commit reads as its short id and subject; a
	 * range or a branch reads as the place line does.
	 */
	function pickLabel(
		compare: ProjectCompare,
		resolved: ProjectCompareReply["resolved"] | undefined,
		commits: { id: string; short: string; subject: string }[],
	) {
		if (compare.kind !== "commit") return placeState({ root: "/", view: "changes", compare }, resolved);
		const id = resolved?.head.id ?? compare.rev,
			known = commits.find((commit) => commit.id === id);
		return known ? `${known.short} ${known.subject}` : shortRev(id);
	}
	function compareLabel(compare: ProjectCompare) {
		return placeState({ root: "/", view: "changes", compare });
	}
	function sameCompare(a: ProjectCompare | undefined, b: ProjectCompare | undefined) {
		return JSON.stringify(a ?? { kind: "uncommitted" }) === JSON.stringify(b ?? { kind: "uncommitted" });
	}

	// Syntax colour. The language comes from native, else the file extension, else the text.
	function languageFor(path: string, given: string, text: string, syntax: ProjectSyntax) {
		if (given && syntax.supports(given)) return given;
		const name = path.slice(path.lastIndexOf("/") + 1),
			dot = name.lastIndexOf("."),
			extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
		if (extension && syntax.supports(extension)) return extension;
		return syntax.detect(text.slice(0, 64 * 1024));
	}
	const WHOLE = 200_000;
	function splitLines(tokens: ProjectToken[]) {
		const lines: ProjectToken[][] = [[]];
		for (const token of tokens) {
			const parts = token.text.split("\n");
			parts.forEach((part, index) => {
				if (index) lines.push([]);
				if (part) lines[lines.length - 1].push(token.kind ? { text: part, kind: token.kind } : { text: part });
			});
		}
		return lines;
	}
	/**
	 * Tokens of each line. Text up to the limit is coloured as one, so a comment or string that spans
	 * lines keeps its colour; a longer text is coloured line by line, which stays fast.
	 */
	function tokenLines(text: string, language: string, syntax: ProjectSyntax): ProjectToken[][] {
		if (!language) return text.split("\n").map((line) => (line ? [{ text: line }] : []));
		if (text.length <= WHOLE) return splitLines(syntax.tokens(text, language));
		return text.split("\n").map((line) => (line ? syntax.tokens(line, language) : []));
	}
	/** Splits syntax tokens at the bounds of changed words, so each piece has one colour and one tint. */
	function segments(tokens: ProjectToken[], words: [number, number][] = []): ProjectSegment[] {
		const out: ProjectSegment[] = [],
			cuts = [...new Set(words.flat())].sort((a, b) => a - b);
		const inWord = (at: number) => words.some(([start, end]) => at >= start && at < end);
		let offset = 0;
		for (const token of tokens) {
			const end = offset + token.text.length,
				points = [offset, ...cuts.filter((cut) => cut > offset && cut < end), end];
			for (let i = 0; i + 1 < points.length; i++) {
				const piece: ProjectSegment = {
					text: token.text.slice(points[i] - offset, points[i + 1] - offset),
					word: inWord(points[i]),
				};
				if (token.kind) piece.kind = token.kind;
				out.push(piece);
			}
			offset = end;
		}
		return out;
	}
	function rowSide(row: ProjectDiffRow): "old" | "new" {
		return row.kind === "removed" ? "old" : "new";
	}
	function rowNumber(row: ProjectDiffRow) {
		return row.kind === "removed" ? row.old : row.new;
	}
	/** Runs of consecutive lines of one side, so syntax colour follows each side's own text. */
	function runs(rows: ProjectDiffRow[], side: "old" | "new") {
		const out: number[][] = [];
		let run: number[] = [];
		rows.forEach((row, index) => {
			const member = row.kind === "context" || row.kind === (side === "old" ? "removed" : "added");
			if (member) run.push(index);
			if (row.kind === "gap" && run.length) {
				out.push(run);
				run = [];
			}
		});
		if (run.length) out.push(run);
		return out;
	}
	function diffTokens(rows: ProjectDiffRow[], language: string, syntax: ProjectSyntax) {
		const tokens: ProjectToken[][] = rows.map((row) => (row.text ? [{ text: row.text }] : []));
		for (const side of ["old", "new"] as const)
			for (const run of runs(rows, side)) {
				const lines = tokenLines(run.map((index) => rows[index].text).join("\n"), language, syntax);
				run.forEach((index, at) => {
					if (rowSide(rows[index]) === side) tokens[index] = lines[at] ?? [];
				});
			}
		return tokens;
	}
	function lastOld(rows: ProjectDiffRow[], from: number, step: 1 | -1) {
		for (let i = from; i >= 0 && i < rows.length; i += step) {
			const old = rows[i].old;
			if (old !== undefined && rows[i].kind !== "gap") return old;
		}
		return step < 0 ? 0 : Number.POSITIVE_INFINITY;
	}
	/** The unchanged lines that a gap stands for, taken from the full-context diff of the same file. */
	function gapRows(rows: ProjectDiffRow[], gap: number, full: ProjectDiffRow[]) {
		const before = lastOld(rows, gap - 1, -1),
			after = lastOld(rows, gap + 1, 1);
		return full.filter((row) => row.kind === "context" && row.old !== undefined && row.old > before && row.old < after);
	}
	/** The next or previous hunk from a position, by the ordered starts of the hunks; -1 when there is none. */
	function hunkTarget(tops: number[], position: number, direction: 1 | -1) {
		if (direction > 0) return tops.findIndex((top) => top > position);
		return tops.findLastIndex((top) => top < position);
	}
	/** The line with the same text nearest to the old number, else the line with the nearest number. */
	function findAnchor(lines: ProjectLine[], anchor: Pick<ProjectAnchor, "number" | "text">) {
		let best = -1,
			bestSame = false,
			bestDistance = Number.POSITIVE_INFINITY;
		lines.forEach((line, index) => {
			const same = line.text === anchor.text,
				distance = Math.abs(line.number - anchor.number);
			if ((same && !bestSame) || (same === bestSame && distance < bestDistance)) {
				best = index;
				bestSame = same;
				bestDistance = distance;
			}
		});
		return best;
	}
	function diffLines(rows: ProjectDiffRow[], side: "old" | "new") {
		const out: (ProjectLine & { row: number })[] = [];
		rows.forEach((row, index) => {
			const number = side === "old" ? row.old : row.new;
			if (row.kind !== "gap" && number !== undefined && (side === "new" || row.kind === "removed"))
				out.push({ number, text: row.text, row: index });
		});
		return out;
	}
	function isReviewed(items: ProjectReviewedItem[], path: string, oldDigest: string, newDigest: string) {
		return items.some((item) => item.path === path && item.oldDigest === oldDigest && item.newDigest === newDigest);
	}
	// The last two components stay whole; the folders before them give way with an ellipsis.
	function elide(path: string) {
		const parts = path.split("/"),
			keep = Math.min(2, parts.length),
			end = parts.slice(-keep).join("/"),
			cut = Math.max(0, path.length - end.length - (parts.length > keep ? 1 : 0));
		return { head: path.slice(0, cut), end: path.slice(cut) };
	}
	const STATUS: Record<ProjectChangedFile["status"], string> = {
		A: "Added",
		M: "Modified",
		D: "Deleted",
		R: "Renamed",
		T: "Type changed",
	};
	function statusWord(status: ProjectChangedFile["status"]) {
		return STATUS[status];
	}
	/** Literal matches without case in each line, at most 10,000. */
	function find(lines: string[], query: string) {
		const out: { line: number; start: number; end: number }[] = [],
			needle = query.toLowerCase();
		if (!needle) return out;
		for (let line = 0; line < lines.length && out.length < 10_000; line++) {
			const text = lines[line].toLowerCase();
			for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length))
				out.push({ line, start: at, end: at + needle.length });
		}
		return out;
	}

	/** A file that the document reader opens: Markdown by its extension. */
	function isMarkdown(path: string) {
		return /\.(?:md|markdown|mdown|mkd)$/iu.test(path);
	}

	api.projectModel = {
		isMarkdown,
		validRev,
		relativePath,
		buildTree,
		filterTerms,
		matches,
		visibleRows,
		isOpen,
		fileOrder,
		stepFile,
		counted,
		folderSums,
		treeKey,
		ancestors,
		placeState,
		shortRev,
		resolvedCompare,
		compareLabel,
		pickLabel,
		sameCompare,
		languageFor,
		tokenLines,
		segments,
		diffTokens,
		rowNumber,
		rowSide,
		gapRows,
		hunkTarget,
		findAnchor,
		diffLines,
		isReviewed,
		elide,
		statusWord,
		find,
	};
})();
