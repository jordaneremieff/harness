import AppKit
import Testing
@testable import Editor

@MainActor
private final class ContextMenuWindow: NSWindow {
    private(set) var wasMadeKey = false
    override var isKeyWindow: Bool { wasMadeKey }
    override func makeKey() { wasMadeKey = true }
}

@MainActor
@Suite(.serialized)
struct FileDiffStageTests {
    @Test func aChangedRowKeepsBothLineSystemsAndMapsBackToSource() throws {
        let old = "let same = 0\nlet first = 2\nlet second = 3\nlet tail = 4\n"
        let new = "let same = 0\nlet first = 20\nlet second = 30\nlet tail = 4\n"
        let value = try #require(CodeChangeDiff.compare(base: old, current: new))
        let rows = FileDiffRows(value)
        #expect(rows.count == 6)
        #expect(rows.firstRow(ofChange: 0) == 1)
        guard case .line(let removed) = rows[2], case .line(let added) = rows[4], case .line(let after) = rows[5] else {
            Issue.record("Expected removed rows before added rows, with context at the end.")
            return
        }
        #expect(removed.kind == .removed)
        #expect(removed.oldLine == 2 && removed.newLine == nil && removed.sourceLine == 2 && removed.hunk == 0)
        #expect(!removed.words.isEmpty)
        #expect(added.kind == .added)
        #expect(added.oldLine == nil && added.newLine == 2 && added.sourceLine == 2 && added.hunk == 0)
        #expect(!added.words.isEmpty)
        #expect(after.oldLine == 3 && after.newLine == 3 && after.hunk == nil)
    }

    @Test func expandingAnOmissionMapsTheRemainingRowsAndDoesNotChangeTheComparison() throws {
        let old = (0..<5_000).map { "let n\($0) = \($0)\n" }.joined()
        let new = old.replacingOccurrences(of: "let n100 = 100\n", with: "let n100 = 700\n")
            .replacingOccurrences(of: "let n2100 = 2100\n", with: "let n2100 = 700\n")
        let value = try #require(CodeChangeDiff.compare(base: old, current: new))
        var rows = FileDiffRows(value)
        let initial = rows.count
        #expect(initial < 20)
        guard case .omission(let id, let count) = rows[0] else {
            Issue.record("Expected an expandable run before the first change.")
            return
        }
        #expect(count == 97)
        #expect(rows.expand(id) == 1..<97)
        #expect(rows.expand(id) == nil)
        #expect(rows.count == initial + 96)
        #expect(rows.firstRow(ofChange: 0) == 100)
        guard case .line(let line) = rows[42] else { Issue.record("Expected an expanded line."); return }
        #expect(line.oldLine == 42 && line.newLine == 42 && line.hunk == nil)
        #expect(rows.comparison.id == value.id)
    }

    @Test func emptyAndDeletedFilesHaveNoManufacturedSourceRow() throws {
        let empty = try #require(CodeChangeDiff.compare(base: "", current: ""))
        #expect(FileDiffRows(empty).count == 0)
        let deleted = try #require(CodeChangeDiff.compare(base: "a\nb\n", current: ""))
        let rows = FileDiffRows(deleted)
        #expect(rows.count == 2)
        guard case .line(let last) = rows[1] else { Issue.record("Expected the last deleted line."); return }
        #expect(last.kind == .removed && last.oldLine == 1 && last.newLine == nil)
        #expect(last.sourceLine == 0)
        #expect(rows[2] == nil)
    }

    @Test func deletedFilePaintsOnlyViewportRowsAndHasNoSourceOrWriteControls() throws {
        _ = NSApplication.shared
        let old = (0..<5_000).map { "let n\($0) = \($0)\n" }.joined()
        let value = try #require(CodeChangeDiff.compare(base: old, current: ""))
        let stage = FileDiffStage(source: nil, path: "removed.swift")
        let window = makeWindow(stage)
        defer { window.contentView = nil }
        stage.update(.ready(value))
        stage.layoutSubtreeIfNeeded()
        let image = try #require(stage.bitmapImageRepForCachingDisplay(in: stage.bounds))
        stage.cacheDisplay(in: stage.bounds, to: image)
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        #expect(table.numberOfRows == 5_000)
        #expect(table.rect(ofRow: 0).width >= stage.bounds.width - 2)
        #expect(table.view(atColumn: 0, row: 0, makeIfNecessary: false) != nil)
        #expect(table.view(atColumn: 0, row: 4_999, makeIfNecessary: false) == nil)
        var visible = 0
        table.enumerateAvailableRowViews { _, _ in visible += 1 }
        #expect((1..<60).contains(visible))
        #expect(visibleDescendants(stage).compactMap { $0 as? NSButton }.isEmpty)
    }

