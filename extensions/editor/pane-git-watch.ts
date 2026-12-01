const REPOSITORIES = 32;
const DOCUMENTS = 2048;
const RECENT_MS = 30_000;
const REPO_BATCH = 4;
const FILE_BATCH = 64;

type Repository = {
	read: () => Promise<string>;
	baseline: Promise<string>;
	stamp?: string;
	touched: number;
};
type Association = { prefix: string; touched: number };
type Changes = Association & { files: Map<string, string | undefined>; offset: number };

// The pane's existing scan owns the clock. Only a query that resolves a repository can register it.
export class PaneGitWatch {
	#repos = new Map<string, Repository>();
	#docs = new Map<string, Association>();
	#open = new Set<string>();
	#changesOpen = false;
	#changes?: Changes;
	#changesRequest = 0;
	#offset = 0;
	#pending = new Set<string>();
	#stopped = false;

	setWatches(docs: Set<string>, changes: boolean): void {
		this.#open = docs;
		if (changes === this.#changesOpen) return;
		this.#changesOpen = changes;
		if (!changes) {
			this.#changesRequest++;
			this.#changes = undefined;
		}
	}

	async observeDoc(doc: string, prefix: string, read: Repository["read"]): Promise<void> {
		if (this.#stopped) return;
		if (!this.#docs.has(doc) && this.#docs.size >= DOCUMENTS) {
			const spare = [...this.#docs.keys()].find((path) => !this.#open.has(path));
			if (spare === undefined) return;
			this.#docs.delete(spare);
		}
		this.#docs.set(doc, { prefix, touched: performance.now() });
		await this.observe(prefix, read);
	}

	beginChanges(): number {
		return ++this.#changesRequest;
	}

	async observeChanges(request: number, prefix: string, read: Repository["read"]): Promise<void> {
		if (this.#stopped || request !== this.#changesRequest) return;
		if (this.#changes?.prefix !== prefix)
			this.#changes = { prefix, touched: performance.now(), files: new Map(), offset: 0 };
		await this.observe(prefix, read);
	}

	finishChanges(request: number, prefix: string | undefined, files: Map<string, string | undefined>): void {
		if (this.#stopped || request !== this.#changesRequest) return;
		this.#changes = prefix === undefined ? undefined : { prefix, touched: performance.now(), files, offset: 0 };
	}

	fileChanged(path: string): void {
		const prefix = this.#docs.get(path)?.prefix;
		if (prefix !== undefined && this.#open.has(path) && this.#repos.has(prefix)) this.#pending.add(prefix);
	}

	prefixes(): string[] {
		const active = new Set<string>();
		if (this.#changesOpen && this.#changes) active.add(this.#changes.prefix);
		for (const doc of this.#open) {
			const prefix = this.#docs.get(doc)?.prefix;
			if (prefix !== undefined && this.#repos.has(prefix)) active.add(prefix);
		}
		return [...active].sort();
	}

	async scan(stamp: (path: string) => string | undefined): Promise<string[]> {
		if (this.#stopped) return [];
		this.expire();
		const active = this.prefixes();
		const changed = this.#pending;
		this.#pending = new Set();
		this.scanFiles(stamp, changed);
		const width = Math.min(active.length, REPO_BATCH);
		const offset = active.length ? this.#offset % active.length : 0;
		for (let index = 0; index < width; index++) {
			if (this.#stopped) return [];
			const prefix = active[(offset + index) % active.length];
			if (await this.scanRepo(prefix)) changed.add(prefix);
		}
		this.#offset = offset + width;
		return this.#stopped ? [] : this.prefixes().filter((prefix) => changed.has(prefix));
	}

	stop(): void {
		this.#stopped = true;
		this.#repos.clear();
		this.#docs.clear();
		this.#open.clear();
		this.#pending.clear();
		this.#changes = undefined;
	}

	private async observe(prefix: string, read: Repository["read"]): Promise<void> {
		const existing = this.#repos.get(prefix);
		if (existing) {
			existing.touched = performance.now();
			await existing.baseline;
			return;
		}
		if (this.#repos.size >= REPOSITORIES) {
			const active = new Set(this.prefixes());
			const spare = [...this.#repos].find(([key, repo]) => repo.stamp !== undefined && !active.has(key))?.[0];
			if (spare === undefined) return;
			this.#repos.delete(spare);
		}
		const entry: Repository = { read, baseline: read(), touched: performance.now() };
		this.#repos.set(prefix, entry);
		entry.stamp = await entry.baseline;
	}

	private expire(): void {
		const cutoff = performance.now() - RECENT_MS;
		for (const [path, doc] of this.#docs) {
			if (doc.touched < cutoff && !this.#open.has(path)) this.#docs.delete(path);
		}
		if (!this.#changesOpen && this.#changes && this.#changes.touched < cutoff) this.#changes = undefined;
		const active = new Set(this.prefixes());
		for (const [prefix, repo] of this.#repos) {
			if (repo.stamp !== undefined && repo.touched < cutoff && !active.has(prefix)) this.#repos.delete(prefix);
		}
	}

	private async scanRepo(prefix: string): Promise<boolean> {
		const repo = this.#repos.get(prefix);
		if (repo?.stamp === undefined) return false;
		const next = await repo.read();
		if (this.#repos.get(prefix) !== repo || next === repo.stamp) return false;
		repo.stamp = next;
		return true;
	}

	private scanFiles(stamp: (path: string) => string | undefined, changed: Set<string>): void {
		const scope = this.#changes;
		if (!this.#changesOpen || !scope) return;
		const files = [...scope.files.entries()].slice(scope.offset, scope.offset + FILE_BATCH);
		scope.offset = scope.offset + FILE_BATCH < scope.files.size ? scope.offset + FILE_BATCH : 0;
		for (const [path, before] of files) {
			const after = stamp(path);
			if (before === after) continue;
			scope.files.set(path, after);
			changed.add(scope.prefix);
		}
	}
}
