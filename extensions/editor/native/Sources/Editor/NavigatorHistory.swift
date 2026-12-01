import Foundation

struct NavigatorCommit: Equatable {
    let id: String
    let rawSubject: String
    var subject: String { rawSubject.isEmpty ? "No commit subject" : rawSubject }
    let author: String
    let time: Date

    init?(_ data: Fields) {
        guard let id = Self.objectID(data["id"]), let subject = data["subject"] as? String,
              let author = data["author"] as? String, let seconds = data["time"] as? Int else { return nil }
        self.id = id
        rawSubject = subject
        self.author = author
        time = Date(timeIntervalSince1970: TimeInterval(seconds))
    }

    static func objectID(_ value: Any?) -> String? {
        guard let value = value as? String, [40, 64].contains(value.utf8.count),
              value.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        return value
    }
}

struct NavigatorCommitParent {
    let id: String?

    init?(_ data: Fields) {
        let reported = data["parent"]
        id = NavigatorCommit.objectID(reported)
        if reported != nil && id == nil { return nil }
    }
}

struct NavigatorCommitFile: Equatable {
    let prefix: String
    let commit: String
    let parent: String?
    let path: String
    let subject: String
}

struct NavigatorHistory {
    static let maximum = 300
    let doc: String?
    var prefix: String?
    private(set) var commits: [NavigatorCommit] = []
    private(set) var anchor: String?
    private(set) var next: Int?
    private(set) var limited = false
    var selectedCommit: NavigatorCommit?
    var parent: NavigatorCommitParent?

    mutating func accept(_ data: Fields, after offset: Int?) -> Bool {
        let reportedPrefix = data["prefix"] as? String
        let reportedAnchor = NavigatorCommit.objectID(data["anchor"])
        if let prefix, let reportedPrefix, prefix != reportedPrefix { return false }
        if offset != nil, (reportedPrefix != prefix || reportedAnchor != anchor) { return false }
        let records = data["commits"] as? [Fields] ?? []
        let parsed = records.compactMap(NavigatorCommit.init)
        let invalid = parsed.count != records.count || (!parsed.isEmpty && (reportedAnchor == nil || reportedPrefix == nil))
        guard !invalid else { return false }
        prefix = reportedPrefix
        anchor = reportedAnchor
        var seen = Set(commits.map(\.id))
        commits.append(contentsOf: parsed.filter { seen.insert($0.id).inserted }.prefix(Self.maximum - commits.count))
        limited = data["limited"] as? Bool == true
        next = (data["next"] as? Int).flatMap { $0 > (offset ?? 0) && anchor != nil ? $0 : nil }
        if commits.count >= Self.maximum || next.map({ $0 >= Self.maximum }) == true {
            limited = limited || next != nil
            next = nil
        }
        return true
    }
}
