import AppKit
import Testing
@testable import Editor

@MainActor
private final class SavePanelFixture: WorkspaceSaveChoosing {
    var target: WorkspaceSaveTarget?
    var requests: [(root: String, doc: String, title: String)] = []

    init(target: WorkspaceSaveTarget?) { self.target = target }

    func make(_ root: String, _ doc: String, _ title: String) -> any WorkspaceSaveChoosing {
        requests.append((root, doc, title))
        return self
    }

    func choose(in window: NSWindow) async throws -> WorkspaceSaveTarget? { target }
    func cancel() {}
}

@MainActor
@Suite(.serialized)
struct WorkspaceScreenTests {
    private func children<T: NSView>(_ root: NSView, _ type: T.Type) -> [T] {
        ((root as? T).map { [$0] } ?? []) + root.subviews.flatMap { children($0, type) }
    }
    private func click(_ view: NSView, label: String) throws {
        let button = try #require(children(view, NSButton.self).first { $0.accessibilityLabel() == label || $0.title == label })
        #expect(button.isEnabled)
        button.performClick(nil)
    }
    private func eventually(_ predicate: () -> Bool) async throws {
        let clock = ContinuousClock(); let deadline = clock.now.advanced(by: .seconds(2))
        while !predicate(), clock.now < deadline { await Task.yield() }
        try #require(predicate())
    }
    private func window(_ screen: WorkspaceScreen, width: CGFloat) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0,y: 0,width: width,height: 520), styleMask: [.borderless],backing: .buffered,defer: false)
        window.contentView = screen.view
        screen.view.layoutSubtreeIfNeeded()
        return window
    }

    private func pointer(_ type: NSEvent.EventType, x: CGFloat, y: CGFloat = 200, in window: NSWindow, clicks: Int = 1) throws -> NSEvent {
        try #require(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: y), modifierFlags: [], timestamp: 0,
                                        windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: clicks, pressure: 1))
    }
    private func resize(_ window: NSWindow, _ screen: WorkspaceScreen, width: CGFloat) {
        window.setContentSize(NSSize(width: width, height: 520))
        screen.view.layoutSubtreeIfNeeded()
    }

    @Test func diffMenusUseTheClickedTabAndRejectAnOldStatusTarget() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.baseText = "let old = 1\nreturn 3"
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 820)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let first = try #require(screen.currentEditor)
        try await eventually { first.comparison?.hunks.count == 1 }
        let status = try #require(children(screen.view, WorkspaceButton.self).first { $0.accessibilityLabel() == "Show Diff" })
        let event = try pointer(.rightMouseDown, x: 0, in: window)
        func item(_ id: String, in menu: NSMenu) throws -> NSMenuItem {
            try #require(menu.items.first { $0.representedObject as? String == id })
        }
        let original = try #require(status.menu(for: event))
        #expect(original.items.compactMap { $0.representedObject as? String } == ["git.toggleDiff", "change.next", "change.previous", "git.showChanges"])
        #expect(original.items.map(\.isSeparatorItem) == [false, true, false, false, false])
        let show = try item("git.showChanges", in: original)
        for _ in 0..<2 {
            original.performActionForItem(at: original.index(of: show))
            #expect(screen.registry.command("view.git")?.isOn?() == true)
        }
        try await screen.open("b.swift")
        let second = try #require(screen.currentEditor)
        original.performActionForItem(at: try original.index(of: item("git.toggleDiff", in: original)))
        #expect(screen.currentSourceEditor === second)

        let tab = try tab(api.primary, in: screen.view)
        let tabMenu = try #require(tab.menu(for: event))
        let enter = try item("git.toggleDiff", in: tabMenu)
        #expect(enter.title == "Show Diff   cmd+option+Y")
        tabMenu.performActionForItem(at: tabMenu.index(of: enter))
        #expect(screen.currentEditor === first && screen.currentSourceEditor == nil)
        let diffMenu = try #require(status.menu(for: event))
        #expect(try item("git.toggleDiff", in: diffMenu).title == "Show Source   cmd+option+Y")
        let exitMenu = try #require(tab.menu(for: event))
        let exit = try item("git.toggleDiff", in: exitMenu)
        #expect(exit.title == "Show Source   cmd+option+Y")
        exitMenu.performActionForItem(at: exitMenu.index(of: exit))
        #expect(screen.currentSourceEditor === first)
    }

    @Test func sidebarWidthKeepsAUsableStageAndReturnsToTheChosenWidth() {
        #expect(WorkspaceLayout.sidebar(chosen: nil, pane: 900) == 288)
        #expect(WorkspaceLayout.sidebar(chosen: 438, pane: 900) == 438)
        #expect(WorkspaceLayout.sidebar(chosen: 438, pane: 600) == 320)
        #expect(WorkspaceLayout.sidebar(chosen: 120, pane: 900) == 200)
        #expect(WorkspaceLayout.sidebar(chosen: 2000, pane: 900) == 620)
        #expect(!WorkspaceLayout.fitsBeside(pane: 479))
        #expect(WorkspaceLayout.fitsBeside(pane: 480))
    }

    @Test func diffCountTogglesTheSameTabAndKeepsSourceNavigationHonest() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.baseText = "let old = 1\nreturn 3"
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 820)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        try await eventually { editor.comparison?.hunks.count == 1 }
        let button = try #require(children(screen.view, WorkspaceButton.self).first { $0.accessibilityLabel() == "Show Diff" })
        #expect(button.title == "1 change" && button.toolTip?.contains("+1 −1") == true)
        button.performClick(nil)
        #expect(screen.currentEditor === editor && screen.currentSourceEditor == nil)
        #expect(tabs(screen.view) == [[api.primary]])
        #expect(button.isOn && button.accessibilityLabel() == "Show Source")
        #expect(screen.registry.command("git.toggleDiff")?.resolvedTitle == "Show Source")
        #expect(screen.registry.command("find.replace")?.isEnabled() == false)
        #expect(screen.registry.run("git.toggleDiff"))
        #expect(screen.currentSourceEditor === editor && !button.isOn)
        #expect(screen.registry.run("git.toggleDiff"))
        try await screen.open(api.primary, line: 2)
        #expect(screen.currentSourceEditor === editor && editor.caretPosition.line == 2)
    }

    @Test func diffStatusFitsTheCommitAndPreservesActionsAndAnUnsentWarning() throws {
        _ = NSApplication.shared
        let chrome = WorkspaceChrome(root: "/project")
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 520),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = chrome
        defer { chrome.clearNotice(); window.contentView = nil }
        func resize(_ width: CGFloat) {
            window.setContentSize(NSSize(width: width, height: 520))
            chrome.layoutSubtreeIfNeeded()
        }
        chrome.setEditorStatus(branch: "main", position: "Line 12, Column 3", compactPosition: "Ln 12, Col 3",
                               indentation: "Spaces: 4", language: "Swift", format: "LF")
        chrome.setStatus("", "Draft", canSave: true)
        chrome.setSessionStatus("Editor session")
        let item = (title: "2 changes vs 1a2b3c4", help: "Show Diff: +2 −1 lines (cmd+option+Y)")
        let commit = "1a2b3c4" + String(repeating: "a", count: 33)
        chrome.setDiffButton(item, showing: false, comparisonCommit: commit)
        resize(760)
        let button = try #require(children(chrome, WorkspaceButton.self).first { $0.accessibilityLabel() == "Show Diff" })
        let foot = try #require(button.superview)
        #expect(button.title == item.title && button.imagePosition == .imageLeading)
        #expect(button.frame.width >= button.fittingSize.width && foot.bounds.contains(button.frame))
        resize(210)
        #expect(button.title == "1a2b3c4" && button.imagePosition == .noImage)
        #expect(button.frame.width >= button.fittingSize.width && foot.bounds.contains(button.frame))
        #expect(button.accessibilityLabel() == "Show Diff" && button.accessibilityValue() as? String == item.title)
        #expect(button.accessibilityHelp()?.contains(item.help) == true && button.toolTip?.contains(item.title) == true)
        var toggles = 0
        var resets = 0
        chrome.onToggleDiff = { toggles += 1 }
        chrome.onContextMenu = { target in
            guard case .diff = target else { return nil }
            let menu = NSMenu()
            menu.addItem(WorkspaceChoice("Compare with Last Commit") { resets += 1 })
            return menu
        }
        button.performClick(nil)
        let menu = try #require(button.menu(for: pointer(.rightMouseDown, x: 80, in: window)))
        let reset = try #require(menu.items.first { $0.title == "Compare with Last Commit" })
        NSApp.sendAction(try #require(reset.action), to: reset.target, from: reset)
        #expect(toggles == 1 && resets == 1)

        let warning = "Send or clear the unsent request before closing Editor."
        chrome.notify(warning)
        let notice = try #require(children(foot, NSTextField.self).first { $0.stringValue == warning })
        let font = try #require(notice.font)
        let noticeWidth = ceil((warning as NSString).size(withAttributes: [.font: font]).width) + 4
        let wrap = try #require(children(foot, WorkspaceButton.self).first { $0.toolTip == "Wrap lines" })
        let fixedWidth = button.frame.minX + (foot.bounds.width - wrap.frame.minX)
        resize(fixedWidth + button.frame.width + noticeWidth + 20)
        #expect(button.title == "1a2b3c4")
        #expect(!notice.isHidden && notice.frame.width >= noticeWidth && !notice.frame.intersects(button.frame))
        chrome.clearNotice()
        resize(760)
        #expect(button.title == item.title)

        chrome.setDiffButton(("1 change", "Show Diff"), showing: false)
        resize(210)
        #expect(button.title == "1 change" && button.imagePosition == .imageLeading)
        #expect(button.frame.width <= foot.bounds.width * 0.29 && foot.bounds.contains(button.frame))
        #expect(button.accessibilityValue() as? String == "1 change" && button.toolTip == "Show Diff")
    }

    @Test func changeCommandsSendWorkspaceAndSourceRequestsToTheSamePolicy() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 820)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        var steps: [(direction: Int, editor: CodeEditor?, line: Int?)] = []
        var activationAllowed = false
        var activationCount = 0
        screen.registerTextCommands(canStepChange: { $0 == nil || $0 === editor },
                                    stepChange: { steps.append(($0, $1, $2)) })
        func key(_ code: UInt16, _ character: String, _ flags: NSEvent.ModifierFlags) throws -> NSEvent {
            try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
                windowNumber: window.windowNumber, context: nil, characters: character,
                charactersIgnoringModifiers: character, isARepeat: false, keyCode: code))
        }
        let down = try key(125, "\u{f701}", [.command, .option])
        let up = try key(126, "\u{f700}", [.command, .option])
        let registry = screen.registry
        for (id, keys) in [("change.next", "cmd+option+down"), ("change.previous", "cmd+option+up")] {
            let chord = try #require(KeyChord(keys))
            #expect(registry.commands.filter { $0.shortcut?.chords.first == chord }.map(\.id) == [id])
            #expect(registry.menu(groups: [[id]]).items.first?.title.hasSuffix(keys) == true)
        }
        #expect(!registry.handle(down, textInput: true, composing: false))
        #expect(!registry.handle(up, textInput: false, composing: true))
        #expect(registry.handle(try key(40, "k", .command), textInput: false, composing: false))
        #expect(!registry.handle(up, textInput: true, composing: false))
        #expect(steps.isEmpty)
        #expect(registry.handle(down, textInput: false, composing: false))
        #expect(registry.handle(up, textInput: false, composing: false))
        #expect(registry.run("change.next"))
        #expect(steps.map(\.direction) == [1, -1, 1])
        #expect(steps.allSatisfy { $0.editor == nil && $0.line == nil })

        let location = editor.textView.menuLocation(in: .gutter, line: 1)
        let target = SourceCommandTarget(editor: editor, location: location, isAvailable: { true }, activate: {
            activationCount += 1
            return activationAllowed
        })
        registry.run("change.previous", at: target)
        #expect(activationCount == 1 && steps.count == 3)
        activationAllowed = true
        #expect(registry.run("change.previous", at: target))
        #expect(activationCount == 2)
        let last = try #require(steps.last)
        #expect(last.direction == -1 && last.editor === editor && last.line == 1)
    }

    @Test func revertingDiffChangesSelectsThePhysicalNeighbourAndKeepsAnEmptyDiff() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.baseText = "old first\nkeep one\nkeep two\nold third\nkeep three\nold last\n"
        api.text = "new first\nkeep one\nnew centre\nsecond added line\nkeep two\nnew third\nkeep three\nnew last\n"
        api.onDisk = api.text
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 818)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        try await eventually { editor.comparison?.hunks.count == 4 }
        let gutter = try #require(editor.textView.onSourceMenu?(editor.textView.menuLocation(in: .gutter, line: 0)))
        let toggle = try #require(gutter.items.first { $0.representedObject as? String == "git.toggleDiff" })
        #expect(toggle.title.hasPrefix("Show Diff"))
        #expect(NSApp.sendAction(try #require(toggle.action), to: toggle.target, from: toggle))
        let stage = try #require(children(screen.view, FileDiffStage.self).first)
        func revert(at index: Int, remaining: Int, selected: Int?) async throws {
            let prior = try #require(editor.comparison)
            stage.showDiff(hunk: prior.hunks[index].id)
            #expect(screen.registry.run("git.revertChange"))
            try await eventually { stage.shownComparison?.hunks.count == remaining }
            let revised = try #require(stage.shownComparison)
            #expect(revised.id != prior.id)
            #expect(stage.selectedHunkID == selected.map { revised.hunks[$0].id })
            #expect(stage.isShowingDiff && screen.currentSourceEditor == nil)
        }
        try await revert(at: 1, remaining: 3, selected: 1)
        #expect(stage.shownComparison?.hunks[1].sourceLine == 3)
        try await revert(at: 2, remaining: 2, selected: 1)
        try await revert(at: 1, remaining: 1, selected: 0)
        try await revert(at: 0, remaining: 0, selected: nil)
        #expect(editor.textView.string == api.baseText)
        #expect(children(stage, NSTextField.self).contains { $0.stringValue == "No changes in this file." })
    }

    @Test func diffKeepsTheCurrentChangeAtItsVisibleOffsetThroughUndoRedoAndDraftRefresh() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.primary = "sample.txt"
        func text(_ version: String) -> String {
            (1...50).map { item in
                "\(version) \(item)\n" + (1...12).map { "context \(item).\($0)\n" }.joined()
            }.joined()
        }
        api.baseText = text("old")
        api.text = text("new")
        api.onDisk = api.text
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 818)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        try await eventually { editor.comparison?.hunks.count == 50 }
        #expect(screen.registry.run("git.toggleDiff"))
        let stage = try #require(children(screen.view, FileDiffStage.self).first)
        let start = try #require(stage.shownComparison)
        stage.showDiff(hunk: start.hunks[29].id)
        screen.view.layoutSubtreeIfNeeded()
        let table = try #require(children(stage, NSTableView.self).first)
        let scroll = try #require(table.enclosingScrollView)
        let clip = scroll.contentView
        let offset: CGFloat = 83
        func selectedY() -> CGFloat { table.convert(table.rect(ofRow: table.selectedRow), to: clip).minY }
        clip.scroll(to: NSPoint(x: 0, y: selectedY() - offset))
        scroll.reflectScrolledClipView(clip)
        let initialOrigin = clip.bounds.minY
        #expect(initialOrigin > clip.bounds.height)

        let oldLine = start.hunks[30].oldLines.lowerBound
        func checkPosition(changes: Int, after previous: UUID) async throws -> UUID {
            try await eventually { stage.shownComparison?.hunks.count == changes && stage.shownComparison?.id != previous }
            screen.view.layoutSubtreeIfNeeded()
            let model = try #require(stage.shownComparison)
            let id = try #require(stage.selectedHunkID)
            #expect(model.hunk(id)?.oldLines.lowerBound == oldLine)
            #expect(abs(selectedY() - clip.bounds.minY - offset) <= 1)
            #expect(clip.bounds.minY > clip.bounds.height && screen.currentSourceEditor == nil)
            return model.id
        }
        func sendEditSelector(_ name: String) throws {
            let responder = try #require(window.firstResponder)
            #expect(responder.tryToPerform(NSSelectorFromString(name), with: nil))
        }

        #expect(screen.registry.run("git.revertChange"))
        let reverted = try await checkPosition(changes: 49, after: start.id)
        try sendEditSelector("undo:")
        let restored = try await checkPosition(changes: 50, after: reverted)
        try sendEditSelector("redo:")
        let redone = try await checkPosition(changes: 49, after: restored)

        try await editor.flush()
        api.text = (1...6).map { "agent insertion \($0)\n" }.joined() + api.text
        api.rev += 1
        try await screen.refreshProjectDrafts([api.primary])
        let agentEdit = try await checkPosition(changes: 49, after: redone)
        #expect(clip.bounds.minY > initialOrigin)

        api.text = (1...5).map { "external insertion \($0)\n" }.joined() + api.text
        api.onDisk = api.text
        api.readAuthor = "Disk"
        api.rev += 1
        try await screen.synchronise()
        _ = try await checkPosition(changes: 49, after: agentEdit)
    }

    @Test func aNewPathOffersDiffButNeverARevertToAnInventedFile() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.baseAbsent = true
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 820)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        try await eventually { editor.comparison?.added == 2 }
        #expect(screen.registry.run("git.toggleDiff"))
        #expect(!screen.registry.run("git.revertChange"))
        #expect(!children(screen.view, NSButton.self).contains { $0.title == "Revert Change" && !$0.isHiddenOrHasHiddenAncestor })
        #expect(editor.textView.string == api.onDisk)
        let empty = CodeEditor(api: api, record: ["doc": "empty.swift", "text": "", "rev": 1, "dirty": false])
        defer { empty.stop() }
        let page = WorkspaceGitPage(editor: empty, revert: { _ in })
        page.install(["state": "text", "prefix": "", "text": ""], editor: empty)
        #expect(page.hasExistingBase && page.stage.onRevertHunk != nil)
        page.install(["state": "absent", "prefix": ""], editor: empty)
        #expect(!page.hasExistingBase && page.stage.onRevertHunk == nil)
    }

    @Test func aRequestedDiffWaitsForTheFirstBaseInsteadOfFallingBackToSource() async throws {
        _ = NSApplication.shared
        let doc: Fields = ["doc": "a.swift", "rev": 1, "dirty": false, "text": "new\n"]
        let editor = CodeEditor(api: WorkspaceFixture(), record: doc)
        defer { editor.stop() }
        let page = WorkspaceGitPage(editor: editor)
        page.showDiff(focus: false)
        #expect(page.stage.isShowingDiff)
        page.install(["state": "text", "prefix": "", "text": "old\n"], editor: editor)
        try await eventually { editor.comparison?.hunks.count == 1 }
        page.update(editor)
        #expect(page.stage.isShowingDiff)
        page.install(["state": "notRepository"], editor: editor)
        #expect(!page.stage.isShowingDiff && !page.offersComparison)
    }

    @Test func previewsReplaceEachOtherAndReturnOrStay() async throws {
        _ = NSApplication.shared
        let suite = "EditorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project", defaults: defaults)
        let window = window(screen, width: 900)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "a.swift")
        let view = screen.view
        // Quick moves through a list: only the last preview stays on show, and escape returns.
        screen.showTransient("b.swift", line: nil)
        screen.showTransient("sample.swift", line: 2)
        screen.endTransient(commit: false)
        try await eventually { self.tabs(view) == [["a.swift"]] && screen.currentEditor?.doc == "a.swift" }
        // A kept preview stays open and on show.
        screen.showTransient("b.swift", line: nil)
        screen.endTransient(commit: true)
        try await eventually { self.tabs(view) == [["a.swift", "b.swift"]] && screen.currentEditor?.doc == "b.swift" }
        #expect(screen.openDocuments == ["a.swift", "b.swift"])
        // A preview of a tab that was already open leaves it open.
        screen.showTransient("a.swift", line: nil)
        screen.endTransient(commit: false)
        try await eventually { self.tabs(view) == [["a.swift", "b.swift"]] && screen.currentEditor?.doc == "b.swift" }
    }

    @Test func draggedSidebarWidthSurvivesNarrowPanesHidingAndRelaunch() async throws {
        _ = NSApplication.shared
        let suite = "EditorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project", defaults: defaults)
        let window = window(screen, width: 900)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: nil)
        try await screen.open("sample.swift")
        let view = screen.view
        view.layoutSubtreeIfNeeded()
        let edge = try #require(children(view, WorkspaceDivider.self).first { $0.accessibilityLabel() == "Sidebar width" })
        let source = try #require(children(view, CodeTextView.self).first)
        #expect(edge.position == 288)
        #expect(window.makeFirstResponder(source))
        source.setSelectedRange(NSRange(location: 4, length: 2))

        edge.mouseDown(with: try pointer(.leftMouseDown, x: 290, in: window))
        edge.mouseDragged(with: try pointer(.leftMouseDragged, x: 422, in: window))
        #expect(edge.position == 420)
        #expect(source.enclosingScrollView?.frame.width == 475)
        edge.mouseDragged(with: try pointer(.leftMouseDragged, x: 2000, in: window))
        #expect(edge.position == 620)
        edge.mouseDragged(with: try pointer(.leftMouseDragged, x: -50, in: window))
        #expect(edge.position == 200)
        edge.mouseDragged(with: try pointer(.leftMouseDragged, x: 422, in: window))
        edge.mouseUp(with: try pointer(.leftMouseUp, x: 422, in: window))
        #expect(edge.position == 420)
        #expect(window.firstResponder === source)
        #expect(source.selectedRange() == NSRange(location: 4, length: 2))

        resize(window, screen, width: 600)
        #expect(edge.position == 320)
        resize(window, screen, width: 440)
        #expect(edge.isHidden)
        #expect(source.isHiddenOrHasHiddenAncestor)
        resize(window, screen, width: 900)
        #expect(edge.position == 420)
        #expect(!source.isHiddenOrHasHiddenAncestor)

        #expect(screen.registry.run("view.sidebar"))
        #expect(edge.isHidden)
        #expect(source.enclosingScrollView?.frame.width == 900)
        #expect(screen.registry.run("view.sidebar"))
        #expect(edge.position == 420)

        let next = WorkspaceScreen(api: WorkspaceFixture(), root: "/project", defaults: defaults)
        let nextWindow = self.window(next, width: 900)
        defer { next.stop(); nextWindow.orderOut(nil) }
        try await next.start(file: nil)
        next.view.layoutSubtreeIfNeeded()
        let nextEdge = try #require(children(next.view, WorkspaceDivider.self).first { $0.accessibilityLabel() == "Sidebar width" })
        #expect(nextEdge.position == 420)

        // A double-click fits the sidebar to its longest name, within the limits.
        nextEdge.mouseDown(with: try pointer(.leftMouseDown, x: 421, in: nextWindow, clicks: 2))
        #expect(nextEdge.position == 200)
        #expect(defaults.double(forKey: "sidebarWidth") == 200)
    }

    private func tabs(_ view: NSView) -> [[String]] {
        children(view, WorkspaceGroupView.self).filter { !$0.isHiddenOrHasHiddenAncestor }.sorted { $0.frame.minX < $1.frame.minX }.map { group in
            children(group, WorkspaceTabView.self).sorted { $0.frame.minX < $1.frame.minX }.map { $0.accessibilityLabel() ?? "" }
        }
    }
    private func tab(_ label: String, in view: NSView) throws -> WorkspaceTabView {
        try #require(children(view, WorkspaceGroupView.self).flatMap { children($0, WorkspaceTabView.self) }.first { $0.accessibilityLabel() == label })
    }
    /// Presses a tab and moves the pointer to a window point. The caller releases it.
    private func drag(_ tab: WorkspaceTabView, to point: NSPoint, in window: NSWindow) throws {
        let box = tab.convert(tab.bounds, to: nil)
        tab.mouseDown(with: try pointer(.leftMouseDown, x: box.midX, y: box.midY, in: window))
        tab.mouseDragged(with: try pointer(.leftMouseDragged, x: (box.midX + point.x) / 2, y: (box.midY + point.y) / 2, in: window))
        tab.mouseDragged(with: try pointer(.leftMouseDragged, x: point.x, y: point.y, in: window))
    }

    @Test func tabsChangePlaceAndSideWithThePointerWhileAnAgentPublishes() async throws {
        _ = NSApplication.shared
        let suite = "EditorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project", defaults: defaults)
        let window = window(screen, width: 900)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "a.swift")
        try await screen.open("b.swift")
        try await screen.open("sample.swift")
        let view = screen.view
        view.layoutSubtreeIfNeeded()
        #expect(tabs(view) == [["a.swift", "b.swift", "sample.swift"]])
        let source = try #require(children(view, CodeTextView.self).first { !$0.isHiddenOrHasHiddenAncestor })
        #expect(window.makeFirstResponder(source))
        source.setSelectedRange(NSRange(location: 4, length: 2))

        // The selected tab moves to the front. A composed tab arrives during the drag.
        let moved = try tab("sample.swift", in: view)
        let stripY = moved.convert(moved.bounds, to: nil).midY
        try drag(moved, to: NSPoint(x: 2, y: stripY), in: window)
        api.publishTab()
        try await screen.synchronise()
        moved.mouseUp(with: try pointer(.leftMouseUp, x: 2, y: stripY, in: window))
        #expect(tabs(view) == [["sample.swift", "a.swift", "b.swift", "Composed tab: Result"]])
        #expect(window.firstResponder === source)
        #expect(source.selectedRange() == NSRange(location: 4, length: 2))

        // A tab dropped on the right part of the page takes the right side of the stage. A wide
        // sidebar gives way to the second side.
        #expect(screen.registry.run("view.files"))
        let edge = try #require(children(view, WorkspaceDivider.self).first { $0.accessibilityLabel() == "Sidebar width" })
        edge.mouseDown(with: try pointer(.leftMouseDown, x: 288, in: window))
        edge.mouseDragged(with: try pointer(.leftMouseDragged, x: 500, in: window))
        edge.mouseUp(with: try pointer(.leftMouseUp, x: 500, in: window))
        #expect(edge.position == 500)
        let other = try tab("b.swift", in: view)
        try drag(other, to: NSPoint(x: 860, y: 200), in: window)
        other.mouseUp(with: try pointer(.leftMouseUp, x: 860, y: 200, in: window))
        try await eventually { self.tabs(view) == [["sample.swift", "a.swift", "Composed tab: Result"], ["b.swift"]] }
        #expect(edge.position == 446)

        // A location in a composed tab shows its file on the other side, so the tab stays on show.
        try click(view, label: "Composed tab: Result")
        try await eventually { self.children(view, NSButton.self).contains { $0.accessibilityLabel() == "Open sample.swift:2" } }
        try click(view, label: "Open sample.swift:2")
        try await eventually { self.tabs(view) == [["a.swift", "Composed tab: Result"], ["b.swift", "sample.swift"]] }
        #expect(children(view, NSButton.self).contains { $0.accessibilityLabel() == "Open sample.swift:2" && !$0.isHiddenOrHasHiddenAncestor })
        #expect(!source.isHiddenOrHasHiddenAncestor)

        // A side goes away with its last tab.
        try click(view, label: "Close sample.swift")
        try await eventually { self.tabs(view) == [["a.swift", "Composed tab: Result"], ["b.swift"]] }
        try click(view, label: "Close b.swift")
        try await eventually { self.tabs(view) == [["a.swift", "Composed tab: Result"]] }
        view.layoutSubtreeIfNeeded()
        #expect(edge.position == 500)
        #expect(await screen.prepareToClose())
    }

    @Test func sourceMenuEditsTheClickedLineWithoutChangingAnotherGroupsSelection() async throws {
        _ = NSApplication.shared
        let suite = "EditorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project", defaults: defaults)
        let window = window(screen, width: 1_200)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let clicked = try #require(screen.currentEditor)
        screen.chooseArrangement(.rows2)
        try await screen.open("b.swift", awayFrom: "doc:sample.swift")
        let active = try #require(screen.currentEditor)
        #expect(clicked !== active)
        let source = clicked.textView
        screen.view.layoutSubtreeIfNeeded()
        source.prepareVisibleText()
        let selection = NSRange(location: 0, length: 3)
        source.setSelectedRange(selection)
        active.textView.setSelectedRange(selection)
        let priorActiveText = active.textView.string

        let secondLine = source.contents(of: 1)
        let row = try #require(source.caretRect(at: secondLine.location))
        let blank = source.convert(NSPoint(x: source.visibleRect.maxX - 40, y: row.midY), to: nil)
        let first = try #require(source.caretRect(at: selection.location))
        let inside = source.convert(NSPoint(x: first.minX + 1, y: first.midY), to: nil)
        let responder = window.firstResponder
        _ = try #require(source.menu(for: pointer(.rightMouseDown, x: inside.x, y: inside.y, in: window)))
        #expect(source.selectedRange() == selection)
        let gutter = clicked.scroll.gutter
        let gutterPoint = gutter.convert(NSPoint(x: gutter.bounds.midX, y: gutter.convert(row, from: source).midY), to: nil)
        let gutterMenu = try #require(gutter.menu(for: pointer(.rightMouseDown, x: gutterPoint.x, y: gutterPoint.y, in: window)))
        #expect(source.selectedRange() == selection)
        let minimap = clicked.scroll.minimap
        let minimapPoint = minimap.convert(NSPoint(x: minimap.bounds.midX, y: 10), to: nil)
        let minimapMenu = try #require(minimap.menu(for: pointer(.rightMouseDown, x: minimapPoint.x, y: minimapPoint.y, in: window)))
        #expect(source.selectedRange() == selection)
        let textMenu = try #require(source.menu(for: pointer(.rightMouseDown, x: blank.x, y: blank.y, in: window)))
        func item(_ id: String, in menu: NSMenu) throws -> NSMenuItem {
            try #require(menu.items.first { $0.representedObject as? String == id })
        }
        #expect(source.selectedRange() == NSRange(location: NSMaxRange(secondLine), length: 0))
        #expect(active.textView.selectedRange() == selection)
        #expect(window.firstResponder === responder)
        #expect(screen.currentEditor === active)
        #expect(!textMenu.allowsContextMenuPlugIns)
        #expect((textMenu.items.first as? WorkspaceChoice)?.contextWindow === window)
        let paneMenu = try #require(screen.chrome.onPaneMenu?())
        #expect(!paneMenu.allowsContextMenuPlugIns)
        #expect(paneMenu.items.last?.isSeparatorItem == false)
        #expect((paneMenu.items.first as? WorkspaceChoice)?.contextWindow === window)
        #expect(textMenu.items.prefix(2).compactMap { $0.representedObject as? String } == ["collaboration.ask", "collaboration.addNote"])
        let copyPath = try #require(textMenu.item(withTitle: "Copy Path"))
        let paths = try #require(copyPath.submenu)
        #expect(paths.items.map(\.title) == ["Relative Path", "Full Path", "Reference"])
        let fileGroup = textMenu.items.dropFirst(textMenu.index(of: copyPath)).prefix { !$0.isSeparatorItem }
        #expect(fileGroup.last?.representedObject as? String == "git.fileHistory")
        #expect(gutterMenu.item(withTitle: "File History") == nil)
        #expect(screen.registry.command("file.copyPath")?.title == "Copy Path")
        #expect(screen.registry.command("file.copyRelativePath")?.title == "Copy Relative Path")
        #expect(screen.registry.command("file.copyReference")?.title == "Copy Reference")
        let go = try #require(textMenu.items.first { $0.title == "Go to" }?.submenu)
        #expect(try item("go.line", in: go).isEnabled)
        let edit = try #require(textMenu.items.first { $0.title == "Edit" }?.submenu)
        #expect(try item("find.replace", in: edit).isEnabled)
        #expect(!textMenu.items.contains { ["git.showChange", "git.revertChange"].contains($0.representedObject as? String ?? "") })
        #expect(try item("collaboration.addNote", in: gutterMenu).title == "Add Note on Line…")
        #expect(try item("line.copy", in: gutterMenu).isEnabled)
        let gutterPaths = try #require(gutterMenu.item(withTitle: "Copy Path")?.submenu)
        #expect(gutterPaths.items.map(\.title) == ["Relative Path", "Full Path", "Reference"])
        #expect(try item("file.copyReference", in: gutterPaths).isEnabled)
        let minimapIDs = minimapMenu.items.compactMap { $0.representedObject as? String }
        #expect(minimapIDs == ["view.minimap", "collaboration.paneNote"] ||
            minimapIDs == ["view.minimap", "git.toggleDiff", "collaboration.paneNote"])
        for (id, title, menu) in [("view.lineNumbers", "Line Numbers", gutterMenu),
                                   ("view.gitGutter", "Change Marks", gutterMenu),
                                   ("view.foldButtons", "Fold Buttons", gutterMenu),
                                   ("view.minimap", "Minimap", minimapMenu)] {
            let setting = try item(id, in: menu)
            let command = try #require(screen.registry.command(id))
            #expect(setting.title == title)
            #expect(setting.state == (command.isOn?() == true ? .on : .off))
            #expect(command.caption == "View: Toggle \(title)")
        }
        #expect(!textMenu.items.contains { $0.title == "Speech" || $0.title.hasPrefix("Look Up") })
        let comment = try item("text.lineComment", in: textMenu)
        #expect(comment.isEnabled)
        #expect(comment.title == "Toggle Comment   cmd+/")
        #expect(NSApp.sendAction(try #require(comment.action), to: comment.target, from: comment))
        #expect(source.string.hasSuffix("\n// return 3"))
        let end = NSRange(location: source.source.length, length: 0)
        #expect(source.selectedRange() == end)
        #expect(active.textView.string == priorActiveText)
        #expect(active.textView.selectedRange() == selection)

        let findMenu = try #require(source.menu(for: pointer(.rightMouseDown, x: blank.x, y: blank.y, in: window)))
        let find = try item("find.find", in: findMenu)
        #expect(NSApp.sendAction(try #require(find.action), to: find.target, from: find))
        #expect(screen.currentEditor === clicked)
        let findField = try #require(children(screen.view, NSTextField.self).first {
            $0.accessibilityLabel() == "Find in this file" && !$0.isHiddenOrHasHiddenAncestor
        })
        #expect(findField.stringValue.isEmpty)
        #expect(source.selectedRange() == end)
    }

    @Test func sourceFileHistoryTargetsTheClickedEditorAndRejectsStaleAndScratchTargets() async throws {
        _ = NSApplication.shared
        let suite = "EditorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project", defaults: defaults)
        let window = window(screen, width: 1_200)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let clicked = try #require(screen.currentEditor)
        screen.chooseArrangement(.rows2)
        try await screen.open("b.swift", awayFrom: "doc:\(api.primary)")
        let active = try #require(screen.currentEditor)
        #expect(clicked !== active)
        let location = SourceMenuLocation(area: .text, line: 0, insertion: 0, selection: [], anchor: nil)
        let oldMenu = try #require(clicked.onSourceMenu?(location))
        let oldHistory = try #require(oldMenu.item(withTitle: "File History"))
        clicked.textView.insertText("// ", replacementRange: NSRange(location: 0, length: 0))
        let recent = screen.registry.recent
        #expect(NSApp.sendAction(try #require(oldHistory.action), to: oldHistory.target, from: oldHistory))
        #expect(screen.registry.recent == recent)
        #expect(api.historyDocuments.isEmpty)

        let menu = try #require(clicked.onSourceMenu?(location))
        let history = try #require(menu.item(withTitle: "File History"))
        #expect(history.representedObject as? String == "git.fileHistory")
        #expect(NSApp.sendAction(try #require(history.action), to: history.target, from: history))
        try await eventually { api.historyDocuments == [api.primary] }
        #expect(screen.currentEditor === active)

        #expect(screen.registry.run("file.newScratch"))
        try await eventually { screen.currentEditor?.doc == api.scratch }
        let scratch = try #require(screen.currentEditor)
        let scratchMenu = try #require(scratch.onSourceMenu?(location))
        #expect(scratchMenu.item(withTitle: "File History") == nil)
        #expect(api.historyDocuments == [api.primary])
    }

    @Test func filesMenuOpensFileHistoryAndPreviewsItsCommitReadOnly() async throws {
        _ = NSApplication.shared
        let suite = "EditorTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let api = WorkspaceFixture()
        let commit = String(repeating: "a", count: 40)
        api.historyCommit = commit
        let screen = WorkspaceScreen(api: api, root: "/project", defaults: defaults)
        let window = window(screen, width: 1_200)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "active.swift")
        #expect(screen.currentEditor?.doc == "active.swift")
        screen.command("files")
        screen.view.layoutSubtreeIfNeeded()
        let outline = try #require(children(screen.view, NSOutlineView.self).first {
            $0.accessibilityLabel() == "Project results" && !$0.isHiddenOrHasHiddenAncestor
        })
        func fileRow() -> Int? {
            (0..<outline.numberOfRows).first { row in
                guard let node = outline.item(atRow: row) as? NavigatorNode else { return false }
                return node.kind == .file && node.path == api.primary
            }
        }
        try await eventually { fileRow() != nil }
        let clickedRow = try #require(fileRow())
        let rect = outline.rect(ofRow: clickedRow)
        let point = outline.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
        let menu = try #require(outline.menu(for: pointer(.rightMouseDown, x: point.x, y: point.y, in: window)))
        let history = try #require(menu.item(withTitle: "File History"))
        #expect(NSApp.sendAction(try #require(history.action), to: history.target, from: history))
        try await eventually { outline.accessibilityLabel() == "Commits" && outline.numberOfRows == 1 }
        #expect(api.historyDocuments == [api.primary])
        outline.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        let enter = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        outline.keyDown(with: enter)
        try await eventually {
            self.children(screen.view, FileDiffStage.self).contains { $0.shownComparison?.added == 1 }
        }
        let stage = try #require(children(screen.view, FileDiffStage.self).first { $0.shownComparison?.added == 1 })
        #expect(stage.onRevertHunk == nil && stage.onShowSource == nil)
        #expect(screen.currentEditor == nil)
        #expect(children(screen.view, WorkspaceTabView.self).contains { $0.isChosen && $0.item.key == "commit:\(commit):\(api.primary)" })
    }

    @Test func workingDiffLineActionsUseTheClickedDraftAnchorWithoutMovingTheCaret() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.baseText = "old heading\n  👋🏽 context\nold tail\n"
        api.text = "new heading\nadded line\n  👋🏽 context\nnew tail\n"
        api.onDisk = api.text
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 950)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        try await eventually { editor.comparison?.hunks.count == 2 }
        let source = editor.textView
        let caret = NSRange(location: 1, length: 0)
        source.setSelectedRange(caret)
        var asks: [TrackedDraftRange] = [], notes: [Fields] = []
        editor.onAsk = { asks.append($0) }
        editor.onNote = { notes.append($0) }
        #expect(screen.registry.run("git.toggleDiff"))
        screen.view.layoutSubtreeIfNeeded()
        let stage = try #require(children(screen.view, FileDiffStage.self).first)
        let table = try #require(children(stage, NSTableView.self).first)
        let model = try #require(stage.shownComparison)
        let firstHunk = stage.selectedHunkID
        let ask = "collaboration.ask", note = "collaboration.addNote"
        let viewRows = FileDiffRows(model)
        let contextRow = try #require((0..<viewRows.count).first {
            guard case .line(let row) = viewRows[$0] else { return false }
            return row.kind == .context && row.newLine == 2 && row.oldLine == 1
        })
        func menu(at row: Int) throws -> NSMenu {
            let rect = table.rect(ofRow: row)
            let point = table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
            return try #require(table.menu(for: pointer(.rightMouseDown, x: point.x, y: point.y, in: window)))
        }
        func index(_ id: String, in menu: NSMenu) throws -> Int {
            try #require(menu.items.firstIndex { $0.representedObject as? String == id })
        }
        let context = try menu(at: contextRow)
        let askIndex = try index(ask, in: context)
        let noteIndex = try index(note, in: context)
        #expect(context.items[askIndex].title.hasPrefix("Ask About Line…"))
        #expect(context.items[noteIndex].title == "Add Note on Line…")
        let removed = try menu(at: 0)
        let added = try menu(at: 1)
        for menu in [removed, added] {
            #expect(!menu.items.contains { $0.title.hasPrefix("Ask About Line…") || $0.representedObject as? String == note })
            #expect(menu.items.contains { $0.representedObject as? String == "git.revertChange" })
        }
        source.isEditable = false
        #expect(try menu(at: contextRow).items.allSatisfy { ![ask, note].contains($0.representedObject as? String ?? "") })
        context.performActionForItem(at: askIndex)
        context.performActionForItem(at: noteIndex)
        #expect(asks.isEmpty && notes.isEmpty)
        source.isEditable = true

        context.performActionForItem(at: noteIndex)
        try await eventually { notes.count == 1 }
        #expect(stage.isShowingDiff && stage.selectedHunkID == firstHunk && source.selectedRange() == caret)
        context.performActionForItem(at: askIndex)
        #expect(!stage.isShowingDiff && source.selectedRange() == caret)
        let span = try #require(asks.first)
        let asked = try await editor.requestAnchor(span)
        let clicked = (api.text as NSString).range(of: "  👋🏽 context")
        for anchor in [asked, try #require(notes.first)] {
            #expect(anchor["doc"] as? String == api.primary)
            #expect(anchor["rev"] as? Int == api.rev)
            #expect(anchor["start"] as? Int == clicked.location && anchor["end"] as? Int == NSMaxRange(clicked))
        }

        #expect(screen.registry.run("git.toggleDiff"))
        screen.view.layoutSubtreeIfNeeded()
        #expect(stage.shownComparison?.id == model.id)
        context.performActionForItem(at: askIndex)
        context.performActionForItem(at: noteIndex)
        #expect(stage.isShowingDiff && asks.count == 1 && notes.count == 1)
        let currentMenu = try menu(at: contextRow)
        let currentAsk = try index(ask, in: currentMenu)
        let currentNote = try index(note, in: currentMenu)
        source.insertText("inserted\n", replacementRange: NSRange(location: 0, length: 0))
        currentMenu.performActionForItem(at: currentAsk)
        currentMenu.performActionForItem(at: currentNote)
        try await eventually { editor.comparison?.id != nil && editor.comparison?.id != model.id }
        #expect(stage.isShowingDiff && asks.count == 1 && notes.count == 1)
    }

    @Test func textNoteReceivesReplyAndDraftWithoutOpeningTheComposedTab() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api,root: "/project")
        let window = window(screen, width: 410)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let view = screen.view
        let source = try #require(children(view, CodeTextView.self).first)
        #expect(source.enclosingScrollView?.frame.width == 410)
        #expect(api.treeReads == 0)
        let selected = NSRange(location: 4,length: 2)
        source.insertText("👋🏽", replacementRange: selected)
        let range = (source.string as NSString).range(of: "👋🏽")
        view.layoutSubtreeIfNeeded()
        source.prepareVisibleText()
        let caret = try #require(source.caretRect(at: range.location))
        let point = source.convert(NSPoint(x: caret.minX + 1, y: caret.midY), to: nil)
        let event = try pointer(.rightMouseDown, x: point.x, y: point.y, in: window)
        let noteItem = try #require(source.menu(for: event)?.items.first { $0.representedObject as? String == "collaboration.addNote" })
        let selector = try #require(noteItem.action)
        #expect(NSApp.sendAction(selector, to: noteItem.target, from: noteItem))
        try await eventually { self.children(view, NSTextView.self).contains { $0.accessibilityLabel() == "Note" } }
        let note = try #require(children(view, NSTextView.self).first { $0.accessibilityLabel() == "Note" })
        note.insertText("Use this greeting", replacementRange: NSRange(location: 0,length: 0))
        let picker = try #require(children(view, NSPopUpButton.self).first)
        try await eventually { picker.itemArray.contains { $0.representedObject as? String == api.member } }
        picker.select(picker.itemArray.first { $0.representedObject as? String == api.member })
        let pickerAction = try #require(picker.action)
        #expect(NSApp.sendAction(pickerAction, to: picker.target, from: picker))
        try click(view, label: "Send Request")
        try await eventually { api.sent == api.member }
        #expect(api.quote == "👋🏽")
        #expect(api.anchor["rev"] as? Int == 2)
        api.agentUpdate()
        try await screen.synchronise()
        try await eventually { self.children(view,NSTextField.self).contains { $0.stringValue == "Updated the greeting." } }
        #expect(children(view,NSTextField.self).contains { $0.stringValue == "👋🏽" })
        #expect(source.string == api.text)
        #expect(screen.registry.run("view.notes"))
        #expect(window.makeFirstResponder(source))
        let responder = window.firstResponder
        try await screen.synchronise()
        #expect(window.firstResponder === responder)
        #expect(!source.isHiddenOrHasHiddenAncestor)
        try click(view, label: "Composed tab: Result")
        try await eventually { self.children(view,NSButton.self).contains { $0.accessibilityLabel() == "Open sample.swift:2" } }
        try click(view, label: "Open sample.swift:2")
        try await eventually { !source.isHiddenOrHasHiddenAncestor && source.superview?.window === window }
        #expect(source.selectedRange().location == (api.text as NSString).range(of: "return").location)
        #expect(await screen.prepareToClose())
    }

    @Test func newScratchSavesToThePathChosenInTheSavePanel() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let panel = SavePanelFixture(target: .init(path: "Notes/greeting.txt", replacement: nil))
        let screen = WorkspaceScreen(api: api, root: "/project", makeSavePanel: panel.make)
        let window = window(screen, width: 400)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: nil)
        #expect(api.treeReads == 1)
        #expect(screen.registry.run("file.newScratch"))
        try await eventually { self.children(screen.view, CodeTextView.self).first != nil }
        let text = try #require(children(screen.view, CodeTextView.self).first)
        text.insertText("A native draft",replacementRange: NSRange(location:0,length:0))
        screen.view.layoutSubtreeIfNeeded()
        let top = text.convert(text.bounds, to: screen.view).minY
        #expect(screen.registry.run("file.save"))
        try await eventually { api.savedPath == "Notes/greeting.txt" && self.children(screen.view, NSButton.self).contains { $0.accessibilityLabel() == "Notes/greeting.txt" } }
        #expect(api.savedText == "A native draft")
        #expect(panel.requests.first?.root == "/project")
        #expect(panel.requests.first?.doc.hasPrefix("scratch:") == true)
        // The confirmation takes the status line; the source keeps its place.
        screen.view.layoutSubtreeIfNeeded()
        #expect(children(screen.view, NSTextField.self).contains { $0.stringValue == "Saved Notes/greeting.txt." })
        #expect(text.convert(text.bounds, to: screen.view).minY == top)
        #expect(await screen.prepareToClose())
    }

    @Test func saveAsReplacesAnOpenCleanDestinationWithoutADuplicateTab() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let panel = SavePanelFixture(target: .init(path: "destination.swift", replacement: "confirmed"))
        let screen = WorkspaceScreen(api: api, root: "/project", makeSavePanel: panel.make)
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "destination.swift")
        try await screen.open("sample.swift")
        let editor = try #require(screen.currentEditor)
        #expect(screen.registry.run("file.saveAs"))
        try await eventually { screen.openDocuments == ["destination.swift"] }
        #expect(screen.currentEditor === editor)
        #expect(panel.requests.first?.doc == "sample.swift")
        #expect(api.savedReplacement == "confirmed")
        #expect(api.savedText == api.text)
    }

    @Test func editedPreviewStaysWhenAnotherPreviewOpens() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 900)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "a.swift")
        screen.previewFromTree("b.swift")
        try await eventually { screen.currentEditor?.doc == "b.swift" }
        let first = try tab("b.swift", in: screen.view)
        #expect(first.item.preview)
        screen.previewFromTree("sample.swift")
        try await eventually { screen.currentEditor?.doc == "sample.swift" }
        #expect(screen.openDocuments == ["a.swift", "sample.swift"])
        let edited = try #require(screen.currentEditor)
        edited.textView.insertText("// local\n", replacementRange: NSRange(location: 0, length: 0))
        #expect(!(try tab("sample.swift", in: screen.view)).item.preview)
        screen.previewFromTree("b.swift")
        try await eventually { screen.currentEditor?.doc == "b.swift" }
        #expect(screen.openDocuments == ["a.swift", "sample.swift", "b.swift"])
    }

    @Test func selectedTabStaysClearOfTheAddButtonAfterAResize() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 920)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: nil)
        for doc in ["app.swift", "palette.swift", "README.md", "workspace.ts", "settings.yml"] { try await screen.open(doc) }
        resize(window, screen, width: 590)
        let group = try #require(children(screen.view, WorkspaceGroupView.self).first)
        let add = try #require(children(group.strip, WorkspaceButton.self).first { $0.accessibilityLabel() == "New scratch (cmd+N)" })
        let tab = try tab("settings.yml", in: screen.view)
        let visible = tab.convert(tab.bounds, to: group.strip)
        #expect(visible.minX >= 0)
        #expect(visible.maxX <= add.frame.minX)
    }

    @Test func chosenGridRestoresGroupsCaretScrollAndSkipsMissingFiles() async throws {
        _ = NSApplication.shared
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let files = WorkspaceFiles(layout: folder.appendingPathComponent("workspace.json"))
        let api = WorkspaceFixture()
        api.text = (0..<200).map { "let value\($0) = \($0)\n" }.joined()
        let screen = WorkspaceScreen(api: api, root: "/project", files: files)
        let firstWindow = window(screen, width: 1100)
        try await screen.start(file: "a.swift")
        try await screen.open("sample.swift")
        screen.chooseArrangement(.grid)
        #expect(screen.registry.run("layout.moveToGroup4"))
        #expect(screen.currentEditor?.doc == "sample.swift")
        #expect(Set(children(screen.view, WorkspaceGroupView.self).map(\.frame.minY)).count == 2)
        let editor = try #require(screen.currentEditor)
        screen.chrome.splitWeights = [0.35, 0.55]
        screen.view.layoutSubtreeIfNeeded()
        editor.go(line: 75)
        let selected = editor.textView.selectedRange()
        let scroll = editor.scroll.contentView.bounds.origin.y
        #expect(scroll > 0)
        #expect(await screen.prepareToClose())
        screen.stop(); firstWindow.orderOut(nil)
        let saved = try SessionLayout.read(try #require(files.layout))
        #expect(saved.arrangement == .grid)
        #expect(saved.active == saved.groups[3].id)
        #expect(saved.positions["doc:sample.swift"]?.selections.first?.location == selected.location)
        api.missing.insert("a.swift")
        let restored = WorkspaceScreen(api: api, root: "/project", files: files)
        let secondWindow = window(restored, width: 1100)
        defer { restored.stop(); secondWindow.orderOut(nil) }
        try await restored.start(file: nil)
        #expect(restored.openDocuments == ["sample.swift"])
        let source = try #require(restored.currentEditor)
        #expect(source.textView.selectedRange() == selected)
        let priorViewport = try #require(saved.positions["doc:sample.swift"]?.viewport)
        let restoredViewport = try #require(WorkspacePosition(source).viewport)
        #expect(restoredViewport.character == priorViewport.character)
        #expect(abs(restoredViewport.offset - priorViewport.offset) < 2)
        #expect(restored.chrome.splitWeights == [0.35, 0.55])
        #expect(children(restored.view, WorkspaceGroupView.self).count == 4)
    }

    @Test func closingDirtyTabOffersCancelKeepAndDiscard() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        editor.textView.insertText("// local\n", replacementRange: NSRange(location: 0, length: 0))
        #expect(screen.registry.run("file.closeTab"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Cancel")
        try await eventually { self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        #expect(screen.currentEditor === editor)
        #expect(screen.registry.run("file.closeTab"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Keep as draft")
        try await eventually { screen.openDocuments.isEmpty }
        #expect(api.text.hasPrefix("// local"))
        #expect(screen.registry.run("file.reopenTab"))
        try await eventually { screen.currentEditor?.doc == "sample.swift" }
        #expect(screen.registry.run("file.closeTab"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Discard changes")
        try await eventually { screen.openDocuments.isEmpty }
        #expect(api.reverted == "sample.swift")
        #expect(!api.text.hasPrefix("// local"))
    }

    @Test func closingWithSaveWritesTheRevisionBeforeRemovingTheTab() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let panel = SavePanelFixture(target: .init(path: "sample.swift", replacement: "confirmed"))
        let screen = WorkspaceScreen(api: api, root: "/project", makeSavePanel: panel.make)
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        editor.textView.insertText("// save\n", replacementRange: NSRange(location: 0, length: 0))
        #expect(screen.registry.run("file.closeTab"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Save")
        try await eventually { screen.openDocuments.isEmpty }
        #expect(api.onDisk.hasPrefix("// save"))
        #expect(api.savedPath == "sample.swift")
        #expect(panel.requests.isEmpty)
    }

    @Test func savingANamedFileWritesInPlaceWithoutTheSavePanel() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let panel = SavePanelFixture(target: .init(path: "elsewhere.swift", replacement: nil))
        let screen = WorkspaceScreen(api: api, root: "/project", makeSavePanel: panel.make)
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        editor.textView.insertText("// kept\n", replacementRange: NSRange(location: 0, length: 0))
        #expect(screen.registry.run("file.save"))
        try await eventually { api.onDisk.hasPrefix("// kept") }
        #expect(api.savedPath == "sample.swift")
        #expect(panel.requests.isEmpty)
    }

    @Test func closingAScratchKeepsItOnPanelCancelAndClosesItAfterSave() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let panel = SavePanelFixture(target: nil)
        let screen = WorkspaceScreen(api: api, root: "/project", makeSavePanel: panel.make)
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: nil)
        #expect(screen.registry.run("file.newScratch"))
        try await eventually { screen.currentEditor != nil }
        let editor = try #require(screen.currentEditor)
        editor.textView.insertText("Keep me", replacementRange: NSRange(location: 0, length: 0))
        #expect(screen.registry.run("file.closeTab"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Save")
        try await eventually { panel.requests.count == 1 }
        #expect(screen.currentEditor === editor)
        #expect(api.savedPath == nil)

        panel.target = .init(path: "sample.swift", replacement: "confirmed")
        #expect(screen.registry.run("file.closeTab"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Save")
        try await eventually { screen.openDocuments.isEmpty }
        #expect(api.savedText == "Keep me")
        #expect(api.savedPath == "sample.swift")
    }

    @Test func diskConflictCanKeepTheDraftOrReloadTheDiskFile() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        editor.textView.insertText("// my draft\n", replacementRange: NSRange(location: 0, length: 0))
        try await editor.flush()
        api.onDisk = "// the disk file\n"
        api.diskChanged = true
        try await screen.synchronise()
        #expect(editor.diskConflict)
        try click(screen.view, label: "Review changes…")
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        #expect(self.children(screen.view, NSButton.self).contains { $0.title == "Save as…" })
        try click(screen.view, label: "Keep my draft")
        try await eventually { self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        #expect(editor.textView.string.hasPrefix("// my draft"))
        api.diskChanged = false
        try await screen.synchronise()
        api.diskChanged = true
        try await screen.synchronise()
        try click(screen.view, label: "Review changes…")
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        try click(screen.view, label: "Reload from disk")
        try await eventually { editor.textView.string == api.onDisk }
        #expect(!editor.diskConflict)
        #expect(api.reverted == "sample.swift")
    }

    @Test func projectRenameKeepsTheDraftAndTrashNamesItBeforeTheMove() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 850)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        editor.textView.insertText("// local\n", replacementRange: NSRange(location: 0, length: 0))
        editor.textView.setSelectedRange(NSRange(location: 4, length: 2))
        screen.fileAction(.rename("sample.swift", "new.swift"))
        try await eventually { screen.openDocuments == ["new.swift"] }
        #expect(screen.currentEditor === editor)
        #expect(editor.textView.selectedRange() == NSRange(location: 4, length: 2))
        #expect(api.text.hasPrefix("// local"))
        screen.fileAction(.remove("new.swift"))
        try await eventually { !self.children(screen.view, WorkspaceConfirmation.self).isEmpty }
        let list = try #require(self.children(screen.view, NSTextField.self).first { $0.stringValue.contains("unsaved drafts: new.swift") })
        screen.view.layoutSubtreeIfNeeded()
        let font = try #require(list.font)
        #expect(list.bounds.height >= 2 * ceil(font.ascender - font.descender))
        #expect(api.trashed == nil)
        try click(screen.view, label: "Move to Trash")
        try await eventually { api.trashed == "new.swift" }
        #expect(screen.openDocuments == ["new.swift"])
        #expect(editor.textView.string.hasPrefix("// local"))
    }

    @Test func statusMenusChangeTheOpenFileAndShowItsPositionAndFormat() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 1080)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        editor.go(line: 2)
        func choose(_ title: String, in menu: NSMenu?) throws {
            let item = try #require(menu?.items.first { $0.title == title })
            #expect(NSApp.sendAction(try #require(item.action), to: item.target, from: item))
        }
        let indentation = try #require(children(screen.view, WorkspaceButton.self).first { $0.toolTip == "Indentation options" })
        let event = try pointer(.rightMouseDown, x: 0, y: 0, in: window)
        let menu = try #require(indentation.menu(for: event))
        #expect(!menu.allowsContextMenuPlugIns)
        #expect(menu.items.map(\.title) == screen.chrome.onIndentationMenu?().items.map(\.title))
        try choose("Indent with Tabs", in: menu)
        try choose("Width: 6", in: screen.chrome.onIndentationMenu?())
        #expect(!editor.indentation.spaces && editor.indentation.width == 6)
        try choose("Python", in: screen.chrome.onLanguageMenu?())
        #expect(editor.languageID == "python")
        let labels = children(screen.view, NSTextField.self).map(\.stringValue)
        #expect(labels.contains { $0.contains("Line 2, Column 1") })
        #expect(labels.contains { $0.contains("UTF-8") && $0.contains("LF") })
    }

    @Test func workspaceContextMenusKeepTheClickedTabAndBranch() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 1_080)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        try await screen.open("b.swift")
        let event = try pointer(.rightMouseDown, x: 0, y: 0, in: window)
        let inactive = try tab("sample.swift", in: screen.view)
        let menu = try #require(inactive.menu(for: event))
        #expect(!menu.allowsContextMenuPlugIns)
        #expect(screen.currentEditor?.doc == "b.swift")
        let paths = try #require(menu.item(withTitle: "Copy Path")?.submenu)
        #expect(paths.items.map(\.title) == ["Relative Path", "Full Path"])
        #expect(paths.items.map { $0.representedObject as? String } == ["file.copyRelativePath", "file.copyPath"])
        let close = try #require(menu.items.first { $0.representedObject as? String == "file.closeTab" })
        #expect(close.title == "Close Tab   cmd+W" && close.attributedTitle != nil)
        #expect(NSApp.sendAction(try #require(close.action), to: close.target, from: close))
        try await eventually { !screen.openDocuments.contains("sample.swift") }
        #expect(screen.currentEditor?.doc == "b.swift")

        screen.chrome.setEditorStatus(branch: "feature/test", position: "", indentation: nil, language: nil, format: "")
        let label = try #require(children(screen.view, WorkspaceMenuLabel.self).first { $0.stringValue == "feature/test" })
        let branch = try #require(label.menu(for: event))
        #expect(!branch.allowsContextMenuPlugIns)
        #expect(label.accessibilityRole() == .menuButton)
        #expect(branch.items.map(\.title) == ["Show Changes", "Copy Branch Name"])
        let show = try #require(branch.items.first)
        #expect(NSApp.sendAction(try #require(show.action), to: show.target, from: show))
        #expect(screen.registry.command("view.git")?.isOn?() == true)
        #expect(NSApp.sendAction(try #require(show.action), to: show.target, from: show))
        #expect(screen.registry.command("view.git")?.isOn?() == true)
        let folder = try #require(children(screen.view, WorkspaceMenuLabel.self).first { $0.accessibilityLabel() == "Project folder" })
        let header = try #require(folder.menu(for: event))
        #expect(!header.allowsContextMenuPlugIns)
        #expect(header.items.contains { $0.representedObject as? String == "view.files" })

        let sidebar = try #require(children(screen.view, WorkspaceButton.self).first { $0.accessibilityLabel() == "Toggle sidebar" })
        let sidebarMenu = try #require(sidebar.menu(for: event))
        let toggle = try #require(sidebarMenu.items.first { $0.representedObject as? String == "view.sidebar" })
        #expect(toggle.title.hasPrefix("Side Bar   ") && toggle.state == .on)
        #expect(screen.registry.command("view.sidebar")?.caption == "View: Toggle Side Bar")
        #expect(NSApp.sendAction(try #require(toggle.action), to: toggle.target, from: toggle))
        #expect(screen.registry.command("view.sidebar")?.isOn?() == false)
        #expect(screen.registry.recent.first == "view.sidebar")
    }

    @Test func narrowStatusUsesTheWholeCompactPosition() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 420)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        screen.chrome.setSessionStatus("Source collaboration session")
        let full = "Line 3, Column 29  ·  480 selected"
        let compact = "Ln 3, Col 29"
        screen.chrome.setEditorStatus(branch: "local-feature", position: full, compactPosition: compact,
                                      indentation: "Spaces: 4", language: "Swift", format: "LF  ·  UTF-8")
        let position = try #require(children(screen.view, NSTextField.self).first { $0.toolTip == full })
        #expect(position.stringValue == compact)
        #expect(!position.isHidden)
        let font = try #require(position.font)
        #expect((compact as NSString).size(withAttributes: [.font: font]).width <= position.frame.width)
        resize(window, screen, width: 1000)
        #expect(position.stringValue == full)
    }

    @Test func workspaceEditKeysReachTheSourceAndRequestFieldThroughTheResponderChain() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 720)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        let source = editor.textView
        var actions: [String] = []
        func press(_ character: String, _ code: UInt16, modifiers: NSEvent.ModifierFlags = .command) throws -> Bool {
            let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0,
                                                      windowNumber: window.windowNumber, context: nil, characters: character,
                                                      charactersIgnoringModifiers: character, isARepeat: false, keyCode: code))
            return screen.handleWorkspaceKey(event, responder: window.firstResponder) { action in
                let name = NSStringFromSelector(action)
                actions.append(name)
                if ["cut:", "copy:", "paste:"].contains(name) { return false }
                return window.firstResponder?.tryToPerform(action, with: nil) ?? false
            }
        }
        window.makeFirstResponder(source)
        let before = source.string
        source.insertText("// ", replacementRange: NSRange(location: 0, length: 0))
        #expect(try press("z", 6))
        #expect(source.string == before)
        #expect(try press("Z", 6, modifiers: [.command, .shift]))
        #expect(source.string == "// " + before)
        #expect(try press("a", 0))
        #expect(source.selectedRange().length == source.source.length)
        #expect(try !press("x", 7))
        #expect(try !press("c", 8))
        #expect(try !press("v", 9))
        #expect(actions == ["undo:", "redo:", "selectAll:", "cut:", "copy:", "paste:"])
        source.setSelectedRange(source.source.range(of: "return"))
        editor.askSelection()
        let field = screen.requests.view.input
        #expect(window.firstResponder === field)
        #expect(source.requestMark?.range == source.source.range(of: "return"))
        field.insertText("Check this", replacementRange: NSRange(location: 0, length: 0))
        #expect(try press("z", 6))
        #expect(field.string.isEmpty)
        #expect(try press("Z", 6, modifiers: [.command, .shift]))
        #expect(try press("a", 0))
        #expect(field.selectedRange().length == "Check this".utf16.count)
        field.setMarkedText("x", selectedRange: NSRange(location: 1, length: 0), replacementRange: field.selectedRange())
        #expect(field.hasMarkedText())
        let delivered = actions.count
        #expect(try !press("a", 0))
        #expect(actions.count == delivered)
        field.unmarkText()
        #expect(source.string == "// " + before)
        screen.requests.hide()
        #expect(source.requestMark == nil)
    }

    @Test func disconnectedWorkspaceKeepsUnsentSourceReadable() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 800)
        defer { screen.stop(); window.orderOut(nil) }
        var pending: Bool?
        screen.onDisconnect = { pending = $0 }
        try await screen.start(file: "sample.swift")
        let editor = try #require(screen.currentEditor)
        api.closed = true
        editor.textView.insertText("unsent", replacementRange: NSRange(location: 0, length: 0))
        let problem = "Service log: /workspace/panes/service.stderr.log"
        screen.showDisconnected(problem: problem, close: {})
        #expect(children(screen.view, NSTextField.self).contains { $0.toolTip?.contains(problem) == true })
        #expect(pending == true)
        #expect(editor.textView.string.hasPrefix("unsent"))
        #expect(!editor.textView.isEditable)
        #expect(await screen.prepareToClose())
    }

    @Test func aRepositoryEventUpdatesTheOpenComparisonWithoutADiskWriteOrSelectionChange() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.baseText = "old\nreturn 3"; api.emitsEvents = true
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 820)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        try await eventually { editor.comparison?.hunks.count == 1 && api.waitingForEvents }
        #expect(screen.registry.run("view.git"))
        try await eventually { api.watchesChanges && api.changeReads > 0 }
        let reads = api.changeReads
        #expect(screen.registry.run("git.toggleDiff"))
        api.baseText = api.onDisk
        api.event(.git([""]))
        try await eventually { editor.comparison?.hunks.isEmpty == true && api.changeReads > reads }
        #expect(screen.currentEditor === editor && screen.currentSourceEditor == nil)
        #expect(api.savedPath == nil && editor.textView.string == api.onDisk)
        #expect(screen.registry.run("view.git"))
        try await eventually { !api.watchesChanges }
    }

    @Test func workspaceEventsRefreshAnUnselectedDraftAndOpenAnAttachedFile() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.emitsEvents = true
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 980)
        defer { screen.stop(); window.orderOut(nil) }
        var received: [String] = []
        screen.onWorkspaceEvent = { if let kind = $0["type"] as? String { received.append(kind) } }
        try await screen.start(file: "sample.swift")
        let first = try #require(screen.currentEditor)
        try await screen.open("another.swift", focus: false)
        try await eventually { api.waitingForEvents }
        api.agentUpdate()
        api.event(.workspace)
        try await eventually { first.revision == 2 && received == ["workspace"] }
        #expect(first.textView.string == api.text)
        #expect(screen.currentEditor?.doc == "another.swift")
        api.event(.attach("attached.swift", 1))
        try await eventually { screen.currentEditor?.doc == "attached.swift" && received.last == "attach" }
    }

    @Test func workspaceEventsNameTheSessionAndRevealAnAgentLocationWithoutTakingFocus() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.emitsEvents = true
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 980)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let original = try #require(screen.currentEditor)
        #expect(window.makeFirstResponder(original.textView))
        let origin = original.textView.source.range(of: "return")
        original.textView.setSelectedRange(origin)
        api.sessionActive = true
        api.event(.members)
        try await eventually { children(screen.view, NSTextField.self).contains { $0.stringValue == "Agent" } }

        api.text = "let 🌊 = 1\nreturn 4"
        api.onDisk = api.text
        api.readAuthor = "Disk"
        api.rev = 2
        api.event(.file(2))
        try await eventually { original.reviews.first?.author == "Agent" }
        #expect(original.textView.string == api.text)
        #expect(original.textView.selectedRange() == origin)
        #expect(window.firstResponder === original.textView)

        api.event(.show("another.swift"))
        try await eventually {
            children(screen.view, CodeTextView.self).contains { $0.revealMark?.range == NSRange(location: 3, length: 7) }
        }
        #expect(screen.currentEditor === original)
        #expect(window.firstResponder === original.textView)
        #expect(original.textView.selectedRange() == origin)
        #expect(children(screen.view, NSTextField.self).contains { $0.stringValue.contains("Look here") })
    }

    @Test func changeNoticeSitsAboveFindAndThePaletteReversesTheLatestChange() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        api.emitsEvents = true
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = window(screen, width: 600)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: api.primary)
        let editor = try #require(screen.currentEditor)
        let original = api.text
        #expect(screen.registry.command("collaboration.showChange")?.isEnabled() == false)
        api.text = "let 🌊 = 1\nreturn 4"
        api.rev += 1
        api.event(.file(api.rev))
        try await eventually { editor.reviews.count == 1 }
        #expect(screen.registry.command("collaboration.showChange")?.isEnabled() == true)

        let notice = try #require(children(editor.scroll, ChangeNoticeView.self).first)
        func expectBottomRight() {
            screen.view.layoutSubtreeIfNeeded()
            let clip = editor.scroll.contentView.convert(editor.scroll.contentView.bounds, to: notice.superview)
            #expect(abs(notice.frame.maxY - (clip.maxY - 6)) < 1)
            #expect(abs(notice.frame.maxX - (clip.maxX - 6)) < 1)
        }
        expectBottomRight()
        let oldBottom = notice.convert(notice.bounds, to: screen.view).maxY
        #expect(screen.registry.run("find.find"))
        expectBottomRight()
        #expect(notice.convert(notice.bounds, to: screen.view).maxY < oldBottom)
        #expect(screen.registry.run("collaboration.undoChange"))
        #expect(editor.textView.string == original)
        #expect(screen.registry.command("collaboration.undoChange")?.isEnabled() == false)
    }

    @Test func workspaceChromeDoesNotPaintOverSourceGlyphs() async throws {
        _ = NSApplication.shared
        let screen = WorkspaceScreen(api: WorkspaceFixture(), root: "/project")
        let window = window(screen, width: 850)
        window.appearance = NSAppearance(named: .darkAqua)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: nil)
        try await screen.open("sample.swift")
        let view = screen.view
        view.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let scale = CGFloat(bitmap.pixelsHigh) / view.bounds.height
        let source = try #require(children(view, CodeTextView.self).first)
        let sourceFrame = source.convert(source.bounds, to: view)
        let firstLines = Int(sourceFrame.minY * scale)..<Int((sourceFrame.minY + 55) * scale)
        let origin = source.convert(source.textContainerOrigin, to: view)
        let glyphs = Int((origin.x + 4) * scale)..<Int(min(view.bounds.maxX, origin.x + 32) * scale)
        let showsKeyword = firstLines.contains { y in glyphs.contains { x in
            guard let c = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { return false }
            return c.redComponent > c.greenComponent + 0.15 && c.blueComponent > c.greenComponent + 0.15
        } }
        #expect(showsKeyword)
    }

    @Test func conflictRefusesCloseUntilBothTextsHaveASharedCopy() async throws {
        _ = NSApplication.shared
        let api = WorkspaceFixture()
        let screen = WorkspaceScreen(api: api,root: "/project")
        let window = window(screen, width: 390)
        defer { screen.stop(); window.orderOut(nil) }
        try await screen.start(file: "sample.swift")
        let source = try #require(children(screen.view,CodeTextView.self).first)
        source.insertText("local",replacementRange:NSRange(location:0,length:0))
        let local = source.string
        api.agentUpdate()
        #expect(!(await screen.prepareToClose()))
        #expect(source.string == local)
        try click(screen.view, label:"Keep both")
        try await eventually { api.scratchText == local && source.string == api.text }
        #expect(await screen.prepareToClose())
    }
}

