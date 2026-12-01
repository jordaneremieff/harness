import AppKit

private let diffLineDisplayLimit = 4_096

func diffDisplayedText(_ line: CodeChangeLine) -> String {
    let text = line.text
    if line.range.length > diffLineDisplayLimit {
        let prefix = text.utf16.prefix(diffLineDisplayLimit)
        if let unit = prefix.last, (0xd800...0xdbff).contains(unit) { return String(decoding: prefix.dropLast(), as: UTF16.self) }
        return String(decoding: prefix, as: UTF16.self)
    }
    // CRLF is one Swift character; the diff ranges still count two UTF-16 code units.
    return text.utf8.last == 10 ? String(text.dropLast()) : text
}

struct FileDiffRowAction {
    let title: String
    let run: () -> Void
}

@MainActor
final class FileDiffTablePane: NSView, NSTableViewDataSource, NSTableViewDelegate {
    struct Position {
        fileprivate enum Viewport {
            case selection(offset: CGFloat?)
            case row(FileDiffRows.PositionAnchor, offset: CGFloat)
        }

        let comparisonID: UUID
        fileprivate let base: [CodeChangeLine]
        fileprivate let selection: FileDiffRows.PositionAnchor?
        fileprivate let viewport: Viewport
        fileprivate let x: CGFloat

        func matchesBase(of comparison: CodeChangeDiff) -> Bool {
            comparisonID == comparison.id || (base.count == comparison.oldLines.count &&
                base.elementsEqual(comparison.oldLines) { $0.text.utf8.elementsEqual($1.text.utf8) })
        }
    }

    private enum ScrollTarget {
        case reveal(Int)
        case offset(row: Int, y: CGFloat, x: CGFloat)
    }

    var onSelection: (() -> Void)?
    var onOpenLine: ((Int) -> Void)?
    var actions: ((CodeChangeHunkID) -> [FileDiffRowAction])?
    var onRowMenu: ((CodeChangeDiff, FileDiffRows.Line) -> NSMenu?)?
    var keepsSourceFocus = false { didSet { table.keepsSourceFocus = keepsSourceFocus } }
    var onEscape: (() -> Void)? { didSet { table.onEscape = onEscape } }
    var selectedChangeNumber: Int? { selectedLine?.hunk.map { $0 + 1 } }
    var selectedHunkID: CodeChangeHunkID? {
        guard let index = selectedLine?.hunk else { return nil }
        return rows?.comparison.hunks[index].id
    }

