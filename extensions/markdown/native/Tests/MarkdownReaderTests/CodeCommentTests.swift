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

    private func lines(_ code: CodeAnchor, selection: Range<Int>? = nil) -> CollaborationClient.CodeLines {
        .init(anchor: code, reading: .init(lines: code.quote, selection: selection, before: "", after: ""))
    }

    private func both(_ edit: (inout CodeAnchor) -> Void = { _ in }) -> CodeAnchor {
        var value = anchor { $0.side = .both; $0.lines = [9, 10]; $0.oldLines = [9, 10]; $0.oldDigest = digest
            $0.quote = CodeReviewSample.bothQuote; $0.before = ""; $0.after = "" }
        edit(&value)
        return value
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
            anchor { $0.oldLines = [1, 1] },
            anchor { $0.oldDigest = digest },
            anchor { $0.part = [0, 1] },
            anchor { $0.part = [2, 1]; $0.quote = "" },
            anchor { $0.part = [0, 2]; $0.quote = "a" },
            both { $0.oldLines = nil },
            both { $0.oldDigest = nil },
            both { $0.part = [0, 1] },
            both { $0.quote = "  no sign" },
            both { $0.quote = "-a" },
            both { $0.subject = .file; $0.compare = nil },
            anchor { $0.before = "1\n2\n3" },
            anchor { $0.path = "../outside" },
        ]
        for value in refused { #expect(!value.valid, "\(value)") }
        #expect(anchor { $0.lines = [1, 500]; $0.quote = Array(repeating: "x", count: 500).joined(separator: "\n") }.valid)
        #expect(anchor { $0.side = .old; $0.oldPath = "src/old.ts" }.valid)
        #expect(both().valid && both { $0.oldPath = "src/old.ts" }.valid)
        #expect(anchor { $0.part = [1, 2]; $0.quote = "b" }.valid)
        let long = anchor { $0.lines = [1, 1]; $0.quote = String(repeating: "x", count: 8193) }
        #expect(long.valid && !long.fits)
        #expect(CodeAbout(subject: .compare, compare: .uncommitted, path: "a.ts").valid)
        #expect(!CodeAbout(subject: .file, compare: .uncommitted, path: "a.ts").valid)
        #expect(!CodeAbout(subject: .file, compare: nil, path: "a.ts", oldPath: "b.ts").valid)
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
        #expect(both().placeWords == "src/core/store.ts old lines 9–10 and new lines 9–10 of Uncommitted" && both().language == "diff")
        #expect(both { $0.oldLines = [9, 9]; $0.oldPath = "src/old.ts" }.placeWords
            == "src/core/store.ts (renamed from src/old.ts) old line 9 and new lines 9–10 of Uncommitted")
        #expect(CodeAbout(subject: .compare, compare: .staged, path: "a.ts").words == "the changes to a.ts in Staged")
        #expect(CodeAbout(subject: .file, compare: nil, path: "a.ts").words == "a.ts, as it is now")
    }

    @Test func readingsComeFromTheSideAndItsDigest() {
        let data = Data("one\ntwo\r\nthree\nfour\nfive\nsix\n".utf8)
        let code = anchor { $0.digest = Digest.sha256(data); $0.lines = [3, 4]; $0.quote = "three\nfour"; $0.before = ""; $0.after = "" }
        #expect(code.read(.bytes(data)) == .init(lines: "three\nfour", selection: nil, before: "one\ntwo", after: "five\nsix"))
        #expect(code.read(.bytes(data + Data("seven\n".utf8))) == nil)
        var wrong = code
        wrong.quote = "three\nfive"
        #expect(wrong.read(.bytes(data)) == nil)
        // A selection inside the lines must read as the page quoted it.
        var part = code
        part.part = [2, 9]; part.quote = "ree\nfou"
        #expect(part.read(.bytes(data))?.selection == 2..<9)
        part.quote = "ree\nfoo"
        #expect(part.read(.bytes(data)) == nil)
        let emoji = Data("a😀b\n".utf8)
        let split = anchor { $0.digest = Digest.sha256(emoji); $0.lines = [1, 1]; $0.part = [1, 2]; $0.quote = "\u{FFFD}" }
        #expect(split.read(.bytes(emoji)) == nil)
        let binary = Data([0, 1, 2])
        #expect(anchor { $0.digest = Digest.sha256(binary); $0.lines = [1, 1]; $0.quote = "" }.read(.bytes(binary)) == nil)
    }

    @Test func bothSidesReadAsSignedRowsOfTheirDifference() {
        // CRLF line endings on both sides: rows show without the carriage return, as the page shows them.
        let old = Data((["a", CodeReviewSample.line9, CodeReviewSample.oldLine10, "z"].joined(separator: "\r\n") + "\r\n").utf8)
        let new = Data((["a", CodeReviewSample.line9, CodeReviewSample.newLine10, "z"].joined(separator: "\r\n") + "\r\n").utf8)
        let code = both { $0.lines = [2, 3]; $0.oldLines = [2, 3]; $0.digest = Digest.sha256(new); $0.oldDigest = Digest.sha256(old) }
        let reading = code.read(old: .bytes(old), new: .bytes(new))
        #expect(reading?.lines == CodeReviewSample.bothQuote && reading?.before == "a" && reading?.after == "z")
        #expect(both { $0.lines = [2, 3]; $0.oldLines = [2, 3]; $0.digest = Digest.sha256(old); $0.oldDigest = Digest.sha256(old) }
            .read(old: .bytes(old), new: .bytes(new)) == nil)
        var short = code
        short.quote = "-" + CodeReviewSample.oldLine10 + "\n+" + CodeReviewSample.newLine10
        #expect(short.read(old: .bytes(old), new: .bytes(new)) == nil)
        short.lines = [3, 3]; short.oldLines = [3, 3]
        #expect(short.read(old: .bytes(old), new: .bytes(new))?.lines == short.quote)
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
            // A question keeps its lines or its file; a follow-up is not a row.
            let asked = ReaderReviewComments.codeQuestion(requestId: UUID().uuidString, text: " Why? ", code: anchor(), about: nil)
            #expect(asked.first?.kind == "question" && asked.first?.ordinal == 0 && asked.first?.text == "Why?" && asked.first?.quote == "a\nb\nc")
            try store.record(scope: scope, comments: asked)
            let about = CodeAbout(subject: .compare, compare: .uncommitted, path: "src/core/store.ts")
            let file = ReaderReviewComments.codeQuestion(requestId: UUID().uuidString, text: "What changed?", code: nil, about: about)
            try store.record(scope: scope, comments: file)
            #expect(LiveReviewComment(try store.load(scope: scope).comments.last!).code?.comparison == "Uncommitted")
            var tooLong = rows(anchor { $0.lines = [1, 1]; $0.quote = String(repeating: "x", count: 8193) })
            tooLong[1].quote = tooLong[1].code?.quote
            var aboutAndCode = file
            aboutAndCode[0].code = anchor()
            #expect(throws: ReviewStoreError.invalid) { try store.record(scope: scope, comments: tooLong) }
            #expect(throws: ReviewStoreError.invalid) { try store.record(scope: scope, comments: aboutAndCode) }
            // A blank line has an empty quote, and its row carries none.
            let blank = rows(anchor { $0.lines = [2, 2]; $0.quote = "" })
            #expect(blank[1].quote == nil)
            try store.record(scope: scope, comments: blank)
            #expect(try store.load(scope: scope).comments.count == 6)
        }
    }

    @Test func storeKeepsTheLatestReplyOfARecordedThread() throws {
        try store { store in
            let thread = UUID().uuidString.lowercased()
            try store.record(scope: scope, comments: rows(anchor(), thread: thread))
            #expect(throws: ReviewStoreError.missing) { try store.reply(scope: scope, threadId: UUID().uuidString.lowercased(), text: "Done") }
            #expect(throws: ReviewStoreError.invalid) { try store.reply(scope: scope, threadId: thread, text: " ") }
            #expect(try store.reply(scope: scope, threadId: thread, text: "Done"))
            #expect(try !store.reply(scope: scope, threadId: thread, text: "Done"))
            #expect(try store.reply(scope: scope, threadId: thread, text: "Later"))
            let sheet = try store.load(scope: scope)
            #expect(sheet.revision == 3 && sheet.replies?.map(\.text) == ["Later"] && sheet.replies?.first?.version == 2)
            _ = try store.set(scope: scope, id: "\(thread):1", state: "closed", expectedVersion: 1)
            #expect(try store.load(scope: scope).revision == 4)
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
            CollaborationClient.Annotation(text: item.text, quote: item.quote, code: lines(CodeAnchor(subject: item.subject, compare: item.compare,
                path: item.path, side: item.side, digest: digest, lines: item.lines, quote: item.quote, before: "", after: "")))
        }
        let message = try CollaborationClient.codeBatchMessage(annotations, root: "/srv/app", overall: CodeReviewSample.overall)
        #expect(message == CodeReviewSample.expected(root: "/srv/app", base: base, head: head))
        #expect(message.contains("new side of 1111111...2222222 from the merge base") && message.contains("old side of 1111111..2222222:"))
        let single = try CollaborationClient.codeBatchMessage([annotations[0]], root: "/srv/app")
        #expect(single.hasPrefix("The person sent 1 comment on code in /srv/app together. Address every comment in one pass. Reply to each comment by its number.\n\nComment 1, README.md line 1, as it is now:\n```md\n"))
        let fenced = CollaborationClient.Annotation(text: "Look", quote: "```", code: lines(anchor { $0.lines = [1, 1]; $0.quote = "```" }))
        #expect(try CollaborationClient.codeBatchMessage([fenced], root: "/srv/app").contains("````ts\n```\n````\nLook"))
        #expect(throws: CollaborationClient.PromptRefusal.self) { try CollaborationClient.codeBatchMessage([], root: "/srv/app") }
        let blank = CollaborationClient.Annotation(text: " ", quote: "a", code: lines(anchor()))
        #expect(throws: CollaborationClient.PromptRefusal.self) { try CollaborationClient.codeBatchMessage([blank], root: "/srv/app") }
        let long = CollaborationClient.Annotation(text: String(repeating: "x", count: 60_000), quote: "a", code: lines(anchor()))
        #expect(throws: CollaborationClient.PromptRefusal.self) {
            try CollaborationClient.codeBatchMessage([long, long, long], root: "/srv/app")
        }
        let wide = CollaborationClient.Annotation(text: "Too wide", quote: nil, code: lines(anchor { $0.lines = [1, 1]; $0.quote = String(repeating: "x", count: 8193) }))
        do { _ = try CollaborationClient.codeBatchMessage([wide], root: "/srv/app"); Issue.record("A wide quote was sent") }
        catch let refusal as CollaborationClient.PromptRefusal { #expect(refusal.detail == "Comment 1: Choose fewer lines. A quote is limited to 8 KiB.") }
        // A comment across removed and added rows names both ranges and quotes the signed rows.
        let row = both { $0.path = CodeReviewSample.controller }
        #expect(try CollaborationClient.codeBatchMessage([.init(text: CodeReviewSample.bothText, quote: nil, code: lines(row))], root: "/srv/app")
            == CodeReviewSample.expectedBoth(root: "/srv/app"))
        // Part of a line goes between marks; a pair of marks that the lines hold is not used.
        let part = anchor { $0.lines = [1, 1]; $0.quote = "x ⟦y⟧ z" }
        let marked = try CollaborationClient.codeBatchMessage([.init(text: "Part", quote: nil, code: lines(part, selection: 2..<5))], root: "/srv/app")
        #expect(marked.contains("⟪ ⟫ mark the selected text in each source excerpt.") && marked.contains("```ts\nx ⟪⟦y⟧⟫ z\n```\nPart"))
    }

    @Test func questionsAboutCodeOpenAsOnDocumentsAndFollowUpsReferToThem() throws {
        let code = anchor { $0.path = CodeReviewSample.controller; $0.lines = [10, 10]; $0.part = CodeReviewSample.askPart; $0.quote = "value * 7" }
        let part = CodeReviewSample.askPart
        let reading = CollaborationClient.CodeLines(anchor: code, reading: .init(lines: CodeReviewSample.newLine10, selection: part[0]..<part[1], before: "", after: ""))
        let context = try #require(CollaborationClient.codeQuestionContext(root: "/srv/app", lines: reading, about: nil))
        #expect(CollaborationClient.codeQuestionMessage(context: context, comment: CodeReviewSample.askText) == CodeReviewSample.expectedAsk(root: "/srv/app"))
        #expect(CollaborationClient.followUpMessage(comment: CodeReviewSample.followUpText, batch: false, overall: false, passage: false, code: true)
            == CodeReviewSample.expectedFollowUp)
        let whole = CollaborationClient.codeQuestionContext(root: "/srv/app", lines: lines(anchor()), about: nil)
        #expect(whole == "Comment on code in /srv/app: src/core/store.ts lines 4–6, new side of Uncommitted:\n```ts\na\nb\nc\n```")
        let about = CollaborationClient.codeQuestionContext(root: "/srv/app", lines: nil, about: CodeAbout(subject: .compare, compare: .uncommitted, path: "a.ts"))
        #expect(about == "Comment on code in /srv/app: the changes to a.ts in Uncommitted.")
        #expect(CollaborationClient.codeQuestionMessage(context: context, comment: String(repeating: "x", count: 33_000)) == nil)
        #expect(CollaborationClient.codeQuestionMessage(context: context, comment: "  ") == nil)
    }

    @Test func aQuestionAboutCodeAndItsFollowUpTakeTheSinglePromptRoute() async throws {
        let server = try LiveTestBridge(); defer { server.stop() }
        let client = CollaborationClient(configuration: try await server.configuration(), workspace: UUID(), document: UUID()) { _ in
            LiveResult(status: "closed")
        }
        client.start(); defer { client.stop() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(8))
        while client.status != "Agent connected" {
            guard ContinuousClock.now < deadline else { Issue.record("No connection"); return }
            try await Task.sleep(for: .milliseconds(20))
        }
        let code = anchor { $0.path = CodeReviewSample.controller; $0.lines = [10, 10]; $0.part = CodeReviewSample.askPart; $0.quote = "value * 7" }
        let part = CodeReviewSample.askPart
        let reading = CollaborationClient.CodeLines(anchor: code, reading: .init(lines: CodeReviewSample.newLine10, selection: part[0]..<part[1], before: "", after: ""))
        let context = try #require(CollaborationClient.codeQuestionContext(root: "/srv/app", lines: reading, about: nil))
        let question = CollaborationClient.CodeQuestion(anchor: code, about: nil, context: context)
        let first = UUID().uuidString.lowercased(), second = UUID().uuidString.lowercased()
        #expect(await client.submitAnnotation(requestId: first, threadId: first, text: CodeReviewSample.askText, quote: nil, code: question) == .submitted)
        // A follow-up names no code of its own and refers to the delivered question.
        guard case .refused = await client.submitAnnotation(requestId: second, threadId: first, text: "x", quote: nil, code: question) else {
            Issue.record("A follow-up with code was accepted"); return
        }
        #expect(await client.submitAnnotation(requestId: second, threadId: first, text: CodeReviewSample.followUpText, quote: nil) == .submitted)
        let prompts = try await server.prompts()
        #expect(prompts.map(\.text) == [CodeReviewSample.expectedAsk(root: "/srv/app"), CodeReviewSample.expectedFollowUp])
        #expect(prompts.map(\.follows) == [nil, first] && prompts.map(\.authored) == [[CodeReviewSample.askText], [CodeReviewSample.followUpText]])
        #expect(prompts.map(\.code) == [true, true])
        // The same request with other inputs is refused; the identical retry returns its receipt.
        guard case .refused = await client.submitAnnotation(requestId: first, threadId: first, text: "Other", quote: nil, code: question) else {
            Issue.record("Changed inputs were accepted for a known request"); return
        }
    }

    @Test func aLostReceiptOfACodeQuestionRetriesTheSameRequestAndLaterSendsGoOut() async throws {
        let server = try LiveTestBridge(mode: "lost-receipt"); defer { server.stop() }
        let client = CollaborationClient(configuration: try await server.configuration(), workspace: UUID(), document: UUID()) { _ in
            LiveResult(status: "closed")
        }
        client.start(); defer { client.stop() }
        func eventually(_ condition: () async throws -> Bool) async throws {
            let deadline = ContinuousClock.now.advanced(by: .seconds(8))
            while try await !condition() {
                guard ContinuousClock.now < deadline else { throw LiveTestBridge.Failure.deadline }
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        try await eventually { client.status == "Agent connected" }
        let code = anchor { $0.path = CodeReviewSample.controller; $0.lines = [10, 10]; $0.part = CodeReviewSample.askPart; $0.quote = "value * 7" }
        let part = CodeReviewSample.askPart
        let reading = CollaborationClient.CodeLines(anchor: code, reading: .init(lines: CodeReviewSample.newLine10, selection: part[0]..<part[1], before: "", after: ""))
        let context = try #require(CollaborationClient.codeQuestionContext(root: "/srv/app", lines: reading, about: nil))
        let request = UUID().uuidString.lowercased()
        let first = Task { await client.submitAnnotation(requestId: request, threadId: request, text: CodeReviewSample.askText, quote: nil,
                                                         code: .init(anchor: code, about: nil, context: context)) }
        try await eventually { try await server.request(["op": "state"])["submissions"] as? Int == 1 }
        _ = try await server.request(["op": "release"])
        guard case .unknown(retryable: true) = await first.value else { Issue.record("The lost receipt was not reported as retryable"); return }
        // The retry names the same lines, as the page resends them, and repeats the first message.
        let retry = await client.submitAnnotation(requestId: request, threadId: request, text: CodeReviewSample.askText, quote: nil,
                                                  code: .init(anchor: code, about: nil, context: ""))
        #expect(retry == .submitted)
        let prompts = try await server.prompts()
        #expect(prompts.count == 2 && prompts.first == prompts.last && prompts.first?.code == true
            && prompts.first?.text == CodeReviewSample.expectedAsk(root: "/srv/app"))
        let batch = UUID().uuidString.lowercased()
        let sent = await client.submitBatch(requestId: batch, threadId: batch, annotations: [.init(text: "Later.", quote: nil, code: lines(anchor()))],
                                            root: "/srv/app")
        #expect(sent != .refused("Another request still awaits confirmation."))
        #expect(try await server.prompts().count == 3)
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
        let question: [String: Any] = ["documentKey": key, "requestId": id, "threadId": id, "text": "Why?", "code": both().json]
        let aboutFile: [String: Any] = ["documentKey": key, "requestId": id, "threadId": id, "text": "Why?",
                                        "about": ["subject": "file", "path": "README.md"]]
        let followUp: [String: Any] = ["documentKey": key, "requestId": UUID().uuidString, "threadId": id, "text": "And?"]
        for fields in [question, aboutFile, followUp] { #expect(try ReaderBridgeCodec.decode(body: envelope("prompt", fields)).type == .prompt) }
        var neither = question
        neither["code"] = nil
        var twice = question
        twice["about"] = ["subject": "file", "path": "README.md"]
        var followUpWithCode = followUp
        followUpWithCode["code"] = anchor().json
        var questionWithOverall = question
        questionWithOverall["overall"] = "x"
        let refused: [[String: Any]] = [
            envelope("prompt", withQuote), envelope("prompt", withoutCode), envelope("prompt", otherThread), envelope("prompt", generation),
            envelope("prompt", badCode), envelope("prompt", neither), envelope("prompt", twice), envelope("prompt", followUpWithCode),
            envelope("prompt", questionWithOverall),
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
        #expect(checked[0].code.reading.before == "export class Store {" && checked[0].code.reading.after == "}")
        #expect(checked[1].code.reading.before == "" && checked[1].code.reading.after == "\nThe check opens [the guide](docs/guide.md).")
        #expect(checked[0].code.anchor == items[0].code && ProjectSurface.kept(checked[0].code).before == "export class Store {")
        // Both sides of the uncommitted change to the controller, read from the index tree and the working tree.
        let head = try #require(try? repository.content("src/core/controller.ts", side: repository.resolve(.uncommitted).base))
        let work = try repository.worktree("src/core/controller.ts")
        let row = CodeAnchor(subject: .compare, compare: .uncommitted, path: CodeReviewSample.controller, side: .both, digest: work.digest,
                             lines: [9, 10], oldLines: [9, 10], oldDigest: head.digest, quote: CodeReviewSample.bothQuote, before: "", after: "")
        guard case .success(let read) = ProjectSurface.reread([("Both", row)], in: repository) else { Issue.record("Both sides were refused"); return }
        #expect(read[0].code.reading.lines == CodeReviewSample.bothQuote && read[0].code.reading.after == "  step8(value: number): number { return value + 8; }\n  step9(value: number): number { return value + 9; }")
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
