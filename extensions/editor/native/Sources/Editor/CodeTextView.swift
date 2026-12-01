import AppKit

@MainActor
final class CodeScrollView: NSScrollView {
    let gutter = CodeGutterView()
    let minimap = CodeMinimapView()
    let caretOverlay = CodeCaretOverlay()
    private var marginViewport: NSRect?
    private let popups = SourcePopupLayer()
    private let changeNotice = ChangeNoticeView()
    private var request: RequestCardView?
    private weak var requestAnchor: TrackedDraftRange?
    private var docked = false
    private var dockHeight: CGFloat = 0
    var requestHeight: CGFloat = 240
    var onChangePeekViewport: (() -> Void)?
    private var changePeekBottom: CGFloat?
    private var heightBeforeChangePeek: CGFloat?
    private weak var accessibleChangePeek: SourceChangePeek?

    // The text area's accessibility child list omits the overlay, even though direct hits find it.
    override func accessibilityChildren() -> [Any]? {
        let children = super.accessibilityChildren()
        guard let peek = accessibleChangePeek, !peek.isHiddenOrHasHiddenAncestor else { return children }
        let native = children ?? []
        if native.contains(where: { ($0 as AnyObject) === peek }) { return native }
        return native + [peek]
    }

    func exposeChangePeek(_ peek: SourceChangePeek?) {
        guard accessibleChangePeek !== peek else { return }
        accessibleChangePeek?.setAccessibilityParent(nil)
        accessibleChangePeek = peek
        peek?.setAccessibilityParent(self)
        NSAccessibility.post(element: self, notification: .layoutChanged)
    }

    func setChangePeekBottom(_ bottom: CGFloat?) {
        guard bottom != changePeekBottom, let text = documentView as? CodeTextView else { return }
        let previous = changePeekBottom
        changePeekBottom = bottom
        let viewport = contentView.bounds.size
        let documentHeight = text.frame.height
        if let bottom, bottom > documentHeight { heightBeforeChangePeek = heightBeforeChangePeek ?? documentHeight }
        text.minSize = NSSize(width: viewport.width, height: max(viewport.height, bottom ?? 0))
        if let bottom, bottom > text.frame.height {
            text.setFrameSize(NSSize(width: text.frame.width, height: bottom))
        } else if bottom == nil, let original = heightBeforeChangePeek {
            heightBeforeChangePeek = nil
            if text.frame.height <= max(viewport.height, previous ?? 0) {
                text.setFrameSize(NSSize(width: text.frame.width, height: max(original, viewport.height)))
            }
        }
    }

    func bindSourceMargins(to text: CodeTextView) {
        gutter.editor = text
        minimap.editor = text
        gutter.clipsToBounds = true
        minimap.clipsToBounds = true
        caretOverlay.observe(text)
        addSubview(caretOverlay, positioned: .above, relativeTo: contentView)
        addSubview(gutter)
        addSubview(minimap)
        text.caretOverlay = caretOverlay
        text.activeLineChanged = { [weak self] old, next in
            self?.gutter.invalidateActiveLine(from: old, to: next)
        }
        addSubview(popups, positioned: .above, relativeTo: minimap)
        popups.addSubview(changeNotice)
        changeNotice.isHidden = true
        minimap.onScroll = { [weak self, weak text] line in
            guard let self, let text else { return }
            let location = text.visibleOffset(text.lineRange(line).location)
            guard let caret = text.caretRect(at: location) else { return }
            var point = contentView.bounds.origin
            point.y = max(0, caret.minY - contentView.bounds.height / 2)
            contentView.scroll(to: point)
            reflectScrolledClipView(contentView)
        }
        text.adornmentChanged = { [weak self] in
            self?.gutter.needsDisplay = true
            self?.minimap.needsDisplay = true
        }
        tile()
    }

