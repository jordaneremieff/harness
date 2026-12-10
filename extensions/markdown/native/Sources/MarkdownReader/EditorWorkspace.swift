import AppKit
import EditorFeature
import MacPlatform
import MarkdownCore
import Observation
import ReaderFeature
import UniformTypeIdentifiers

@MainActor @Observable
final class WorkingDocument: Identifiable {
    let id: UUID
    let session: EditSession
    let text: MirrorText
    private(set) var preview: ReaderModel
    private(set) var previewIsHost: Bool
    let updates = UpdateObserver()
    @ObservationIgnored private var checkTask: Task<Void, Never>?
    @ObservationIgnored var externalUpdateTask: Task<Void, Never>?
    @ObservationIgnored private var checkRequested = false
    @ObservationIgnored private(set) var closed = false
    var readingDraft = false
    @ObservationIgnored var onExternalChange: (() async -> Void)?
    @ObservationIgnored var onResolverChange: (() -> Void)?
    var visible = false
    var stagingImages = false
    @ObservationIgnored private var previewTask: Task<Void, Never>?
    @ObservationIgnored private var baseResolver: any AssetResolving = NoAssetResolver()
    @ObservationIgnored var resolverTask: Task<Void, Never>?
    var assetResolver: any AssetResolving {
        guard let root = session.record.assetRoot else { return baseResolver }
        return EditorDraftAssetResolver(base: baseResolver, root: URL(fileURLWithPath: root), images: session.record.stagedAssets ?? [])
    }
    var showsPreview: Bool { true }
    @ObservationIgnored var onApply: (([MarkdownSourceEdit], UInt64) async -> Bool)?
    init(record: DraftRecord, drafts: DraftStore, id: UUID = UUID(), hostModel: ReaderModel? = nil, resolver: (any AssetResolving)? = nil) {
        self.id = id
        session = EditSession(record: record, drafts: drafts)
        text = MirrorText(source: record.source, initialGeneration: record.generation)
        previewIsHost = hostModel != nil
        preview = hostModel ?? ReaderModel(reference: .file(path: "draft:" + record.id.uuidString), platform: MacPlatform.operations(), state: ReadingStateStore(directory: nil))
        if !previewIsHost { preview.explorerVisible = false }
        if let resolver { baseResolver = resolver }
        else if case .file(let base) = record.destination { baseResolver = DirectoryAssetResolver(directory: URL(fileURLWithPath: base.path).deletingLastPathComponent()) }
        text.select(NSRange(location: record.selection.location, length: record.selection.length))
        text.onChange = { [weak self] snapshot in
            guard let self else { return }
            let changed = snapshot.generation != self.session.record.generation
            self.session.receive(source: snapshot.source, generation: snapshot.generation,
                                 selection: .init(location: snapshot.selectedRange.location, length: snapshot.selectedRange.length), markedText: snapshot.hasMarkedText)
            if changed, !self.previewIsHost {
                self.preview.invalidateDraftPreview(); self.schedulePreview()
            }
        }
        observeBase()
    }

    func attachHost(_ model: ReaderModel) {
        guard preview !== model else { return }
        previewTask?.cancel()
        let previous = preview, closePrevious = !previewIsHost
        preview = model; previewIsHost = true
        if closePrevious { Task { await previous.close() } }
    }

    func setVisible(_ value: Bool) {
        visible = value
        if !value, !previewIsHost { preview.invalidateDraftPreview() }
        schedulePreview()
    }

    func setResolver(_ value: any AssetResolving, refreshHost: Bool = true) {
        baseResolver = value
        if previewIsHost {
            if refreshHost { onResolverChange?() }
        } else { schedulePreview(force: true) }
    }

    func schedulePreview(force: Bool = false) {
        guard !previewIsHost else { return }
        previewTask?.cancel()
        guard visible, showsPreview, !text.hasMarkedText else { preview.invalidateDraftPreview(); return }
        let snapshot = text.snapshot, title = session.record.displayTitle, resolver = assetResolver
        guard force || preview.draftGeneration != snapshot.generation else { return }
        previewTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
            guard let self, !Task.isCancelled, self.visible, self.showsPreview,
                  self.text.generation == snapshot.generation else { return }
            await self.preview.openDraft(source: snapshot.source, generation: snapshot.generation, title: title, resolver: resolver)
        }
    }

    func observeBase() {
        updates.stop()
        let reference: DocumentReference
        switch session.record.destination {
        case .file(let base): reference = .file(path: base.requestedPath)
        case .published(let base): reference = .stored(root: base.root, storeId: base.storeId, document: base.document)
        default: return
        }
        updates.start(reference) { [weak self] in self?.checkForUpdates() }
        checkForUpdates()
    }

    func checkForUpdates() {
        checkRequested = true
        guard checkTask == nil, !closed else { return }
        checkTask = Task { [weak self] in
            guard let self else { return }
            defer { self.checkTask = nil }
            while self.checkRequested, !self.closed {
                self.checkRequested = false
                let destination = self.session.record.destination
                let reference: DocumentReference, expected: String
                switch destination {
                case .file(let base): reference = .file(path: base.requestedPath); expected = base.digest
                case .published(let base): reference = .stored(root: base.root, storeId: base.storeId, document: base.document); expected = String(base.revision)
                default: return
                }
                let marker = await self.updates.readMarker(reference)
                guard !self.closed, self.session.record.destination == destination, !self.session.saving, let marker, marker != expected else { continue }
                if let onExternalChange = self.onExternalChange { await onExternalChange(); continue }
                let conflict: EditConflict
                switch destination {
                case .published: conflict = .init(message: "A newer library revision exists. Your draft and expected revision remain unchanged.", revision: Int(marker))
                default: conflict = .init(message: "The file changed outside this editor. Your draft remains unchanged.", digest: marker)
                }
                if self.session.record.conflict != conflict { self.session.setConflict(conflict) }
            }
        }
    }

    func close() async {
        closed = true; checkTask?.cancel(); externalUpdateTask?.cancel(); updates.stop()
        previewTask?.cancel(); resolverTask?.cancel()
        if !previewIsHost { await preview.close() }
    }

    func applyEdits(_ edits: [MarkdownSourceEdit], generation: UInt64) async -> Bool {
        guard let onApply else { session.setError("The document page is not ready."); return false }
        return await onApply(edits, generation)
    }
}

