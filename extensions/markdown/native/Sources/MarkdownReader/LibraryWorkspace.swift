import AppKit
import EditorFeature
import MarkdownCore
import ReaderFeature

/// `--library`: a pane on the Library of one store.
struct LibraryLaunch: Sendable, Equatable {
    let store: String
    let origin: LaunchOrigin?

    static let usage = "--library --store <absolute directory> [--origin <JSON>]"

    static func parse(_ arguments: [String]) -> LibraryLaunch? {
        var values: [String: String] = [:]
        var index = 0
        while index < arguments.count {
            let word = arguments[index]
            guard ["--store", "--origin"].contains(word), values[word] == nil, index + 1 < arguments.count else { return nil }
            values[word] = arguments[index + 1]
            index += 2
        }
        guard let store = values["--store"], store.hasPrefix("/"), store.utf8.count <= 4096, !store.utf8.contains(0) else { return nil }
        var origin: LaunchOrigin?
        if let json = values["--origin"] {
            guard json.utf8.count <= 8192, let decoded = try? JSONDecoder().decode(LaunchOrigin.self, from: Data(json.utf8)), decoded.isUsable else {
                return nil
            }
            origin = decoded
        }
        return LibraryLaunch(store: store, origin: origin)
    }
}

/// Where the Library stood when it opened a document: the place that Back returns to.
struct LibraryPlace: Equatable {
    var scope = "inbox"
    var sort = "updated"
    var selected: String?

    init(scope: String = "inbox", sort: String = "updated", selected: String? = nil) {
        self.scope = scope; self.sort = sort; self.selected = selected
    }

    init?(_ fields: [String: Any]?) {
        guard let fields, let scope = fields["scope"] as? String, let sort = fields["sort"] as? String else { return nil }
        self.init(scope: scope, sort: sort, selected: fields["selected"] as? String)
    }

    var message: [String: Any] {
        ["v": ReaderBridgeCodec.envelopeVersion, "type": "library", "scope": scope, "sort": sort,
         "selected": selected.map { $0 as Any } ?? NSNull()]
    }
}

