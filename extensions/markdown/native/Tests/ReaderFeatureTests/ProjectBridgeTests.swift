import Foundation
import Testing
@testable import MarkdownCore
@testable import ReaderFeature

@Suite struct ProjectBridgeTests {
    private func envelope(_ type: String, _ fields: [String: Any] = [:]) -> [String: Any] {
        fields.merging(["v": ReaderBridgeCodec.envelopeVersion, "type": type, "id": "p1"]) { _, envelope in envelope }
    }

    @Test func projectRequestsAreValidated() throws {
        #expect(try ReaderBridgeCodec.decode(body: envelope("projectTree")).type == .projectTree)
        #expect(try ReaderBridgeCodec.decode(body: envelope("projectFile", ["path": "src/a.ts", "side": "head"])).type == .projectFile)
        #expect(try ReaderBridgeCodec.decode(body: envelope("projectDiff", ["compare": ["kind": "uncommitted"], "path": "a", "context": "full"])).type == .projectDiff)
        #expect(try ReaderBridgeCodec.decode(body: envelope("projectSetReviewed", ["compare": ["kind": "staged"], "path": "a",
            "oldDigest": "sha256:1", "newDigest": "sha256:2", "reviewed": true])).type == .projectSetReviewed)
        let refused: [[String: Any]] = [
            envelope("projectTree", ["extra": 1]),
            envelope("projectFile", ["path": "/etc/passwd"]),
            envelope("projectFile", ["path": "../x"]),
            envelope("projectCompare", ["compare": ["kind": "commit", "rev": "--output=x"]]),
            envelope("projectCompare", ["compare": ["kind": "everything"]]),
            envelope("projectDiff", ["compare": ["kind": "uncommitted"], "path": "a", "context": -1]),
            envelope("projectOpenFile", ["path": "a.md", "line": 0]),
            envelope("command", ["name": "openProject", "args": ["root": "relative"]]),
        ]
        for message in refused { #expect(throws: ReaderBridgeError.self) { try ReaderBridgeCodec.decode(body: message) } }
        #expect(try ReaderBridgeCodec.decode(body: envelope("command", ["name": "openFolder", "args": [:]])).type == .command)
        #expect(try ReaderBridgeCodec.decode(body: envelope("command", ["name": "back", "args": [:]])).type == .command)
        #expect(throws: ReaderBridgeError.self) { try ReaderBridgeCodec.decode(body: envelope("command", ["name": "back", "args": ["to": "x"]])) }
    }

    @Test func projectTreeTakesAnOptionalFolderPath() throws {
        #expect(try ReaderBridgeCodec.decode(body: envelope("projectTree")).type == .projectTree)
        #expect(try ReaderBridgeCodec.decode(body: envelope("projectTree", ["path": "vendor"])).type == .projectTree)
        let refused: [[String: Any]] = [
            envelope("projectTree", ["path": "../x"]),
            envelope("projectTree", ["path": "/etc"]),
            envelope("projectTree", ["path": "a", "extra": 1]),
        ]
        for message in refused { #expect(throws: ReaderBridgeError.self) { try ReaderBridgeCodec.decode(body: message) } }
    }

    @Test func reviewedMarkTakesTheEmptyDigestOfAnAbsentSide() throws {
        let added = envelope("projectSetReviewed", ["compare": ["kind": "uncommitted"], "path": "new.ts",
            "oldDigest": "", "newDigest": "sha256:2", "reviewed": true])
        let deleted = envelope("projectSetReviewed", ["compare": ["kind": "uncommitted"], "path": "old.ts",
            "oldDigest": "sha256:1", "newDigest": "", "reviewed": true])
        #expect(try ReaderBridgeCodec.decode(body: added).type == .projectSetReviewed)
        #expect(try ReaderBridgeCodec.decode(body: deleted).type == .projectSetReviewed)
        let missing = envelope("projectSetReviewed", ["compare": ["kind": "uncommitted"], "path": "new.ts",
            "newDigest": "sha256:2", "reviewed": true])
        let long = envelope("projectSetReviewed", ["compare": ["kind": "uncommitted"], "path": "new.ts",
            "oldDigest": String(repeating: "a", count: 81), "newDigest": "", "reviewed": true])
        for message in [missing, long] { #expect(throws: ReaderBridgeError.self) { try ReaderBridgeCodec.decode(body: message) } }
    }

    @Test func projectRepliesHaveLargeBudgets() throws {
        let tree = try ReaderBridgeCodec.decode(body: envelope("projectTree"))
        let entries = (0..<20_000).map { ["path": "folder/file-\($0).ts", "kind": "file"] }
        try ReaderBridgeCodec.validateReply(["v": ReaderBridgeCodec.envelopeVersion, "type": "reply", "ok": true, "id": "p1", "entries": entries, "truncated": false], request: tree)
        let file = try ReaderBridgeCodec.decode(body: envelope("projectFile", ["path": "a"]))
        let text = String(repeating: "x", count: 1_500_000)
        try ReaderBridgeCodec.validateReply(["v": ReaderBridgeCodec.envelopeVersion, "type": "reply", "ok": true, "id": "p1", "text": text, "path": "a"], request: file)
        #expect(throws: ReaderBridgeError.self) {
            try ReaderBridgeCodec.validateReply(["v": ReaderBridgeCodec.envelopeVersion, "type": "reply", "ok": true, "id": "p1", "text": String(repeating: "x", count: 3_000_000)], request: file)
        }
        try ReaderBridgeCodec.validateNativeEnvelope(["v": ReaderBridgeCodec.envelopeVersion, "type": "project", "subject": ["root": "/srv/p", "view": "files"]])
    }
}