@MainActor @Observable
final class EditorWorkspace {
    let id = UUID()
    /// An exact buffer handle is distinct from both a stored document and an installation of its page.
    private var readingHandles: [DocumentReference: UUID] = [:]
    var liveDocumentID = UUID() {
        didSet {
            guard oldValue != liveDocumentID else { return }
            pageHeld = nil; pageBusy = false; observedPageChanges.removeAll(); pendingLiveEdits.removeAll()
            expireClaims()
        }
    }
    @ObservationIgnored weak var webHostModel: ReaderModel? {
        didSet { if let webHostModel { for document in documents { document.attachHost(webHostModel) } } }
    }
    var webReady = false
    var pageHeld: NSRange?
    var pageBusy = false
    @ObservationIgnored var webAgentApply: ((String, UInt64, [MarkdownSourceEdit]) async -> WebAgentApplyResult)?
    @ObservationIgnored var webExternalSnapshot: ((WorkingDocument, DraftRecord, any AssetResolving, @escaping @MainActor () -> Bool, @escaping @MainActor () -> Void) async throws -> Void)?
    @ObservationIgnored var webClaim: ((String, [NSRange], String?, Int64) -> Void)?
    @ObservationIgnored var webRelease: ((String) -> Void)?
    /// Tells the page that an agent edit or claim waited because the person holds the passage.
    @ObservationIgnored var webHeldRefusal: (() -> Void)?
    @ObservationIgnored var drainPageChanges: (() async -> Void)?
    @ObservationIgnored var flushReviewDrafts: (() async -> Bool)?
    @ObservationIgnored var pauseWindowInput: (() -> (() -> Void)?)?
    @ObservationIgnored private var restoreWindowInput: (() -> Void)?
    @ObservationIgnored var pageChangeInProgress = false
    @ObservationIgnored var liveApplyInProgress = false
    @ObservationIgnored var externalPageEdit: WebExternalPageEdit?
    @ObservationIgnored var observedPageChanges: [String: WebObservedChange] = [:]
    @ObservationIgnored var liveClaims: [String: WebLiveClaim] = [:]
    @ObservationIgnored var pendingLiveEdits: [String: WebPendingLiveEdit] = [:]
    @ObservationIgnored var issuedPageOperations: [String: UUID] = [:]
    @ObservationIgnored var preparedPickedImages: [String: PreparedPickedImage] = [:]
    @ObservationIgnored var pickingImages = false
    var collaboration: CollaborationClient?
    /// The view of the project that this workspace's window shows instead of a document.
    var projectView: LivePaneView?
    /// Canonical Explorer root folder reported on every live pane view.
    var rootPath: String = "/"
    /// True when the pane has no open tabs and displays the empty state.
    var isEmptyPane = false
    @ObservationIgnored var liveTabsProvider: (() -> [LiveTab])?
    @ObservationIgnored var isInactiveTab: ((String) -> Bool)?
    @ObservationIgnored var onLiveNavigate: ((LiveCommand) async -> LiveResult)?
    @ObservationIgnored var onProjectNavigate: ((ProjectSubject) async -> LiveResult)?
    let drafts: DraftStore
    let reviewComments: ReaderReviewComments
    let assetDirectory: URL
    var documents: [WorkingDocument] = []
    var selected: UUID?
    private(set) var noticeSerial: UInt64 = 0
    var notice: String? { didSet { noticeSerial &+= 1 } }
    var closing = false
    private var closePreparation: UUID?
    var launchOrigin: LaunchOrigin?
    var reading: ReaderModel?
    private let readingState = ReadingStateStore(directory: nil)
    private var navigationGeneration: UInt64 = 0
    private var installingReading: (navigation: UInt64, previousPresentation: String?)?
    var bindingMatchesPage: Bool {
        guard let installingReading else { return true }
        return installingReading.previousPresentation != nil && webHostModel?.page.presentation == installingReading.previousPresentation
    }
    @ObservationIgnored var onClose: (() -> Void)?
    @ObservationIgnored var onRelease: (() -> Void)?
    var active: WorkingDocument? {
        guard reading == nil else { return nil }
        return documents.first { $0.id == selected }
    }
    func isDisplayed(_ document: WorkingDocument) -> Bool { active === document }

