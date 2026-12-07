import AppKit

enum NavigatorFileAction: Equatable {
    case newFile(String), newFolder(String), rename(String, String), duplicate(String)
    case move(String, String)
    case moveToPath(String), remove(String), copyPath(String), copyRelativePath(String), reveal(String)
}

/// The project tree, open tabs, saved-file search and Changes views of the sidebar.
@MainActor
final class ProjectNavigator: NSObject, NSOutlineViewDataSource, NSOutlineViewDelegate, NSSearchFieldDelegate {
    private enum Mode { case files, search, changes, history, commitFiles }
    private enum ChangeScope: Equatable { case document(String?), repository(String) }
    private struct ComparisonBase: Equatable { let prefix: String; let commit: String }
    private static let pathType = NSPasteboard.PasteboardType("app.pi.editor.path")

    private let api: any EditorAPI
    private let canvas = NavigatorCanvas()
    private let heading = NSTextField(labelWithString: "Project files")
    private let count = NSTextField(labelWithString: "")
    private let branchLabel = WorkspaceMenuLabel("", opensMenuOnClick: true)
    private let reload = WorkspaceButton("", symbol: "arrow.clockwise", help: "Refresh list")
    private let commitsButton = WorkspaceButton("Commits", symbol: "clock", help: "Show commits")
    private let fileHistoryButton = WorkspaceButton("File History", symbol: "doc", help: "Show history of the selected file")
    private let backHistory = WorkspaceButton("", symbol: "chevron.left", help: "Back to Changes")
    private let chooseBase = WorkspaceButton("Compare Working Tree with This Commit")
    private let baseLabel = NSTextField(wrappingLabelWithString: "")
    private let resetBase = WorkspaceButton("Compare with Last Commit")
    private let query = NSSearchField()
    private let kind = NSSegmentedControl(labels: ["File names", "Contents"], trackingMode: .selectOne, target: nil, action: nil)
    private let list = NSScrollView()
    private let outline = NavigatorOutline()
    private let column = NSTableColumn(identifier: .init("Path"))
    private let openHeading = NavigatorNode(.section, path: "", title: "OPEN FILES")
    private let foldersHeading = NavigatorNode(.section, path: "", title: "FOLDERS")
    private var root = NavigatorNode(.folder, path: "", title: "")
    private var tabs: [NavigatorNode] = []
    private var selectedTab: String?
    private var flat: [NavigatorNode] = []
    private var mode: Mode = .files
    private var changeScope: ChangeScope = .document(nil)
    private var comparisonBase: ComparisonBase?
    private var changes: NavigatorChanges?
    private var changeMenuRevision = 0
    private var changeRows: [NavigatorNode] = []
    private var draftChanges: [String: NavigatorDraftChange] = [:]
    private var unscopedDraftPaths: Set<String> = []
    private var selectedChange: String?
    private var changesError = false
    private var history: NavigatorHistory?
    private var historyRows: [NavigatorNode] = []
    private var historyMessage = ""
    private var historyPreview: Task<Void, Never>?
    private let relativeTime = RelativeDateTimeFormatter()
    private(set) var orderedChangeFiles: [NavigatorChangeFile] = []
    private var marks: [String: NavigatorGitMark] = [:]
    private var gitTask: Task<Void, Never>?
    private var gitRevision = 0
    private var task: Task<Void, Never>?
    private var loads: [String: Task<Void, Never>] = [:]
    private var generation = 0
    private var expanded: Set<String> = []
    private var restoringRows = false
    private var treeRequested = false
    private var pendingReveal: String?
    private var rename: (node: NavigatorNode, cell: NavigatorCell, field: NSTextField)?
    private var treeError = false
    private var refreshAfterRename = false

    var view: NSView { canvas }
    var expandedFolders: [String] { expanded.sorted() }
    /// The narrowest width that shows the listed names in full.
    var fittingWidth: CGFloat? {
        guard outline.numberOfRows > 0 else { return nil }
        var widest: CGFloat = 0
        for row in 0..<min(outline.numberOfRows, 600) {
            guard let node = outline.item(atRow: row) as? NavigatorNode else { continue }
            let text = ((node.tab?.label ?? node.title) as NSString).size(withAttributes: [.font: nameFont(node)]).width
            let leading = node.kind == .section ? NavigatorCell.trailingInset : NavigatorCell.textInset
            let accessory = reservesAccessory(node) ? NavigatorCell.accessoryWidth : 0
            widest = max(widest, outline.frameOfCell(atColumn: 0, row: row).minX + text + leading + accessory)
        }
        let scroller = list.frame.width - list.contentSize.width
        return ceil(widest) + NavigatorCell.trailingInset + scroller + 6
    }
    var onOpen: ((String, Int?) -> Void)?
    var onPreview: ((String) -> Void)?
    var onPreviewChange: ((String, NavigatorChangeSource) -> Void)?
    var onPreviewCommitFile: ((NavigatorCommitFile) -> Void)?
    var onShowFileHistory: ((String) -> Void)?
    var onOpenCurrentFile: ((String) -> Void)?
    var clipboard = EditorClipboard()
    var onCompareWithCommit: ((String, String) -> Void)? { didSet { refreshChrome() } }
    var onCompareWithLastCommit: (() -> Void)? { didSet { refreshChrome() } }
    var onSelectTab: ((String) -> Void)?
    var onCloseTab: ((String) -> Void)?
    var onNote: ((String, String) -> Void)?
    var onNewFile: ((String) -> Void)?
    var onFileAction: ((NavigatorFileAction) -> Void)?
    var fileActionsAvailable: () -> Bool = { true }
    var onError: ((String) -> Void)?
    var onLayoutChange: (() -> Void)?
    var onBranch: ((String?) -> Void)?
    var onBranchMenu: ((String) -> NSMenu?)?
    var onTabMenu: ((String) -> NSMenu)?
    var menuRegistry = CommandRegistry()

