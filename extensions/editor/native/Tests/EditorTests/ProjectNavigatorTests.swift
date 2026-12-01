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
        let resultMenu = try rowMenu(0, in: table, window: window)
        #expect(resultMenu.item(withTitle: "File History") == nil)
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
            ["Open Diff", "Open Source", "File History", "Copy Path", "Reveal in Finder", "Note on File…"])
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
        #expect(unavailableMenu.items.filter { !$0.isSeparatorItem }.map(\.title) == ["File History", "Copy Path", "Note on File…"])
        let deletedMenu = try rowMenu(2, in: table, window: window)
        #expect(deletedMenu.items.filter { !$0.isSeparatorItem }.map(\.title) == ["Open Diff", "File History", "Copy Path", "Note on File…"])
        let previewDeleted = try #require(deletedMenu.item(withTitle: "Open Diff"))
        let historyDeleted = try #require(deletedMenu.item(withTitle: "File History"))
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

        api.changeReply["prefix"] = ""
        api.changeReply["branch"] = "root-main"
        reload.performClick(nil)
        try await awaitLabel("root-main", in: nav.view)
        try choose(historyDeleted)
        #expect(!nav.showsHistory)
        #expect(api.commitRequests.isEmpty)

        api.changeReply["prefix"] = "Nested"
        api.changeReply["branch"] = "feature/changes"
        api.changeReply["files"] = files.filter { ($0["path"] as? String) != "Nested/old.swift" }
        reload.performClick(nil)
        try await awaitRow("image.bin", index: 1, in: table)
        #expect(table.numberOfRows == 2)
        try choose(previewDeleted)
        #expect(previewed.count == 5)
        #expect(table.selectedRow == 1)
        try choose(historyDeleted)
        #expect(!nav.showsHistory)
        #expect(api.commitRequests.isEmpty)

        api.changeReply["files"] = files
        reload.performClick(nil)
        try await awaitRow("old.swift", index: 2, in: table)
        api.commitReplies = [["prefix": "Nested", "commits": [] as [Fields]]]
        let liveDeletedMenu = try rowMenu(2, in: table, window: window)
        #expect(table.selectedRow == 1)
        try choose(try #require(liveDeletedMenu.item(withTitle: "File History")))
        try await awaitLabel("No commits", in: nav.view)
        #expect(api.commitRequests.count == 1)
        #expect(api.commitRequests.first?["doc"] as? String == "Nested/old.swift")
        #expect(api.commitRequests.first?["prefix"] as? String == "Nested")
        #expect(opened == [path])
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

    @Test func narrowChangesRowsKeepCountsBesideTheNameAndStateOnItsOwnLine() async throws {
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
        func expectRowLayout(_ row: NavigatorCell, width: CGFloat) throws {
            row.layoutSubtreeIfNeeded()
            #expect(row.bounds.width == width)
            let visible = [row.additions, row.removals].filter { !$0.isHidden }
            for count in visible {
                let font = try #require(count.font)
                let inkWidth = (count.stringValue as NSString).size(withAttributes: [.font: font]).width
                #expect(count.frame.width >= ceil(inkWidth))
                #expect(count.frame.midY == row.name.frame.midY)
                #expect(count.alignment == .right)
                #expect(row.detail.frame.maxY <= count.frame.minY)
            }
            let firstCount = visible.first?.frame.minX ?? row.detail.frame.maxX
            let rightmost = visible.last?.frame.maxX ?? row.detail.frame.maxX
            #expect(rightmost == row.detail.frame.maxX)
            #expect(row.detail.frame.width >= row.detail.intrinsicContentSize.width)
            #expect(row.name.frame.maxX <= firstCount)
            let font = try #require(row.name.font)
            let nameWidth = ceil((row.name.stringValue as NSString).size(withAttributes: [.font: font]).width) + 6
            if row.context.isHidden {
                #expect(row.name.frame.maxX == firstCount - (visible.isEmpty ? 0 : 5))
            } else {
                #expect(row.name.frame.width >= nameWidth)
            }
        }
        try expectRowLayout(cell, width: 200)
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
        for width: CGFloat in [200, 196] {
            window.setContentSize(.init(width: width, height: 250))
            nav.view.layoutSubtreeIfNeeded()
            let updated = try #require(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? NavigatorCell)
            #expect(updated.detail.stringValue == "Modified · Unsaved")
            #expect(updated.additions.stringValue == "+50" && updated.removals.stringValue == "−50")
            for index in 0..<4 {
                let row = try #require(table.view(atColumn: 0, row: index, makeIfNecessary: true) as? NavigatorCell)
                try expectRowLayout(row, width: width)
            }
        }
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
        var previews: [String] = [], historyPaths: [String] = []
        nav.onPreviewChange = { path, _ in previews.append(path) }
        nav.onShowFileHistory = { historyPaths.append($0) }
        for (row, path) in [(3, "Sources"), (4, doc)] {
            let menu = try rowMenu(row, in: table, window: window)
            let submenu = try #require(menu.item(withTitle: "Copy Path")?.submenu)
            #expect(submenu.items.map(\.title) == ["Relative Path", "Full Path"])
            #expect(submenu.items.map { $0.representedObject as? String } == ["navigator.copyRelativePath", "navigator.copyPath"])
            #expect((menu.item(withTitle: "Open Diff") != nil) == (row == 4))
            #expect((menu.item(withTitle: "File History") != nil) == (row == 4))
            submenu.performActionForItem(at: 0)
            submenu.performActionForItem(at: 1)
            #expect(actions == [.copyRelativePath(path), .copyPath(path)])
            actions.removeAll()
            if let preview = menu.item(withTitle: "Open Diff") { menu.performActionForItem(at: menu.index(of: preview)) }
        }
        #expect(previews == [doc])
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

        nav.showFiles()
        try await awaitRow("main.swift", index: 2, in: table)
        let fileMenu = try rowMenu(2, in: table, window: window)
        let history = try #require(fileMenu.item(withTitle: "File History"))
        fileMenu.performActionForItem(at: fileMenu.index(of: history))
        #expect(historyPaths == [doc])
        nav.showSearch()
        fileMenu.performActionForItem(at: fileMenu.index(of: history))
        #expect(historyPaths == [doc])
        #expect(api.commitRequests.isEmpty)
    }

    @Test func historyLoadsOnDemandAndKeepsPaginationAndPreviewInTheSelectedRepository() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 225, height: 470), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        let file = "Nested/main.swift"
        let first = String(repeating: "a", count: 40), parent = String(repeating: "b", count: 40)
        api.changeReply = ["repo": true, "prefix": "Nested", "branch": "main", "files": [
            ["path": file, "status": "modified", "source": "present"],
        ]]
        api.commitReplies = [
            ["prefix": "Nested", "anchor": first, "next": 1, "commits": [
                ["id": first, "subject": "Adjust spacing", "author": "Author", "time": 1_700_000_000],
            ]],
            ["prefix": "Nested", "anchor": first, "commits": [
                ["id": parent, "subject": "Start the project", "author": "Author", "time": 1_690_000_000],
            ]],
            ["prefix": "Nested", "anchor": first, "commits": [
                ["id": first, "subject": "Adjust spacing", "author": "Author", "time": 1_700_000_000],
            ]],
        ]
        api.commitFilesReply = ["parent": parent, "files": [
            ["path": file, "status": "modified", "added": 9, "removed": 1],
        ]]
        var workingPreviews: [String] = [], commitPreviews: [NavigatorCommitFile] = [], eagerOpens: [String] = []
        var branchMenuRequests: [String] = []
        nav.onBranchMenu = { branchMenuRequests.append($0); return NSMenu() }
        nav.onPreviewCommitFile = { commitPreviews.append($0) }
        nav.onPreviewChange = { path, _ in workingPreviews.append(path) }
        nav.onOpen = { path, _ in eagerOpens.append(path) }
        nav.showChanges(doc: file)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("main.swift", in: table)
        #expect(api.commitRequests.isEmpty)
        let label = try #require(descendant(nav.view, WorkspaceMenuLabel.self))
        let click = try #require(NSEvent.mouseEvent(with: .rightMouseDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        #expect(label.menu(for: click) != nil)
        #expect(branchMenuRequests == ["main"])
        try pressKey(table, row: 0)
        let commits = try #require(descendant(nav.view, NSButton.self) { $0.accessibilityLabel() == "Show commits" })
        commits.performClick(nil)
        try await awaitRow("Adjust spacing", in: table)
        try await awaitRow("More commits…", index: 1, in: table)
        #expect(api.commitRequests[0]["prefix"] as? String == "Nested")
        #expect(api.commitRequests[0]["anchor"] == nil)
        try pressKey(table, row: 1)
        try await awaitRow("Start the project", index: 1, in: table)
        #expect(api.commitRequests[1]["anchor"] as? String == first)
        #expect(api.commitRequests[1]["offset"] as? Int == 1)
        try pressKey(table, row: 0)
        try await awaitLabel("Commit Files", in: nav.view)
        try await awaitRow("main.swift", in: table)
        #expect(label.stringValue == "Adjust spacing" && label.accessibilityRole() == .staticText)
        #expect(label.menu(for: click) == nil && branchMenuRequests == ["main"])
        #expect(api.commitFileRequests.first?["prefix"] as? String == "Nested")
        #expect(api.commitFileRequests.first?["commit"] as? String == first)
        try pressKey(table, row: 0)
        #expect(commitPreviews == [NavigatorCommitFile(prefix: "Nested", commit: first, parent: parent, path: file, subject: "Adjust spacing")])
        let backToCommits = try #require(descendant(nav.view, NSButton.self) { $0.accessibilityLabel() == "Back to Commits" })
        backToCommits.performClick(nil)
        try await awaitRow("Start the project", index: 1, in: table)
        let backToChanges = try #require(descendant(nav.view, NSButton.self) { $0.accessibilityLabel() == "Back to Changes" })
        backToChanges.performClick(nil)
        try await awaitRow("main.swift", in: table)
        #expect(table.selectedRow == 0)
        #expect(workingPreviews == [file])
        #expect(eagerOpens.isEmpty)
        let fileHistory = try #require(descendant(nav.view, NSButton.self) { $0.accessibilityLabel() == "Show history of the selected file" })
        fileHistory.performClick(nil)
        try await awaitRow("Adjust spacing", in: table)
        try await awaitLabel("File History", in: nav.view)
        #expect(api.commitRequests[2]["doc"] as? String == file)
        #expect(api.commitRequests[2]["prefix"] as? String == "Nested")
    }

    private func choose(_ title: String, in menu: NSMenu) throws {
        let item = try #require(menu.item(withTitle: title))
        #expect(NSApp.sendAction(try #require(item.action), to: item.target, from: item))
    }

    @Test func fileHistoryPreviewsLatestSelectionWithTheVerifiedParentAndNoMatchingFileRow() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 215, height: 330), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); api.replyToHeldCommitFiles(); window.orderOut(nil) }
        let prefix = "Nested", file = "Nested/file.swift"
        let first = String(repeating: "a", count: 40), second = String(repeating: "b", count: 40)
        let parent = String(repeating: "c", count: 40)
        api.commitReplies = [["prefix": prefix, "anchor": first, "commits": [
            ["id": first, "subject": "First shown", "author": "Author", "time": 10],
            ["id": second, "subject": "Second shown", "author": "Author", "time": 1],
        ]]]
        api.holdCommitFilesFor = first
        api.commitFilesReply = ["parent": parent, "files": [] as [Fields], "limited": true]
        var previews: [NavigatorCommitFile] = []
        nav.onPreviewCommitFile = { previews.append($0) }
        nav.showFileHistory(file)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("First shown", in: table)
        try pressKey(table, row: 0)
        try await eventually { api.hasHeldCommitFiles }
        try pressKey(table, code: 125, text: "\u{F701}")
        try await eventually { previews.count == 1 }
        #expect(previews == [.init(prefix: prefix, commit: second, parent: parent, path: file, subject: "Second shown")])
        #expect(api.commitFileRequests.map { $0["commit"] as? String } == [first, second])
        #expect(api.commitFileRequests.allSatisfy { $0["prefix"] as? String == prefix })
        #expect(table.numberOfRows == 2 && table.selectedRow == 1)
        #expect(window.firstResponder === table)
        try await awaitLabel("File History", in: nav.view)
        api.replyToHeldCommitFiles()
        try await eventually { api.repliedToHeldCommitFiles }
        #expect(previews.map(\.commit) == [second])
    }

    @Test func historyMenusActOnTheClickedIdentityAndOfferOpenForDeletedFiles() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 250, height: 330), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        let prefix = "Nested", file = "Nested/current.txt", deleted = "Nested/deleted.txt"
        let first = String(repeating: "a", count: 40), second = String(repeating: "b", count: 40)
        let page: Fields = ["prefix": prefix, "anchor": first, "commits": [
            ["id": first, "subject": "Current selection", "author": "Author", "time": 10],
            ["id": second, "subject": "Clicked subject", "author": "Author", "time": 1],
        ]]
        api.commitReplies = [page, page]
        api.commitFilesReply = ["files": [
            ["path": file, "status": "added"], ["path": deleted, "status": "deleted"],
            ["path": "Elsewhere/outside.txt", "status": "added"],
        ]]
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        var notices: [String] = [], opened: [String] = [], actions: [NavigatorFileAction] = []
        var previews: [NavigatorCommitFile] = [], compared: [String] = []
        nav.clipboard = EditorClipboard(pasteboard: board) { notices.append($0) }
        nav.onOpenCurrentFile = { opened.append($0) }
        nav.onFileAction = { actions.append($0) }
        nav.onPreviewCommitFile = { previews.append($0) }
        nav.onCompareWithCommit = { compared += [$0, $1] }
        nav.showFileHistory(file)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("Clicked subject", index: 1, in: table)
        table.selectRowIndexes(IndexSet(integer: 0), byExtendingSelection: false)
        let commits = try rowMenu(1, in: table, window: window)
        #expect(commits.items.filter { !$0.isSeparatorItem }.map(\.title) ==
            ["Show Commit Files", "Compare Working Tree with This Commit", "Copy Commit ID", "Copy Subject"])
        try choose("Copy Commit ID", in: commits)
        #expect(board.string(forType: .string) == second)
        try choose("Copy Subject", in: commits)
        #expect(board.string(forType: .string) == "Clicked subject")
        #expect(notices == ["Commit ID copied.", "Commit subject copied."])
        #expect(table.selectedRow == 0)
        try choose("Show Commit Files", in: commits)
        try await awaitRow("deleted.txt", index: 1, in: table)
        #expect(table.numberOfRows == 2)
        #expect(api.commitFileRequests.first?["commit"] as? String == second)
        try choose("Copy Commit ID", in: commits)
        #expect(board.string(forType: .string) == "Clicked subject")

        table.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false)
        let fileMenu = try rowMenu(0, in: table, window: window)
        let deletedMenu = try rowMenu(1, in: table, window: window)
        #expect(fileMenu.items.filter { !$0.isSeparatorItem }.map(\.title) ==
            ["Open Change", "Open Current File", "Copy Path", "File History"])
        #expect(deletedMenu.items.filter { !$0.isSeparatorItem }.map(\.title) ==
            ["Open Change", "Open Current File", "Copy Path", "File History"])
        try choose("Open Current File", in: fileMenu)
        try choose("Open Current File", in: deletedMenu)
        #expect(opened == [file, deleted])
        try choose("Open Change", in: deletedMenu)
        #expect(previews == [.init(prefix: prefix, commit: second, parent: nil, path: deleted, subject: "Clicked subject")])
        let paths = try #require(fileMenu.item(withTitle: "Copy Path")?.submenu)
        try choose("Relative Path", in: paths)
        try choose("Full Path", in: paths)
        #expect(actions == [.copyRelativePath(file), .copyPath(file)])
        #expect(table.selectedRow == 1)
        try choose("File History", in: deletedMenu)
        try await awaitRow("Clicked subject", index: 1, in: table)
        try choose("Open Current File", in: deletedMenu)
        #expect(opened == [file, deleted])
        #expect(api.commitRequests.last?["doc"] as? String == deleted)
        #expect(api.commitRequests.last?["prefix"] as? String == prefix)
        let compareMenu = try rowMenu(1, in: table, window: window)
        try choose("Compare Working Tree with This Commit", in: compareMenu)
        try await eventually { !api.changeRequests.isEmpty }
        #expect(compared == [prefix, second])
        #expect(api.changeRequests.last?["prefix"] as? String == prefix)
        #expect(api.changeRequests.last?["doc"] == nil)
    }

    private func eventually(_ condition: () -> Bool) async throws {
        let clock = ContinuousClock(), deadline = clock.now.advanced(by: .seconds(2))
        while !condition(), clock.now < deadline { await Task.yield() }
        try #require(condition())
    }

    @Test func emptyCommitMovesAndResetsComparisonInItsExactRepository() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 430), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        let commit = "1a2b3c4" + String(repeating: "d", count: 33)
        let file = "Nested/working.txt"
        let root: Fields = ["repo": true, "prefix": "", "branch": "root-main"]
        let nested: Fields = ["repo": true, "prefix": "Nested", "branch": "nested-main", "files": [
            ["path": file, "status": "modified", "source": "present"],
        ]]
        api.commitReplies = [["prefix": "Nested", "anchor": commit, "commits": [
            ["id": commit, "subject": "Empty commit", "author": "Author", "time": 1_700_000_000],
        ]]]
        api.commitFilesReply = ["files": [] as [Fields]]
        var compared: [String] = [], requestsAtAction: [Int] = []
        nav.onCompareWithCommit = { prefix, id in
            compared += [prefix, id]
            requestsAtAction.append(api.changeRequests.count)
            api.changeReply = nested
            nav.setComparisonBase(prefix: prefix, commit: id)
        }
        nav.onCompareWithLastCommit = {
            requestsAtAction.append(api.changeRequests.count)
            nav.setComparisonBase(prefix: nil, commit: nil)
        }
        defer { nav.onCompareWithCommit = nil; nav.onCompareWithLastCommit = nil }
        api.changeReply = root
        nav.showChanges()
        try await awaitLabel("root-main", in: nav.view)
        let reset = try #require(descendant(nav.view, NSButton.self) { $0.title == "Compare with Last Commit" })
        #expect(reset.isHidden)
        nav.showFileHistory(file)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("Empty commit", in: table)
        #expect(api.commitRequests.first?["doc"] as? String == file)
        #expect(api.commitRequests.first?["prefix"] == nil)
        let menu = try rowMenu(0, in: table, window: window)
        try choose("Show Commit Files", in: menu)
        try await awaitLabel("No changed files", in: nav.view)
        let compare = try #require(descendant(nav.view, NSButton.self) { $0.title == "Compare Working Tree with This Commit" })
        nav.view.layoutSubtreeIfNeeded()
        #expect(!compare.isHidden && compare.frame.width <= 182 && compare.frame.height > 27)
        #expect(NSApp.sendAction(try #require(compare.action), to: compare.target, from: compare))
        try await awaitRow("working.txt", in: table)
        try await awaitLabel("Compared with 1a2b3c4", in: nav.view)
        try await awaitLabel("nested-main", in: nav.view)
        #expect(compared == ["Nested", commit])
        #expect(api.changeRequests.last?["prefix"] as? String == "Nested")
        #expect(api.changeRequests.last?["doc"] == nil)
        #expect(compare.isHidden && !reset.isHidden)
        let label = try #require(descendant(nav.view, NSTextField.self) { $0.stringValue == "Compared with 1a2b3c4" })
        let branch = try #require(descendant(nav.view, WorkspaceMenuLabel.self))
        let list = try #require(table.enclosingScrollView)
        nav.view.layoutSubtreeIfNeeded()
        #expect(label.cell?.wraps == true)
        #expect(branch.frame.maxY <= label.frame.minY && label.frame.maxY <= reset.frame.minY)
        #expect(reset.frame.maxY <= list.frame.minY && list.frame.height > 240)

        api.changeReply = root
        nav.showChanges()
        try await awaitLabel("root-main", in: nav.view)
        #expect(label.isHidden && reset.isHidden)
        api.changeReply = nested
        nav.showChanges(doc: file)
        try await awaitLabel("Compared with 1a2b3c4", in: nav.view)
        #expect(!reset.isHidden)
        #expect(NSApp.sendAction(try #require(reset.action), to: reset.target, from: reset))
        try await awaitRow("working.txt", in: table)
        #expect(label.isHidden && reset.isHidden)
        #expect(requestsAtAction == [1, 4])
        #expect(api.changeRequests.count == 5)
        #expect(api.changeRequests.last?["prefix"] as? String == "Nested")
        #expect(api.changeRequests.last?["doc"] == nil)
    }

    @Test(arguments: [false, true])
    func comparisonResetClearsCachedRowsBeforeTheReplacementReply(reopen: Bool) async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 300), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); api.releaseHeldChanges(); window.orderOut(nil) }
        let prefix = "Nested", doc = "Nested/working.txt"
        let base = String(repeating: "a", count: 40)
        let old: Fields = ["repo": true, "prefix": prefix, "branch": "main", "files": [
            ["path": doc, "status": "modified", "source": "present", "added": 12, "removed": 4],
            ["path": "Nested/z-old.txt", "status": "deleted", "source": "absent", "added": 0, "removed": 2],
        ]]
        let current: Fields = ["repo": true, "prefix": prefix, "branch": "main", "files": [
            ["path": doc, "status": "modified", "source": "present", "added": 2, "removed": 1],
        ]]
        api.changeReply = old
        var previews: [String] = []
        nav.onPreviewChange = { path, _ in previews.append(path) }
        nav.setComparisonBase(prefix: prefix, commit: base)
        nav.showChanges(doc: doc)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("z-old.txt", index: 1, in: table)
        try await awaitLabel("Compared with aaaaaaa", in: nav.view)
        nav.setDraftChanges([doc: .init(repositoryPrefix: prefix, added: 30, removed: 10)])
        #expect(nav.orderedChangeFiles.first?.added == 30)
        nav.view.layoutSubtreeIfNeeded()
        let menu = try rowMenu(0, in: table, window: window)
        let stale = try #require(menu.item(withTitle: "Open Diff"))

        api.holdChanges = true
        nav.refreshGit(in: [prefix], changesVisible: true)
        try await api.awaitHeldChange(2)
        #expect(table.numberOfRows == 2)
        #expect(nav.orderedChangeFiles.first?.added == 30)
        if reopen { nav.view.isHidden = true }
        nav.setComparisonBase(prefix: nil, commit: nil)
        if reopen {
            nav.view.isHidden = false
            nav.showChanges(doc: doc)
        } else {
            nav.refreshGit(in: [prefix], changesVisible: true)
        }
        try await api.awaitHeldChange(3)
        #expect(table.numberOfRows == 0)
        #expect(nav.orderedChangeFiles.isEmpty)
        try await awaitLabel("Loading…", in: nav.view)
        #expect(NSApp.sendAction(try #require(stale.action), to: stale.target, from: stale))
        #expect(previews.isEmpty)
        api.replyToHeldChange(2, with: old)
        api.replyToHeldChange(3, with: current)
        try await awaitRow("working.txt", in: table)
        #expect(table.numberOfRows == 1)
        #expect(nav.orderedChangeFiles.first?.unsaved == true)
        #expect(nav.orderedChangeFiles.first?.added == nil)
        #expect(NSApp.sendAction(try #require(stale.action), to: stale.target, from: stale))
        #expect(previews.isEmpty)
        let freshMenu = try rowMenu(0, in: table, window: window)
        let fresh = try #require(freshMenu.item(withTitle: "Open Diff"))
        #expect(NSApp.sendAction(try #require(fresh.action), to: fresh.target, from: fresh))
        #expect(previews == [doc])
    }

    @Test func comparisonChangeKeepsCachedRowsAndDraftCountsForAnUnrelatedRepository() async throws {
        _ = NSApplication.shared
        let api = NavigatorFixture(), nav = ProjectNavigator(api: api)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 200, height: 300), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = nav.view
        defer { nav.stop(); window.orderOut(nil) }
        let prefix = "Elsewhere", doc = "Elsewhere/other.txt"
        api.changeReply = ["repo": true, "prefix": prefix, "branch": "other", "files": [
            ["path": doc, "status": "modified", "source": "present", "added": 7, "removed": 1],
        ]]
        nav.setDraftChanges([doc: .init(repositoryPrefix: prefix, added: 8, removed: 2)])
        nav.showChanges(doc: doc)
        let table = try #require(descendant(nav.view, NSTableView.self))
        try await awaitRow("other.txt", in: table)
        nav.setComparisonBase(prefix: "Nested", commit: String(repeating: "b", count: 40))
        nav.refreshGit(in: ["Nested"], changesVisible: true)
        #expect(table.numberOfRows == 1)
        #expect(nav.orderedChangeFiles.first?.added == 8)
        #expect(api.changeRequests.count == 1)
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
    var changeRequests: [Fields] = []
    var changeReply: Fields = [:]
    var holdChanges = false
    private var heldChanges: [Int: CheckedContinuation<Void, any Error>] = [:]
    private var releasedChanges: [Int: Fields] = [:]
    var failChanges = false
    var commitRequests: [Fields] = []
    var commitFileRequests: [Fields] = []
    var commitReplies: [Fields] = []
    var commitFilesReply: Fields = [:]
    var holdCommitFilesFor: String?
    private var heldCommitFiles: CheckedContinuation<Void, Never>?
    var hasHeldCommitFiles: Bool { heldCommitFiles != nil }
    private(set) var repliedToHeldCommitFiles = false
    var treePaths: [String] = []
    var lateFolder = false

    func awaitHeldChange(_ request: Int) async throws {
        let clock = ContinuousClock(), until = clock.now.advanced(by: .seconds(2))
        while heldChanges[request] == nil, clock.now < until { await Task.yield() }
        try #require(heldChanges[request] != nil)
    }

    func replyToHeldChange(_ request: Int, with reply: Fields) {
        guard let held = heldChanges.removeValue(forKey: request) else { return }
        releasedChanges[request] = reply
        held.resume()
    }

    func releaseHeldChanges() {
        for change in heldChanges.values { change.resume(throwing: CancellationError()) }
        heldChanges.removeAll()
    }

    func replyToHeldCommitFiles() {
        heldCommitFiles?.resume()
        heldCommitFiles = nil
    }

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
            changeRequests.append(fields)
            changePaths.append(fields["doc"] as? String ?? "")
            if failChanges { throw EditorIssue(code: "invalid", message: "Git unavailable") }
            if holdChanges {
                let request = changeRequests.count
                try await withCheckedThrowingContinuation { heldChanges[request] = $0 }
                let reply = releasedChanges.removeValue(forKey: request)
                return try #require(reply)
            }
            return changeReply
        case "gitCommits":
            commitRequests.append(fields)
            guard !commitReplies.isEmpty else { throw EditorIssue(code: "invalid", message: "Unexpected history request") }
            return commitReplies.removeFirst()
        case "gitCommitFiles":
            commitFileRequests.append(fields)
            if let holdCommitFilesFor, fields["commit"] as? String == holdCommitFilesFor {
                await withCheckedContinuation { heldCommitFiles = $0 }
                repliedToHeldCommitFiles = true
            }
            return commitFilesReply
        default: throw EditorIssue(code:"invalid",message:"Unexpected operation.")
        }
    }
}