    var visibleText: (source: String, generation: UInt64, digest: String)? {
        guard bindingMatchesPage, !closing else { return nil }
        if let reading {
            guard let snapshot = reading.snapshot else { return nil }
            return (snapshot.source, reading.sourceGeneration, snapshot.digest)
        }
        guard let document = active else { return nil }
        return (document.text.source, document.text.generation, document.text.digest)
    }

    func documentKey(for document: WorkingDocument) -> UUID {
        let record = document.session.record
        let reference: DocumentReference
        switch record.destination {
        case .published(let base): reference = .stored(root: base.root, storeId: base.storeId, document: base.document)
        case .file(let base): reference = .file(path: base.path)
        case .scratchpad, .copy: return record.branch
        }
        guard let host = webHostModel else { return document.id }
        return UUID(uuidString: host.issueReference(reference))!
    }

    var logicalDocumentKey: UUID? {
        guard bindingMatchesPage, !closing else { return nil }
        if let reading { return UUID(uuidString: reading.issueReference(reading.reference)) }
        return active.map(documentKey(for:))
    }
    var selectedStore: String?

    init(directory: URL, store: String?) {
        drafts = DraftStore(directory: directory); selectedStore = store
        reviewComments = ReaderReviewComments(directory: directory.deletingLastPathComponent().appendingPathComponent("Reviews"))
        assetDirectory = directory.deletingLastPathComponent().appendingPathComponent("EditorAssets")
    }

    @discardableResult func allowAction(_ action: String, document: WorkingDocument? = nil) -> Bool {
        guard (document ?? active)?.text.hasMarkedText != true else {
            notice = "Finish composing text before \(action)."
            return false
        }
        guard (document ?? active)?.stagingImages != true else { notice = "Wait for the image to reach private storage."; return false }
        return !closing
    }

    @discardableResult func allowNavigation(_ action: String) -> Bool {
        guard !pageBusy, !pageChangeInProgress, !liveApplyInProgress, !pickingImages, active?.session.updatingExternal != true else {
            notice = "Wait for page changes before " + action + "."
            return false
        }
        return allowAction(action)
    }

    func readingHandle(for reference: DocumentReference) -> UUID {
        if let existing = readingHandles[reference] { return existing }
        let handle = UUID()
        readingHandles[reference] = handle
        return handle
    }

    func retireReadingHandle(for reference: DocumentReference) {
        readingHandles.removeValue(forKey: reference)
    }

    func retireReadingHandle(id: UUID) {
        for (reference, handle) in readingHandles where handle == id {
            readingHandles.removeValue(forKey: reference)
        }
    }

    /// Switches workspace state to a project tab (code or comparison) without closing open drafts.
    func selectProjectTab(id: UUID, view: LivePaneView?, closing: UUID? = nil) {
        if let reading { readingHandles[reading.reference] = liveDocumentID }
        leaveReading()
        active?.setVisible(false)
        selected = nil
        isEmptyPane = false
        projectView = view
        liveDocumentID = id
        collaboration?.bind(document: id, closing: closing)
    }

    /// Switches workspace state to an empty pane (no open tabs).
    func selectEmptyState(id: UUID, closing: UUID? = nil) {
        leaveReading()
        active?.setVisible(false)
        selected = nil
        projectView = nil
        isEmptyPane = true
        liveDocumentID = id
        collaboration?.bind(document: id, closing: closing)
    }

    func add(_ record: DraftRecord, liveIdentity: UUID? = nil, pagePromotion: Bool = false, resolver: (any AssetResolving)? = nil) {
        guard pagePromotion ? allowAction("opening another document") : allowNavigation("opening another document") else { return }
        let document = WorkingDocument(record: record, drafts: drafts, id: liveIdentity ?? UUID(), hostModel: webHostModel, resolver: resolver)
        document.onExternalChange = { [weak self, weak document] in
            guard let self, let document else { return }
            await self.receiveExternalChange(document)
        }
        document.onApply = { [weak self, weak document] edits, generation in
            guard let self, let document else { return false }
            return await self.applyThroughPage(edits, generation: generation, document: document)
        }
        if let reading {
            // A promoted buffer keeps its handle. A later immutable view is a separate buffer.
            if liveIdentity == liveDocumentID { readingHandles.removeValue(forKey: reading.reference) }
            else { readingHandles[reading.reference] = liveDocumentID }
        }
        leaveReading()
        isEmptyPane = false
        projectView = nil
        active?.setVisible(false)
        if webHostModel != nil, !pagePromotion { webReady = false }
        documents.append(document); selected = document.id; liveDocumentID = document.id
        collaboration?.bind(document: liveDocumentID, closing: nil)
        document.setVisible(true)
        if resolver == nil {
            if case .published(let base) = record.destination { loadResolver(base, document: document) }
            if case .copy(let base) = record.destination { loadResolver(base, document: document) }
        }
    }

