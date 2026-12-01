import AppKit
import Testing
@testable import Editor

@MainActor
@Suite(.serialized)
struct ProjectNavigatorTests {
    private func descendant<T: NSView>(_ root: NSView, _ type: T.Type, where accept: (T) -> Bool = { _ in true }) -> T? {
        if let found = root as? T, accept(found) { return found }
        for child in root.subviews { if let found = descendant(child,type,where:accept) { return found } }
        return nil
    }
    private func pressKey(_ table: NSTableView, row: Int? = nil, code: UInt16 = 36, text: String = "\r") throws {
        if let row { table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false) }
        let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code))
        table.keyDown(with: event)
    }
    private func awaitRow(_ title: String, index: Int = 0, in table: NSTableView) async throws {
        let clock = ContinuousClock(), until = clock.now.advanced(by:.seconds(2))
        func shown() -> Bool {
            guard table.numberOfRows > index,
                  let row = table.view(atColumn:0,row:index,makeIfNecessary:true) else { return false }
            return descendant(row,NSTextField.self,where: { $0.stringValue == title }) != nil
        }
        while !shown(), clock.now < until { await Task.yield() }
        try #require(shown())
    }
    private func rowMenu(_ row: Int, in table: NSTableView, window: NSWindow) throws -> NSMenu {
        let rect = table.rect(ofRow: row)
        let point = table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
        let event = try #require(NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let menu = try #require(table.menu(for: event))
        func expectPrepared(_ menu: NSMenu) {
            #expect(!menu.allowsContextMenuPlugIns)
            #expect(menu.items.first?.isSeparatorItem != true && menu.items.last?.isSeparatorItem != true)
            for item in menu.items {
                if let choice = item as? WorkspaceChoice { #expect(choice.contextWindow === window) }
                if let submenu = item.submenu { expectPrepared(submenu) }
            }
        }
        expectPrepared(menu)
        return menu
    }
    private func awaitLabel(_ text: String, in view: NSView) async throws {
        let clock = ContinuousClock(), until = clock.now.advanced(by: .seconds(2))
        func shown() -> Bool {
            descendant(view, NSTextField.self) { !$0.isHidden && $0.stringValue == text } != nil
        }
        while !shown(), clock.now < until { await Task.yield() }
        try #require(shown())
    }
    @Test func foldersOpenInPlaceAndSearchUsesTheSelectedProjectPath() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api:api)
        let window = NSWindow(contentRect:.init(x:0,y:0,width:340,height:470),styleMask:.borderless,backing:.buffered,defer:false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        var opened: (String,Int?)?; nav.onOpen = { opened = ($0,$1) }
        try await nav.start(); nav.view.layoutSubtreeIfNeeded()
        let table = try #require(descendant(nav.view,NSTableView.self))
        try await awaitRow("FOLDERS", in: table)
        try await awaitRow("Sources", index: 1, in: table)
        try await awaitRow("More files…", index: 2, in: table)
        try pressKey(table, row: 2)
        try await awaitRow("z.txt", index: 2, in: table)
        try pressKey(table, row: 1)
        try await awaitRow("main.swift", index: 2, in: table)
        try await awaitRow("z.txt", index: 3, in: table)
        #expect(nav.fittingWidth.map { $0 > 60 } == true)
        var parent: String?; nav.onNewFile = { parent = $0 }
        let folderMenu = try rowMenu(1, in: table, window: window)
        #expect(!folderMenu.allowsContextMenuPlugIns)
        let create = try #require(folderMenu.items.first { $0.representedObject as? String == "navigator.newFile" })
        #expect(create.title == "New File in This Folder…")
        #expect(NSApp.sendAction(try #require(create.action),to:create.target,from:create))
        #expect(parent == "Sources")
        try pressKey(table, row: 2)
        #expect(opened?.0 == "Sources/main.swift")
        #expect(opened?.1 == nil)
        nav.showSearch(contents:true)
        let query = try #require(descendant(nav.view,NSSearchField.self))
        query.stringValue = "call()"; nav.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:query))
        try await awaitRow("Sources/main.swift:4",in:table)
        try pressKey(table, row: 0)
        #expect(opened?.0 == "Sources/main.swift"); #expect(opened?.1 == 4)
        #expect(api.searchKind == "text")
    }

    @Test func changesPreviewByRowActionAndArrowWithoutOpeningFilesOrReplacingTheList() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 170, height: 470), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        var previewed: [String] = [], sources: [NavigatorChangeSource] = []
        nav.onPreviewChange = { previewed.append($0); sources.append($1) }
        var opened: [String] = []; nav.onOpen = { path, _ in opened.append(path) }
        var actions: [NavigatorFileAction] = []; nav.onFileAction = { actions.append($0) }
        var notes: [String] = []; nav.onNote = { notes.append("\($0):\($1)") }
        func choose(_ item: NSMenuItem) throws {
            #expect(NSApp.sendAction(try #require(item.action), to: item.target, from: item))
        }
        let path = "Nested/Sources/main.swift"
        api.changeReply = ["repo": true, "prefix": "Nested", "branch": "feature/changes", "limited": true, "files": [
            ["path": path, "status": "modified", "source": "present", "added": 1, "removed": 2],
            ["path": "Nested/image.bin", "status": "untracked", "source": "unavailable"],
            ["path": "Nested/old.swift", "status": "deleted", "source": "absent", "added": 0, "removed": 7],
        ]]
        nav.showChanges(doc: path)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("main.swift", in: table)
        try await awaitRow("Modified", in: table)
        try await awaitRow("+1", in: table)
        try await awaitRow("−2", in: table)
        try await awaitRow("Untracked", index: 1, in: table)
        try await awaitLabel("feature/changes", in: nav.view)
        try await awaitLabel("3 changed files · Partial results", in: nav.view)
        nav.view.layoutSubtreeIfNeeded()
        nav.focusChanges()
        #expect(window.firstResponder === table)
        table.selectRowIndexes(IndexSet(integer: 2), byExtendingSelection: false)
        let changeMenu = try rowMenu(0, in: table, window: window)
        #expect(table.selectedRow == 2 && !changeMenu.allowsContextMenuPlugIns)
        #expect(changeMenu.items.filter { !$0.isSeparatorItem }.map(\.title) ==
            ["Open Diff", "Open Source", "Copy Path", "Reveal in Finder", "Note on File…"])
        let paths = try #require(changeMenu.item(withTitle: "Copy Path")?.submenu)
        #expect(paths.items.map(\.title) == ["Relative Path", "Full Path"])
        try choose(try #require(paths.item(withTitle: "Relative Path")))
        try choose(try #require(paths.item(withTitle: "Full Path")))
        try choose(try #require(changeMenu.item(withTitle: "Reveal in Finder")))
        try choose(try #require(changeMenu.item(withTitle: "Note on File…")))
        try choose(try #require(changeMenu.item(withTitle: "Open Source")))
        try choose(try #require(changeMenu.item(withTitle: "Open Diff")))
        #expect(actions == [.copyRelativePath(path), .copyPath(path), .reveal(path)])
        #expect(notes == ["file:\(path)"])
        #expect(opened == [path])
        #expect(table.selectedRow == 2)
        try pressKey(table, code: 126, text: "\u{F700}")
        try pressKey(table, code: 125, text: "\u{F701}")
        try pressKey(table, code: 126, text: "\u{F700}")
        #expect(previewed == [path, "Nested/image.bin", "Nested/old.swift", "Nested/image.bin"])
        #expect(sources == [.present, .unavailable, .absent, .unavailable])
        #expect(opened == [path])
        #expect(table.selectedRow == 1)
        #expect(descendant(nav.view, NSTextView.self) == nil)
        #expect(table.numberOfRows == 3)
        #expect(api.changePaths == [path])

        let unavailableMenu = try rowMenu(1, in: table, window: window)
        #expect(unavailableMenu.items.filter { !$0.isSeparatorItem }.map(\.title) == ["Copy Path", "Note on File…"])
        let deletedMenu = try rowMenu(2, in: table, window: window)
        #expect(deletedMenu.items.filter { !$0.isSeparatorItem }.map(\.title) == ["Open Diff", "Copy Path", "Note on File…"])
        let previewDeleted = try #require(deletedMenu.item(withTitle: "Open Diff"))
        let files = try #require(api.changeReply["files"] as? [Fields])
        api.changeReply["files"] = files + [["path": "Nested/!first.txt", "status": "added", "source": "present"]]
        let reload = try #require(descendant(nav.view, NSButton.self) { $0.accessibilityLabel() == "Refresh list" })
        reload.performClick(nil)
        try await awaitRow("!first.txt", in: table)
        try await awaitRow("image.bin", index: 2, in: table)
        #expect(table.selectedRow == 2)
        #expect((table.rowView(atRow: 2, makeIfNecessary: true) as? NavigatorRow)?.isCurrent == true)
        #expect(previewed.count == 4)
        #expect(api.changePaths == [path, path])
        try choose(previewDeleted)
        #expect(previewed.last == "Nested/old.swift" && sources.last == .absent)
        #expect(table.selectedRow == 2)
        #expect((table.rowView(atRow: 2, makeIfNecessary: true) as? NavigatorRow)?.isCurrent == true)

        api.changeReply["files"] = files.filter { ($0["path"] as? String) != "Nested/old.swift" }
        reload.performClick(nil)
        try await awaitRow("image.bin", index: 1, in: table)
        #expect(table.numberOfRows == 2)
        try choose(previewDeleted)
        #expect(previewed.count == 5)
        #expect(table.selectedRow == 1)
    }

    @Test func changesMatchDraftCountsAndKeepUnknownCountsAndRepositoryStatesDistinct() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 210, height: 470), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        api.changeReply = ["repo": true, "branch": "main", "prefix": "", "files": [
            ["path": "folder/same.swift", "status": "modified", "source": "present", "added": 1, "removed": 2],
            ["path": "old.swift", "status": "deleted", "source": "absent", "added": 0, "removed": 7],
        ]]
        nav.setDraftChanges([
            "folder/same.swift": .init(),
            "same.swift": .init(added: 12, removed: 3),
            "old.swift": .init(added: 4, removed: 0),
            "scratch:note": .init(added: 99, removed: 99),
            "Nested/other.swift": .init(repositoryPrefix: "Nested", added: 99, removed: 99),
        ])
        nav.showChanges()
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("Modified · Unsaved", in: table)
        let unknown = try #require(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? NavigatorCell)
        #expect(unknown.additions.isHidden && unknown.removals.isHidden)
        try await awaitRow("Deleted · Unsaved", index: 1, in: table)
        try await awaitRow("+4", index: 1, in: table)
        let restored = try #require(table.view(atColumn: 0, row: 1, makeIfNecessary: true) as? NavigatorCell)
        #expect(restored.removals.isHidden)
        #expect(restored.accessibilityLabel() == "old.swift\nDeleted · Unsaved\n+4")
        try await awaitRow("Unsaved", index: 2, in: table)
        try await awaitRow("+12", index: 2, in: table)
        try await awaitRow("−3", index: 2, in: table)
        try await awaitRow("folder", in: table)
        try await awaitRow("Project root", index: 2, in: table)
        #expect(nav.orderedChangeFiles.map(\.path) == ["folder/same.swift", "old.swift", "same.swift"])
        #expect(nav.orderedChangeFiles.map(\.source) == [.present, .present, .present])
        nav.setDraftChanges(["folder/same.swift": .init(added: 8, removed: 5)])
        try await awaitRow("+8", in: table)
        try await awaitRow("−5", in: table)
        #expect(nav.orderedChangeFiles.map(\.source) == [.present, .absent])
        #expect(api.changePaths == [""])
        nav.setDraftChanges([:], unscopedPaths: ["old.swift", "not-listed.swift"])
        #expect(nav.orderedChangeFiles.filter(\.unsaved) == [NavigatorChangeFile(path: "old.swift", source: .absent,
            status: .deleted, added: nil, removed: nil, unsaved: true)])

        api.changeReply = ["repo": false, "limited": false, "files": []]
        nav.showChanges()
        try await awaitLabel("No local Git repository", in: nav.view)
        #expect(table.numberOfRows == 0)
        nav.setDraftChanges([:])
        api.changeReply = ["repo": true, "branch": "main", "limited": true, "files": []]
        nav.showChanges()
        try await awaitLabel("Changes list is incomplete", in: nav.view)
        api.changeReply["limited"] = false
        nav.showChanges()
        try await awaitLabel("No changed files", in: nav.view)
        api.failChanges = true
        nav.showChanges()
        try await awaitLabel("Could not load changes", in: nav.view)
        #expect(table.numberOfRows == 0)
    }

    @Test func narrowChangesRowsPaintBothCountsAndGiveTheFileNameRoom() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 250), styleMask: .borderless, backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        let name = "new-swatch-settings.ts"
        api.changeReply = ["repo": true, "branch": "main", "files": [
            ["path": "src/\(name)", "status": "modified", "source": "present", "added": 4, "removed": 3],
            ["path": "z-deleted.ts", "status": "deleted", "source": "absent", "added": 0, "removed": 7],
            ["path": "z-empty.ts", "status": "untracked", "source": "present", "added": 0, "removed": 0],
            ["path": "z-new.ts", "status": "untracked", "source": "present", "added": 2, "removed": 0],
        ]]
        nav.showChanges()
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow(name, in: table)
        nav.view.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        let cell = try #require(table.view(atColumn: 0, row: 0, makeIfNecessary: false) as? NavigatorCell)
        cell.layoutSubtreeIfNeeded()
        let basenameWidth = (name as NSString).size(withAttributes: [.font: try #require(cell.name.font)]).width
        #expect(cell.name.frame.width >= basenameWidth + 6)
        let view = nav.view
        let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        func hasInk(_ label: NSTextField, matching colour: (NSColor) -> Bool) -> Bool {
            let rect = label.convert(label.bounds, to: view)
            let sx = CGFloat(bitmap.pixelsWide) / view.bounds.width
            let sy = CGFloat(bitmap.pixelsHigh) / view.bounds.height
            let xs = Int(rect.minX * sx)..<Int(rect.maxX * sx)
            let ys = Int(rect.minY * sy)..<Int(rect.maxY * sy)
            return ys.contains { y in xs.contains { x in
                guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { return false }
                return colour(pixel)
            } }
        }
        #expect(hasInk(cell.additions) { $0.greenComponent > max($0.redComponent, $0.blueComponent) + 0.08 })
        #expect(hasInk(cell.removals) { $0.redComponent > max($0.greenComponent, $0.blueComponent) + 0.08 })
        let deleted = try #require(table.view(atColumn: 0, row: 1, makeIfNecessary: true) as? NavigatorCell)
        let empty = try #require(table.view(atColumn: 0, row: 2, makeIfNecessary: true) as? NavigatorCell)
        let untracked = try #require(table.view(atColumn: 0, row: 3, makeIfNecessary: true) as? NavigatorCell)
        #expect(deleted.additions.isHidden && !deleted.removals.isHidden)
        #expect(deleted.accessibilityLabel() == "z-deleted.ts\nDeleted\n−7")
        #expect(empty.additions.isHidden && empty.removals.isHidden)
        #expect(empty.accessibilityLabel() == "z-empty.ts\nUntracked")
        #expect(!untracked.additions.isHidden && untracked.removals.isHidden)
        #expect(untracked.accessibilityLabel() == "z-new.ts\nUntracked\n+2")
        nav.setDraftChanges(["src/\(name)": NavigatorDraftChange(repositoryPrefix: "", added: 50, removed: 50)], unscopedPaths: [])
        nav.view.layoutSubtreeIfNeeded()
        let updated = try #require(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? NavigatorCell)
        updated.layoutSubtreeIfNeeded()
        #expect(updated.detail.stringValue == "Modified · Unsaved")
        #expect(updated.detail.frame.width >= updated.detail.intrinsicContentSize.width)
        #expect(!updated.detail.frame.intersects(updated.additions.frame))
        #expect(!updated.detail.frame.intersects(updated.removals.frame))
    }

    @Test func changesOmitOnlyDraftOnlyPathsThatMatchTheBase() {
        let changes = NavigatorChanges(["repo": true, "prefix": "", "files": [
            ["path": "empty.txt", "status": "untracked", "source": "present", "added": 0, "removed": 0],
            ["path": "script.sh", "status": "modified", "source": "present", "added": 0, "removed": 0],
        ]])
        let diskAndDrafts: [String: NavigatorDraftChange] = [
            "empty.txt": .init(added: 0, removed: 0),
            "script.sh": .init(added: 0, removed: 0),
            "unknown.txt": .init(),
        ]
        var drafts = diskAndDrafts
        drafts["restored.swift"] = .init(added: 1, removed: 0)
        #expect(changes.files(with: drafts, unscopedPaths: []).map(\.path) == ["empty.txt", "restored.swift", "script.sh", "unknown.txt"])
        drafts["restored.swift"] = .init(added: 0, removed: 0)
        let files = changes.files(with: drafts, unscopedPaths: [])
        #expect(files.map(\.path) == ["empty.txt", "script.sh", "unknown.txt"])
        #expect(files.map(\.status) == [.untracked, .modified, nil])
        #expect(files.map(\.added) == [0, 0, nil])
    }

    @Test func restoresFoldersBeforeStartAndRevealsPathsBeyondTheFirstPage() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(); api.lateFolder = true
        let nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 340, height: 470), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        nav.restoreFolders(["Late"])
        #expect(nav.expandedFolders == ["Late"])
        try await nav.start()
        nav.view.layoutSubtreeIfNeeded()
        let table = try #require(descendant(nav.view, NSOutlineView.self))
        try await awaitRow("inside.md", index: 2, in: table)
        #expect(api.treePaths.contains("Late"))
        var changes = 0; nav.onLayoutChange = { changes += 1 }
        nav.revealFile("Sources/main.swift")
        try await awaitRow("main.swift", index: 4, in: table)
        #expect(table.selectedRow == 4)
        #expect(changes == 1)
        #expect(nav.expandedFolders == ["Late", "Sources"])
    }

    @Test func openFilesRetainTheTreeAndFileActionsUseProjectRelativePaths() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 340, height: 470), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        var actions: [NavigatorFileAction] = []; nav.onFileAction = { actions.append($0) }
        var chosen: String?; nav.onSelectTab = { chosen = $0 }
        var closed: String?; nav.onCloseTab = { closed = $0 }
        var branch: String?; nav.onBranch = { branch = $0 }
        let doc = "Sources/main.swift", key = "doc:" + doc
        let icon = WorkspaceFileIcon.forPath(doc)
        nav.showOpenTabs([WorkspaceTab(key: key, label: "main.swift", detail: doc, symbol: icon.symbol,
            unsaved: true, preview: true, colourRole: icon.role)], selected: key)
        nav.restoreFolders(["Sources"])
        try await nav.start()
        nav.view.layoutSubtreeIfNeeded()
        let table = try #require(descendant(nav.view, NSOutlineView.self))
        try await awaitRow("OPEN FILES", in: table)
        try await awaitRow("FOLDERS", index: 2, in: table)
        try await awaitRow("main.swift", index: 4, in: table)
        try pressKey(table, row: 1)
        #expect(chosen == key)
        let tab = try #require(table.view(atColumn: 0, row: 1, makeIfNecessary: true))
        let close = try #require(descendant(tab, NSButton.self, where: { $0.accessibilityLabel() == "Close main.swift" }))
        close.performClick(nil)
        #expect(closed == key)
        let node = try #require(table.item(atRow: 4))
        let item = try #require(nav.outlineView(table, pasteboardWriterForItem: node) as? NSPasteboardItem)
        #expect(item.string(forType: .init("app.pi.editor.path")) == doc)
        try pressKey(table, row: 4, code: 120, text: "\u{F705}")
        let rename = try #require(descendant(nav.view, NSTextField.self, where: { $0.accessibilityLabel() == "Rename main.swift" }))
        if let editor = rename.currentEditor() { editor.string = "Updated.swift" }
        else { rename.stringValue = "Updated.swift" }
        #expect(nav.control(rename, textView: NSTextView(), doCommandBy: #selector(NSResponder.insertNewline(_:))))
        #expect(actions == [.rename(doc, "Sources/Updated.swift")])
        nav.showOpenTabs([], selected: nil)
        try await awaitRow("main.swift", index: 2, in: table)
        #expect(nav.expandedFolders == ["Sources"])
        let treeReads = api.treePaths
        nav.showSearch()
        branch = nil
        nav.refreshGitStatus()
        let clock = ContinuousClock(), until = clock.now.advanced(by: .seconds(2))
        while branch == nil, clock.now < until { await Task.yield() }
        #expect(branch == "main")
        #expect(api.treePaths == treeReads)
        #expect(descendant(nav.view, NSSearchField.self)?.isHidden == false)
    }

    @Test func statusMarksAndFileIconsRepresentDifferentKinds() {
        #expect(NavigatorGitMark(status: " M") == .modified)
        #expect(NavigatorGitMark(status: "AM") == .added)
        #expect(NavigatorGitMark(status: "??") == .untracked)
        #expect(NavigatorGitMark(status: "  ") == nil)
        #expect(WorkspaceFileIcon.forPath("Sources/MAIN.SWIFT").role == "peach")
        #expect(WorkspaceFileIcon.forPath("docs/readme.md").symbol != WorkspaceFileIcon.forPath("image.png").symbol)
        #expect(WorkspaceFileIcon.forPath("unknown").role == nil)
    }
}

