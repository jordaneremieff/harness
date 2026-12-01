import AppKit
import Testing
@testable import Editor

@MainActor
@Suite(.serialized)
struct WorkspaceChangeStepTests {
    @Test func changeOrderVisitsHunksThenSortedPathsInBothDirections() throws {
        let model = try #require(CodeChangeDiff.compare(base: "a\nkeep\nb\n", current: "A\nkeep\nB\n"))
        let forward = WorkspaceChangeOrder(1), backward = WorkspaceChangeOrder(-1)
        let first = model.hunks[0].id, last = model.hunks[1].id
        #expect(forward.next(in: model, from: first, line: 2)?.id == last)
        #expect(forward.next(in: model, from: last, line: nil) == nil)
        #expect(backward.next(in: model, from: first, line: nil) == nil)
        #expect(backward.next(in: model, from: nil, line: 1)?.id == first)
        #expect(forward.next(in: model, from: nil, line: 1)?.id == last)
        let changes = NavigatorChanges(["repo": true, "prefix": "repo", "files": [
            row("repo/z.swift", "modified", "present", added: 1),
            row("repo/b.swift", "deleted", "absent", removed: 1),
            row("repo/e.swift", "modified", "present", added: 1),
            row("repo/f.bin", "modified", "present"),
            row("repo/g.swift", "typeChanged", "unavailable", added: 1),
            row("repo/h.swift", "modified", "present", added: 1)
        ]])
        let drafts: [String: WorkspaceChangeOrder.Draft] = [
            "repo/e.swift": .init(prefix: "repo", hasChanges: false),
            "repo/b.swift": .init(prefix: nil, hasChanges: true),
            "repo/a.swift": .init(prefix: nil, hasChanges: nil),
            "repo/inner/a.swift": .init(prefix: "repo/inner", hasChanges: true),
            "other/a.swift": .init(prefix: nil, hasChanges: nil)
        ]
        let next = forward.candidates(in: changes, after: "repo/c.swift", drafts: drafts, includeDeleted: false)
        #expect(next.map(\.path) == ["repo/h.swift", "repo/z.swift", "repo/a.swift", "repo/b.swift"])
        #expect(next.last?.hasDraft == true && next.last?.source == .present)
        let previous = backward.candidates(in: changes, after: "repo/c.swift", drafts: [:], includeDeleted: true)
        #expect(previous.map(\.path) == ["repo/b.swift", "repo/z.swift", "repo/h.swift", "repo/e.swift"])
        #expect(previous.first?.source == .absent)
    }

    @Test(.timeLimit(.minutes(1))) func steppingPreservesSourceAndDiffAndDoesNotAccumulateCleanPreviews() async throws {
        _ = NSApplication.shared
        let api = ChangeStepAPI()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = attach(screen)
        defer { screen.stop(); window.contentView = nil }
        try await screen.start(file: api.first)
        let first = try #require(screen.currentEditor)
        try await until { first.comparison?.hunks.count == 2 }
        if screen.chrome.sidebarWidth > 0 { _ = screen.registry.run("view.sidebar") }
        #expect(screen.chrome.sidebarWidth == 0)
        first.go(line: 1)
        #expect(screen.registry.run("change.next"))
        #expect(first.caretPosition.line == 3 && api.readScopes.isEmpty)
        #expect(screen.registry.run("change.next"))
        try await until { screen.currentEditor?.doc == api.last }
        #expect(screen.currentSourceEditor?.doc == api.last)
        #expect(screen.currentEditor?.caretPosition.line == 2)
        #expect(api.readScopes == [api.first] && api.speculativeReads == [api.last])
        #expect(screen.openDocuments == [api.first, api.last])

        #expect(screen.registry.run("git.toggleDiff"))
        #expect(screen.currentSourceEditor == nil)
        #expect(screen.registry.run("change.previous"))
        try await until { screen.currentEditor == nil }
        let deletion = try #require(firstDescendant(FileDiffStage.self, in: screen.view) { !$0.isHiddenOrHasHiddenAncestor })
        #expect(deletion.shownComparison?.removed == 1 && deletion.selectedHunkID != nil)
        #expect(screen.openDocuments == [api.first])
        #expect(screen.registry.run("change.previous"))
        try await until { screen.currentEditor === first }
        #expect(screen.currentSourceEditor == nil && screen.openDocuments == [api.first])
        let current = try #require(firstDescendant(FileDiffStage.self, in: screen.view) { !$0.isHiddenOrHasHiddenAncestor })
        #expect(current.selectedHunkID == first.comparison?.hunks.last?.id)
    }

