import AppKit
import EditorFeature
import MarkdownCore
import ReaderFeature

/// One pane's unified view stacking the document page (`ReaderSurface`) beneath the project page
/// (`ProjectSurface`). Both pages stay alive; the document page is visible for document tabs and
/// for an empty pane, and the project page is visible for code and comparison tabs.
@MainActor
final class PaneContainer: NSView {
    let session: PaneSession
    let document: ReaderSurface
    let project: ProjectSurface
    private(set) var showingProject = false
    private var rootPrepared: Task<Void, Never>?
    private var documentInitialSync: Task<Void, Never>?
    private var projectInitialSync: Task<Void, Never>?
    var onTabsOrViewChange: (() -> Void)?

    init(session: PaneSession, document: ReaderSurface, project: ProjectSurface) {
        self.session = session
        self.document = document
        self.project = project
        super.init(frame: document.frame)
        autoresizingMask = [.width, .height]
        document.frame = bounds; document.autoresizingMask = [.width, .height]
        project.frame = bounds; project.autoresizingMask = [.width, .height]
        project.isHidden = true
        addSubview(document)
        addSubview(project)

        document.paneContainer = self
        project.paneContainer = self
        project.projectService = session.projects

        session.library.draftsProvider = { [weak document] in document?.ensureWorkspace().drafts }
        session.library.openDraftKeys = { [weak document] in
            Set((document?.workspace?.documents ?? []).map {
                "\($0.session.record.id.uuidString):\($0.session.record.branch.uuidString)"
            })
        }
        session.library.onStandingChanged = { [weak self] storeRoot, storeId, results in
            await self?.broadcastStanding(storeRoot: storeRoot, storeId: storeId, results: results)
        }

        document.model.onStanding = { [weak self] docId, standing in
            guard let self else { return }
            let key: String
            if case .stored(let root, let storeId, _) = self.document.model.reference {
                key = self.document.model.issueReference(.stored(root: root, storeId: storeId, document: docId))
            } else {
                key = docId
            }
            self.sendStandingToProject(documentKey: key, standing: standing)
        }
        document.model.onSettingsChanged = { [weak self] in
            self?.syncSettings(fromProject: false)
        }

        project.onReturnFocus = { [weak document] in
            guard let action = document?.onReturnFocus else { return false }
            action()
            return true
        }
        project.onView = { [weak self] view in
            guard let self, self.showingProject else { return }
            let workspace = self.document.ensureWorkspace()
            var next = view
            next.root = self.session.root.path
            next.tabs = self.session.liveTabs(workspaceId: workspace.id)
            workspace.projectView = next
            if let activeId = self.session.active, let tab = self.session.tab(id: activeId), case .comparison = tab.subject {
                if self.session.updateTab(activeId, shownPath: view.project?.path, clearShownPath: view.project?.path == nil) {
                    self.broadcastPane()
                }
            }
            self.onTabsOrViewChange?()
        }
        project.reviewLink = { [weak document] in
            guard let workspace = document?.workspace, let client = workspace.collaboration, let conversation = client.conversation else { return nil }
            return ProjectReviewLink(conversation: conversation, comments: workspace.reviewComments,
                submit: { [weak client] request, annotations, overall, revision, root in
                    guard let client else { return .refused("The conversation connection is not available.") }
                    return await client.submitBatch(requestId: request, threadId: request, annotations: annotations, overall: overall,
                                                    authoredRevision: revision, root: root)
                },
                ask: { [weak client] request, thread, text, question in
                    guard let client else { return .refused("The conversation connection is not available.") }
                    return await client.submitAnnotation(requestId: request, threadId: thread, text: text, quote: nil, code: question)
                },
                isFresh: { [weak client] request in client?.isFreshPrompt(requestId: request) ?? true })
        }

        if let workspace = document.workspace {
            bindWorkspace(workspace)
        }
    }
    required init?(coder: NSCoder) { nil }

    func bindWorkspace(_ workspace: EditorWorkspace) {
        workspace.rootPath = session.root.path
        workspace.liveTabsProvider = { [weak self, weak workspace] in
            guard let self, let workspace else { return [] }
            return self.session.liveTabs(workspaceId: workspace.id)
        }
        workspace.isInactiveTab = { [weak self] documentId in
            guard let self, let uuid = UUID(uuidString: documentId) else { return false }
            return uuid != self.session.active && self.session.tabs.contains(where: { $0.id == uuid })
        }
        workspace.onLiveNavigate = { [weak self] command in
            guard let self else { return LiveResult(status: "closed", message: "The reader closed.") }
            return await self.handleLiveNavigate(command)
        }
        project.live = workspace.collaboration != nil
    }

    // MARK: - Key equivalents (Control-Tab / Shift-Control-Tab)

