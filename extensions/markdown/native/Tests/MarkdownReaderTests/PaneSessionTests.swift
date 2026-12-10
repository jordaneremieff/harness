import AppKit
import EditorFeature
import Foundation
import MarkdownCore
import ReaderFeature
import Testing
@testable import MarkdownReader

@MainActor @Suite struct PaneSessionTests {
    private func makeSession(root: String = "/srv/repo", repoRoot: String? = nil, section: ExplorerState.Section = .files) -> PaneSession {
        let state = ReadingStateStore(directory: nil)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pane-session-\(UUID().uuidString)")
        return PaneSession(root: PaneRoot(path: root, git: true, repositoryRoot: repoRoot ?? root),
                           state: state, storeRoot: nil, stateDirectory: dir, initialSection: section)
    }

    @Test func tabsDeduplicateInsertRightOfActiveAndHandlePreviewReplacementAndPromotion() {
        let session = makeSession()
        let firstId = UUID()
        let first = session.openTab(subject: .stored(root: "/store", storeId: "a", document: "md-0123456789abcdef0123", pin: nil),
                                    kind: "published", title: "First", preview: false, id: firstId)
        #expect(session.tabs.count == 1 && session.active == firstId && session.preview == nil && !first.existed)

        // Opening a preview tab inserts right of active and marks preview.
        let prev1 = session.openTab(subject: .file(path: "/srv/repo/a.md"), kind: "local-file", title: "a.md", preview: true)
        #expect(session.tabs.map(\.title) == ["First", "a.md"])
        #expect(session.preview == prev1.tab.id && session.active == prev1.tab.id && prev1.tab.preview)

        // Selecting another entry replaces the preview tab in place.
        let prev2 = session.openTab(subject: .code(root: "/srv/repo", path: "src/app.ts"), kind: "code", title: "app.ts", preview: true)
        #expect(session.tabs.map(\.title) == ["First", "app.ts"])
        #expect(prev2.replacedPreview?.id == prev1.tab.id)
        #expect(session.preview == prev2.tab.id && session.active == prev2.tab.id)

        // Re-opening the same preview entry with preview: true keeps it preview; preview: false promotes it.
        let stillPreview = session.openTab(subject: .code(root: "/srv/repo", path: "src/app.ts"), kind: "code", title: "app.ts", preview: true)
        #expect(stillPreview.existed && stillPreview.tab.id == prev2.tab.id && stillPreview.tab.preview)
        let kept = session.openTab(subject: .code(root: "/srv/repo", path: "src/app.ts"), kind: "code", title: "app.ts", preview: false)
        #expect(kept.existed && kept.tab.id == prev2.tab.id && !kept.tab.preview && session.preview == nil)

        // Switching to first tab and opening an ordinary tab inserts right of first (between First and app.ts).
        session.activateTab(firstId)
        let middle = session.openTab(subject: .comparison(root: "/srv/repo", compare: .uncommitted), kind: "comparison", title: "Changes", preview: false, shownPath: "src/app.ts")
        #expect(session.tabs.map(\.title) == ["First", "Changes", "app.ts"])
        #expect(session.active == middle.tab.id)

        // Pinning a stored document updates its existing tab instead of duplicating.
        let pin = TabSubject.Pin(revision: 2, digest: "sha256:" + String(repeating: "a", count: 64))
        let pinned = session.openTab(subject: .stored(root: "/store", storeId: "a", document: "md-0123456789abcdef0123", pin: pin),
                                     kind: "published", title: "First", preview: false)
        #expect(pinned.existed && pinned.tab.id == firstId && session.tabs.count == 3)
        if case .stored(_, _, _, let storedPin) = session.tab(id: firstId)?.subject {
            #expect(storedPin == pin)
        } else { Issue.record("Expected stored subject") }
    }

