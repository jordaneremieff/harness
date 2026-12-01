import Foundation

/// Only working-tree comparisons use the commit picked in this pane. Commit history queries are immutable.
@MainActor
final class WorkspaceGitQueries: EditorAPI {
    struct Base: Equatable {
        let prefix: String
        let commit: String
    }

    private let service: any EditorAPI
    private var generation = 0
    private(set) var base: Base?

    init(_ service: any EditorAPI) { self.service = service }

    func select(_ base: Base?) {
        guard self.base != base else { return }
        self.base = base
        generation += 1
    }

    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        guard op == "gitBase" || op == "gitChanges" else { return try await service.call(op, fields) }
        var fields = fields
        if let base { fields["comparisonBase"] = ["prefix": base.prefix, "commit": base.commit] }
        let requested = generation
        let reply = try await service.call(op, fields)
        guard requested == generation else { throw CancellationError() }
        return reply
    }
}