/// A store's documents with their standing, for the Library and the Open palette. The newest
/// revision's working folder is read once per revision and kept.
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

    /// The rows of one scope in the chosen order, with the count of every scope.
    static func listing(_ scan: Scan, scope: String, sort: String, readAt: [String: Date]) -> [String: Any] {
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
            ["id": entry.record.id, "kind": entry.record.kind.rawValue, "title": entry.record.title,
             "folder": entry.folder.map { $0 as Any } ?? NSNull(), "revision": entry.record.revision,
             "updatedAt": entry.record.updatedAt, "readAt": read(entry).map { stamp.string(from: $0) as Any } ?? NSNull(),
             "standing": entry.standing.rawValue]
        }
        return ["rows": payload, "shown": payload.count, "total": payload.count, "bounded": scan.bounded,
                "store": ["label": URL(fileURLWithPath: scan.root).lastPathComponent]]
    }

    static func counts(_ scan: Scan?, drafts: Int) -> [String: Int] {
        var counts = ["inbox": 0, "kept": 0, "trash": 0, "drafts": drafts]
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

    /// Documents of one scope whose source contains `text`, newest first, each with its first
    /// matching line.
    static func search(_ scan: Scan, scope: String, text: String) async -> [String: Any] {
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
            ["id": $0.entry.record.id, "kind": $0.entry.record.kind.rawValue, "title": $0.entry.record.title,
             "standing": $0.entry.standing.rawValue, "excerpt": ["line": $0.line, "text": $0.text]]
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

/// The Library place (`library.html`) over a reader surface: its own page, which the surface shows
/// in place of its document and keeps while a document it opened is shown.
@MainActor
final class LibrarySurface: NSView {
    let library: LibraryPage
    let state: ReadingStateStore
    weak var owner: ReaderSurface?
    private(set) var pageState: [String: Any] = [:]
    private(set) var delivered = false
    private var place = LibraryPlace()

    var page: ReaderWebPage { library.page }

    init(owner: ReaderSurface, state: ReadingStateStore, webRoot: URL? = nil) {
        self.owner = owner; self.state = state
        library = LibraryPage(webRoot: webRoot)
        super.init(frame: owner.bounds)
        wantsLayer = true
        repaintPaper()
        NotificationCenter.default.addObserver(self, selector: #selector(themeChanged), name: ReaderTheme.changed, object: nil)
        page.webView.frame = bounds
        page.webView.autoresizingMask = [.width, .height]
        addSubview(page.webView)
        page.onMessage = { [weak self] message in
            guard let self else { return [:] }
            return try await self.receive(message)
        }
        page.contentProcessTerminated = { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.delivered = false
                try? await self.page.reload()
                await self.show(self.place)
            }
        }
        followTheme()
        ReaderZoom.shared.follow(self) { surface in
            guard surface.delivered else { return }
            await surface.applySettings()
        }
    }
    required init?(coder: NSCoder) { nil }

    @objc private func themeChanged() { repaintPaper() }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); repaintPaper() }
    private func repaintPaper() {
        effectiveAppearance.performAsCurrentDrawingAppearance { layer?.backgroundColor = ReaderTheme.paper.cgColor }
    }

    func close() { page.close() }

    /// Sends a standard editing action (Undo, Redo, Select All) to the page's focused field.
    func edit(_ action: Selector) {
        _ = page.webView.tryToPerform(action, with: nil)
    }

    func canEdit(_ action: Selector) -> Bool {
        guard let target = NSApp.target(forAction: action, to: page.webView, from: nil) as? NSResponder else { return false }
        guard let validator = target as? NSUserInterfaceValidations else { return true }
        return validator.validateUserInterfaceItem(NSMenuItem(title: "", action: action, keyEquivalent: ""))
    }

    /// Loads the page when needed and shows a place in it.
    func show(_ place: LibraryPlace) async {
        self.place = place
        do { try await page.load() } catch { return }
        guard (try? await page.send(place.message)) != nil else { return }
        delivered = true
        await applySettings()
    }

    /// Tells the page that a document's standing changed; it reads the listing again.
    func sendStanding(_ document: String, _ standing: Standing) {
        guard delivered else { return }
        Task { _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "standing", "documentKey": document, "standing": standing.rawValue]) }
    }

    private func followTheme() {
        _ = withObservationTracking { (state.appearance, state.darkTheme) } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.followTheme()
                guard self.delivered else { return }
                await self.applySettings()
            }
        }
    }

    private func applySettings() async {
        _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": "applySettings", "args": [
            "zoom": ReaderZoom.shared.payload, "codeWrap": state.settings.wrapCode, "appearance": state.appearance,
            "darkTheme": state.darkTheme, "outlineWidth": state.outlineWidth, "outlineOpen": state.outlineOpen]])
    }

    private func receive(_ message: [String: Any]) async throws -> [String: Any] {
        guard let owner else { throw LibraryFailure("The reader closed.") }
        switch message["type"] as? String {
        case "ready":
            // A reloaded page shows the place it showed.
            if delivered {
                delivered = false
                Task { await self.show(self.place) }
            }
            return [:]
        case "state":
            pageState = message
            return [:]
        case "query":
            guard let reply = try await owner.libraryQuery(message) else { throw LibraryFailure("The Library does not handle this query.") }
            return reply
        case "command":
            let name = message["name"] as? String ?? "", args = message["args"] as? [String: Any] ?? [:]
            switch name {
            case "setStanding", "openDocument", "copy", "returnFocus":
                return try await owner.command(name, args: args)
            case "open":
                // A draft of the Drafts scope opens in this surface's editor.
                owner.hideLibrary()
                return try await owner.command(name, args: args)
            case "saveSettings":
                let patch = args["patch"] as? [String: Any] ?? [:]
                state.setPresentation(appearance: patch["appearance"] as? String, darkTheme: patch["darkTheme"] as? String,
                                      outlineWidth: patch["outlineWidth"] as? Double, outlineOpen: patch["outlineOpen"] as? Bool)
                await applySettings()
                return [:]
            case "zoom":
                guard let step = args["step"] as? Int, [1, -1, 0].contains(step) else { throw LibraryFailure("The zoom step is invalid.") }
                ReaderZoom.shared.step?(step)
                return ["status": "ok"]
            default:
                throw LibraryFailure("The Library does not handle the command \(name).")
            }
        default:
            throw LibraryFailure("The Library does not handle this message.")
        }
    }
}

struct LibraryFailure: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

extension ReaderSurface {
    /// The store that the Library of this surface lists: the shown stored document's, then the
    /// editor's, then the reader's selected store.
    var libraryRoot: String? {
        if let libraryStore { return libraryStore }
        if case .stored(let root, _, _) = model.reference { return root }
        return workspace?.selectedStore ?? state.selectedStoreRoot
    }

    var showingLibrary: Bool { library.map { !$0.isHidden } ?? false }

    /// Shows the Library over this surface's document, at a place.
    func showLibrary(_ place: LibraryPlace = LibraryPlace()) async {
        if let container = projectContainer, container.showingProject { container.showDocument(fromProject: false) }
        let surface: LibrarySurface
        if let library { surface = library } else {
            libraryStore = libraryRoot
            surface = LibrarySurface(owner: self, state: state)
            model.onStanding = { [weak surface] document, standing in surface?.sendStanding(document, standing) }
            surface.frame = bounds
            surface.autoresizingMask = [.width, .height]
            addSubview(surface)
            library = surface
        }
        surface.isHidden = false
        window?.makeFirstResponder(surface.page.webView)
        onLibraryChange?()
        await surface.show(place)
    }

