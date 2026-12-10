import EditorFeature
import Foundation
import MarkdownCore
import Observation
import ReaderFeature

/// The Explorer's root folder for one pane.
struct PaneRoot: Equatable, Sendable {
    var path: String
    var display: String
    var git: Bool
    var repositoryRoot: String

    init(path: String, git: Bool = false, repositoryRoot: String? = nil) {
        self.path = path
        self.display = Self.displayPath(path)
        self.git = git
        self.repositoryRoot = repositoryRoot ?? path
    }

    var json: [String: Any] {
        ["path": path, "display": display, "git": git]
    }

    static func displayPath(_ path: String) -> String {
        let home = NSHomeDirectory()
        if path == home { return "~" }
        if path.hasPrefix(home + "/") { return "~" + path.dropFirst(home.count) }
        return path
    }
}

/// The content shown by one tab in a pane.
enum TabSubject: Equatable, Sendable {
    struct Pin: Equatable, Sendable {
        var revision: Int
        var digest: String
    }

    case stored(root: String, storeId: String, document: String, pin: Pin?)
    /// Absolute canonical path of a Markdown file.
    case file(path: String)
    /// WorkingDocument identifier for an open draft.
    case draft(UUID)
    /// Code file in a project root.
    case code(root: String, path: String)
    /// Git comparison in a project root, with revisions resolved to full IDs.
    case comparison(root: String, compare: ProjectCompare)

    var isProject: Bool {
        switch self {
        case .code, .comparison: true
        case .stored, .file, .draft: false
        }
    }

    /// Two subjects share a tab when their identities match: stored by `(storeId, document)`,
    /// file by canonical path, draft by WorkingDocument id, code by `(root, path)`, and
    /// comparison by `(root, compare)`.
    func matchesIdentity(_ other: TabSubject) -> Bool {
        switch (self, other) {
        case (.stored(_, let s1, let d1, _), .stored(_, let s2, let d2, _)):
            return s1 == s2 && d1 == d2
        case (.file(let p1), .file(let p2)):
            return p1 == p2
        case (.draft(let id1), .draft(let id2)):
            return id1 == id2
        case (.code(let r1, let p1), .code(let r2, let p2)):
            return r1 == r2 && p1 == p2
        case (.comparison(let r1, let c1), .comparison(let r2, let c2)):
            return r1 == r2 && c1 == c2
        default:
            return false
        }
    }
}

/// One open tab in a pane. `id` is the tab's live document UUID (`handle = "<workspace>:<id>"`).
struct PaneTab: Identifiable, Equatable, Sendable {
    let id: UUID
    var subject: TabSubject
    /// Bridge tab kind: `published | response | file | scratchpad | copy | local-file | code | comparison`.
    var kind: String
    var title: String
    var dirty: Bool
    /// At most one tab per pane is the preview tab.
    var preview: Bool
    /// For comparison tabs, the currently displayed file path inside the comparison.
    var shownPath: String?
    /// For comparison tabs, the typed comparison name shown in the place line and picker.
    var displayCompare: ProjectCompare?
    /// For code tabs, the requested target line number.
    var line: Int?

    /// View kind reported in the live protocol's `tabs` array (`project` for code and comparison tabs).
    var liveViewKind: String {
        subject.isProject ? "project" : kind
    }

    static func comparisonTitle(_ compare: ProjectCompare) -> String {
        switch compare {
        case .uncommitted: "Changes"
        case .staged: "Staged"
        case .unstaged: "Unstaged"
        case .commit(let rev): "Commit \(String(rev.prefix(7)))"
        case .range(let base, let head): "\(String(base.prefix(7)))..\(String(head.prefix(7)))"
        case .branch(let base, let head): "\(String(base.prefix(7)))...\(String(head.prefix(7)))"
        }
    }

    static func draftKind(for destination: EditDestination) -> String {
        switch destination {
        case .published: "published"
        case .copy: "copy"
        case .file: "local-file"
        case .scratchpad: "scratchpad"
        }
    }
}

