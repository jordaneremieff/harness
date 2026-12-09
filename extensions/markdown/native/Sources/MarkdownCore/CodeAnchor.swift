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

/// The file that a whole-file question is about: a file as it is now, or the changes to a file
/// in a comparison.
public struct CodeAbout: Codable, Equatable, Sendable {
    public var subject: CodeAnchor.Subject
    public var compare: ProjectCompare?
    public var path: String
    public var oldPath: String?

    public init(subject: CodeAnchor.Subject, compare: ProjectCompare?, path: String, oldPath: String? = nil) {
        self.subject = subject; self.compare = compare; self.path = path; self.oldPath = oldPath
    }

    static let keys: Set<String> = ["subject", "compare", "path", "oldPath"]

    public init?(json: Any?) {
        guard let fields = json as? [String: Any], Self.keys.isSuperset(of: fields.keys), JSONSerialization.isValidJSONObject(fields),
              let data = try? JSONSerialization.data(withJSONObject: fields),
              let value = try? JSONDecoder().decode(Self.self, from: data), value.valid else { return nil }
        self = value
    }

    public var json: [String: Any] {
        guard let data = try? JSONEncoder().encode(self),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return value
    }

    public var valid: Bool {
        guard ProjectPath.isValid(path), oldPath.map(ProjectPath.isValid) ?? true else { return false }
        switch subject {
        case .file: return compare == nil && oldPath == nil
        case .compare: return compare != nil
        }
    }

    /// `src/a.ts, as it is now` or `the changes to src/a.ts in Uncommitted`.
    public var words: String {
        guard let compare else { return "\(path), as it is now" }
        let renamed = oldPath.map { " (renamed from \($0))" } ?? ""
        return "the changes to \(path)\(renamed) in \(compare.words)"
    }
}

/// The lines of a project file that a comment is about, with the digest of each side's whole
/// content when the comment was written. A comment stays on its lines only while its sides keep
/// those digests. Side `both` is a selection across removed and added rows of a difference: its
/// quote is the selected rows, each after its sign.
public struct CodeAnchor: Codable, Equatable, Sendable {
    public enum Subject: String, Codable, Sendable { case file, compare }
    public enum Side: String, Codable, Sendable { case old, new, file, both }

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
    /// The earlier path of a renamed file, on the old side or both sides.
    public var oldPath: String?
    public var side: Side
    /// `sha256:` and the hex digest of the side's bytes; the new side's for `both`.
    public var digest: String
    /// First and last line, 1-based and inclusive; the new side's for `both`.
    public var lines: [Int]
    /// The old side's lines and digest, present exactly for `both`.
    public var oldLines: [Int]?
    public var oldDigest: String?
    /// UTF-16 offsets into the joined text of the lines when the selection is only part of it.
    public var part: [Int]?
    /// The selected text: the lines joined by line feeds, the `part` of them, or for `both` the signed rows.
    public var quote: String
    /// Up to two lines before and after the lines (the new side's for `both`).
    public var before: String
    public var after: String

    public init(subject: Subject, compare: ProjectCompare?, path: String, oldPath: String? = nil, side: Side, digest: String,
                lines: [Int], oldLines: [Int]? = nil, oldDigest: String? = nil, part: [Int]? = nil,
                quote: String, before: String, after: String) {
        self.subject = subject; self.compare = compare; self.path = path; self.oldPath = oldPath; self.side = side
        self.digest = digest; self.lines = lines; self.oldLines = oldLines; self.oldDigest = oldDigest; self.part = part
        self.quote = quote; self.before = before; self.after = after
    }

    static let keys: Set<String> = ["subject", "compare", "path", "oldPath", "side", "digest", "lines", "oldLines", "oldDigest", "part",
                                    "quote", "before", "after"]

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

    static func validRange(_ range: [Int]) -> Bool {
        range.count == 2 && range[0] >= 1 && range[0] <= range[1] && range[1] - range[0] < lineSpan
    }

