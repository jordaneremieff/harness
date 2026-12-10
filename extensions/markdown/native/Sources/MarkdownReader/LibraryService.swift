import Darwin
import EditorFeature
import Foundation
import MarkdownCore
import ReaderFeature

struct LibraryFailure: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

/// A store's documents with their standing, for the Library Explorer section and the Open palette.
/// The newest revision's working folder is read once per revision and kept.
@MainActor
final class LibraryCatalog {
    struct Entry: Sendable {
        var record: DocumentRecord
        var standing: Standing
        var folder: String?
    }

    struct Scan: Sendable {
        var root: String
        var storeId: String
        var entries: [Entry]
        var bounded: Bool
    }

    private var folders: [String: String?] = [:]

    func scan(root: String) async throws -> Scan {
        let known = folders
        let scan = try await Task.detached(priority: .userInitiated) { () -> (Scan, [String: String?]) in
            let store = try DirectoryStore(root: URL(fileURLWithPath: root))
            var entries: [Entry] = [], bounded = false, found: [String: String?] = [:]
            for collection in StoreCollection.allCases {
                let listing = try store.list(collection)
                bounded = bounded || listing.truncated
                for record in listing.documents {
                    let key = "\(record.id):\(record.revision)"
                    let folder: String?
                    if let cached = known[key] { folder = cached } else {
                        let cwd = (try? store.revisionMetadata(record.id, revision: record.revision))?.contentOrigin?.cwd
                        folder = cwd.map { URL(fileURLWithPath: $0).lastPathComponent }.flatMap { $0.isEmpty || $0 == "/" ? nil : $0 }
                    }
                    found[key] = folder
                    entries.append(Entry(record: record, standing: listing.standings[record.id]?.standing ?? .inbox, folder: folder))
                }
            }
            return (Scan(root: FileAccess.canonicalPath(store.root.path), storeId: store.storeId, entries: entries, bounded: bounded), found)
        }.value
        folders = scan.1
        return scan.0
    }

    /// The rows of one stored scope in the chosen order.
    static func listing(_ scan: Scan, scope: String, sort: String, readAt: [String: Date],
                        refFor: (String) -> String = { $0 }) -> [String: Any] {
        let stamp = ISO8601DateFormatter()
        func read(_ entry: Entry) -> Date? { readAt["store:\(scan.storeId):\(entry.record.id)"] }
        var rows = scan.entries.filter { $0.standing.rawValue == scope }
        rows.sort { left, right in
            if sort == "read" {
                let a = read(left), b = read(right)
                if a != b { return (a ?? .distantPast) > (b ?? .distantPast) }
            }
            return left.record.updatedAt == right.record.updatedAt ? left.record.id < right.record.id : left.record.updatedAt > right.record.updatedAt
        }
        let payload: [[String: Any]] = rows.map { entry in
            ["id": entry.record.id, "ref": refFor(entry.record.id), "kind": entry.record.kind.rawValue,
             "title": entry.record.title, "folder": entry.folder.map { $0 as Any } ?? NSNull(),
             "revision": entry.record.revision, "updatedAt": entry.record.updatedAt,
             "readAt": read(entry).map { stamp.string(from: $0) as Any } ?? NSNull(),
             "standing": entry.standing.rawValue]
        }
        return ["rows": payload, "shown": payload.count, "total": payload.count, "bounded": scan.bounded,
                "store": ["label": URL(fileURLWithPath: scan.root).lastPathComponent]]
    }

    static func counts(_ scan: Scan?, drafts: Int, repository: Int) -> [String: Int] {
        var counts = ["inbox": 0, "kept": 0, "drafts": drafts, "repository": repository, "trash": 0]
        for entry in scan?.entries ?? [] { counts[entry.standing.rawValue, default: 0] += 1 }
        return counts
    }

    /// The text search reads at most this many source bytes; it says so when it stops.
    nonisolated static let searchBytes = 64 * 1024 * 1024

    private struct Hit: Sendable {
        var entry: Entry
        var line: Int
        var text: String
    }