    private let table = FileDiffTable()
    private let scroll = NSScrollView()
    private let codeColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("diff.rows"))
    private let header = WorkspaceRegion(.content, line: .bottom)
    private let oldLabel = NSTextField(labelWithString: "Old")
    private let newLabel = NSTextField(labelWithString: "New")
    private let hoverBar = WorkspaceRegion(.panel)
    private let hoverButtons = [WorkspaceButton(""), WorkspaceButton("")]
    private var hoverPoint: NSPoint?
    private var hoverHunk: CodeChangeHunkID?
    private var rows: FileDiffRows?
    private var projectedHunk: CodeChangeHunkID?
    private var pendingScroll: ScrollTarget?
    private var oldSyntax: FileDiffSyntax?
    private var newSyntax: FileDiffSyntax?
    private var path: String
    private var numberWidth: CGFloat = 44
    private var neededWidth: CGFloat = 0
    private var widthUpdateScheduled = false
    private var selectedLine: FileDiffRows.Line? {
        guard case .line(let line) = rows?[table.selectedRow] else { return nil }
        return line
    }
    override var isFlipped: Bool { true }

    init(path: String) {
        self.path = path
        super.init(frame: .zero)
        codeColumn.minWidth = 0
        codeColumn.maxWidth = .greatestFiniteMagnitude
        table.addTableColumn(codeColumn)
        table.style = .plain
        table.columnAutoresizingStyle = .noColumnAutoresizing
        table.headerView = nil
        table.intercellSpacing = .zero
        table.selectionHighlightStyle = .regular
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.doubleAction = #selector(openClickedRow)
        table.setAccessibilityLabel("File differences")
        table.onReturn = { [weak self] in
            guard let self else { return }
            activate(row: table.selectedRow)
        }
        table.onHover = { [weak self] point in
            self?.hoverPoint = point
            self?.positionHoverActions()
        }
        table.onMenu = { [weak self] row in self?.menu(forRow: row) }
        scroll.borderType = .noBorder
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.documentView = table
        addSubview(scroll)
        addSubview(header)
        addSubview(hoverBar)
        hoverBar.isHidden = true
        hoverButtons.forEach { hoverBar.addSubview($0) }
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scroll.contentView)
        for label in [oldLabel, newLabel] {
            label.alignment = .right
            header.addSubview(label)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(applyLook), name: .workspaceStyleDidChange, object: nil)
        applyLook()
    }
    required init?(coder: NSCoder) { nil }

    func show(_ comparison: CodeChangeDiff, only hunk: CodeChangeHunkID? = nil, restoring position: Position? = nil) {
        let sameComparison = rows?.comparison.id == comparison.id
        guard !sameComparison || projectedHunk != hunk else { return }
        let restore = hunk == nil ? position.flatMap { $0.matchesBase(of: comparison) ? $0 : nil } : nil
        var next = FileDiffRows(comparison, only: hunk)
        var selected = hunk == nil ? next.firstRow(ofChange: 0) : nil
        pendingScroll = hunk == nil ? .offset(row: 0, y: 0, x: 0) : nil
        if let restore {
            next.revealContext(at: restore.selection)
            if case .row(let anchor, _) = restore.viewport { next.revealContext(at: anchor) }
            selected = restore.selection.flatMap { next.row(at: $0, preferChange: true) }
            switch restore.viewport {
            case .selection(let offset):
                if let selected {
                    pendingScroll = offset.map { .offset(row: selected, y: $0, x: restore.x) } ?? .reveal(selected)
                }
            case .row(let anchor, let offset):
                if let row = next.row(at: anchor) { pendingScroll = .offset(row: row, y: offset, x: restore.x) }
            }
        }
        hoverPoint = nil
        hideHoverActions()
        rows = next
        projectedHunk = hunk
        if !sameComparison {
            oldSyntax = nil
            newSyntax = nil
        }
        neededWidth = 0
        numberWidth = widthForNumbers()
        table.reloadData()
        if let selected { select(row: selected, scroll: false) }
        else { table.deselectAll(nil) }
        needsLayout = true
    }

    func position(afterReverting id: CodeChangeHunkID? = nil) -> Position? {
        guard projectedHunk == nil, let rows, rows.count > 0 else { return nil }
        let comparison = rows.comparison
        let clip = scroll.contentView
        var visible = clip.bounds
        if case .offset(let row, let y, let x) = pendingScroll { visible = bounds(at: row, y: y, x: x) }
        func offset(of row: Int) -> CGFloat? {
            guard (0..<rows.count).contains(row) else { return nil }
            let rect = table.convert(table.rect(ofRow: row), to: clip)
            guard rect.maxY > visible.minY, rect.minY < visible.maxY else { return nil }
            return rect.minY - visible.minY
        }

        let selected = table.selectedRow
        var selection = rows.anchor(at: selected)
        let viewport: Position.Viewport
        if let id {
            guard let index = comparison.index(of: id),
                  let reverted = rows.firstRow(ofChange: index) else { return nil }
            let neighbour = index + 1 < comparison.hunks.count ? index + 1 : index - 1
            guard let row = rows.firstRow(ofChange: neighbour) else { return nil }
            selection = rows.anchor(at: row)
            let reference = selectedHunkID == id ? selected : reverted
            viewport = .selection(offset: offset(of: reference))
        } else if let offset = offset(of: selected) {
            viewport = .selection(offset: offset)
        } else if case .reveal(let row) = pendingScroll, row == selected {
            viewport = .selection(offset: nil)
        } else {
            let top = table.convert(NSPoint(x: visible.midX, y: visible.minY), from: clip)
            let row = max(0, table.row(at: top))
            guard let anchor = rows.anchor(at: row) else { return nil }
            viewport = .row(anchor, offset: table.convert(table.rect(ofRow: row), to: clip).minY - visible.minY)
        }
        return Position(comparisonID: comparison.id, base: comparison.oldLines, selection: selection, viewport: viewport, x: visible.minX)
    }

    private var columnHeaderHeight: CGFloat { WorkspaceStyle.settings.interfaceSize + 9 }

    func preferredHeight(maximum: CGFloat, minimumRows: Int) -> CGFloat {
        let count = rows?.count ?? 0
        let minimum = columnHeaderHeight + table.rowHeight * CGFloat(min(count, minimumRows))
        let ideal = columnHeaderHeight + table.rowHeight * CGFloat(count) + 10
        return max(minimum, min(maximum, ideal))
    }

    func clear() {
        guard rows != nil else { return }
        hideHoverActions()
        rows = nil
        projectedHunk = nil
        pendingScroll = nil
        oldSyntax = nil
        newSyntax = nil
        table.reloadData()
    }

    func setPath(_ path: String) {
        self.path = path
        oldSyntax = nil
        newSyntax = nil
        if !isHidden { refreshVisible() }
    }

    func focus() { window?.makeFirstResponder(table) }

    func select(hunk: CodeChangeHunkID) {
        guard let rows, let index = rows.comparison.index(of: hunk),
              let row = rows.firstRow(ofChange: index) else { return }
        select(row: row, scroll: true)
    }

    private func select(row: Int, scroll: Bool) {
        table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        if scroll { pendingScroll = .reveal(row); needsLayout = true }
        onSelection?()
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows?.count ?? 0 }

    func tableViewSelectionDidChange(_ notification: Notification) {
        let activeRow = table.selectedRow
        let activeHunk = selectedLine?.hunk
        table.enumerateAvailableRowViews { _, row in
            guard let cell = self.table.view(atColumn: 0, row: row, makeIfNecessary: false) as? FileDiffCell,
                  let item = self.rows?[row] else { return }
            cell.showsCurrentBar = self.showsCurrentBar(for: item, row: row, activeRow: activeRow, activeHunk: activeHunk)
        }
        onSelection?()
    }

    private func showsCurrentBar(for item: FileDiffRows.Row, row: Int, activeRow: Int, activeHunk: Int?) -> Bool {
        if let activeHunk, case .line(let line) = item { return line.hunk == activeHunk }
        return row == activeRow
    }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? { FileDiffSelectionRow() }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard let item = rows?[row] else { return nil }
        let id = NSUserInterfaceItemIdentifier("diff.row")
        let view = tableView.makeView(withIdentifier: id, owner: self) as? FileDiffCell ?? FileDiffCell()
        view.identifier = id
        view.showsCurrentBar = showsCurrentBar(for: item, row: row, activeRow: table.selectedRow, activeHunk: selectedLine?.hunk)
        configure(view, item)
        return view
    }

    private func configure(_ view: FileDiffCell, _ item: FileDiffRows.Row) {
        let tokens: [SyntaxToken]
        switch item {
        case .omission: tokens = []
        case .line(let line): tokens = syntax(removed: line.kind == .removed)?.tokens(in: line.text.range) ?? []
        }
        view.configure(item, tokens: tokens, numberWidth: numberWidth)
        view.onExpand = { [weak self] id in self?.expand(id) }
        let width = view.neededWidth
        if width > neededWidth {
            neededWidth = width
            if !widthUpdateScheduled {
                widthUpdateScheduled = true
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    widthUpdateScheduled = false
                    if !isHidden { needsLayout = true }
                }
            }
        }
    }

    private func syntax(removed: Bool) -> FileDiffSyntax? {
        guard let model = rows?.comparison else { return nil }
        if let cached = removed ? oldSyntax : newSyntax { return cached }
        let syntax = FileDiffSyntax(path: path, lines: removed ? model.oldLines : model.newLines) { [weak self] in
            if let self, !isHidden, !isHiddenOrHasHiddenAncestor { refreshVisible() }
        }
        if removed { oldSyntax = syntax } else { newSyntax = syntax }
        return syntax
    }

    private func refreshVisible() {
        table.enumerateAvailableRowViews { _, row in
            guard let cell = self.table.view(atColumn: 0, row: row, makeIfNecessary: false) as? FileDiffCell,
                  let item = self.rows?[row] else { return }
            self.configure(cell, item)
        }
    }

    private func menu(forRow row: Int) -> NSMenu? {
        guard let rows, case .line(let line) = rows[row] else { return nil }
        return onRowMenu?(rows.comparison, line)?.editorContextMenu(in: table.window)
    }

    @objc private func scrolled() {
        positionColumnLabels()
        positionHoverActions()
    }

    private func positionColumnLabels() {
        let height = oldLabel.intrinsicContentSize.height
        let left = scroll.contentView.bounds.minX
        oldLabel.frame = NSRect(x: -left, y: floor((header.bounds.height - height) / 2), width: numberWidth - 8, height: height)
        newLabel.frame = oldLabel.frame.offsetBy(dx: numberWidth, dy: 0)
    }

    private func positionHoverActions() {
        guard !isHidden, let point = hoverPoint,
              scroll.frame.contains(convert(point, from: nil)), let rows,
              case .line(let line) = rows[table.row(at: table.convert(point, from: nil))], let hunk = line.hunk,
              let first = rows.firstRow(ofChange: hunk), first < table.numberOfRows else { hideHoverActions(); return }
        let row = table.convert(table.rect(ofRow: first), to: self)
        guard row.minY >= scroll.frame.minY, row.maxY <= scroll.frame.maxY else { hideHoverActions(); return }
        let id = rows.comparison.hunks[hunk].id
        if hoverHunk != id {
            let entries = actions?(id) ?? []
            guard !entries.isEmpty else { hideHoverActions(); return }
            hoverHunk = id
            for (index, button) in hoverButtons.enumerated() {
                if entries.indices.contains(index) {
                    let item = entries[index]
                    button.title = item.title
                    button.setAccessibilityLabel(item.title)
                    button.run = item.run
                    button.isHidden = false
                } else {
                    button.isHidden = true
                    button.run = nil
                }
            }
        }
        var width: CGFloat = 4
        for button in hoverButtons where !button.isHidden {
            let w = button.intrinsicContentSize.width + 12
            button.frame = NSRect(x: width, y: 0, width: w, height: row.height)
            width += w + 3
        }
        guard width + 8 <= bounds.width - 2 * numberWidth - 26 else { hideHoverActions(); return }
        hoverBar.frame = NSRect(x: bounds.width - width - 8, y: row.minY, width: width, height: row.height)
        hoverBar.isHidden = false
    }

    private func hideHoverActions() {
        hoverHunk = nil
        hoverBar.isHidden = true
    }

    @objc private func openClickedRow() { activate(row: table.clickedRow) }

    private func activate(row: Int) {
        switch rows?[row] {
        case .omission(let id, _): expand(id)
        case .line(let line): onOpenLine?(line.sourceLine)
        case nil: break
        }
    }

    private func expand(_ id: Int) {
        guard let inserted = rows?.expand(id) else { return }
        let selected = table.selectedRow
        let first = inserted.lowerBound - 1
        table.beginUpdates()
        table.insertRows(at: IndexSet(integersIn: inserted), withAnimation: [])
        table.reloadData(forRowIndexes: IndexSet(integer: first), columnIndexes: IndexSet(integer: 0))
        table.endUpdates()
        if selected >= 0 {
            select(row: selected > first ? selected + inserted.count : selected, scroll: false)
        }
        focus()
    }

    private func widthForNumbers() -> CGFloat {
        let last = max(rows?.comparison.oldLines.count ?? 0, rows?.comparison.newLines.count ?? 0)
        let font = FileDiffCell.numberFont
        return max(38, ceil(("\(last)" as NSString).size(withAttributes: [.font: font]).width) + 14)
    }

    @objc private func applyLook() {
        let font = WorkspaceStyle.settings.sourceFont
        table.rowHeight = max(21, ceil(font.ascender - font.descender + font.leading + WorkspaceStyle.settings.lineSpacing))
        table.backgroundColor = WorkspaceStyle.content
        scroll.backgroundColor = WorkspaceStyle.content
        for label in [oldLabel, newLabel] {
            label.font = WorkspaceStyle.interfaceFont(-3, weight: .medium)
            label.textColor = WorkspaceStyle.theme.secondaryText
        }
        numberWidth = widthForNumbers()
        neededWidth = 0
        if !isHidden, !isHiddenOrHasHiddenAncestor { refreshVisible() }
        needsLayout = true
    }

    override func viewDidHide() {
        super.viewDidHide()
        hoverPoint = nil
        hideHoverActions()
        // The syntax engine warms on the main thread; closing Diff must stop that work.
        oldSyntax = nil
        newSyntax = nil
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        refreshVisible()
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let top = min(bounds.height, columnHeaderHeight)
        header.frame = NSRect(x: 0, y: 0, width: bounds.width, height: top)
        scroll.frame = NSRect(x: 0, y: top, width: bounds.width, height: max(0, bounds.height - top))
        let width = max(scroll.contentSize.width, neededWidth)
        if codeColumn.width != width { codeColumn.width = width }
        if table.frame.width != width { table.setFrameSize(NSSize(width: width, height: table.frame.height)) }
        if scroll.contentSize.height > 0, let pendingScroll {
            self.pendingScroll = nil
            switch pendingScroll {
            case .reveal(let row): table.scrollRowToVisible(row)
            case .offset(let row, let y, let x) where row < table.numberOfRows:
                let clip = scroll.contentView
                clip.scroll(to: bounds(at: row, y: y, x: x).origin)
                scroll.reflectScrolledClipView(clip)
            case .offset: break
            }
        }
        positionColumnLabels()
        positionHoverActions()
    }

    private func bounds(at row: Int, y: CGFloat, x: CGFloat) -> NSRect {
        let clip = scroll.contentView
        let rect = table.convert(table.rect(ofRow: row), to: clip)
        return clip.constrainBoundsRect(NSRect(x: x, y: rect.minY - y, width: clip.bounds.width, height: clip.bounds.height))
    }
}

