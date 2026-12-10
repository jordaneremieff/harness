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
    weak var paneContainer: PaneContainer?
    var projectService: ProjectService
    private(set) var subject: ProjectSubject?
    private(set) var repository: ProjectRepository?
    /// Whether a conversation is connected. The page shows Ask's reason from it.
    var live = false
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

    init(state: ReadingStateStore, platform: ReaderPlatform, stateDirectory: URL, webRoot: URL? = nil,
         projectService: ProjectService? = nil) {
        self.state = state; self.platform = platform; self.stateDirectory = stateDirectory
        self.projectService = projectService ?? ProjectService(stateDirectory: stateDirectory)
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
            let opened = try? await projectService.repository(for: canonical)
            guard showToken == token, let opened else { return false }
            repository = opened
            delivered = false
        }
        do { try await page.load() } catch { return false }
        guard showToken == token else { return false }
        if !delivered {
            await paneContainer?.awaitInitialState(project: true)
            guard showToken == token else { return false }
        }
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
        if let compare = shownCompare {
            shownCompare = await projectService.resolveCompare(compare, root: canonical)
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

    /// A native command that the project page handles, such as `askSelection` or `focusExplorer`.
    func sendCommand(_ name: String, args: [String: Any] = [:]) {
        guard page.isReady else { return }
        Task { _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": name, "args": args]) }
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
        let explorerRoot = paneContainer?.session.root.path ?? subject.root
        let next = LivePaneView(kind: "project", title: name.isEmpty ? subject.root : name, mode: "reading",
                                root: explorerRoot, dirty: false, conflict: false, project: project)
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
            "darkTheme": state.darkTheme, "explorerWidth": state.explorerWidth, "explorerOpen": state.explorerOpen]])
    }

    private func saveSettings(_ patch: [String: Any]) {
        state.settings = PageSettings(wrapCode: patch["codeWrap"] as? Bool ?? state.settings.wrapCode)
        state.setPresentation(appearance: patch["appearance"] as? String, darkTheme: patch["darkTheme"] as? String,
                              explorerWidth: patch["explorerWidth"] as? Double, explorerOpen: patch["explorerOpen"] as? Bool)
        paneContainer?.syncSettings(fromProject: true)
    }

    // MARK: - Page requests

    private struct Refusal: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    private func activeProjectRoot(for type: String) throws -> String {
        if type == "projectTree", let root = paneContainer?.session.root.path { return root }
        if ["projectFile", "projectDiff"].contains(type), let root = subject?.root ?? repository?.root { return root }
        if let root = paneContainer?.session.root.path ?? subject?.root ?? repository?.root { return root }
        throw Refusal("No project is open.")
    }

    private func receive(_ message: [String: Any]) async throws -> [String: Any] {
        guard let type = message["type"] as? String else { throw Refusal("The message has no type.") }
        switch type {
        case "ready":
            paneContainer?.pageReady(project: true)
            // A reloaded page needs its project again.
            if everDelivered, let subject {
                delivered = false
                Task { _ = await self.show(subject) }
            }
            return [:]
        case "state":
            pageState = message
            return [:]
        case "explorer":
            guard let fields = message["state"] as? [String: Any],
                  let explorer = try? ExplorerState(json: fields) else { throw Refusal("The explorer state is invalid.") }
            paneContainer?.receiveExplorer(explorer, fromProject: true)
            return [:]
        case "command":
            let name = message["name"] as? String ?? "", args = message["args"] as? [String: Any] ?? [:]
            if name == "setReviewDraft" {
                if args["draft"] != nil { paneContainer?.noteActiveInteraction() }
                return await setReviewDraft(args)
            }
            if name == "setReviewComment" { return await setReviewComment(args) }
            return try await command(name, args: args)
        case "query":
            switch message["kind"] as? String {
            case "reviewComments": return try await reviewSheet(message)
            case "reviewDraft": return try await reviewDraft(message)
            case "library", "librarySearch":
                guard let paneContainer else { throw Refusal("The Library is not available.") }
                return try await paneContainer.handleLibraryQuery(message)
            case "markdown":
                // An agent's answer on a card: Markdown that belongs to no file.
                guard let text = message["text"] as? String else { throw Refusal("The text is missing.") }
                return ["html": await Task.detached(priority: .userInitiated) { MarkdownRenderer.detachedHTML(text) }.value]
            default: throw Refusal("The project page does not handle this query.")
            }
        case "prompt":
            let reply = await sendReview(message)
            if reply["accepted"] as? Bool == true { paneContainer?.noteActiveInteraction() }
            return reply
        case "projectTree", "projectToken", "projectLog", "projectReviewed", "projectSetReviewed":
            let root = try activeProjectRoot(for: type)
            guard let reply = try await projectService.handle(message, root: root) else {
                throw Refusal("The project page does not handle \(type).")
            }
            return reply
        case "projectFile":
            let root = try activeProjectRoot(for: type)
            guard let path = message["path"] as? String else { throw Refusal("No file path was given.") }
            let side = message["side"] as? String ?? "worktree"
            let file = try await projectService.file(root: root, path: path, side: side)
            shownView = .files; shownPath = path; shownCompare = nil
            publishView()
            return file.json
        case "projectCompare":
            let root = try activeProjectRoot(for: type)
            guard let compare = ProjectCompare(json: message["compare"]) else { throw Refusal("The comparison is invalid.") }
            let comparison = try await projectService.compare(root: root, compare: compare)
            if subject?.view == .changes, root == subject?.root {
                shownView = .changes; shownCompare = comparison.resolved.resolved
                if let path = shownPath, !comparison.files.contains(where: { $0.path == path }) { shownPath = nil }
                publishView()
            }
            return ["resolved": comparison.resolved.json, "files": comparison.files.map(\.json), "truncated": comparison.truncated,
                    "token": comparison.token]
        case "projectDiff":
            let root = try activeProjectRoot(for: type)
            guard let compare = ProjectCompare(json: message["compare"]), let path = message["path"] as? String else {
                throw Refusal("The comparison is invalid.")
            }
            let oldPath = message["oldPath"] as? String
            let context: Int? = message["context"] as? String == "full" ? nil : (message["context"] as? Int ?? 3)
            let result = try await projectService.diff(root: root, compare: compare, path: path, oldPath: oldPath, context: context)
            shownView = .changes; shownPath = path
            publishView()
            return result.json
        default:
            throw Refusal("The project page does not handle \(type).")
        }
    }

    private func command(_ name: String, args: [String: Any]) async throws -> [String: Any] {
        switch name {
        case "tabActivate", "tabClose", "tabKeep", "tabNew", "newDraft", "explorerOpenPath",
             "explorerOpenChange", "explorerOpenLibrary", "toggleExplorer", "open", "setStanding", "chooseStore":
            guard let paneContainer else { throw Refusal("The pane container is not available.") }
            return try await paneContainer.handleCommand(name, args: args, fromProject: true)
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
            if let paneContainer { return try await paneContainer.handleCommand(name, args: args, fromProject: true) }
            guard let root = args["root"] as? String, root.hasPrefix("/") else { throw Refusal("The folder is invalid.") }
            guard await show(ProjectSubject(root: root, view: subject?.view ?? .files, compareDefault: true)) else {
                throw Refusal("\(root) could not be opened.")
            }
        case "openFolder":
            if let paneContainer { return try await paneContainer.handleCommand(name, args: args, fromProject: true) }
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