    public var valid: Bool {
        guard Self.validRange(lines), ProjectPath.isValid(path), Self.validDigest(digest),
              Self.validContext(before), Self.validContext(after), oldPath.map(ProjectPath.isValid) ?? true else { return false }
        switch subject {
        case .file: guard compare == nil, side == .file, oldPath == nil else { return false }
        case .compare: guard compare != nil, side != .file else { return false }
        }
        if oldPath != nil, side != .old, side != .both { return false }
        if side == .both {
            guard let oldLines, Self.validRange(oldLines), let oldDigest, Self.validDigest(oldDigest), part == nil else { return false }
            let rows = quote.split(separator: "\n", omittingEmptySubsequences: false)
            let span = (end - start + 1, oldLines[1] - oldLines[0] + 1)
            return rows.allSatisfy { ["-", "+", " "].contains($0.first) } && rows.count >= max(span.0, span.1) && rows.count <= span.0 + span.1
        }
        guard oldLines == nil, oldDigest == nil else { return false }
        guard let part else { return Self.lineCount(quote) == end - start + 1 }
        return part.count == 2 && part[0] >= 0 && part[0] < part[1] && part[1] - part[0] == quote.utf16.count
    }

    /// The quote is within the limit; the reader refuses a longer one with the limit in words.
    public var fits: Bool { quote.utf8.count <= Self.quoteBytes }