    /// Documents of one stored scope whose source contains `text`, newest first, each with its
    /// first matching line.
    static func search(_ scan: Scan, scope: String, text: String,
                       refFor: (String) -> String = { $0 }) async -> [String: Any] {
        let candidates = scan.entries.filter { $0.standing.rawValue == scope }
            .sorted { $0.record.updatedAt > $1.record.updatedAt }
        let found = await Task.detached(priority: .userInitiated) { () -> (hits: [Hit], searched: Int) in
            var hits: [Hit] = [], searched = 0, bytes = 0
            guard let store = try? DirectoryStore(root: URL(fileURLWithPath: scan.root)) else { return ([], 0) }
            for entry in candidates {
                guard bytes + entry.record.bytes <= searchBytes else { break }
                bytes += entry.record.bytes
                searched += 1
                guard let loaded = try? store.loadRevision(entry.record.id), let match = match(in: loaded.source, text: text) else { continue }
                hits.append(Hit(entry: entry, line: match.line, text: match.text))
            }
            return (hits, searched)
        }.value
        let rows: [[String: Any]] = found.hits.map {
            ["id": $0.entry.record.id, "ref": refFor($0.entry.record.id), "kind": $0.entry.record.kind.rawValue,
             "title": $0.entry.record.title, "standing": $0.entry.standing.rawValue,
             "excerpt": ["line": $0.line, "text": $0.text]]
        }
        return ["rows": rows, "searched": found.searched, "candidates": candidates.count, "complete": found.searched == candidates.count]
    }

    /// The first line of `source` that contains `text`, ignoring case: its one-based number and
    /// its text, cut to about 200 characters around the match.
    nonisolated static func match(in source: String, text: String) -> (line: Int, text: String)? {
        guard let range = source.range(of: text, options: [.caseInsensitive, .diacriticInsensitive]) else { return nil }
        let lineStart = source[..<range.lowerBound].lastIndex(of: "\n").map { source.index(after: $0) } ?? source.startIndex
        let lineEnd = source[range.upperBound...].firstIndex(of: "\n") ?? source.endIndex
        let number = source[..<lineStart].reduce(1) { $1 == "\n" ? $0 + 1 : $0 }
        var start = lineStart, end = lineEnd
        if source.distance(from: lineStart, to: lineEnd) > 200 {
            start = source.index(range.lowerBound, offsetBy: -80, limitedBy: lineStart) ?? lineStart
            end = source.index(start, offsetBy: 200, limitedBy: lineEnd) ?? lineEnd
        }
        let line = (start > lineStart ? "…" : "") + source[start..<end].trimmingCharacters(in: .whitespaces) + (end < lineEnd ? "…" : "")
        return (number, line)
    }
}

/// One Markdown file under `<repository root>/.pi/markdown/`.
struct RepositoryDocumentEntry: Sendable, Equatable {
    var relativePath: String
    var canonicalPath: String
    var title: String
    var updatedAt: Date
    var bytes: Int
}

/// Shared Library service for a pane: stored scopes (Inbox, Kept, Trash), retained Drafts,
/// Repository documents under `<repo>/.pi/markdown/`, standing mutations and stable row tokens.
@MainActor
final class LibraryService {
    /// Stable row target minted for Library listings and searches across both pages.
    enum Reference: Hashable, Sendable {
        case stored(root: String, storeId: String, document: String)
        case draft(id: UUID, branch: UUID)
        case repository(path: String)
    }

    static let draftLimit = 500
    nonisolated static let repositoryLimit = 500
    nonisolated private static let headingProbeBytes = 8 * 1024

    let state: ReadingStateStore
    let catalog = LibraryCatalog()
    var storeRoot: String?
    var repositoryRoot: String
    var draftsProvider: () -> DraftStore?
    /// Open draft keys (`"<id>:<branch>"`) that already have tabs and are excluded from Drafts.
    var openDraftKeys: () -> Set<String>
    var onStandingChanged: ((_ storeRoot: String, _ storeId: String, _ results: [StandingChange]) async -> Void)?

    private var tokenToReference: [String: Reference] = [:]
    private var referenceToToken: [Reference: String] = [:]

    init(state: ReadingStateStore, storeRoot: String?, repositoryRoot: String,
         draftsProvider: @escaping () -> DraftStore? = { nil },
         openDraftKeys: @escaping () -> Set<String> = { [] }) {
        self.state = state
        self.storeRoot = storeRoot
        self.repositoryRoot = repositoryRoot
        self.draftsProvider = draftsProvider
        self.openDraftKeys = openDraftKeys
    }

