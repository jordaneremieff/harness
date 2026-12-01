import Foundation

/// Comparison facts for shared drafts without a source editor in this pane.
@MainActor
final class WorkspaceClosedChanges {
    private enum Scope {
        case unresolved, outside, repository(NavigatorDraftChange)
    }

    private struct Entry {
        let revision: Int
        var scope: Scope = .unresolved
        var settled = false
    }

    private struct Counts: Sendable {
        let added: Int
        let removed: Int
    }

    private let api: any EditorAPI
    private let onChange: () -> Void
    private var entries: [String: Entry] = [:]
    private var order: [String] = []
    private var running: [String: Task<Void, Never>] = [:]
    private var stopped = false
    private(set) var drafts: [String: NavigatorDraftChange] = [:]
    /// Suppresses inapplicable disk counts without assigning the draft to an unknown repository.
    private(set) var unscopedPaths: Set<String> = []

    init(api: any EditorAPI, onChange: @escaping () -> Void) {
        self.api = api
        self.onChange = onChange
    }

    func update(documents: [Fields], excluding open: Set<String>) {
        guard !stopped else { return }
        var next: [String: Entry] = [:]
        order = []
        // State supplies bounded summaries in most recent dirty-revision order.
        for row in documents {
            guard row["dirty"] as? Bool == true, let path = row["doc"] as? String, !path.isEmpty,
                  !path.hasPrefix("scratch:"), !open.contains(path), next[path] == nil,
                  let revision = row["rev"] as? Int, revision > 0 else { continue }
            next[path] = entries[path].flatMap { $0.revision == revision ? $0 : nil } ?? Entry(revision: revision)
            order.append(path)
        }
        for (path, task) in running where entries[path]?.revision != next[path]?.revision { task.cancel() }
        entries = next
        publish()
        fill()
    }

    func invalidateBase(in prefixes: Set<String>? = nil) {
        guard !stopped else { return }
        for (path, entry) in entries {
            if let prefixes, case .repository(let draft) = entry.scope, !prefixes.contains(draft.repositoryPrefix) { continue }
            if prefixes != nil, case .outside = entry.scope { continue }
            running[path]?.cancel()
            entries[path] = Entry(revision: entry.revision)
        }
        publish()
        fill()
    }

    func stop() {
        stopped = true
        for task in running.values { task.cancel() }
        running.removeAll()
        entries.removeAll()
        order.removeAll()
        drafts.removeAll()
        unscopedPaths.removeAll()
    }

    private func publish() {
        var next: [String: NavigatorDraftChange] = [:]
        var unscoped: Set<String> = []
        for (path, entry) in entries {
            switch entry.scope {
            case .repository(let draft): next[path] = draft
            case .unresolved: unscoped.insert(path)
            case .outside: break
            }
        }
        guard next != drafts || unscoped != unscopedPaths else { return }
        drafts = next
        unscopedPaths = unscoped
        onChange()
    }

    private func fill() {
        guard !stopped else { return }
        for path in order {
            // A cancelled read still owns its slot until the request has returned.
            if running.count >= 2 { break }
            guard running[path] == nil, let entry = entries[path], !entry.settled else { continue }
            start(path, revision: entry.revision)
        }
    }

    private func start(_ path: String, revision: Int) {
        running[path] = Task { [weak self, api] in
            defer { self?.finish(path, revision: revision, cancelled: Task.isCancelled) }
            guard !Task.isCancelled else { return }
            let fields = try? await api.call("gitBase", ["doc": path])
            guard let base = self?.acceptBase(fields, path: path, revision: revision) else { return }
            guard !Task.isCancelled, let current = try? await api.call("read", ["doc": path]),
                  !Task.isCancelled, current["doc"] as? String == path, current["rev"] as? Int == revision,
                  current["dirty"] as? Bool == true, let text = current["text"] as? String else { return }
            let counts = await Self.compare(base: base, current: text)
            guard !Task.isCancelled, let counts else { return }
            self?.acceptCounts(counts, path: path, revision: revision)
        }
    }

    private func finish(_ path: String, revision: Int, cancelled: Bool) {
        running[path] = nil
        if !cancelled, entries[path]?.revision == revision { entries[path]?.settled = true }
        fill()
    }

    private func acceptBase(_ fields: Fields?, path: String, revision: Int) -> String? {
        guard !Task.isCancelled, entries[path]?.revision == revision else { return nil }
        let state = fields?["state"] as? String
        if state == "notRepository" {
            entries[path]?.scope = .outside
            publish()
            return nil
        }
        guard let prefix = fields?["prefix"] as? String else { return nil }
        entries[path]?.scope = .repository(NavigatorDraftChange(repositoryPrefix: prefix))
        publish()
        switch state {
        case "text": return fields?["text"] as? String
        case "absent": return ""
        default: return nil
        }
    }

    private func acceptCounts(_ counts: Counts, path: String, revision: Int) {
        guard let entry = entries[path], entry.revision == revision, case .repository(let draft) = entry.scope else { return }
        entries[path]?.scope = .repository(NavigatorDraftChange(repositoryPrefix: draft.repositoryPrefix,
            added: counts.added, removed: counts.removed))
        publish()
    }

    private nonisolated static func compare(base: String, current: String) async -> Counts? {
        let task = Task.detached(priority: .utility) { () -> Counts? in
            guard let diff = CodeChangeDiff.compare(base: base, current: current) else { return nil }
            return Counts(added: diff.added, removed: diff.removed)
        }
        return await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }
}