    func readActive() {
        guard allowAction("reading this document"), let document = active else { return }
        document.readingDraft = true
        document.schedulePreview(force: true)
    }

    func editActive() {
        guard allowAction("editing this document"), let document = active else { return }
        document.readingDraft = false
    }

    func loadResolver(_ base: StoredEditBase, document: WorkingDocument) {
        document.resolverTask?.cancel()
        document.resolverTask = Task { @MainActor [weak document] in
            do {
                let resolver = try await Task.detached {
                    try DocumentLoader.load(.stored(root: base.root, storeId: base.storeId, document: base.document), revision: base.revision, pinnedDigest: base.digest).resolver
                }.value
                guard let document, !Task.isCancelled, !document.closed,
                      document.session.record.destination == .published(base) || document.session.record.destination == .copy(base) else { return }
                document.setResolver(resolver)
            } catch {
                guard let document, !Task.isCancelled, !document.closed,
                      document.session.record.destination == .published(base) || document.session.record.destination == .copy(base) else { return }
                notice = "The base images are unavailable: \(error). The draft text remains intact."
            }
        }
    }

    func closeViews(bootFailure: String? = nil) async {
        closing = true
        let closeConnection = collaboration?.stop(bootFailure: bootFailure)
        discardUncommittedImages()
        for document in documents { document.setVisible(false); await document.close() }
        await reading?.close()
        releaseWindowInput()
        await closeConnection?.value
    }

    func newScratchpad() { add(DraftRecord()) }

    /// Restore the buffer of an unchanged page receipt without reinstalling its editor or history.
    func resumeDisplayedBuffer(draft: WorkingDocument?, host: ReaderModel) -> Bool {
        guard !closing, let target = active, host === webHostModel, host.page.documentReady else { return false }
        if let draft {
            guard host.isDraft, documents.contains(where: { $0 === draft }),
                  host.page.documentKey == documentKey(for: draft).uuidString else { return false }
            target.setVisible(false)
            selected = draft.id; liveDocumentID = draft.id
            draft.setVisible(true)
        } else {
            guard !host.isDraft, let handle = readingHandles[host.reference],
                  host.page.documentKey == host.issueReference(host.reference) else { return false }
            target.setVisible(false)
            selected = nil; reading = host; liveDocumentID = handle
        }
        collaboration?.bind(document: liveDocumentID)
        return true
    }

    func select(_ document: WorkingDocument, closing: UUID? = nil) {
        guard allowNavigation("switching documents") else { return }
        let fromReading = reading != nil
        let fromProjectOrEmpty = projectView != nil || isEmptyPane
        if let reading { readingHandles[reading.reference] = liveDocumentID }
        leaveReading()
        projectView = nil
        isEmptyPane = false
        active?.setVisible(false)
        if webHostModel != nil, selected != document.id || fromReading || fromProjectOrEmpty || !document.visible { webReady = false }
        selected = document.id; liveDocumentID = document.id
        collaboration?.bind(document: liveDocumentID, closing: closing)
        document.setVisible(true)
        if webReady { document.checkForUpdates() }
    }

    private func leaveReading() {
        navigationGeneration &+= 1; installingReading = nil
        let previous = reading
        reading = nil
        if let previous, previous !== webHostModel { Task { await previous.close() } }
    }

    func chooseStore() {
        guard allowAction("choosing a store") else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.begin { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            Task { @MainActor in
                do {
                    let root = try await Task.detached { try DirectoryStore(root: url).root.path }.value
                    self?.selectedStore = root
                } catch { self?.notice = "Store not selected: \(error)" }
            }
        }
    }

    enum NavigationResult { case shown, busy(String), failed(String) }

    @discardableResult func readStored(_ document: String, followsLatest: Bool = false) async -> NavigationResult {
        guard let root = selectedStore else { return navigationFailure("Choose a library store first.") }
        let current = navigationGeneration
        let expectedStore: String? = if case .stored(let shownRoot, let storeId, _) = reading?.reference, shownRoot == root { storeId }
            else if case .published(let base) = active?.session.record.destination, base.root == root { base.storeId }
            else { nil }
        do {
            let identity = try await Task.detached { try DirectoryStore(root: URL(fileURLWithPath: root)).storeId }.value
            guard current == navigationGeneration, selectedStore == root else { return .busy("The selected store changed.") }
            guard expectedStore == nil || expectedStore == identity else { return navigationFailure("The store changed its identity.") }
            return await openReading(.stored(root: root, storeId: identity, document: document), followsLatest: followsLatest)
        } catch { return navigationFailure("Document not opened: \(error)") }
    }

    private func navigationFailure(_ text: String) -> NavigationResult { notice = text; return .failed(text) }

    /// Agent navigation refuses only while a passage is held, the active document page is in
    /// Source with lock `writing`, or a page change or image pick is in progress. Dirty drafts in
    /// tabs stay open in their own tabs and never block navigation.
    func mayOpenReading(remotely: Bool) -> Bool {
        guard allowNavigation("opening another document") else { return false }
        if remotely {
            guard pageHeld == nil else {
                notice = "A passage is open for writing."
                return false
            }
            if projectView == nil, !isEmptyPane, webHostModel?.showingSource == true, webHostModel?.lock == .writing {
                notice = "The active page is open for writing in Source."
                return false
            }
            if projectView == nil, !isEmptyPane, webHostModel != nil, !webReady {
                notice = "The document page is not ready."
                return false
            }
        }
        return true
    }