    var effectiveStoreRoot: String? { storeRoot ?? state.selectedStoreRoot }

    func token(for reference: Reference) -> String {
        if let existing = referenceToToken[reference] { return existing }
        let token = UUID().uuidString
        referenceToToken[reference] = token
        tokenToReference[token] = reference
        return token
    }

    func resolve(_ token: String) -> Reference? { tokenToReference[token] }

    // MARK: - Queries

    func query(_ message: [String: Any]) async throws -> [String: Any]? {
        switch message["kind"] as? String {
        case "library":
            let scope = message["scope"] as? String ?? "inbox"
            let sort = message["sort"] as? String ?? "updated"
            return try await list(scope: scope, sort: sort)
        case "librarySearch":
            guard let scope = message["scope"] as? String, let text = message["text"] as? String else {
                throw LibraryFailure("The search is invalid.")
            }
            return try await search(scope: scope, text: text)
        default:
            return nil
        }
    }

    func list(scope: String, sort: String) async throws -> [String: Any] {
        let readAt = Dictionary(state.recents.map { ($0.reference.key, $0.openedAt) }, uniquingKeysWith: { a, b in max(a, b) })
        let repoRoot = repositoryRoot
        let draftsResult = try await retainedDrafts()
        let repoResult = await Task.detached(priority: .userInitiated) {
            Self.scanRepository(root: repoRoot)
        }.value
        let storedScope = scope == "inbox" || scope == "kept" || scope == "trash"
        let scan: LibraryCatalog.Scan?
        if storedScope {
            scan = try await scanStore()
        } else {
            scan = try? await scanStore()
        }
        let storeLabel = scan.map { URL(fileURLWithPath: $0.root).lastPathComponent }
            ?? effectiveStoreRoot.map { URL(fileURLWithPath: $0).lastPathComponent }
            ?? "No store"
        var reply: [String: Any]
        switch scope {
        case "drafts":
            let rows = draftsResult.rows
            reply = ["rows": rows, "shown": rows.count, "total": rows.count,
                     "bounded": draftsResult.bounded, "store": ["label": storeLabel]]
        case "repository":
            let stamp = ISO8601DateFormatter()
            var entries = repoResult.entries
            entries.sort { left, right in
                if sort == "read" {
                    let a = readAt[DocumentReference.file(path: left.canonicalPath).key]
                    let b = readAt[DocumentReference.file(path: right.canonicalPath).key]
                    if a != b { return (a ?? .distantPast) > (b ?? .distantPast) }
                }
                return left.updatedAt == right.updatedAt ? left.relativePath < right.relativePath : left.updatedAt > right.updatedAt
            }
            let rows: [[String: Any]] = entries.map { entry in
                let readDate = readAt[DocumentReference.file(path: entry.canonicalPath).key]
                return [
                    "ref": token(for: .repository(path: entry.canonicalPath)),
                    "kind": "repository",
                    "path": entry.relativePath,
                    "title": entry.title,
                    "updatedAt": stamp.string(from: entry.updatedAt),
                    "readAt": readDate.map { stamp.string(from: $0) as Any } ?? NSNull(),
                ]
            }
            reply = ["rows": rows, "shown": rows.count, "total": rows.count,
                     "bounded": repoResult.bounded, "store": ["label": storeLabel]]
        default:
            guard let scan else { throw LibraryFailure("No document store is selected.") }
            reply = LibraryCatalog.listing(scan, scope: scope, sort: sort, readAt: readAt) { documentId in
                self.token(for: .stored(root: scan.root, storeId: scan.storeId, document: documentId))
            }
        }
        reply["counts"] = LibraryCatalog.counts(scan, drafts: draftsResult.rows.count, repository: repoResult.entries.count)
        return reply
    }

