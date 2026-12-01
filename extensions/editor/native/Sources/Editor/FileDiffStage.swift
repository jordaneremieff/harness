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

    var onOpenSourceLine: ((Int) -> Void)?
    var onStepChange: ((Int) -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var onShowSource: (() -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var onRevertHunk: ((CodeChangeHunkID) -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var onAskHunk: ((CodeChangeHunkID) -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var canAskHunk: ((CodeChangeHunkID) -> Bool)? { didSet { if isShowingDiff { updateActions() } } }
    var onNoteFile: (() -> Void)? { didSet { if isShowingDiff { updateActions() } } }
    var onUndo: (() -> Void)?
    var onRedo: (() -> Void)?
    private(set) var isShowingDiff: Bool
    var shownComparison: CodeChangeDiff? {
        guard isShowingDiff, case .ready(let comparison) = comparison else { return nil }
        return comparison
    }
    var selectedHunkID: CodeChangeHunkID? {
        guard isShowingDiff, let diff, !diff.isHidden else { return nil }
        return diff.selectedHunkID
    }

    private let source: NSView?
    private var path: String
    private var comparison: Comparison
    private var diff: FileDiffTablePane?
    private var pendingHunk: CodeChangeHunkID?
    private var revertSelection: RevertSelection?

    private struct RevertSelection {
        let comparisonID: UUID
        let oldOffset: Int
        let newOffset: Int

        init?(in comparison: CodeChangeDiff, reverting id: CodeChangeHunkID) {
            guard let index = comparison.hunks.firstIndex(where: { $0.id == id }) else { return nil }
            comparisonID = comparison.id
            let reverted = comparison.hunks[index]
            if index + 1 < comparison.hunks.count {
                let successor = comparison.hunks[index + 1]
                oldOffset = successor.oldRange.location
                newOffset = successor.newRange.location + reverted.oldRange.length - reverted.newRange.length
            } else if index > 0 {
                let predecessor = comparison.hunks[index - 1]
                oldOffset = predecessor.oldRange.location
                newOffset = predecessor.newRange.location
            } else { return nil }
        }

        func hunk(in comparison: CodeChangeDiff) -> CodeChangeHunkID? {
            func distance(_ hunk: CodeChangeHunk) -> (Int, Int) {
                (abs(hunk.oldRange.location - oldOffset), abs(hunk.newRange.location - newOffset))
            }
            return comparison.hunks.min { distance($0) < distance($1) }?.id
        }
    }

    private let diffSurface = FileDiffSurface()
    private let toolbar = WorkspaceRegion(.chrome, line: .bottom)
    private let previous = WorkspaceButton("Previous", symbol: "chevron.up", help: "Previous Change")
    private let next = WorkspaceButton("Next", symbol: "chevron.down", help: "Next Change")
    private let sourceButton = WorkspaceButton("Source", help: "Show Source")
    private let revert = WorkspaceButton("Revert Change", help: "Revert the selected change in the draft")
    private let ask = WorkspaceButton("Ask…")
    private let summary = NSTextField(wrappingLabelWithString: "")
    private let state = NSTextField(wrappingLabelWithString: "")
    override var isFlipped: Bool { true }

    init(source: NSView?, path: String) {
        self.source = source
        self.path = path
        isShowingDiff = source == nil
        comparison = source == nil ? .loading : .notComparable
        super.init(frame: .zero)
        if let source { addSubview(source) }
        addSubview(diffSurface)
        diffSurface.addSubview(toolbar)
        [summary, previous, next, sourceButton, revert, ask].forEach { toolbar.addSubview($0) }
        diffSurface.addSubview(state)
        previous.run = { [weak self] in self?.onStepChange?(-1) }
        next.run = { [weak self] in self?.onStepChange?(1) }
        sourceButton.run = { [weak self] in self?.onShowSource?() }
        diffSurface.onUndo = { [weak self] in self?.onUndo?() }
        diffSurface.onRedo = { [weak self] in self?.onRedo?() }
        summary.lineBreakMode = .byWordWrapping
        summary.maximumNumberOfLines = 0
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
        self.path = path
        revertSelection = nil
        diff?.setPath(path)
    }

    func update(_ comparison: Comparison) {
        guard comparison != self.comparison else { return }
        self.comparison = comparison
        guard isShowingDiff else { return }
        switch comparison {
        case .notComparable:
            revertSelection = nil
            if source != nil { isShowingDiff = false; pendingHunk = nil }
        case .unavailable:
            revertSelection = nil
        case .ready(let value) where value.hunks.isEmpty:
            revertSelection = nil
        case .loading, .ready:
            break
        }
        present()
    }

    func showDiff(hunk: CodeChangeHunkID? = nil, focus: Bool = true) {
        guard source == nil || comparison != .notComparable else { return }
        isShowingDiff = true
        if let hunk { pendingHunk = hunk; revertSelection = nil }
        present()
        if focus {
            if let diff, !diff.isHidden { diff.focus() }
            else { window?.makeFirstResponder(diffSurface) }
        }
    }

    func showSource() {
        guard source != nil, isShowingDiff else { return }
        isShowingDiff = false
        pendingHunk = nil
        revertSelection = nil
        present()
    }

    func preserveSelectionAfterRevert(_ id: CodeChangeHunkID, revert: () -> Bool) -> Bool {
        revertSelection = shownComparison.flatMap { RevertSelection(in: $0, reverting: id) }
        let changed = revert()
        if !changed { revertSelection = nil }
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
            switch comparison {
            case .notComparable: showState("There is no Git comparison for this file.")
            case .loading: showState("Loading comparison…")
            case .unavailable(let message): showState(message.isEmpty ? "Comparison is unavailable." : message)
            case .ready(let value) where value.hunks.isEmpty: showState("No changes in this file.")
            case .ready(let value):
                let page: FileDiffTablePane
                if let diff { page = diff }
                else {
                    page = FileDiffTablePane(path: path)
                    page.onSelection = { [weak self] in self?.updateActions() }
                    page.actions = { [weak self] id in self?.rowActions(id) ?? [] }
                    page.onOpenLine = { [weak self] line in
                        guard let self, let open = onOpenSourceLine, source != nil else { return }
                        showSource()
                        open(line)
                    }
                    diff = page
                    diffSurface.addSubview(page, positioned: .below, relativeTo: toolbar)
                }
                showsRows = true
                page.show(value)
                page.isHidden = false
                if let pendingHunk { page.select(hunk: pendingHunk); self.pendingHunk = nil }
                if let revertSelection, revertSelection.comparisonID != value.id {
                    if let hunk = revertSelection.hunk(in: value) { page.select(hunk: hunk) }
                    self.revertSelection = nil
                }
                if responder === diffSurface { page.focus() }
            }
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
            button.isEnabled = count > 1
        }
        needsLayout = true
    }

    private func changeCount(_ count: Int) -> String { count == 1 ? "1 change" : "\(count) changes" }

    @objc private func applyLook() {
        summary.font = WorkspaceStyle.interfaceFont(-1, weight: .medium)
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
        return y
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