    @discardableResult func openReading(_ reference: DocumentReference, revision: Int? = nil, digest: String? = nil,
                                         origin: LaunchOrigin? = nil, followsLatest: Bool = false, remotely: Bool = false,
                                         closingHandle: UUID? = nil) async -> NavigationResult {
        if let reading, reading === webHostModel, reading.reference == reference {
            let navigation = navigationGeneration, handle = liveDocumentID
            await reading.waitForSnapshotDelivery()
            guard navigation == navigationGeneration, handle == liveDocumentID, self.reading === reading else {
                return .busy("Another document switch took precedence.")
            }
        }
        guard mayOpenReading(remotely: remotely) else { return .busy(notice ?? "The reader is busy.") }
        notice = nil
        navigationGeneration &+= 1
        let navigation = navigationGeneration, priorHandle = liveDocumentID
        defer { if installingReading?.navigation == navigation { installingReading = nil } }
        let previous = reading, previousReference = reading?.reference, previousDraft = active
        let previousGeneration = previousDraft?.text.generation
        func mayInstall() -> Bool {
            navigation == navigationGeneration && !closing && liveDocumentID == priorHandle && reading === previous
                && active === previousDraft && active?.text.generation == previousGeneration && mayOpenReading(remotely: remotely)
        }
        let next: ReaderModel
        if let host = webHostModel {
            do {
                let snapshot = try await Task.detached { try DocumentLoader.load(reference, revision: revision, pinnedDigest: digest) }.value
                guard mayInstall() else { return .busy(notice ?? "The document changed while the reader prepared the page.") }
                if previous === host, previousReference == reference, host.page.documentReady, let receipt = host.page.presentation,
                   receipt == host.displayedPresentation, !host.isDraft, projectView == nil, !isEmptyPane,
                   (!remotely || host.lock == .reading),
                   host.snapshot?.revision == snapshot.revision, host.snapshot?.digest == snapshot.digest,
                   host.followsLatest == followsLatest, !followsLatest || host.followsStoredRevisions {
                    return .shown
                }
                installingReading = (navigation, host.page.presentation)
                try await host.showSnapshot(snapshot, origin: origin ?? launchOrigin, preferNewest: revision == nil, mayInstall: mayInstall)
                guard navigation == navigationGeneration, !closing, reading === previous else {
                    return .busy("Another document switch took precedence.")
                }
            } catch {
                guard navigation == navigationGeneration, !closing else { return .busy("Another document switch took precedence.") }
                if error is CancellationError || !mayInstall() { return .busy(notice ?? "Finish the current edit, then retry the document switch.") }
                return navigationFailure("Document not opened: \(error)")
            }
            next = host
        } else {
            next = ReaderModel(reference: reference, platform: MacPlatform.operations(), state: readingState)
            await next.open(revision: revision, digest: digest, origin: origin ?? launchOrigin)
            guard mayInstall() else { await next.close(); return .busy("The document changed while the reader prepared the page.") }
            if case .failed(let error) = next.phase { await next.close(); return navigationFailure("Document not opened: \(error)") }
        }
        if let previousReference, priorHandle != closingHandle { readingHandles[previousReference] = priorHandle }
        let handle = readingHandles[reference] ?? UUID()
        readingHandles[reference] = handle
        previousDraft?.setVisible(false)
        selected = nil
        projectView = nil
        isEmptyPane = false
        reading = next; next.followsLatest = followsLatest
        if case .stored(let root, _, _) = reference { selectedStore = root }
        liveDocumentID = handle; installingReading = nil
        collaboration?.bind(document: handle, closing: closingHandle)
        if let previous, previous !== next, previous !== webHostModel { await previous.close() }
        if followsLatest { await next.checkForUpdate() }
        return .shown
    }

    @discardableResult func editReading(copy: Bool, pagePromotion: Bool = false, presentation: String? = nil) async -> Bool {
        guard pagePromotion ? allowAction("opening an edit") : allowNavigation("opening an edit"), let model = reading, model.phase == .ready, let snapshot = model.snapshot else { return false }
        let navigation = navigationGeneration
        do {
            let record: DraftRecord
            if case .stored(let root, let storeId, let id) = model.reference, let revision = snapshot.revision {
                let makeCopy = copy || snapshot.document?.kind != .published
                let base = StoredEditBase(root: root, storeId: storeId, document: id, revision: revision, digest: snapshot.digest)
                let reference = model.reference
                _ = try await Task.detached {
                    try DocumentLoader.load(reference, revision: revision, pinnedDigest: snapshot.digest)
                }.value
                record = DraftRecord(title: snapshot.title, source: snapshot.source, destination: makeCopy ? .copy(base) : .published(base), savedSource: makeCopy ? nil : snapshot.source)
            } else if case .file(let path) = model.reference {
                let file = try await Task.detached { try LocalFileSave.open(URL(fileURLWithPath: path)) }.value
                guard file.source.utf8.elementsEqual(snapshot.source.utf8) else { throw FileSaveError.changed }
                record = DraftRecord(title: snapshot.title, source: file.source, destination: .file(file.base), savedSource: file.source)
            } else { return false }
            guard navigation == navigationGeneration, reading === model, model.phase == .ready,
                  model.snapshot?.digest == snapshot.digest, model.snapshot?.revision == snapshot.revision,
                  presentation == nil || (model.page.presentation == presentation && model.displayedPresentation == presentation),
                  allowAction("opening an edit") else { return false }
            if case .stored(let root, _, _) = model.reference { selectedStore = root }
            add(record, liveIdentity: liveDocumentID, pagePromotion: pagePromotion, resolver: snapshot.resolver)
            return true
        } catch { notice = "Edit not opened: \(error). The document remains readable."; return false }
    }

