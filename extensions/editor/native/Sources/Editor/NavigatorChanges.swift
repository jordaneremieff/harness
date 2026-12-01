import Foundation

enum NavigatorChangeSource: String {
    case present, absent, unavailable
}

struct NavigatorDraftChange: Equatable {
    let repositoryPrefix: String
    let added: Int?
    let removed: Int?

    init(repositoryPrefix: String = "", added: Int? = nil, removed: Int? = nil) {
        self.repositoryPrefix = repositoryPrefix
        self.added = added
        self.removed = removed
    }
}

struct NavigatorChangeFile: Equatable {
    enum Status: String {
        case added, modified, deleted, untracked, conflicted, typeChanged

        var label: String {
            switch self {
            case .added: "Added"
            case .modified: "Modified"
            case .deleted: "Deleted"
            case .untracked: "Untracked"
            case .conflicted: "Conflicted"
            case .typeChanged: "Type changed"
            }
        }
    }

    let path: String
    let source: NavigatorChangeSource
    let status: Status?
    let added: Int?
    let removed: Int?
    let unsaved: Bool

    var detail: String {
        [status?.label, unsaved ? "Unsaved" : nil].compactMap { $0 }.joined(separator: " · ")
    }

    func applyingDraft(_ draft: NavigatorDraftChange?) -> Self {
        Self(path: path, source: draft == nil ? source : .present, status: status,
            added: draft?.added, removed: draft?.removed, unsaved: true)
    }
}

struct NavigatorChanges {
    let branch: String
    let prefix: String
    let isRepository: Bool
    let isLimited: Bool
    private let saved: [String: NavigatorChangeFile]

    init(_ fields: Fields) {
        branch = fields["branch"] as? String ?? ""
        prefix = fields["prefix"] as? String ?? ""
        isRepository = fields["repo"] as? Bool == true
        isLimited = fields["limited"] as? Bool == true
        let files: [NavigatorChangeFile] = (fields["files"] as? [Fields] ?? []).compactMap { item in
            guard let path = item["path"] as? String,
                  let status = (item["status"] as? String).flatMap(NavigatorChangeFile.Status.init(rawValue:)),
                  let source = (item["source"] as? String).flatMap(NavigatorChangeSource.init(rawValue:)) else { return nil }
            return NavigatorChangeFile(path: path, source: source, status: status,
                added: item["added"] as? Int, removed: item["removed"] as? Int, unsaved: false)
        }
        saved = Dictionary(files.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
    }

    func diskSource(at path: String) -> NavigatorChangeSource? { saved[path]?.source }

    func files(with drafts: [String: NavigatorDraftChange], unscopedPaths: Set<String>) -> [NavigatorChangeFile] {
        guard isRepository else { return [] }
        var result = saved
        for path in unscopedPaths {
            if let disk = saved[path] { result[path] = disk.applyingDraft(nil) }
        }
        for (path, draft) in drafts where draft.repositoryPrefix == prefix {
            if let disk = result[path] {
                result[path] = disk.applyingDraft(draft)
            } else if draft.added != 0 || draft.removed != 0 {
                result[path] = NavigatorChangeFile(path: path, source: .present, status: nil,
                    added: draft.added, removed: draft.removed, unsaved: true)
            }
        }
        return result.values.sorted { $0.path < $1.path }
    }
}
