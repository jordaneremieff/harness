import Testing
@testable import MarkdownCore

@Suite(.serialized) struct LibraryStoreReads {
    @Test func continuingScanReachesEveryPageWithoutDuplicates() throws {
        let fixture = try FixtureStore()
        defer { fixture.remove() }
        for id in [docA, docB, docC] { try fixture.addRevision(id, revision: 1, source: id) }
        let scan = try CollectionScan(store: DirectoryStore(root: fixture.root), collection: .published)
        let first = scan.next(limit: 1)
        let second = scan.next(limit: 1)
        let third = scan.next(limit: 1)
        #expect(first.truncated && second.truncated && !third.truncated)
        #expect(Set((first.documents + second.documents + third.documents).map(\.id)) == Set([docA, docB, docC]))
        #expect(first.scanned + second.scanned + third.scanned == 3)
        #expect(scan.next(limit: 1).documents.isEmpty)
    }

    /// `standing.json` beside `document.json` holds kept or trash in exactly the current shapes; no
    /// file, and any other content, is the Inbox. A listing carries each document's standing.
    @Test func standingReadsTheExactShapesAndAnythingElseAsTheInbox() throws {
        let fixture = try FixtureStore()
        defer { fixture.remove() }
        let directory = try fixture.addRevision(docA, revision: 1, source: "A")
        let file = directory.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("standing.json")
        let store = try DirectoryStore(root: fixture.root)
        #expect(try store.standing(docA) == .inbox)
        let at = "2026-12-10T01:02:03.000Z"
        try Data(#"{"version":1,"standing":"kept","at":"\#(at)"}"#.utf8).write(to: file)
        #expect(try store.standing(docA) == StandingRecord(standing: .kept, from: nil, at: at))
        #expect(try store.list(.published).standings[docA]?.standing == .kept)
        try Data(#"{"version":1,"standing":"trash","from":"kept","at":"\#(at)"}"#.utf8).write(to: file)
        #expect(try store.standing(docA) == StandingRecord(standing: .trash, from: .kept, at: at))
        for invalid in [#"{"version":1,"standing":"trash","at":"x"}"#, #"{"version":2,"standing":"kept","at":"x"}"#,
                        #"{"version":1,"standing":"kept","at":"x","extra":1}"#, #"{"version":1,"standing":"inbox","at":"x"}"#,
                        #"{"version":1,"standing":"trash","from":"trash","at":"x"}"#, #"{"version":true,"standing":"kept","at":"x"}"#,
                        "not json", #"{"version":1,"standing":"kept","at":"x","pad":""}"# + String(repeating: " ", count: 5000)] {
            try Data(invalid.utf8).write(to: file)
            #expect(try store.standing(docA) == .inbox, "\(invalid.prefix(60))")
        }
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createSymbolicLink(at: file, withDestinationURL: directory.appendingPathComponent("source.md"))
        #expect(try store.standing(docA) == .inbox)
        #expect(throws: StoreError.self) { try store.standing(docB) }
    }

    @Test func absentCollectionIsDifferentFromAnUnreadableCollection() throws {
        let fixture = try FixtureStore()
        defer { fixture.remove() }
        let store = try DirectoryStore(root: fixture.root)
        let snapshots = fixture.root.appendingPathComponent("snapshots")
        try FileManager.default.removeItem(at: snapshots)
        let absent = try store.list(.snapshots)
        #expect(absent.absent && absent.documents.isEmpty && !absent.truncated)
        try Data().write(to: snapshots)
        #expect(throws: StoreError.self) { try store.list(.snapshots) }
    }

    @Test func inaccessibleCollectionReportsPermissionFailure() throws {
        let fixture = try FixtureStore()
        defer { fixture.remove() }
        let path = fixture.root.appendingPathComponent("documents").path
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: path) }
        #expect(throws: StoreError.self) { try DirectoryStore(root: fixture.root).list(.published) }
    }

    @Test func malformedRecordsDoNotHideUsableRowsOrClaimCompleteness() throws {
        let fixture = try FixtureStore()
        defer { fixture.remove() }
        try fixture.addRevision(docA, revision: 1, source: "good")
        try fixture.addRevision(docB, revision: 1, source: "bad")
        try Data("{}".utf8).write(to: fixture.root.appendingPathComponent("documents/\(docB)/document.json"))
        let listing = try DirectoryStore(root: fixture.root).list(.published)
        #expect(listing.documents.map(\.id) == [docA])
        #expect(listing.unreadable == 1)
        #expect(listing.issues.count == 1)
        #expect(listing.issues.first?.document == docB)
        #expect(listing.issues.first?.reason.contains("document.json") == true)
        #expect(!listing.absent && !listing.truncated && listing.scanned == 2)
    }
}