    @Test(.timeLimit(.minutes(1))) func aNewSelectionRejectsAnInFlightBoundary() async throws {
        _ = NSApplication.shared
        let api = ChangeStepAPI()
        let screen = WorkspaceScreen(api: api, root: "/project")
        let window = attach(screen)
        defer { api.resumeScope(); screen.stop(); window.contentView = nil }
        try await screen.start(file: api.first)
        let first = try #require(screen.currentEditor)
        try await until { first.comparison?.hunks.count == 2 }
        first.go(line: 3)
        api.holdScope = true
        #expect(screen.registry.run("change.next"))
        try await until { api.waitingForScope }
        try await screen.open(api.other)
        api.resumeScope()
        try await until { api.didResumeScope }
        #expect(screen.currentSourceEditor?.doc == api.other && !screen.openDocuments.contains(api.last))
        #expect(!api.speculativeReads.contains(api.last))
    }

    private func until(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        try #require(condition())
    }

    private func attach(_ screen: WorkspaceScreen) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 600), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = screen.view
        screen.view.layoutSubtreeIfNeeded()
        return window
    }

    private func firstDescendant<T: NSView>(_ type: T.Type, in view: NSView, where predicate: (T) -> Bool) -> T? {
        if let value = view as? T, predicate(value) { return value }
        for child in view.subviews {
            if let value = firstDescendant(type, in: child, where: predicate) { return value }
        }
        return nil
    }
}

private func row(_ path: String, _ status: String, _ source: String, added: Int? = nil, removed: Int? = nil) -> Fields {
    var fields: Fields = ["path": path, "status": status, "source": source]
    fields["added"] = added
    fields["removed"] = removed
    return fields
}

@MainActor
private final class ChangeStepAPI: EditorAPI {
    let first = "repo/a.swift", deleted = "repo/c.swift", last = "repo/z.swift", other = "readme.md"
    var holdScope = false
    var didResumeScope = false
    private var scope: CheckedContinuation<Void, Never>?
    var waitingForScope: Bool { scope != nil }
    private(set) var readScopes: [String] = []
    private(set) var speculativeReads: [String] = []

    func resumeScope() {
        scope?.resume()
        scope = nil
    }

    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        let doc = fields["doc"] as? String ?? ""
        switch op {
        case "state": return ["seq": 1, "docs": [], "threads": [], "views": []]
        case "tree": return ["entries": [], "next": NSNull()]
        case "read":
            if doc != first { speculativeReads.append(doc) }
            let text = doc == first ? "A\nkeep\nB\n" : doc == last ? "keep\nNew\n" : "unrelated\n"
            return ["doc": doc, "title": doc, "text": text, "rev": 1, "dirty": false]
        case "gitBase":
            if doc == other { return ["state": "notRepository"] }
            let base = doc == first ? "a\nkeep\nb\n" : doc == last ? "keep\nold\n" : "deleted\n"
            return ["state": "text", "prefix": "repo", "text": base]
        case "gitChanges":
            if fields["observe"] as? Bool == false {
                readScopes.append(doc)
                if holdScope {
                    await withCheckedContinuation { scope = $0 }
                    didResumeScope = true
                }
            }
            return ["repo": true, "branch": "main", "prefix": "repo", "files": [
                row(last, "modified", "present", added: 1, removed: 1), row(deleted, "deleted", "absent", added: 0, removed: 1),
                row("repo/b.bin", "modified", "present"), row(first, "modified", "present", added: 2, removed: 2)
            ]]
        default: return [:]
        }
    }
}