@MainActor
private final class FileDiffTable: NSTableView {
    var keepsSourceFocus = false
    override var acceptsFirstResponder: Bool { !keepsSourceFocus && super.acceptsFirstResponder }
    var onReturn: (() -> Void)?
    var onEscape: (() -> Void)?
    var onHover: ((NSPoint?) -> Void)?
    var onMenu: ((Int) -> NSMenu?)?
    private var hoverTracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTracking { removeTrackingArea(hoverTracking) }
        let tracking = NSTrackingArea(rect: .zero, options: [.activeAlways, .mouseEnteredAndExited, .mouseMoved, .inVisibleRect], owner: self)
        addTrackingArea(tracking)
        hoverTracking = tracking
    }

    override func mouseEntered(with event: NSEvent) { onHover?(event.locationInWindow) }
    override func mouseMoved(with event: NSEvent) { onHover?(event.locationInWindow) }
    override func mouseExited(with event: NSEvent) { onHover?(nil) }
    override func menu(for event: NSEvent) -> NSMenu? { onMenu?(row(at: convert(event.locationInWindow, from: nil))) }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53, let onEscape { onEscape() }
        else if event.keyCode == 36 || event.keyCode == 76 { onReturn?() }
        else { super.keyDown(with: event) }
    }
}