    @Test func stageKeepsSourceMountedAndReturnOpensTheSelectedDraftLine() throws {
        _ = NSApplication.shared
        let current = (0..<160).map { "current line \($0)\n" }.joined()
        let base = current.replacingOccurrences(of: "current line 94\n", with: "old line 94\n")
        let editor = CodeEditor(api: FileDiffTestAPI(), record: ["doc": "sample.txt", "text": current, "rev": 1])
        let source = editor.view
        let stage = FileDiffStage(source: source, path: "sample.txt")
        let window = makeWindow(stage)
        defer { editor.stop(); window.contentView = nil }
        stage.onOpenSourceLine = { line in editor.go(line: line + 1); editor.focus() }
        let value = try #require(CodeChangeDiff.compare(base: base, current: current))
        stage.update(.ready(value))
        stage.layoutSubtreeIfNeeded()
        editor.go(line: 80)
        let sourceFrame = source.frame
        let sourcePosition = editor.scroll.contentView.bounds.origin
        #expect(sourceFrame == stage.bounds && sourcePosition.y > 0)
        stage.showDiff()
        #expect(stage.isShowingDiff)
        #expect(source.superview === stage && source.isHidden)
        stage.layoutSubtreeIfNeeded()
        #expect(source.frame == sourceFrame && editor.scroll.contentView.bounds.origin == sourcePosition)
        stage.showSource()
        stage.layoutSubtreeIfNeeded()
        #expect(source.frame == sourceFrame && editor.scroll.contentView.bounds.origin == sourcePosition)
        stage.showDiff()
        stage.layoutSubtreeIfNeeded()
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        let key = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                             windowNumber: window.windowNumber, context: nil, characters: "\r",
                                             charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        table.keyDown(with: key)
        #expect(!stage.isShowingDiff && source.superview === stage && !source.isHidden)
        #expect(editor.caretPosition.line == 95)
        #expect(editor.textView.string == current)
    }

    @Test func aDeletedHunkOffersAnExplicitFileNoteAndUndoSurvivesACleanComparison() throws {
        _ = NSApplication.shared
        let editor = CodeEditor(api: FileDiffTestAPI(), record: ["doc": "sample.txt", "text": "", "rev": 1])
        let stage = FileDiffStage(source: editor.view, path: "sample.txt")
        let window = makeWindow(stage)
        defer { editor.stop(); window.contentView = nil }
        let value = try #require(CodeChangeDiff.compare(base: "old\n", current: ""))
        let clean = try #require(CodeChangeDiff.compare(base: "old\n", current: "old\n"))
        let history = try #require(editor.textView.undoManager)
        var noteCount = 0
        stage.onAskHunk = { _ in Issue.record("A deletion has no draft range to ask about.") }
        stage.canAskHunk = { _ in false }
        stage.onNoteFile = { noteCount += 1 }
        stage.onUndo = { history.undo() }
        stage.onRedo = { history.redo() }
        stage.onRevertHunk = { [weak stage] id in
            #expect(id == value.hunks.first?.id)
            editor.textView.insertText("old\n", replacementRange: .init(location: 0, length: 0))
            stage?.update(.ready(clean))
        }
        stage.update(.ready(value))
        stage.showDiff()
        let controls = visibleDescendants(stage).compactMap { $0 as? NSButton }
        let note = try #require(controls.first { $0.title == "Note on File…" })
        note.performClick(nil)
        #expect(noteCount == 1)
        let revert = try #require(controls.first { $0.title == "Revert Change" })
        revert.performClick(nil)
        #expect(stage.isShowingDiff && stage.selectedHunkID == nil && editor.textView.string == "old\n")
        let responder = try #require(window.firstResponder)
        #expect(responder.tryToPerform(NSSelectorFromString("undo:"), with: nil))
        #expect(editor.textView.string.isEmpty)
        #expect(responder.tryToPerform(NSSelectorFromString("redo:"), with: nil))
        #expect(editor.textView.string == "old\n")
    }

