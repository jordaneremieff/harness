import Foundation
import MarkdownCore

/// Per-pane project repository cache and bridge request handler shared by the document page and
/// the project page. Every `project*` request goes through this service.
@MainActor
final class ProjectService {
    struct ServiceError: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    let stateDirectory: URL
    private var repositories: [String: ProjectRepository] = [:]

    init(stateDirectory: URL) {
        self.stateDirectory = stateDirectory
    }

    func cachedRepository(for root: String) -> ProjectRepository? {
        guard let canonical = ProjectRepository.canonical(root) else { return nil }
        return repositories[canonical]
    }

    func repository(for root: String) async throws -> ProjectRepository {
        guard let canonical = ProjectRepository.canonical(root) else {
            throw ServiceError("\(root) is not a folder.")
        }
        if let existing = repositories[canonical] { return existing }
        let opened = try await Task.detached(priority: .userInitiated) {
            try ProjectRepository.open(canonical)
        }.value
        repositories[canonical] = opened
        return opened
    }

    func repositoryWithGit(for root: String) async throws -> ProjectRepository {
        let repo = try await repository(for: root)
        guard repo.git != nil else {
            throw ServiceError(repo.gitReason ?? ProjectError.notRepository.description)
        }
        return repo
    }

    /// Resolves typed revisions in a comparison to full commit IDs when the folder is a git repo.
    func resolveCompare(_ compare: ProjectCompare, root: String) async -> ProjectCompare {
        guard let repo = try? await repository(for: root), repo.git != nil else { return compare }
        return (await Task.detached(priority: .userInitiated) { try? repo.resolve(compare) }.value)?.resolved ?? compare
    }

    // MARK: - Typed operations

    func tree(root: String, folder: String? = nil) async throws -> (entries: [ProjectTreeEntry], truncated: Bool) {
        let repo = try await repository(for: root)
        return try await Task.detached(priority: .userInitiated) {
            if let folder { return try repo.children(of: folder) }
            return try repo.tree()
        }.value
    }

    func file(root: String, path: String, side: String = "worktree") async throws -> ProjectFileView {
        let repo = side == "worktree" ? try await repository(for: root) : try await repositoryWithGit(for: root)
        return try await Task.detached(priority: .userInitiated) {
            try repo.file(path, side: side)
        }.value
    }

    func compare(root: String, compare: ProjectCompare) async throws -> ProjectComparison {
        let repo = try await repositoryWithGit(for: root)
        return try await Task.detached(priority: .userInitiated) {
            try repo.compare(compare)
        }.value
    }

    func diff(root: String, compare: ProjectCompare, path: String, oldPath: String? = nil, context: Int? = 3) async throws -> ProjectDiff.Result {
        let repo = try await repositoryWithGit(for: root)
        return try await Task.detached(priority: .userInitiated) {
            try repo.diff(try repo.resolve(compare), path: path, oldPath: oldPath, context: context)
        }.value
    }

    func token(root: String, compare: ProjectCompare) async throws -> String {
        let repo = try await repositoryWithGit(for: root)
        return try await Task.detached(priority: .userInitiated) {
            try repo.token(compare)
        }.value
    }

    func log(root: String) async throws -> (commits: [GitListing.Commit], branch: String?, defaultBase: String?) {
        let repo = try await repositoryWithGit(for: root)
        return try await Task.detached(priority: .userInitiated) {
            (try repo.log(), repo.branch(), repo.defaultBase())
        }.value
    }

    func reviewed(root: String, compare: ProjectCompare) async throws -> [ProjectReviewedStore.Item] {
        let repo = try await repository(for: root)
        let key = (try? await Task.detached(priority: .userInitiated) { try repo.resolve(compare) }.value)?.resolved ?? compare
        let store = ProjectReviewedStore(directory: stateDirectory, root: repo.root)
        return await Task.detached(priority: .userInitiated) { store.items(for: key) }.value
    }

    func setReviewed(root: String, compare: ProjectCompare, path: String, oldDigest: String, newDigest: String, reviewed: Bool) async throws -> Bool {
        let repo = try await repository(for: root)
        let key = (try? await Task.detached(priority: .userInitiated) { try repo.resolve(compare) }.value)?.resolved ?? compare
        let store = ProjectReviewedStore(directory: stateDirectory, root: repo.root)
        do {
            try await Task.detached(priority: .userInitiated) {
                try store.set(key, path: path, oldDigest: oldDigest, newDigest: newDigest, reviewed: reviewed)
            }.value
            return true
        } catch {
            return false
        }
    }

    // MARK: - Bridge dispatch

    /// Handles a `project*` bridge message for `root`. Returns nil when the message is not a
    /// project request handled by the shared service.
    func handle(_ message: [String: Any], root: String) async throws -> [String: Any]? {
        guard let type = message["type"] as? String else { return nil }
        switch type {
        case "projectTree":
            let result = try await tree(root: root, folder: message["path"] as? String)
            return ["entries": result.entries.map(\.json), "truncated": result.truncated]
        case "projectFile":
            guard let path = message["path"] as? String else { throw ServiceError("The file path is missing.") }
            let side = message["side"] as? String ?? "worktree"
            return try await file(root: root, path: path, side: side).json
        case "projectCompare":
            guard let target = ProjectCompare(json: message["compare"]) else { throw ServiceError("The comparison is invalid.") }
            let comparison = try await compare(root: root, compare: target)
            return ["resolved": comparison.resolved.json, "files": comparison.files.map(\.json),
                    "truncated": comparison.truncated, "token": comparison.token]
        case "projectDiff":
            guard let target = ProjectCompare(json: message["compare"]), let path = message["path"] as? String else {
                throw ServiceError("The comparison is invalid.")
            }
            let oldPath = message["oldPath"] as? String
            let context: Int? = message["context"] as? String == "full" ? nil : (message["context"] as? Int ?? 3)
            return try await diff(root: root, compare: target, path: path, oldPath: oldPath, context: context).json
        case "projectToken":
            guard let target = ProjectCompare(json: message["compare"]) else { throw ServiceError("The comparison is invalid.") }
            return ["token": try await token(root: root, compare: target)]
        case "projectLog":
            let result = try await log(root: root)
            var reply: [String: Any] = ["commits": result.commits.map {
                ["id": $0.id, "short": $0.short, "subject": $0.subject, "time": $0.time]
            }]
            if let branch = result.branch { reply["branch"] = branch }
            if let base = result.defaultBase { reply["defaultBase"] = base }
            return reply
        case "projectReviewed":
            guard let target = ProjectCompare(json: message["compare"]) else { throw ServiceError("The comparison is invalid.") }
            let items = try await reviewed(root: root, compare: target)
            return ["items": items.map { ["path": $0.path, "oldDigest": $0.oldDigest, "newDigest": $0.newDigest] }]
        case "projectSetReviewed":
            guard let target = ProjectCompare(json: message["compare"]),
                  let path = message["path"] as? String,
                  let oldDigest = message["oldDigest"] as? String,
                  let newDigest = message["newDigest"] as? String,
                  let flag = message["reviewed"] as? Bool else {
                throw ServiceError("The Reviewed mark is invalid.")
            }
            let stored = try await setReviewed(root: root, compare: target, path: path, oldDigest: oldDigest, newDigest: newDigest, reviewed: flag)
            return ["stored": stored]
        default:
            return nil
        }
    }
}