@MainActor
private final class FileDiffSelectionRow: NSTableRowView {
    // AppKit still owns keyboard and accessibility selection, but the cells paint the active change.
    override func drawSelection(in dirtyRect: NSRect) {}
}

@MainActor
private final class FileDiffSyntax {
    private let engine: SyntaxEngine
    private let storage: NSTextStorage?

    init(path: String, lines: [CodeChangeLine], onRepaint: @escaping () -> Void) {
        engine = SyntaxEngine(path: path)
        if engine.language.id == "plain" { storage = nil }
        else {
            // A lexer may read a whole line to determine the next line's state. Stop before
            // an oversized line rather than doing unbounded work or guessing that state.
            let prefix = lines.prefix { $0.range.length <= diffLineDisplayLimit }
            let source = NSTextStorage(string: prefix.lazy.map(\.text).joined())
            storage = source
            engine.attach(to: source)
            engine.onViewportSyntax = onRepaint
        }
    }

    func tokens(in range: NSRange) -> [SyntaxToken] {
        guard let storage, NSMaxRange(range) <= storage.length else { return [] }
        return engine.viewTokens(in: range) ?? []
    }
}

@MainActor
private final class FileDiffCell: NSTableCellView {
    static var numberFont: NSFont { .monospacedDigitSystemFont(ofSize: max(10, WorkspaceStyle.settings.fontSize - 2), weight: .regular) }
    private var expand: WorkspaceButton?
    private var item: FileDiffRows.Row?
    private var rich = NSAttributedString()
    private var numberWidth: CGFloat = 0
    private var textHeight: CGFloat = 0
    private var textX: CGFloat { 2 * numberWidth + 26 }
    private(set) var neededWidth: CGFloat = 0
    var showsCurrentBar = false { didSet { if showsCurrentBar != oldValue { needsDisplay = true } } }
    var onExpand: ((Int) -> Void)?
    override var isFlipped: Bool { true }

