import AppKit
import Testing
@testable import Editor

@MainActor
@Suite(.serialized)
struct SourceChangePeekTests {
    @Test func oneHunkProjectsTheStageRowsWithoutCopyingContext() throws {
        let old = "a\nlet value = 12\nkeep\nlabel old\nend\n"
        let new = "a\nlet value = 42\nkeep\nlabel new\nend\n"
        let comparison = try #require(CodeChangeDiff.compare(base: old, current: new))
        let hunk = comparison.hunks[1]
        let stage = FileDiffRows(comparison)
        let peek = FileDiffRows(comparison, only: hunk.id)
        let start = try #require(stage.firstRow(ofChange: 1))
        #expect(peek.comparison.id == comparison.id)
        #expect(peek.firstRow(ofChange: 1) == 0 && peek.firstRow(ofChange: 0) == nil)
        #expect(peek.count == 2)
        for index in 0..<peek.count {
            guard case .line(let a) = peek[index], case .line(let b) = stage[start + index] else {
                Issue.record("The shared table must show the projected rows.")
                continue
            }
            #expect(a.kind == b.kind && a.oldLine == b.oldLine && a.newLine == b.newLine && a.sourceLine == b.sourceLine)
            #expect(a.text.range == b.text.range && a.text.text.utf8.elementsEqual(b.text.text.utf8))
            #expect(!a.words.isEmpty && a.words == b.words)
        }
        let another = try #require(CodeChangeDiff.compare(base: old, current: new))
        #expect(FileDiffRows(another, only: hunk.id).count == 0)
    }

    @Test func thePeekDistinguishesFileNotesFromDraftAsksAndPassesItsIdentityToActions() throws {
        _ = NSApplication.shared
        let comparison = try #require(CodeChangeDiff.compare(base: "a\nremove\nkeep\nold\n", current: "a\nkeep\nnew\n"))
        let removed = comparison.hunks[0].id, modified = comparison.hunks[1].id
        let view = SourceChangePeek(path: "sample.swift")
        var asked: CodeChangeHunkID?, noted: CodeChangeHunkID?, reverted: CodeChangeHunkID?, copied: CodeChangeHunkID?
        var stepped: (Int, CodeChangeHunkID)?, diff: CodeChangeHunkID?, closed = 0
        view.onAsk = { asked = $0 }; view.onNoteFile = { noted = $0 }; view.onRevert = { reverted = $0 }
        view.onCopyOld = { copied = $0 }; view.onStep = { stepped = ($0, $1) }; view.onClose = { closed += 1 }
        view.onShowDiff = { diff = $0 }
        view.show(comparison, id: removed, canRevert: false, canAsk: false)
        #expect(button("Ask…", in: view) == nil && button("Revert Change", in: view) == nil)
        try #require(button("Note on File…", in: view)).performClick(nil)
        try #require(button("Copy Old Text", in: view)).performClick(nil)
        #expect(noted == removed && copied == removed && asked == nil && reverted == nil)
        try #require(button("Next Change", in: view)).performClick(nil)
        #expect(stepped?.0 == 1 && stepped?.1 == removed)
        view.show(comparison, id: modified, canRevert: true, canAsk: true)
        #expect(button("Note on File…", in: view) == nil)
        try #require(button("Ask…", in: view)).performClick(nil)
        try #require(button("Revert Change", in: view)).performClick(nil)
        try #require(button("Previous Change", in: view)).performClick(nil)
        try #require(button("Show Diff", in: view)).performClick(nil)
        #expect(asked == modified && reverted == modified && stepped?.0 == -1 && stepped?.1 == modified && diff == modified)
        view.cancelOperation(nil)
        #expect(closed == 1)
        view.onNoteFile = nil
        let untracked = try #require(CodeChangeDiff.compare(base: "", current: "new\n"))
        view.show(untracked, id: untracked.hunks[0].id, canRevert: false, canAsk: false)
        #expect(button("Revert Change", in: view) == nil && button("Copy Old Text", in: view) == nil)
        #expect(button("Note on File…", in: view) == nil)
    }

