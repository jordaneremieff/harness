import Foundation

/// The comparison of a project page as stored in a code comment: its kind and the revisions as
/// the page named them.
extension ProjectCompare: Codable {
    private enum Keys: String, CodingKey { case kind, rev, base, head }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        var fields: [String: Any] = ["kind": try container.decode(String.self, forKey: .kind)]
        for key in [Keys.rev, .base, .head] {
            if let value = try container.decodeIfPresent(String.self, forKey: key) { fields[key.rawValue] = value }
        }
        guard let value = ProjectCompare(json: fields), Set(fields.keys) == Set(value.json.keys) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "The comparison is invalid."))
        }
        self = value
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Keys.self)
        try container.encode(kind, forKey: .kind)
        switch self {
        case .uncommitted, .staged, .unstaged: break
        case .commit(let rev): try container.encode(rev, forKey: .rev)
        case .range(let base, let head), .branch(let base, let head):
            try container.encode(base, forKey: .base)
            try container.encode(head, forKey: .head)
        }
    }

    /// The comparison as the message to the agent names it.
    public var words: String {
        func short(_ rev: String) -> String { GitRevision.isObjectId(rev) ? String(rev.prefix(7)) : rev }
        switch self {
        case .uncommitted: return "Uncommitted"
        case .staged: return "Staged"
        case .unstaged: return "Unstaged"
        case .commit(let rev): return "commit \(short(rev)) against its parent"
        case .range(let base, let head): return "\(short(base))..\(short(head))"
        case .branch(let base, let head): return "\(short(base))...\(short(head)) from the merge base"
        }
    }
}

/// The lines of one side of a project file that a comment is about, with the digest of that
/// side's whole content when the comment was written. A comment stays on its lines only while
/// the side keeps that digest.
public struct CodeAnchor: Codable, Equatable, Sendable {
    public enum Subject: String, Codable, Sendable { case file, compare }
    public enum Side: String, Codable, Sendable { case old, new, file }

    public static let quoteBytes = 8192
    public static let lineSpan = 500
    public static let contextLines = 2
    public static let contextBytes = 8192

    /// Files view (the working tree as it is now) or a Changes comparison.
    public var subject: Subject
    /// The comparison, present exactly when the subject is a comparison.
    public var compare: ProjectCompare?
    /// Root-relative path as the project page lists it.
    public var path: String
    /// The earlier path of a renamed file, on the old side only.
    public var oldPath: String?
    public var side: Side
    /// `sha256:` and the hex digest of the side's bytes.
    public var digest: String
    /// First and last line, 1-based and inclusive.
    public var lines: [Int]
    /// The exact text of the lines, joined by line feeds.
    public var quote: String
    /// Up to two lines before and after the quote.
    public var before: String
    public var after: String

    public init(subject: Subject, compare: ProjectCompare?, path: String, oldPath: String? = nil, side: Side, digest: String,
                lines: [Int], quote: String, before: String, after: String) {
        self.subject = subject; self.compare = compare; self.path = path; self.oldPath = oldPath; self.side = side
        self.digest = digest; self.lines = lines; self.quote = quote; self.before = before; self.after = after
    }

    static let keys: Set<String> = ["subject", "compare", "path", "oldPath", "side", "digest", "lines", "quote", "before", "after"]

    /// Reads an anchor that the page sent. Unknown fields, wrong types and inconsistent values are refused.
    public init?(json: Any?) {
        guard let fields = json as? [String: Any], Self.keys.isSuperset(of: fields.keys),
              JSONSerialization.isValidJSONObject(fields),
              let data = try? JSONSerialization.data(withJSONObject: fields),
              let value = try? JSONDecoder().decode(Self.self, from: data), value.valid else { return nil }
        self = value
    }

    public var json: [String: Any] {
        guard let data = try? JSONEncoder().encode(self),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return value
    }

    public var start: Int { lines.first ?? 0 }
    public var end: Int { lines.last ?? 0 }

