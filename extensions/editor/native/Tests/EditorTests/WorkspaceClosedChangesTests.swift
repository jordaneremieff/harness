import Testing
@testable import Editor

@MainActor
struct WorkspaceClosedChangesTests {
    @Test(.timeLimit(.minutes(1)))
    func scopedPartialResultsAndBoundedReads() async throws {
        let api = ClosedChangesAPI()
        let signals = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let changes = WorkspaceClosedChanges(api: api) { _ = signals.continuation.yield(()) }
        defer { changes.stop(); api.stop() }
        var requests = api.requests.makeAsyncIterator()
        var published = signals.stream.makeAsyncIterator()
        let documents = [header("nested/first"), header("binary"), header("outside"), header("open"),
            header("scratch:1"), header("clean", dirty: false)]
        changes.update(documents: documents, excluding: ["open"])
        #expect(changes.unscopedPaths == ["nested/first", "binary", "outside"])
        let first = try #require(await requests.next())
        let second = try #require(await requests.next())
        #expect(Set([first.doc, second.doc]) == ["nested/first", "binary"])
        #expect(first.op == "gitBase" && second.op == "gitBase")

        let nested = first.doc == "nested/first" ? first : second
        let binary = first.doc == "binary" ? first : second
        api.answer(nested, ["state": "text", "prefix": "nested", "text": "older\n"])
        let read = try #require(await requests.next())
        #expect(read.op == "read" && read.doc == "nested/first")
        #expect(changes.drafts["nested/first"] == NavigatorDraftChange(repositoryPrefix: "nested"))
        api.answer(binary, ["state": "unavailable", "prefix": ""])
        let outside = try #require(await requests.next())
        #expect(outside.op == "gitBase" && outside.doc == "outside")
        #expect(changes.drafts["binary"] == NavigatorDraftChange(repositoryPrefix: ""))
        api.answer(outside, ["state": "notRepository"])
        api.answer(read, body("nested/first", rev: 1, text: "new\nlast line"))
        while changes.drafts["nested/first"]?.added == nil || !changes.unscopedPaths.isEmpty {
            _ = await published.next()
        }
        #expect(changes.drafts == ["nested/first": NavigatorDraftChange(repositoryPrefix: "nested", added: 2, removed: 1),
            "binary": NavigatorDraftChange(repositoryPrefix: "")])
        #expect(api.maximumRunning == 2)
        #expect(api.calls.count == 4)
    }

    @Test(.timeLimit(.minutes(1)))
    func revisionScopeAndOpenMembershipRejectStaleWork() async throws {
        let api = ClosedChangesAPI()
        let signals = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let changes = WorkspaceClosedChanges(api: api) { _ = signals.continuation.yield(()) }
        defer { changes.stop(); api.stop() }
        var requests = api.requests.makeAsyncIterator()
        var published = signals.stream.makeAsyncIterator()
        let path = "nested/new"
        changes.update(documents: [header(path)], excluding: [])
        let original = try #require(await requests.next())
        api.answer(original, ["state": "absent", "prefix": ""])
        let oldRead = try #require(await requests.next())
        #expect(oldRead.op == "read" && oldRead.doc == path)
        changes.update(documents: [header(path, rev: 2), header("typing", rev: 21)], excluding: ["typing"])
        #expect(changes.drafts.isEmpty)
        #expect(changes.unscopedPaths == [path])
        api.answer(oldRead, body(path, rev: 1, text: "old result"))
        let revised = try #require(await requests.next())
        #expect(revised.op == "gitBase" && revised.doc == path)
        api.answer(revised, ["state": "absent", "prefix": ""])
        let newRead = try #require(await requests.next())
        api.answer(newRead, body(path, rev: 2, text: "new\nlast"))
        while changes.drafts[path]?.added == nil { _ = await published.next() }
        #expect(changes.drafts[path] == NavigatorDraftChange(repositoryPrefix: "", added: 2, removed: 0))
        let count = api.calls.count
        changes.update(documents: [header(path, rev: 2), header("typing", rev: 22)], excluding: ["typing"])
        changes.invalidateBase()
        let refreshed = try #require(await requests.next())
        #expect(refreshed.op == "gitBase" && refreshed.doc == path && api.calls.count == count + 1)
        api.answer(refreshed, ["state": "limited", "prefix": "nested"])
        while changes.drafts[path]?.repositoryPrefix != "nested" { _ = await published.next() }
        #expect(changes.drafts[path] == NavigatorDraftChange(repositoryPrefix: "nested"))
        changes.update(documents: [header(path, rev: 2)], excluding: [path])
        #expect(changes.drafts.isEmpty && changes.unscopedPaths.isEmpty)
        changes.update(documents: [header(path, rev: 2)], excluding: [])
        let closed = try #require(await requests.next())
        #expect(closed.op == "gitBase" && closed.doc == path)
        api.answer(closed, [:])
        #expect(changes.drafts.isEmpty && changes.unscopedPaths == [path])
    }

    private func header(_ doc: String, rev: Int = 1, dirty: Bool = true) -> Fields {
        ["doc": doc, "rev": rev, "dirty": dirty]
    }

    private func body(_ doc: String, rev: Int, text: String) -> Fields {
        ["doc": doc, "rev": rev, "dirty": true, "text": text]
    }
}

@MainActor
private final class ClosedChangesAPI: EditorAPI {
    struct Request: Sendable {
        let index: Int
        let op: String
        let doc: String
    }

    private let stream = AsyncStream<Request>.makeStream()
    private var waiting: [Int: CheckedContinuation<Void, Never>] = [:]
    private var replies: [Int: Fields] = [:]
    private(set) var calls: [Request] = []
    private(set) var maximumRunning = 0
    var requests: AsyncStream<Request> { stream.stream }

    func call(_ op: String, _ fields: Fields) async throws -> Fields {
        let request = Request(index: calls.count, op: op, doc: fields["doc"] as? String ?? "")
        calls.append(request)
        await withCheckedContinuation { continuation in
            waiting[request.index] = continuation
            maximumRunning = max(maximumRunning, waiting.count)
            stream.continuation.yield(request)
        }
        return replies.removeValue(forKey: request.index) ?? [:]
    }

    func answer(_ request: Request, _ fields: Fields) {
        replies[request.index] = fields
        waiting.removeValue(forKey: request.index)?.resume()
    }

    func stop() {
        stream.continuation.finish()
        for continuation in waiting.values { continuation.resume() }
        waiting.removeAll()
    }
}