    func configure(_ item: FileDiffRows.Row, tokens: [SyntaxToken], numberWidth: CGFloat) {
        self.item = item
        self.numberWidth = numberWidth
        let theme = WorkspaceStyle.theme
        switch item {
        case .omission(let id, let count):
            let button: WorkspaceButton
            if let expand { button = expand }
            else {
                button = WorkspaceButton("Show unchanged lines", symbol: "arrow.up.and.down")
                addSubview(button)
                expand = button
            }
            button.title = "Show \(count) unchanged lines"
            button.setAccessibilityLabel(button.title)
            button.run = { [weak self] in self?.onExpand?(id) }
            button.isHidden = false
            neededWidth = 0
        case .line(let line):
            expand?.isHidden = true
            let text = diffDisplayedText(line.text)
            let settings = WorkspaceStyle.settings
            let font = settings.sourceFont
            let paragraph = NSMutableParagraphStyle()
            paragraph.defaultTabInterval = CGFloat(settings.tabSize) * (" " as NSString).size(withAttributes: [.font: font]).width
            paragraph.tabStops = []
            let styled = NSMutableAttributedString(string: text, attributes: [
                .font: font, .foregroundColor: theme.text, .paragraphStyle: paragraph,
                .ligature: settings.ligatures ? 1 : 0,
            ])
            let length = styled.length
            let local = NSRange(location: 0, length: length)
            for token in tokens {
                let clipped = NSIntersectionRange(token.range, line.text.range)
                guard clipped.length > 0, let colour = theme.syntax("\(token.role)") else { continue }
                let range = NSIntersectionRange(local, NSRange(location: clipped.location - line.text.range.location, length: clipped.length))
                if range.length > 0 { styled.addAttribute(.foregroundColor, value: colour, range: range) }
            }
            let mark = (line.kind == .removed ? theme.deleted : theme.added).withAlphaComponent(theme.isDark ? 0.34 : 0.30)
            for highlight in line.words {
                let range = NSIntersectionRange(local, highlight)
                if range.length > 0 { styled.addAttribute(.backgroundColor, value: mark, range: range) }
            }
            let annotation: String?
            if line.text.range.length > diffLineDisplayLimit { annotation = "  … Line display limit" }
            else if line.kind != .context, line.text.text.utf8.last != 10 { annotation = "  No final newline" }
            else { annotation = nil }
            if let annotation {
                styled.append(NSAttributedString(string: annotation, attributes: [
                    .font: WorkspaceStyle.interfaceFont(-2), .foregroundColor: theme.secondaryText,
                ]))
            }
            rich = styled
            let size = rich.size()
            neededWidth = ceil(textX + size.width + 18)
            textHeight = ceil(max(size.height, font.ascender - font.descender + font.leading))
        }
        needsDisplay = true
        needsLayout = true
    }

