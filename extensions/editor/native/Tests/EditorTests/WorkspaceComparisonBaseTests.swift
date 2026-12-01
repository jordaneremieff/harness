import Foundation
import Testing
@testable import Editor

@Suite @MainActor
struct WorkspaceComparisonBaseTests {
    @Test func aSelectedCommitAppliesOnlyToWorkingQueriesInItsOwnPane() async throws {
        let service = BaseFixture()
        let first = WorkspaceGitQueries(service), second = WorkspaceGitQueries(service)
        let commit = String(repeating: "c", count: 40)
        first.select(.init(prefix: "sub", commit: commit))
        for op in ["gitBase", "gitChanges"] {
            _ = try await first.call(op, ["doc": "sub/a", "observe": false])
            #expect(service.last["comparisonBase"] as? [String: String] == ["prefix": "sub", "commit": commit])
            #expect(service.last["observe"] as? Bool == false)
        }
        _ = try await first.call("gitCommitText", ["prefix": "sub", "commit": commit, "doc": "sub/a"])
        #expect(service.last["comparisonBase"] == nil)
        _ = try await second.call("gitBase", ["doc": "sub/a"])
        #expect(service.last["comparisonBase"] == nil)
        first.select(nil)
        _ = try await first.call("gitChanges", ["prefix": "sub"])
        #expect(service.last["comparisonBase"] == nil && service.last["prefix"] as? String == "sub")
    }

    @Test func aLateReplyCannotReinstateAnEarlierBase() async {
        let service = BaseFixture(), queries = WorkspaceGitQueries(service)
        service.onCall = { queries.select(.init(prefix: "", commit: String(repeating: "a", count: 40))) }
        do {
            _ = try await queries.call("gitBase", ["doc": "a"])
            Issue.record("The reply from the previous base must not update the comparison.")
        } catch is CancellationError {
        } catch {
            Issue.record("Unexpected error: \(error)")
        }
    }
}

@MainActor
private final class BaseFixture: EditorAPI {
    var last: Fields = [:]
    var onCall: (() -> Void)?
    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        last = fields; onCall?(); return [:]
    }
}