    init(api: any EditorAPI) {
        self.api = api; super.init()
        heading.lineBreakMode = .byTruncatingMiddle; count.lineBreakMode = .byTruncatingTail
        branchLabel.lineBreakMode = .byTruncatingMiddle
        branchLabel.context = { [weak self] in
            guard let self, mode == .changes else { return nil }
            return onBranchMenu?(branchLabel.stringValue)
        }
        query.placeholderString = "Find files by name"; query.setAccessibilityLabel("Project query")
        query.delegate = self; query.sendsSearchStringImmediately = true
        kind.selectedSegment = 0; kind.target = self; kind.action = #selector(switchQuery); kind.controlSize = .small
        kind.setAccessibilityLabel("Search by file name or contents")
        outline.headerView = nil; outline.style = .plain; outline.usesAlternatingRowBackgroundColors = false
        outline.intercellSpacing = .zero; outline.allowsEmptySelection = true
        outline.indentationPerLevel = 14; outline.autoresizesOutlineColumn = false
        outline.addTableColumn(column); outline.outlineTableColumn = column
        outline.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle; column.minWidth = 30
        outline.delegate = self; outline.dataSource = self; outline.target = self; outline.action = #selector(clicked)
        outline.doubleAction = #selector(doubleClicked)
        outline.setAccessibilityLabel("Project results")
        outline.registerForDraggedTypes([Self.pathType])
        outline.setDraggingSourceOperationMask([.copy, .move], forLocal: true)
        outline.setDraggingSourceOperationMask([], forLocal: false)
        outline.backgroundColor = .clear; list.drawsBackground = false
        list.hasVerticalScroller = true; list.autohidesScrollers = true; list.documentView = outline
        chooseBase.cell?.lineBreakMode = .byWordWrapping
        chooseBase.cell?.wraps = true
        for v in [heading, branchLabel, baseLabel, count, reload, commitsButton, fileHistoryButton, backHistory, chooseBase, resetBase, query, kind, list] {
            canvas.addSubview(v)
        }
        canvas.arrange = { [weak self] in self?.arrange($0) }
        outline.handleKey = { [weak self] in self?.handleTreeKey($0) ?? false }
        outline.menuAt = { [weak self] index in
            guard let self else { return nil }
            return menu(at: index)?.editorContextMenu(in: outline.window)
        }
        reload.run = { [weak self] in self?.refresh() }
        commitsButton.run = { [weak self] in self?.showCommits() }
        fileHistoryButton.run = { [weak self] in
            guard let self, mode == .changes, let node = outline.item(atRow: outline.selectedRow) as? NavigatorNode else { return }
            showFileHistory(node.path, prefix: changes?.prefix)
        }
        backHistory.run = { [weak self] in self?.returnFromHistory() }
        chooseBase.run = { [weak self] in self?.compareWithSelectedCommit() }
        resetBase.run = { [weak self] in self?.compareWithLastCommit() }
        NotificationCenter.default.addObserver(self, selector: #selector(applyStyle), name: .workspaceStyleDidChange, object: nil)
        reloadRows()
        applyStyle()
        refreshChrome()
    }

    func start() async throws {
        let g = reset(.files, clear: false)
        treeRequested = true
        defer { if g == generation { finishTreeRequest() } }
        try await readTree(g)
        if g == generation { refreshGitStatus() }
    }

    func stop() {
        cancelHistoryPreview()
        generation += 1; task?.cancel(); task = nil
        treeRequested = false; pendingReveal = nil
        cancelLoads()
        gitTask?.cancel(); gitTask = nil
        refreshAfterRename = false
        finishRename(commit: false)
    }

    func showFiles() { reloadTree() }

    func showSearch(contents: Bool = false) {
        kind.selectedSegment = contents ? 1 : 0
        switchQuery()
        canvas.window?.makeFirstResponder(query)
        query.selectText(nil)
    }

    func showChanges(doc: String? = nil) {
        showChanges(in: .document(doc.flatMap { Self.isNamedPath($0) ? $0 : nil }))
    }

    private func showChanges(in scope: ChangeScope) {
        if scope != changeScope {
            changeScope = scope
            changes = nil
        }
        loadChanges()
    }

    func setComparisonBase(prefix: String?, commit: String?) {
        let next = prefix.flatMap { prefix in
            NavigatorCommit.objectID(commit).map { ComparisonBase(prefix: prefix, commit: $0) }
        }
        guard next != comparisonBase else { return }
        let affected = Set([comparisonBase?.prefix, next?.prefix].compactMap { $0 })
        comparisonBase = next
        draftChanges = draftChanges.mapValues { draft in
            affected.contains(draft.repositoryPrefix) ? NavigatorDraftChange(repositoryPrefix: draft.repositoryPrefix) : draft
        }
        if let changes, !changes.isRepository || !affected.contains(changes.prefix) { return }
        changes = nil
        changesError = false
        changeMenuRevision += 1
        if mode == .changes {
            generation += 1
            task?.cancel(); task = nil
        }
        updateChangeRows()
    }

    func focusChanges() {
        if mode == .changes || showsHistory { canvas.window?.makeFirstResponder(outline) }
    }

    func showFileHistory(_ path: String) {
        showFileHistory(path, prefix: nil)
    }

    func setDraftChanges(_ drafts: [String: NavigatorDraftChange], unscopedPaths: Set<String> = []) {
        let named = drafts.filter { Self.isNamedPath($0.key) }
        let unscoped = Set(unscopedPaths.filter(Self.isNamedPath))
        guard named != draftChanges || unscoped != unscopedDraftPaths else { return }
        draftChanges = named; unscopedDraftPaths = unscoped
        updateChangeRows()
    }

    func refreshFiles() {
        if mode == .files, rename == nil { reloadTree() }
        else {
            refreshAfterRename = mode == .files
            refreshGitStatus()
            if mode == .changes { loadChanges() }
        }
    }

    func restoreFolders(_ folders: [String]) {
        let paths = Set(folders.filter(Self.isProjectPath))
        guard paths != expanded else { return }
        expanded = paths
        // Before start, only remember the paths. The first tree read uses them.
        if mode == .files, root.children != nil, !treeRequested { reloadTree() }
    }

    func revealFile(_ path: String) {
        guard mode == .files, Self.isProjectPath(path) else { return }
        pendingReveal = path
        guard !treeRequested else { return }
        if revealLoadedFile(path) { pendingReveal = nil } else { reloadTree() }
    }

    func showOpenTabs(_ next: [WorkspaceTab], selected: String?) {
        let current = tabs.compactMap(\.tab)
        guard next != current || selected != selectedTab else { return }
        let structural = next.map(\.key) != current.map(\.key)
        let oldSelected = selectedTab
        selectedTab = selected
        if structural {
            let oldCount = openSectionCount
            let keep = mode == .files ? (outline.item(atRow: outline.selectedRow) as? NavigatorNode)?.tab?.key : nil
            if mode == .files { outline.beginUpdates() }
            if oldCount > 0 {
                tabs = []
                if mode == .files { outline.removeItems(at: IndexSet(integersIn: 0..<oldCount), inParent: nil, withAnimation: []) }
            }
            tabs = next.map { tab in
                let node = NavigatorNode(.tab, path: tab.key, title: tab.label)
                node.tab = tab
                return node
            }
            if mode == .files {
                if !tabs.isEmpty { outline.insertItems(at: IndexSet(integersIn: 0..<openSectionCount), inParent: nil, withAnimation: []) }
                outline.endUpdates()
                if let keep, let node = tabs.first(where: { $0.path == keep }) { select(node, scroll: false) }
            }
        } else {
            for (index, tab) in next.enumerated() {
                let node = tabs[index]
                let changed = tab != node.tab || tab.key == selected || tab.key == oldSelected
                node.tab = tab
                if mode == .files, changed { repaint(node) }
            }
        }
    }

    // MARK: Modes

    private func cancelLoads() {
        for load in loads.values { load.cancel() }
        loads.removeAll()
    }

    private func reset(_ newMode: Mode, clear: Bool = true) -> Int {
        cancelHistoryPreview()
        generation += 1; task?.cancel(); task = nil
        cancelLoads(); treeRequested = false
        refreshAfterRename = false
        finishRename(commit: false)
        let oldMode = mode
        mode = newMode
        outline.flat = mode != .files
        if mode != .files { pendingReveal = nil }
        if mode == .search, clear { flat = [] }
        if clear || oldMode != mode { outline.deselectAll(nil); reloadRows() }
        let label = switch mode {
        case .changes: "Changed files"
        case .history: "Commits"
        case .commitFiles: "Commit files"
        default: "Project results"
        }
        outline.setAccessibilityLabel(label)
        refreshChrome()
        return generation
    }

    private func reloadRows() {
        let wasRestoring = restoringRows
        restoringRows = true
        outline.reloadData()
        if mode == .files { restoreExpansion(of: root) }
        restoringRows = wasRestoring
    }

    private func restoreExpansion(of node: NavigatorNode) {
        for child in node.children ?? [] where child.kind == .folder && expanded.contains(child.path) {
            if !outline.isItemExpanded(child) { outline.expandItem(child) }
            if outline.isItemExpanded(child) { restoreExpansion(of: child) }
        }
    }

    private func fetch(_ op: String, _ fields: Fields, mode: Mode, delay: Bool = false, apply: @escaping (Fields) -> Void) {
        let g = reset(mode)
        count.stringValue = "Loading…"; refreshChrome()
        task = Task { [weak self, api] in
            do {
                if delay { try await Task.sleep(for: .milliseconds(140)) }
                let data = try await api.call(op, fields)
                guard let self, g == generation, !Task.isCancelled else { return }
                self.task = nil; apply(data)
            } catch {
                guard let self, g == generation, !Task.isCancelled else { return }
                self.task = nil; count.stringValue = "Could not load results"; refreshChrome()
                onError?(error.localizedDescription)
            }
        }
    }

    // MARK: Project tree

    private static func isProjectPath(_ path: String) -> Bool {
        !path.isEmpty && !path.contains("\0") && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            !$0.isEmpty && $0 != "." && $0 != ".."
        }
    }

    private static func isNamedPath(_ path: String) -> Bool {
        !path.hasPrefix("scratch:") && isProjectPath(path)
    }

    private static func parent(of path: String) -> String {
        path.lastIndex(of: "/").map { String(path[..<$0]) } ?? ""
    }

    private func addPage(_ data: Fields, to node: NavigatorNode, at offset: Int) {
        var children = offset == 0 ? [] : node.children ?? []
        var seen = Set(children.map(\.path))
        for item in data["entries"] as? [Fields] ?? [] {
            guard let path = item["path"] as? String, let title = item["name"] as? String,
                  let dir = item["dir"] as? Bool, seen.insert(path).inserted else { continue }
            let child = NavigatorNode(dir ? .folder : .file, path: path, title: title)
            child.parent = node; children.append(child)
        }
        children.sort { a, b in
            (a.kind == .folder) == (b.kind == .folder) ? a.title.localizedStandardCompare(b.title) == .orderedAscending : a.kind == .folder
        }
        node.children = children
        node.next = (data["next"] as? Int).flatMap { $0 > offset ? $0 : nil }
        node.limited = data["limited"] as? Bool == true
    }