    override func tile() {
        super.tile()
        guard let text = gutter.editor else { return }
        var frame = contentView.frame
        if docked {
            let height = min(dockHeight, max(0, frame.height - 50))
            if !isFlipped { frame.origin.y += height }
            frame.size.height -= height
        }
        let settings = text.sourceSettings
        let digits = String(text.lineCount).count
        let baseGutter: CGFloat = settings.lineNumbers || settings.foldButtons || settings.gitGutter
            ? (settings.gitGutter ? 13 : 4) + (settings.lineNumbers ? CGFloat(max(2, digits)) * 8 + 5 : 0) + (settings.foldButtons ? 14 : 3) : 0
        let gutterWidth = max(14, baseGutter)
        let mapWidth: CGFloat = settings.minimap && frame.width - gutterWidth >= 680 ? min(120, max(85, floor(frame.width * 0.10))) : 0
        var viewport = frame
        viewport.origin.x += gutterWidth
        viewport.size.width = max(1, viewport.width - gutterWidth - mapWidth)
        if contentView.frame != viewport { contentView.frame = viewport }
        gutter.isHidden = gutterWidth == 0
        gutter.frame = NSRect(x: frame.minX, y: frame.minY, width: gutterWidth, height: frame.height)
        minimap.isHidden = mapWidth == 0
        minimap.frame = NSRect(x: viewport.maxX, y: frame.minY, width: mapWidth, height: frame.height)
        text.updateWrapWidth(viewport.width)
        caretOverlay.frame = viewport
        caretOverlay.synchronize(restart: false)
    }

    func setChanges(_ changes: [Int: CodeChangeKind]) {
        gutter.changes = changes
        let stride = max(1, (gutter.editor?.lineCount ?? 1) / 600)
        minimap.changes = Dictionary(changes.sorted { $0.key < $1.key }.map { ($0.key / stride * stride, $0.value) },
            uniquingKeysWith: { first, later in first == .modified ? later : first })
        gutter.needsDisplay = true
        minimap.needsDisplay = true
    }

    override func reflectScrolledClipView(_ clip: NSClipView) {
        super.reflectScrolledClipView(clip)
        guard clip === contentView, marginViewport != clip.bounds else { return }
        marginViewport = clip.bounds
        gutter.needsDisplay = true
        minimap.needsDisplay = true
        caretOverlay.synchronize(restart: false)
        if request != nil || !changeNotice.isHidden { needsLayout = true }
        onChangePeekViewport?()
    }

    override func layout() {
        super.layout()
        guard let text = documentView as? CodeTextView else { return }
        let viewport = contentView.bounds.size
        let minimum = NSSize(width: viewport.width, height: max(viewport.height, changePeekBottom ?? 0))
        if text.minSize != minimum { text.minSize = minimum }
        let frame = text.frame.size
        let size = NSSize(width: max(frame.width, minimum.width), height: max(frame.height, minimum.height))
        if size != frame { text.setFrameSize(size) }
        text.updateWrapWidth(viewport.width)
        layoutCollaborationOverlays(text)
        onChangePeekViewport?()
    }

    func showRequest(_ view: RequestCardView?, anchor: TrackedDraftRange?) {
        request?.removeFromSuperview()
        request = view
        requestAnchor = anchor
        gutter.editor?.requestMark = anchor
        docked = false
        if let view { popups.addSubview(view) }
        tile()
        needsLayout = true
        layoutSubtreeIfNeeded()
    }

    func updateChangeNotice(_ editor: CodeEditor) {
        changeNotice.update(editor)
        needsLayout = true
    }

    func showLatestChange(_ editor: CodeEditor) {
        guard !editor.reviews.isEmpty else { return }
        if changeNotice.isHidden { updateChangeNotice(editor) }
        layoutSubtreeIfNeeded()
        changeNotice.showLatest(in: editor)
    }

    func repositionCollaboration() {
        if request != nil || !changeNotice.isHidden { needsLayout = true }
    }