    @Test func closingTabsActivatesRightElseLeftElseEmptyAndCyclingWraps() {
        let session = makeSession()
        let t1 = session.openTab(subject: .file(path: "/srv/repo/1.md"), kind: "local-file", title: "1", preview: false).tab.id
        let t2 = session.openTab(subject: .file(path: "/srv/repo/2.md"), kind: "local-file", title: "2", preview: false).tab.id
        let t3 = session.openTab(subject: .file(path: "/srv/repo/3.md"), kind: "local-file", title: "3", preview: false).tab.id

        // Cycling wraps in both directions and 1-based indexing selects exact tabs.
        #expect(session.active == t3)
        #expect(session.nextTabID() == t1)
        #expect(session.previousTabID() == t2)
        #expect(session.tabID(at: 1) == t1 && session.tabID(at: 2) == t2 && session.tabID(at: 3) == t3 && session.tabID(at: 4) == nil)

        // Closing an inactive tab keeps active unchanged.
        let inactive = session.closeTab(t1)
        #expect(inactive?.wasActive == false && session.active == t3 && session.tabs.map(\.id) == [t2, t3])

        // Re-insert t1 at start via active=t2 -> right, then test closing middle activates right, closing last activates left.
        session.activateTab(t2)
        let closedRight = session.closeTab(t2)
        #expect(closedRight?.wasActive == true && closedRight?.nextActive?.id == t3 && session.active == t3)

        let closedLast = session.closeTab(t3)
        #expect(closedLast?.wasActive == true && closedLast?.nextActive == nil && session.active == nil && session.tabs.isEmpty)
    }

    @Test func readToSourcePromotionKeepsTabIdAndClearsPreview() {
        let session = makeSession()
        let tabId = UUID()
        _ = session.openTab(subject: .file(path: "/srv/repo/doc.md"), kind: "local-file", title: "doc.md", preview: true, id: tabId)
        #expect(session.preview == tabId)
        let promoted = session.promoteReadingToDraft(id: tabId, kind: "local-file", title: "doc.md", dirty: true)
        #expect(promoted && session.preview == nil)
        let tab = session.tab(id: tabId)
        #expect(tab?.subject == .draft(tabId) && tab?.dirty == true && tab?.preview == false)
    }

    @Test func paneEnvelopeAndLiveTabsMatchWireContract() throws {
        let session = makeSession(root: "/srv/repo/worktree", repoRoot: "/srv/repo")
        let docId = "md-0123456789abcdef0123"
        _ = session.openTab(subject: .stored(root: "/store", storeId: "0123456789abcdef0123456789abcdef", document: docId, pin: nil),
                            kind: "published", title: "Spec", preview: false)
        _ = session.openTab(subject: .file(path: "/srv/repo/.pi/markdown/plans/tabs.md"), kind: "local-file", title: "Tabs Plan", preview: false)
        _ = session.openTab(subject: .file(path: "/srv/repo/worktree/docs/guide.md"), kind: "local-file", title: "Guide", preview: false)
        _ = session.openTab(subject: .code(root: "/srv/repo/worktree", path: "src/main.ts"), kind: "code", title: "main.ts", preview: true)
        _ = session.openTab(subject: .comparison(root: "/srv/repo/worktree", compare: .uncommitted), kind: "comparison", title: "Changes", preview: false, shownPath: "src/main.ts")

        let envelope = session.paneEnvelope()
        try ReaderBridgeCodec.validateNativeEnvelope(envelope)
        #expect(envelope["v"] as? Int == 7 && envelope["type"] as? String == "pane" && envelope["explorerAvailable"] as? Bool == true)
        let root = try #require(envelope["root"] as? [String: Any])
        #expect(root["path"] as? String == "/srv/repo/worktree" && root["git"] as? Bool == true)
        let tabs = try #require(envelope["tabs"] as? [[String: Any]])
        #expect(tabs.count == 5)
        #expect(tabs[0]["documentId"] as? String == docId && tabs[0]["kind"] as? String == "published")
        #expect(tabs[1]["repositoryPath"] as? String == "plans/tabs.md" && tabs[1]["filePath"] as? String == "/srv/repo/.pi/markdown/plans/tabs.md")
        #expect(tabs[2]["path"] as? String == "docs/guide.md" && tabs[2]["filePath"] as? String == "/srv/repo/worktree/docs/guide.md")
        #expect(tabs[3]["kind"] as? String == "code" && tabs[3]["path"] as? String == "src/main.ts" && tabs[3]["preview"] as? Bool == true)
        #expect(tabs[4]["kind"] as? String == "comparison" && tabs[4]["path"] as? String == "src/main.ts" && tabs[4]["active"] as? Bool == true)
        #expect((tabs[4]["compare"] as? [String: Any])?["kind"] as? String == "uncommitted")

        // Live protocol reports "project" for both code and comparison tabs.
        let workspaceId = UUID()
        let liveTabs = session.liveTabs(workspaceId: workspaceId)
        #expect(liveTabs.map(\.kind) == ["published", "local-file", "local-file", "project", "project"])
        #expect(liveTabs.map(\.preview) == [false, false, false, true, false])
        #expect(liveTabs.map(\.active) == [false, false, false, false, true])
        #expect(liveTabs.allSatisfy { $0.handle.hasPrefix(workspaceId.uuidString + ":") })
    }