    private func readPage(_ node: NavigatorNode, offset: Int = 0) async throws {
        try Task.checkCancellation()
        var fields: Fields = ["path": node.path]
        if offset != 0 { fields["offset"] = offset }
        let data = try await api.call("tree", fields)
        try Task.checkCancellation()
        addPage(data, to: node, at: offset)
    }

    private var openByParent: [String: Set<String>] {
        var groups: [String: Set<String>] = [:]
        for path in expanded { groups[Self.parent(of: path), default: []].insert(path) }
        return groups
    }

    private func readTree(_ g: Int) async throws {
        let replacement = NavigatorNode(.folder, path: "", title: "")
        // Resolve the latest reveal after the first request, including one made just after showFiles().
        try await readPage(replacement)
        guard g == generation else { return }
        let target = pendingReveal
        var route: [String: String] = [:]
        var part = target ?? ""
        while !part.isEmpty {
            let parent = Self.parent(of: part)
            route[parent] = part
            part = parent
        }
        try await readChildren(replacement, open: openByParent, route: route)
        guard g == generation, !Task.isCancelled else { return }
        // An outside refresh must not dismiss the field while the person enters a name.
        if rename != nil { refreshAfterRename = true; return }
        let selection = outline.item(atRow: outline.selectedRow) as? NavigatorNode
        cancelLoads()
        root = replacement; treeError = false
        reloadRows()
        if let selection {
            if selection.kind == .tab { select(selection, scroll: false) }
            else if let node = node(at: selection.path), node !== root { select(node, scroll: false) }
        }
        if target == pendingReveal, let target {
            pendingReveal = nil
            if !revealLoadedFile(target) { onError?("File not found in the project sidebar: \(target)") }
        }
        refreshChrome()
    }

    /// Only read descendants of open folders and folders on the route to the reveal target.
    /// Other entries beyond the first page stay behind the More files row.
    private func readChildren(_ node: NavigatorNode, open: [String: Set<String>], route: [String: String]) async throws {
        var missing = open[node.path] ?? []
        if let step = route[node.path] { missing.insert(step) }
        missing.subtract((node.children ?? []).map(\.path))
        while !missing.isEmpty, let next = node.next {
            try await readPage(node, offset: next)
            missing.subtract((node.children ?? []).map(\.path))
        }
        for child in node.children ?? [] where child.kind == .folder {
            if open[node.path]?.contains(child.path) == true || route[node.path] == child.path {
                // A saved path may have disappeared since its parent was read.
                do {
                    try await readPage(child)
                    try await readChildren(child, open: open, route: route)
                } catch { try Task.checkCancellation() }
            }
        }
    }

    private func reloadTree() {
        let g = reset(.files, clear: false)
        treeRequested = true
        refreshGitStatus()
        task = Task { [weak self] in
            guard let self else { return }
            do { try await readTree(g) }
            catch {
                guard g == generation, !Task.isCancelled else { return }
                pendingReveal = nil; treeError = true; refreshChrome()
                onError?(error.localizedDescription)
            }
            guard g == generation, !Task.isCancelled else { return }
            finishTreeRequest()
        }
    }

    private func finishTreeRequest() {
        task = nil; treeRequested = false
        if rename == nil, let pendingReveal { revealFile(pendingReveal) }
    }

    private func load(_ folder: NavigatorNode, offset: Int) {
        guard loads[folder.path] == nil else { return }
        let g = generation
        loads[folder.path] = Task { [weak self, weak folder] in
            guard let self, let folder else { return }
            do {
                try await readPage(folder, offset: offset)
                if offset == 0 { try await readChildren(folder, open: openByParent, route: [:]) }
                guard g == generation, !Task.isCancelled else { return }
                loads[folder.path] = nil
                finishRename(commit: false)
                if folder === root { reloadRows() }
                else {
                    let shouldOpen = offset == 0 || outline.isItemExpanded(folder)
                    outline.reloadItem(folder, reloadChildren: true)
                    if shouldOpen {
                        outline.expandItem(folder)
                        restoreExpansion(of: folder)
                    }
                }
                refreshChrome()
            } catch {
                guard g == generation, !Task.isCancelled else { return }
                loads[folder.path] = nil
                refreshChrome(); onError?(error.localizedDescription)
            }
        }
    }

    private func node(at path: String) -> NavigatorNode? {
        var current = root
        var partial = ""
        for part in path.split(separator: "/") {
            partial += (partial.isEmpty ? "" : "/") + part
            guard let child = current.children?.first(where: { $0.path == partial }) else { return nil }
            current = child
        }
        return current
    }

    private func revealLoadedFile(_ path: String) -> Bool {
        guard let file = node(at: path), file.kind == .file else { return false }
        var ancestors: [NavigatorNode] = []
        var parent = file.parent
        while let folder = parent, folder !== root { ancestors.append(folder); parent = folder.parent }
        let wasExpanded = expanded
        restoringRows = true
        for folder in ancestors.reversed() {
            expanded.insert(folder.path)
            outline.expandItem(folder)
        }
        restoringRows = false
        if expanded != wasExpanded { onLayoutChange?() }
        select(file, scroll: true)
        return true
    }

    private func select(_ node: NavigatorNode, scroll: Bool) {
        let row = outline.row(forItem: node)
        guard row >= 0 else { return }
        outline.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        if scroll { outline.scrollRowToVisible(row) }
    }

    // MARK: Search and Git

