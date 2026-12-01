import AppKit

@MainActor
final class FileDiffStage: NSView {
    enum Comparison: Equatable {
        case notComparable
        case loading
        case unavailable(String)
        case ready(CodeChangeDiff)

        static func == (lhs: Self, rhs: Self) -> Bool {
            switch (lhs, rhs) {
            case (.notComparable, .notComparable), (.loading, .loading): true
            case let (.unavailable(a), .unavailable(b)): a == b
            case let (.ready(a), .ready(b)): a.id == b.id
            default: false
            }
        }
    }

    var clipboard = EditorClipboard()
    var menuRegistry: CommandRegistry?
    var canUseRowMenu: (() -> Bool)?
    var canStepFromRow: (() -> Bool)?
    var onStepFromRow: ((Int, FileDiffRows.Anchor) -> Void)?
    var sourceTargetForRow: ((UUID, Int) -> SourceCommandTarget?)?
    var onOpenSourceLine: ((Int) -> Void)?
    var onStepChange: ((Int) -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var stepsAcrossFiles = false { didSet { if isShowingDiff { updateActions() } } }
    var onShowSource: (() -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var onRevertHunk: ((CodeChangeHunkID) -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var onAskHunk: ((CodeChangeHunkID) -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var canAskHunk: ((CodeChangeHunkID) -> Bool)? { didSet { if isShowingDiff { updateActions() } } }
    var onNoteFile: (() -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var comparisonCommit: String? { didSet { if comparisonCommit != oldValue { updateComparisonHeader() } } }
    var onCompareWithLastCommit: (() -> Void)? { didSet { updateComparisonHeader() } }
    var onUndo: (() -> Void)?
    var onRedo: (() -> Void)?
    private(set) var isShowingDiff: Bool
    var shownComparison: CodeChangeDiff? {
        guard isShowingDiff, case .ready(let comparison) = comparison else { return nil }
        return comparison
    }
    var selectedHunkID: CodeChangeHunkID? {
        guard let id = diff?.selectedHunkID, containsShownChange(id) else { return nil }
        return id
    }

    private let source: NSView?
    private let historicalRevision: String?
    private var path: String
    private var rowMenuRevision = 0
    private var comparison: Comparison
    private var diff: FileDiffTablePane?
    private var pendingHunk: CodeChangeHunkID?
    private var retainedPosition: FileDiffTablePane.Position?
    private var revertPosition: FileDiffTablePane.Position?

    private let diffSurface = FileDiffSurface()
    private let toolbar = WorkspaceRegion(.chrome, line: .bottom)
    private let previous = WorkspaceButton("Previous", symbol: "chevron.up", help: "Previous Change")
    private let next = WorkspaceButton("Next", symbol: "chevron.down", help: "Next Change")
    private let sourceButton = WorkspaceButton("Source", help: "Show Source")
    private let revert = WorkspaceButton("Revert Change", help: "Revert the selected change in the draft")
    private let ask = WorkspaceButton("Ask…")
    private let summary = NSTextField(wrappingLabelWithString: "")
    private let comparisonBase = NSTextField(labelWithString: "")
    private let compareWithLast = WorkspaceButton("Compare with Last Commit")
    private let state = NSTextField(wrappingLabelWithString: "")
    override var isFlipped: Bool { true }

    init(source: NSView?, path: String, historicalRevision: String? = nil) {
        self.source = source
        self.path = path
        self.historicalRevision = historicalRevision
        isShowingDiff = source == nil
        comparison = source == nil ? .loading : .notComparable
        super.init(frame: .zero)
        if let source { addSubview(source) }
        addSubview(diffSurface)
        diffSurface.addSubview(toolbar)
        [summary, previous, next, sourceButton, revert, ask, comparisonBase, compareWithLast].forEach { toolbar.addSubview($0) }
        diffSurface.addSubview(state)
        previous.run = { [weak self] in self?.onStepChange?(-1) }
        next.run = { [weak self] in self?.onStepChange?(1) }
        sourceButton.run = { [weak self] in self?.onShowSource?() }
        compareWithLast.run = { [weak self] in
            guard let self, isShowingDiff, historicalRevision == nil, comparisonCommit != nil else { return }
            onCompareWithLastCommit?()
        }
        compareWithLast.cell?.wraps = true
        compareWithLast.cell?.isScrollable = false
        diffSurface.onUndo = { [weak self] in self?.onUndo?() }
        diffSurface.onRedo = { [weak self] in self?.onRedo?() }
        summary.lineBreakMode = .byWordWrapping
        summary.maximumNumberOfLines = 0
        comparisonBase.maximumNumberOfLines = 1
        comparisonBase.lineBreakMode = .byTruncatingTail
        state.alignment = .center
        revert.run = { [weak self] in
            guard let self, let id = selectedHunkID else { return }
            performRevert(id)
        }
        ask.run = { [weak self] in
            guard let self, let id = selectedHunkID else { return }
            performEngage(id)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(applyLook), name: .workspaceStyleDidChange, object: nil)
        applyLook()
        present()
    }
    required init?(coder: NSCoder) { nil }

    func setPath(_ path: String) {
        guard path != self.path else { return }
        rowMenuRevision += 1
        self.path = path
        resetPosition()
        diff?.setPath(path)
        present()
    }

    func update(_ comparison: Comparison) {
        guard comparison != self.comparison else { return }
        rowMenuRevision += 1
        self.comparison = comparison
        guard isShowingDiff else { return }
        if comparison == .notComparable {
            if source != nil { isShowingDiff = false }
            resetPosition()
        }
        present()
    }

    func invalidateComparisonForBaseChange() {
        resetPosition()
        comparisonCommit = nil
        update(.loading)
    }

    func showDiff(hunk: CodeChangeHunkID? = nil, focus: Bool = true) {
        guard source == nil || comparison != .notComparable else { return }
        isShowingDiff = true
        if let hunk { pendingHunk = hunk; revertPosition = nil }
        present()
        if focus {
            if let diff, !diff.isHidden { diff.focus() }
            else { window?.makeFirstResponder(diffSurface) }
        }
    }

    func showSource() {
        guard source != nil, isShowingDiff else { return }
        rowMenuRevision += 1
        isShowingDiff = false
        resetPosition()
        present()
    }

    private func resetPosition() {
        pendingHunk = nil
        retainedPosition = nil
        revertPosition = nil
        diff?.clear()
    }

    func preserveSelectionAfterRevert(_ id: CodeChangeHunkID, revert: () -> Bool) -> Bool {
        revertPosition = diff?.position(afterReverting: id)
        let changed = revert()
        if !changed { revertPosition = nil }
        return changed
    }

    private func present() {
        let responder = window?.firstResponder as? NSView
        let focused = responder?.isDescendant(of: diffSurface) == true
        source?.isHidden = isShowingDiff
        diffSurface.isHidden = !isShowingDiff
        state.isHidden = true
        var showsRows = false
        if isShowingDiff {
            let position = diff?.position() ?? retainedPosition
            switch comparison {
            case .notComparable: showState("There is no Git comparison for this file.")
            case .loading: showState("Loading comparison…")
            case .unavailable(let message):
                revertPosition = nil
                showState(message.isEmpty ? "Comparison is unavailable." : message)
            case .ready(let value) where value.hunks.isEmpty:
                retainedPosition = position.flatMap { $0.matchesBase(of: value) ? $0 : nil }
                revertPosition = nil
                showState("No changes in this file.")
            case .ready(let value):
                let page: FileDiffTablePane
                if let diff { page = diff }
                else {
                    page = FileDiffTablePane(path: path)
                    page.onSelection = { [weak self] in self?.updateActions() }
                    page.actions = { [weak self] id in self?.rowActions(id) ?? [] }
                    page.onRowMenu = { [weak self] model, line in self?.rowMenu(model, line: line) }
                    page.onOpenLine = { [weak self] line in self?.openSourceLine(line) }
                    diff = page
                    diffSurface.addSubview(page, positioned: .below, relativeTo: toolbar)
                }
                showsRows = true
                let reverted = revertPosition.flatMap { $0.comparisonID != value.id ? $0 : nil }
                page.show(value, restoring: reverted ?? position)
                page.isHidden = false
                if let pendingHunk { page.select(hunk: pendingHunk); self.pendingHunk = nil }
                if reverted != nil { revertPosition = nil }
                retainedPosition = nil
                if responder === diffSurface { page.focus() }
            }
            if comparison == .loading { retainedPosition = position }
            if case .unavailable = comparison { retainedPosition = position }
        }
        if !showsRows {
            if isShowingDiff, focused { window?.makeFirstResponder(diffSurface) }
            diff?.isHidden = true
            if isShowingDiff { diff?.clear() }
        }
        updateActions()
        needsLayout = true
    }

    private func showState(_ text: String) {
        state.stringValue = text
        state.isHidden = false
    }

    private func isAskAvailable(_ id: CodeChangeHunkID) -> Bool {
        onAskHunk != nil && (canAskHunk?(id) ?? true)
    }

    private func performRevert(_ id: CodeChangeHunkID) { onRevertHunk?(id) }

    private func performEngage(_ id: CodeChangeHunkID) {
        if isAskAvailable(id) { onAskHunk?(id) } else { onNoteFile?() }
    }

    private func openSourceLine(_ line: Int) {
        guard source != nil, historicalRevision == nil, let open = onOpenSourceLine else { return }
        showSource()
        open(line)
    }

    private func rowMenu(_ model: CodeChangeDiff, line: FileDiffRows.Line) -> NSMenu? {
        guard let registry = menuRegistry else { return nil }
        let comparisonID = model.id, path = self.path, revision = rowMenuRevision
        let hasLiveSource = source != nil && historicalRevision == nil
        let destination = hasLiveSource ? line.sourceDestination(in: model) : nil
        let reference = line.reference(path: path, liveSource: hasLiveSource, revision: historicalRevision)
        let text = diffDisplayedText(line.text)
        let hunk = line.hunk.map { model.hunks[$0].id }
        let anchor = line.anchor(in: model)
        let localStep = !stepsAcrossFiles || historicalRevision != nil
        func action(_ id: String, _ title: String, available: @escaping (FileDiffStage) -> Bool = { _ in true },
                    run: @escaping (FileDiffStage) -> Void) -> CommandMenuEntry {
            registry.menuAction(id, title, isEnabled: { [weak self] in
                guard let self, rowMenuRevision == revision, self.path == path, shownComparison?.id == comparisonID,
                      !isHiddenOrHasHiddenAncestor, canUseRowMenu?() ?? true else { return false }
                return available(self)
            }) { [weak self] in
                if let self { run(self) }
            }
        }
        var location: [CommandMenuEntry] = []
        if let destination {
            location.append(action("git.openSourceLine", "Go to Line in Source", available: { $0.onOpenSourceLine != nil }) {
                $0.openSourceLine(destination)
            })
        }
        if hasLiveSource {
            location.append(action("git.toggleDiff", "Show Source", available: { $0.onShowSource != nil }) { $0.onShowSource?() })
        }
        var copy = [action("line.copy", "Copy Line") { $0.clipboard.write(text, notice: "Line copied.") }]
        if let reference {
            copy.append(action("file.copyReference", "Copy Reference") { $0.clipboard.write(reference, notice: "Reference copied.") })
        }
        var move: [CommandMenuEntry] = []
        if let anchor {
            for (direction, id, title) in [(1, "change.next", "Next Change"), (-1, "change.previous", "Previous Change")] {
                move.append(action(id, title, available: { stage in
                    if localStep { return hunk == nil || (stage.shownComparison?.hunks.count ?? 0) > 1 }
                    return stage.onStepFromRow != nil && (stage.canStepFromRow?() ?? true)
                }) { stage in
                    if localStep, let current = stage.shownComparison {
                        let order = WorkspaceChangeOrder(direction)
                        if let next = order.next(in: current, fromRow: anchor) ?? order.edge(in: current) {
                            stage.showDiff(hunk: next.id)
                        }
                    } else { stage.onStepFromRow?(direction, anchor) }
                })
            }
        }
        var change: [CommandMenuEntry] = []
        if let hunk, hasLiveSource {
            change.append(action("git.revertChange", "Revert Change", available: { $0.onRevertHunk != nil }) { $0.performRevert(hunk) })
            change.append(action("collaboration.ask", "Ask…", available: { $0.isAskAvailable(hunk) }) { $0.onAskHunk?(hunk) })
        } else if hasLiveSource, line.kind == .context, let newLine = line.newLine,
                  let target = sourceTargetForRow?(comparisonID, newLine) {
            for id in ["collaboration.ask", "collaboration.addNote"] {
                guard let sourceAction = registry.command(id)?.source, let title = sourceAction.title?(target) else { continue }
                change.append(action(id, title, available: { _ in
                    target.isAvailable() && sourceAction.isEnabled(target)
                }) { [weak registry] _ in registry?.run(id, at: target) })
            }
        }
        change.append(action("collaboration.noteFile", "Note on File…", available: {
            $0.onNoteFile != nil && !(hasLiveSource && hunk.map($0.isAskAvailable) == true)
        }) { $0.onNoteFile?() })
        let menu = registry.contextMenu([location, copy, move, change])
        return menu.items.isEmpty ? nil : menu
    }

    private func rowActions(_ id: CodeChangeHunkID) -> [FileDiffRowAction] {
        var items: [FileDiffRowAction] = []
        if onRevertHunk != nil {
            items.append(FileDiffRowAction(title: "Revert Change") { [weak self] in
                guard let self, containsShownChange(id) else { return }
                performRevert(id)
            })
        }
        if isAskAvailable(id) {
            items.append(FileDiffRowAction(title: "Ask…") { [weak self] in
                guard let self, containsShownChange(id), isAskAvailable(id) else { return }
                onAskHunk?(id)
            })
        } else if onNoteFile != nil {
            items.append(FileDiffRowAction(title: "Note on File…") { [weak self] in
                guard let self, containsShownChange(id) else { return }
                onNoteFile?()
            })
        }
        return items
    }

    private func containsShownChange(_ id: CodeChangeHunkID) -> Bool { shownComparison?.hunk(id) != nil }

    private func updateActions() {
        updateComparisonHeader()
        let id = selectedHunkID
        let exactAsk = id.map(isAskAvailable) ?? (onAskHunk != nil)
        revert.isHidden = !isShowingDiff || onRevertHunk == nil
        ask.isHidden = !isShowingDiff || (onAskHunk == nil && onNoteFile == nil)
        revert.isEnabled = id != nil
        ask.isEnabled = id != nil && (exactAsk || onNoteFile != nil)
        let askTitle = exactAsk ? "Ask…" : "Note on File…"
        if ask.title != askTitle {
            ask.title = askTitle
            ask.setAccessibilityLabel(askTitle)
        }
        sourceButton.isHidden = !isShowingDiff || source == nil
        sourceButton.isEnabled = onShowSource != nil
        var count = 0
        if let value = shownComparison, !value.hunks.isEmpty {
            count = value.hunks.count
            let selected = diff?.selectedChangeNumber.map { "Change \($0) of \(count)" }
            summary.stringValue = "\(selected ?? changeCount(count))    +\(value.added)   −\(value.removed)"
        } else {
            summary.stringValue = ""
        }
        summary.isHidden = count == 0
        for button in [previous, next] {
            button.isHidden = count == 0 || onStepChange == nil
            button.isEnabled = count > 1 || stepsAcrossFiles
        }
        needsLayout = true
    }

    private func changeCount(_ count: Int) -> String { count == 1 ? "1 change" : "\(count) changes" }

    private func updateComparisonHeader() {
        let commit = displayedComparisonCommit
        comparisonBase.stringValue = commit.map { "Compared with \($0.prefix(7))" } ?? ""
        let description = commit.map { "Compared with \($0)" }
        comparisonBase.toolTip = description
        comparisonBase.setAccessibilityLabel(description)
        comparisonBase.isHidden = !isShowingDiff || commit == nil
        compareWithLast.isHidden = comparisonBase.isHidden || onCompareWithLastCommit == nil
        needsLayout = true
    }

    private var displayedComparisonCommit: String? {
        historicalRevision == nil ? comparisonCommit : nil
    }

    @objc private func applyLook() {
        summary.font = WorkspaceStyle.interfaceFont(-1, weight: .medium)
        comparisonBase.font = summary.font
        comparisonBase.textColor = WorkspaceStyle.theme.secondaryText
        state.font = WorkspaceStyle.interfaceFont()
        summary.textColor = WorkspaceStyle.theme.secondaryText
        state.textColor = WorkspaceStyle.theme.secondaryText
        needsLayout = true
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        WorkspaceStyle.content.setFill()
        dirtyRect.fill()
    }

    override func layout() {
        super.layout()
        diffSurface.frame = bounds
        let top = isShowingDiff ? min(bounds.height, layoutToolbar()) : 0
        let w = bounds.width
        toolbar.frame = NSRect(x: 0, y: 0, width: w, height: top)
        let page = NSRect(x: 0, y: top, width: w, height: max(0, bounds.height - top))
        source?.frame = bounds
        diff?.frame = page
        if !state.isHidden {
            let textWidth = min(440, max(0, w - 32))
            let measured = state.cell?.cellSize(forBounds: NSRect(origin: .zero, size: NSSize(width: textWidth, height: 10_000))).height ?? 20
            let textHeight = min(page.height, measured + 4)
            state.frame = NSRect(x: floor((w - textWidth) / 2), y: floor(page.midY - textHeight / 2), width: textWidth, height: textHeight)
        }
    }

    private func layoutToolbar() -> CGFloat {
        typealias Item = (view: NSView, width: CGFloat)
        let margin: CGFloat = 8
        let gap: CGFloat = 4
        let available = max(0, bounds.width - 2 * margin)
        let height = max(29, WorkspaceStyle.settings.interfaceSize + 15)
        let labelWidth = summary.isHidden ? 0 : ceil((summary.stringValue as NSString).size(
            withAttributes: [.font: summary.font ?? WorkspaceStyle.interfaceFont(-1)]).width) + 8
        let actions: [Item] = [sourceButton, revert, ask].filter { !$0.isHidden }.map {
            ($0, min(available, max(40, ceil($0.intrinsicContentSize.width) + 12)))
        }
        let stepping = [previous, next].filter { !$0.isHidden }
        let stepWidths = stepping.map {
            ceil(($0.title as NSString).size(withAttributes: [.font: $0.font ?? WorkspaceStyle.interfaceFont()]).width) + 36
        }
        func span(_ items: [Item]) -> CGFloat {
            items.reduce(0) { $0 + $1.width } + CGFloat(max(items.count - 1, 0)) * gap
        }
        let normalSteps: [Item] = zip(stepping, stepWidths).map { ($0, $1) }
        let label: [Item] = labelWidth > 0 ? [(summary, min(labelWidth, available))] : []
        let compact = span(label + normalSteps + actions) > available
        let stepItems: [Item] = zip(stepping, stepWidths).map { button, width in
            if compact, button.imagePosition != .imageOnly { button.imagePosition = .imageOnly }
            if !compact, button.imagePosition != .imageLeading { button.imagePosition = .imageLeading }
            return (button, min(available, compact ? 29 : width))
        }
        let items = label + stepItems + actions
        var rows: [[Item]] = [[]]
        for item in items {
            let last = rows.count - 1
            if !rows[last].isEmpty, span(rows[last] + [item]) > available { rows.append([item]) }
            else { rows[last].append(item) }
        }
        var y: CGFloat = 0
        for row in rows {
            let rowLabel = row.first.flatMap { $0.view === summary ? $0.width : nil }
            let labelHeight = rowLabel.map { width in
                ceil(summary.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: 10_000)).height ?? 0) + 4
            } ?? 0
            let rowHeight = max(height, labelHeight + 4)
            var x = margin
            for (index, item) in row.enumerated() {
                if actions.first(where: { $0.view === item.view }) != nil {
                    x = bounds.width - margin - span(Array(row[index...]))
                }
                let itemHeight = item.view === summary ? labelHeight : height - 5
                item.view.frame = NSRect(x: x, y: floor(y + (rowHeight - itemHeight) / 2), width: item.width, height: itemHeight)
                x += item.width + gap
            }
            y += rowHeight
        }
        return layoutComparisonHeader(below: y, margin: margin, rowHeight: height)
    }

    private func layoutComparisonHeader(below top: CGFloat, margin: CGFloat, rowHeight: CGFloat) -> CGFloat {
        guard !comparisonBase.isHidden else { return top }
        let available = max(0, bounds.width - 2 * margin)
        guard available > 0 else { return top }
        let gap: CGFloat = 8
        let labelFont = comparisonBase.font ?? WorkspaceStyle.interfaceFont(-1, weight: .medium)
        let buttonFont = compareWithLast.font ?? WorkspaceStyle.interfaceFont()
        let buttonTitle = compareWithLast.title as NSString
        let buttonWidth = ceil(buttonTitle.size(withAttributes: [.font: buttonFont]).width) + 20
        let shortID = displayedComparisonCommit.map { String($0.prefix(7)) } ?? ""
        let fullText = shortID.isEmpty ? "" : "Compared with \(shortID)"
        func measuredLabelWidth(_ text: String) -> CGFloat {
            ceil((text as NSString).size(withAttributes: [.font: labelFont]).width) + 8
        }
        let fullWidth = measuredLabelWidth(fullText)
        let shortWidth = measuredLabelWidth(shortID)
        let inline = !compareWithLast.isHidden && shortWidth + gap + buttonWidth <= available
        let labelSpace = inline ? available - gap - buttonWidth : available
        let showsFullText = fullWidth <= labelSpace
        let labelText = showsFullText ? fullText : shortID
        let labelWidth = min(showsFullText ? fullWidth : shortWidth, labelSpace)
        if comparisonBase.stringValue != labelText { comparisonBase.stringValue = labelText }
        let labelBounds = NSRect(x: 0, y: 0, width: max(1, labelWidth), height: .greatestFiniteMagnitude)
        let labelHeight = ceil(comparisonBase.cell?.cellSize(forBounds: labelBounds).height ?? rowHeight)
        let baseHeight = max(rowHeight, labelHeight + 4)
        comparisonBase.frame = NSRect(x: margin, y: top + floor((baseHeight - labelHeight) / 2), width: labelWidth, height: labelHeight)
        guard !compareWithLast.isHidden else { return top + baseHeight }
        let width = min(buttonWidth, available)
        let lines = buttonTitle.boundingRect(with: NSSize(width: max(1, width - 20), height: .greatestFiniteMagnitude),
                                             options: [.usesLineFragmentOrigin], attributes: [.font: buttonFont]).height
        let buttonHeight = max(rowHeight, ceil(lines) + 12)
        compareWithLast.frame = NSRect(x: inline ? bounds.width - margin - width : margin,
                                      y: (inline ? top : top + baseHeight) + 2, width: width, height: buttonHeight - 4)
        return top + (inline ? max(baseHeight, buttonHeight) : baseHeight + buttonHeight)
    }
}

/// Keeps the edit selectors out of the Source and inline request responder chains.
@MainActor
private final class FileDiffSurface: NSView {
    var onUndo: (() -> Void)?
    var onRedo: (() -> Void)?
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    @objc func undo(_ sender: Any?) { onUndo?() }
    @objc func redo(_ sender: Any?) { onRedo?() }
}
