import AppKit
import CryptoKit
import Foundation
import MarkdownCore
import Testing
@testable import ReaderFeature

@MainActor
private struct LibraryQueryStore {
    let root: URL
    let storeId = "0123456789abcdef0123456789abcdef"

    init() throws {
        let native = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        root = native.appendingPathComponent(".build/library-query-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try write(["version": 1, "storeId": storeId], to: root.appendingPathComponent("store.json"))
    }

    func add(_ index: Int, source: String, title: String = "Ordinary title") throws -> String {
        let id = String(format: "md-%020x", index)
        let directory = root.appendingPathComponent("documents/\(id)/revisions/1", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let bytes = Data(source.utf8)
        let digest = "sha256:" + SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let date = "2026-11-17T00:00:00Z"
        try bytes.write(to: directory.appendingPathComponent("source.md"))
        try write(["version": 1, "document": id, "revision": 1, "title": title, "createdAt": date,
                   "digest": digest, "bytes": bytes.count, "completeness": ["state": "complete"]], to: directory.appendingPathComponent("revision.json"))
        try write(["version": 1, "id": id, "kind": "published", "title": title, "createdAt": date, "updatedAt": date,
                   "revision": 1, "digest": digest, "bytes": bytes.count], to: root.appendingPathComponent("documents/\(id)/document.json"))
        return id
    }

    func reference(_ id: String) -> DocumentReference {
        .stored(root: FileAccess.canonicalPath(root.path), storeId: storeId, document: id)
    }

    private func write(_ value: Any, to url: URL) throws {
        try JSONSerialization.data(withJSONObject: value).write(to: url, options: .atomic)
    }
}

@MainActor @Suite(.serialized)
struct LibraryQueries {
    private func state(_ store: LibraryQueryStore) -> ReadingStateStore {
        let state = ReadingStateStore(directory: nil)
        state.selectStore(root: FileAccess.canonicalPath(store.root.path))
        return state
    }

    private func reader(_ state: ReadingStateStore) -> ReaderModel {
        _ = NSApplication.shared
        return ReaderModel(reference: .file(path: "library-host"), platform: ReaderPlatform(
            copyText: { _ in }, openExternal: { _ in false },
            returnToTerminal: { _ in TerminalReturnResult(pane: .unavailable("test"), application: .failed("test")) }
        ), state: state, webRoot: ReaderHostFixture.root)
    }

    @Test func copyPromotionDropsCommittedSnapshotButKeepsCopyMetadata() async throws {
        let store = try LibraryQueryStore()
        defer { try? FileManager.default.removeItem(at: store.root) }
        let id = try store.add(1, source: "Original")
        let model = reader(state(store))
        let original = try DocumentLoader.load(store.reference(id), revision: nil, pinnedDigest: nil)
        try await model.showSnapshot(original)
        #expect(model.snapshot?.record != nil)
        let draftId = UUID()
        let copyOf: [String: Any] = ["documentId": id, "revision": 1]
        try await model.acceptSource(source: "Changed exact source\r\n", generation: 1,
                                     meta: ["documentId": draftId.uuidString, "kind": "draft", "title": "Copy", "capturedSource": false, "copyOf": copyOf], draftId: draftId)
        let snapshot = try #require(model.snapshot)
        let rendered = try #require(model.rendered)
        #expect(snapshot.record == nil)
        #expect(snapshot.document == nil)
        #expect(snapshot.revision == nil)
        #expect(snapshot.revisions.isEmpty)
        #expect(snapshot.location.path == "/")
        #expect(snapshot.source == "Changed exact source\r\n")
        let payload = model.documentPayload(snapshot: snapshot, rendered: rendered, generation: 1, position: nil)
        let metadata = try #require(payload["meta"] as? [String: Any])
        #expect(metadata["documentId"] as? String == draftId.uuidString)
        #expect((metadata["copyOf"] as? [String: Any])?["documentId"] as? String == id)
        await model.close()
    }

    @Test func draftReviewUsesPinnedBaseAndNamesTheTargetUncommitted() async throws {
        let store = try LibraryQueryStore()
        defer { try? FileManager.default.removeItem(at: store.root) }
        let id = try store.add(1, source: "# Report\n\nOld text.\n")
        let base = try DocumentLoader.load(store.reference(id), revision: 1)
        let model = reader(state(store))
        let result = try await model.queryDraftReview(base: base, currentSource: "# Report\r\n\r\nNew text.\r\n", resolver: NoAssetResolver())
        let summary = try #require(result["summary"] as? [String: Any])
        let html = try #require(result["html"] as? String)
        #expect(summary["base"] as? Int == 1)
        #expect(summary["target"] is NSNull)
        #expect(summary["targetLabel"] as? String == "Uncommitted draft")
        #expect(Set(summary.keys) == Set(["base", "target", "targetLabel", "changedRegions", "addedLines", "removedLines", "assetChanges", "partial", "line"]))
        #expect(summary["addedLines"] is Int)
        #expect(summary["removedLines"] is Int)
        #expect(summary["assetChanges"] as? Int == 0)
        #expect(summary["partial"] is Bool)
        #expect(!(summary["line"] as? String ?? "").isEmpty)
        #expect((summary["changedRegions"] as? Int ?? 0) > 0)
        #expect(html.contains("Uncommitted draft"))
        #expect(!html.contains("Revision 2"))
        #expect(model.snapshot == nil)
        #expect(try DocumentLoader.load(store.reference(id), revision: 1).source == base.source)
        await model.close()
    }

    @Test func storedReviewReplyUsesSourceRegionAndLineCounts() async throws {
        let store = try ReviewStore()
        defer { try? FileManager.default.removeItem(at: store.root) }
        try store.publish(1, "# Report\n\nOld text.\n")
        try store.publish(2, "# Report\n\nNew text.\n")
        let model = reader(ReadingStateStore(directory: nil))
        try await model.showSnapshot(DocumentLoader.load(store.reference))
        let reply = try await model.page.callJavaScript("return await window.webkit.messageHandlers.reader.postMessage({v:6,type:'query',id:'stored-review',kind:'review',against:1});") as? [String: Any]
        #expect(reply?["ok"] as? Bool == true)
        let summary = try #require(reply?["summary"] as? [String: Any])
        #expect(Set(summary.keys) == Set(["base", "target", "changedRegions", "addedLines", "removedLines", "assetChanges", "partial", "line"]))
        #expect(summary["base"] as? Int == 1)
        #expect(summary["target"] as? Int == 2)
        #expect(summary["changedRegions"] as? Int == 1)
        #expect(summary["addedLines"] as? Int == 1)
        #expect(summary["removedLines"] as? Int == 1)
        #expect(summary["assetChanges"] as? Int == 0)
        #expect(summary["partial"] as? Bool == false)
        #expect(!(summary["line"] as? String ?? "").isEmpty)
        let html = try #require(reply?["html"] as? String)
        #expect(html.contains("Old text."))
        #expect(html.contains("New text."))
        await model.close()
    }

    /// The preview renders the latest revision as Read does and names its standing and source path.
    @Test func previewRendersTheLatestRevisionWithItsStanding() async throws {
        let store = try LibraryQueryStore()
        defer { try? FileManager.default.removeItem(at: store.root) }
        let id = try store.add(1, source: "# Preview\n\nA paragraph.\n", title: "Preview")
        try Data(#"{"version":1,"standing":"kept","at":"2026-12-10T00:00:00.000Z"}"#.utf8)
            .write(to: store.root.appendingPathComponent("documents/\(id)/standing.json"))
        _ = NSApplication.shared
        let library = LibraryPage(webRoot: ReaderHostFixture.root)
        let preview = try await library.preview(root: FileAccess.canonicalPath(store.root.path), storeId: store.storeId, document: id)
        let document = try #require(preview["document"] as? [String: Any])
        #expect(document["id"] as? String == id && document["kind"] as? String == "published" && document["revision"] as? Int == 1)
        #expect(document["standing"] as? String == "kept")
        #expect((document["path"] as? String)?.hasSuffix("documents/\(id)/revisions/1/source.md") == true)
        let blocks = try #require(preview["blocks"] as? [[String: Any]])
        #expect(blocks.count == 2 && (blocks.first?["html"] as? String)?.contains("Preview") == true)
        #expect((preview["headings"] as? [[String: Any]])?.first?["text"] as? String == "Preview")
    }
}