    private func search(delay: Bool) {
        let text = query.stringValue
        guard !text.isEmpty else {
            _ = reset(.search); count.stringValue = kind.selectedSegment == 1 ? "Enter text to search files and drafts" : "Enter part of a file name"
            refreshChrome(); return
        }
        fetch("search", ["kind": kind.selectedSegment == 1 ? "text" : "paths", "query": text], mode: .search, delay: delay) { [weak self] data in
            guard let self else { return }
            flat = (data["hits"] as? [Fields] ?? []).compactMap { item in
                guard let path = item["path"] as? String else { return nil }
                let line = item["line"] as? Int
                let node = NavigatorNode(.file, path: path, title: line.map { "\(path):\($0)" } ?? path)
                node.detail = item["preview"] as? String ?? ""; node.line = line
                return node
            }
            finish(flat.isEmpty ? "No matches" : "\(flat.count) matches", data)
            if !flat.isEmpty { outline.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false) }
        }
    }

    func refreshGit(in prefixes: Set<String>, changesVisible: Bool) {
        if prefixes.contains("") { refreshGitStatus() }
        if changesVisible, mode == .changes, changes.map({ prefixes.contains($0.prefix) }) ?? true { loadChanges() }
    }

    /// Updates project-wide Git marks and the branch without reading or switching panels.
    func refreshGitStatus() {
        gitTask?.cancel()
        gitRevision += 1
        let revision = gitRevision
        gitTask = Task { [weak self, api] in
            guard !Task.isCancelled else { return }
            let data = try? await api.call("git", [:])
            guard let self, revision == gitRevision, !Task.isCancelled else { return }
            gitTask = nil
            if let data { observeGit(data) }
        }
    }

    private func observeGit(_ data: Fields) {
        let previous = marks
        marks = [:]
        for item in data["files"] as? [Fields] ?? [] {
            guard let path = item["path"] as? String, let status = item["status"] as? String else { continue }
            marks[path] = NavigatorGitMark(status: status)
        }
        let branch = data["branch"] as? String
        onBranch?(data["repo"] as? Bool == true && branch?.isEmpty == false ? branch : nil)
        if mode == .files, marks != previous { repaintVisibleRows() }
    }

    private func loadChanges() {
        changesError = false
        updateChangeRows()
        let g = reset(.changes, clear: false)
        restoreChangeSelection()
        var fields: Fields = [:]
        switch changeScope {
        case .document(let doc): fields["doc"] = doc
        case .repository(let prefix): fields["prefix"] = prefix
        }
        task = Task { [weak self, api] in
            do {
                let data = try await api.call("gitChanges", fields)
                guard let self, g == generation, !Task.isCancelled else { return }
                task = nil
                changes = NavigatorChanges(data)
                updateChangeRows()
            } catch {
                guard let self, g == generation, !Task.isCancelled else { return }
                task = nil
                if error is CancellationError { return }
                changes = nil; changesError = true
                updateChangeRows()
                onError?(error.localizedDescription)
            }
        }
    }

    private func updateChangeRows() {
        let previous = orderedChangeFiles
        let files = changes?.files(with: draftChanges, unscopedPaths: unscopedDraftPaths) ?? []
        orderedChangeFiles = files
        if previous.map(\.path) != files.map(\.path) {
            let names = files.map { ($0.path as NSString).lastPathComponent }
            var occurrences: [String: Int] = [:]
            for name in names { occurrences[name, default: 0] += 1 }
            changeRows = zip(files, names).map { file, name in
                let node = NavigatorNode(.file, path: file.path, title: name)
                node.change = file
                node.detail = file.detail
                node.contextOnOwnLine = occurrences[name, default: 0] > 1
                let parent = Self.parent(of: file.path)
                node.context = parent.isEmpty && node.contextOnOwnLine ? "Project root" : parent
                return node
            }
            if mode == .changes {
                reloadRows()
                restoreChangeSelection()
            }
        } else {
            for (row, file) in files.enumerated() where previous[row] != file {
                let node = changeRows[row]
                node.change = file
                node.detail = file.detail
                if mode == .changes { repaint(node) }
            }
        }
        if mode == .changes { refreshChrome() }
    }

    private func restoreChangeSelection() {
        if let selectedChange, let node = changeRows.first(where: { $0.path == selectedChange }) {
            select(node, scroll: false)
        } else {
            outline.deselectAll(nil)
        }
    }

    func highlightChange(_ path: String) {
        let previous = selectedChange
        selectedChange = path
        guard mode == .changes else { return }
        if previous != path, let old = changeRows.first(where: { $0.path == previous }) { repaint(old) }
        if let node = changeRows.first(where: { $0.path == path }) {
            select(node, scroll: true)
            repaint(node)
        } else { outline.deselectAll(nil) }
    }

    private func previewChange(at row: Int) {
        guard orderedChangeFiles.indices.contains(row) else { return }
        let file = orderedChangeFiles[row]
        highlightChange(file.path)
        onPreviewChange?(file.path, file.source)
    }

    // MARK: Commit history

    var showsHistory: Bool { mode == .history || mode == .commitFiles }

    private var activeComparisonBase: ComparisonBase? {
        guard mode == .changes, let changes, changes.isRepository,
              let comparisonBase, changes.prefix == comparisonBase.prefix else { return nil }
        return comparisonBase
    }

    private func compareWithSelectedCommit() {
        guard mode == .commitFiles, let commit = history?.selectedCommit else { return }
        compareWithCommit(commit)
    }

    private func compareWithCommit(_ commit: NavigatorCommit) {
        guard let prefix = history?.prefix, let onCompareWithCommit else { return }
        onCompareWithCommit(prefix, commit.id)
        history = nil
        historyRows = []
        showChanges(in: .repository(prefix))
        focusChanges()
    }

    private func compareWithLastCommit() {
        guard let base = activeComparisonBase, let onCompareWithLastCommit else { return }
        onCompareWithLastCommit()
        showChanges(in: .repository(base.prefix))
        focusChanges()
    }

    private func showCommits() {
        guard mode == .changes, let changes, changes.isRepository else { return }
        history = NavigatorHistory(doc: nil, prefix: changes.prefix)
        loadHistory()
        focusChanges()
    }

    private func showFileHistory(_ path: String, prefix: String?) {
        guard Self.isNamedPath(path) else { return }
        history = NavigatorHistory(doc: path, prefix: prefix)
        loadHistory()
        focusChanges()
    }

    private func returnFromHistory() {
        if mode == .commitFiles {
            let selected = history?.selectedCommit?.id
            rebuildCommitRows()
            _ = reset(.history)
            if let node = historyRows.first(where: { $0.path == selected }) { select(node, scroll: true) }
        } else if mode == .history {
            let otherScope = changes == nil || history?.prefix != changes?.prefix ? history?.doc : nil
            history = nil
            historyRows = []
            if let otherScope { showChanges(doc: otherScope) }
            else { loadChanges() }
        }
        focusChanges()
    }

    private func loadHistory(after offset: Int? = nil) {
        guard let history else { return }
        var fields: Fields = [:]
        fields["prefix"] = history.prefix; fields["doc"] = history.doc
        if let offset {
            fields["anchor"] = history.anchor; fields["offset"] = offset
        } else { historyRows = [] }
        requestHistory("gitCommits", fields, mode: .history, retainRows: offset != nil) { navigator, data in
            guard navigator.history?.accept(data, after: offset) == true else {
                navigator.historyMessage = "Commit history is unavailable"
                return
            }
            navigator.rebuildCommitRows()
        }
    }

    private func rebuildCommitRows() {
        guard let history else { return }
        let now = Date()
        historyRows = history.commits.map { commit in
            let node = NavigatorNode(.commit, path: commit.id, title: commit.subject)
            let date = relativeTime.localizedString(for: commit.time, relativeTo: now)
            node.detail = [commit.author, date].filter { !$0.isEmpty }.joined(separator: " · ")
            return node
        }
        if history.next != nil { historyRows.append(NavigatorNode(.more, path: "", title: "More commits…")) }
        if history.prefix == nil { historyMessage = "No local Git repository" }
        else if history.commits.isEmpty { historyMessage = history.limited ? "Commit history is incomplete" : "No commits" }
        else { historyMessage = history.limited ? "Partial results" : "" }
    }

    private func loadCommitFiles(_ commit: NavigatorCommit) {
        guard let prefix = history?.prefix else { return }
        history?.selectedCommit = commit
        history?.parent = nil
        historyRows = []
        requestHistory("gitCommitFiles", ["prefix": prefix, "commit": commit.id], mode: .commitFiles) { navigator, data in
            guard let parent = NavigatorCommitParent(data) else {
                navigator.historyMessage = "Commit files are unavailable"
                return
            }
            navigator.history?.parent = parent
            navigator.historyRows = (data["files"] as? [Fields] ?? []).compactMap { item in
                guard let path = item["path"] as? String, Self.isNamedPath(path),
                      prefix.isEmpty || path.hasPrefix(prefix + "/"),
                      let state = (item["status"] as? String).flatMap(NavigatorChangeFile.Status.init(rawValue:)) else { return nil }
                let file = NavigatorChangeFile(path: path, source: .unavailable, status: state,
                    added: item["added"] as? Int, removed: item["removed"] as? Int, unsaved: false)
                let node = NavigatorNode(.file, path: path, title: (path as NSString).lastPathComponent)
                node.change = file; node.detail = file.detail; node.context = Self.parent(of: path)
                return node
            }
            let limited = data["limited"] as? Bool == true
            if navigator.historyRows.isEmpty { navigator.historyMessage = limited ? "Commit files are incomplete" : "No changed files" }
            else { navigator.historyMessage = limited ? "Partial results" : "" }
        }
    }

    private func requestHistory(_ op: String, _ fields: Fields, mode nextMode: Mode, retainRows: Bool = false,
                                apply: @escaping (ProjectNavigator, Fields) -> Void) {
        historyMessage = "Loading…"
        let g = reset(nextMode, clear: !retainRows)
        task = Task { [weak self, api] in
            do {
                let data = try await api.call(op, fields)
                guard let self, g == generation, !Task.isCancelled else { return }
                task = nil
                let selectedPath = retainRows ? (outline.item(atRow: outline.selectedRow) as? NavigatorNode)?.path : nil
                apply(self, data)
                reloadRows()
                if let selectedPath, let node = historyRows.first(where: { $0.path == selectedPath }) { select(node, scroll: false) }
            } catch {
                guard let self, g == generation, !Task.isCancelled else { return }
                task = nil
                historyMessage = mode == .history ? "Could not load commits" : "Could not load commit files"
                onError?(error.localizedDescription)
            }
            self?.refreshChrome()
        }
    }

    private func cancelHistoryPreview() {
        historyPreview?.cancel()
        historyPreview = nil
    }

    private func previewFileHistoryCommit(_ commit: NavigatorCommit) {
        guard let prefix = history?.prefix, let path = history?.doc, onPreviewCommitFile != nil else { return }
        cancelHistoryPreview()
        historyPreview = Task { [weak self, api] in
            defer { if !Task.isCancelled { self?.historyPreview = nil } }
            do {
                // File history already establishes the path; the bounded file list is only needed for its verified parent.
                let data = try await api.call("gitCommitFiles", ["prefix": prefix, "commit": commit.id])
                guard let self, !Task.isCancelled,
                      (outline.item(atRow: outline.selectedRow) as? NavigatorNode)?.path == commit.id else { return }
                guard let parent = NavigatorCommitParent(data) else {
                    onError?("The first parent is unavailable.")
                    return
                }
                onPreviewCommitFile?(NavigatorCommitFile(prefix: prefix, commit: commit.id, parent: parent.id,
                    path: path, subject: commit.subject))
            } catch {
                if !Task.isCancelled { self?.onError?(error.localizedDescription) }
            }
        }
    }

    private func previewCommitFile(_ node: NavigatorNode) {
        guard let prefix = history?.prefix, let commit = history?.selectedCommit, let parent = history?.parent else { return }
        onPreviewCommitFile?(NavigatorCommitFile(prefix: prefix, commit: commit.id, parent: parent.id,
            path: node.path, subject: commit.subject))
    }

    private func activateHistory(_ node: NavigatorNode) {
        switch mode {
        case .history:
            if node.kind == .more {
                if task == nil, let next = history?.next { loadHistory(after: next) }
            } else if let commit = history?.commits.first(where: { $0.id == node.path }) {
                if history?.doc == nil { loadCommitFiles(commit) }
                else {
                    select(node, scroll: false)
                    previewFileHistoryCommit(commit)
                }
            }
        case .commitFiles: previewCommitFile(node)
        default: break
        }
    }

    private func historyMenu(_ node: NavigatorNode) -> NSMenu? {
        let origin = mode, revision = generation
        guard let history, let prefix = history.prefix else { return nil }
        func action(_ id: String, _ title: String, enabled: @escaping (ProjectNavigator) -> Bool = { _ in true },
                    run: @escaping (ProjectNavigator) -> Void) -> CommandMenuEntry {
            menuRegistry.menuAction(id, title, isEnabled: { [weak self] in
                guard let self, generation == revision, mode == origin,
                      historyRows.contains(where: { $0 === node }) else { return false }
                return enabled(self)
            }) { [weak self] in if let self { run(self) } }
        }
        switch node.kind {
        case .commit:
            guard let commit = history.commits.first(where: { $0.id == node.path }) else { return nil }
            return menuRegistry.contextMenu([[
                action("history.showCommitFiles", "Show Commit Files") { $0.loadCommitFiles(commit) },
                action("history.compareWithCommit", "Compare Working Tree with This Commit", enabled: { $0.onCompareWithCommit != nil }) {
                    $0.compareWithCommit(commit)
                },
            ], [
                action("history.copyCommitID", "Copy Commit ID") { $0.clipboard.write(commit.id, notice: "Commit ID copied.") },
                action("history.copySubject", "Copy Subject") { $0.clipboard.write(commit.rawSubject, notice: "Commit subject copied.") },
            ]])
        case .file:
            let path = node.path
            func copy(_ id: String, _ title: String, _ value: NavigatorFileAction) -> CommandMenuEntry {
                action(id, title, enabled: { $0.onFileAction != nil && $0.fileActionsAvailable() }) { $0.onFileAction?(value) }
            }
            return menuRegistry.contextMenu([[
                action("history.openChange", "Open Change", enabled: { $0.onPreviewCommitFile != nil }) { $0.previewCommitFile(node) },
                action("history.openCurrentFile", "Open Current File") { $0.onOpenCurrentFile?(path) },
            ], [
                .copyPath(relative: copy("navigator.copyRelativePath", "Relative Path", .copyRelativePath(path)),
                          full: copy("navigator.copyPath", "Full Path", .copyPath(path))),
                action("git.fileHistory", "File History") { $0.showFileHistory(path, prefix: prefix) },
            ]])
        default: return nil
        }
    }

    private func finish(_ label: String, _ data: Fields) {
        count.stringValue = label + (data["limited"] as? Bool == true ? " · Partial results" : "")
        reloadRows(); refreshChrome()
    }

    // MARK: Layout and appearance

    @objc private func applyStyle() {
        let theme = WorkspaceStyle.theme
        heading.font = WorkspaceStyle.interfaceFont(weight: .semibold)
        count.font = WorkspaceStyle.interfaceFont(-2)
        branchLabel.font = WorkspaceStyle.interfaceFont(-1, weight: .medium)
        baseLabel.font = WorkspaceStyle.interfaceFont(-1)
        baseLabel.textColor = theme.secondaryText
        heading.textColor = theme.text; count.textColor = theme.secondaryText; branchLabel.textColor = theme.text
        query.font = WorkspaceStyle.interfaceFont(-1); query.textColor = theme.text
        query.backgroundColor = theme.editor; kind.selectedSegmentBezelColor = theme.chosen
        reload.contentTintColor = theme.secondaryText
        canvas.needsDisplay = true; canvas.needsLayout = true
        outline.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0..<outline.numberOfRows))
        repaintVisibleRows()
    }

    private func refreshChrome() {
        switch mode {
        case .files:
            heading.stringValue = "Project files"
            count.stringValue = treeError ? "Could not refresh folders" : root.children == nil ? "Loading…"
                : root.rowCount == 0 ? "Empty folder" : root.limited ? "Partial results" : ""
        case .search: heading.stringValue = "Project search"
        case .changes:
            heading.stringValue = "Changes"
            if changesError { count.stringValue = "Could not load changes" }
            else if let changes {
                let total = orderedChangeFiles.count
                if !changes.isRepository { count.stringValue = "No local Git repository" }
                else if total == 0 { count.stringValue = changes.isLimited ? "Changes list is incomplete" : "No changed files" }
                else { count.stringValue = (total == 1 ? "1 changed file" : "\(total) changed files") + (changes.isLimited ? " · Partial results" : "") }
            } else { count.stringValue = "Loading…" }
        case .history:
            heading.stringValue = history?.doc == nil ? "Commits" : "File History"
            count.stringValue = historyMessage
        case .commitFiles:
            heading.stringValue = "Commit Files"
            count.stringValue = historyMessage
        }
        let detail: String
        switch mode {
        case .changes: detail = changes?.isRepository == true ? changes?.branch ?? "" : ""
        case .history: detail = history?.doc ?? ""
        case .commitFiles: detail = history?.selectedCommit?.subject ?? ""
        default: detail = ""
        }
        branchLabel.stringValue = detail
        branchLabel.toolTip = detail
        branchLabel.setAccessibilityLabel(mode == .changes ? "Branch: \(detail)" : detail)
        branchLabel.setAccessibilityRole(mode == .changes ? .menuButton : .staticText)
        branchLabel.isHidden = detail.isEmpty
        let base = activeComparisonBase
        baseLabel.stringValue = base.map { "Compared with \($0.commit.prefix(7))" } ?? ""
        baseLabel.toolTip = base?.commit
        baseLabel.isHidden = base == nil
        resetBase.isHidden = base == nil || onCompareWithLastCommit == nil
        chooseBase.isHidden = mode != .commitFiles || history?.selectedCommit == nil || history?.prefix == nil || onCompareWithCommit == nil
        commitsButton.isHidden = mode != .changes || changes?.isRepository != true
        fileHistoryButton.isHidden = commitsButton.isHidden
        fileHistoryButton.isEnabled = mode == .changes && outline.selectedRow >= 0
        backHistory.isHidden = !showsHistory
        let backLabel = mode == .commitFiles ? (history?.doc == nil ? "Back to Commits" : "Back to File History") : "Back to Changes"
        backHistory.setAccessibilityLabel(backLabel)
        backHistory.toolTip = backLabel
        heading.toolTip = heading.stringValue
        heading.isHidden = mode == .files
        reload.isHidden = mode == .files
        count.toolTip = count.stringValue
        count.isHidden = count.stringValue.isEmpty
        query.isHidden = mode != .search; kind.isHidden = mode != .search
        canvas.needsLayout = true
    }

    private func arrange(_ bounds: NSRect) {
        let w = bounds.width, h = bounds.height
        let headerHeight = heading.isHidden ? 5 : max(36, ceil(heading.font?.boundingRectForFont.height ?? 18) + 12)
        let headingX: CGFloat = showsHistory ? 35 : 12
        heading.frame = NSRect(x: headingX, y: 6, width: max(0, w - headingX - 36), height: max(0, headerHeight - 12))
        backHistory.frame = NSRect(x: 6, y: (headerHeight - 26) / 2, width: 25, height: 26)
        reload.frame = NSRect(x: w - 31, y: (headerHeight - 26) / 2, width: 25, height: 26)
        var y = headerHeight
        if !branchLabel.isHidden {
            let height = ceil(branchLabel.font?.boundingRectForFont.height ?? 17) + 2
            branchLabel.frame = NSRect(x: 12, y: y, width: max(0, w - 24), height: height); y += height + 3
        }
        if mode == .search {
            let queryHeight = max(24, ceil(query.font?.boundingRectForFont.height ?? 18) + 8)
            kind.frame = NSRect(x: 9, y: y, width: max(0, w - 18), height: 24); y += 29
            query.frame = NSRect(x: 9, y: y, width: max(0, w - 18), height: queryHeight); y += queryHeight + 6
        }
        if !count.isHidden {
            let height = ceil(count.font?.boundingRectForFont.height ?? 17) + 2
            count.frame = NSRect(x: 12, y: y, width: max(0, w - 24), height: height); y += height + 3
        }
        if !baseLabel.isHidden {
            let width = max(0, w - 24)
            let available = NSRect(x: 0, y: 0, width: width, height: 1_000)
            let height = max(18, ceil(baseLabel.cell?.cellSize(forBounds: available).height ?? 18))
            baseLabel.frame = NSRect(x: 12, y: y, width: width, height: height)
            y += height + 3
        }
        for button in [chooseBase, resetBase] where !button.isHidden {
            let width = min(max(0, w - 18), ceil(button.intrinsicContentSize.width) + 8)
            let available = NSRect(x: 0, y: 0, width: max(0, width - 12), height: 1_000)
            let measured = ceil(button.cell?.cellSize(forBounds: available).height ?? 18)
            let height = max(27, measured + 6)
            button.frame = NSRect(x: 9, y: y, width: width, height: height)
            y += height + 2
        }
        if !commitsButton.isHidden {
            let available = max(0, w - 20)
            let commitsWidth = min(ceil(commitsButton.intrinsicContentSize.width) + 8, available / 2)
            commitsButton.frame = NSRect(x: 9, y: y, width: commitsWidth, height: 27)
            fileHistoryButton.frame = NSRect(x: 9 + commitsWidth + 4, y: y, width: max(0, available - commitsWidth - 4), height: 27)
            y += 29
        }
        list.frame = NSRect(x: 0, y: y, width: w, height: max(0, h - y))
        column.width = max(30, list.contentSize.width)
    }

    // MARK: Rows

    private var openSectionCount: Int { tabs.isEmpty ? 0 : tabs.count + 1 }

    func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        if let node = item as? NavigatorNode { return node.rowCount }
        return switch mode {
        case .files: openSectionCount + 1 + root.rowCount
        case .search: flat.count
        case .changes: changeRows.count
        case .history, .commitFiles: historyRows.count
        }
    }

    func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        if let node = item as? NavigatorNode { return node.row(at: index) }
        if mode == .changes { return changeRows[index] }
        if showsHistory { return historyRows[index] }
        if mode == .search { return flat[index] }
        if index == openSectionCount { return foldersHeading }
        if index > openSectionCount { return root.row(at: index - openSectionCount - 1) }
        if index == 0 { return openHeading }
        return tabs[index - 1]
    }

    func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
        mode == .files && (item as? NavigatorNode)?.kind == .folder
    }

    func outlineView(_ outlineView: NSOutlineView, shouldSelectItem item: Any) -> Bool {
        (item as? NavigatorNode)?.kind != .section
    }

    func outlineViewSelectionDidChange(_ notification: Notification) {
        if mode == .changes { fileHistoryButton.isEnabled = outline.selectedRow >= 0 }
    }

    func outlineView(_ outlineView: NSOutlineView, heightOfRowByItem item: Any) -> CGFloat {
        guard let node = item as? NavigatorNode else { return 24 }
        let textHeight = ceil(nameFont(node).boundingRectForFont.height) + 8
        let detailLines = (node.detail.isEmpty ? 0 : 1) + (node.contextOnOwnLine ? 1 : 0)
        let detailHeight = ceil(WorkspaceStyle.interfaceFont(-2).boundingRectForFont.height)
        return max(24, textHeight + CGFloat(detailLines) * detailHeight)
    }

    private func nameFont(_ node: NavigatorNode) -> NSFont {
        if node.tab?.preview == true { return NSFontManager.shared.convert(WorkspaceStyle.interfaceFont(), toHaveTrait: .italicFontMask) }
        if node.kind == .section { return WorkspaceStyle.interfaceFont(-2, weight: .semibold) }
        return WorkspaceStyle.interfaceFont(weight: node.kind == .folder ? .bold : .regular)
    }

    private func reservesAccessory(_ node: NavigatorNode) -> Bool { mode == .files && (node.kind == .tab || node.kind == .file) }

    func outlineView(_ outlineView: NSOutlineView, rowViewForItem item: Any) -> NSTableRowView? {
        guard let node = item as? NavigatorNode else { return nil }
        let row = NavigatorRow()
        row.isTab = node.kind == .tab
        row.isCurrent = isCurrent(node)
        row.isFolder = node.kind == .folder || node === foldersHeading
        return row
    }

    func outlineView(_ outlineView: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any) -> NSView? {
        guard let node = item as? NavigatorNode else { return nil }
        let identity = NSUserInterfaceItemIdentifier("ProjectRow")
        let cell = outlineView.makeView(withIdentifier: identity, owner: self) as? NavigatorCell ?? NavigatorCell(frame: .zero)
        cell.identifier = identity
        cell.editor = nil
        style(cell, node: node)
        return cell
    }

    private func style(_ cell: NavigatorCell, node: NavigatorNode) {
        let theme = WorkspaceStyle.theme
        let tab = node.tab
        let mark = mode == .files && node.kind == .file ? marks[node.path] : nil
        cell.section = node.kind == .section
        cell.reservesBadge = reservesAccessory(node) && tab == nil
        cell.name.stringValue = tab?.label ?? node.title
        cell.name.font = nameFont(node)
        cell.name.textColor = cell.section || node.kind == .more || tab?.preview == true ? theme.secondaryText : theme.text
        cell.detail.stringValue = node.detail; cell.detail.textColor = theme.secondaryText
        cell.context.stringValue = node.context; cell.context.textColor = theme.mutedText
        cell.contextOnOwnLine = node.contextOnOwnLine; cell.context.isHidden = node.context.isEmpty
        let detailFont = WorkspaceStyle.interfaceFont(-2)
        cell.detail.font = detailFont; cell.context.font = detailFont
        if let added = node.change?.added, let removed = node.change?.removed {
            cell.additions.stringValue = added > 0 ? "+\(added)" : ""
            cell.removals.stringValue = removed > 0 ? "−\(removed)" : ""
        } else { cell.additions.stringValue = ""; cell.removals.stringValue = "" }
        cell.additions.font = detailFont; cell.additions.textColor = theme.added
        cell.removals.font = detailFont; cell.removals.textColor = theme.deleted
        cell.additions.isHidden = cell.additions.stringValue.isEmpty
        cell.removals.isHidden = cell.removals.stringValue.isEmpty
        cell.badge.stringValue = mark?.letter ?? ""
        cell.badge.font = WorkspaceStyle.interfaceFont(-2, weight: .semibold)
        cell.badge.textColor = mark?.colour ?? theme.mutedText
        cell.badge.toolTip = mark?.label
        cell.editor?.font = cell.name.font
        cell.editor?.backgroundColor = theme.editor; cell.editor?.textColor = theme.text
        let icon: (String, NSColor)?
        switch node.kind {
        case .section: icon = nil
        case .folder:
            let open = outline.isItemExpanded(node)
            icon = (open ? "folder.fill" : "folder", theme.role(open ? "sky" : "blue") ?? theme.accent)
        case .file:
            let file = WorkspaceFileIcon.forPath(node.path)
            icon = (file.symbol, file.colour)
        case .more: icon = ("ellipsis", theme.secondaryText)
        case .commit: icon = ("clock", theme.secondaryText)
        case .tab:
            let role = tab?.colourRole.flatMap { theme.role($0) }
            icon = (tab?.symbol ?? "doc.text", tab?.warns == true ? theme.warning : role ?? theme.secondaryText)
        }
        cell.icon.image = icon.flatMap { NSImage(systemSymbolName: $0.0, accessibilityDescription: nil) }
        cell.icon.contentTintColor = icon?.1
        if let tab {
            cell.setClose(title: tab.label, unsaved: tab.unsaved) { [weak self] in self?.onCloseTab?(tab.key) }
            cell.toolTip = tab.detail
            cell.setAccessibilityLabel([tab.label, tab.preview ? "Preview" : "", tab.unsaved ? "Unsaved" : "", tab.warns ? "Warning" : ""].filter { !$0.isEmpty }.joined(separator: ", "))
            cell.setAccessibilityValue(node.path == selectedTab ? "Selected" : "")
        } else {
            cell.setClose(title: nil, unsaved: false, run: nil)
            cell.toolTip = mode == .changes || mode == .commitFiles ? node.path : node.kind == .commit ? node.title : nil
            let label = cell.section || node.kind == .commit || (showsHistory && node.kind == .more) ? node.title : node.path
            let counts = [cell.additions.stringValue, cell.removals.stringValue].filter { !$0.isEmpty }.joined(separator: " ")
            cell.setAccessibilityLabel([label, node.detail, counts, mark?.label ?? ""].filter { !$0.isEmpty }.joined(separator: "\n"))
            cell.setAccessibilityValue(mode == .changes && isCurrent(node) ? "Selected" : "")
        }
        cell.needsLayout = true
    }

    private func isCurrent(_ node: NavigatorNode) -> Bool {
        (node.kind == .tab && node.path == selectedTab) || (mode == .changes && node.path == selectedChange)
    }

    private func repaint(_ node: NavigatorNode) {
        let index = outline.row(forItem: node)
        if index >= 0 { repaint(row: index, node: node) }
    }

    private func repaint(row: Int, node: NavigatorNode) {
        if let cell = outline.view(atColumn: 0, row: row, makeIfNecessary: false) as? NavigatorCell { style(cell, node: node) }
        if let view = outline.rowView(atRow: row, makeIfNecessary: false) as? NavigatorRow {
            view.isCurrent = isCurrent(node)
            view.needsDisplay = true
        }
    }

    private func repaintVisibleRows() {
        let visible = outline.rows(in: outline.visibleRect)
        guard visible.location != NSNotFound, visible.length > 0 else { return }
        for row in visible.location..<NSMaxRange(visible) {
            if let node = outline.item(atRow: row) as? NavigatorNode { repaint(row: row, node: node) }
        }
    }

    func outlineView(_ outlineView: NSOutlineView, shouldExpandItem item: Any) -> Bool {
        guard let node = item as? NavigatorNode, node.kind == .folder else { return false }
        if node.children == nil { load(node, offset: 0); return false }
        return true
    }

    func outlineViewItemDidExpand(_ notification: Notification) {
        guard let node = notification.userInfo?["NSObject"] as? NavigatorNode else { return }
        repaint(node)
        guard !restoringRows else { return }
        if expanded.insert(node.path).inserted { onLayoutChange?() }
        let wasRestoring = restoringRows
        restoringRows = true
        restoreExpansion(of: node)
        restoringRows = wasRestoring
    }

    func outlineViewItemDidCollapse(_ notification: Notification) {
        guard let node = notification.userInfo?["NSObject"] as? NavigatorNode else { return }
        repaint(node)
        if !restoringRows, expanded.remove(node.path) != nil { onLayoutChange?() }
    }

    // MARK: Input

    @objc private func clicked() {
        let row = outline.clickedRow
        if mode == .changes { previewChange(at: row); return }
        guard row >= 0, let node = outline.item(atRow: row) as? NavigatorNode else { return }
        if showsHistory { activateHistory(node); return }
        if let event = NSApplication.shared.currentEvent, event.type == .leftMouseUp || event.type == .leftMouseDown,
           outline.frameOfOutlineCell(atRow: row).contains(outline.convert(event.locationInWindow, from: nil)) { return }
        if mode == .files, node.kind == .file {
            if WorkspaceStyle.settings.previewOnClick { onPreview?(node.path) }
        } else { activate(node) }
    }

    @objc private func doubleClicked() {
        guard let node = outline.item(atRow: outline.clickedRow) as? NavigatorNode else { return }
        if mode == .files, node.kind == .file { activate(node) }
    }

    private func handleTreeKey(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
        if showsHistory, flags.isEmpty, event.keyCode == 53 { returnFromHistory(); return true }
        if mode == .history, history?.doc != nil, flags.isEmpty, event.keyCode == 125 || event.keyCode == 126 {
            let down = event.keyCode == 125
            let selected = outline.selectedRow
            let row = selected < 0 ? (down ? 0 : historyRows.count - 1) : selected + (down ? 1 : -1)
            guard historyRows.indices.contains(row) else { return true }
            let node = historyRows[row]
            select(node, scroll: true)
            if node.kind == .commit { activateHistory(node) }
            else { cancelHistoryPreview() }
            return true
        }
        if mode == .changes, flags.isEmpty {
            let selected = outline.selectedRow
            switch event.keyCode {
            case 36, 76:
                if selected >= 0 { previewChange(at: selected); return true }
            case 125, 126:
                guard !changeRows.isEmpty else { return false }
                let down = event.keyCode == 125
                let target = selected < 0 ? (down ? 0 : changeRows.count - 1) : selected + (down ? 1 : -1)
                previewChange(at: target)
                return true
            default: break
            }
        }
        guard let node = outline.item(atRow: outline.selectedRow) as? NavigatorNode else { return false }
        if flags.isEmpty, event.keyCode == 36 || event.keyCode == 76 { activate(node); return true }
        guard mode == .files, node.kind == .file || node.kind == .folder, onFileAction != nil else { return false }
        if flags.isEmpty, event.keyCode == 120 { beginRename(node); return true }
        if flags == .command, event.keyCode == 51 || event.keyCode == 117 { onFileAction?(.remove(node.path)); return true }
        return false
    }

    private func activate(_ node: NavigatorNode) {
        if showsHistory { activateHistory(node); return }
        switch node.kind {
        case .folder:
            if outline.isItemExpanded(node) { outline.collapseItem(node) }
            else { outline.expandItem(node) }
        case .more:
            if let folder = node.parent, let offset = folder.next { load(folder, offset: offset) }
        case .file: onOpen?(node.path, node.line)
        case .tab: onSelectTab?(node.path)
        case .section, .commit: break
        }
    }

    private func menu(at row: Int) -> NSMenu? {
        let node = row >= 0 ? outline.item(atRow: row) as? NavigatorNode : nil
        if showsHistory { return node.flatMap(historyMenu) }
        if let tab = node?.tab {
            if let onTabMenu { return onTabMenu(tab.key) }
            return menuRegistry.contextMenu([[menuRegistry.menuAction("file.closeTab", "Close \(tab.label)", isEnabled: { [weak self] in
                self?.tabs.contains { $0.tab?.key == tab.key } == true && self?.onCloseTab != nil
            }) { [weak self] in self?.onCloseTab?(tab.key) }]])
        }
        if mode == .changes { return node?.change.map { changeMenu(path: $0.path) } }
        guard node?.kind != .more, node !== openHeading, node != nil || mode == .files else { return nil }
        return treeMenu(at: node)
    }

    private func treeMenu(at node: NavigatorNode?) -> NSMenu {
        let origin = mode
        let path = node?.path ?? ""
        let directory = node?.kind != .file
        let line = node?.line
        let parent = directory ? path : Self.parent(of: path)
        func available(_ navigator: ProjectNavigator) -> Bool {
            navigator.mode == origin && (node.map { navigator.outline.row(forItem: $0) >= 0 } ?? true)
        }
        func action(_ id: String, _ title: String, enabled: @escaping (ProjectNavigator) -> Bool,
                    run: @escaping (ProjectNavigator) -> Void) -> CommandMenuEntry {
            menuRegistry.menuAction(id, title, isEnabled: { [weak self] in
                self.map { available($0) && enabled($0) } == true
            }) { [weak self] in if let self { run(self) } }
        }
        func file(_ id: String, _ title: String, _ actionValue: NavigatorFileAction) -> CommandMenuEntry {
            action(id, title, enabled: { $0.onFileAction != nil && $0.fileActionsAvailable() }) { $0.onFileAction?(actionValue) }
        }
        var groups: [[CommandMenuEntry]] = []
        if !directory {
            groups.append([action("navigator.open", "Open File", enabled: { $0.onOpen != nil }) { $0.onOpen?(path, line) }])
        }
        if origin == .files {
            groups.append([action("navigator.newFile", "New File in This Folder…", enabled: {
                ($0.onFileAction != nil || $0.onNewFile != nil) && $0.fileActionsAvailable()
            }) {
                if let fileAction = $0.onFileAction { fileAction(.newFile(parent)) } else { $0.onNewFile?(parent) }
            }, file("navigator.newFolder", "New Folder…", .newFolder(parent))])
            if let node, !path.isEmpty {
                groups.append([action("navigator.rename", "Rename…", enabled: { $0.onFileAction != nil && $0.fileActionsAvailable() }) { $0.beginRename(node) },
                               file("navigator.duplicate", "Duplicate…", .duplicate(path)), file("navigator.move", "Move to…", .moveToPath(path)),
                               file("navigator.trash", "Move to Trash…", .remove(path))])
            }
        }
        var paths: [CommandMenuEntry] = []
        if !path.isEmpty {
            paths.append(.copyPath(relative: file("navigator.copyRelativePath", "Relative Path", .copyRelativePath(path)),
                                   full: file("navigator.copyPath", "Full Path", .copyPath(path))))
        }
        if origin == .files { paths.append(file("navigator.reveal", "Reveal in Finder", .reveal(path))) }
        groups.append(paths)
        if !directory {
            var comparison = [action("navigator.previewChange", "Open Diff", enabled: { $0.onPreviewChange != nil }) { $0.onPreviewChange?(path, .present) }]
            if origin == .files, Self.isNamedPath(path) {
                comparison.append(action("git.fileHistory", "File History", enabled: { $0.onShowFileHistory != nil }) {
                    $0.onShowFileHistory?(path)
                })
            }
            groups.append(comparison)
        }
        groups.append([action("navigator.note", directory ? "Note on Folder…" : "Note on File…", enabled: { $0.onNote != nil }) {
            $0.onNote?(directory ? "folder" : "file", path)
        }])
        return menuRegistry.contextMenu(groups)
    }

    private func changeMenu(path: String) -> NSMenu {
        let revision = changeMenuRevision
        let prefix = changes?.prefix
        func item(_ navigator: ProjectNavigator) -> NavigatorChangeFile? {
            guard navigator.mode == .changes, navigator.changeMenuRevision == revision else { return nil }
            return navigator.orderedChangeFiles.first { $0.path == path }
        }
        func action(_ id: String, _ title: String,
                    enabled: @escaping (ProjectNavigator, NavigatorChangeFile) -> Bool,
                    run: @escaping (ProjectNavigator, NavigatorChangeFile) -> Void) -> CommandMenuEntry {
            menuRegistry.menuAction(id, title, isEnabled: { [weak self] in
                guard let self, let file = item(self) else { return false }
                return enabled(self, file)
            }) { [weak self] in
                guard let self, let file = item(self) else { return }
                run(self, file)
            }
        }
        func fileAction(_ id: String, _ title: String, _ value: NavigatorFileAction,
                        requiresDiskFile: Bool = false) -> CommandMenuEntry {
            action(id, title, enabled: { navigator, file in
                let source = navigator.changes?.diskSource(at: file.path) ?? file.source
                return navigator.onFileAction != nil && navigator.fileActionsAvailable() &&
                    (!requiresDiskFile || source == .present)
            }) { navigator, _ in navigator.onFileAction?(value) }
        }
        return menuRegistry.contextMenu([[
            action("navigator.previewChange", "Open Diff", enabled: { $0.onPreviewChange != nil && $1.source != .unavailable }) {
                $0.onPreviewChange?($1.path, $1.source)
            },
            action("navigator.open", "Open Source", enabled: { $0.onOpen != nil && $1.source == .present }) { $0.onOpen?($1.path, nil) },
            action("git.fileHistory", "File History", enabled: {
                $0.changes?.isRepository == true && $0.changes?.prefix == prefix && Self.isNamedPath($1.path)
            }) { $0.showFileHistory($1.path, prefix: prefix) },
        ], [
            .copyPath(relative: fileAction("navigator.copyRelativePath", "Relative Path", .copyRelativePath(path)),
                      full: fileAction("navigator.copyPath", "Full Path", .copyPath(path))),
            fileAction("navigator.reveal", "Reveal in Finder", .reveal(path), requiresDiskFile: true),
        ], [action("navigator.note", "Note on File…", enabled: { navigator, _ in navigator.onNote != nil }) {
            $0.onNote?("file", $1.path)
        }]])
    }

    private func beginRename(_ node: NavigatorNode) {
        guard onFileAction != nil, !node.path.isEmpty else { return }
        finishRename(commit: false)
        select(node, scroll: true)
        let row = outline.row(forItem: node)
        guard row >= 0, let cell = outline.view(atColumn: 0, row: row, makeIfNecessary: true) as? NavigatorCell else { return }
        let field = NSTextField(string: node.title)
        field.delegate = self
        field.lineBreakMode = .byClipping
        field.setAccessibilityLabel("Rename \(node.title)")
        rename = (node, cell, field)
        cell.editor = field
        style(cell, node: node)
        cell.layoutSubtreeIfNeeded()
        field.selectText(nil)
        if node.kind == .file, let editor = field.currentEditor() {
            let name = node.title as NSString
            let stem = name.deletingPathExtension as NSString
            editor.selectedRange = NSRange(location: 0, length: stem.length > 0 ? stem.length : name.length)
        }
    }

    private func finishRename(commit: Bool, returnFocus: Bool = false) {
        guard let rename else { return }
        self.rename = nil
        let editor = rename.field.currentEditor()
        let title = editor?.string ?? rename.field.stringValue
        rename.field.delegate = nil
        if editor != nil, commit || returnFocus { canvas.window?.makeFirstResponder(outline) }
        rename.cell.editor = nil
        if refreshAfterRename {
            refreshAfterRename = false
            reloadTree()
        }
        guard commit, title != rename.node.title else { return }
        guard Self.isProjectPath(title), !title.contains("/") else {
            onError?("Enter a file or folder name without a path.")
            return
        }
        let parent = Self.parent(of: rename.node.path)
        onFileAction?(.rename(rename.node.path, parent.isEmpty ? title : parent + "/" + title))
    }

    // Only this outline can move its own project-relative paths. The stage also reads the
    // custom type to open a file, but it never receives a file-system move from this source.
    func outlineView(_ outlineView: NSOutlineView, pasteboardWriterForItem item: Any) -> (any NSPasteboardWriting)? {
        guard mode == .files, let node = item as? NavigatorNode, node.kind == .file || node.kind == .folder else { return nil }
        let paste = NSPasteboardItem()
        paste.setString(node.path, forType: Self.pathType)
        return paste
    }

    private func drop(_ info: any NSDraggingInfo, item: Any?) -> NavigatorFileAction? {
        guard mode == .files, onFileAction != nil, let node = item as? NavigatorNode,
              node.kind == .folder || node === foldersHeading,
              let source = info.draggingSource as? NavigatorOutline, source === outline,
              let path = info.draggingPasteboard.string(forType: Self.pathType), Self.isProjectPath(path),
              node.path != Self.parent(of: path), node.path != path, !node.path.hasPrefix(path + "/") else { return nil }
        return .move(path, node.path)
    }

    func outlineView(_ outlineView: NSOutlineView, validateDrop info: any NSDraggingInfo, proposedItem item: Any?, proposedChildIndex index: Int) -> NSDragOperation {
        guard drop(info, item: item) != nil else { return [] }
        outlineView.setDropItem(item, dropChildIndex: NSOutlineViewDropOnItemIndex)
        return .move
    }

    func outlineView(_ outlineView: NSOutlineView, acceptDrop info: any NSDraggingInfo, item: Any?, childIndex index: Int) -> Bool {
        guard let action = drop(info, item: item) else { return false }
        onFileAction?(action)
        return true
    }

    @objc private func switchQuery() {
        query.placeholderString = kind.selectedSegment == 1 ? "Find literal text in files and drafts" : "Find files by name"
        search(delay: false)
    }

    func controlTextDidChange(_ obj: Notification) {
        if obj.object as? NSSearchField === query { search(delay: true) }
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        if let field = rename?.field, obj.object as? NSTextField === field { finishRename(commit: false) }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if let field = rename?.field, control === field {
            if commandSelector == #selector(NSResponder.insertNewline(_:)) { finishRename(commit: true); return true }
            if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
                finishRename(commit: false, returnFocus: true)
                return true
            }
            return false
        }
        if commandSelector == #selector(NSResponder.insertNewline(_:)), mode == .search {
            if !flat.isEmpty { activate(flat[max(0, outline.selectedRow)]) } else { search(delay: false) }
            return true
        }
        if commandSelector == #selector(NSResponder.moveDown(_:)), outline.numberOfRows > 0 {
            canvas.window?.makeFirstResponder(outline)
            if outline.selectedRow < 0 { outline.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false) }
            return true
        }
        return false
    }

    private func refresh() {
        switch mode {
        case .files: reloadTree()
        case .search: search(delay: false)
        case .changes: loadChanges()
        case .history:
            if let history { self.history = NavigatorHistory(doc: history.doc, prefix: history.prefix) }
            loadHistory()
        case .commitFiles:
            if let commit = history?.selectedCommit { loadCommitFiles(commit) }
        }
    }
}