/// Owns a pane's root, tabs (including the single preview tab), mirrored Explorer state, and
/// shared project and Library services.
@MainActor @Observable
final class PaneSession {
    var root: PaneRoot
    var tabs: [PaneTab] = []
    var active: UUID?
    var preview: UUID?
    var explorer: ExplorerState
    let projects: ProjectService
    let library: LibraryService
    /// Live handle identity used when no tabs are open.
    let emptyDocumentID = UUID()

    var activeTab: PaneTab? {
        guard let active else { return nil }
        return tabs.first { $0.id == active }
    }

    init(root: PaneRoot, state: ReadingStateStore, storeRoot: String?, stateDirectory: URL,
         initialSection: ExplorerState.Section = .files) {
        self.root = root
        self.explorer = ExplorerState(open: state.explorerOpen, width: state.explorerWidth, section: initialSection)
        self.projects = ProjectService(stateDirectory: stateDirectory)
        self.library = LibraryService(state: state, storeRoot: storeRoot, repositoryRoot: root.repositoryRoot)
    }

    /// Updates the Explorer root after opening its repository (resolving git status and main
    /// worktree root for `.pi/markdown/`).
    @discardableResult
    func setRoot(_ folder: String) async -> PaneRoot? {
        guard let canonical = ProjectRepository.canonical(folder) else { return nil }
        let repo = try? await projects.repository(for: canonical)
        let next = PaneRoot(path: canonical, git: repo?.git != nil, repositoryRoot: repo?.repositoryRoot ?? canonical)
        if next.path != root.path {
            // Reset tree-specific folder expansion when switching Explorer roots.
            explorer.files = ExplorerState.Files()
            explorer.changes = ExplorerState.Changes()
        }
        root = next
        library.repositoryRoot = next.repositoryRoot
        return next
    }

    // MARK: - Tab operations

    struct OpenOutcome: Equatable {
        var tab: PaneTab
        var replacedPreview: PaneTab?
        var existed: Bool
    }

    func tab(id: UUID) -> PaneTab? {
        tabs.first { $0.id == id }
    }

    func findTab(matching subject: TabSubject) -> PaneTab? {
        tabs.first { $0.subject.matchesIdentity(subject) }
    }

    /// Opens or activates a tab for `subject`. Matching an existing tab never duplicates it; if it
    /// was the preview tab, a keep-open action (`preview: false`) promotes it to an ordinary tab.
    /// Otherwise a preview open replaces any existing preview tab in place, or inserts right of
    /// the active tab. An ordinary open always inserts right of the active tab.
    @discardableResult
    func openTab(subject: TabSubject, kind: String, title: String, dirty: Bool = false, preview isPreview: Bool,
                 id: UUID = UUID(), shownPath: String? = nil, line: Int? = nil,
                 displayCompare: ProjectCompare? = nil) -> OpenOutcome {
        if let index = tabs.firstIndex(where: { $0.subject.matchesIdentity(subject) }) {
            // Stored pin changes update the existing tab in place (pinning stops following;
            // unpinning makes it follow again).
            if case .stored = subject { tabs[index].subject = subject }
            if let shownPath { tabs[index].shownPath = shownPath }
            if let line { tabs[index].line = line }
            if let displayCompare { tabs[index].displayCompare = displayCompare; tabs[index].title = title }
            if !isPreview, tabs[index].preview {
                tabs[index].preview = false
                if preview == tabs[index].id { preview = nil }
            }
            active = tabs[index].id
            return OpenOutcome(tab: tabs[index], replacedPreview: nil, existed: true)
        }
        let next = PaneTab(id: id, subject: subject, kind: kind, title: title, dirty: dirty,
                           preview: isPreview, shownPath: shownPath, displayCompare: displayCompare, line: line)
        if isPreview, let previewId = preview, let index = tabs.firstIndex(where: { $0.id == previewId }) {
            let replaced = tabs[index]
            tabs[index] = next
            preview = next.id
            active = next.id
            return OpenOutcome(tab: next, replacedPreview: replaced, existed: false)
        }
        let insertion: Int
        if let activeId = active, let index = tabs.firstIndex(where: { $0.id == activeId }) {
            insertion = index + 1
        } else {
            insertion = tabs.count
        }
        tabs.insert(next, at: insertion)
        if isPreview { preview = next.id }
        active = next.id
        return OpenOutcome(tab: next, replacedPreview: nil, existed: false)
    }