    @Test func rowMenuTargetsTheClickedHunkRatherThanTheSelectedHunk() throws {
        _ = NSApplication.shared
        let base = "first old\ncontext\nsecond old\n"
        let current = "first new\ncontext\nsecond new\n"
        let comparison = try #require(CodeChangeDiff.compare(base: base, current: current))
        let stage = FileDiffStage(source: NSTextView(), path: "sample.txt")
        stage.menuRegistry = CommandRegistry()
        let window = ContextMenuWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 480),
                                       styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = stage
        defer { window.contentView = nil }
        var reverted: CodeChangeHunkID?
        stage.onRevertHunk = { id in
            #expect(window.isKeyWindow)
            reverted = id
        }
        stage.update(.ready(comparison))
        stage.showDiff()
        stage.layoutSubtreeIfNeeded()
        let first = try #require(comparison.hunks.first?.id)
        let second = try #require(comparison.hunks.last?.id)
        #expect(first != second)
        #expect(stage.selectedHunkID == first)
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        let row = try #require(FileDiffRows(comparison).firstRow(ofChange: 1))
        let rowRect = table.rect(ofRow: row)
        let point = table.convert(NSPoint(x: rowRect.midX, y: rowRect.midY), to: nil)
        let move = try #require(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0,
                                                  windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                                  clickCount: 0, pressure: 0))
        table.mouseMoved(with: move)
        let visibleReverts = visibleDescendants(stage).compactMap { $0 as? NSButton }.filter { $0.title == "Revert Change" }
        #expect(visibleReverts.count == 2)
        #expect(table.rect(ofRow: row) == rowRect)
        let event = try #require(NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: 0,
                                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                                   clickCount: 1, pressure: 0))
        let menu = try #require(table.menu(for: event))
        let revert = menu.indexOfItem(withTitle: "Revert Change")
        try #require(revert >= 0)
        #expect(!menu.allowsContextMenuPlugIns)
        #expect(menu.items.first?.isSeparatorItem == false && menu.items.last?.isSeparatorItem == false)
        #expect((menu.items[revert] as? WorkspaceChoice)?.contextWindow === window)
        #expect(!window.isKeyWindow && stage.selectedHunkID == first)
        menu.performActionForItem(at: revert)
        #expect(reverted == second)
        #expect(stage.selectedHunkID == first)

        reverted = nil
        stage.setPath("renamed.txt")
        menu.performActionForItem(at: revert)
        #expect(reverted == nil)
        let renamedMenu = try #require(table.menu(for: event))
        stage.update(.ready(try #require(CodeChangeDiff.compare(base: base, current: current))))
        renamedMenu.performActionForItem(at: renamedMenu.indexOfItem(withTitle: "Revert Change"))
        #expect(reverted == nil)

        let currentMenu = try #require(table.menu(for: event))
        let currentRevert = currentMenu.indexOfItem(withTitle: "Revert Change")
        try #require(currentRevert >= 0)
        stage.update(.loading)
        #expect(stage.selectedHunkID == nil)
        currentMenu.performActionForItem(at: currentRevert)
        #expect(reverted == nil)
        let revised = try #require(CodeChangeDiff.compare(base: base, current: current + "inserted\n"))
        stage.update(.ready(revised))
        currentMenu.performActionForItem(at: currentRevert)
        #expect(reverted == nil)
        #expect(stage.selectedHunkID == revised.hunks.first?.id)
    }

    @Test func diffRestoresContextSelectionAndAnIndependentViewportOnlyWithinTheSameComparisonBase() throws {
        _ = NSApplication.shared
        let old = (1...30).map { "old \($0)\ncontext \($0)\n" }.joined()
        let new = (1...30).map { "new \($0)\ncontext \($0)\n" }.joined()
        let before = try #require(CodeChangeDiff.compare(base: old, current: new))
        let after = try #require(CodeChangeDiff.compare(base: old, current: "inserted\nalso inserted\n" + new))
        let stage = FileDiffStage(source: NSView(), path: "sample.txt")
        let window = makeWindow(stage)
        defer { window.contentView = nil }
        stage.update(.ready(before))
        stage.showDiff()
        stage.layoutSubtreeIfNeeded()
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        let scroll = try #require(table.enclosingScrollView)
        let clip = scroll.contentView
        func contextRow(_ comparison: CodeChangeDiff, after index: Int) throws -> Int {
            let rows = FileDiffRows(comparison)
            let change = comparison.hunks[index]
            return try #require(rows.firstRow(ofChange: index)) + change.oldLines.count + change.newLines.count
        }
        func y(_ row: Int) -> CGFloat { table.convert(table.rect(ofRow: row), to: clip).minY }
        table.selectRowIndexes(IndexSet(integer: try contextRow(before, after: 3)), byExtendingSelection: false)
        let firstVisible = try contextRow(before, after: 19)
        clip.scroll(to: NSPoint(x: 0, y: y(firstVisible) + 6))
        scroll.reflectScrolledClipView(clip)
        #expect(y(table.selectedRow) < clip.bounds.minY)

        stage.update(.loading)
        stage.layoutSubtreeIfNeeded()
        #expect(table.isHiddenOrHasHiddenAncestor && table.numberOfRows == 0)
        stage.update(.ready(after))
        stage.layoutSubtreeIfNeeded()
        #expect(table.selectedRow == (try contextRow(after, after: 3)))
        #expect(stage.selectedHunkID == nil)
        #expect(abs(clip.bounds.minY - (y(try contextRow(after, after: 19)) + 6)) <= 1)

        stage.showDiff(hunk: after.hunks[18].id)
        stage.layoutSubtreeIfNeeded()
        #expect(stage.selectedHunkID == after.hunks[18].id)
        stage.showSource()
        stage.showDiff(hunk: after.hunks[4].id)
        stage.layoutSubtreeIfNeeded()
        #expect(stage.selectedHunkID == after.hunks[4].id)
        stage.showDiff(hunk: after.hunks[18].id)
        stage.layoutSubtreeIfNeeded()
        #expect(clip.bounds.minY > 0)

        let freshBase = old.replacingOccurrences(of: "old 1\n", with: "base 1\n")
        let fresh = try #require(CodeChangeDiff.compare(base: freshBase, current: new))
        stage.update(.loading)
        stage.update(.ready(fresh))
        stage.layoutSubtreeIfNeeded()
        #expect(stage.selectedHunkID == fresh.hunks.first?.id && clip.bounds.minY == 0)
    }

    @Test func explicitBaseSwitchDropsPositionAndPendingActionsEvenWhenBaseTextMatches() throws {
        _ = NSApplication.shared
        let old = (1...30).map { "old \($0)\ncontext \($0)\n" }.joined()
        let new = (1...30).map { "new \($0)\ncontext \($0)\n" }.joined()
        let first = try #require(CodeChangeDiff.compare(base: old, current: new))
        let refreshed = try #require(CodeChangeDiff.compare(base: old, current: new + "last line\n"))
        let stage = FileDiffStage(source: NSView(), path: "sample.txt")
        let window = makeWindow(stage)
        defer { window.contentView = nil }
        stage.update(.ready(first))
        stage.showDiff(hunk: first.hunks[20].id)
        stage.layoutSubtreeIfNeeded()
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        let clip = try #require(table.enclosingScrollView?.contentView)
        #expect(stage.selectedHunkID == first.hunks[20].id && clip.bounds.minY > 0)
        #expect(stage.preserveSelectionAfterRevert(first.hunks[20].id) { true })

        stage.update(.loading)
        stage.showDiff(hunk: refreshed.hunks[19].id, focus: false)
        stage.invalidateComparisonForBaseChange()
        #expect(stage.isShowingDiff && stage.selectedHunkID == nil && table.numberOfRows == 0)
        stage.update(.ready(refreshed))
        stage.layoutSubtreeIfNeeded()
        #expect(stage.selectedHunkID == refreshed.hunks.first?.id && clip.bounds.minY == 0)

        stage.showDiff(hunk: refreshed.hunks[20].id)
        stage.layoutSubtreeIfNeeded()
        #expect(clip.bounds.minY > 0)
        stage.invalidateComparisonForBaseChange()
        #expect(stage.isShowingDiff && stage.selectedHunkID == nil && table.numberOfRows == 0)
        stage.update(.ready(refreshed))
        stage.layoutSubtreeIfNeeded()
        #expect(stage.selectedHunkID == refreshed.hunks.first?.id && clip.bounds.minY == 0)
    }

    @Test func contextMenuUsesTheClickedUnchangedLineWithoutSelectingIt() throws {
        _ = NSApplication.shared
        let model = try #require(CodeChangeDiff.compare(base: "old\ncontext\nold two\n", current: "new\ncontext\nnew two\n"))
        let stage = FileDiffStage(source: NSTextView(), path: "notes.txt")
        stage.menuRegistry = CommandRegistry()
        stage.stepsAcrossFiles = true
        var stepped: FileDiffRows.Anchor?, opened: Int?
        stage.onStepFromRow = { _, anchor in stepped = anchor }
        stage.onOpenSourceLine = { opened = $0 }
        stage.onShowSource = { }
        stage.onNoteFile = { }
        let window = makeWindow(stage)
        defer { window.contentView = nil }
        stage.update(.ready(model)); stage.showDiff(); stage.layoutSubtreeIfNeeded()
        let first = stage.selectedHunkID
        let menu = try rowMenu(in: stage, window: window, row: 2)
        #expect(menu.items.filter { !$0.isSeparatorItem }.map(\.title) == [
            "Go to Line in Source", "Show Source", "Copy Line", "Copy Reference", "Next Change", "Previous Change", "Note on File…",
        ])
        #expect(stage.selectedHunkID == first)
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "Next Change"))
        let anchor = try #require(stepped)
        guard case .context(let oldLine) = anchor else { Issue.record("Expected the clicked context anchor"); return }
        #expect(oldLine == 1)
        #expect(WorkspaceChangeOrder(-1).next(in: model, fromRow: anchor)?.id == first)
        #expect(WorkspaceChangeOrder(1).next(in: model, fromRow: anchor)?.id == model.hunks.last?.id)
        #expect(stage.selectedHunkID == first)
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "Go to Line in Source"))
        #expect(opened == 1 && !stage.isShowingDiff)
    }

    @Test func readOnlyMenusCopyTheCorrectSideAndHistoricalNavigationStaysInTheFile() throws {
        _ = NSApplication.shared
        let model = try #require(CodeChangeDiff.compare(base: "old\ncontext\nsecond old\n", current: "new\ncontext\nsecond new\n"))
        let rows = FileDiffRows(model)
        guard case .line(let old) = rows[0], case .line(let new) = rows[1] else { Issue.record("Expected changed lines"); return }
        #expect(diffDisplayedText(old.text) == "old")
        #expect(old.reference(path: "file.txt", liveSource: false, revision: "abc") == "file.txt (commit abc) (old line 1)")
        #expect(new.reference(path: "file.txt", liveSource: false, revision: "abc") == "file.txt (commit abc) (new line 1)")
        #expect(new.reference(path: "file.txt", liveSource: true, revision: nil) == "file.txt:1")
        let deletion = try #require(CodeChangeDiff.compare(base: "gone\n", current: ""))
        guard case .line(let deleted) = FileDiffRows(deletion)[0] else { Issue.record("Expected a removed line"); return }
        #expect(deleted.sourceDestination(in: deletion) == nil)
        #expect(deleted.reference(path: "file.txt", liveSource: false, revision: nil) == "file.txt (old line 1)")

        let historical = FileDiffStage(source: nil, path: "file.txt", historicalRevision: "abc")
        historical.menuRegistry = CommandRegistry()
        historical.sourceTargetForRow = { _, _ in
            Issue.record("Historical context must not resolve a live draft target")
            return nil
        }
        historical.stepsAcrossFiles = true
        historical.onOpenSourceLine = { _ in Issue.record("Historical rows must not open live source") }
        historical.onShowSource = { Issue.record("Historical rows must not show live source") }
        historical.onStepFromRow = { _, _ in Issue.record("Historical rows must not step across files") }
        historical.onRevertHunk = { _ in Issue.record("Historical rows must not revert") }
        let window = makeWindow(historical)
        defer { window.contentView = nil }
        historical.update(.ready(model)); historical.showDiff(); historical.layoutSubtreeIfNeeded()
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        var notice: String?
        historical.clipboard = EditorClipboard(pasteboard: board, notify: { notice = $0 })
        let menu = try rowMenu(in: historical, window: window, row: 0)
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "Copy Line"))
        #expect(board.string(forType: .string) == "old" && notice == "Line copied.")
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "Copy Reference"))
        #expect(board.string(forType: .string) == "file.txt (commit abc) (old line 1)" && notice == "Reference copied.")
        let readOnlyTitles = ["Copy Line", "Copy Reference", "Next Change", "Previous Change"]
        #expect(menu.items.filter { !$0.isSeparatorItem }.map(\.title) == readOnlyTitles)
        let context = try rowMenu(in: historical, window: window, row: 2)
        #expect(context.items.filter { !$0.isSeparatorItem }.map(\.title) == readOnlyTitles)
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "Next Change"))
        #expect(historical.selectedHunkID == model.hunks.last?.id)
    }

    @Test func selectedChangePaintsItsWholeMarginWithoutReplacingRowTints() throws {
        _ = NSApplication.shared
        let value = try #require(CodeChangeDiff.compare(base: "one\ntwo\ncontext\nthree\n", current: "A\nB\ncontext\nC\n"))
        #expect(value.hunks.count == 2)
        let stage = FileDiffStage(source: nil, path: "sample.txt")
        let window = makeWindow(stage)
        defer { window.contentView = nil }
        stage.update(.ready(value))
        stage.layoutSubtreeIfNeeded()
        let display = FileDiffRows(value)
        let first = try #require(display.firstRow(ofChange: 0))
        let second = try #require(display.firstRow(ofChange: 1))
        let oldAndNew = first..<(first + value.hunks[0].oldLines.count + value.hunks[0].newLines.count)
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        func capture() throws -> NSBitmapImageRep {
            let bitmap = try #require(stage.bitmapImageRepForCachingDisplay(in: stage.bounds))
            stage.cacheDisplay(in: stage.bounds, to: bitmap)
            return bitmap
        }
        func sample(_ row: Int, x: CGFloat, in bitmap: NSBitmapImageRep) throws -> NSColor {
            let y = table.convert(table.rect(ofRow: row), to: stage).midY
            let px = Int(x * CGFloat(bitmap.pixelsWide) / stage.bounds.width)
            let py = Int(y * CGFloat(bitmap.pixelsHigh) / stage.bounds.height)
            return try #require(bitmap.colorAt(x: px, y: py))
        }
        let firstActive = try capture()
        #expect(table.selectedRowIndexes == IndexSet(integer: first))
        let bar = try sample(first, x: 1, in: firstActive)
        for row in oldAndNew { #expect(try sample(row, x: 1, in: firstActive) == bar) }
        let oldBody = try sample(first, x: 650, in: firstActive)
        let newBody = try sample(oldAndNew.upperBound - 1, x: 650, in: firstActive)
        #expect(oldBody != newBody)

        table.selectRowIndexes(IndexSet(integer: second), byExtendingSelection: false)
        let secondActive = try capture()
        #expect(table.selectedRowIndexes == IndexSet(integer: second))
        #expect(try sample(second, x: 1, in: secondActive) == bar)
        for row in oldAndNew {
            #expect(try sample(row, x: 1, in: secondActive) != bar)
            #expect(try sample(row, x: 650, in: firstActive) == sample(row, x: 650, in: secondActive))
        }
    }

    @Test func headerDispatchesOnlyThroughThePageAndWrapsWithoutClipping() throws {
        _ = NSApplication.shared
        let value = try #require(CodeChangeDiff.compare(base: "old one\ncontext\nold two\n", current: "new one\ncontext\nnew two\n"))
        let stage = FileDiffStage(source: NSView(), path: "sample.txt")
        let window = makeWindow(stage, width: 626)
        defer { window.contentView = nil }
        var steps: [Int] = []
        var sourceRequests = 0
        stage.onStepChange = { steps.append($0) }
        stage.onShowSource = { sourceRequests += 1 }
        stage.onRevertHunk = { _ in }
        stage.onAskHunk = { _ in }
        stage.update(.ready(value))
        #expect(stage.shownComparison == nil)
        stage.showDiff()
        #expect(stage.shownComparison?.id == value.id)
        stage.layoutSubtreeIfNeeded()
        let titles = ["Previous", "Next", "Source", "Revert Change", "Ask…"]
        func buttons() -> [NSButton] {
            visibleDescendants(stage).compactMap { $0 as? NSButton }.filter { titles.contains($0.title) }
        }
        let wide = buttons()
        #expect(Set(wide.map(\.title)) == Set(titles))
        #expect(Set(wide.map { $0.frame.minY }).count == 1)
        for title in ["Previous", "Next", "Source"] {
            try #require(wide.first { $0.title == title }).performClick(nil)
        }
        #expect(steps == [-1, 1] && sourceRequests == 1)
        #expect(stage.selectedHunkID == value.hunks.first?.id && stage.isShowingDiff)

        window.setContentSize(NSSize(width: 210, height: 480))
        stage.layoutSubtreeIfNeeded()
        let narrow = buttons()
        #expect(Set(narrow.map(\.title)) == Set(titles))
        #expect(Set(narrow.map { $0.frame.minY }).count > 1)
        for (index, button) in narrow.enumerated() {
            let host = try #require(button.superview)
            #expect(host.bounds.contains(button.frame))
            #expect(button.frame.width >= button.intrinsicContentSize.width)
            #expect(narrow.dropFirst(index + 1).allSatisfy { !$0.frame.intersects(button.frame) })
        }

        let clean = try #require(CodeChangeDiff.compare(base: "x", current: "x"))
        for state: FileDiffStage.Comparison in [.loading, .ready(clean), .unavailable("No base text")] {
            stage.update(state)
            stage.layoutSubtreeIfNeeded()
            #expect(buttons().allSatisfy { $0.title != "Previous" && $0.title != "Next" })
            let source = try #require(buttons().first { $0.title == "Source" })
            #expect(source.isEnabled)
            source.performClick(nil)
        }
        #expect(sourceRequests == 4)

        let readOnly = FileDiffStage(source: nil, path: "deleted.txt")
        readOnly.onStepChange = { _ in }
        readOnly.onShowSource = { Issue.record("A read-only comparison has no source.") }
        readOnly.update(.ready(value))
        #expect(readOnly.shownComparison?.id == value.id)
        #expect(!visibleDescendants(readOnly).compactMap { $0 as? NSButton }.contains { $0.title == "Source" })
    }

    @Test func aLongSummaryFitsBeforeButtonsAtFullAndNarrowWidths() throws {
        _ = NSApplication.shared
        let old = (1...50).map { "old \($0)\ncontext \($0)\n" }.joined()
        let new = (1...50).map { "new \($0)\ncontext \($0)\n" }.joined()
        let comparison = try #require(CodeChangeDiff.compare(base: old, current: new))
        #expect(comparison.hunks.count == 50)
        let stage = FileDiffStage(source: NSView(), path: "sample.txt")
        stage.onStepChange = { _ in }
        stage.onShowSource = {}
        stage.onRevertHunk = { _ in }
        stage.onNoteFile = {}
        let window = makeWindow(stage, width: 818)
        defer { window.contentView = nil }
        stage.update(.ready(comparison))
        stage.showDiff(hunk: comparison.hunks.last?.id)
        let movedCommit = "1a2b3c4" + String(repeating: "a", count: 33)
        stage.onCompareWithLastCommit = {}
        for commit in [nil, movedCommit] {
            stage.comparisonCommit = commit
            for width: CGFloat in [818, 618, 210] {
                window.setContentSize(NSSize(width: width, height: 480))
                stage.layoutSubtreeIfNeeded()
                let views = visibleDescendants(stage)
                let label = try #require(views.compactMap { $0 as? NSTextField }.first { $0.stringValue.hasPrefix("Change 50 of 50") })
                #expect(label.stringValue.hasSuffix("+50   −50"))
                let font = try #require(label.font)
                let drawingWidth = try #require(label.cell?.drawingRect(forBounds: label.bounds).width)
                let textWidth = (label.stringValue as NSString).size(withAttributes: [.font: font]).width
                #expect(drawingWidth >= textWidth)
                let source = try #require(views.compactMap { $0 as? NSButton }.first { $0.title == "Source" })
                #expect(source.isEnabled && source.superview?.bounds.contains(source.frame) == true)
                #expect(!source.frame.intersects(label.frame))
                let previous = try #require(views.compactMap { $0 as? NSButton }.first { $0.title == "Previous" })
                #expect(previous.imagePosition == (width == 210 ? .imageOnly : .imageLeading))
                let reset = views.compactMap { $0 as? NSButton }.filter { $0.title == "Compare with Last Commit" }
                #expect(reset.count == (commit == nil ? 0 : 1))
                #expect(reset.allSatisfy { $0.frame.minY > max(label.frame.maxY, source.frame.maxY) })
            }
        }
    }

    @Test func movedBaseHeaderKeepsItsLabelAndOneResetActionInsideTheStage() throws {
        _ = NSApplication.shared
        let stage = FileDiffStage(source: NSView(), path: "sample.txt")
        let window = makeWindow(stage, width: 818)
        defer { window.contentView = nil }
        let shortID = "1a2b3c4"
        let commit = shortID + String(repeating: "a", count: 33)
        let fullText = "Compared with \(shortID)"
        let description = "Compared with \(commit)"
        var resets = 0
        stage.onCompareWithLastCommit = { resets += 1 }
        stage.comparisonCommit = commit
        stage.update(.loading)
        #expect(!visibleDescendants(stage).compactMap { $0 as? NSTextField }.contains { $0.toolTip == description })
        stage.showDiff(focus: false)
        stage.layoutSubtreeIfNeeded()
        let label = try #require(visibleDescendants(stage).compactMap { $0 as? NSTextField }.first { $0.toolTip == description })
        let reset = try #require(visibleDescendants(stage).compactMap { $0 as? NSButton }.first { $0.title == "Compare with Last Commit" })
        let toolbar = try #require(label.superview)
        let labelFont = try #require(label.font)
        let singleLineHeight = label.frame.height
        let compactWidth = label.frame.width + reset.frame.width + label.frame.minX * 2
        for (width, expected, inline): (CGFloat, String, Bool) in [
            (818, fullText, true), (compactWidth, shortID, true), (210, fullText, false), (125, shortID, false), (818, fullText, true),
        ] {
            window.setContentSize(NSSize(width: width, height: 480))
            stage.layoutSubtreeIfNeeded()
            #expect(label.stringValue == expected)
            #expect(label.toolTip == description)
            #expect(label.accessibilityLabel() == description)
            #expect(label.maximumNumberOfLines == 1 && label.frame.height == singleLineHeight)
            let drawingWidth = try #require(label.cell?.drawingRect(forBounds: label.bounds).width)
            #expect(drawingWidth >= (expected as NSString).size(withAttributes: [.font: labelFont]).width)
            #expect(toolbar.bounds.contains(label.frame) && toolbar.bounds.contains(reset.frame))
            #expect(!label.frame.intersects(reset.frame))
            if inline { #expect(abs(label.frame.midY - reset.frame.midY) < 5) }
            else { #expect(label.frame.maxY <= reset.frame.minY) }
            let resetFont = try #require(reset.font)
            #expect(reset.frame.height >= (reset.title as NSString).size(withAttributes: [.font: resetFont]).height)
        }
        reset.performClick(nil)
        #expect(resets == 1)
        stage.comparisonCommit = nil
        #expect(label.isHidden && reset.isHidden)
        reset.performClick(nil)
        #expect(resets == 1)
    }

    @Test func baseChangeClearsOldMarksAndRevertWithoutMovingTheSourceCaret() {
        _ = NSApplication.shared
        let draft = "new one\nsame\nsame\nsame\nnew two\n"
        let old = "old one\nsame\nsame\nsame\nold two\n"
        let one = "old one\nsame\nsame\nsame\nnew two\n"
        let commit = "1a2b3c4" + String(repeating: "a", count: 33)
        let editor = CodeEditor(api: FileDiffTestAPI(), record: ["doc": "sample.txt", "rev": 1, "dirty": true, "text": draft])
        defer { editor.stop() }
        let page = WorkspaceGitPage(editor: editor, revert: { _ in })
        func install(_ base: String, commit: String? = nil) {
            var reply: Fields = ["state": "text", "text": base, "prefix": ""]
            if let commit { reply["comparedWith"] = commit }
            page.install(reply, editor: editor, prepared: CodeChangeDiff.compare(base: base, current: draft))
        }
        install(old)
        editor.go(line: 2)
        let caret = editor.caretPosition
        #expect(page.button(for: editor)?.title == "2 changes")
        page.showDiff(focus: false)
        #expect(!editor.changeMarks.isEmpty && page.stage.onRevertHunk != nil)
        page.invalidate(editor, changingBase: true)
        page.update(editor)
        #expect(page.stage.isShowingDiff && page.stage.shownComparison == nil)
        #expect(editor.comparison == nil && editor.changeMarks.isEmpty && page.stage.onRevertHunk == nil)
        #expect(editor.caretPosition.line == caret.line && editor.caretPosition.column == caret.column)
        install(old, commit: commit)
        #expect(page.button(for: editor)?.title == "2 changes vs 1a2b3c4")
        install(one, commit: commit)
        #expect(page.button(for: editor)?.title == "1 change vs 1a2b3c4")
        install(draft, commit: commit)
        page.stage.showSource()
        #expect(page.button(for: editor)?.title == "0 changes vs 1a2b3c4")
        install(draft)
        #expect(page.stage.comparisonCommit == nil && page.button(for: editor)?.title == "Diff")

        let fixed = WorkspaceReadOnlyChange(path: "sample.txt", detail: "Commit", commitRevision: commit)
        fixed.stage.comparisonCommit = commit
        fixed.stage.onCompareWithLastCommit = { Issue.record("A historical comparison must not reset a working base.") }
        #expect(!visibleDescendants(fixed.stage).compactMap { $0 as? NSTextField }.contains { $0.toolTip == "Compared with \(commit)" })
        fixed.installFixed(.loading)
        #expect(fixed.stage.comparisonCommit == nil && fixed.stage.onCompareWithLastCommit == nil)
    }

    private func rowMenu(in stage: FileDiffStage, window: NSWindow, row: Int) throws -> NSMenu {
        let table = try #require(visibleDescendants(stage).compactMap { $0 as? NSTableView }.first)
        let bounds = table.rect(ofRow: row)
        let point = table.convert(NSPoint(x: bounds.midX, y: bounds.midY), to: nil)
        let event = try #require(NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: 0,
                                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                                   clickCount: 1, pressure: 0))
        let menu = try #require(table.menu(for: event))
        #expect(!menu.allowsContextMenuPlugIns)
        #expect(menu.items.first?.isSeparatorItem == false && menu.items.last?.isSeparatorItem == false)
        for item in menu.items.compactMap({ $0 as? WorkspaceChoice }) { #expect(item.contextWindow === window) }
        return menu
    }

    private func makeWindow(_ view: NSView, width: CGFloat = 820) -> NSWindow {
        let window = DiffTestWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 480),
                                    styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = view
        return window
    }

    private func visibleDescendants(_ view: NSView) -> [NSView] {
        guard !view.isHidden else { return [] }
        return [view] + view.subviews.flatMap(visibleDescendants)
    }
}

private final class FileDiffTestAPI: EditorAPI {
    func call(_ op: String, _ fields: Fields) async throws -> Fields { [:] }
}

private final class DiffTestWindow: NSWindow {
    override var isKeyWindow: Bool { true }
}