    override func accessibilityLabel() -> String? {
        switch item {
        case .omission(_, let count): "\(count) unchanged lines"
        case .line(let line):
            [line.oldLine.map { "Old line \($0 + 1)" }, line.newLine.map { "New line \($0 + 1)" }, diffDisplayedText(line.text),
             line.text.range.length > diffLineDisplayLimit ? "Line display limit" : nil]
                .compactMap { $0 }.joined(separator: ": ")
        case nil: nil
        }
    }

    override func layout() {
        super.layout()
        if let expand, !expand.isHidden {
            expand.frame = NSRect(x: 8, y: 0, width: max(0, min(expand.intrinsicContentSize.width + 16, bounds.width - 16)), height: bounds.height)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let theme = WorkspaceStyle.theme
        switch item {
        case .omission:
            theme.hover.setFill()
            dirtyRect.fill(using: .sourceOver)
        case .line(let line):
            let colour: NSColor?
            let sign: String
            switch line.kind {
            case .context: colour = nil; sign = ""
            case .removed: colour = theme.deleted; sign = "−"
            case .added: colour = theme.added; sign = "+"
            }
            if let colour {
                colour.withAlphaComponent(0.13).setFill()
                dirtyRect.fill(using: .sourceOver)
            }
            WorkspaceStyle.line.setFill()
            for x in [numberWidth, 2 * numberWidth] { NSRect(x: x, y: 0, width: 1, height: bounds.height).fill() }
            if let old = line.oldLine { drawNumber(old, rightAt: numberWidth - 8) }
            if let new = line.newLine { drawNumber(new, rightAt: 2 * numberWidth - 8) }
            if let colour {
                let font = Self.numberFont
                let signHeight = (sign as NSString).size(withAttributes: [.font: font]).height
                (sign as NSString).draw(at: NSPoint(x: 2 * numberWidth + 8, y: floor((bounds.height - signHeight) / 2)),
                                       withAttributes: [.font: font, .foregroundColor: colour])
            }
            rich.draw(at: NSPoint(x: textX, y: floor((bounds.height - textHeight) / 2)))
        case nil: break
        }
        if showsCurrentBar {
            theme.accent.setFill()
            NSRect(x: 0, y: 0, width: 3, height: bounds.height).fill()
        }
    }

    private func drawNumber(_ line: Int, rightAt x: CGFloat) {
        let number = "\(line + 1)" as NSString
        let attributes: [NSAttributedString.Key: Any] = [.font: Self.numberFont, .foregroundColor: WorkspaceStyle.theme.secondaryText]
        let size = number.size(withAttributes: attributes)
        number.draw(at: NSPoint(x: x - size.width, y: floor((bounds.height - size.height) / 2)), withAttributes: attributes)
    }
}