    func search(scope: String, text: String) async throws -> [String: Any] {
        switch scope {
        case "drafts":
            let drafts = try await retainedDrafts(text: text)
            return ["rows": drafts.rows, "searched": drafts.searched, "candidates": drafts.candidates,
                    "complete": drafts.searched == drafts.candidates]
        case "repository":
            let repoRoot = repositoryRoot
            let found = await Task.detached(priority: .userInitiated) {
                Self.searchRepository(root: repoRoot, text: text)
            }.value
            let rows: [[String: Any]] = found.hits.map { hit in
                [
                    "ref": token(for: .repository(path: hit.entry.canonicalPath)),
                    "kind": "repository",
                    "path": hit.entry.relativePath,
                    "title": hit.entry.title,
                    "excerpt": ["line": hit.line, "text": hit.text],
                ]
            }
            return ["rows": rows, "searched": found.searched, "candidates": found.candidates,
                    "complete": found.searched == found.candidates]
        default:
            let scan = try await scanStore()
            return await LibraryCatalog.search(scan, scope: scope, text: text) { documentId in
                self.token(for: .stored(root: scan.root, storeId: scan.storeId, document: documentId))
            }
        }
    }

    // MARK: - Standing

    func setStanding(_ documents: [String], action: String) async -> [String: Any] {
        guard let root = effectiveStoreRoot else { return ["status": "error", "message": "No document store is selected."] }
        guard let client = PublicationClient.fromBundle() else {
            return ["status": "error", "message": "The store's writer is not part of this reader. Install the reader again."]
        }
        do {
            let storeId = try await Task.detached { try DirectoryStore(root: URL(fileURLWithPath: root)).storeId }.value
            let results = try await client.setStanding(root: root, storeId: storeId, documents: documents, action: action)
            let read = await Task.detached { () -> [String: Standing] in
                Dictionary(uniqueKeysWithValues: results.map { ($0.document, ReaderModel.standing(root: root, document: $0.document)) })
            }.value
            if let differs = results.first(where: { read[$0.document] != $0.standing }) {
                return ["status": "error", "message": "\(differs.document) reads \(read[differs.document]?.rawValue ?? "nothing") on disk after the writer set \(differs.standing.rawValue). Read the Library again."]
            }
            let canonicalRoot = FileAccess.canonicalPath(root)
            await onStandingChanged?(canonicalRoot, storeId, results)
            return ["status": "ok", "results": results.map { ["document": $0.document, "standing": $0.standing.rawValue, "changed": $0.changed] }]
        } catch {
            return ["status": "error", "message": error.localizedDescription]
        }
    }

    // MARK: - Private store, drafts, and repository scans

    private func scanStore() async throws -> LibraryCatalog.Scan {
        guard let root = effectiveStoreRoot else {
            throw LibraryFailure("No document store is selected. Open the Library from a store.")
        }
        return try await catalog.scan(root: root)
    }

    private func retainedDrafts(text: String? = nil) async throws -> (rows: [[String: Any]], searched: Int, candidates: Int, bounded: Bool) {
        guard let store = draftsProvider() else { return ([], 0, 0, false) }
        let listing = try await store.list(offset: 0, limit: Self.draftLimit)
        let openKeys = openDraftKeys()
        let stamp = ISO8601DateFormatter()
        var rows: [[String: Any]] = [], seen = Set<String>(), searched = 0, candidates = 0
        for record in listing.records {
            let key = "\(record.id.uuidString):\(record.branch.uuidString)"
            guard !openKeys.contains(key), seen.insert(key).inserted else { continue }
            candidates += 1
            var excerpt: [String: Any]?
            if let text {
                guard record.source.utf8.count <= Limits.sourceBytes else { continue }
                searched += 1
                guard let match = LibraryCatalog.match(in: record.source, text: text) else { continue }
                excerpt = ["line": match.line, "text": match.text]
            }
            var item: [String: Any] = [
                "ref": token(for: .draft(id: record.id, branch: record.branch)),
                "kind": "draft",
                "title": record.displayTitle,
                "subtitle": "Retained draft",
                "age": stamp.string(from: record.updatedAt),
            ]
            if let excerpt { item["excerpt"] = excerpt }
            rows.append(item)
        }
        return (rows, searched, candidates, listing.nextOffset != nil || rows.count >= Self.draftLimit)
    }

