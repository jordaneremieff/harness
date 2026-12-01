import Foundation

/// Compares only the two trees named by the history row, even if the repository moves meanwhile.
@MainActor
struct WorkspaceCommitPreview {
    let file: NavigatorCommitFile
    var key: String { "commit:\(file.commit):\(file.path)" }
    var revision: String { String(file.commit.prefix(12)) }

    func detail(deleted: Bool = false) -> String {
        let label = deleted ? "Deleted in \(revision)" : "Commit \(revision)"
        return [label, file.path, file.subject].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    struct Result {
        let comparison: FileDiffStage.Comparison
        let deleted: Bool
    }

    func load(using api: any EditorAPI) async throws -> Result {
        let before: Blob
        if let parent = file.parent { before = try await read(parent, using: api) }
        else { before = .absent }
        let after = try await read(file.commit, using: api)
        if case .limited = before { return unavailable("The first parent exceeds the Git read limit.") }
        if case .limited = after { return unavailable("Commit \(revision) exceeds the Git read limit.") }
        guard let old = before.text else { return unavailable("The file text in the first parent is unavailable.") }
        guard let new = after.text else { return unavailable("The file text in commit \(revision) is unavailable.") }
        let deleted = before.exists && !after.exists
        if deleted && old.isEmpty {
            return unavailable("Deleted in \(revision). The file in the first parent had no text.", deleted: true)
        }
        let job = Task.detached(priority: .utility) { CodeChangeDiff.compare(base: old, current: new) }
        let model = await withTaskCancellationHandler(operation: { await job.value }, onCancel: { job.cancel() })
        try Task.checkCancellation()
        guard let model else { return unavailable("This comparison is too large to display.", deleted: deleted) }
        return Result(comparison: .ready(model), deleted: deleted)
    }

    private func unavailable(_ message: String, deleted: Bool = false) -> Result {
        Result(comparison: .unavailable(message), deleted: deleted)
    }

    private enum Blob {
        case textValue(String), absent, limited, unavailable

        var text: String? {
            switch self {
            case .textValue(let text): text
            case .absent: ""
            default: nil
            }
        }

        var exists: Bool {
            if case .textValue = self { return true }; return false
        }
    }

    private func read(_ commit: String, using api: any EditorAPI) async throws -> Blob {
        try Task.checkCancellation()
        let reply = try? await api.call("gitCommitText", ["prefix": file.prefix, "doc": file.path, "commit": commit])
        try Task.checkCancellation()
        guard let reply, reply["prefix"] as? String == file.prefix else { return .unavailable }
        switch (reply["state"] as? String, reply["text"] as? String) {
        case ("text", let text?): return .textValue(text)
        case ("absent", _): return .absent
        case ("limited", _): return .limited
        default: return .unavailable
        }
    }
}
