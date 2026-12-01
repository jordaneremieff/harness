import AppKit
import Testing
@testable import Editor

@MainActor
@Suite(.serialized)
struct WorkspaceCommitPreviewTests {
    @Test func aRootUsesAnEmptyParentWithoutAnotherRead() async throws {
        let api = HistoryPreviewFixture()
        let root = WorkspaceCommitPreview(file: .init(prefix: api.prefix, commit: api.parent, parent: nil,
                                                        path: api.path, subject: "Initial version"))
        let result = try await root.load(using: api)
        guard case .ready(let diff) = result.comparison else { Issue.record("Expected the root comparison"); return }
        #expect(diff.added == 2 && diff.removed == 0 && !result.deleted)
        #expect(api.reads == [api.parent])
        #expect(root.key == "commit:\(api.parent):\(api.path)")
    }

    @Test func anUnavailableOrLimitedBlobDoesNotBecomeAnEmptyFile() async throws {
        let api = HistoryPreviewFixture()
        let preview = WorkspaceCommitPreview(file: .init(prefix: api.prefix, commit: api.deleted, parent: api.parent,
                                                           path: api.path, subject: "Remove file"))
        for state in ["limited", "unavailable", "text"] {
            api.parentOverride = ["state": state, "prefix": api.prefix]
            let result = try await preview.load(using: api)
            guard case .unavailable(let reason) = result.comparison else { Issue.record("Expected an unavailable comparison"); continue }
            #expect(reason.contains("first parent") && !result.deleted)
        }
        api.parentOverride = ["state": "text", "text": "", "prefix": api.prefix]
        let emptyDeletion = try await preview.load(using: api)
        #expect(emptyDeletion.deleted)
        #expect(emptyDeletion.comparison == .unavailable("Deleted in \(preview.revision). The file in the first parent had no text."))
        #expect(api.reads == [api.parent, api.deleted, api.parent, api.deleted, api.parent, api.deleted, api.parent, api.deleted])
    }

    @Test func narrowHistoryReturnsToCommitFilesAndAStaleReadCannotReplaceTheLatestTab() async throws {
        _ = NSApplication.shared
        let api = HistoryPreviewFixture()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 520), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = screen.view
        let layout = { screen.view.layoutSubtreeIfNeeded() }
        defer { api.finishSlowRead(); screen.stop(); window.orderOut(nil) }
        layout()
        try await screen.start(file: nil)
        screen.command("git")
        layout()
        let commits = try await wait {
            descendants(screen.view, NSButton.self).first { $0.accessibilityLabel() == "Show commits" && !$0.isHiddenOrHasHiddenAncestor }
        }
        commits.performClick(nil)
        let outline = try await wait { descendants(screen.view, NSOutlineView.self).first { $0.numberOfRows == 2 } }
        try choose(0, in: outline)
        try await selectFile(in: outline)
        _ = try await wait { api.slowRead }
        #expect(screen.currentEditor == nil)
        #expect(outline.isHiddenOrHasHiddenAncestor || outline.superview == nil || !outline.isDescendant(of: screen.view))