    @discardableResult
    func activateTab(_ id: UUID) -> PaneTab? {
        guard let tab = tabs.first(where: { $0.id == id }) else { return nil }
        active = id
        return tab
    }

    /// Promotes a preview tab to an ordinary tab. Returns true when its preview flag cleared.
    @discardableResult
    func keepTab(_ id: UUID) -> Bool {
        guard let index = tabs.firstIndex(where: { $0.id == id }), tabs[index].preview else { return false }
        tabs[index].preview = false
        if preview == id { preview = nil }
        return true
    }

    /// Promotes a Read tab in place when it turns into a draft (`editReading` keeps the same UUID).
    @discardableResult
    func promoteReadingToDraft(id: UUID, kind: String, title: String, dirty: Bool) -> Bool {
        guard let index = tabs.firstIndex(where: { $0.id == id }) else { return false }
        tabs[index].subject = .draft(id)
        tabs[index].kind = kind
        tabs[index].title = title
        tabs[index].dirty = dirty
        if tabs[index].preview {
            tabs[index].preview = false
            if preview == id { preview = nil }
        }
        return true
    }

    @discardableResult
    func updateTab(_ id: UUID, title: String? = nil, kind: String? = nil, dirty: Bool? = nil,
                   shownPath: String? = nil, clearShownPath: Bool = false) -> Bool {
        guard let index = tabs.firstIndex(where: { $0.id == id }) else { return false }
        var changed = false
        if let title, tabs[index].title != title { tabs[index].title = title; changed = true }
        if let kind, tabs[index].kind != kind { tabs[index].kind = kind; changed = true }
        if let dirty, tabs[index].dirty != dirty { tabs[index].dirty = dirty; changed = true }
        if clearShownPath, tabs[index].shownPath != nil { tabs[index].shownPath = nil; changed = true }
        else if let shownPath, tabs[index].shownPath != shownPath { tabs[index].shownPath = shownPath; changed = true }
        return changed
    }

    struct CloseOutcome: Equatable {
        var closed: PaneTab
        var nextActive: PaneTab?
        var wasActive: Bool
    }

    /// Removes `id` from the tab strip. When the active tab closes, the tab to the right becomes
    /// active, else the one to the left, else nil (empty state).
    @discardableResult
    func closeTab(_ id: UUID) -> CloseOutcome? {
        guard let index = tabs.firstIndex(where: { $0.id == id }) else { return nil }
        let closed = tabs.remove(at: index)
        if preview == id { preview = nil }
        let wasActive = active == id
        let next: PaneTab?
        if wasActive {
            if tabs.isEmpty {
                active = nil
                next = nil
            } else if index < tabs.count {
                active = tabs[index].id
                next = tabs[index]
            } else {
                active = tabs[index - 1].id
                next = tabs[index - 1]
            }
        } else {
            next = activeTab
        }
        return CloseOutcome(closed: closed, nextActive: next, wasActive: wasActive)
    }

    /// Next tab with wrap-around (⌃Tab / ⇧⌘]).
    func nextTabID() -> UUID? {
        guard tabs.count > 1, let active, let index = tabs.firstIndex(where: { $0.id == active }) else { return nil }
        return tabs[(index + 1) % tabs.count].id
    }

    /// Previous tab with wrap-around (⇧⌃Tab / ⇧⌘[).
    func previousTabID() -> UUID? {
        guard tabs.count > 1, let active, let index = tabs.firstIndex(where: { $0.id == active }) else { return nil }
        return tabs[(index - 1 + tabs.count) % tabs.count].id
    }