    /// Returns only the pinned stored base; the current draft and its history remain unchanged.
    func draftReviewBase() async throws -> DocumentSnapshot {
        guard !closing, reading == nil, let document = active else { throw WebMirrorError.closed }
        let record = document.session.record
        let base: StoredEditBase
        switch record.destination {
        case .published(let value), .copy(let value): base = value
        case .file, .scratchpad: throw FileSaveError.invalid("This draft has no stored base revision.")
        }
        let identity = liveDocumentID, generation = document.text.generation
        let snapshot = try await Task.detached {
            try DocumentLoader.load(.stored(root: base.root, storeId: base.storeId, document: base.document),
                revision: base.revision, pinnedDigest: base.digest)
        }.value
        guard !closing, reading == nil, active === document, liveDocumentID == identity,
              document.text.generation == generation, document.session.record.destination == record.destination else {
            throw WebMirrorError.stale
        }
        return snapshot
    }

    func returnToTerminal() async {
        guard allowAction("returning to Rex"), let launchOrigin else { return }
        let result = await MacPlatform.operations().returnToTerminal(launchOrigin)
        let application: String
        switch result.application {
        case .activated: application = "Rex is in front."
        case .notRunning: application = "Rex is not running."
        case .failed(let reason): application = "Rex did not come to the front: \(reason)."
        }
        switch result.pane {
        case .focused: notice = application + " The original pane was selected."
        case .stale(let reason): notice = application + " The original pane no longer exists: \(reason)"
        case .unavailable(let reason): notice = application + " The pane was not selected: \(reason)"
        }
    }

    /// Persists recovery for `id`, removes it from `documents` and closes it. Returns true when closed.
    func closeDraft(_ id: UUID, manageSelection: Bool = false) async -> Bool {
        guard let document = documents.first(where: { $0.id == id }) else { return true }
        let wasActive = isDisplayed(document)
        if wasActive {
            await drainPageChanges?()
            guard allowNavigation("closing this document") else { return false }
        } else {
            guard allowAction("closing this document", document: document) else { return false }
        }
        guard !document.session.updatingExternal else {
            notice = "Wait for the external change before closing this document."
            return false
        }
        guard await document.session.persist() else {
            notice = "The draft was not retained. Keep this document open and retry recovery."
            return false
        }
        guard documents.contains(where: { $0.id == id }), !document.session.updatingExternal else { return false }
        if wasActive, webHostModel != nil { webReady = false }
        documents.removeAll { $0.id == id }
        if manageSelection {
            selected = documents.last?.id
            liveDocumentID = active?.id ?? UUID()
            collaboration?.bind(document: liveDocumentID, closing: id)
            active?.setVisible(true)
        } else if wasActive {
            selected = nil
        }
        await document.close()
        return true
    }

    func closeActive() async {
        guard let document = active else { return }
        _ = await closeDraft(document.id, manageSelection: true)
    }