    private func layoutCollaborationOverlays(_ text: CodeTextView) {
        guard request != nil || !changeNotice.isHidden else { return }
        popups.frame = bounds
        var viewport = popups.convert(contentView.frame, from: self).intersection(popups.bounds)
        let noticeHeight: CGFloat = changeNotice.isHidden ? 0 : 36
        if let request, let requestAnchor {
            let preferred = NSSize(width: 335, height: requestHeight)
            var cardArea = viewport
            cardArea.size.height = max(0, cardArea.height - noticeHeight)
            if !docked, let frame = text.placeRequestCard(in: cardArea, panel: popups, anchor: requestAnchor.range, preferred: preferred) {
                request.frame = frame
            } else {
                if !docked {
                    docked = true
                    dockHeight = min(requestHeight + 12, max(120, popups.bounds.height * 0.51))
                    tile()
                    viewport = popups.convert(contentView.frame, from: self).intersection(popups.bounds)
                }
                let width = max(1, min(preferred.width, viewport.width - 12))
                request.frame = NSRect(x: viewport.maxX - width - 6, y: viewport.maxY + 5, width: width,
                                       height: max(1, min(preferred.height, popups.bounds.maxY - viewport.maxY - 10)))
            }
        }
        if !changeNotice.isHidden {
            let width = min(330, max(0, viewport.width - 12))
            changeNotice.frame = width >= 135 && viewport.height >= 36
                ? NSRect(x: viewport.maxX - width - 6, y: viewport.maxY - 36, width: width, height: 30) : .zero
            changeNotice.layoutComparison(in: viewport)
        }
    }
}

@MainActor
private final class SourcePopupLayer: NSView {
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }
}

@MainActor
final class CodeClipView: NSClipView {
    override func menu(for event: NSEvent) -> NSMenu? {
        (documentView as? CodeTextView)?.menu(for: event) ?? super.menu(for: event)
    }

    override var documentRect: NSRect {
        var rect = super.documentRect
        if let source = documentView as? CodeTextView, source.sourceSettings.scrollPastEnd {
            rect.size.height += bounds.height / 2
        }
        return rect
    }
}

@MainActor
final class CodeTextView: NSTextView, @preconcurrency NSLayoutManagerDelegate, @preconcurrency NSTextStorageDelegate {
    var clipboard = EditorClipboard()
    var onSourceMenu: ((SourceMenuLocation) -> NSMenu?)?
    var onFind: (() -> Void)?
    var onCoordinateEdit: ((DraftCoordinateEdit) -> Void)?
    var onCompositionEnd: (() -> Void)?
    var batchingCoordinates = false
    var preserveEditedFolds = false
    var threadMarks: [(id: String, span: TrackedDraftRange)] = [] {
        didSet { invalidateCollaborationRows(from: oldValue.map(\.span.range), to: threadMarks.map(\.span.range)) }
    }
    var reviewMarks: [TrackedDraftRange] = [] {
        didSet { invalidateCollaborationRows(from: oldValue.map(\.range), to: reviewMarks.map(\.range)) }
    }
    var requestMark: TrackedDraftRange? {
        didSet { invalidateCollaborationRows(from: [oldValue?.range].compactMap { $0 }, to: [requestMark?.range].compactMap { $0 }) }
    }
    var revealMark: TrackedDraftRange? {
        didSet { invalidateCollaborationRows(from: [oldValue?.range].compactMap { $0 }, to: [revealMark?.range].compactMap { $0 }) }
    }
    var openThread: ((String) -> Void)?
    let syntax = CodeSyntax()
    var sourceSettings = EditorSettings()
    var sourceTheme = WorkspaceStyle.theme
    var multiSelection: [TextSelection]?
    var directedSelection: TextSelection?
    var settingSelections = false
    var occurrenceWord: String?
    var selectionChanged: (() -> Void)?
    var adornmentChanged: (() -> Void)?
    var activeLineChanged: ((Int, Int) -> Void)?
    weak var caretOverlay: CodeCaretOverlay?
    var cachedSelectionPaint: CodeSelectionPaint?
    let selectionCharacters = SelectionCharacterCount()
    var lineIndex: TextLineIndex?
    var folds: [TextFold] = []
    var foundRanges: [NSRange] = []
    var foundCurrent: NSRange?
    var mapFindLines: [Int] = []
    var indentation = (spaces: true, width: 4) {
        didSet { if oldValue.width != indentation.width { columnCheckpoint = nil } }
    }
    var layoutSpacing: CGFloat = 0
    var spaceWidth: CGFloat = 8
    var columnCheckpoint: (lineStart: Int, offset: Int, column: Int)?
    private var drag: (anchor: Int, previous: [TextSelection], column: Bool)?
    private var inputUndo: UndoManager?

