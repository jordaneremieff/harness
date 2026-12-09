import Foundation
import Testing
@testable import MarkdownCore
@testable import MarkdownReader
@testable import ReaderFeature

@MainActor @Suite struct CodeCommentTests {
    private let scope = ReviewScope(conversation: "session", document: "project:/srv/app")
    private let digest = "sha256:" + String(repeating: "a", count: 64)

    private func anchor(_ edit: (inout CodeAnchor) -> Void = { _ in }) -> CodeAnchor {
        var value = CodeAnchor(subject: .compare, compare: .uncommitted, path: "src/core/store.ts", side: .new, digest: digest,
                               lines: [4, 6], quote: "a\nb\nc", before: "x", after: "y\nz")
        edit(&value)
        return value
    }

    private func store(_ test: (ReviewCommentStore) throws -> Void) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try test(ReviewCommentStore(directory: root))
    }

    private func rows(_ code: CodeAnchor, thread: String = UUID().uuidString.lowercased()) -> [ReviewComment] {
        ReaderReviewComments.codeComments(requestId: thread, overall: "Overall", authoredRevision: nil, annotations: [("Fix this", code)])
    }

    @Test func anchorsRefuseInconsistentShapes() {
        #expect(anchor().valid)
        #expect(anchor { $0.subject = .file; $0.compare = nil; $0.side = .file }.valid)
        let refused: [CodeAnchor] = [
            anchor { $0.compare = nil },
            anchor { $0.side = .file },
            anchor { $0.subject = .file; $0.compare = nil },
            anchor { $0.subject = .file; $0.compare = nil; $0.side = .file; $0.oldPath = "src/old.ts" },
            anchor { $0.oldPath = "src/old.ts" },
            anchor { $0.digest = "sha256:" + String(repeating: "A", count: 64) },
            anchor { $0.digest = "sha1:abc" },
            anchor { $0.lines = [6, 4] },
            anchor { $0.lines = [0, 0]; $0.quote = "a" },
            anchor { $0.lines = [1, 501]; $0.quote = Array(repeating: "x", count: 501).joined(separator: "\n") },
            anchor { $0.lines = [4] },
            anchor { $0.quote = "a\nb" },
            anchor { $0.lines = [1, 1]; $0.quote = String(repeating: "x", count: 8193) },
            anchor { $0.before = "1\n2\n3" },
            anchor { $0.path = "../outside" },
        ]
        for value in refused { #expect(!value.valid, "\(value)") }
        #expect(anchor { $0.lines = [1, 500]; $0.quote = Array(repeating: "x", count: 500).joined(separator: "\n") }.valid)
        #expect(anchor { $0.side = .old; $0.oldPath = "src/old.ts" }.valid)
    }

    @Test func pageAnchorsAreReadStrictly() {
        var json = anchor().json
        #expect(CodeAnchor(json: json) == anchor())
        #expect(json["compare"] as? [String: String] == ["kind": "uncommitted"])
        json["extra"] = true
        #expect(CodeAnchor(json: json) == nil)
        var commit = anchor { $0.compare = .commit("HEAD") }.json
        #expect(CodeAnchor(json: commit)?.compare == .commit("HEAD"))
        commit["compare"] = ["kind": "uncommitted", "rev": "HEAD"]
        #expect(CodeAnchor(json: commit) == nil)
        var lines = anchor().json
        lines["lines"] = [4, true]
        #expect(CodeAnchor(json: lines) == nil)
    }

    @Test func comparisonsAndPlacesAreNamedInWords() {
        let id = String(repeating: "c", count: 40)
        #expect(ProjectCompare.commit(id).words == "commit ccccccc against its parent")
        #expect(ProjectCompare.range("main", id).words == "main..ccccccc")
        #expect(ProjectCompare.branch("main", "feature").words == "main...feature from the merge base")
        #expect(anchor().placeWords == "src/core/store.ts lines 4–6, new side of Uncommitted")
        #expect(anchor { $0.side = .old; $0.oldPath = "src/old.ts"; $0.lines = [2, 2]; $0.quote = "a" }.placeWords
            == "src/old.ts line 2, old side of Uncommitted")
        #expect(anchor { $0.subject = .file; $0.compare = nil; $0.side = .file; $0.path = "Makefile" }.placeWords == "Makefile lines 4–6, as it is now")
        #expect(anchor { $0.path = "Makefile" }.language == "makefile")
        #expect(anchor { $0.path = "LICENCE" }.language == "text")
    }

    @Test func excerptsComeFromTheSideAndItsDigest() {
        let data = Data("one\ntwo\r\nthree\nfour\nfive\nsix\n".utf8)
        let code = anchor { $0.digest = Digest.sha256(data); $0.lines = [3, 4]; $0.quote = "three\nfour"; $0.before = ""; $0.after = "" }
        let read = code.current(.bytes(data))
        #expect(read?.quote == "three\nfour" && read?.before == "one\ntwo" && read?.after == "five\nsix")
        #expect(code.current(.bytes(data + Data("seven\n".utf8))) == nil)
        #expect(anchor { $0.lines = [1, 1]; $0.quote = "" }.excerpt(of: .bytes(Data("\nb\n".utf8)))?.after == "b")
        #expect(code.excerpt(of: .bytes(Data("a\n".utf8))) == nil)
        #expect(code.excerpt(of: .bytes(Data([0, 1, 2])) ) == nil)
    }

    @Test func storeKeepsCodeRowsAndRefusesMixedOnes() throws {
        try store { store in
            let thread = UUID().uuidString.lowercased()
            try store.record(scope: scope, comments: rows(anchor(), thread: thread))
            let sheet = try store.load(scope: scope)
            #expect(sheet.revision == 1)
            #expect(sheet.comments.last?.code == anchor() && sheet.comments.last?.quote == "a\nb\nc")
            #expect(sheet.comments.first?.code == nil && sheet.comments.first?.kind == "overall")
            #expect(LiveReviewComment(sheet.comments[1]).code?.comparison == "Uncommitted")

            var mixed = rows(anchor())
            mixed[1].sourceAnchor = "abc"; mixed[1].start = 0; mixed[1].end = 3
            var differentQuote = rows(anchor())
            differentQuote[1].quote = "other"
            var onOverall = rows(anchor())
            onOverall[0].code = anchor()
            var invalid = rows(anchor())
            invalid[1].code?.lines = [6, 4]
            for comments in [mixed, differentQuote, onOverall, invalid] {
                #expect(throws: ReviewStoreError.invalid) { try store.record(scope: scope, comments: comments) }
            }
            // A blank line has an empty quote, and its row carries none.
            let blank = rows(anchor { $0.lines = [2, 2]; $0.quote = "" })
            #expect(blank[1].quote == nil)
            try store.record(scope: scope, comments: blank)
            #expect(try store.load(scope: scope).comments.count == 4)
        }
    }

    @Test func storeKeepsTheFirstReplyOfARecordedThread() throws {
        try store { store in
            let thread = UUID().uuidString.lowercased()
            try store.record(scope: scope, comments: rows(anchor(), thread: thread))
            #expect(throws: ReviewStoreError.missing) { try store.reply(scope: scope, threadId: UUID().uuidString.lowercased(), text: "Done") }
            #expect(throws: ReviewStoreError.invalid) { try store.reply(scope: scope, threadId: thread, text: " ") }
            #expect(try store.reply(scope: scope, threadId: thread, text: "Done"))
            #expect(try !store.reply(scope: scope, threadId: thread, text: "Later"))
            let sheet = try store.load(scope: scope)
            #expect(sheet.revision == 2 && sheet.replies?.map(\.text) == ["Done"])
            _ = try store.set(scope: scope, id: "\(thread):1", state: "closed", expectedVersion: 1)
            #expect(try store.load(scope: scope).revision == 3)
        }
    }

    @Test func storeRefusesASheetWithUnknownCodeFields() throws {
        try store { store in
            try store.record(scope: scope, comments: rows(anchor()))
            let file = try #require(try FileManager.default.contentsOfDirectory(at: store.directory, includingPropertiesForKeys: nil)
                .first { $0.pathExtension == "json" })
            var sheet = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
            var comments = try #require(sheet["comments"] as? [[String: Any]])
            var code = try #require(comments[1]["code"] as? [String: Any])
            code["hunk"] = "@@"
            comments[1]["code"] = code
            sheet["comments"] = comments
            try JSONSerialization.data(withJSONObject: sheet).write(to: file)
            #expect(throws: ReviewStoreError.invalid) { try store.load(scope: scope) }
        }
    }

    @Test func codeBatchMessageMatchesTheSample() throws {
        let base = String(repeating: "1", count: 40), head = String(repeating: "2", count: 40)
        let annotations = CodeReviewSample.items(base: base, head: head).map { item in
            CollaborationClient.Annotation(text: item.text, quote: item.quote, code: CodeAnchor(subject: item.subject, compare: item.compare,
                path: item.path, side: item.side, digest: digest, lines: item.lines, quote: item.quote, before: "", after: ""))
        }
        let message = try CollaborationClient.codeBatchMessage(annotations, root: "/srv/app", overall: CodeReviewSample.overall)
        #expect(message == CodeReviewSample.expected(root: "/srv/app", base: base, head: head))
        #expect(message.contains("new side of 1111111...2222222 from the merge base") && message.contains("old side of 1111111..2222222:"))
        let single = try CollaborationClient.codeBatchMessage([annotations[0]], root: "/srv/app")
        #expect(single.hasPrefix("The person sent 1 comment on code in /srv/app together. Address every comment in one pass. Reply to each comment by its number.\n\nComment 1, README.md line 1, as it is now:\n```md\n"))
        let fenced = CollaborationClient.Annotation(text: "Look", quote: "```", code: anchor { $0.lines = [1, 1]; $0.quote = "```" })
        #expect(try CollaborationClient.codeBatchMessage([fenced], root: "/srv/app").contains("````ts\n```\n````\nLook"))
        #expect(throws: CollaborationClient.PromptRefusal.self) { try CollaborationClient.codeBatchMessage([], root: "/srv/app") }
        let blank = CollaborationClient.Annotation(text: " ", quote: "a", code: anchor())
        #expect(throws: CollaborationClient.PromptRefusal.self) { try CollaborationClient.codeBatchMessage([blank], root: "/srv/app") }
        let long = CollaborationClient.Annotation(text: String(repeating: "x", count: 60_000), quote: "a", code: anchor())
        #expect(throws: CollaborationClient.PromptRefusal.self) {
            try CollaborationClient.codeBatchMessage([long, long, long], root: "/srv/app")
        }
    }

    @Test func projectPagesNameTheirReviewAndSendCodeBatches() throws {
        func envelope(_ type: String, _ fields: [String: Any]) -> [String: Any] {
            fields.merging(["v": ReaderBridgeCodec.envelopeVersion, "type": type, "id": "c1"]) { _, envelope in envelope }
        }
        let key = "project:/srv/app"
        let id = UUID().uuidString.lowercased()
        let prompt: [String: Any] = ["documentKey": key, "requestId": id, "threadId": id, "overall": "All of it",
                                     "annotations": [["text": "Fix", "code": anchor().json]]]
        #expect(try ReaderBridgeCodec.decode(body: envelope("prompt", prompt)).type == .prompt)
        #expect(try ReaderBridgeCodec.decode(body: envelope("query", ["kind": "reviewComments", "documentKey": key])).type == .query)
        #expect(try ReaderBridgeCodec.decode(body: envelope("command", ["name": "setReviewComment", "args": ["documentKey": key,
            "commentId": "\(id):1", "commentState": "closed", "expectedVersion": 1]])).type == .command)
        let draft: [String: Any] = ["overall": "", "comments": [["text": "", "code": anchor().json]]]
        #expect(try ReaderBridgeCodec.decode(body: envelope("command", ["name": "setReviewDraft", "args": ["documentKey": key,
            "expectedVersion": 0, "draft": draft]])).type == .command)
        var withQuote = prompt
        withQuote["annotations"] = [["text": "Fix", "quote": "a", "code": anchor().json]]
        var withoutCode = prompt
        withoutCode["annotations"] = [["text": "Fix"]]
        var otherThread = prompt
        otherThread["threadId"] = UUID().uuidString.lowercased()
        var generation = prompt
        generation["generation"] = 1
        var badCode = prompt
        badCode["annotations"] = [["text": "Fix", "code": anchor { $0.compare = nil }.json]]
        let refused: [[String: Any]] = [
            envelope("prompt", withQuote), envelope("prompt", withoutCode), envelope("prompt", otherThread), envelope("prompt", generation),
            envelope("prompt", badCode),
            envelope("query", ["kind": "reviewDraft", "documentKey": "project:relative"]),
            envelope("query", ["kind": "reviewDraft", "documentKey": "not-a-key"]),
            envelope("command", ["name": "setReviewDraft", "args": ["documentKey": key, "expectedVersion": 0,
                "draft": ["overall": "", "comments": [["text": "", "quote": "a", "code": anchor().json]]]]]),
            ["v": 2, "type": "query", "id": "c1", "kind": "reviewComments", "documentKey": key],
        ]
        for message in refused { #expect(throws: ReaderBridgeError.self) { try ReaderBridgeCodec.decode(body: message) } }
    }

    @Test func sendingRereadsEachSideAndRefusesChangedLines() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("code-comments-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let fixture = try ProjectFixture.make(in: directory)
        let repository = try ProjectRepository.open(fixture.root)
        let store = Data("export class Store {\n  size = 0;\n}\n".utf8)
        let readme = try #require(try? Data(contentsOf: URL(fileURLWithPath: fixture.root + "/README.md")))
        let items: [(text: String, code: CodeAnchor)] = [
            ("Readonly", CodeAnchor(subject: .compare, compare: .branch("main", "feature"), path: "src/core/store.ts", side: .new,
                                    digest: Digest.sha256(store), lines: [2, 2], quote: "  size = 0;", before: "page", after: "page")),
            ("Title", CodeAnchor(subject: .file, compare: nil, path: "README.md", side: .file, digest: Digest.sha256(readme),
                                 lines: [1, 1], quote: "# Project check", before: "page", after: "")),
        ]
        guard case .success(let checked) = ProjectSurface.reread(items, in: repository) else { Issue.record("The batch was refused"); return }
        #expect(checked[0].code.before == "export class Store {" && checked[0].code.after == "}")
        #expect(checked[1].code.before == "" && checked[1].code.after == "\nThe check opens [the guide](docs/guide.md).")
        var wrongQuote = items
        wrongQuote[1].code.quote = "# Other"
        var wrongDigest = items
        wrongDigest[1].code.digest = digest
        for batch in [wrongQuote, wrongDigest] {
            guard case .failure(let refusal) = ProjectSurface.reread(batch, in: repository) else { Issue.record("Accepted"); continue }
            #expect(refusal.detail == "Comment 2 is on lines that changed. Review it before sending.")
        }
    }
}
