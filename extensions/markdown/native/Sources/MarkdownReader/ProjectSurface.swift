import AppKit
import MarkdownCore
import ReaderFeature

/// The project page (`project.html`) and its native data: the tree, files, comparisons and
/// differences of one folder. The page never writes under the root, and nothing here runs the
/// folder's content: listings come from fixed git plumbing and bytes are read, never executed.
@MainActor
final class ProjectSurface: NSView {
    let page: ReaderWebPage
    let state: ReadingStateStore
    let platform: ReaderPlatform
    /// The reader's state directory, which holds recent roots and Reviewed marks.
    let stateDirectory: URL
    private(set) var subject: ProjectSubject?
    private(set) var repository: ProjectRepository?
    /// Whether a conversation is connected. The page shows Ask's reason from it.
    var live = false
    /// Opens a Markdown file of the project in this window.
    var onOpenFile: ((String) -> Void)?
    /// Returns focus as the window or pane does; false when it has no way to.
    var onReturnFocus: (() -> Bool)?
    /// The terminal that launched this project, for a window's return.
    var origin: LaunchOrigin?
    /// Runs when the shown view changes: the view, the file and the comparison.
    var onView: ((LivePaneView) -> Void)?
    private(set) var view: LivePaneView?
    private(set) var pageState: [String: Any] = [:]
    /// The conversation and review store for comments on code; nil without a conversation.
    var reviewLink: () -> ProjectReviewLink? = { nil }
    /// The batches this page sent, by request ID, with the scope that keeps them.
    var reviewRequests: [String: (scope: ReviewScope, comments: ReaderReviewComments)] = [:]
    /// Keys this page's pending review records apart from those of document pages.
    let reviewDocument = UUID()
    private(set) var delivered = false
    private var everDelivered = false
    private var showToken = UUID()
    private var shownView: ProjectSubject.View = .files
    private var shownPath: String?
    private var shownCompare: ProjectCompare?

