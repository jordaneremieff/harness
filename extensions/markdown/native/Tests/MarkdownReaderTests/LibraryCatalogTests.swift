import CryptoKit
import Foundation
import Testing
import MarkdownCore
@testable import MarkdownReader

/// A store in the current layout, with documents whose standing, folder and update time vary.
private struct CatalogStore {
    let root: URL
    let storeId = "0123456789abcdef0123456789abcdef"

    init() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("library-catalog-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try write(["version": 1, "storeId": storeId], to: root.appendingPathComponent("store.json"))
    }

    @discardableResult
    func add(_ index: Int, kind: String = "published", title: String, source: String, updated: String, cwd: String? = nil, standing: String? = nil) throws -> String {
        let id = String(format: "md-%020x", index)
        let collection = kind == "published" ? "documents" : "snapshots"
        let document = root.appendingPathComponent("\(collection)/\(id)")
        let revision = document.appendingPathComponent("revisions/1")
        try FileManager.default.createDirectory(at: revision, withIntermediateDirectories: true)
        let bytes = Data(source.utf8)
        let digest = "sha256:" + SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        try bytes.write(to: revision.appendingPathComponent("source.md"))
        var record: [String: Any] = ["version": 1, "document": id, "revision": 1, "title": title, "createdAt": updated,
                                     "digest": digest, "bytes": bytes.count, "completeness": ["state": "complete"]]
        if let cwd { record["contentOrigin"] = ["kind": "native-response", "cwd": cwd] }
        try write(record, to: revision.appendingPathComponent("revision.json"))
        try write(["version": 1, "id": id, "kind": kind, "title": title, "createdAt": updated, "updatedAt": updated,
                   "revision": 1, "digest": digest, "bytes": bytes.count], to: document.appendingPathComponent("document.json"))
        if let standing { try Data(standing.utf8).write(to: document.appendingPathComponent("standing.json")) }
        return id
    }

    func remove() { try? FileManager.default.removeItem(at: root) }

    private func write(_ value: Any, to url: URL) throws {
        try JSONSerialization.data(withJSONObject: value).write(to: url, options: .atomic)
    }
}

@MainActor @Suite struct LibraryCatalogTests {
    @Test func launchTakesOneAbsoluteStoreAndAnOptionalOrigin() {
        #expect(LibraryLaunch.parse(["--store", "/srv/store"]) == LibraryLaunch(store: "/srv/store", origin: nil))
        for invalid in [[], ["--store"], ["--store", "relative"], ["--store", "/a", "--store", "/b"], ["--store", "/a", "--root", "/b"],
                        ["--store", "/a", "--origin", "{}"], ["/srv/store"]] {
            #expect(LibraryLaunch.parse(invalid) == nil, "\(invalid)")
        }
        if case .library(let launch) = LaunchMode.parse(["--library", "--store", "/srv/store"]) { #expect(launch.store == "/srv/store") }
        else { Issue.record("--library did not parse") }
        #expect(NativeLaunch.parse(["--library", "--store", "/srv/store", "--live", "/srv/live.json"]).livePath == "/srv/live.json")
        if case .usage = LaunchMode.parse(["--library"]) {} else { Issue.record("--library without a store was accepted") }
    }

    @Test func listingSortsAScopeAndCountsEveryScope() async throws {
        let store = try CatalogStore()
        defer { store.remove() }
        let kept = #"{"version":1,"standing":"kept","at":"2026-12-10T00:00:00.000Z"}"#
        let trash = #"{"version":1,"standing":"trash","from":"inbox","at":"2026-12-10T00:00:00.000Z"}"#
        let old = try store.add(1, title: "Old report", source: "old", updated: "2026-12-01T00:00:00.000Z", cwd: "/srv/work/harness")
        let new = try store.add(2, kind: "response", title: "New answer", source: "new", updated: "2026-12-09T00:00:00.000Z")
        let keep = try store.add(3, title: "Kept plan", source: "plan", updated: "2026-12-05T00:00:00.000Z", standing: kept)
        try store.add(4, kind: "file", title: "Discarded", source: "gone", updated: "2026-12-06T00:00:00.000Z", standing: trash)
        let scan = try await LibraryCatalog().scan(root: store.root.path)
        #expect(LibraryCatalog.counts(scan, drafts: 2) == ["inbox": 2, "kept": 1, "trash": 1, "drafts": 2])
        let inbox = LibraryCatalog.listing(scan, scope: "inbox", sort: "updated", readAt: [:])
        let rows = try #require(inbox["rows"] as? [[String: Any]])
        #expect(rows.map { $0["id"] as? String } == [new, old])
        #expect(rows.last?["folder"] as? String == "harness" && rows.first?["folder"] is NSNull)
        #expect(rows.first?["kind"] as? String == "response" && rows.first?["standing"] as? String == "inbox" && rows.first?["readAt"] is NSNull)
        #expect(Set(rows[0].keys) == ["id", "kind", "title", "folder", "revision", "updatedAt", "readAt", "standing"])
        #expect(inbox["bounded"] as? Bool == false && inbox["shown"] as? Int == 2 && inbox["total"] as? Int == 2)
        #expect((inbox["store"] as? [String: String])?["label"] == store.root.lastPathComponent)
        let read = LibraryCatalog.listing(scan, scope: "inbox", sort: "read", readAt: ["store:\(store.storeId):\(old)": Date(timeIntervalSince1970: 1_800_000_000)])
        #expect((read["rows"] as? [[String: Any]])?.map { $0["id"] as? String } == [old, new])
        #expect((LibraryCatalog.listing(scan, scope: "kept", sort: "updated", readAt: [:])["rows"] as? [[String: Any]])?.first?["id"] as? String == keep)
    }

    @Test func searchReadsTheScopeAndNamesTheFirstMatchingLine() async throws {
        let store = try CatalogStore()
        defer { store.remove() }
        let match = try store.add(1, title: "Has it", source: "# Title\n\nFirst line\n  The Needle is here.  \n", updated: "2026-12-02T00:00:00.000Z")
        try store.add(2, title: "Has not", source: "Nothing to see.", updated: "2026-12-03T00:00:00.000Z")
        try store.add(3, title: "Trashed match", source: "needle", updated: "2026-12-04T00:00:00.000Z",
                      standing: #"{"version":1,"standing":"trash","from":"kept","at":"2026-12-10T00:00:00.000Z"}"#)
        let scan = try await LibraryCatalog().scan(root: store.root.path)
        let result = await LibraryCatalog.search(scan, scope: "inbox", text: "needle")
        let rows = try #require(result["rows"] as? [[String: Any]])
        #expect(rows.map { $0["id"] as? String } == [match])
        let excerpt = try #require(rows.first?["excerpt"] as? [String: Any])
        #expect(excerpt["line"] as? Int == 4 && excerpt["text"] as? String == "The Needle is here.")
        #expect(result["searched"] as? Int == 2 && result["candidates"] as? Int == 2 && result["complete"] as? Bool == true)
        let trash = await LibraryCatalog.search(scan, scope: "trash", text: "NEEDLE")
        #expect((trash["rows"] as? [[String: Any]])?.count == 1)
        let long = String(repeating: "a", count: 300) + "needle" + String(repeating: "b", count: 300)
        let cut = try #require(LibraryCatalog.match(in: long, text: "needle"))
        #expect(cut.line == 1 && cut.text.hasPrefix("…") && cut.text.hasSuffix("…") && cut.text.contains("needle") && cut.text.count <= 202)
    }
}