    static func validDigest(_ value: String) -> Bool {
        value.utf8.count == 71 && value.hasPrefix("sha256:")
            && value.utf8.dropFirst(7).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func validContext(_ value: String) -> Bool {
        value.utf8.count <= contextBytes && (value.isEmpty || lineCount(value) <= contextLines)
    }

    static func lineCount(_ value: String) -> Int { value.unicodeScalars.count { $0 == "\n" } + 1 }

    static func range(_ lines: [Int], _ label: String = "") -> String {
        lines[0] == lines[1] ? "\(label)line \(lines[0])" : "\(label)lines \(lines[0])–\(lines[1])"
    }

    /// The path of the side: the earlier path for the old side of a renamed file.
    public var shownPath: String { side == .old ? (oldPath ?? path) : path }

    /// The comparison in the message's words, or `as it is now` for a file.
    public var comparisonWords: String { compare?.words ?? "as it is now" }

    /// `src/a.ts lines 4–6, new side of Uncommitted`, `README.md line 2, as it is now`, or
    /// `src/a.ts old lines 10–11 and new lines 10–12 of Uncommitted`.
    public var placeWords: String {
        switch side {
        case .file: return "\(shownPath) \(Self.range(lines)), as it is now"
        case .old, .new: return "\(shownPath) \(Self.range(lines)), \(side.rawValue) side of \(comparisonWords)"
        case .both:
            let renamed = oldPath.map { " (renamed from \($0))" } ?? ""
            return "\(path)\(renamed) \(Self.range(oldLines ?? lines, "old ")) and \(Self.range(lines, "new ")) of \(comparisonWords)"
        }
    }

    /// The language of the fence: `diff` for signed rows, else the key the project page highlights with, or `text`.
    public var language: String {
        if side == .both { return "diff" }
        let key = ProjectPath.language(path)
        return key.isEmpty ? "text" : key
    }

    /// What the reader reads now for the anchor: the whole lines, the selection in them and the
    /// context. Nil when a side no longer has the anchor's digest or the lines no longer read as quoted.
    public struct Reading: Equatable, Sendable {
        public var lines: String
        public var selection: Range<Int>?
        public var before: String
        public var after: String

        public init(lines: String, selection: Range<Int>? = nil, before: String, after: String) {
            self.lines = lines; self.selection = selection; self.before = before; self.after = after
        }
    }

    static func text(_ content: ProjectContent) -> String? {
        switch content {
        case .bytes(let data): return ProjectDiff.text(data)
        case .link(let target): return target
        case .tooLarge, .missing, .unavailable: return nil
        }
    }

    /// Lines as the page shows them, without the carriage return of a CRLF ending.
    static func shown(_ content: ProjectContent) -> [String]? {
        text(content).map { ProjectDiff.lines($0).map(ProjectDiff.display) }
    }

    static func context(_ all: [String], start: Int, end: Int) -> (String, String) {
        // Context over the byte limit loses its farther line first.
        var before = Array(all[max(0, start - 1 - contextLines)..<(start - 1)])
        while !before.isEmpty, before.joined(separator: "\n").utf8.count > contextBytes { before.removeFirst() }
        var after = Array(all[min(end, all.count)..<min(all.count, end + contextLines)])
        while !after.isEmpty, after.joined(separator: "\n").utf8.count > contextBytes { after.removeLast() }
        return (before.joined(separator: "\n"), after.joined(separator: "\n"))
    }

    /// Reads a one-sided anchor from its side's content.
    public func read(_ content: ProjectContent) -> Reading? {
        guard side != .both, content.digest == digest, let all = Self.shown(content), end <= all.count else { return nil }
        let whole = all[(start - 1)..<end].joined(separator: "\n")
        let (before, after) = Self.context(all, start: start, end: end)
        guard let part else { return whole.utf8.elementsEqual(quote.utf8) ? Reading(lines: whole, before: before, after: after) : nil }
        let units = Array(whole.utf16)
        guard part[1] <= units.count else { return nil }
        let isBoundary = { (i: Int) in i == 0 || i == units.count || !UTF16.isLeadSurrogate(units[i - 1]) || !UTF16.isTrailSurrogate(units[i]) }
        guard isBoundary(part[0]), isBoundary(part[1]),
              String(decoding: units[part[0]..<part[1]], as: UTF16.self).utf8.elementsEqual(quote.utf8) else { return nil }
        return Reading(lines: whole, selection: part[0]..<part[1], before: before, after: after)
    }

    /// Reads a `both` anchor from the two sides: the signed rows of their difference that the
    /// two ranges cover, and the new side's context.
    public func read(old: ProjectContent, new: ProjectContent) -> Reading? {
        guard side == .both, let oldLines, old.digest == oldDigest, new.digest == digest,
              let oldText = Self.text(old), let newText = Self.text(new) else { return nil }
        let oldAll = ProjectDiff.lines(oldText), newAll = ProjectDiff.lines(newText)
        guard oldLines[1] <= oldAll.count, end <= newAll.count else { return nil }
        let rows = ProjectDiff.rows(old: oldAll, new: newAll).filter { row in
            switch row.kind {
            case .removed: return row.old.map { (oldLines[0]...oldLines[1]).contains($0) } ?? false
            case .added: return row.new.map { (start...end).contains($0) } ?? false
            case .context:
                return row.old.map { (oldLines[0]...oldLines[1]).contains($0) } ?? false || row.new.map { (start...end).contains($0) } ?? false
            case .gap: return false
            }
        }
        let signed = rows.map { ($0.kind == .removed ? "-" : $0.kind == .added ? "+" : " ") + $0.text }.joined(separator: "\n")
        guard signed.utf8.elementsEqual(quote.utf8) else { return nil }
        let (before, after) = Self.context(newAll.map(ProjectDiff.display), start: start, end: end)
        return Reading(lines: signed, before: before, after: after)
    }
}

extension ProjectRepository {
    /// The current content of a file side, read as Files and Changes read it.
    func content(subject compare: ProjectCompare?, path: String, oldPath: String?, old: Bool) throws -> ProjectContent {
        guard let compare else { return try worktree(path) }
        let resolved = try resolve(compare)
        return old ? try content(oldPath ?? path, side: resolved.base) : try content(path, side: resolved.head)
    }

    /// What the reader reads now for an anchor, or nil when its lines changed.
    public func reading(of anchor: CodeAnchor) throws -> CodeAnchor.Reading? {
        switch anchor.side {
        case .both:
            let old = try content(subject: anchor.compare, path: anchor.path, oldPath: anchor.oldPath, old: true)
            let new = try content(subject: anchor.compare, path: anchor.path, oldPath: nil, old: false)
            return anchor.read(old: old, new: new)
        case .old, .new, .file:
            return anchor.read(try content(subject: anchor.compare, path: anchor.path, oldPath: anchor.oldPath, old: anchor.side == .old))
        }
    }
}