    init(state: ReadingStateStore, platform: ReaderPlatform, stateDirectory: URL, webRoot: URL? = nil) {
        self.state = state; self.platform = platform; self.stateDirectory = stateDirectory
        page = ReaderWebPage(webRoot: webRoot ?? Bundle.main.resourceURL!.appendingPathComponent("web"), entry: "project.html")
        super.init(frame: NSRect(x: 0, y: 0, width: 640, height: 480))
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
                guard let self, let subject = self.subject else { return }
                self.delivered = false
                try? await self.page.reload()
                _ = await self.show(subject)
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

    // MARK: - Showing a subject

    /// Shows a subject in the page: a new root opens its repository and sends `project`; another
    /// place in the same root sends `projectNavigate`. True when the page accepted it.
    @discardableResult
    func show(_ requested: ProjectSubject) async -> Bool {
        let token = UUID()
        showToken = token
        guard let canonical = ProjectRepository.canonical(requested.root) else { return false }
        var next = requested
        next.root = canonical
        if repository?.root != canonical {
            let opened = await Task.detached { try? ProjectRepository.open(canonical) }.value
            guard showToken == token, let opened else { return false }
            repository = opened
            delivered = false
        }
        do { try await page.load() } catch { return false }
        guard showToken == token else { return false }
        subject = next
        let result: Any?
        let fresh = !delivered
        do {
            if delivered {
                result = try await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "projectNavigate", "subject": next.json])
            } else {
                result = try await page.send(projectEnvelope(next))
            }
        } catch { return false }
        guard showToken == token, (result as? Bool) != false else { return false }
        delivered = true; everDelivered = true
        if fresh { await replayReplies() }
        await applySettings()
        ProjectRecents(directory: stateDirectory).add(canonical)
        shownView = next.view
        shownPath = next.path
        shownCompare = next.view == .changes ? (next.compare ?? .uncommitted) : nil
        if let compare = shownCompare, let repository {
            shownCompare = (await Task.detached { try? repository.resolve(compare) }.value)?.resolved ?? compare
        }
        publishView()
        return true
    }

    /// Sends a standard editing action (Undo, Redo, Select All) to the page, which applies it to
    /// its focused field or its text.
    func edit(_ action: Selector) {
        _ = page.webView.tryToPerform(action, with: nil)
    }

    func canEdit(_ action: Selector) -> Bool {
        guard let target = NSApp.target(forAction: action, to: page.webView, from: nil) as? NSResponder else { return false }
        guard let validator = target as? NSUserInterfaceValidations else { return true }
        let item = NSMenuItem(title: "", action: action, keyEquivalent: "")
        return validator.validateUserInterfaceItem(item)
    }

    /// A native command that the project page handles, such as `askSelection`.
    func sendCommand(_ name: String) {
        guard delivered else { return }
        Task { _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": name, "args": [String: Any]()]) }
    }

    private func projectEnvelope(_ subject: ProjectSubject) -> [String: Any] {
        let name = (subject.root as NSString).lastPathComponent
        var git: [String: Any] = ["available": repository?.git != nil]
        if let reason = repository?.gitReason { git["reason"] = reason }
        if let head = repository?.git?.head { git["head"] = ["id": head.id, "short": head.short, "subject": head.subject] }
        let recent = ProjectRecents(directory: stateDirectory).roots().map { ["root": $0, "name": ($0 as NSString).lastPathComponent] }
        return ["v": ReaderBridgeCodec.envelopeVersion, "type": "project", "subject": subject.json, "title": name.isEmpty ? subject.root : name,
                "rootDisplay": Self.display(subject.root), "git": git, "capabilities": ["live": live],
                "recent": recent, "reviewKey": ReaderBridgeCodec.projectReviewPrefix + subject.root]
    }

    /// A root as the place line shows it: the home folder as `~`.
    static func display(_ root: String) -> String {
        let home = NSHomeDirectory()
        if root == home { return "~" }
        if root.hasPrefix(home + "/") { return "~" + root.dropFirst(home.count) }
        return root
    }

    private func publishView() {
        guard let subject else { return }
        var project = LiveProjectView(root: subject.root, view: shownView.rawValue, path: shownPath, compare: nil)
        if shownView == .changes { project.compare = LiveProjectCompare(shownCompare ?? .uncommitted) }
        let name = (subject.root as NSString).lastPathComponent
        let next = LivePaneView(kind: "project", title: name.isEmpty ? subject.root : name, mode: "reading", dirty: false, conflict: false, project: project)
        guard next != view else { return }
        view = next
        onView?(next)
    }

    // MARK: - Settings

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
        let settings = state.settings
        _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": "applySettings", "args": [
            "zoom": ReaderZoom.shared.payload, "codeWrap": settings.wrapCode, "appearance": state.appearance,
            "darkTheme": state.darkTheme, "outlineWidth": state.outlineWidth, "outlineOpen": state.outlineOpen]])
    }

    private func saveSettings(_ patch: [String: Any]) {
        state.settings = PageSettings(wrapCode: patch["codeWrap"] as? Bool ?? state.settings.wrapCode)
        state.setPresentation(appearance: patch["appearance"] as? String, darkTheme: patch["darkTheme"] as? String,
                              outlineWidth: patch["outlineWidth"] as? Double, outlineOpen: patch["outlineOpen"] as? Bool)
    }

    // MARK: - Page requests

    private struct Refusal: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    private func repositoryWithGit() throws -> ProjectRepository {
        guard let repository else { throw Refusal("No project is open.") }
        guard repository.git != nil else { throw Refusal(repository.gitReason ?? ProjectError.notRepository.description) }
        return repository
    }

    private func receive(_ message: [String: Any]) async throws -> [String: Any] {
        guard let type = message["type"] as? String else { throw Refusal("The message has no type.") }
        switch type {
        case "ready":
            // A reloaded page needs its project again.
            if everDelivered, let subject {
                delivered = false
                Task { _ = await self.show(subject) }
            }
            return [:]
        case "state":
            pageState = message
            return [:]
        case "command":
            let name = message["name"] as? String ?? "", args = message["args"] as? [String: Any] ?? [:]
            if name == "setReviewDraft" { return await setReviewDraft(args) }
            if name == "setReviewComment" { return await setReviewComment(args) }
            return try await command(name, args: args)
        case "query":
            switch message["kind"] as? String {
            case "reviewComments": return try await reviewSheet(message)
            case "reviewDraft": return try await reviewDraft(message)
            case "markdown":
                // An agent's answer on a card: Markdown that belongs to no file.
                guard let text = message["text"] as? String else { throw Refusal("The text is missing.") }
                return ["html": await Task.detached(priority: .userInitiated) { MarkdownRenderer.detachedHTML(text) }.value]
            default: throw Refusal("The project page does not handle this query.")
            }
        case "prompt":
            return await sendReview(message)
        case "projectTree":
            guard let repository else { throw Refusal("No project is open.") }
            let folder = message["path"] as? String
            let tree = try await Task.detached {
                if let folder { return try repository.children(of: folder) }
                return try repository.tree()
            }.value
            return ["entries": tree.entries.map(\.json), "truncated": tree.truncated]
        case "projectFile":
            guard let repository, let path = message["path"] as? String else { throw Refusal("No project is open.") }
            let side = message["side"] as? String ?? "worktree"
            if side != "worktree" { _ = try repositoryWithGit() }
            let file = try await Task.detached { try repository.file(path, side: side) }.value
            shownView = .files; shownPath = path; shownCompare = nil
            publishView()
            return file.json
        case "projectCompare":
            let repository = try repositoryWithGit()
            guard let compare = ProjectCompare(json: message["compare"]) else { throw Refusal("The comparison is invalid.") }
            let comparison = try await Task.detached { try repository.compare(compare) }.value
            shownView = .changes; shownCompare = comparison.resolved.resolved
            if let path = shownPath, !comparison.files.contains(where: { $0.path == path }) { shownPath = nil }
            publishView()
            return ["resolved": comparison.resolved.json, "files": comparison.files.map(\.json), "truncated": comparison.truncated,
                    "token": comparison.token]
        case "projectDiff":
            let repository = try repositoryWithGit()
            guard let compare = ProjectCompare(json: message["compare"]), let path = message["path"] as? String else {
                throw Refusal("The comparison is invalid.")
            }
            let oldPath = message["oldPath"] as? String
            let context: Int? = message["context"] as? String == "full" ? nil : (message["context"] as? Int ?? 3)
            let result = try await Task.detached {
                try repository.diff(try repository.resolve(compare), path: path, oldPath: oldPath, context: context)
            }.value
            shownView = .changes; shownPath = path
            publishView()
            return result.json
        case "projectToken":
            let repository = try repositoryWithGit()
            guard let compare = ProjectCompare(json: message["compare"]) else { throw Refusal("The comparison is invalid.") }
            return ["token": try await Task.detached { try repository.token(compare) }.value]
        case "projectLog":
            let repository = try repositoryWithGit()
            let (commits, branch, base) = try await Task.detached { (try repository.log(), repository.branch(), repository.defaultBase()) }.value
            var reply: [String: Any] = ["commits": commits.map { ["id": $0.id, "short": $0.short, "subject": $0.subject, "time": $0.time] }]
            if let branch { reply["branch"] = branch }
            if let base { reply["defaultBase"] = base }
            return reply
        case "projectOpenFile":
            guard let repository, let path = message["path"] as? String else { throw Refusal("No project is open.") }
            let lower = path.lowercased()
            guard [".md", ".markdown", ".mdown", ".mkd"].contains(where: { lower.hasSuffix($0) }) else {
                throw Refusal("Only Markdown files open as documents.")
            }
            let content = try await Task.detached { try repository.worktree(path) }.value
            guard case .bytes = content else {
                throw Refusal("\(path) is not a readable Markdown file in the working tree.")
            }
            guard let onOpenFile else { throw Refusal("This window cannot open documents.") }
            onOpenFile(repository.root + "/" + path)
            return [:]
        case "projectReviewed":
            guard let repository, let compare = ProjectCompare(json: message["compare"]) else { throw Refusal("The comparison is invalid.") }
            let key = (try? await Task.detached { try repository.resolve(compare) }.value)?.resolved ?? compare
            let store = ProjectReviewedStore(directory: stateDirectory, root: repository.root)
            let items = await Task.detached { store.items(for: key) }.value
            return ["items": items.map { ["path": $0.path, "oldDigest": $0.oldDigest, "newDigest": $0.newDigest] }]
        case "projectSetReviewed":
            guard let repository, let compare = ProjectCompare(json: message["compare"]), let path = message["path"] as? String,
                  let oldDigest = message["oldDigest"] as? String, let newDigest = message["newDigest"] as? String,
                  let reviewed = message["reviewed"] as? Bool else { throw Refusal("The Reviewed mark is invalid.") }
            let key = (try? await Task.detached { try repository.resolve(compare) }.value)?.resolved ?? compare
            let store = ProjectReviewedStore(directory: stateDirectory, root: repository.root)
            do {
                try await Task.detached { try store.set(key, path: path, oldDigest: oldDigest, newDigest: newDigest, reviewed: reviewed) }.value
                return ["stored": true]
            } catch { return ["stored": false] }
        default:
            throw Refusal("The project page does not handle \(type).")
        }
    }

    private func command(_ name: String, args: [String: Any]) async throws -> [String: Any] {
        switch name {
        case "copy":
            guard let text = args["text"] as? String else { throw Refusal("Nothing to copy.") }
            platform.copyText(text)
        case "readClipboard":
            // A field's own menu pastes through the host, so WebKit shows no paste permission prompt.
            let text = platform.readText() ?? ""
            guard text.utf8.count <= Limits.sourceBytes else { throw Refusal("The clipboard text is too long to paste.") }
            return ["text": text]
        case "openLink":
            // A link in an answer opens in the browser after he confirms it.
            guard let href = args["href"] as? String, let url = URL(string: href), ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  let window else { throw Refusal("The reader opens only web links.") }
            let alert = NSAlert()
            alert.messageText = "Open this link in your browser?"; alert.informativeText = href
            alert.addButton(withTitle: "Open"); alert.addButton(withTitle: "Cancel")
            let response = await withCheckedContinuation { continuation in alert.beginSheetModal(for: window) { continuation.resume(returning: $0) } }
            if response == .alertFirstButtonReturn, !platform.openExternal(url) { throw Refusal("The browser did not open \(href).") }
        case "returnFocus":
            if onReturnFocus?() == true { break }
            if let origin { _ = await platform.returnToTerminal(origin) }
        case "saveSettings":
            saveSettings(args["patch"] as? [String: Any] ?? [:])
            await applySettings()
        case "zoom":
            guard let step = args["step"] as? Int, [1, -1, 0].contains(step) else { throw Refusal("The zoom step is invalid.") }
            ReaderZoom.shared.step?(step)
            return ["status": "ok"]
        case "openProject":
            guard let root = args["root"] as? String, root.hasPrefix("/") else { throw Refusal("The folder is invalid.") }
            guard await show(ProjectSubject(root: root, view: subject?.view ?? .files, compareDefault: true)) else {
                throw Refusal("\(root) could not be opened.")
            }
        case "openFolder":
            guard let root = await Self.chooseFolder(window: window) else { return ["cancelled": true] }
            guard await show(ProjectSubject(root: root, view: subject?.view ?? .files, compareDefault: true)) else {
                throw Refusal("\(root) could not be opened.")
            }
        default:
            throw Refusal("The project page does not handle the command \(name).")
        }
        return [:]
    }

    /// The folder chooser of Open Folder….
    static func chooseFolder(window: NSWindow?) async -> String? {
        let panel = NSOpenPanel()
        panel.title = "Open Folder"; panel.prompt = "Open"
        panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
        let response: NSApplication.ModalResponse
        if let window {
            response = await withCheckedContinuation { continuation in panel.beginSheetModal(for: window) { continuation.resume(returning: $0) } }
        } else {
            response = await withCheckedContinuation { continuation in panel.begin { continuation.resume(returning: $0) } }
        }
        guard response == .OK, let url = panel.url else { return nil }
        return url.path
    }
}

/// The roots that Open Folder… and the title menu offer: at most ten, newest first, kept in the
/// reader's state directory.
struct ProjectRecents {
    static let limit = 10
    let file: URL

    init(directory: URL) { file = directory.appendingPathComponent("Projects", isDirectory: true).appendingPathComponent("recent.json") }

    func roots() -> [String] {
        guard let data = try? Data(contentsOf: file), data.count <= 256 * 1024,
              let roots = try? JSONDecoder().decode([String].self, from: data) else { return [] }
        return Array(roots.filter { $0.hasPrefix("/") }.prefix(Self.limit))
    }

    func add(_ root: String) {
        let next = Array(([root] + roots().filter { $0 != root }).prefix(Self.limit))
        guard next != roots() else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(next).write(to: file, options: .atomic)
    }
}