    /// Intercepts Control-Tab and Shift-Control-Tab before AppKit key-view loop or WebKit can
    /// consume them.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let isTab = event.keyCode == 48 || event.charactersIgnoringModifiers == "\t" || event.charactersIgnoringModifiers == "\u{19}"
        if isTab, flags == .control {
            selectNextTab()
            return true
        }
        if isTab, flags == [.control, .shift] {
            selectPreviousTab()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    // MARK: - Visibility and commands

    func showDocumentPage() {
        showingProject = false
        project.isHidden = true
        document.workspace?.projectView = nil
        window?.makeFirstResponder(document.model.page.webView)
    }

    func showProjectPage() {
        showingProject = true
        project.isHidden = false
        window?.makeFirstResponder(project.page.webView)
    }

    /// Sends a command envelope to whichever page is currently visible.
    func sendCommand(_ name: String, args: [String: Any] = [:]) {
        if showingProject {
            project.sendCommand(name, args: args)
        } else {
            document.sendCommand(name, args: args)
        }
    }

    /// Loads the Explorer root's repository and warms the Files tree at startup.
    func prepareRoot() async {
        if let existing = rootPrepared {
            await existing.value
            return
        }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            let updated = await self.session.setRoot(self.session.root.path)
            if let updated {
                self.document.workspace?.rootPath = updated.path
            }
            self.broadcastPane()
            let rootPath = self.session.root.path
            Task { [projects = self.session.projects] in
                _ = try? await projects.tree(root: rootPath)
            }
        }
        rootPrepared = task
        await task.value
    }

    /// Shows the empty state on the document page ("No open tabs" with Explorer visible).
    func showEmpty(focusSection: ExplorerState.Section? = nil, closing: UUID? = nil) async {
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        showDocumentPage()
        if let focusSection {
            session.explorer.open = true
            session.explorer.section = focusSection
        }
        await document.model.showEmpty()
        workspace.selectEmptyState(id: session.emptyDocumentID, closing: closing)
        broadcastPane()
        broadcastExplorer()
        if let focusSection {
            sendCommand("focusExplorer", args: ["section": focusSection.rawValue])
        }
        onTabsOrViewChange?()
    }

    // MARK: - Mirroring and broadcasts