    func hideLibrary() {
        guard let library, !library.isHidden else { return }
        library.isHidden = true
        window?.makeFirstResponder(model.page.webView)
        onLibraryChange?()
    }

    /// Back from a document that the Library opened: the Library at the place it opened it from.
    func returnToLibrary() async -> Bool {
        guard let place = libraryReturn, library != nil else { return false }
        libraryReturn = nil
        model.backLabel = nil
        await showLibrary(place)
        return true
    }

    var canReturnToLibrary: Bool { libraryReturn != nil && library != nil && !showingLibrary }

    /// Opens a stored document of the Library's store as this surface's document. With `from`,
    /// the document's Back control returns to that place of the Library.
    func openFromLibrary(_ document: String, from: [String: Any]?) async throws {
        guard let root = libraryRoot else { throw LibraryFailure("No document store is selected.") }
        let storeId = try await Task.detached { try DirectoryStore(root: URL(fileURLWithPath: root)).storeId }.value
        let place = LibraryPlace(from)
        let workspace = ensureWorkspace()
        let previousLabel = model.backLabel, previousReturn = libraryReturn
        model.backLabel = place == nil ? nil : "Back to Library"
        libraryReturn = place
        let shownLibrary = showingLibrary
        hideLibrary()
        switch await workspace.openReading(.stored(root: root, storeId: storeId, document: document), followsLatest: true) {
        case .shown:
            onLibraryChange?()
        case .failed(let reason), .busy(let reason):
            model.backLabel = previousLabel; libraryReturn = previousReturn
            if shownLibrary { await showLibrary(LibraryPlace(from) ?? LibraryPlace()) }
            throw LibraryFailure(reason)
        }
    }

    /// The Library's queries, from the Library page or the document page's Open palette; nil for
    /// any other query.
    func libraryQuery(_ message: [String: Any]) async throws -> [String: Any]? {
        switch message["kind"] as? String {
        case "library":
            let scope = message["scope"] as? String ?? "inbox", sort = message["sort"] as? String ?? "updated"
            let drafts = try await draftRows()
            var reply: [String: Any]
            // Drafts are private to the reader; they list without a store.
            let scan = scope == "drafts" ? try? await libraryScan() : try await libraryScan()
            if let scan, scope != "drafts" {
                let readAt = Dictionary(state.recents.map { ($0.reference.key, $0.openedAt) }, uniquingKeysWith: { a, b in max(a, b) })
                reply = LibraryCatalog.listing(scan, scope: scope, sort: sort, readAt: readAt)
            } else {
                reply = ["rows": drafts.rows, "shown": drafts.rows.count, "total": drafts.rows.count, "bounded": drafts.rows.count >= Self.draftLimit,
                         "store": ["label": scan.map { URL(fileURLWithPath: $0.root).lastPathComponent } ?? "Private drafts"]]
            }
            reply["counts"] = LibraryCatalog.counts(scan, drafts: drafts.rows.count)
            return reply
        case "librarySearch":
            guard let scope = message["scope"] as? String, let text = message["text"] as? String else { throw LibraryFailure("The search is invalid.") }
            if scope == "drafts" {
                let drafts = try await draftRows(text: text)
                return ["rows": drafts.rows, "searched": drafts.searched, "candidates": drafts.candidates, "complete": drafts.searched == drafts.candidates]
            }
            return await LibraryCatalog.search(try await libraryScan(), scope: scope, text: text)
        case "libraryPreview":
            // Only the Library page shows a preview; its images load through that page.
            guard let document = message["document"] as? String, let library, let root = libraryRoot else {
                throw LibraryFailure("The preview belongs to the Library page.")
            }
            let storeId = try await Task.detached { try DirectoryStore(root: URL(fileURLWithPath: root)).storeId }.value
            return try await library.library.preview(root: root, storeId: storeId, document: document)
        default:
            return nil
        }
    }

    private func libraryScan() async throws -> LibraryCatalog.Scan {
        guard let root = libraryRoot else { throw LibraryFailure("No document store is selected. Open the Library from a store.") }
        return try await catalog.scan(root: root)
    }

    /// Changes the standing of documents of the Library's store through the store's writer, then
    /// reads each standing back from disk. The pages that show one of them hear the change.
    func setStanding(_ documents: [String], action: String) async -> [String: Any] {
        guard let root = libraryRoot else { return ["status": "error", "message": "No document store is selected."] }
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
            for result in results where result.changed { library?.sendStanding(result.document, result.standing) }
            await model.refreshStanding()
            return ["status": "ok", "results": results.map { ["document": $0.document, "standing": $0.standing.rawValue, "changed": $0.changed] }]
        } catch {
            return ["status": "error", "message": error.localizedDescription]
        }
    }
}