    @Test func dirtyDraftDoesNotBlockRemoteReadingAndInactiveTabHandleReturnsStale() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ws-live-tabs-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let workspace = EditorWorkspace(directory: dir, store: nil)
        workspace.webReady = true
        workspace.add(DraftRecord(title: "Dirty", source: "unsaved text", destination: .scratchpad, savedSource: nil))
        #expect(workspace.active?.session.isDirty == true)
        // Dirty draft never refuses remote navigation.
        #expect(workspace.mayOpenReading(remotely: true) == true)

        // Held passage still refuses remote navigation.
        workspace.pageHeld = NSRange(location: 0, length: 4)
        #expect(workspace.mayOpenReading(remotely: true) == false)
        workspace.pageHeld = nil

        // Inactive tab handle returns stale with the exact contract sentence; unknown returns closed.
        let inactiveTab = UUID()
        workspace.isInactiveTab = { $0 == inactiveTab.uuidString }
        let staleCommand = LiveCommand(requestId: "r1", workspace: workspace.id.uuidString, document: inactiveTab.uuidString, op: "read")
        let staleResult = await workspace.handleLive(staleCommand)
        #expect(staleResult.status == "stale" && staleResult.message == "That tab is not active. Show it first.")

        let closedCommand = LiveCommand(requestId: "r2", workspace: workspace.id.uuidString, document: UUID().uuidString, op: "read")
        let closedResult = await workspace.handleLive(closedCommand)
        #expect(closedResult.status == "closed")
        await workspace.closeViews()
    }

    @Test func menusAndControlTabKeyEquivalentsMatchContract() throws {
        _ = NSApplication.shared
        let state = ReadingStateStore(directory: nil)
        let platform = CheckRunner.platform()
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("menu-check-\(UUID().uuidString)")
        let delegate = AppDelegate(mode: .direct)
        let zoom = ReaderPageZoom.make(defaults: ReaderPageZoom.checkDefaults())
        delegate.applicationWillFinishLaunching(Notification(name: NSApplication.willFinishLaunchingNotification))
        _ = zoom
        let menu = delegate.buildMenu()

        func find(menuTitle: String, itemTitle: String) -> NSMenuItem? {
            menu.item(withTitle: menuTitle)?.submenu?.item(withTitle: itemTitle)
        }
        // Check every required menu item & key equivalent.
        let closeTab = try #require(find(menuTitle: "File", itemTitle: "Close Tab"))
        #expect(closeTab.keyEquivalent == "w" && closeTab.keyEquivalentModifierMask == .command && closeTab.action == #selector(AppDelegate.closeTab(_:)))
        let closeReader = try #require(find(menuTitle: "Markdown Reader", itemTitle: "Close Reader"))
        #expect(closeReader.keyEquivalent == "q" && closeReader.keyEquivalentModifierMask == .command)
        let newScratch = try #require(find(menuTitle: "File", itemTitle: "New Scratchpad"))
        #expect(newScratch.keyEquivalent == "n" && newScratch.keyEquivalentModifierMask == .command)
        let openItem = try #require(find(menuTitle: "File", itemTitle: "Open…"))
        #expect(openItem.keyEquivalent == "o" && openItem.keyEquivalentModifierMask == .command && openItem.action == #selector(AppDelegate.openPalette(_:)))
        let libItem = try #require(find(menuTitle: "File", itemTitle: "Library"))
        #expect(libItem.keyEquivalent == "l" && libItem.keyEquivalentModifierMask == [.command, .shift])
        let draftsItem = try #require(find(menuTitle: "File", itemTitle: "Recoverable Drafts"))
        #expect(draftsItem.keyEquivalent == "d" && draftsItem.keyEquivalentModifierMask == [.command, .shift])
        let explorerItem = try #require(find(menuTitle: "View", itemTitle: "Show Explorer"))
        #expect(explorerItem.keyEquivalent == "s" && explorerItem.keyEquivalentModifierMask == [.command, .control])
        #expect(find(menuTitle: "View", itemTitle: "Show Outline") == nil)
        let keepItem = try #require(find(menuTitle: "Document", itemTitle: "Keep"))
        #expect(keepItem.keyEquivalent == "k" && keepItem.keyEquivalentModifierMask == .command)
        let nextTab = try #require(find(menuTitle: "Window", itemTitle: "Show Next Tab"))
        #expect(nextTab.keyEquivalent == "]" && nextTab.keyEquivalentModifierMask == [.command, .shift])
        let prevTab = try #require(find(menuTitle: "Window", itemTitle: "Show Previous Tab"))
        #expect(prevTab.keyEquivalent == "[" && prevTab.keyEquivalentModifierMask == [.command, .shift])
        for n in 1...8 {
            let tabItem = try #require(find(menuTitle: "Window", itemTitle: "Select Tab \(n)"))
            #expect(tabItem.keyEquivalent == String(n) && tabItem.keyEquivalentModifierMask == .command && tabItem.tag == n)
        }
        // Verify no other menu item uses Command-1..8.
        func collect(_ submenu: NSMenu) -> [NSMenuItem] {
            submenu.items.flatMap { item in [item] + (item.submenu.map(collect) ?? []) }
        }
        let cmdDigits = collect(menu).filter { $0.keyEquivalentModifierMask == .command && ("1"..."8").contains($0.keyEquivalent) }
        #expect(cmdDigits.count == 8 && cmdDigits.allSatisfy { $0.action == #selector(AppDelegate.selectTab(_:)) })

        // Verify Control-Tab and Shift-Control-Tab are intercepted by PaneContainer.performKeyEquivalent.
        let session = PaneSession(root: PaneRoot(path: "/srv/repo"), state: state, storeRoot: nil, stateDirectory: dir)
        let t1 = session.openTab(subject: .file(path: "/srv/repo/a.md"), kind: "local-file", title: "a.md", preview: false).tab.id
        let t2 = session.openTab(subject: .file(path: "/srv/repo/b.md"), kind: "local-file", title: "b.md", preview: false).tab.id
        session.activateTab(t1)
        let model = ReaderModel(reference: .file(path: "/srv/repo/a.md"), platform: platform, state: state)
        let surface = ReaderSurface(model: model, state: state, draftDirectory: dir.appendingPathComponent("Drafts"))
        let project = ProjectSurface(state: state, platform: platform, stateDirectory: dir, projectService: session.projects)
        let container = PaneContainer(session: session, document: surface, project: project)
        let ctrlTab = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .control, timestamp: 0,
                                                    windowNumber: 0, context: nil, characters: "\t", charactersIgnoringModifiers: "\t",
                                                    isARepeat: false, keyCode: 48))
        #expect(container.performKeyEquivalent(with: ctrlTab) == true)
        #expect(session.active == t2)
        let shiftCtrlTab = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.control, .shift], timestamp: 0,
                                                         windowNumber: 0, context: nil, characters: "\u{19}", charactersIgnoringModifiers: "\u{19}",
                                                         isARepeat: false, keyCode: 48))
        #expect(container.performKeyEquivalent(with: shiftCtrlTab) == true)
        #expect(session.active == t1)
    }

    @Test func explorerMirroringPreservesContentsSectionFromProjectPageAndProjectServiceListsTree() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pane-mirror-\(UUID().uuidString)")
        let repo = dir.appendingPathComponent("folder", isDirectory: true)
        let webRoot = dir.appendingPathComponent("web", isDirectory: true)
        try FileManager.default.createDirectory(at: repo.appendingPathComponent("docs"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: webRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let fixtureSource = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ReaderFeatureTests/Fixtures/ReaderHost", isDirectory: true)
        for (source, destination) in [("index.html", "index.html"), ("host.css", "host.css"), ("host.ts", "host.js")] {
            try FileManager.default.copyItem(at: fixtureSource.appendingPathComponent(source),
                                             to: webRoot.appendingPathComponent(destination))
        }
        try Data("# Hello\n".utf8).write(to: repo.appendingPathComponent("docs/readme.md"))
        let canonical = try #require(ProjectRepository.canonical(repo.path))

        _ = NSApplication.shared
        let state = ReadingStateStore(directory: nil)
        let platform = CheckRunner.platform()
        let session = PaneSession(root: PaneRoot(path: canonical), state: state, storeRoot: nil, stateDirectory: dir, initialSection: .contents)
        let model = ReaderModel(reference: .file(path: "empty:" + canonical), platform: platform, state: state, webRoot: webRoot)
        let surface = ReaderSurface(model: model, state: state, draftDirectory: dir.appendingPathComponent("Drafts"))
        let project = ProjectSurface(state: state, platform: platform, stateDirectory: dir, projectService: session.projects)
        let container = PaneContainer(session: session, document: surface, project: project)

        // When project page reports Explorer state with `files` while stored section is `contents`,
        // `contents` is preserved while filter/loaded state still mirrors.
        let projectUpdate = ExplorerState(open: true, width: 300, section: .files,
                                          files: .init(filter: "read", toggled: ["docs"], collapsed: [], loaded: ["docs"]),
                                          changes: .init(), library: .init())
        container.receiveExplorer(projectUpdate, fromProject: true)
        #expect(session.explorer.section == .contents)
        #expect(session.explorer.width == 300)
        #expect(session.explorer.files.loaded == ["docs"])
        #expect(state.explorerWidth == 300)

        // Shared ProjectService answers projectTree for both pages.
        let tree = try await container.handleProjectRequest(["type": "projectTree"], fromProject: false)
        let entries = try #require(tree["entries"] as? [[String: Any]])
        #expect(entries.contains { $0["path"] as? String == "docs/readme.md" })

        // Live navigate to explorer: "library" and root-only project re-rooting on an empty pane.
        let second = dir.appendingPathComponent("other", isDirectory: true)
        try FileManager.default.createDirectory(at: second, withIntermediateDirectories: true)
        let canonicalSecond = try #require(ProjectRepository.canonical(second.path))
        await container.showEmpty()
        let workspace = surface.ensureWorkspace()
        let libNav = LiveCommand(requestId: "r-lib", workspace: workspace.id.uuidString,
                                 document: workspace.liveDocumentID.uuidString, op: "navigate",
                                 root: canonicalSecond, explorer: "library")
        let libResult = await workspace.handleLive(libNav)
        #expect(libResult.status == "navigated")
        #expect(libResult.view?.kind == "empty")
        #expect(libResult.view?.root == canonicalSecond)
        #expect(session.explorer.open && session.explorer.section == .library && session.tabs.isEmpty)

        // Live navigate to a local Markdown file opens a non-preview `.file` tab with exact `filePath`.
        let mdFile = try #require(ProjectRepository.canonicalFile(repo.appendingPathComponent("docs/readme.md").path))
        let fileNav = LiveCommand(requestId: "r-file", workspace: workspace.id.uuidString,
                                  document: workspace.liveDocumentID.uuidString, op: "navigate",
                                  file: mdFile, root: canonical)
        let fileResult = await workspace.handleLive(fileNav)
        #expect(fileResult.status == "navigated")
        #expect(fileResult.view?.kind == "local-file")
        #expect(fileResult.view?.filePath == mdFile)
        #expect(fileResult.view?.root == canonical)
        #expect(fileResult.view?.tabs?.count == 1 && fileResult.view?.tabs?.first?.preview == false)

        // Root-only project navigate re-roots Explorer to `canonicalSecond` and keeps the active tab unchanged.
        let rootOnly = LiveCommand(requestId: "r-root", workspace: workspace.id.uuidString,
                                   document: workspace.liveDocumentID.uuidString, op: "navigate",
                                   project: LiveProjectSubject(root: canonicalSecond, view: "files", path: nil, line: nil, compare: nil))
        let rootResult = await workspace.handleLive(rootOnly)
        #expect(rootResult.status == "navigated")
        #expect(rootResult.view?.kind == "local-file" && rootResult.view?.filePath == mdFile)
        #expect(rootResult.view?.root == canonicalSecond)
        #expect(session.explorer.section == .files && session.tabs.count == 1)

        await workspace.closeViews()
        await model.close()
        project.close()
    }
}
