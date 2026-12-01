import Foundation

/// Orders the hunks within a file and the paths within one working tree. It owns no UI state.
struct WorkspaceChangeOrder {
    struct Draft {
        let prefix: String?
        let hasChanges: Bool?
    }

    struct Candidate: Equatable {
        let path: String
        let source: NavigatorChangeSource
        let hasDraft: Bool
    }

    let forward: Bool

    init(_ direction: Int) { forward = direction > 0 }

    func edge(in model: CodeChangeDiff) -> CodeChangeHunk? { forward ? model.hunks.first : model.hunks.last }

    func next(in model: CodeChangeDiff, from id: CodeChangeHunkID?, line: Int?) -> CodeChangeHunk? {
        if let id {
            guard let index = model.index(of: id) else { return nil }
            let next = index + (forward ? 1 : -1)
            return model.hunks.indices.contains(next) ? model.hunks[next] : nil
        }
        guard let line else { return edge(in: model) }
        if let hunk = model.hunk(atLine: line) { return next(in: model, from: hunk.id, line: nil) }
        if forward { return model.hunks.first { $0.sourceLine > line } }
        return model.hunks.last { $0.sourceLine < line }
    }

    func next(in model: CodeChangeDiff, fromRow anchor: FileDiffRows.Anchor) -> CodeChangeHunk? {
        switch anchor {
        case .change(let id): return next(in: model, from: id, line: nil)
        case .context(let oldLine):
            if forward { return model.hunks.first { $0.oldLines.lowerBound > oldLine } }
            return model.hunks.last { $0.oldLines.lowerBound <= oldLine }
        }
    }

    func candidates(in changes: NavigatorChanges, after path: String, drafts: [String: Draft], includeDeleted: Bool) -> [Candidate] {
        let disk = changes.files(with: [:], unscopedPaths: [])
        var candidates: [String: Candidate] = [:]
        for file in disk where file.path != path {
            guard file.source != .unavailable, file.status != .conflicted,
                  includeDeleted || file.source != .absent,
                  (file.added ?? 0) > 0 || (file.removed ?? 0) > 0 else { continue }
            candidates[file.path] = Candidate(path: file.path, source: file.source, hasDraft: false)
        }
        for (doc, draft) in drafts where doc != path {
            guard changes.prefix.isEmpty || doc.hasPrefix(changes.prefix + "/") else { continue }
            candidates.removeValue(forKey: doc)
            guard draft.prefix == nil || draft.prefix == changes.prefix, draft.hasChanges != false else { continue }
            candidates[doc] = Candidate(path: doc, source: .present, hasDraft: true)
        }
        let ordered = candidates.values.sorted { forward ? $0.path < $1.path : $0.path > $1.path }
        let cut = ordered.firstIndex { forward ? $0.path > path : $0.path < path } ?? ordered.endIndex
        return Array(ordered[cut...]) + Array(ordered[..<cut])
    }
}