@MainActor
private final class WorkspaceFixture: EditorAPI {
    let member = "agent:18"
    let id = "page-1"
    let scratch = "scratch:1b1d2d47-ecae-43ed-a270-7f20cf183161"
    var baseText: String?
    var baseAbsent = false
    var watchesChanges = false
    var changeReads = 0
    var historyDocuments: [String] = []
    var historyCommit: String?
    var onDisk = "let 🌊 = 1\nreturn 3"
    var diskChanged = false
    var primary = "sample.swift"
    var text = "let 🌊 = 1\nreturn 3"
    var reverted: String?
    var trashed: String?
    var closed = false
    var missing: Set<String> = []
    var scratchText: String?
    var rev = 1
    var seq = 1
    var anchor: Fields = [:]
    var quote: String?
    var sent: String?
    var messages: [Fields] = []
    var composed = false
    var treeReads = 0
    var savedPath: String?
    var savedText: String?
    var savedReplacement: String?
    enum FixtureEvent: Sendable { case workspace, attach(String, Int), members, file(Int), show(String), git([String]) }
    var readAuthor = "Agent"
    var sessionActive = false
    private var participant: Fields { ["id": member, "label": "Agent", "kind": "ordinary"] }
    var emitsEvents = false
    var waitingForEvents = false
    private var cursor = 1
    private let feed = AsyncStream<FixtureEvent>.makeStream()