    /// Walks `<root>/.pi/markdown/` without following symlinks and returns up to `repositoryLimit`
    /// Markdown files, newest first by modification time.
    nonisolated static func scanRepository(root: String) -> (entries: [RepositoryDocumentEntry], bounded: Bool) {
        guard let canonicalRoot = ProjectRepository.canonical(root) else { return ([], false) }
        let piDir = canonicalRoot + "/.pi"
        let baseDir = piDir + "/markdown"
        var info = stat()
        guard lstat(piDir, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR,
              lstat(baseDir, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR else {
            return ([], false)
        }
        struct RawEntry {
            var relativePath: String
            var canonicalPath: String
            var updatedAt: Date
            var bytes: Int
        }
        var discovered: [RawEntry] = []
        var stack = [""]
        while let folder = stack.popLast() {
            let directory = folder.isEmpty ? baseDir : baseDir + "/" + folder
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory) else { continue }
            for name in names.sorted() where !name.hasPrefix(".") {
                let relative = folder.isEmpty ? name : folder + "/" + name
                guard ProjectPath.isValid(relative) else { continue }
                let full = baseDir + "/" + relative
                var entryInfo = stat()
                guard lstat(full, &entryInfo) == 0 else { continue }
                switch entryInfo.st_mode & S_IFMT {
                case S_IFDIR:
                    stack.append(relative)
                case S_IFREG:
                    guard ProjectPath.isMarkdown(name) else { continue }
                    let mtime = Double(entryInfo.st_mtimespec.tv_sec) + Double(entryInfo.st_mtimespec.tv_nsec) / 1_000_000_000
                    discovered.append(RawEntry(relativePath: relative, canonicalPath: full,
                                               updatedAt: Date(timeIntervalSince1970: mtime),
                                               bytes: Int(entryInfo.st_size)))
                default:
                    continue
                }
            }
        }
        discovered.sort { left, right in
            left.updatedAt == right.updatedAt ? left.relativePath < right.relativePath : left.updatedAt > right.updatedAt
        }
        let bounded = discovered.count > repositoryLimit
        let selected = discovered.prefix(repositoryLimit)
        let entries = selected.map { raw -> RepositoryDocumentEntry in
            let fallback = (raw.relativePath as NSString).lastPathComponent
            let title = firstHeading(atPath: raw.canonicalPath) ?? fallback
            return RepositoryDocumentEntry(relativePath: raw.relativePath, canonicalPath: raw.canonicalPath,
                                           title: title, updatedAt: raw.updatedAt, bytes: raw.bytes)
        }
        return (entries, bounded)
    }

    private struct RepositoryHit: Sendable {
        var entry: RepositoryDocumentEntry
        var line: Int
        var text: String
    }

    nonisolated private static func searchRepository(root: String, text: String) -> (hits: [RepositoryHit], searched: Int, candidates: Int) {
        let scan = scanRepository(root: root)
        var hits: [RepositoryHit] = [], searched = 0, bytes = 0
        for entry in scan.entries {
            guard entry.bytes <= Limits.sourceBytes, bytes + entry.bytes <= LibraryCatalog.searchBytes else { break }
            bytes += entry.bytes
            searched += 1
            let source = readRegularUTF8(atPath: entry.canonicalPath, limit: Limits.sourceBytes)
            if let source, let found = LibraryCatalog.match(in: source, text: text) {
                hits.append(RepositoryHit(entry: entry, line: found.line, text: found.text))
            } else if let found = LibraryCatalog.match(in: entry.title, text: text) {
                hits.append(RepositoryHit(entry: entry, line: 1, text: found.text))
            }
        }
        return (hits, searched, scan.entries.count)
    }

    nonisolated static func firstHeading(atPath path: String) -> String? {
        guard let text = readRegularUTF8(atPath: path, limit: headingProbeBytes) else { return nil }
        let structure = SourceStructure.scan(text)
        guard let title = structure.blocks.first(where: { !($0.headingTitle?.isEmpty ?? true) })?.headingTitle else {
            return nil
        }
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    nonisolated private static func readRegularUTF8(atPath path: String, limit: Int) -> String? {
        let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else { return nil }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return nil }
        guard let data = try? handle.read(upToCount: limit), !data.isEmpty else { return nil }
        return String(data: data, encoding: .utf8)
    }
}