@MainActor
private final class NavigatorFixture: EditorAPI {
    var searchKind: String?
    var changePaths: [String] = []
    var changeReply: Fields = [:]
    var failChanges = false
    var treePaths: [String] = []
    var lateFolder = false
    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        switch op {
        case "tree":
            let path = fields["path"] as? String ?? ""
            treePaths.append(path)
            if path == "Sources" { return ["entries": [["path": "Sources/main.swift", "name": "main.swift", "dir": false]]] }
            if path == "Late" { return ["entries": [["path": "Late/inside.md", "name": "inside.md", "dir": false]]] }
            if fields["offset"] as? Int == 160 {
                var entries: [Fields] = [["path": "z.txt", "name": "z.txt", "dir": false]]
                if lateFolder { entries.append(["path": "Late", "name": "Late", "dir": true]) }
                return ["entries": entries]
            }
            return ["entries": [["path": "Sources", "name": "Sources", "dir": true]], "next": 160]
        case "search":
            searchKind = fields["kind"] as? String
            return ["hits":[["path":"Sources/main.swift","line":4,"preview":"call()"]],"limited":true]
        case "git":
            return ["repo": true, "branch": "main", "files": [["path": "Sources/main.swift", "status": " M"]], "limited": false]
        case "gitChanges":
            changePaths.append(fields["doc"] as? String ?? "")
            if failChanges { throw EditorIssue(code: "invalid", message: "Git unavailable") }
            return changeReply
        default: throw EditorIssue(code:"invalid",message:"Unexpected operation.")
        }
    }
}
