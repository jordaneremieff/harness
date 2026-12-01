import AppKit
import Testing
@testable import Editor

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
        let window = makeWindow(stage)
        defer { window.contentView = nil }
        var reverted: CodeChangeHunkID?
        stage.onRevertHunk = { reverted = $0 }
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
        #expect(menu.items.map(\.title) == ["Revert Change"])
        #expect(!menu.allowsContextMenuPlugIns)
        #expect((menu.items.first as? WorkspaceChoice)?.contextWindow === window)
        menu.performActionForItem(at: 0)
        #expect(reverted == second)
        #expect(stage.selectedHunkID == first)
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
        }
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
