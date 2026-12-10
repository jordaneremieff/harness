import AppKit
import EditorFeature
import NativePane
import MacPlatform
import MarkdownCore
import ReaderFeature

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    let mode: LaunchMode
    private(set) var windows: WindowManager!
    private var paneHost: PaneHost?
    private let livePath: String?
    private var liveConfiguration: CollaborationConfiguration?
    private var startupDeadline: DispatchTime?

    init(mode: LaunchMode, livePath: String? = nil) {
        self.mode = mode; self.livePath = livePath
    }

    /// The reader's own state lives outside every document store. The `ReaderStateDirectory`
    /// default (for example set with `defaults write`) moves it.
    static func stateDirectory() -> URL {
        if let path = UserDefaults.standard.string(forKey: "ReaderStateDirectory"), !path.isEmpty {
            return URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
        }
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("Markdown Reader")
    }

    /// The machine's shared pane appearance file that the install recorded in build.json
    /// (docs/conventions/pane-appearance.md). A bundle without it keeps the choice in memory.
    static func paneAppearanceFile(_ bundle: Bundle = .main) -> URL? {
        guard let resources = bundle.resourceURL,
              let data = try? FileAccess.readRegularFile(resources.appendingPathComponent("build.json"), limit: Limits.recordBytes, missing: .notFound("build.json")),
              let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let path = manifest["paneAppearance"] as? String, path.hasPrefix("/"), !path.utf8.contains(0)
        else { return nil }
        return URL(fileURLWithPath: path)
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        let theme = mode.isCheck ? nil : PaneAppearance(file: Self.paneAppearanceFile())
        let state = ReadingStateStore(directory: mode.isCheck ? nil : Self.stateDirectory(), theme: theme)
        var platform = mode.isCheck ? CheckRunner.platform() : MacPlatform.operations()
        if !mode.isCheck {
            platform.exportRevision = { try await ExportPanel.revision($0, form: $1) }
            platform.savePDF = { try await ExportPanel.pdf($0, name: $1) }
        }
        let zoom = ReaderPageZoom.make(defaults: mode.isCheck ? ReaderPageZoom.checkDefaults() : .standard)
        windows = WindowManager(state: state, platform: platform, zoom: zoom)
        ReaderTheme.follow(state, setsAppearance: !mode.isCheck)
        if mode.isPane { NSApp.mainMenu = buildMenu() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let livePath {
            Task { @MainActor in
                do {
                    let configuration = try CollaborationConfiguration.consume(livePath)
                    liveConfiguration = configuration
                    startupDeadline = try await configuration.reportStarting()
                    finishLaunch()
                } catch {
                    await failLaunch("Request a new reader launch from the original Pi conversation. \(error)")
                }
            }
        } else { finishLaunch() }
    }

    private func failLaunch(_ detail: String, status: Int32 = 1) async -> Never {
        if let liveConfiguration {
            _ = await PaneHost.run(until: .now() + .milliseconds(400)) { _ = await liveConfiguration.reportLaunchFailure(detail) }
        }
        FileHandle.standardError.write(Data(TerminalText.line("Markdown Reader: \(detail)").utf8))
        exit(status)
    }

    private func finishLaunch() {
        if case .editor(let launch) = mode { startEditor(launch); return }
        if case .project(let launch) = mode { startProject(launch); return }
        if case .library(let launch) = mode { startLibrary(launch); return }
        if case .pane(let target) = mode {
            startPane(target)
            return
        }
        if case .direct = mode { refuseDirectLaunch(); return }
        Task { await CheckRunner(mode: mode, windows: windows, live: liveConfiguration).run() }
    }

    /// The reader opens only inside Rex panes. A launch from Finder or the Dock says so and quits.
    private func refuseDirectLaunch() {
        let alert = NSAlert()
        alert.messageText = "Markdown Reader opens inside Rex."
        alert.informativeText = "Use /markdown in Pi."
        NSApp.activate()
        alert.runModal()
        exit(0)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // A quit request to a pane reader, such as a scripted quit or a logout, ends it like its
        // close control: the position is saved and the terminal restored before the exit.
        guard let paneHost else { return .terminateNow }
        paneHost.end(status: 0)
        return .terminateCancel
    }

    private func startEditor(_ launch: EditorLaunch) {
        Task { @MainActor in
            guard let terminal = PaneTerminal() else {
                await failLaunch("The editor pane needs terminal input and output.", status: 2)
            }
            do {
                let (record, origin) = try await Task.detached { try launch.load() }.value
                let workspace = EditorWorkspace(directory: Self.stateDirectory().appendingPathComponent("Drafts"), store: launch.store)
                workspace.launchOrigin = origin; workspace.add(record)
                if let liveConfiguration { workspace.startCollaboration(liveConfiguration, requiresRenderedStart: true) }
                let model = ReaderModel(reference: .file(path: "draft:" + record.id.uuidString), platform: windows.platform, state: windows.state)
                let host = PaneHost(model: model, state: windows.state, terminal: terminal, workspace: workspace)
                paneHost = host
                windows.adoptEditor(host.start(startupDeadline: startupDeadline), workspace: workspace)
            } catch {
                await failLaunch("Editor not opened: \(error)")
            }
        }
    }

    /// `--project`: a pane over the terminal that shows a project folder. With `--live` the
    /// conversation connects through a workspace, as an editor pane does.
    private func startProject(_ launch: ProjectLaunch) {
        Task { @MainActor in
            guard let terminal = PaneTerminal() else {
                await failLaunch("The project pane needs terminal input and output.", status: 2)
            }
            let root = launch.subject.root
            guard await Task.detached(operation: { ProjectRepository.canonical(root) }).value != nil else {
                await failLaunch("\(root) is not a folder.")
            }
            var workspace: EditorWorkspace?
            if liveConfiguration != nil {
                let live = EditorWorkspace(directory: Self.stateDirectory().appendingPathComponent("Drafts"), store: launch.store)
                live.launchOrigin = launch.origin
                workspace = live
            }
            let model = ReaderModel(reference: .file(path: "project:" + root), platform: windows.platform, state: windows.state)
            let host = PaneHost(model: model, state: windows.state, terminal: terminal, workspace: workspace)
            host.project = launch.subject
            host.projectOrigin = launch.origin
            host.onWorkspaceChange = { [weak self] window, workspace in self?.windows.adoptEditor(window, workspace: workspace) }
            paneHost = host
            if let liveConfiguration, let workspace { workspace.startCollaboration(liveConfiguration, requiresRenderedStart: true) }
            let window = host.start(origin: launch.origin, startupDeadline: startupDeadline)
            if let workspace { windows.adoptEditor(window, workspace: workspace) } else { windows.adopt(window, model: model) }
        }
    }

    /// `--library`: a pane on the Library of one store. The store is checked before the terminal
    /// changes. With `--live` the conversation connects through a workspace, as a project pane does.
    private func startLibrary(_ launch: LibraryLaunch) {
        Task { @MainActor in
            let store = launch.store
            let checked = await Task.detached { () -> Result<String, any Error> in
                Result { FileAccess.canonicalPath(try DirectoryStore(root: URL(fileURLWithPath: store)).root.path) }
            }.value
            let root: String
            switch checked {
            case .success(let canonical): root = canonical
            case .failure(let error): await failLaunch("The Library of \(store) cannot be shown: \(error)")
            }
            guard let terminal = PaneTerminal() else {
                await failLaunch("The Library pane needs terminal input and output.", status: 2)
            }
            var workspace: EditorWorkspace?
            if liveConfiguration != nil {
                let live = EditorWorkspace(directory: Self.stateDirectory().appendingPathComponent("Drafts"), store: root)
                live.launchOrigin = launch.origin
                workspace = live
            }
            let model = ReaderModel(reference: .file(path: "library:" + root), platform: windows.platform, state: windows.state)
            let host = PaneHost(model: model, state: windows.state, terminal: terminal, workspace: workspace)
            host.library = root
            host.onWorkspaceChange = { [weak self] window, workspace in self?.windows.adoptEditor(window, workspace: workspace) }
            paneHost = host
            if let liveConfiguration, let workspace { workspace.startCollaboration(liveConfiguration, requiresRenderedStart: true) }
            let window = host.start(origin: launch.origin, startupDeadline: startupDeadline)
            if let workspace { windows.adoptEditor(window, workspace: workspace) } else { windows.adopt(window, model: model) }
        }
    }

    /// Pane mode: checks the store and the document before the terminal changes, so that a wrong
    /// argument ends with one error line and a nonzero status in the pane.
    private func startPane(_ target: LaunchMode.PaneTarget) {
        let label: String
        switch target {
        case .document(_, let document, _): label = document
        case .request(let path): label = URL(fileURLWithPath: path).lastPathComponent
        }
        Task {
            guard let terminal = PaneTerminal() else {
                await failLaunch("--pane needs a terminal on standard input and output.", status: 2)
            }
            let load = Task.detached { () -> Result<(DocumentReference, Int?, String?, LaunchOrigin?), OpenIntakeError> in
                do {
                    switch target {
                    case .document(let root, let document, let pin):
                        let store = try DirectoryStore(root: URL(fileURLWithPath: root))
                        if let pin {
                            let loaded = try store.loadRevision(document, revision: pin.revision)
                            guard loaded.record.digest == pin.digest else {
                                throw OpenIntakeError.invalidRequest("revision \(pin.revision) does not match the supplied digest")
                            }
                        } else {
                            _ = try store.document(document)
                        }
                        return .success((.stored(root: FileAccess.canonicalPath(root), storeId: store.storeId, document: document), pin?.revision, pin?.digest, nil))
                    case .request(let path):
                        let target = try OpenIntake.classify(URL(fileURLWithPath: path))
                        guard case .stored(let store, let request, let file) = target else { throw OpenIntakeError.notAnOpenRequest }
                        _ = try OpenIntake.accept(store, request, requestFile: file)
                        return .success((target.reference, request.revision, request.digest, request.launchOrigin))
                    }
                } catch let error as OpenIntakeError {
                    return .failure(error)
                } catch let error as StoreError {
                    return .failure(.store(error))
                } catch {
                    return .failure(.invalidRequest(error.localizedDescription))
                }
            }
            var outcome: Result<(DocumentReference, Int?, String?, LaunchOrigin?), OpenIntakeError>?
            if let startupDeadline {
                _ = await PaneHost.run(until: startupDeadline) { outcome = await load.value }
            } else { outcome = await load.value }
            guard let outcome else { await failLaunch("The document store did not respond before the startup deadline.") }
            switch outcome {
            case .success(let (reference, revision, digest, origin)):
                let model = ReaderModel(reference: reference, platform: windows.platform, state: windows.state)
                let workspace: EditorWorkspace?
                if livePath != nil {
                    let root: String? = if case .stored(let root, _, _) = reference { root } else { windows.state.selectedStoreRoot }
                    let live = EditorWorkspace(directory: Self.stateDirectory().appendingPathComponent("Drafts"), store: root)
                    live.reading = model; live.launchOrigin = origin
                    if let liveConfiguration { live.startCollaboration(liveConfiguration, requiresRenderedStart: true) }
                    workspace = live
                } else { workspace = nil }
                let host = PaneHost(model: model, state: windows.state, terminal: terminal, workspace: workspace)
                host.onWorkspaceChange = { [weak self] window, workspace in self?.windows.adoptEditor(window, workspace: workspace) }
                paneHost = host
                let window = host.start(revision: revision, digest: digest, origin: origin, startupDeadline: startupDeadline)
                if let workspace { windows.adoptEditor(window, workspace: workspace) }
                else { windows.adopt(window, model: model) }
            case .failure(let error):
                await failLaunch("\(label) cannot be shown: \(error)")
            }
        }
    }

    // MARK: - Menu actions

    @objc func newScratchpad(_ sender: Any?) { paneHost?.newScratchpad() }
    @objc func showDrafts(_ sender: Any?) { paneHost?.newScratchpad(showDrafts: true) }
    @objc func saveEditor(_ sender: Any?) { windows.keyEditor?.save() }
    @objc func saveEditorAs(_ sender: Any?) { windows.keyEditor?.saveAs() }

    @objc func showLibrary(_ sender: Any?) { paneHost?.showLibrary() }

    /// Open… adds a local Markdown file to the pane's editor.
    @objc func openDocument(_ sender: Any?) { (paneHost?.workspace ?? windows.keyEditor)?.openFile() }

    /// Open Folder…: the pane shows the chosen folder in place.
    @objc func openFolder(_ sender: Any?) {
        Task { @MainActor in
            guard let root = await ProjectSurface.chooseFolder(window: nil),
                  let surface = windows.keySurface ?? windows.keyContainer?.document else { return }
            let container = ProjectContainer.wrap(surface) {
                ProjectSurface(state: windows.state, platform: windows.platform, stateDirectory: Self.stateDirectory())
            }
            await container.showProject(ProjectSubject(root: root, compareDefault: true))
        }
    }

    private func withModel(_ action: @escaping (ReaderModel) async -> Void) {
        guard let model = windows.keyModel else { return }
        let surface = windows.keySurface
        Task { await surface?.waitForPendingChanges(); await action(model) }
    }

    private func pageCommand(_ name: String, args: [String: Any] = [:]) {
        guard windows.keySurface?.showingLibrary != true else { return }
        windows.keySurface?.sendCommand(name, args: args)
    }
    @objc func undoPage(_ sender: Any?) { editRoute().perform(.undo) }
    @objc func redoPage(_ sender: Any?) { editRoute().perform(.redo) }
    @objc func selectAllPage(_ sender: Any?) { editRoute().perform(.selectAll) }
    /// The page that Undo, Redo and Select All act on: that of the key window. Check mode, whose
    /// offscreen panel never becomes key, names its own.
    lazy var editRoute: () -> PageEditRoute = { [unowned self] in
        PageEditRoute(container: self.windows.keyContainer, surface: self.windows.keySurface)
    }
    @objc func replacePage(_ sender: Any?) { pageCommand("replace") }
    @objc func askAboutSelection(_ sender: Any?) {
        // On the project page, Ask about Selection asks about the selected lines or the current line.
        if let container = windows.keyContainer, container.showingProject { container.project.sendCommand("askSelection"); return }
        pageCommand("askSelection")
    }
    @objc func askAboutDocument(_ sender: Any?) {
        // On the project page, Ask about Document asks about the shown file or its changes.
        if let container = windows.keyContainer, container.showingProject { container.project.sendCommand("askDocument"); return }
        pageCommand("askDocument")
    }
    @objc func copyMarkdown(_ sender: Any?) { pageCommand("copyMarkdown") }
    @objc func copyPassage(_ sender: Any?) { pageCommand("copyPassage") }

    @objc func showFind(_ sender: Any?) { pageCommand("find") }
    @objc func findNext(_ sender: Any?) { pageCommand("findNext") }
    @objc func findPrevious(_ sender: Any?) { pageCommand("findPrevious") }
    @objc func toggleOutline(_ sender: Any?) { pageCommand("toggleOutline") }
    @objc func goBack(_ sender: Any?) {
        // A document that the Library opened goes back to the Library when it has no earlier page.
        if let surface = windows.keySurface, surface.canReturnToLibrary, surface.commandEnabled("back") != true {
            Task { _ = await surface.returnToLibrary() }
            return
        }
        // A document that the project opened goes back to the project when it has no earlier page.
        if let container = windows.keyContainer, container.canGoBack, windows.keySurface?.commandEnabled("back") != true {
            container.back(); return
        }
        pageCommand("back")
    }
    @objc func goForward(_ sender: Any?) { pageCommand("forward") }
    @objc func toggleSource(_ sender: Any?) { pageCommand("showSource") }
    @objc func toggleWrap(_ sender: Any?) { withModel { $0.toggleWrap() } }
    @objc func actualImageSize(_ sender: Any?) { pageCommand("imageZoom", args: ["mode": "actual"]) }
    @objc func zoomToFit(_ sender: Any?) { pageCommand("imageZoom", args: ["mode": "fit"]) }
    @objc func inspectImage(_ sender: Any?) { pageCommand("inspectImage", args: ["index": 0]) }
    @objc func refreshDocument(_ sender: Any?) { withModel { await $0.refresh() } }
    @objc func olderRevision(_ sender: Any?) { withModel { await $0.showAdjacentRevision(newer: false) } }
    @objc func newerRevision(_ sender: Any?) { withModel { await $0.showAdjacentRevision(newer: true) } }
    @objc func reviewChanges(_ sender: Any?) {
        if windows.keySurface?.pageState["overlay"] as? String == "review" { pageCommand("escape") }
        else { pageCommand("showReview", args: ["against": windows.keyEditor?.active == nil ? "previous" : "base"]) }
    }
    @objc func goToRevision(_ sender: Any?) { pageCommand("showReview") }
    @objc func showDetails(_ sender: Any?) { pageCommand("showDetails") }
    @objc func exportArchive(_ sender: Any?) { withModel { await $0.exportRevision(.archive) } }
    @objc func exportSharing(_ sender: Any?) { withModel { await $0.exportRevision(.sharing) } }
    @objc func exportPDF(_ sender: Any?) { withModel { await $0.exportCurrentPagePDF() } }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard let action = item.action else { return true }
        if [#selector(askAboutSelection(_:)), #selector(askAboutDocument(_:))].contains(action), let container = windows.keyContainer,
           container.showingProject {
            return container.project.repository != nil
        }
        if [#selector(askAboutSelection(_:)), #selector(askAboutDocument(_:))].contains(action) {
            guard let workspace = windows.keyEditor, let client = workspace.collaboration else { return false }
            return !client.isClosed && !workspace.closing && windows.keySurface?.commandEnabled(action == #selector(askAboutSelection(_:)) ? "askSelection" : "askDocument") == true
        }
        if [#selector(newScratchpad(_:)), #selector(showDrafts(_:)), #selector(showLibrary(_:)), #selector(openFolder(_:))].contains(action) { return true }
        if windows.keySurface?.showingLibrary == true {
            // The Library takes the editing keys of its fields and no document command.
            if let edit = PageEditRoute.Action(menuAction: action), let enabled = editRoute().enabled(edit) { return enabled }
            return action == #selector(openDocument(_:)) && (paneHost?.workspace ?? windows.keyEditor) != nil
        }
        if action == #selector(openDocument(_:)) { return (paneHost?.workspace ?? windows.keyEditor) != nil }
        if [#selector(saveEditor(_:)), #selector(saveEditorAs(_:))].contains(action) { return windows.keyEditor?.active != nil }
        if let edit = PageEditRoute.Action(menuAction: action), let enabled = editRoute().enabled(edit) { return enabled }
        if action == #selector(goBack(_:)) {
            return windows.keySurface?.commandEnabled("back") == true || windows.keyContainer?.canGoBack == true || windows.keySurface?.canReturnToLibrary == true
        }
        if action == #selector(goForward(_:)) { return windows.keySurface?.commandEnabled("forward") == true }
        guard let model = windows.keyModel else { return false }
        switch action {
        case #selector(toggleOutline(_:)):
            item.state = windows.state.outlineOpen ? .on : .off
            return !(model.rendered?.outline.isEmpty ?? true)
        case #selector(exportArchive(_:)), #selector(exportSharing(_:)):
            return model.snapshot?.record != nil
        case #selector(exportPDF(_:)):
            return model.canExportPDF
        case #selector(toggleSource(_:)):
            item.state = windows.keySurface?.pageState["overlay"] as? String == "source" ? .on : .off
            return model.snapshot != nil
        case #selector(zoomToFit(_:)), #selector(actualImageSize(_:)):
            return windows.keySurface?.pageState["overlay"] as? String == "image"
        case #selector(inspectImage(_:)):
            item.title = "Inspect Image"
            return !(model.rendered?.images.isEmpty ?? true)
        case #selector(toggleWrap(_:)):
            item.state = model.settings.wrapCode ? .on : .off
            return true
        case #selector(refreshDocument(_:)):
            return model.snapshot != nil && !model.isDraft
        case #selector(olderRevision(_:)):
            guard let revision = model.snapshot?.revision else { return false }
            return revision > 1
        case #selector(newerRevision(_:)):
            guard let revision = model.snapshot?.revision else { return false }
            return revision < (model.latestRevision ?? revision)
        case #selector(reviewChanges(_:)):
            item.title = windows.keySurface?.pageState["overlay"] as? String == "review" ? "Close Comparison" : "Review Changes"
            if let workspace = windows.keyEditor, workspace.reading == nil, let document = workspace.active {
                switch document.session.record.destination { case .published, .copy: return true; default: return false }
            }
            return model.canReviewChanges
        case #selector(goToRevision(_:)):
            return model.canReviewChanges
        default:
            return model.snapshot != nil
        }
    }

    // MARK: - Menu bar

    private func item(_ title: String, _ action: Selector, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.target = target ?? self
        return item
    }

    private func standard(_ title: String, _ action: Selector, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        return item
    }

    private func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
        let menu = NSMenu(title: title)
        for item in items { menu.addItem(item) }
        let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        holder.submenu = menu
        return holder
    }

    /// The pane reader's menu. It has no visible menu bar; the menu supplies key equivalents for
    /// the pane's documents, without opening another window.
    private func buildMenu() -> NSMenu {
        let main = NSMenu()
        main.addItem(submenu("Markdown Reader", [standard("Close Reader", #selector(NSWindow.performClose(_:)), "q")]))
        main.addItem(submenu("File", [
            item("New Scratchpad", #selector(newScratchpad(_:)), "n"),
            item("Open…", #selector(openDocument(_:)), "o"),
            item("Open Folder…", #selector(openFolder(_:)), "o", [.command, .shift]),
            item("Save", #selector(saveEditor(_:)), "s"),
            item("Save As…", #selector(saveEditorAs(_:)), "s", [.command, .shift]),
            item("Recoverable Drafts", #selector(showDrafts(_:)), "d", [.command, .shift]),
            item("Library", #selector(showLibrary(_:)), "l", [.command, .shift]),
            standard("Close", #selector(NSWindow.performClose(_:)), "w"),
        ]))
        main.addItem(editMenu())
        main.addItem(viewMenu())
        main.addItem(documentMenu())
        return main
    }

    func editMenu() -> NSMenuItem {
        submenu("Edit", [
            item("Undo", #selector(undoPage(_:)), "z"),
            item("Redo", #selector(redoPage(_:)), "z", [.command, .shift]),
            .separator(),
            standard("Cut", #selector(NSText.cut(_:)), "x"),
            standard("Paste", #selector(NSText.paste(_:)), "v"),
            standard("Copy", #selector(NSText.copy(_:)), "c"),
            item("Copy Passage with Source", #selector(copyPassage(_:)), "c", [.command, .option]),
            item("Copy Markdown", #selector(copyMarkdown(_:)), "c", [.command, .shift]),
            item("Select All", #selector(selectAllPage(_:)), "a"),
            item("Edit in Source", #selector(toggleSource(_:)), "e"),
            .separator(),
            item("Ask about Selection…", #selector(askAboutSelection(_:)), "d"),
            item("Ask about Document…", #selector(askAboutDocument(_:)), "m", [.command, .option]),
            .separator(),
            submenu("Find", [
                item("Find…", #selector(showFind(_:)), "f"),
                item("Find and Replace…", #selector(replacePage(_:)), "f", [.command, .option]),
                item("Find Next", #selector(findNext(_:)), "g"),
                item("Find Previous", #selector(findPrevious(_:)), "g", [.command, .shift]),
            ]),
        ])
    }

    private func viewMenu() -> NSMenuItem {
        var items: [NSMenuItem] = [
            item("Show Outline", #selector(toggleOutline(_:)), "s", [.command, .control]),
            item("Show Source", #selector(toggleSource(_:)), "u", [.command, .option]),
            item("Wrap Code Lines", #selector(toggleWrap(_:)), "l", [.command, .option]),
            .separator(),
        ]
        items += ReaderPageZoom.menuItems(windows.zoom)
        items += [
            submenu("Image", [
                item("Actual Size", #selector(actualImageSize(_:)), "0", [.command, .option]),
                item("Zoom to Fit", #selector(zoomToFit(_:)), "9"),
            ]),
            .separator(),
            item("Inspect Image", #selector(inspectImage(_:)), "i", [.command, .shift]),
        ]
        return submenu("View", items)
    }

    private func documentMenu() -> NSMenuItem {
        submenu("Document", [
            item("Go Back", #selector(goBack(_:)), "["),
            item("Go Forward", #selector(goForward(_:)), "]"),
            .separator(),
            item("Show Latest Revision", #selector(refreshDocument(_:)), "r"),
            item("Older Revision", #selector(olderRevision(_:)), "[", [.command, .option]),
            item("Newer Revision", #selector(newerRevision(_:)), "]", [.command, .option]),
            item("Go to Revision…", #selector(goToRevision(_:)), "g", [.command, .option]),
            item("Review Changes", #selector(reviewChanges(_:)), ""),
            .separator(),
            item("Document Details", #selector(showDetails(_:)), "i"),
            .separator(),
            item("Export Revision Archive…", #selector(exportArchive(_:)), "e", [.command, .shift]),
            item("Export Sharing Copy…", #selector(exportSharing(_:)), "e", [.command, .option]),
            item("Export Current Page PDF…", #selector(exportPDF(_:)), ""),
        ])
    }
}

/// Where Edit > Undo, Redo and Select All act: the focused field of the project page while a
/// project is shown, otherwise the document page.
@MainActor
struct PageEditRoute {
    enum Action {
        case undo, redo, selectAll

        init?(menuAction: Selector) {
            switch menuAction {
            case #selector(AppDelegate.undoPage(_:)): self = .undo
            case #selector(AppDelegate.redoPage(_:)): self = .redo
            case #selector(AppDelegate.selectAllPage(_:)): self = .selectAll
            default: return nil
            }
        }

        /// The standard action that the project page's field takes.
        var standard: Selector {
            switch self {
            case .undo: Selector(("undo:"))
            case .redo: Selector(("redo:"))
            case .selectAll: #selector(NSText.selectAll(_:))
            }
        }

        /// The command that the document page takes.
        var command: String {
            switch self {
            case .undo: "undo"
            case .redo: "redo"
            case .selectAll: "selectAll"
            }
        }
    }

    let container: ProjectContainer?
    let surface: ReaderSurface?

    private var project: ProjectSurface? { container.flatMap { $0.showingProject ? $0.project : nil } }
    private var library: LibrarySurface? { surface.flatMap { $0.showingLibrary ? $0.library : nil } }

    func perform(_ action: Action) {
        if let project { project.edit(action.standard) } else if let library { library.edit(action.standard) } else { surface?.sendCommand(action.command) }
    }

    /// Whether the menu item is enabled; nil leaves Select All without a document surface to the
    /// reader window rules.
    func enabled(_ action: Action) -> Bool? {
        if let project { return project.canEdit(action.standard) }
        if let library { return library.canEdit(action.standard) }
        switch action {
        case .undo, .redo: return surface?.commandEnabled(action.command) == true
        case .selectAll: return surface.map { $0.model.snapshot != nil }
        }
    }
}