    public var valid: Bool {
        guard lines.count == 2, start >= 1, start <= end, end - start < Self.lineSpan, ProjectPath.isValid(path),
              Self.validDigest(digest), quote.utf8.count <= Self.quoteBytes,
              Self.lineCount(quote) == end - start + 1,
              Self.validContext(before), Self.validContext(after) else { return false }
        switch subject {
        case .file: guard compare == nil, side == .file, oldPath == nil else { return false }
        case .compare: guard compare != nil, side != .file else { return false }
        }
        if let oldPath { guard side == .old, ProjectPath.isValid(oldPath) else { return false } }
        return true
    }

    static func validDigest(_ value: String) -> Bool {
        value.utf8.count == 71 && value.hasPrefix("sha256:")
            && value.utf8.dropFirst(7).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func validContext(_ value: String) -> Bool {
        value.utf8.count <= contextBytes && (value.isEmpty || lineCount(value) <= contextLines)
    }

    static func lineCount(_ value: String) -> Int { value.unicodeScalars.count { $0 == "\n" } + 1 }

    /// The path of the side: the earlier path for the old side of a renamed file.
    public var shownPath: String { side == .old ? (oldPath ?? path) : path }

    /// The comparison in the message's words, or `as it is now` for a file.
    public var comparisonWords: String { compare?.words ?? "as it is now" }

    /// `src/a.ts lines 4–6, new side of Uncommitted` or `README.md line 2, as it is now`.
    public var placeWords: String {
        let range = start == end ? "line \(start)" : "lines \(start)–\(end)"
        switch side {
        case .file: return "\(shownPath) \(range), as it is now"
        case .old, .new: return "\(shownPath) \(range), \(side.rawValue) side of \(comparisonWords)"
        }
    }

    /// The language of the fence: the key the project page highlights with, or `text`.
    public var language: String {
        let key = ProjectPath.language(path)
        return key.isEmpty ? "text" : key
    }

    /// The lines and context as the side holds them now: nil when the side no longer has the
    /// anchor's digest.
    public func current(_ content: ProjectContent) -> (quote: String, before: String, after: String)? {
        guard content.digest == digest else { return nil }
        return excerpt(of: content)
    }

    /// The same lines and context read from a side's content: nil when the content is not text
    /// or the lines are beyond its end.
    public func excerpt(of content: ProjectContent) -> (quote: String, before: String, after: String)? {
        let text: String
        switch content {
        case .bytes(let data):
            guard let decoded = ProjectDiff.text(data) else { return nil }
            text = decoded
        case .link(let target): text = target
        case .tooLarge, .missing, .unavailable: return nil
        }
        // Lines split at each line feed byte: a CRLF ending is one character, so a character split would miss it.
        var all = text.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map { ProjectDiff.display(String($0)) }
        if all.last == "" { all.removeLast() }
        guard end <= all.count else { return nil }
        let quote = all[(start - 1)..<end].joined(separator: "\n")
        // Context over the byte limit loses its farther line first.
        var before = Array(all[max(0, start - 1 - Self.contextLines)..<(start - 1)])
        while !before.isEmpty, before.joined(separator: "\n").utf8.count > Self.contextBytes { before.removeFirst() }
        var after = Array(all[end..<min(all.count, end + Self.contextLines)])
        while !after.isEmpty, after.joined(separator: "\n").utf8.count > Self.contextBytes { after.removeLast() }
        return (quote, before.joined(separator: "\n"), after.joined(separator: "\n"))
    }
}

extension ProjectRepository {
    /// The current content of an anchor's side, read as Files and Changes read it.
    public func content(of anchor: CodeAnchor) throws -> ProjectContent {
        guard let compare = anchor.compare else { return try worktree(anchor.path) }
        let resolved = try resolve(compare)
        return anchor.side == .old
            ? try content(anchor.oldPath ?? anchor.path, side: resolved.base)
            : try content(anchor.path, side: resolved.head)
    }
}