        screen.command("sidebar")
        layout()
        #expect(outline.isDescendant(of: screen.view) && !outline.isHiddenOrHasHiddenAncestor)
        #expect(outline.accessibilityLabel() == "Commit files" && outline.numberOfRows == 1)
        let back = try #require(descendants(screen.view, NSButton.self).first { $0.accessibilityLabel() == "Back to Commits" })
        back.performClick(nil)
        _ = try await wait { outline.numberOfRows == 2 ? outline : nil }
        try choose(1, in: outline)
        try await selectFile(in: outline)
        let stage = try await wait {
            descendants(screen.view, FileDiffStage.self).first { $0.shownComparison?.removed == 2 }
        }
        let model = try #require(stage.shownComparison)
        #expect(model.oldLines.map(\.text).joined() == api.oldText && model.newLines.isEmpty)
        #expect(stage.onRevertHunk == nil && stage.onShowSource == nil && !stage.stepsAcrossFiles)
        #expect(stage.menuRegistry === screen.registry && stage.canUseRowMenu?() == true)
        #expect(screen.currentEditor == nil)
        #expect(descendants(screen.view, NSTextField.self).contains { $0.stringValue.contains("Deleted in \(api.deleted.prefix(12))") })
        api.finishSlowRead()
        _ = try await wait { api.didFinishSlowRead ? true : nil }
        #expect(stage.shownComparison?.id == model.id)
        let historicalTabs = descendants(screen.view, WorkspaceTabView.self).filter { $0.item.key.hasPrefix("commit:") }
        #expect(historicalTabs.map(\.item.key) == ["commit:\(api.deleted):\(api.path)"])
        #expect(historicalTabs.first?.isChosen == true)
        let beforeStep = api.operations.count
        #expect(screen.registry.run("change.next"))
        #expect(screen.registry.run("change.previous"))
        #expect(api.operations.count == beforeStep && stage.shownComparison?.id == model.id)
        #expect(!api.operations.contains("open") && !api.operations.contains("gitBase"))
        #expect(api.reads == [api.parent, api.slow, api.parent, api.deleted])
    }

    @Test func reopeningWorkingChangesAfterACommitPreviewReadsTheResetBase() async throws {
        _ = NSApplication.shared
        let api = HistoryPreviewFixture(), screen = WorkspaceScreen(api: api, root: "/project")
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 408, height: 520), styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = screen.view
        defer { screen.stop(); window.orderOut(nil) }
        func button(_ label: String) -> NSButton? {
            descendants(screen.view, NSButton.self).first { $0.accessibilityLabel() == label && !$0.isHiddenOrHasHiddenAncestor }
        }
        screen.view.layoutSubtreeIfNeeded()
        try await screen.start(file: nil)
        screen.command("git")
        let commits = try await wait { button("Show commits") }
        commits.performClick(nil)
        let outline = try await wait { descendants(screen.view, NSOutlineView.self).first { $0.numberOfRows == 2 } }
        try choose(1, in: outline)
        try await selectFile(in: outline)
        _ = try await wait { descendants(screen.view, FileDiffStage.self).first { $0.shownComparison?.removed == 2 } }
        screen.command("sidebar")
        let compare = try await wait { button("Compare Working Tree with This Commit") }
        compare.performClick(nil)
        _ = try await wait { button("Compare with Last Commit") }

        screen.command("git")
        #expect(screen.registry.run("git.compareWithLastCommit"))
        let beforeReopen = api.operations.filter { $0 == "gitChanges" }.count
        screen.command("git")
        _ = try await wait { button("Show commits") }
        #expect(api.operations.filter { $0 == "gitChanges" }.count > beforeReopen)
        #expect(button("Compare with Last Commit") == nil)
        #expect(descendants(screen.view, NSTextField.self).contains { !$0.isHiddenOrHasHiddenAncestor && $0.stringValue == "No changed files" })
    }

    private func selectFile(in outline: NSOutlineView) async throws {
        _ = try await wait { outline.accessibilityLabel() == "Commit files" && outline.numberOfRows == 1 ? outline : nil }
        try choose(0, in: outline)
    }

    private func choose(_ row: Int, in table: NSTableView) throws {
        table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        let enter = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        table.keyDown(with: enter)
    }

    private func descendants<T: NSView>(_ view: NSView, _ type: T.Type) -> [T] {
        ((view as? T).map { [$0] } ?? []) + view.subviews.flatMap { descendants($0, type) }
    }

    private func wait<T>(_ value: () -> T?) async throws -> T {
        let clock = ContinuousClock(), end = clock.now.advanced(by: .seconds(2))
        while clock.now < end {
            if let result = value() { return result }
            await Task.yield()
        }
        return try #require(value())
    }
}

@MainActor
private final class HistoryPreviewFixture: EditorAPI {
    let prefix = "Nested", path = "Nested/Example.swift"
    let slow = String(repeating: "a", count: 40)
    let deleted = String(repeating: "b", count: 40)
    let parent = String(repeating: "c", count: 40)
    let oldText = "let original = 1\nreturn original\n"
    var reads: [String] = []
    var operations: [String] = []
    var slowRead: CheckedContinuation<Fields, Never>?
    var didFinishSlowRead = false
    var parentOverride: Fields?

    func finishSlowRead() {
        slowRead?.resume(returning: ["state": "text", "text": "stale", "prefix": prefix])
        slowRead = nil
    }

    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        operations.append(op)
        switch op {
        case "state": return ["seq": 1, "docs": [] as [Fields]]
        case "tree": return ["entries": [] as [Fields]]
        case "git", "gitChanges": return ["repo": true, "branch": "main", "prefix": prefix, "files": [] as [Fields], "limited": false]
        case "gitCommits": return ["prefix": prefix, "anchor": slow, "commits": [
            ["id": slow, "subject": "Modify file", "author": "Author", "time": 1_700_000_000],
            ["id": deleted, "subject": "Remove file", "author": "Author", "time": 1_690_000_000],
        ]]
        case "gitCommitFiles": return ["parent": parent, "files": [
            ["path": path, "status": fields["commit"] as? String == deleted ? "deleted" : "modified"],
        ]]
        case "gitCommitText":
            #expect(fields["prefix"] as? String == prefix && fields["doc"] as? String == path)
            let id = try #require(fields["commit"] as? String)
            reads.append(id)
            if id == parent { return parentOverride ?? ["state": "text", "text": oldText, "prefix": prefix] }
            if id == deleted { return ["state": "absent", "prefix": prefix] }
            #expect(id == slow)
            let reply: Fields = await withCheckedContinuation { slowRead = $0 }
            didFinishSlowRead = true
            return reply
        default: return [:]
        }
    }
}