    func prepareToClose(saveDeadline: DispatchTime = .now() + PaneHost.saveAllowance) async -> Bool {
        guard !closing, closePreparation == nil else { return false }
        let attempt = UUID()
        closePreparation = attempt
        defer { if closePreparation == attempt { closePreparation = nil } }
        await drainPageChanges?()
        if let flushReviewDrafts, !(await flushReviewDrafts()) {
            guard closePreparation == attempt else { return false }
            notice = "A review draft is not saved. Keep this pane open and retry Close after the draft is saved."
            return false
        }
        // Close only retains private recovery. A timed-out caller resumes editing and invalidates
        // this attempt while the page flush is suspended.
        guard closePreparation == attempt, !closing, !Task.isCancelled else { return false }
        guard !pageBusy, !pageChangeInProgress, !liveApplyInProgress else {
            notice = "Finish the current edit before closing the workspace."
            return false
        }
        guard !documents.contains(where: { $0.session.updatingExternal }) else {
            notice = "Wait for the external change before closing the workspace."
            return false
        }
        guard !documents.contains(where: \.stagingImages) else {
            notice = "Wait for the image to reach private storage before closing."
            return false
        }
        guard documents.allSatisfy({ !$0.text.hasMarkedText }) else {
            notice = "Finish composing text before closing the workspace."
            return false
        }
        restoreWindowInput = pauseWindowInput?()
        closing = true

        // Destination writes belong to explicit Save or Save As. Close starts none. It waits, within
        // the deadline, only for a Save the person already started, so its receipt can settle. A Save
        // still running at the deadline stays recoverable: a publication keeps its pending
        // invocation for the next explicit Save, and the draft keeps the unsaved text.
        while documents.contains(where: { $0.session.saving }), DispatchTime.now() < saveDeadline,
              closePreparation == attempt, closing, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(20))
        }
        guard await retainAll(), closePreparation == attempt, closing, !Task.isCancelled else {
            if closePreparation == attempt, closing { refuseClose("Draft recovery failed. This window remains open. Retry Close after recovery succeeds.") }
            return false
        }
        return await confirmClose(attempt)
    }

    private func confirmClose(_ attempt: UUID) async -> Bool {
        // A late first-send refusal can restore a batch while a destination write is in flight.
        let flushed = await flushReviewDrafts?() ?? true
        guard closePreparation == attempt, closing else { return false }
        guard flushed, !Task.isCancelled, !pageBusy, !pageChangeInProgress, !liveApplyInProgress else {
            refuseClose("An edit or review draft is not saved. This window remains open. Retry Close after the draft is saved.")
            return false
        }
        return true
    }

    private func refuseClose(_ message: String) {
        notice = message
        resumeEdits()
    }

    private func releaseWindowInput() { restoreWindowInput?(); restoreWindowInput = nil }

    func resumeEdits() { closePreparation = nil; closing = false; releaseWindowInput() }

    func retainAll() async -> Bool {
        var result = true
        for document in documents { if !(await document.session.persist()) { result = false } }
        return result && documents.allSatisfy { $0.session.recovery == .current }
    }

    func openFile() {
        guard allowAction("opening a file") else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "md"), UTType(filenameExtension: "markdown"), .plainText].compactMap { $0 }
        panel.allowsMultipleSelection = false
        panel.begin { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            Task { @MainActor in
                do {
                    let opened = try await Task.detached { try LocalFileSave.open(url) }.value
                    self?.add(DraftRecord(title: url.lastPathComponent, source: opened.source, destination: .file(opened.base), savedSource: opened.source))
                } catch { self?.notice = "File not opened: \(error)" }
            }
        }
    }

    func saveAs() {
        guard allowAction("saving"), let document = active else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "md")].compactMap { $0 }
        panel.nameFieldStringValue = document.session.record.displayTitle + ".md"
        panel.begin { [weak self, weak document] response in
            guard response == .OK, let url = panel.url, let document, let self else { return }
            do {
                let existing = FileManager.default.fileExists(atPath: url.path) ? try LocalFileSave.open(url).base : nil
                Task { await self.saveFile(document, to: url, replacing: existing) }
            } catch { document.session.setError("The chosen destination changed: \(error)") }
        }
    }

    func saveDestination(_ document: WorkingDocument) async {
        if document.session.record.pendingPublication == nil, case .file = document.session.record.destination {
            await saveFile(document)
        } else {
            await savePublished(document)
        }
    }

    func saveFile(_ document: WorkingDocument, to url: URL? = nil, replacing existing: FileEditBase? = nil) async {
        guard allowAction("saving", document: document) else { return }
        if url != nil, document.session.record.pendingPublication != nil {
            document.session.setDestinationSaveError("The previous publication is unconfirmed. Use Save to reconcile it before Save As."); return
        }
        guard let snapshot = document.session.beginSave() else { return }
        do {
            let (base, images) = try await Task.detached {
                let resolver = try DraftAssets.resolver(for: snapshot)
                if let url {
                    if snapshot.conflict != nil, case .file(let original) = snapshot.destination,
                       existing?.path == original.path {
                        throw FileSaveError.invalid("Use a separate file for Save As. The original has conflicting changes.")
                    }
                    guard existing == nil || existing?.requestedPath == url.standardizedFileURL.path else { throw FileSaveError.changed }
                    let images = try FileAssetTransfer.copy(source: snapshot.source, resolver: resolver, beside: url)
                    let saved = try existing.map { try LocalFileSave.save(source: snapshot.source, base: $0) }
                        ?? LocalFileSave.saveAs(source: snapshot.source, url: url)
                    return (saved, images)
                }
                guard case .file(let base) = snapshot.destination else { throw FileSaveError.invalid("Choose a file destination.") }
                let images = try FileAssetTransfer.copy(source: snapshot.source, resolver: resolver, beside: URL(fileURLWithPath: base.path))
                return (try LocalFileSave.save(source: snapshot.source, base: base), images)
            }.value
            document.session.finishSave(source: snapshot.source, destination: .file(base))
            if images.unavailable > 0 || images.external > 0 {
                document.session.setError("The file was saved. \(images.unavailable) image references remain unavailable; \(images.external) external image references remain external.")
            }
            document.setResolver(DirectoryAssetResolver(directory: URL(fileURLWithPath: base.path).deletingLastPathComponent()))
            document.observeBase()
        } catch {
            if url == nil, case FileSaveError.changed = error { document.session.setConflict(.init(message: String(describing: error))) }
            document.session.failSave(String(describing: error))
        }
        if url == nil, document.session.record.conflict != nil { await receiveExternalChange(document) }
    }

    func save() {
        guard allowAction("saving"), let document = active else { return }
        Task { await save(document) }
    }

    /// The outcome of one explicit Save, in the words the page shows.
    struct SaveReceipt { var status: String; var message: String?; var revision: Int? }

    /// One explicit Save of the document's current draft. It writes the snapshot captured when it
    /// starts; typing during the write stays unsaved. A conflict first retries the merge.
    @discardableResult func save(_ document: WorkingDocument) async -> SaveReceipt {
        let session = document.session
        if session.saving { return SaveReceipt(status: "failed", message: "A save is already running.") }
        if session.record.conflict != nil, session.record.pendingPublication == nil {
            switch session.record.destination {
            case .file, .published:
                await receiveExternalChange(document)
                if let conflict = session.record.conflict { return SaveReceipt(status: "conflict", message: conflict.message) }
                if !session.isDirty { return receipt(for: document, status: "clean") }
            case .copy, .scratchpad: break
            }
        }
        // A private draft without a saved destination counts as dirty, so its first Save still runs.
        if session.record.pendingPublication == nil, !session.isDirty { return receipt(for: document, status: "clean") }
        await saveDestination(document)
        if let conflict = session.record.conflict { return SaveReceipt(status: "conflict", message: conflict.message) }
        if let error = session.destinationSaveError { return SaveReceipt(status: "failed", message: error) }
        return receipt(for: document, status: "saved")
    }

    private func receipt(for document: WorkingDocument, status: String) -> SaveReceipt {
        let revision: Int? = if case .published(let base) = document.session.record.destination { base.revision } else { nil }
        return SaveReceipt(status: status, revision: revision)
    }

    func savePublished(_ document: WorkingDocument) async {
        guard allowAction("saving", document: document) else { return }
        guard let writer = PublicationClient.fromBundle() else {
            document.session.setDestinationSaveError(document.session.record.pendingPublication == nil
                ? "The bundled library writer is unavailable. Rebuild the app or use Save As."
                : "The bundled library writer is unavailable. Rebuild the app, then use Save to reconcile the unconfirmed publication.")
            return
        }
        do {
            var request: PublicationRequest
            if document.session.record.pendingPublication != nil {
                guard let pending = document.session.beginReconciliation() else { return }
                request = try JSONDecoder().decode(PublicationRequest.self, from: pending)
                request.operation = "reconcile"
                let checked = try await writer.send(request)
                if checked.ok, checked.status == "saved" { acknowledge(checked, request: request, document: document); return }
                guard checked.ok, checked.status == "unconfirmed" else {
                    throw FileSaveError.invalid(checked.error?.message ?? "Save did not confirm the previous publication. Retry Save to reconcile it.")
                }
                request.operation = "save"
            } else {
                guard let snapshot = document.session.beginSave() else { return }
                let root: String
                let identity: String
                switch snapshot.destination {
                case .published(let base), .copy(let base): root = base.root; identity = base.storeId
                default:
                    guard let selectedStore else { throw FileSaveError.invalid("Select a library store before Save, or use Save As for a file.") }
                    root = selectedStore; identity = try await writer.identity(root: root)
                }
                request = PublicationRequest(record: snapshot, root: root, storeId: identity)
                let assetRoot = try imageRoot(for: snapshot)
                request.stagedAssets = try await Task.detached { try DraftAssets.stageReferenced(in: snapshot, root: assetRoot) }.value
                if request.stagedAssets?.isEmpty == false { request.assetRoot = assetRoot.path }
                let pending = try JSONEncoder().encode(request)
                document.session.setPendingPublication(pending)
                guard await document.session.persistPendingPublication(pending) else {
                    document.session.setPendingPublication(nil)
                    throw FileSaveError.invalid("Recovery failed. The library save did not start. Retry Save.")
                }
            }
            let outcome = try await writer.send(request)
            if outcome.ok, outcome.status == "saved" { acknowledge(outcome, request: request, document: document) }
            else {
                if outcome.outcome == "not-committed" { document.session.setPendingPublication(nil) }
                if outcome.error?.code == "conflict" {
                    document.session.setConflict(.init(message: outcome.error?.message ?? "The stored document changed.", revision: outcome.error?.currentRevision, digest: outcome.error?.currentDigest))
                }
                document.session.failSave(outcome.error?.message ?? "The save is unconfirmed. Retry Save to reconcile this invocation.")
            }
        } catch { document.session.failSave(String(describing: error)) }
        if document.session.record.conflict != nil { await receiveExternalChange(document) }
    }

    private func acknowledge(_ outcome: PublicationOutcome, request: PublicationRequest, document: WorkingDocument) {
        guard let id = outcome.document, let revision = outcome.revision, let digest = outcome.digest else { return }
        let base = StoredEditBase(root: request.storeRoot, storeId: request.storeId, document: id, revision: revision, digest: digest)
        document.session.finishSave(source: request.source, destination: .published(base))
        document.observeBase()
        loadResolver(base, document: document)
    }
}