    func event(_ value: FixtureEvent) { feed.continuation.yield(value) }
    func publishTab() { composed = true; seq += 1 }
    func agentUpdate() {
        text = "let wave = 1\nreturn wave"; rev += 1; seq += 1; composed = true
        messages.append(["author":"Agent", "text":"Updated the greeting."])
    }
    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        if closed { throw URLError(.cannotConnectToHost) }
        switch op {
        case "events":
            guard emitsEvents else { return [:] }
            if fields["since"] as? Int == 0 { return ["cursor":cursor,"events":[Fields]()] }
            var iterator = feed.stream.makeAsyncIterator()
            waitingForEvents = true
            guard let event = await iterator.next() else { throw CancellationError() }
            cursor += 1
            let row: Fields = switch event {
            case .workspace: ["type":"workspace", "seq":seq]
            case let .git(prefixes): ["type":"git", "prefixes":prefixes]
            case let .attach(doc, line): ["type":"attach", "doc":doc, "line":line]
            case .members: ["type":"members", "members":[participant]]
            case let .file(rev): ["type":"file", "path":primary, "change":"modified", "rev":rev, "by":participant]
            case let .show(doc): ["type":"show", "doc":doc, "start":3, "end":10, "message":"Look here", "by":participant]
            }
            return ["cursor":cursor,"events":[row]]
        case "watch":
            watchesChanges = fields["changes"] as? Bool == true
            return ["watched":(fields["docs"] as? [String])?.count ?? 0]
        case "state":
            let current: Any = sessionActive ? participant as Any : NSNull()
            let live: [Fields] = sessionActive ? [participant] : []
            if fields["since"] as? Int == seq { return ["seq":seq,"unchanged":true,"currentSession":current,"members":live] }
            var thread = anchor; thread["id"] = "thread"; thread["messageCount"] = messages.count
            thread["preview"] = messages.last?["text"]
            return ["seq":seq,"docs":[],"threads":quote == nil ? [] : [thread],"views":composed ? [["title":"Result","id":id,"rev":1]] : [],
                    "currentSession":current,"members":live]
        case "tree":
            treeReads += 1
            return ["entries":[["path":"sample.swift","name":"sample.swift","dir":false]],"next":NSNull()]
        case "read":
            let doc = fields["doc"] as? String ?? primary
            if missing.contains(doc) { throw EditorIssue(code: "not_found", message: "File not found.") }
            guard doc == primary else {
                if fields["ifRev"] as? Int == 1 { return ["doc":doc,"unchanged":true,"rev":1,"dirty":false] }
                return ["doc":doc,"title":(doc as NSString).lastPathComponent,"rev":1,"dirty":false,"text":"// \(doc)\n"]
            }
            let diskChanged = diskChanged || trashed == doc
            if fields["ifRev"] as? Int == rev {
                return ["doc": doc, "unchanged": true, "rev": rev, "dirty": text != onDisk,
                        "diskChanged": diskChanged, "eol": "\n", "bom": false]
            }
            return ["doc": doc, "title": doc, "rev": rev, "dirty": text != onDisk, "text": text, "diskChanged": diskChanged,
                    "eol": "\n", "bom": false, "author": readAuthor]
        case "new":
            scratchText = ""; seq += 1
            return ["doc":scratch,"title":"Untitled","rev":1,"dirty":true,"text":""]
        case "patch":
            if fields["doc"] as? String == scratch {
                scratchText = fields["text"] as? String; seq += 1
                return ["doc":scratch,"rev":2,"dirty":true]
            }
            guard fields["rev"] as? Int == rev else { throw EditorIssue(code:"conflict",message:"Revision changed.") }
            let start = try #require(fields["start"] as? Int), end = try #require(fields["end"] as? Int)
            text = (text as NSString).replacingCharacters(in:NSRange(location:start,length:end-start),with:try #require(fields["text"] as? String))
            rev += 1; seq += 1
            return ["doc": primary, "rev": rev, "dirty": true]
        case "rename":
            let from = try #require(fields["from"] as? String), to = try #require(fields["to"] as? String)
            #expect(from == primary)
            primary = to
            seq += 1
            return ["from": from, "to": to, "mapping": [["from": from, "to": to]]]
        case "remove":
            let doc = try #require(fields["path"] as? String)
            trashed = doc
            return ["path": doc, "kept": text != onDisk ? [doc] : []]
        case "revert":
            let doc = try #require(fields["doc"] as? String)
            #expect(fields["rev"] as? Int == rev)
            reverted = doc
            diskChanged = false
            text = onDisk
            rev += 1
            return ["doc": doc, "title": doc, "rev": rev, "dirty": false, "text": text]
        case "git": return ["branch": "main", "files": []]
        case "gitChanges":
            changeReads += 1
            return ["repo": true, "prefix": "", "branch": "main", "files": []]
        case "gitCommits":
            historyDocuments.append(try #require(fields["doc"] as? String))
            guard let historyCommit else { return ["prefix": "", "commits": [] as [Fields]] }
            return ["prefix": "", "anchor": historyCommit, "commits": [
                ["id": historyCommit, "subject": "Add sample", "author": "Author", "time": 1_700_000_000],
            ]]
        case "gitCommitFiles":
            #expect(fields["commit"] as? String == historyCommit)
            return ["files": [] as [Fields]]
        case "gitCommitText":
            #expect(fields["commit"] as? String == historyCommit && fields["doc"] as? String == primary)
            return ["state": "text", "prefix": "", "text": "historic content\n"]
        case "gitBase":
            if let baseText { return ["state": "text", "prefix": "", "text": baseText] }
            if baseAbsent { return ["state": "absent", "prefix": ""] }
            return ["state": "notRepository"]
        case "save":
            if fields["doc"] as? String == primary, fields["path"] == nil {
                #expect(fields["rev"] as? Int == rev)
                onDisk = text; savedPath = primary; savedText = text
                return ["doc": primary, "rev": rev, "title": primary, "dirty": false, "text": text]
            }
            let doc = try #require(fields["path"] as? String)
            let saved = try #require(fields["doc"] as? String == primary ? text : scratchText)
            savedPath = doc; savedText = saved; savedReplacement = fields["replace"] as? String
            return ["doc":doc,"rev":2,"title":(doc as NSString).lastPathComponent,"dirty":false,"text":saved]
        case "members": return ["members":[["id":member,"label":"Agent","kind":"durable"]]]
        case "note":
            guard fields["rev"] as? Int == rev else { throw EditorIssue(code:"conflict",message:"Selection changed.") }
            let start = try #require(fields["start"] as? Int), end = try #require(fields["end"] as? Int)
            quote = (text as NSString).substring(with:NSRange(location:start,length:end-start))
            anchor = fields; messages = [["author":"You","text":try #require(fields["text"] as? String)]]; seq += 1
            return ["id":"thread"]
        case "send": sent = fields["to"] as? String; return ["accepted":true]
        case "thread":
            var result = anchor; result["quote"] = quote; result["messages"] = messages
            return result
        case "view": return ["id":id,"rev":1,"title":"Result","blocks":[["kind":"location","doc":"sample.swift","line":2,"text":"Greeting"]]]
        default: throw EditorIssue(code:"invalid",message:"Unexpected operation: \(op)")
        }
    }
}