    @Test(.timeLimit(.minutes(1))) func aGutterClickSelectsTheCurrentChangeOnlyOnItsStripe() async throws {
        _ = NSApplication.shared
        let current = "func f() {\n    print(\"new\")\n}\nkeep\n"
        let editor = CodeEditor(api: PeekTestAPI(), record: ["doc": "sample.swift", "text": current, "rev": 1])
        let window = makeWindow(editor.view)
        defer { editor.stop(); window.contentView = nil }
        let updates = AsyncStream<CodeChangeDiff> { continuation in
            editor.onComparison = { [weak editor] in
                if let comparison = editor?.comparison { continuation.yield(comparison) }
            }
        }
        editor.setBaseText(current.replacingOccurrences(of: "new", with: "old"))
        var iterator = updates.makeAsyncIterator()
        let value = try #require(await iterator.next())
        let gutter = editor.scroll.gutter
        editor.view.layoutSubtreeIfNeeded()
        editor.textView.prepareVisibleText()
        var hits: [(CodeChangeHunkID, Int)] = []
        editor.onGutterChange = { hits.append(($0, $1)); return true }
        func click(x: CGFloat, line: Int) throws {
            let caret = try #require(editor.textView.caretRect(at: editor.textView.lineRange(line).location))
            let y = gutter.convert(caret, from: editor.textView).midY
            let event = try #require(NSEvent.mouseEvent(with: .leftMouseDown,
                location: gutter.convert(NSPoint(x: x, y: y), to: nil), modifierFlags: [], timestamp: 0,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            gutter.mouseDown(with: event)
        }
        try click(x: 5, line: 1)
        #expect(hits.count == 1 && hits.first?.0 == value.hunks[0].id && hits.first?.1 == 1)
        #expect(editor.textView.selectedRange().length == 0)
        try click(x: gutter.bounds.midX, line: 1)
        #expect(hits.count == 1 && editor.textView.selectedRange() == editor.textView.lineRange(1))
        try click(x: gutter.bounds.maxX - 5, line: 0)
        #expect(hits.count == 1 && editor.textView.isFolded(line: 0))
        editor.textView.toggleFold(line: 0)
        editor.textView.insertText("!", replacementRange: NSRange(location: 0, length: 0))
        try click(x: 5, line: 1)
        #expect(hits.count == 1 && editor.comparison == nil)
        #expect(!editor.showChangePeek(value.hunks[0].id, canRevert: { true }, onRevert: { _ in }, onAsk: { _ in },
                                       onNoteFile: nil, onStep: { _, _ in }))
    }

    @Test(.timeLimit(.minutes(1))) func theBandStaysOnItsSourceLineAndInsideTheScrolledViewport() async throws {
        _ = NSApplication.shared
        let base = (0..<70).map { "base \($0) " + String(repeating: "wide ", count: 70) + "\n" }.joined()
        let current = base.replacingOccurrences(of: "base 25", with: "new 25")
            .replacingOccurrences(of: "base 26", with: "new 26")
        let editor = CodeEditor(api: PeekTestAPI(), record: ["doc": "band.swift", "text": current, "rev": 1])
        let window = makeWindow(editor.view)
        defer { editor.stop(); window.contentView = nil }
        editor.setBaseText(base)
        try await until { editor.comparison?.hunks.count == 1 }
        let text = editor.textView
        editor.view.layoutSubtreeIfNeeded()
        editor.focus()
        let selection = NSRange(location: 2, length: 3)
        text.setSelectedRange(selection)
        let hunk = try #require(editor.comparison?.hunks.first)
        let clip = editor.scroll.contentView
        let followingOffset = text.lineRange(27).location
        let before = try #require(text.caretRect(at: followingOffset))
        let last = try #require(text.caretRect(at: text.lineRange(26).location))
        #expect(editor.showChangePeek(hunk.id, atLine: 25, canRevert: { true }, onRevert: { _ in }, onAsk: { _ in },
                                      onNoteFile: {}, onStep: { _, _ in }, onShowDiff: { _ in }))
        let band = try #require(text.subviews.compactMap { $0 as? SourceChangePeek }.first)
        #expect(band.superview === text && band.window === window && window.firstResponder === text)
        #expect(text.selectedRange() == selection)
        #expect(abs(band.frame.minY - last.maxY) <= 1)
        #expect(try #require(text.caretRect(at: followingOffset)) == before)
        #expect(band.frame.minY <= before.maxY && band.frame.maxY > before.maxY)
        #expect(editor.scroll.gutter.changePeekCoverage?.contains(before.midY) == true)
        let nextExposed = try #require(text.sourceRow(at: band.frame.maxY))
        #expect(nextExposed.rect.minY == band.frame.maxY)
        #expect(editor.scroll.gutter.changePeekCoverage?.contains(nextExposed.rect.midY) == false)
        let first = try #require(text.caretRect(at: text.lineRange(25).location))
        let revealed = text.convert(clip.bounds, from: clip)
        #expect(revealed.minY <= first.minY && revealed.maxY >= band.frame.maxY)

        for (width, x): (CGFloat, CGFloat) in [(818, 120), (222, 260)] {
            window.setContentSize(NSSize(width: width, height: 440))
            editor.view.layoutSubtreeIfNeeded()
            let originalY = band.frame.minY
            let start = NSPoint(x: x, y: band.frame.minY + 7)
            clip.scroll(to: clip.constrainBoundsRect(NSRect(origin: start, size: clip.bounds.size)).origin)
            editor.scroll.reflectScrolledClipView(clip)
            band.layoutSubtreeIfNeeded()
            let viewport = text.convert(clip.bounds, from: clip)
            #expect(viewport.minX == x)
            let leftMargin = min(text.textContainerInset.width, floor(viewport.width / 8))
            #expect(band.frame.minX == viewport.minX + leftMargin)
            #expect(band.frame.maxX == viewport.maxX)
            #expect(band.visibleRect.maxX == band.bounds.maxX)
            #expect(band.frame.minY == originalY && band.frame.minY < viewport.minY)
            #expect(band.visibleRect.height > 0 && band.visibleRect.height < band.bounds.height)
            for name in ["Close Change Peek", "Previous Change", "Next Change", "Show Diff", "Revert Change", "Note on File…", "Copy Old Text"] {
                let action = try #require(button(name, in: band))
                #expect(action.superview?.bounds.contains(action.frame) == true)
                #expect(action.refusesFirstResponder)
            }
        }
        try #require(button("Close Change Peek", in: band)).performClick(nil)
        #expect(band.superview == nil && text.selectedRange() == selection && window.firstResponder === text)
        #expect(editor.scroll.gutter.changePeekCoverage == nil)
    }

    @Test(.timeLimit(.minutes(1))) func copyActionsReportTheirResultWithoutLeavingSource() async throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let api = PeekTestAPI()
        let screen = WorkspaceScreen(api: api, root: "/project", pasteboard: board)
        let window = makeWindow(screen.view)
        defer { screen.stop(); window.contentView = nil }
        try await screen.start(file: api.doc)
        let editor = try #require(screen.currentEditor)
        try await until { editor.comparison?.hunks.count == 2 }
        let selected = NSRange(location: 0, length: 3)
        editor.textView.setSelectedRange(selected)
        func check(_ text: String, _ notice: String) {
            #expect(board.string(forType: .string) == text)
            let status = descendants(screen.chrome).compactMap { $0 as? NSTextField }.first { $0.stringValue == notice }
            #expect(status != nil && status?.isHiddenOrHasHiddenAncestor == false)
        }
        let hunk = try #require(editor.comparison?.hunks.first)
        #expect(screen.showSourceChangePeek(hunk.id, in: editor))
        let band = try #require(editor.textView.subviews.compactMap { $0 as? SourceChangePeek }.first)
        try #require(button("Copy Old Text", in: band)).performClick(nil)
        check("old one\n", "Old text copied.")
        #expect(editor.shownChangePeek == hunk.id && window.firstResponder === editor.textView)
        #expect(screen.registry.run("edit.copy")); check("new", "Text copied.")
        #expect(screen.registry.run("line.copy")); check("new one\n", "Line copied.")
        #expect(screen.registry.run("file.copyReference")); check("sample.swift:1", "Reference copied.")
        #expect(screen.registry.run("file.copyRelativePath")); check("sample.swift", "Relative path copied.")
        #expect(screen.registry.run("file.copyPath")); check("/project/sample.swift", "Path copied.")
        #expect(editor.textView.selectedRange() == selected && !editor.hasPending)
    }

    @Test(.timeLimit(.minutes(1))) func theShortWorkspaceShowsBothChangeRowsBelowTheSourceAnchor() async throws {
        let following = (1...30).map { "export const row\($0) = \($0);\n" }.joined()
        let draft = "// Tile paint\n\nexport const first = \"first_new\";\n\n" + following
        let api = PeekTestAPI(draft: draft, base: draft.replacingOccurrences(of: "first_new", with: "first_old"))
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = makeWindow(screen.view)
        defer { screen.stop(); window.contentView = nil }
        window.setContentSize(NSSize(width: 408, height: 273))
        try await screen.start(file: api.doc)
        let editor = try #require(screen.currentEditor)
        try await until { editor.comparison?.hunks.count == 1 }
        screen.view.layoutSubtreeIfNeeded()
        let hunk = try #require(editor.comparison?.hunks.first)
        #expect(screen.showSourceChangePeek(hunk.id, in: editor))
        screen.view.layoutSubtreeIfNeeded()
        let text = editor.textView
        let band = try #require(text.subviews.compactMap { $0 as? SourceChangePeek }.first)
        let table = try #require(descendants(band).compactMap { $0 as? NSTableView }.first)
        let bitmap = try #require(band.bitmapImageRepForCachingDisplay(in: band.bounds))
        band.cacheDisplay(in: band.bounds, to: bitmap)
        let visible = table.visibleRect
        let rows = table.rows(in: visible)
        try #require(table.numberOfRows == 2)
        #expect(rows == NSRange(location: 0, length: 2))
        for row in 0..<table.numberOfRows {
            let rect = table.rect(ofRow: row)
            #expect(rect.minY >= visible.minY && rect.maxY <= visible.maxY)
            #expect(table.view(atColumn: 0, row: row, makeIfNecessary: false) != nil)
        }
        let sourceViewport = text.convert(editor.scroll.contentView.bounds, from: editor.scroll.contentView)
        let anchor = try #require(text.caretRect(at: text.lineRange(2).location))
        #expect(sourceViewport.minY <= anchor.minY && sourceViewport.maxY >= band.frame.maxY)
        #expect(text.sourceRow(at: band.frame.maxY)?.rect.minY == band.frame.maxY)
        #expect(window.firstResponder === text)
    }

    @Test(.timeLimit(.minutes(1))) func theBandFollowsWrappedRowsThroughFoldsAndZoom() async throws {
        let wrapped = String(repeating: "wrapped code ", count: 40)
        let base = (["old \(wrapped)", "section {", "  hidden", "  hidden too", "}"] +
            (1...30).map { "visible \($0) \(wrapped)" }).joined(separator: "\n") + "\n"
        let draft = base.replacingOccurrences(of: "old", with: "new")
        let editor = CodeEditor(api: PeekTestAPI(), record: ["doc": "wrap.swift", "text": draft, "rev": 1])
        let window = makeWindow(editor.view)
        defer { editor.stop(); window.contentView = nil }
        window.setContentSize(NSSize(width: 470, height: 400))
        editor.setBaseText(base)
        try await until { editor.comparison?.hunks.count == 1 }
        let text = editor.textView
        let hiddenStart = text.lineRange(2).location
        let hiddenEnd = NSMaxRange(text.lineRange(3))
        text.setFolds([TextFold(hidden: NSRange(location: hiddenStart, length: hiddenEnd - hiddenStart), header: 1)])
        let hunk = try #require(editor.comparison?.hunks.first)
        var settings = text.sourceSettings
        let theme = text.sourceTheme
        settings.set("wordWrap", .flag(true))
        for size: Double in [13, 21] {
            settings.set("fontSize", .number(size))
            editor.apply(settings: settings, theme: theme)
            editor.view.layoutSubtreeIfNeeded()
            #expect(editor.showChangePeek(hunk.id, canRevert: { true }, onRevert: { _ in }, onAsk: { _ in },
                                          onNoteFile: {}, onStep: { _, _ in }))
            let band = try #require(text.subviews.compactMap { $0 as? SourceChangePeek }.first)
            let first = try #require(text.caretRect(at: 0))
            let tail = try #require(text.caretRect(at: NSMaxRange(text.contents(of: 0)) - 1))
            #expect(tail.minY > first.minY)
            #expect(text.isHidden(line: 2) && text.isHidden(line: 3))
            #expect(text.sourceRow(at: tail.midY)?.rect.maxY == band.frame.minY)
            let below = try #require(text.sourceRow(at: band.frame.maxY))
            #expect(below.rect.minY == band.frame.maxY)
            #expect(editor.scroll.gutter.changePeekCoverage?.contains(tail.midY) == false)
            #expect(editor.scroll.gutter.changePeekCoverage?.contains(below.rect.midY) == false)
            #expect(band.frame.height <= editor.scroll.contentView.bounds.height)
        }
    }

    @Test(.timeLimit(.minutes(1))) func theOpenBandAndItsActionsAreInTheScrollAreasAccessibilityTreeOnce() async throws {
        _ = NSApplication.shared
        let editor = CodeEditor(api: PeekTestAPI(), record: ["doc": "ax.swift", "text": "new one\nkeep\nnew two\n", "rev": 1])
        let window = makeWindow(editor.view)
        defer { editor.stop(); window.contentView = nil }
        editor.setBaseText("old one\nkeep\nold two\n")
        try await until { editor.comparison?.hunks.count == 2 }
        editor.view.layoutSubtreeIfNeeded()
        let scroll = editor.scroll, text = editor.textView
        let baseline = (scroll.accessibilityChildren() ?? []).map { $0 as AnyObject }
        #expect(baseline.contains { $0 === text })
        let hunk = try #require(editor.comparison?.hunks.first)
        func open() -> Bool {
            editor.showChangePeek(hunk.id, canRevert: { true }, onRevert: { _ in }, onAsk: { _ in },
                                  onNoteFile: {}, onStep: { _, _ in }, onShowDiff: { _ in })
        }
        #expect(open())
        let children = (scroll.accessibilityChildren() ?? []).map { $0 as AnyObject }
        let band = try #require(children.compactMap { $0 as? SourceChangePeek }.first)
        #expect(children.count == baseline.count + 1 && zip(baseline, children).allSatisfy { $0 === $1 })
        #expect(band.accessibilityParent() as AnyObject === scroll)
        #expect(band.superview === text && window.firstResponder === text)
        let accessible = axDescendants(scroll)
        #expect(accessible.filter { $0 === band }.count == 1)
        #expect(accessible.filter { $0 === text }.count == 1)
        #expect(text.accessibilityRole() == .textArea)
        let buttons = accessible.compactMap { $0 as? NSButtonCell }.filter { $0.accessibilityRole() == .button }
        for title in ["Show Diff", "Revert Change", "Copy Old Text", "Note on File…"] {
            #expect(buttons.filter { $0.accessibilityTitle() == title }.count == 1, "Missing or duplicate action: \(title)")
        }
        for help in ["Previous Change", "Next Change", "Close Change Peek"] {
            #expect(buttons.filter { $0.accessibilityHelp() == help }.count == 1, "Missing or duplicate action: \(help)")
        }
        #expect(open())
        #expect(axDescendants(scroll).filter { $0 === band }.count == 1)
        let close = try #require(buttons.first { $0.accessibilityHelp() == "Close Change Peek" })
        _ = close.accessibilityPerformPress()
        #expect(editor.shownChangePeek == nil && window.firstResponder === text)
        #expect(!axDescendants(scroll).contains { $0 === band })
        #expect(!axDescendants(scroll).contains { $0 === close })
        #expect(band.accessibilityParent() == nil)
    }

    private func axDescendants(_ view: NSView, depth: Int = 0) -> [AnyObject] {
        guard depth < 8 else { return [] }
        let children = NSAccessibility.unignoredChildren(from: view.accessibilityChildren() ?? []).map { $0 as AnyObject }
        return children + children.compactMap { $0 as? NSView }.flatMap { axDescendants($0, depth: depth + 1) }
    }

    @Test(.timeLimit(.minutes(1))) func aDeletionBandAtTheEndUsesTheMarkedLineAndDisappearsOnEdit() async throws {
        _ = NSApplication.shared
        let current = (0..<47).map { "line \($0)\n" }.joined()
        let editor = CodeEditor(api: PeekTestAPI(), record: ["doc": "deleted-tail.swift", "text": current, "rev": 1])
        let window = makeWindow(editor.view)
        defer { editor.stop(); window.contentView = nil }
        editor.setBaseText(current + "removed one\nremoved two\n")
        try await until { editor.comparison?.hunks.count == 1 }
        let hunk = try #require(editor.comparison?.hunks.first)
        let text = editor.textView
        editor.view.layoutSubtreeIfNeeded()
        #expect(hunk.newLines.isEmpty && hunk.sourceLine == 46)
        #expect(editor.showChangePeek(hunk.id, canRevert: { true }, onRevert: { _ in }, onAsk: { _ in },
                                      onNoteFile: {}, onStep: { _, _ in }))
        let band = try #require(text.subviews.compactMap { $0 as? SourceChangePeek }.first)
        let row = try #require(text.caretRect(at: text.lineRange(hunk.sourceLine).location))
        let clip = editor.scroll.contentView
        let viewport = text.convert(clip.bounds, from: clip)
        #expect(abs(band.frame.minY - row.maxY) <= 1)
        #expect(viewport.maxY >= band.frame.maxY && viewport.minY <= row.minY)
        text.insertText("!", replacementRange: NSRange(location: text.lineRange(hunk.sourceLine).location, length: 0))
        #expect(editor.shownChangePeek == nil && band.superview == nil)
        #expect(window.firstResponder === text)
    }

    @Test(.timeLimit(.minutes(1))) func escapeTabSwitchAndShowDiffUseTheSourceWorkspaceRoute() async throws {
        _ = NSApplication.shared
        let api = PeekTestAPI()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = makeWindow(screen.view)
        defer { screen.stop(); window.contentView = nil }
        try await screen.start(file: api.doc)
        let editor = try #require(screen.currentEditor)
        try await until { editor.comparison?.hunks.count == 2 }
        let hunk = try #require(editor.comparison?.hunks.last)
        let text = editor.textView
        editor.go(line: 1)
        let selection = text.selectedRange()
        #expect(screen.showSourceChangePeek(hunk.id, in: editor))
        let escape = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
            isARepeat: false, keyCode: 53))
        #expect(screen.handleWorkspaceKey(escape, responder: text, sendEditAction: { _ in false }))
        #expect(editor.shownChangePeek == nil && window.firstResponder === text && text.selectedRange() == selection)

        #expect(screen.showSourceChangePeek(hunk.id, in: editor))
        try await screen.open("other.swift")
        #expect(editor.shownChangePeek == nil && text.subviews.allSatisfy { !($0 is SourceChangePeek) })
        #expect(!axDescendants(editor.scroll).contains { $0 is SourceChangePeek })
        #expect(editor.scroll.gutter.changePeekCoverage == nil)
        try await screen.open(api.doc)
        #expect(screen.showSourceChangePeek(hunk.id, in: editor))
        let band = try #require(text.subviews.compactMap { $0 as? SourceChangePeek }.first)
        try #require(button("Show Diff", in: band)).performClick(nil)
        let diff = try #require(descendants(screen.view).compactMap { $0 as? FileDiffStage }.first { $0.isShowingDiff })
        #expect(diff.selectedHunkID == hunk.id && editor.shownChangePeek == nil)
        #expect(screen.registry.run("git.toggleDiff"))
        #expect(window.firstResponder === text && text.selectedRange() == selection)
    }

    private func until(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        try #require(condition())
    }

    @Test func aLargeChangePaintsOnlyVisibleRowsWithinThePeek() throws {
        _ = NSApplication.shared
        let old = (0..<5_000).map { "let prior\($0) = \($0)\n" }.joined()
        let current = "let replacement = 0\n"
        let comparison = try #require(CodeChangeDiff.compare(base: old, current: current))
        let view = SourceChangePeek(path: "sample.swift")
        let window = makeWindow(view)
        defer { window.contentView = nil }
        let started = ContinuousClock.now
        view.show(comparison, id: comparison.hunks[0].id, canRevert: true, canAsk: false)
        view.setFrameSize(NSSize(width: 540, height: view.preferredHeight(maximum: 330)))
        view.layoutSubtreeIfNeeded()
        let image = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: image)
        print("Offscreen 5,001-row change peek paint: \(started.duration(to: .now)).")
        #expect(view.bounds.height == 330)
        let table = try #require(descendants(view).compactMap { $0 as? NSTableView }.first)
        #expect(table.numberOfRows == 5_001)
        var visible = 0
        table.enumerateAvailableRowViews { _, _ in visible += 1 }
        #expect((1..<22).contains(visible))
        #expect(table.view(atColumn: 0, row: 5_000, makeIfNecessary: false) == nil)
    }

    private func button(_ label: String, in view: NSView) -> NSButton? {
        descendants(view).compactMap { $0 as? NSButton }.first {
            !$0.isHidden && ($0.title == label || $0.accessibilityLabel() == label)
        }
    }

    private func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }

    private func makeWindow(_ content: NSView) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 540), styleMask: .borderless,
                              backing: .buffered, defer: false)
        window.contentView = content
        return window
    }
}

@MainActor
private final class PeekTestAPI: EditorAPI {
    let doc = "sample.swift"
    let draft: String
    let base: String

    init(draft: String = "new one\nkeep\nnew two\n", base: String = "old one\nkeep\nold two\n") {
        self.draft = draft
        self.base = base
    }

    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        let path = fields["doc"] as? String ?? doc
        switch op {
        case "state": return ["seq": 1, "docs": [], "threads": [], "views": []]
        case "read": return ["doc": path, "title": path, "text": draft, "rev": 1, "dirty": false]
        case "gitBase": return ["state": "text", "prefix": "", "text": base]
        default: return [:]
        }
    }
}