    /// 1-based tab selection (⌘1 to ⌘8).
    func tabID(at oneBasedIndex: Int) -> UUID? {
        guard oneBasedIndex >= 1, oneBasedIndex <= tabs.count else { return nil }
        return tabs[oneBasedIndex - 1].id
    }

    // MARK: - Envelopes and live views

    func paneEnvelope(workspace: EditorWorkspace? = nil) -> [String: Any] {
        let rootPrefix = root.path == "/" ? "/" : root.path + "/"
        let repoDocsPrefix = (root.repositoryRoot == "/" ? "" : root.repositoryRoot) + "/.pi/markdown/"
        let tabPayloads: [[String: Any]] = tabs.map { tab in
            var item: [String: Any] = [
                "id": tab.id.uuidString,
                "kind": tab.kind,
                "title": tab.title,
                "dirty": tab.dirty,
                "active": tab.id == active,
                "preview": tab.preview,
            ]
            switch tab.subject {
            case .stored(_, _, let documentId, _):
                item["documentId"] = documentId
            case .file(let filePath):
                item["filePath"] = filePath
                if filePath.hasPrefix(rootPrefix) {
                    let rel = String(filePath.dropFirst(rootPrefix.count))
                    if ProjectPath.isValid(rel) { item["path"] = rel }
                }
                if filePath.hasPrefix(repoDocsPrefix) {
                    let rel = String(filePath.dropFirst(repoDocsPrefix.count))
                    if ProjectPath.isValid(rel) { item["repositoryPath"] = rel }
                }
            case .draft(let draftId):
                if let destination = workspace?.documents.first(where: { $0.id == draftId })?.session.record.destination {
                    switch destination {
                    case .published(let base):
                        item["documentId"] = base.document
                    case .file(let base):
                        item["filePath"] = base.path
                        if base.path.hasPrefix(rootPrefix) {
                            let rel = String(base.path.dropFirst(rootPrefix.count))
                            if ProjectPath.isValid(rel) { item["path"] = rel }
                        }
                        if base.path.hasPrefix(repoDocsPrefix) {
                            let rel = String(base.path.dropFirst(repoDocsPrefix.count))
                            if ProjectPath.isValid(rel) { item["repositoryPath"] = rel }
                        }
                    case .scratchpad, .copy:
                        break
                    }
                }
            case .code(let tabRoot, let relPath):
                if tabRoot == root.path { item["path"] = relPath }
            case .comparison(let tabRoot, let compare):
                item["compare"] = compare.json
                if tabRoot == root.path, let shownPath = tab.shownPath { item["path"] = shownPath }
            }
            return item
        }
        return [
            "v": ReaderBridgeCodec.envelopeVersion,
            "type": "pane",
            "tabs": tabPayloads,
            "root": root.json,
            "explorerAvailable": true,
        ]
    }

    func explorerEnvelope() -> [String: Any] {
        [
            "v": ReaderBridgeCodec.envelopeVersion,
            "type": "explorer",
            "state": explorer.json,
        ]
    }

    func liveTabs(workspaceId: UUID) -> [LiveTab] {
        let workspace = workspaceId.uuidString
        return tabs.prefix(64).map { tab in
            LiveTab(
                handle: workspace + ":" + tab.id.uuidString,
                kind: tab.liveViewKind,
                title: Self.oneLineTitle(tab.title),
                active: tab.id == active,
                dirty: tab.dirty,
                preview: tab.preview
            )
        }
    }

    static func oneLineTitle(_ raw: String) -> String {
        let line = raw.components(separatedBy: CharacterSet.controlCharacters.union(.newlines)).joined(separator: " ")
        let limited = String(decoding: line.utf8.prefix(1024), as: UTF8.self).trimmingCharacters(in: .whitespaces)
        return limited.isEmpty ? "Untitled" : limited
    }
}