    func pageReady(project isProject: Bool) {
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.sendInitialState(toProject: isProject)
        }
        if isProject { projectInitialSync = task } else { documentInitialSync = task }
    }

    /// Awaits or performs the initial `pane` + `explorer` delivery to a freshly loaded page so
    /// subsequent `project` envelopes never race ahead of root/git metadata.
    func awaitInitialState(project isProject: Bool) async {
        if let task = isProject ? projectInitialSync : documentInitialSync {
            await task.value
            return
        }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.sendInitialState(toProject: isProject)
        }
        if isProject { projectInitialSync = task } else { documentInitialSync = task }
        await task.value
    }

    private func sendInitialState(toProject isProject: Bool) async {
        if let rootPrepared {
            await rootPrepared.value
        }
        let page = isProject ? project.page : document.model.page
        guard page.isReady else { return }
        let pane = session.paneEnvelope(workspace: document.workspace)
        let explorer = session.explorerEnvelope()
        _ = try? await page.send(pane)
        _ = try? await page.send(explorer)
    }

    func broadcastPane() {
        let envelope = session.paneEnvelope(workspace: document.workspace)
        if document.model.page.isReady {
            Task { [page = document.model.page] in _ = try? await page.send(envelope) }
        }
        if project.page.isReady {
            Task { [page = project.page] in _ = try? await page.send(envelope) }
        }
    }

    func broadcastExplorer(excludingProject: Bool? = nil) {
        let envelope = session.explorerEnvelope()
        if excludingProject != false, document.model.page.isReady {
            Task { [page = document.model.page] in _ = try? await page.send(envelope) }
        }
        if excludingProject != true, project.page.isReady {
            Task { [page = project.page] in _ = try? await page.send(envelope) }
        }
    }

    func receiveExplorer(_ state: ExplorerState, fromProject: Bool) {
        var next = state
        // Contents exists only on the document page; the project page displays Files without
        // overwriting a stored Contents section unless the user explicitly changed sections.
        if fromProject, session.explorer.section == .contents, next.section == .files {
            next.section = .contents
        }
        let openChanged = session.explorer.open != next.open
        let widthChanged = session.explorer.width != next.width
        session.explorer = next
        if openChanged || widthChanged {
            document.state.setPresentation(
                explorerWidth: widthChanged ? next.width : nil,
                explorerOpen: openChanged ? next.open : nil
            )
        }
        broadcastExplorer(excludingProject: fromProject)
    }

    func syncSettings(fromProject: Bool) {
        let state = document.state
        var explorerChanged = false
        if session.explorer.open != state.explorerOpen {
            session.explorer.open = state.explorerOpen
            explorerChanged = true
        }
        if session.explorer.width != state.explorerWidth {
            session.explorer.width = state.explorerWidth
            explorerChanged = true
        }
        if explorerChanged { broadcastExplorer() }
        let args: [String: Any] = [
            "zoom": ReaderZoom.shared.payload,
            "codeWrap": state.settings.wrapCode,
            "appearance": state.appearance,
            "darkTheme": state.darkTheme,
            "explorerWidth": state.explorerWidth,
            "explorerOpen": state.explorerOpen,
        ]
        let other = fromProject ? document.model.page : project.page
        if other.isReady {
            Task { _ = try? await other.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": "applySettings", "args": args]) }
        }
    }

    private func broadcastStanding(storeRoot: String, storeId: String, results: [StandingChange]) async {
        for result in results where result.changed {
            let ref = DocumentReference.stored(root: storeRoot, storeId: storeId, document: result.document)
            let key = document.model.issueReference(ref)
            let envelope: [String: Any] = [
                "v": ReaderBridgeCodec.envelopeVersion,
                "type": "standing",
                "documentKey": key,
                "standing": result.standing.rawValue,
            ]
            if document.model.page.isReady {
                _ = try? await document.model.page.send(envelope)
            }
            if project.page.isReady {
                _ = try? await project.page.send(envelope)
            }
        }
        await document.model.refreshStanding()
    }

    private func sendStandingToProject(documentKey: String, standing: Standing) {
        guard project.page.isReady else { return }
        let envelope: [String: Any] = [
            "v": ReaderBridgeCodec.envelopeVersion,
            "type": "standing",
            "documentKey": documentKey,
            "standing": standing.rawValue,
        ]
        Task { [page = project.page] in _ = try? await page.send(envelope) }
    }

    // MARK: - Explorer and Tab Actions

    func toggleExplorer() {
        session.explorer.open.toggle()
        document.state.setPresentation(explorerOpen: session.explorer.open)
        document.model.explorerVisible = session.explorer.open
        broadcastExplorer()
    }

    func focusExplorerLibrary(scope: ExplorerState.Library.Scope? = nil) {
        session.explorer.open = true
        session.explorer.section = .library
        if let scope { session.explorer.library.scope = scope }
        document.state.setPresentation(explorerOpen: true)
        document.model.explorerVisible = true
        broadcastExplorer()
        sendCommand("focusExplorer", args: ["section": ExplorerState.Section.library.rawValue])
    }

    /// Registers an existing draft (such as an `--editor` launch's initial draft) as an ordinary tab.
    func registerDraftTab(_ draft: WorkingDocument) {
        let kind = PaneTab.draftKind(for: draft.session.record.destination)
        _ = session.openTab(
            subject: .draft(draft.id),
            kind: kind,
            title: draft.session.record.displayTitle,
            dirty: draft.session.isDirty,
            preview: false,
            id: draft.id
        )
        broadcastPane()
        onTabsOrViewChange?()
    }

    func newScratchpadTab() {
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        showDocumentPage()
        workspace.newScratchpad()
        guard let draft = workspace.active else { return }
        registerDraftTab(draft)
    }

    func didPromoteReadingToDraft(_ draft: WorkingDocument) {
        let kind = PaneTab.draftKind(for: draft.session.record.destination)
        if session.promoteReadingToDraft(id: draft.id, kind: kind, title: draft.session.record.displayTitle, dirty: draft.session.isDirty) {
            broadcastPane()
            onTabsOrViewChange?()
        }
    }

    func noteDocumentWriting() {
        guard !showingProject, let activeId = session.active else { return }
        if session.keepTab(activeId) { broadcastPane() }
    }

    func noteActiveInteraction() {
        guard let activeId = session.active else { return }
        if session.keepTab(activeId) { broadcastPane() }
    }

    func syncDocumentTabMetadata() {
        guard !showingProject, let activeId = session.active, let tab = session.tab(id: activeId) else { return }
        var changed = false
        switch tab.subject {
        case .draft(let draftId):
            if let doc = document.workspace?.documents.first(where: { $0.id == draftId }) {
                let kind = PaneTab.draftKind(for: doc.session.record.destination)
                changed = session.updateTab(activeId, title: doc.session.record.displayTitle, kind: kind, dirty: doc.session.isDirty)
            }
        case .stored, .file:
            if let snapshot = document.model.snapshot {
                let title = Provenance.displayTitle(snapshot, rendered: document.model.rendered)
                let kind = snapshot.document?.kind.rawValue ?? "local-file"
                changed = session.updateTab(activeId, title: title, kind: kind, dirty: false)
            }
        case .code, .comparison:
            break
        }
        if changed {
            broadcastPane()
            onTabsOrViewChange?()
        }
    }

    // MARK: - Opening Subjects as Tabs

    @discardableResult
    func openStoredTab(root: String, storeId: String, document documentId: String, pin: TabSubject.Pin? = nil,
                       preview: Bool = false, remotely: Bool = false, origin: LaunchOrigin? = nil) async -> EditorWorkspace.NavigationResult {
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        let reference = DocumentReference.stored(root: root, storeId: storeId, document: documentId)
        if pin == nil, let existingDraft = workspace.documents.first(where: {
            if case .published(let base) = $0.session.record.destination {
                return base.storeId == storeId && base.document == documentId
            }
            return false
        }), let tab = session.tab(id: existingDraft.id) {
            if !preview { _ = session.keepTab(tab.id) }
            await activateTab(tab.id)
            return .shown
        }
        let subject = TabSubject.stored(root: root, storeId: storeId, document: documentId, pin: pin)
        let existingTab = session.findTab(matching: subject)
        let handle = existingTab?.id ?? workspace.readingHandle(for: reference)
        let previousActive = session.active
        let previousPreview = session.preview
        let previousTabs = session.tabs
        let outcome = session.openTab(subject: subject, kind: existingTab?.kind ?? "published",
                                      title: existingTab?.title ?? documentId, dirty: false,
                                      preview: preview, id: handle)
        let closingHandle = outcome.replacedPreview.map { retired -> UUID in
            workspace.retireReadingHandle(id: retired.id)
            return retired.id
        }
        showDocumentPage()
        broadcastPane()
        let result = await workspace.openReading(reference, revision: pin?.revision, digest: pin?.digest,
                                                 origin: origin, followsLatest: pin == nil, remotely: remotely,
                                                 closingHandle: closingHandle)
        switch result {
        case .shown:
            if let snapshot = document.model.snapshot {
                let title = Provenance.displayTitle(snapshot, rendered: document.model.rendered)
                let kind = snapshot.document?.kind.rawValue ?? "published"
                _ = session.updateTab(outcome.tab.id, title: title, kind: kind, dirty: false)
            }
            broadcastPane()
            onTabsOrViewChange?()
        case .busy, .failed:
            // Restore tab strip when the document did not open.
            session.tabs = previousTabs
            session.active = previousActive
            session.preview = previousPreview
            if let prev = session.activeTab, prev.subject.isProject { showProjectPage() }
            broadcastPane()
        }
        return result
    }

    @discardableResult
    func openFileTab(path: String, preview: Bool = false, remotely: Bool = false, origin: LaunchOrigin? = nil) async -> EditorWorkspace.NavigationResult {
        guard let canonical = ProjectRepository.canonicalFile(path) else {
            return .failed("\(path) is not a readable regular file.")
        }
        guard ProjectPath.isMarkdown(canonical) else {
            return .failed("Only Markdown files open as document tabs.")
        }
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        // If this file is already open as an active/open draft tab, activate that tab instead.
        if let existingDraft = workspace.documents.first(where: {
            if case .file(let base) = $0.session.record.destination { return base.path == canonical }
            return false
        }), let tab = session.tab(id: existingDraft.id) {
            if !preview { _ = session.keepTab(tab.id) }
            await activateTab(tab.id)
            return .shown
        }
        let reference = DocumentReference.file(path: canonical)
        let subject = TabSubject.file(path: canonical)
        let existingTab = session.findTab(matching: subject)
        let handle = existingTab?.id ?? workspace.readingHandle(for: reference)
        let previousActive = session.active
        let previousPreview = session.preview
        let previousTabs = session.tabs
        let fallbackTitle = (canonical as NSString).lastPathComponent
        let outcome = session.openTab(subject: subject, kind: "local-file",
                                      title: existingTab?.title ?? fallbackTitle, dirty: false,
                                      preview: preview, id: handle)
        let closingHandle = outcome.replacedPreview.map { retired -> UUID in
            workspace.retireReadingHandle(id: retired.id)
            return retired.id
        }
        showDocumentPage()
        broadcastPane()
        // Every `.file` tab follows the file on disk in a pane.
        let result = await workspace.openReading(reference, origin: origin, followsLatest: true,
                                                 remotely: remotely, closingHandle: closingHandle)
        switch result {
        case .shown:
            if let snapshot = document.model.snapshot {
                let title = Provenance.displayTitle(snapshot, rendered: document.model.rendered)
                _ = session.updateTab(outcome.tab.id, title: title, kind: "local-file", dirty: false)
            }
            broadcastPane()
            onTabsOrViewChange?()
        case .busy, .failed:
            session.tabs = previousTabs
            session.active = previousActive
            session.preview = previousPreview
            if let prev = session.activeTab, prev.subject.isProject { showProjectPage() }
            broadcastPane()
        }
        return result
    }

    @discardableResult
    func openCodeTab(root: String, path: String, line: Int? = nil, preview: Bool = false) async -> Bool {
        guard let canonicalRoot = ProjectRepository.canonical(root), ProjectPath.isValid(path) else { return false }
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        if session.root.path == canonicalRoot, !session.root.git {
            _ = await session.setRoot(canonicalRoot)
        }
        let subject = TabSubject.code(root: canonicalRoot, path: path)
        let existingTab = session.findTab(matching: subject)
        let title = (path as NSString).lastPathComponent
        let outcome = session.openTab(subject: subject, kind: "code", title: existingTab?.title ?? title,
                                      dirty: false, preview: preview, id: existingTab?.id ?? UUID(), line: line)
        let closingHandle = outcome.replacedPreview.map { retired -> UUID in
            workspace.retireReadingHandle(id: retired.id)
            return retired.id
        }
        showProjectPage()
        broadcastPane()
        let projectSubject = ProjectSubject(root: canonicalRoot, view: .files, path: path, line: line, compare: nil, compareDefault: false)
        let accepted = await project.show(projectSubject)
        if accepted {
            var view = project.view
            view?.root = session.root.path
            view?.tabs = session.liveTabs(workspaceId: workspace.id)
            workspace.selectProjectTab(id: outcome.tab.id, view: view, closing: closingHandle)
            broadcastPane()
            onTabsOrViewChange?()
        }
        return accepted
    }

    @discardableResult
    func openComparisonTab(root: String, compare: ProjectCompare, path: String? = nil, compareDefault: Bool = false) async -> Bool {
        guard let canonicalRoot = ProjectRepository.canonical(root) else { return false }
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        if session.root.path == canonicalRoot, !session.root.git {
            _ = await session.setRoot(canonicalRoot)
        }
        let resolvedCompare = await session.projects.resolveCompare(compare, root: canonicalRoot)
        let subject = TabSubject.comparison(root: canonicalRoot, compare: resolvedCompare)
        let existingTab = session.findTab(matching: subject)
        let title = PaneTab.comparisonTitle(compare)
        // Changes rows always open comparison tabs as ordinary tabs.
        let outcome = session.openTab(subject: subject, kind: "comparison", title: title,
                                      dirty: false, preview: false, id: existingTab?.id ?? UUID(),
                                      shownPath: path ?? existingTab?.shownPath, displayCompare: compare)
        showProjectPage()
        broadcastPane()
        let projectSubject = ProjectSubject(root: canonicalRoot, view: .changes, path: path ?? existingTab?.shownPath,
                                            line: nil, compare: compare, compareDefault: compareDefault)
        let accepted = await project.show(projectSubject)
        if accepted {
            var view = project.view
            view?.root = session.root.path
            view?.tabs = session.liveTabs(workspaceId: workspace.id)
            workspace.selectProjectTab(id: outcome.tab.id, view: view)
            broadcastPane()
            onTabsOrViewChange?()
        }
        return accepted
    }

    /// Shows a `ProjectSubject` directly in the project page (used by verification harnesses and
    /// launches that need a direct project view).
    @discardableResult
    func showProject(_ subject: ProjectSubject) async -> Bool {
        if subject.compare != nil || subject.view == .changes {
            return await openComparisonTab(root: subject.root, compare: subject.compare ?? .uncommitted,
                                           path: subject.path, compareDefault: subject.compareDefault)
        }
        if let path = subject.path {
            if ProjectPath.isMarkdown(path), subject.line == nil {
                if case .shown = await openFileTab(path: subject.root + "/" + path, preview: false) { return true }
                return false
            }
            return await openCodeTab(root: subject.root, path: path, line: subject.line, preview: false)
        }
        _ = await session.setRoot(subject.root)
        document.workspace?.rootPath = session.root.path
        showProjectPage()
        let accepted = await project.show(subject)
        if accepted {
            let workspace = document.ensureWorkspace()
            bindWorkspace(workspace)
            var view = project.view
            view?.root = session.root.path
            view?.tabs = session.liveTabs(workspaceId: workspace.id)
            workspace.projectView = view
        }
        broadcastPane()
        broadcastExplorer()
        return accepted
    }

    // MARK: - Tab activation, cycling and closing

    func activateTab(_ id: UUID) async {
        guard let tab = session.activateTab(id) else { return }
        await document.waitForPendingChanges()
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        switch tab.subject {
        case .stored(let root, let storeId, let docId, let pin):
            showDocumentPage()
            broadcastPane()
            let reference = DocumentReference.stored(root: root, storeId: storeId, document: docId)
            _ = await workspace.openReading(reference, revision: pin?.revision, digest: pin?.digest, followsLatest: pin == nil)
            syncDocumentTabMetadata()
        case .file(let path):
            showDocumentPage()
            broadcastPane()
            _ = await workspace.openReading(.file(path: path), followsLatest: true)
            syncDocumentTabMetadata()
        case .draft(let draftId):
            showDocumentPage()
            broadcastPane()
            if let doc = workspace.documents.first(where: { $0.id == draftId }) {
                workspace.select(doc)
                syncDocumentTabMetadata()
            }
        case .code(let root, let path):
            showProjectPage()
            broadcastPane()
            let subject = ProjectSubject(root: root, view: .files, path: path, line: tab.line, compare: nil, compareDefault: false)
            if await project.show(subject) {
                var view = project.view
                view?.root = session.root.path
                view?.tabs = session.liveTabs(workspaceId: workspace.id)
                workspace.selectProjectTab(id: tab.id, view: view)
            }
        case .comparison(let root, let compare):
            showProjectPage()
            broadcastPane()
            let subject = ProjectSubject(root: root, view: .changes, path: tab.shownPath, line: nil,
                                         compare: tab.displayCompare ?? compare, compareDefault: false)
            if await project.show(subject) {
                var view = project.view
                view?.root = session.root.path
                view?.tabs = session.liveTabs(workspaceId: workspace.id)
                workspace.selectProjectTab(id: tab.id, view: view)
            }
        }
        broadcastPane()
        onTabsOrViewChange?()
    }

    func selectNextTab() {
        guard let next = session.nextTabID() else { return }
        session.activateTab(next)
        Task { await activateTab(next) }
    }

    func selectPreviousTab() {
        guard let prev = session.previousTabID() else { return }
        session.activateTab(prev)
        Task { await activateTab(prev) }
    }

    func selectTab(at oneBasedIndex: Int) {
        guard let id = session.tabID(at: oneBasedIndex) else { return }
        session.activateTab(id)
        Task { await activateTab(id) }
    }

    func closeActiveTab() {
        guard let active = session.active else { return }
        Task { await closeTab(active) }
    }

    func closeTab(_ id: UUID) async {
        guard let tab = session.tab(id: id) else { return }
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        if case .draft(let draftId) = tab.subject {
            guard await workspace.closeDraft(draftId, manageSelection: false) else { return }
        } else {
            workspace.retireReadingHandle(id: id)
        }
        guard let outcome = session.closeTab(id) else { return }
        if !outcome.wasActive {
            workspace.collaboration?.bind(document: workspace.liveDocumentID, closing: id)
            broadcastPane()
            onTabsOrViewChange?()
            return
        }
        guard let next = outcome.nextActive else {
            await showEmpty(closing: id)
            return
        }
        switch next.subject {
        case .stored(let root, let storeId, let docId, let pin):
            showDocumentPage()
            broadcastPane()
            let reference = DocumentReference.stored(root: root, storeId: storeId, document: docId)
            _ = await workspace.openReading(reference, revision: pin?.revision, digest: pin?.digest, followsLatest: pin == nil, closingHandle: id)
            syncDocumentTabMetadata()
        case .file(let path):
            showDocumentPage()
            broadcastPane()
            _ = await workspace.openReading(.file(path: path), followsLatest: true, closingHandle: id)
            syncDocumentTabMetadata()
        case .draft(let draftId):
            showDocumentPage()
            broadcastPane()
            if let doc = workspace.documents.first(where: { $0.id == draftId }) {
                workspace.select(doc, closing: id)
                syncDocumentTabMetadata()
            }
        case .code(let root, let path):
            showProjectPage()
            broadcastPane()
            let subject = ProjectSubject(root: root, view: .files, path: path, line: next.line, compare: nil, compareDefault: false)
            if await project.show(subject) {
                var view = project.view
                view?.root = session.root.path
                view?.tabs = session.liveTabs(workspaceId: workspace.id)
                workspace.selectProjectTab(id: next.id, view: view, closing: id)
            }
        case .comparison(let root, let compare):
            showProjectPage()
            broadcastPane()
            let subject = ProjectSubject(root: root, view: .changes, path: next.shownPath, line: nil, compare: compare, compareDefault: false)
            if await project.show(subject) {
                var view = project.view
                view?.root = session.root.path
                view?.tabs = session.liveTabs(workspaceId: workspace.id)
                workspace.selectProjectTab(id: next.id, view: view, closing: id)
            }
        }
        broadcastPane()
        onTabsOrViewChange?()
    }

    // MARK: - Shared Bridge Handlers (called by both pages)

    func handleProjectRequest(_ message: [String: Any], fromProject: Bool) async throws -> [String: Any] {
        let type = message["type"] as? String ?? ""
        let targetRoot: String
        if fromProject, ["projectFile", "projectDiff"].contains(type), let shown = project.subject?.root {
            targetRoot = shown
        } else {
            targetRoot = session.root.path
        }
        guard let reply = try await session.projects.handle(message, root: targetRoot) else {
            throw ProjectService.ServiceError("Unsupported project request.")
        }
        return reply
    }

    func handleLibraryQuery(_ message: [String: Any]) async throws -> [String: Any] {
        guard let reply = try await session.library.query(message) else {
            throw LibraryFailure("Unsupported library query.")
        }
        return reply
    }

    func handleCommand(_ name: String, args: [String: Any], fromProject: Bool) async throws -> [String: Any] {
        switch name {
        case "tabActivate":
            guard let idText = args["id"] as? String, let id = UUID(uuidString: idText) else {
                throw ProjectService.ServiceError("Invalid tab id.")
            }
            await activateTab(id)
        case "tabClose":
            guard let idText = args["id"] as? String, let id = UUID(uuidString: idText) else {
                throw ProjectService.ServiceError("Invalid tab id.")
            }
            await closeTab(id)
        case "tabKeep":
            guard let idText = args["id"] as? String, let id = UUID(uuidString: idText) else {
                throw ProjectService.ServiceError("Invalid tab id.")
            }
            if session.keepTab(id) { broadcastPane() }
        case "tabNew", "newDraft":
            newScratchpadTab()
        case "toggleExplorer":
            toggleExplorer()
        case "explorerOpenPath":
            guard let path = args["path"] as? String, ProjectPath.isValid(path),
                  let preview = args["preview"] as? Bool else {
                throw ProjectService.ServiceError("Invalid path arguments.")
            }
            if ProjectPath.isMarkdown(path) {
                let repo = try await session.projects.repository(for: session.root.path)
                let content = try await Task.detached { try repo.worktree(path) }.value
                guard case .bytes = content else {
                    throw ProjectService.ServiceError("\(path) is not a readable Markdown file in the working tree.")
                }
                let result = await openFileTab(path: repo.root + "/" + path, preview: preview)
                if case .failed(let reason) = result { throw ProjectService.ServiceError(reason) }
                if case .busy(let reason) = result { throw ProjectService.ServiceError(reason) }
            } else {
                guard await openCodeTab(root: session.root.path, path: path, preview: preview) else {
                    throw ProjectService.ServiceError("\(path) could not be opened.")
                }
            }
        case "explorerOpenChange":
            guard let compare = ProjectCompare(json: args["compare"]) else {
                throw ProjectService.ServiceError("Invalid change arguments.")
            }
            var path: String?
            if let value = args["path"] {
                guard let text = value as? String, ProjectPath.isValid(text) else {
                    throw ProjectService.ServiceError("Invalid change arguments.")
                }
                path = text
            }
            guard await openComparisonTab(root: session.root.path, compare: compare, path: path) else {
                throw ProjectService.ServiceError("The comparison could not be opened.")
            }
        case "explorerOpenLibrary":
            guard let token = args["ref"] as? String, let preview = args["preview"] as? Bool else {
                throw LibraryFailure("Invalid library reference.")
            }
            try await openLibraryReference(token, preview: preview)
        case "open":
            guard let token = args["ref"] as? String else { throw LibraryFailure("Invalid open reference.") }
            try await openLibraryReference(token, preview: false)
        case "setStanding":
            guard let documents = args["documents"] as? [String], let action = args["action"] as? String else {
                throw LibraryFailure("Invalid standing request.")
            }
            let reply = await session.library.setStanding(documents, action: action)
            // Promote the preview tab when a standing change is made from the document bar.
            if !fromProject, reply["status"] as? String == "ok",
               documents.count == 1,
               let activeId = session.active,
               let tab = session.tab(id: activeId), tab.preview,
               case .stored(_, _, let docId, _) = tab.subject, docId == documents[0],
               !(session.explorer.open && session.explorer.section == .library) {
                if session.keepTab(activeId) { broadcastPane() }
            }
            return reply
        case "chooseStore":
            let result = try await ReaderSurface.chooseStore(state: document.state, workspace: document.workspace)
            if result["changed"] as? Bool == true {
                session.library.storeRoot = document.workspace?.selectedStore ?? document.state.selectedStoreRoot
            }
            return result
        case "openProject":
            guard let root = args["root"] as? String, root.hasPrefix("/") else {
                throw ProjectService.ServiceError("The folder is invalid.")
            }
            guard await session.setRoot(root) != nil else {
                throw ProjectService.ServiceError("\(root) could not be opened.")
            }
            document.workspace?.rootPath = session.root.path
            broadcastPane()
            broadcastExplorer()
        case "openFolder":
            guard let chosen = await ProjectSurface.chooseFolder(window: window) else { return ["cancelled": true] }
            guard await session.setRoot(chosen) != nil else {
                throw ProjectService.ServiceError("\(chosen) could not be opened.")
            }
            document.workspace?.rootPath = session.root.path
            broadcastPane()
            broadcastExplorer()
        default:
            throw ProjectService.ServiceError("Unsupported command \(name).")
        }
        return [:]
    }

    private func openLibraryReference(_ token: String, preview: Bool) async throws {
        if let resolved = session.library.resolve(token) {
            switch resolved {
            case .stored(let root, let storeId, let docId):
                let result = await openStoredTab(root: root, storeId: storeId, document: docId, pin: nil, preview: preview)
                if case .failed(let reason) = result { throw LibraryFailure(reason) }
                if case .busy(let reason) = result { throw LibraryFailure(reason) }
            case .repository(let path):
                let result = await openFileTab(path: path, preview: preview)
                if case .failed(let reason) = result { throw LibraryFailure(reason) }
                if case .busy(let reason) = result { throw LibraryFailure(reason) }
            case .draft(let id, let branch):
                // Drafts rows select only; a draft is not previewed.
                if preview { return }
                let workspace = document.ensureWorkspace()
                bindWorkspace(workspace)
                if let existing = workspace.documents.first(where: { $0.session.record.id == id && $0.session.record.branch == branch }) {
                    await activateTab(existing.id)
                } else {
                    let record = try await workspace.drafts.load(id: id, branch: branch)
                    showDocumentPage()
                    workspace.add(record.resumed())
                    if let added = workspace.active { registerDraftTab(added) }
                }
            }
            return
        }
        // Fallback for document references minted directly by ReaderModel.
        if let reference = document.model.resolveReference(token) {
            switch reference {
            case .stored(let root, let storeId, let docId):
                let result = await openStoredTab(root: root, storeId: storeId, document: docId, pin: nil, preview: preview)
                if case .failed(let reason) = result { throw LibraryFailure(reason) }
                if case .busy(let reason) = result { throw LibraryFailure(reason) }
            case .file(let path):
                let result = await openFileTab(path: path, preview: preview)
                if case .failed(let reason) = result { throw LibraryFailure(reason) }
                if case .busy(let reason) = result { throw LibraryFailure(reason) }
            }
            return
        }
        throw LibraryFailure("That Library reference is no longer valid.")
    }

    // MARK: - Live Navigation (Protocol 5)

    private func liveBusyReason(_ workspace: EditorWorkspace) -> String? {
        if workspace.pageHeld != nil { return "A passage is open for writing." }
        if !showingProject, !workspace.isEmptyPane, document.model.lock == .writing {
            return "The active page is open for writing in Source."
        }
        if workspace.pageBusy || workspace.pageChangeInProgress || workspace.liveApplyInProgress || workspace.pickingImages
            || workspace.active?.session.updatingExternal == true {
            return "Page changes or an image operation are in progress."
        }
        return nil
    }

    func handleLiveNavigate(_ command: LiveCommand) async -> LiveResult {
        let workspace = document.ensureWorkspace()
        bindWorkspace(workspace)
        await document.waitForPendingChanges()
        if let reason = liveBusyReason(workspace) {
            return LiveResult(status: "busy", message: reason)
        }
        let wsId = workspace.id.uuidString

        // 1. Explorer focus (operator `/markdown library` on a connected pane).
        if let explorerTarget = command.explorer {
            guard explorerTarget == "library" else {
                return LiveResult(status: "error", message: "Unsupported explorer target \(explorerTarget).")
            }
            if let root = command.root {
                guard await session.setRoot(root) != nil else {
                    return LiveResult(status: "error", message: "\(root) is not a folder.")
                }
                workspace.rootPath = session.root.path
            }
            focusExplorerLibrary()
            broadcastPane()
            let docId = workspace.liveDocumentID.uuidString
            return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: workspace.livePaneView)
        }

        // 2. Local Markdown file (`show { file }`).
        if let file = command.file {
            if let root = command.root {
                guard await session.setRoot(root) != nil else {
                    return LiveResult(status: "error", message: "\(root) is not a folder.")
                }
                workspace.rootPath = session.root.path
            }
            guard let canonical = ProjectRepository.canonicalFile(file), ProjectPath.isMarkdown(canonical) else {
                return LiveResult(status: "error", message: "The file \(file) is not an existing Markdown file.")
            }
            switch await openFileTab(path: canonical, preview: false, remotely: true) {
            case .failed(let detail): return LiveResult(status: "error", message: detail)
            case .busy(let detail): return LiveResult(status: "busy", message: detail)
            case .shown: break
            }
            let view = workspace.livePaneView
            guard view.kind == "local-file", view.filePath == canonical else {
                return LiveResult(status: "uncertain", message: "The reader did not confirm the requested file. List the pane before another navigation.")
            }
            let docId = workspace.liveDocumentID.uuidString
            return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: view)
        }

        // 3. Project subject (`show { project }`, rules 1-4).
        if let target = command.project {
            guard let subject = target.subject else {
                return LiveResult(status: "error", message: "The project subject is invalid.")
            }
            guard let canonicalRoot = ProjectRepository.canonical(subject.root) else {
                return LiveResult(status: "error", message: "\(subject.root) is not a folder.")
            }
            if canonicalRoot != session.root.path {
                _ = await session.setRoot(canonicalRoot)
                workspace.rootPath = session.root.path
            }
            // Rule 1: `changes` present -> comparison tab `(root, compare)`; `path` shown in it.
            if subject.compare != nil || subject.view == .changes {
                let compare = subject.compare ?? .uncommitted
                guard await openComparisonTab(root: canonicalRoot, compare: compare, path: subject.path, compareDefault: subject.compareDefault) else {
                    return LiveResult(status: "error", message: "The comparison for \(canonicalRoot) could not be shown.")
                }
                let docId = workspace.liveDocumentID.uuidString
                return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: workspace.livePaneView)
            }
            // Rule 2: `path` present, Markdown extension, and no `line` -> document tab `.file(root/path)`.
            if let path = subject.path, ProjectPath.isMarkdown(path), subject.line == nil {
                let targetFile = canonicalRoot + "/" + path
                guard let canonical = ProjectRepository.canonicalFile(targetFile) else {
                    return LiveResult(status: "error", message: "\(path) is not a readable Markdown file in \(canonicalRoot).")
                }
                switch await openFileTab(path: canonical, preview: false, remotely: true) {
                case .failed(let detail): return LiveResult(status: "error", message: detail)
                case .busy(let detail): return LiveResult(status: "busy", message: detail)
                case .shown: break
                }
                let view = workspace.livePaneView
                guard view.kind == "local-file", view.filePath == canonical else {
                    return LiveResult(status: "uncertain", message: "The reader did not confirm the requested Markdown file.")
                }
                let docId = workspace.liveDocumentID.uuidString
                return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: view)
            }
            // Rule 3: `path` present -> code tab `(root, path)` at `line`.
            if let path = subject.path {
                guard await openCodeTab(root: canonicalRoot, path: path, line: subject.line, preview: false) else {
                    return LiveResult(status: "error", message: "The file \(path) in \(canonicalRoot) could not be shown.")
                }
                let docId = workspace.liveDocumentID.uuidString
                return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: workspace.livePaneView)
            }
            // Rule 4: root only -> re-root Explorer and show Files without changing tabs.
            session.explorer.open = true
            session.explorer.section = .files
            broadcastPane()
            broadcastExplorer()
            let docId = workspace.liveDocumentID.uuidString
            return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: workspace.livePaneView)
        }

        // 4. Stored document (`show { document, revision? }`).
        guard let target = command.documentId, PaneCommand.isDocumentIdentity(target), let storeId = command.storeId,
              (command.revision == nil) == (command.digest == nil), command.revision.map({ $0 > 0 }) ?? true,
              command.currentRevision.map({ $0 > 0 && command.revision == nil }) ?? true else {
            return LiveResult(status: "error", message: "Specify a stored document and a complete revision pin.")
        }
        guard let storeRoot = session.library.effectiveStoreRoot ?? workspace.selectedStore else {
            return LiveResult(status: "error", message: "This reader has no selected store.")
        }
        do {
            let actual = try await Task.detached { try DirectoryStore(root: URL(fileURLWithPath: storeRoot)).storeId }.value
            guard !workspace.closing else { return LiveResult(status: "closed", message: "The reader closed.") }
            guard actual == storeId else { return LiveResult(status: "error", message: "This reader belongs to another store.") }
        } catch {
            return LiveResult(status: "error", message: "The reader could not verify its store: \(error)")
        }
        let canonicalStore = FileAccess.canonicalPath(storeRoot)
        let reference = DocumentReference.stored(root: canonicalStore, storeId: storeId, document: target)
        // Joining a published draft of the same document when following current revision.
        if command.revision == nil, let draft = workspace.documents.first(where: {
            if case .published(let base) = $0.session.record.destination {
                return (base.root, base.storeId, base.document) == (canonicalStore, storeId, target)
            }
            return false
        }), case .published(let base) = draft.session.record.destination {
            if showingProject || workspace.active !== draft {
                await activateTab(draft.id)
            }
            return await workspace.followDisplayedDraft(draft, base: base, reference: reference, requestedRevision: command.currentRevision)
        }
        let pin = command.revision.flatMap { rev in command.digest.map { TabSubject.Pin(revision: rev, digest: $0) } }
        switch await openStoredTab(root: canonicalStore, storeId: storeId, document: target, pin: pin, preview: false, remotely: true) {
        case .failed(let detail): return LiveResult(status: "error", message: detail)
        case .busy(let detail): return LiveResult(status: "busy", message: detail)
        case .shown: break
        }
        let view = workspace.livePaneView
        guard view.storeId == storeId, view.documentId == target, view.mode == "reading", !view.dirty, !view.conflict,
              view.revision != nil, view.digest != nil,
              command.revision == nil || (command.revision == view.revision && command.digest == view.digest) else {
            return LiveResult(status: "uncertain", message: "The reader did not confirm the requested revision. List the pane before another navigation.")
        }
        let docId = workspace.liveDocumentID.uuidString
        return LiveResult(status: "navigated", workspace: wsId, document: docId, handle: wsId + ":" + docId, view: view)
    }
}