    func attachSource() {
        lineIndex = TextLineIndex(source)
        textStorage?.delegate = self
        layoutManager?.delegate = self
        if let storage = textStorage { syntax.engine.attach(to: storage) }
        syntax.engine.onViewportSyntax = { [weak self] in self?.invalidateSyntax() }
    }

    override func draw(_ dirtyRect: NSRect) {
        prepareVisibleText()
        super.draw(dirtyRect)
        drawSourceForeground(dirtyRect)
    }

    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        drawSourceBackground(rect)
    }

    override var shouldDrawInsertionPoint: Bool { false }

    override func becomeFirstResponder() -> Bool {
        let result = super.becomeFirstResponder()
        if result {
            DispatchQueue.main.async { [weak self] in self?.caretOverlay?.synchronize(restart: true) }
            if multiSelection != nil { setNeedsDisplay(visibleRect) }
        }
        return result
    }

    override func resignFirstResponder() -> Bool {
        let result = super.resignFirstResponder()
        if result {
            DispatchQueue.main.async { [weak self] in self?.caretOverlay?.synchronize(restart: false) }
            if multiSelection != nil { setNeedsDisplay(visibleRect) }
        }
        return result
    }

    func invalidateAdornment() {
        cachedSelectionPaint = nil
        setNeedsDisplay(visibleRect)
        adornmentChanged?()
        caretOverlay?.synchronize(restart: true)
    }

    override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting: Bool) {
        let previous = selectionPaint()
        if !settingSelections {
            multiSelection = nil
            directedSelection = nil
            occurrenceWord = nil
        }
        let clamped = folds.isEmpty ? ranges : ranges.map { value in
            let range = value.rangeValue
            let first = visibleOffset(range.location, forward: affinity == .downstream)
            let end = visibleOffset(NSMaxRange(range), forward: affinity == .downstream)
            return NSValue(range: NSRange(location: min(first, end), length: abs(end - first)))
        }
        super.setSelectedRanges(clamped, affinity: affinity, stillSelecting: stillSelecting)
        updateSelectionPaint(from: previous)
        caretOverlay?.synchronize(restart: true)
        if stillSelecting && !settingSelections { selectionChanged?() }
    }

    func updateWrapWidth(_ viewport: CGFloat) {
        guard let container = textContainer, container.widthTracksTextView else { return }
        let inset = 2 * textContainerInset.width
        let available = max(1, viewport - inset)
        let preferred = sourceSettings.wrapColumn > 0 ? CGFloat(sourceSettings.wrapColumn) * spaceWidth + 2 * container.lineFragmentPadding : available
        let width = min(available, preferred)
        if container.containerSize.width != width {
            container.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
        }
    }

    func setSyntax(for doc: String) {
        syntax.setFile(doc)
        invalidateSyntax()
    }

    func invalidateSyntax() {
        syntax.invalidate()
        cachedSelectionPaint = nil
        needsDisplay = true
    }

    func prepareVisibleText() {
        guard let manager = layoutManager, let container = textContainer, let storage = textStorage else { return }
        let origin = textContainerOrigin
        let rect = visibleRect.offsetBy(dx: -origin.x, dy: -origin.y)
        syntax.highlight(rect: rect, in: container, layout: manager, source: storage.mutableString, visibleParts: visibleParts)
    }

    // Each primitive input edit owns its group; editor commands and external batches own theirs.
    // A run-loop group would combine local input and a service update delivered in the same turn.
    private func beginInputUndo() -> Bool {
        guard allowsUndo, let manager = undoManager, !manager.groupsByEvent, manager.groupingLevel == 0,
              !manager.isUndoing, !manager.isRedoing else { return false }
        manager.beginUndoGrouping()
        inputUndo = manager
        return true
    }

    func finishInputUndo() {
        guard let manager = inputUndo else { return }
        inputUndo = nil
        manager.endUndoGrouping()
    }

    override func shouldChangeText(in affectedCharRange: NSRange, replacementString: String?) -> Bool {
        let opened = beginInputUndo()
        let allowed = super.shouldChangeText(in: affectedCharRange, replacementString: replacementString)
        if opened && !allowed { finishInputUndo() }
        return allowed
    }

    override func shouldChangeText(inRanges affectedRanges: [NSValue], replacementStrings: [String]?) -> Bool {
        let opened = beginInputUndo()
        let allowed = super.shouldChangeText(inRanges: affectedRanges, replacementStrings: replacementStrings)
        if opened && !allowed { finishInputUndo() }
        return allowed
    }

    override func didChangeText() {
        super.didChangeText()
        finishInputUndo()
    }

    override func unmarkText() {
        super.unmarkText()
        onCompositionEnd?()
    }

    override func insertText(_ insertString: Any, replacementRange: NSRange) {
        guard let value = (insertString as? String) ?? (insertString as? NSAttributedString)?.string else {
            super.insertText(insertString, replacementRange: replacementRange)
            return
        }
        let text = Self.unixNewlines(value)
        if replacementRange.location == NSNotFound, !hasMarkedText() {
            if multiSelection != nil || isSmartInput(text) {
                let edits = sourceSelections.map { typingEdit(text, replacing: $0) }
                if edit(edits) { return }
            }
        } else { clearExtraSelections() }
        super.insertText(text, replacementRange: replacementRange)
    }

    override func paste(_ sender: Any?) { paste(from: clipboard.pasteboard, reindent: false) }

    func paste(from board: NSPasteboard, reindent: Bool, ranges: [NSRange]? = nil, preserveSelection: Bool = false) {
        guard let value = board.string(forType: .string) else { return }
        let text = Self.unixNewlines(value)
        let selections = ranges ?? sourceSelections
        var parts = text.components(separatedBy: "\n")
        if parts.count == selections.count + 1, parts.last == "" { parts.removeLast() }
        let distribute = selections.count > 1 && parts.count == selections.count
        _ = edit(selections.enumerated().map { index, range in
            let part = distribute ? parts[index] : text
            let insertion = reindent ? indentedPaste(part, at: range.location) : part
            return preserveSelection ? TextEdit(range: range, replacement: insertion) : .caret(range, insertion)
        })
    }

    override func copy(_ sender: Any?) { copy(cut: false) }
    override func cut(_ sender: Any?) { copy(cut: true) }

    func copy(cut: Bool, ranges: [NSRange]? = nil,
              preserveSelection: Bool = false, forceLines: Bool = false) {
        let ranges = ranges ?? sourceSelections
        let wholeLine = forceLines || ranges.allSatisfy { $0.length == 0 }
        guard forceLines || !wholeLine || sourceSettings.copyLineWithEmptySelection else { return }
        let targets = wholeLine ? Array(Set(ranges.map { line(at: $0.location) })).sorted().map { lineRange($0) } : ranges
        let values = targets.map { range -> String in
            let text = source.substring(with: range)
            return wholeLine && !text.hasSuffix("\n") ? text + "\n" : text
        }
        let notice = wholeLine && targets.count == 1 ? "Line copied." : "Text copied."
        guard clipboard.write(values.joined(separator: wholeLine ? "" : "\n"), notice: cut ? nil : notice) else { return }
        if cut { _ = edit(targets.map { preserveSelection ? TextEdit(range: $0, replacement: "") : .caret($0, "") }) }
    }

    override func doCommand(by selector: Selector) {
        switch NSStringFromSelector(selector) {
        case "cancelOperation:":
            if multiSelection != nil { clearExtraSelections(); return }
        case "deleteBackward:", "deleteForward:":
            let back = NSStringFromSelector(selector) == "deleteBackward:"
            if multiSelection != nil || (back && sourceSettings.autoClosePairs && selectedRange().length == 0 && pairedText(at: selectedRange().location) != nil) {
                remove(back); return
            }
        case "insertNewline:":
            if multiSelection != nil || sourceSettings.autoIndent {
                if edit(sourceSelections.map { newlineEdit(at: $0) }) { return }
            }
        case "insertTab:":
            if sourceSelections.contains(where: { $0.length > 0 }) { run(.indent); return }
            if edit(sourceSelections.map { tabEdit(at: $0) }) { return }
        case "insertBacktab:":
            run(.outdent); return
        case "moveLeft:", "moveRight:", "moveUp:", "moveDown:",
             "moveLeftAndModifySelection:", "moveRightAndModifySelection:", "moveUpAndModifySelection:", "moveDownAndModifySelection:":
            if multiSelection != nil || !folds.isEmpty {
                let command = NSStringFromSelector(selector)
                moveSelections(horizontal: command.contains("Left") ? -1 : command.contains("Right") ? 1 : 0,
                               vertical: command.contains("Up") ? -1 : command.contains("Down") ? 1 : 0,
                               extend: command.contains("Modify"))
                return
            }
        default: break
        }
        super.doCommand(by: selector)
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
           let thread = threadMarker(at: convert(event.locationInWindow, from: nil)) {
            openThread?(thread)
            return
        }
        let flags = event.modifierFlags.intersection([.command, .option, .shift, .control])
        if flags == .control, let menu = menu(for: event) {
            NSMenu.popUpContextMenu(menu, with: event, for: self)
        } else if flags == .command || flags == .option {
            window?.makeFirstResponder(self)
            let offset = offset(at: convert(event.locationInWindow, from: nil))
            drag = (offset, flags == .command ? selections : [], flags == .option)
            updateSelectionDrag(with: event)
        } else {
            clearExtraSelections()
            super.mouseDown(with: event)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        if drag != nil { _ = autoscroll(with: event); updateSelectionDrag(with: event) }
        else { super.mouseDragged(with: event) }
    }

    override func mouseUp(with event: NSEvent) {
        if drag != nil { updateSelectionDrag(with: event); drag = nil }
        else { super.mouseUp(with: event) }
    }

    private func updateSelectionDrag(with event: NSEvent) {
        guard let drag else { return }
        let end = offset(at: convert(event.locationInWindow, from: nil))
        if drag.column {
            let first = line(at: drag.anchor), last = line(at: end)
            let left = displayColumn(at: drag.anchor), right = displayColumn(at: end)
            let lines = first <= last ? Array(first...last) : Array((last...first).reversed())
            setSelections(lines.filter { !isHidden(line: $0) }.map { row in
                TextSelection(anchor: offset(on: row, column: left), head: offset(on: row, column: right))
            })
        } else {
            setSelections(drag.previous + [TextSelection(anchor: drag.anchor, head: end)])
        }
    }

    override func performTextFinderAction(_ sender: Any?) {
        if let onFind, (sender as? NSMenuItem)?.tag == NSTextFinder.Action.showFindInterface.rawValue { onFind() }
        else { super.performTextFinderAction(sender) }
    }

    override func rightMouseDown(with event: NSEvent) {
        if let menu = menu(for: event) { NSMenu.popUpContextMenu(menu, with: event, for: self) }
        else { super.rightMouseDown(with: event) }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard let onSourceMenu else { return nil }
        let location = menuLocation(at: convert(event.locationInWindow, from: nil))
        let menu = onSourceMenu(location)
        let flags = event.modifierFlags.intersection([.command, .option, .shift, .control])
        let pointerClick = event.type == .rightMouseDown || (event.type == .leftMouseDown && flags == .control)
        if menu != nil, pointerClick, location.selection.isEmpty {
            let caret = TextSelection(anchor: location.insertion, head: location.insertion)
            if selections != [caret] { setSelections([caret]) }
        }
        return menu
    }

    func menuLocation(at point: NSPoint) -> SourceMenuLocation {
        let row = sourceRow(at: point.y)
        let glyph = row == nil ? nil : grapheme(at: point)
        let line = glyph.map { self.line(at: $0.location) } ?? row?.line ?? lineBelowSource(at: point.y)
        let matching = glyph.flatMap { glyph in
            selections.reversed().first { NSLocationInRange(glyph.location, $0.range) }?.range
        }
        let selection = matching == nil ? [] : sourceSelections
        let insertion: Int
        if let row {
            let content = contents(of: row.line)
            let fragment = NSIntersectionRange(row.chars, content)
            insertion = fragment.length > 0
                ? min(NSMaxRange(fragment), max(fragment.location, offset(at: point))) : content.location
        } else { insertion = source.length }
        return SourceMenuLocation(area: .text, line: line, insertion: insertion, selection: selection,
                                  anchor: matching.map { source.rangeOfComposedCharacterSequences(for: $0) } ??
                                      glyph ?? line.flatMap(engagementRange(on:)))
    }

    func menuLocation(in area: SourceMenuLocation.Area, line: Int?) -> SourceMenuLocation {
        SourceMenuLocation(area: area, line: line, insertion: line.map { contents(of: $0).location } ?? source.length,
                           selection: [], anchor: line.flatMap(engagementRange(on:)))
    }

    func sourceRow(at y: CGFloat) -> (line: Int, rect: NSRect, chars: NSRange)? {
        let strip = NSRect(x: 0, y: y, width: max(1, visibleRect.maxX), height: 1)
        if let row = visibleRows(in: strip).first(where: { y >= $0.rect.minY && y < $0.rect.maxY }) { return row }
        if source.length == 0, let caret = caretRect(at: 0), y >= caret.minY && y < caret.maxY {
            return (0, caret, NSRange(location: 0, length: 0))
        }
        return nil
    }

    private func lineBelowSource(at y: CGFloat) -> Int? {
        let visible = visibleRect
        guard y > textContainerOrigin.y else { return nil }
        let rows = visibleRows(in: NSRect(x: 0, y: visible.minY, width: max(1, visible.maxX), height: visible.height))
        let last = line(at: visibleOffset(source.length))
        guard let row = rows.last, row.line == last, y >= row.rect.maxY else { return nil }
        return last
    }

    private func engagementRange(on line: Int) -> NSRange? {
        let content = contents(of: line)
        let range = content.length > 0 ? content : lineRange(line)
        return range.length > 0 ? range : nil
    }

    private func grapheme(at point: NSPoint) -> NSRange? {
        guard let layout = layoutManager, let container = textContainer, let source = textStorage?.mutableString,
              source.length > 0 else { return nil }
        let origin = textContainerOrigin
        let hit = NSPoint(x: point.x - origin.x, y: point.y - origin.y)
        let probe = NSRect(x: hit.x, y: hit.y, width: 1, height: 1)
        let glyphs = layout.glyphRange(forBoundingRect: probe, in: container)
        guard glyphs.length > 0 else { return nil }
        let glyph = layout.glyphIndex(for: hit, in: container)
        guard NSLocationInRange(glyph, glyphs) else { return nil }
        let glyphRect = layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
        guard glyphRect.contains(hit) else { return nil }
        let offset = layout.characterIndexForGlyph(at: glyph)
        guard offset < source.length, source.character(at: offset) != 10 else { return nil }
        return source.rangeOfComposedCharacterSequence(at: offset)
    }

    static func unixNewlines(_ text: String) -> String {
        guard text.utf8.contains(13) else { return text }
        return text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    }
}
