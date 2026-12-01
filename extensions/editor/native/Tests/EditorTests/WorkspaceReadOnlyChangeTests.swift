import Testing
@testable import Editor

@MainActor
struct WorkspaceReadOnlyChangeTests {
    @Test func deletedComparisonClearsOnlyOnCompleteFactsFromItsRepository() async throws {
        let path = "nested/file.txt"
        let original: Fields = ["state": "text", "prefix": "nested", "text": "old\nsecond line\n"]
        let deleted = await WorkspaceReadOnlyChange.workingContent(path: path,
            changes: changes(rows: [["path": path, "source": "absent"]]), base: original)
        guard case .ready(let deletion) = deleted else { Issue.record("Expected a deletion comparison"); return }
        #expect(deletion.added == 0 && deletion.removed == 2)

        let committed: Fields = ["state": "absent", "prefix": "nested"]
        let cleared = await WorkspaceReadOnlyChange.workingContent(path: path, changes: changes(), base: committed)
        guard case .ready(let empty) = cleared else { Issue.record("Expected a clean comparison"); return }
        #expect(empty.hunks.isEmpty)

        for incomplete in [changes(limited: true), changes(prefix: ""), changes(rows: [["path": path, "source": "unavailable"]])] {
            let value = await WorkspaceReadOnlyChange.workingContent(path: path, changes: incomplete, base: committed)
            guard case .unavailable = value else { Issue.record("Incomplete facts must not appear clean"); continue }
        }
    }

    @Test func aReappearedFileKeepsTheReadOnlyPageAndItsRepositoryIdentity() async {
        let path = "nested/file.txt"
        let page = WorkspaceReadOnlyChange(path: path, detail: "Working tree")
        page.invalidateWorking()
        let pending = page.workingRevision
        let facts: Fields = ["state": "absent", "prefix": "nested"]
        let value = await WorkspaceReadOnlyChange.workingContent(path: path,
            changes: changes(rows: [["path": path, "source": "present"]]), base: facts)
        guard case .unavailable(let explanation) = value else { Issue.record("Expected a restored-file explanation"); return }
        #expect(explanation.contains("back on disk"))
        page.installWorking(value, prefix: facts["prefix"] as? String)
        #expect(!page.needsWorkingRefresh && page.workingRevision > pending)
        #expect(page.workingPrefix == "nested" && page.stage.shownComparison == nil)
        page.invalidateWorking()
        page.installWorking(.unavailable("Unknown"), prefix: nil)
        #expect(page.workingPrefix == "nested")
    }

    private func changes(prefix: String = "nested", limited: Bool = false, rows: [Fields] = []) -> Fields {
        ["repo": true, "prefix": prefix, "limited": limited, "files": rows]
    }
}
