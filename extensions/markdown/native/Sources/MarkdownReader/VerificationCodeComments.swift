#if READER_CHECKS
import AppKit
import MarkdownCore
import ReaderFeature
import WebKit

/// The comments on code that the project check sends and the unit tests compose: a batch of five
/// (a plain file, both sides of an uncommitted change, both sides of named comparisons), a question
/// on part of a line with a follow-up, and a comment across removed and added rows.
enum CodeReviewSample {
    struct Item {
        let subject: CodeAnchor.Subject
        let compare: ProjectCompare?
        let path: String
        let side: CodeAnchor.Side
        let lines: [Int]
        let quote: String
        let text: String
    }

    static let overall = "Check the store changes against the controller."
    static let reply = "1. The title names the guide now.\n2. Restored the addition.\n3. Agreed.\n4. Made size readonly.\n5. Kept."

    /// The items, with the comparisons resolved to full ids as the page stores them: `base` is the
    /// commit of `main`, which is also the merge base, and `head` the commit of `feature`.
    static func items(base: String, head: String) -> [Item] { [
        Item(subject: .file, compare: nil, path: "README.md", side: .file, lines: [1, 1], quote: "# Project check",
             text: "Name the guide in the title."),
        Item(subject: .compare, compare: .uncommitted, path: "src/core/controller.ts", side: .new, lines: [10, 10],
             quote: "  step7(value: number): number { return value * 7; }", text: "Multiplying changes the meaning of step7."),
        Item(subject: .compare, compare: .uncommitted, path: "src/core/controller.ts", side: .old, lines: [10, 10],
             quote: "  step7(value: number): number { return value + 7; }", text: "The old addition was intended."),
        Item(subject: .compare, compare: .branch(base, head), path: "src/core/store.ts", side: .new, lines: [1, 3],
             quote: "export class Store {\n  size = 0;\n}", text: "Make size readonly."),
        Item(subject: .compare, compare: .range(base, head), path: "src/core/store.ts", side: .old, lines: [1, 1],
             quote: "export class Store {}", text: "Keep the empty class."),
    ] }

    static let controller = "src/core/controller.ts"
    static let newLine10 = "  step7(value: number): number { return value * 7; }"
    static let oldLine10 = "  step7(value: number): number { return value + 7; }"
    static let line9 = "  step6(value: number): number { return value + 6; }"

    /// A question on `value * 7` in new line 10 of Uncommitted.
    static var askPart: [Int] {
        let range = (newLine10 as NSString).range(of: "value * 7")
        return [range.location, NSMaxRange(range)]
    }
    static let askText = "Why multiply here?"
    static let followUpText = "Should step58 change too?"
    static let askReply = "The multiplication is deliberate: step7 now scales its input."

    static func expectedAsk(root: String) -> String {
        """
        Comment on code in \(root): src/core/controller.ts line 10, new side of Uncommitted. ⟦ ⟧ mark the selected text:
        ```ts
          step7(value: number): number { return ⟦value * 7⟧; }
        ```

        Comment:
        Why multiply here?
        """
    }
    static let expectedFollowUp = "Keep its code as context.\n\nShould step58 change too?"

    /// The signed rows of old and new lines 9–10 of Uncommitted.
    static let bothQuote = [" " + line9, "-" + oldLine10, "+" + newLine10].joined(separator: "\n")
    static let bothText = "Keep the addition."

    static func expectedBoth(root: String) -> String {
        """
        The person sent 1 comment on code in \(root) together. Address every comment in one pass. Reply to each comment by its number.

        Comment 1, src/core/controller.ts old lines 9–10 and new lines 9–10 of Uncommitted:
        ```diff
           step6(value: number): number { return value + 6; }
        -  step7(value: number): number { return value + 7; }
        +  step7(value: number): number { return value * 7; }
        ```
        Keep the addition.
        """
    }

    /// The exact message for the sample batch in a folder.
    static func expected(root: String, base: String, head: String) -> String {
        let (base, head) = (String(base.prefix(7)), String(head.prefix(7)))
        return """
        The person sent 5 comments on code in \(root) together, with an overall comment for the whole batch. Follow the overall comment while you address every comment in one pass, and act on any request it makes. Reply to the overall comment, then to each comment by its number.

        Overall comment:
        Check the store changes against the controller.

        Comment 1, README.md line 1, as it is now:
        ```md
        # Project check
        ```
        Name the guide in the title.

        Comment 2, src/core/controller.ts line 10, new side of Uncommitted:
        ```ts
          step7(value: number): number { return value * 7; }
        ```
        Multiplying changes the meaning of step7.

        Comment 3, src/core/controller.ts line 10, old side of Uncommitted:
        ```ts
          step7(value: number): number { return value + 7; }
        ```
        The old addition was intended.

        Comment 4, src/core/store.ts lines 1–3, new side of \(base)...\(head) from the merge base:
        ```ts
        export class Store {
          size = 0;
        }
        ```
        Make size readonly.

        Comment 5, src/core/store.ts line 1, old side of \(base)..\(head):
        ```ts
        export class Store {}
        ```
        Keep the empty class.
        """
    }
}

/// What the check's stand-in conversation received.
@MainActor
final class CheckConversation {
    var messages: [(request: String, text: String, follows: String?)] = []
    var known: Set<String> = []
    /// The code context of each question thread, and the request that first delivered it.
    var questions: [String: (context: String, first: String)] = [:]
    /// The next delivered request loses its receipt: the conversation has it, the reader does not know.
    var dropNextReceipt = false
    /// The inputs that identify each delivered request, as the reader compares them on a retry.
    var inputs: [String: String] = [:]
    var retries = 0

    static func fingerprint(_ parts: [Any?]) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return parts.map { part -> String in
            switch part {
            case let code as CodeAnchor: String(decoding: (try? encoder.encode(code)) ?? Data(), as: UTF8.self)
            case let about as CodeAbout: String(decoding: (try? encoder.encode(about)) ?? Data(), as: UTF8.self)
            case let text as String: text
            default: "-"
            }
        }.joined(separator: "\u{1}")
    }

    /// As the reader does: a known request with the same inputs reconciles without another
    /// delivery; one with other inputs is refused.
    func reconcile(_ request: String, _ fingerprint: String) -> CollaborationClient.PromptSubmission? {
        guard let prior = inputs[request] else { return nil }
        retries += 1
        return prior == fingerprint ? .submitted : .refused("The request ID names different comment text.")
    }

    func delivered(_ request: String, _ fingerprint: String) -> CollaborationClient.PromptSubmission {
        known.insert(request); inputs[request] = fingerprint
        if dropNextReceipt { dropNextReceipt = false; return .unknown(retryable: true) }
        return .submitted
    }

    func batch(_ request: String, _ annotations: [CollaborationClient.Annotation], _ overall: String?, _ revision: Int?, _ root: String)
        -> CollaborationClient.PromptSubmission {
        let fingerprint = Self.fingerprint([overall] + annotations.flatMap { [$0.text, $0.code?.anchor] as [Any?] })
        if let reconciled = reconcile(request, fingerprint) { return reconciled }
        do {
            messages.append((request, try CollaborationClient.codeBatchMessage(annotations, root: root, overall: overall, authoredRevision: revision), nil))
            return delivered(request, fingerprint)
        } catch let refusal as CollaborationClient.PromptRefusal { return .refused(refusal.detail) }
        catch { return .refused("The batch could not be composed.") }
    }

    /// Mirrors the reader's question route: a first question carries its lines; a follow-up refers
    /// to the delivered request of its thread.
    func ask(_ request: String, _ thread: String, _ text: String, _ question: CollaborationClient.CodeQuestion?) -> CollaborationClient.PromptSubmission {
        let fingerprint = Self.fingerprint([thread, text, question?.anchor, question?.about])
        if let reconciled = reconcile(request, fingerprint) { return reconciled }
        if request == thread {
            guard let question, questions[thread] == nil else { return .refused("The question thread is not available.") }
            guard let message = CollaborationClient.codeQuestionMessage(context: question.context, comment: text) else {
                return .refused(CollaborationClient.questionLimit)
            }
            questions[thread] = (question.context, request)
            messages.append((request, message, nil))
        } else {
            guard question == nil, let thread = questions[thread] else { return .refused("The question thread is not available.") }
            guard let message = CollaborationClient.followUpMessage(comment: text, batch: false, overall: false, passage: false, code: true) else {
                return .refused(CollaborationClient.questionLimit)
            }
            messages.append((request, message, thread.first))
        }
        return delivered(request, fingerprint)
    }
}

/// The review loop of the project page: native reading, refusal and storage through the real
/// bridge, then the page's composer, cards, tray and counts through the DOM hooks of the contract.
/// A stand-in conversation receives each batch; the reply arrives as a prompt state.
extension ProjectCheckSession {
    static let conversation = "check:project-review"

    func codeCommentChecks(images: URL?) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        let workspace = container.document.ensureWorkspace()
        let received = CheckConversation()
        let comments = workspace.reviewComments
        let link: () -> ProjectReviewLink? = {
            ProjectReviewLink(conversation: Self.conversation, comments: comments,
                submit: { request, annotations, overall, revision, root in received.batch(request, annotations, overall, revision, root) },
                ask: { request, thread, text, question in received.ask(request, thread, text, question) },
                isFresh: { !received.known.contains($0) })
        }
        project.reviewLink = link
        // The live tool reads the project's sheet through the workspace's conversation scope.
        workspace.collaboration = CollaborationClient(configuration: CollaborationConfiguration(version: 1,
            endpoint: URL(string: "http://127.0.0.1:1")!, token: String(repeating: "0", count: 64), live: CollaborationConfiguration.paneProtocol,
            launchId: UUID().uuidString, conversation: Self.conversation, hostPid: getpid()),
            workspace: workspace.id, document: workspace.liveDocumentID) { _ in LiveResult(status: "error") }
        await setLive(true)

        let batch = await batchMessage(received)
        checks.append(batch.check)
        let question = await questionRoute(received)
        checks.append(question.check)
        checks.append(await aboutQuestions(received))
        checks.append(await bothBatch(received))
        checks.append(await limits(received))
        checks.append(await recoveryCopy(link: link))
        checks.append(await toolRows(workspace: workspace, batch: batch.id, question: question.thread))
        checks.append(await digestRefusal(received))
        checks += await pageChecks(received, link: link, images: images)
        project.reviewLink = { nil }
        workspace.collaboration = nil
        return checks
    }

    var reviewKey: String { ReaderBridgeCodec.projectReviewPrefix + fixture.root }

    /// Re-delivers the project, so that the page receives `live` again.
    func setLive(_ value: Bool) async {
        project.live = value
        try? await page.reload()
        _ = await wait(seconds: 5) { self.project.delivered }
        _ = try? await page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")
    }

    /// The digest that the page receives for a side, from Files or a difference.
    func sideDigest(_ compare: ProjectCompare?, path: String, old: Bool) async -> String {
        guard let compare else { return await request("projectFile", ["path": path])["digest"] as? String ?? "" }
        let diff = await request("projectDiff", ["compare": compare.json, "path": path, "context": "full"])
        return diff[old ? "oldDigest" : "newDigest"] as? String ?? ""
    }

    /// The anchor of a sample item, with the digest and lines that the page receives from Files or
    /// Changes. Its context is deliberately not the file's, which native must replace.
    func anchor(_ item: CodeReviewSample.Item, quote: String? = nil, part: [Int]? = nil) async -> [String: Any] {
        let digest = await sideDigest(item.compare, path: item.path, old: item.side == .old)
        var anchor: [String: Any] = ["subject": item.subject.rawValue, "path": item.path, "side": item.side.rawValue, "digest": digest,
                                     "lines": item.lines, "quote": quote ?? item.quote, "before": "page context", "after": ""]
        if let compare = item.compare { anchor["compare"] = compare.json }
        if let part { anchor["part"] = part }
        return anchor
    }

    /// The anchor of old and new lines 9–10 of the controller in Uncommitted.
    func bothAnchor() async -> [String: Any] {
        ["subject": "compare", "compare": ProjectCompare.uncommitted.json, "path": CodeReviewSample.controller, "side": "both",
         "digest": await sideDigest(.uncommitted, path: CodeReviewSample.controller, old: false),
         "oldDigest": await sideDigest(.uncommitted, path: CodeReviewSample.controller, old: true),
         "lines": [9, 10], "oldLines": [9, 10], "quote": CodeReviewSample.bothQuote, "before": "", "after": ""]
    }

    /// The question on `value * 7` in new line 10 of Uncommitted.
    func askAnchor() async -> [String: Any] {
        await anchor(.init(subject: .compare, compare: .uncommitted, path: CodeReviewSample.controller, side: .new, lines: [10, 10],
                           quote: "value * 7", text: CodeReviewSample.askText), part: CodeReviewSample.askPart)
    }

    /// A batch with a chosen request ID, as the page sends it again on Retry.
    func sendBatch(id: String?, _ annotations: [[String: Any]]) async -> (id: String, reply: [String: Any]) {
        let id = id ?? UUID().uuidString.lowercased()
        return (id, await request("prompt", ["documentKey": reviewKey, "requestId": id, "threadId": id, "annotations": annotations]))
    }

    func send(_ annotations: [[String: Any]], overall: String? = nil) async -> (id: String, reply: [String: Any]) {
        let id = UUID().uuidString.lowercased()
        var fields: [String: Any] = ["documentKey": reviewKey, "requestId": id, "threadId": id, "annotations": annotations]
        if let overall { fields["overall"] = overall }
        return (id, await request("prompt", fields))
    }

    /// A question: with `named` (`code` or `about`) it starts its thread; without, it follows up.
    func ask(_ text: String, thread: String? = nil, named: [String: Any] = [:]) async -> (id: String, reply: [String: Any]) {
        let id = UUID().uuidString.lowercased()
        var fields: [String: Any] = ["documentKey": reviewKey, "requestId": id, "threadId": thread ?? id, "text": text]
        fields.merge(named) { _, new in new }
        return (id, await request("prompt", fields))
    }

    func sheet() async -> [[String: Any]] {
        await request("query", ["kind": "reviewComments", "documentKey": reviewKey])["comments"] as? [[String: Any]] ?? []
    }

    /// The answers that the sheet keeps, by thread.
    func keptReplies() async -> [String: String] {
        guard let link = project.reviewLink(),
              let kept = try? await link.comments.sheet(scope: ReviewScope(conversation: link.conversation, document: reviewKey)) else { return [:] }
        return Dictionary((kept.replies ?? []).map { ($0.threadId, $0.text) }, uniquingKeysWith: { a, _ in a })
    }

    // MARK: - Native: messages, storage, tool rows, refusals

    func batchMessage(_ received: CheckConversation) async -> (check: Verification.Check, id: String) {
        // The page stores comparisons as it resolved them, with full ids.
        let resolved = await request("projectCompare", ["compare": ProjectCompare.range("main", "feature").json])["resolved"] as? [String: Any]
        let base = (resolved?["base"] as? [String: Any])?["id"] as? String ?? "", head = (resolved?["head"] as? [String: Any])?["id"] as? String ?? ""
        var annotations: [[String: Any]] = []
        for item in CodeReviewSample.items(base: base, head: head) { annotations.append(["text": item.text, "code": await anchor(item)]) }
        let (id, reply) = await send(annotations, overall: CodeReviewSample.overall)
        let message = received.messages.last { $0.request == id }?.text ?? ""
        let expected = CodeReviewSample.expected(root: fixture.root, base: base, head: head)
        let fences = message.split(separator: "\n").filter { $0.hasPrefix("```") && $0.count > 3 }.map { String($0.dropFirst(3)) }
        let (short, tip) = (String(base.prefix(7)), String(head.prefix(7)))
        let words = ["as it is now", "new side of Uncommitted", "old side of Uncommitted", "new side of \(short)...\(tip) from the merge base",
                     "old side of \(short)..\(tip)"].filter { message.contains($0) }
        let rows = await sheet().filter { $0["threadId"] as? String == id }
        let stored = rows.compactMap { $0["code"] as? [String: Any] }
        // README.md line 1 has no line before it and an empty line and a sentence after it.
        let contexts = stored.first.map { ($0["before"] as? String ?? "?", $0["after"] as? String ?? "?") }
        let native = contexts.map { $0.0.isEmpty && $0.1 == "\nThe check opens [the guide](docs/guide.md)." } ?? false
        _ = project.receivePromptState(request: id, thread: id, state: "answered", detail: CodeReviewSample.reply)
        let replied = await wait(seconds: 5) { await self.keptReplies()[id] == CodeReviewSample.reply }
        return (.init(name: "code-comments-batch-message",
            pass: reply["accepted"] as? Bool == true && message == expected && fences == ["md", "ts", "ts", "ts", "ts"] && words.count == 5
                && rows.count == 6 && stored.count == 5 && native && replied,
            detail: "accepted \(reply); exact \(message == expected); bytes \(message.utf8.count); fences \(fences); words \(words); rows \(rows.count); context from native \(native) \(String(describing: contexts)); reply kept \(replied)"
                + (message == expected ? "" : "; message:\n\(message)")), id)
    }

    /// Parity rows 7, 9, 21 and 22: a question on part of a line goes now over the single-prompt
    /// route with the selection between marks; its row keeps the lines; the answer is kept; a
    /// follow-up refers to the delivered question and does not repeat the lines.
    func questionRoute(_ received: CheckConversation) async -> (check: Verification.Check, thread: String) {
        let (id, reply) = await ask(CodeReviewSample.askText, named: ["code": await askAnchor()])
        let message = received.messages.last { $0.request == id }
        let expected = CodeReviewSample.expectedAsk(root: fixture.root)
        let row = await sheet().first { $0["commentId"] as? String == "\(id):0" }
        let rowCode = row?["code"] as? [String: Any]
        _ = project.receivePromptState(request: id, thread: id, state: "answered", detail: CodeReviewSample.askReply)
        let answered = await wait(seconds: 5) { await self.keptReplies()[id] == CodeReviewSample.askReply }
        let (second, followReply) = await ask(CodeReviewSample.followUpText, thread: id)
        let follow = received.messages.last { $0.request == second }
        _ = project.receivePromptState(request: second, thread: id, state: "answered", detail: "Yes, step58 too.")
        let latest = await wait(seconds: 5) { await self.keptReplies()[id] == "Yes, step58 too." }
        let rows = await sheet().filter { $0["threadId"] as? String == id }
        let pass = reply["accepted"] as? Bool == true && message?.text == expected && message?.follows == nil
            && row?["kind"] as? String == "question" && rowCode?["part"] as? [Int] == CodeReviewSample.askPart && row?["quote"] as? String == "value * 7"
            && answered && followReply["accepted"] as? Bool == true && follow?.text == CodeReviewSample.expectedFollowUp && follow?.follows == id
            && latest && rows.count == 1
        return (.init(name: "code-question-sends-now-and-follows-up", pass: pass,
            detail: "accepted \(reply); exact \(message?.text == expected) (\(message?.text.utf8.count ?? 0) bytes); row \(row?["kind"] ?? "none") part \(rowCode?["part"] ?? "none"); answer kept \(answered); follow-up \(followReply) exact \(follow?.text == CodeReviewSample.expectedFollowUp) (\(follow?.text.utf8.count ?? 0) bytes) follows first \(follow?.follows == id); latest answer kept \(latest); rows in thread \(rows.count)"
                + (message?.text == expected ? "" : "; message:\n\(message?.text ?? "none")")), id)
    }

    /// Parity row 3: Ask about this file and Ask about these changes name the file in words.
    func aboutQuestions(_ received: CheckConversation) async -> Verification.Check {
        let changes = await ask("What changed here?", named: ["about": ["subject": "compare", "compare": ProjectCompare.uncommitted.json,
                                                                      "path": CodeReviewSample.controller]])
        let file = await ask("What is this file for?", named: ["about": ["subject": "file", "path": "README.md"]])
        let root = fixture.root
        let expected = [changes.id: "Comment on code in \(root): the changes to src/core/controller.ts in Uncommitted.\n\nComment:\nWhat changed here?",
                        file.id: "Comment on code in \(root): README.md, as it is now.\n\nComment:\nWhat is this file for?"]
        let sent = expected.keys.map { id in received.messages.last { $0.request == id }?.text }
        let rows = await sheet().filter { [changes.id, file.id].contains($0["threadId"] as? String) && $0["about"] != nil }
        let pass = changes.reply["accepted"] as? Bool == true && file.reply["accepted"] as? Bool == true
            && expected.allSatisfy { id, text in received.messages.last { $0.request == id }?.text == text } && rows.count == 2
        return .init(name: "code-question-about-file-and-changes", pass: pass, detail: "replies \(changes.reply) \(file.reply); messages \(sent); rows \(rows.count)")
    }

    /// Scope addition 3: a comment across removed and added rows names both ranges and quotes the
    /// signed rows that native read from both sides.
    func bothBatch(_ received: CheckConversation) async -> Verification.Check {
        let code = await bothAnchor()
        let (id, reply) = await send([["text": CodeReviewSample.bothText, "code": code]])
        let message = received.messages.last { $0.request == id }?.text ?? ""
        let expected = CodeReviewSample.expectedBoth(root: fixture.root)
        var wrong = code
        wrong["quote"] = [" " + CodeReviewSample.line9, "-" + CodeReviewSample.oldLine10, "+  step7(value: number): number { return value / 7; }"]
            .joined(separator: "\n")
        let refused = await send([["text": CodeReviewSample.bothText, "code": wrong]]).reply
        let stored = await sheet().first { $0["threadId"] as? String == id && $0["code"] != nil }?["code"] as? [String: Any]
        let pass = reply["accepted"] as? Bool == true && message == expected && stored?["oldLines"] as? [Int] == [9, 10]
            && refused["accepted"] as? Bool == false && refused["fresh"] as? Bool == true
            && refused["detail"] as? String == "Comment 1 is on lines that changed. Review it before sending."
        return .init(name: "code-comment-both-sides-batch", pass: pass,
            detail: "accepted \(reply); exact \(message == expected) (\(message.utf8.count) bytes); stored old lines \(stored?["oldLines"] ?? "none"); changed rows refused \(refused)"
                + (message == expected ? "" : "; message:\n\(message)"))
    }

    /// Parity row 30: a question over 32 KiB and a quote over 8 KiB are refused fresh with the limit in words.
    func limits(_ received: CheckConversation) async -> Verification.Check {
        let before = received.messages.count
        let long = await ask(String(repeating: "x", count: 33_000), named: ["code": await askAnchor()])
        var wide = await anchor(.init(subject: .file, compare: nil, path: "README.md", side: .file, lines: [1, 1], quote: "", text: ""))
        wide["quote"] = String(repeating: "y", count: 8193)
        let wideQuestion = await ask("Why?", named: ["code": wide])
        let wideBatch = await send([["text": "Why?", "code": wide]])
        func refused(_ reply: [String: Any], _ detail: String) -> Bool {
            reply["accepted"] as? Bool == false && reply["fresh"] as? Bool == true && reply["detail"] as? String == detail
        }
        let pass = refused(long.reply, CollaborationClient.questionLimit) && refused(wideQuestion.reply, CollaborationClient.quoteLimit)
            && refused(wideBatch.reply, "Comment 1: " + CollaborationClient.quoteLimit) && received.messages.count == before
        return .init(name: "code-comment-limits", pass: pass,
                     detail: "question \(long.reply); quote in a question \(wideQuestion.reply); quote in a batch \(wideBatch.reply); nothing sent \(received.messages.count == before)")
    }

    /// Parity rows 18 and 25: the private copy keeps unsent comments, set-aside comments and the
    /// overall comment per folder and conversation; another conversation does not see it.
    func recoveryCopy(link: @escaping () -> ProjectReviewLink?) async -> Verification.Check {
        let code = await bothAnchor()
        let draft: [String: Any] = ["comments": [["text": "Kept", "code": code]], "overall": "Overall kept",
                                    "parked": [["text": "Set aside", "index": 0, "comment": ["text": "Set aside", "code": code]]]]
        let start = await request("query", ["kind": "reviewDraft", "documentKey": reviewKey])["version"] as? Int ?? -1
        let stored = await request("command", ["name": "setReviewDraft", "args": ["documentKey": reviewKey, "expectedVersion": start, "draft": draft]])
        let read = await request("query", ["kind": "reviewDraft", "documentKey": reviewKey])
        let same = (read["draft"] as? NSDictionary) == (draft as NSDictionary)
        let comments = link()?.comments
        project.reviewLink = { comments.map { ProjectReviewLink(conversation: "check:another-conversation", comments: $0,
            submit: { _, _, _, _, _ in .refused("") }, ask: { _, _, _, _ in .refused("") }, isFresh: { _ in true }) } }
        let other = await request("query", ["kind": "reviewDraft", "documentKey": reviewKey])
        project.reviewLink = link
        let version = read["version"] as? Int ?? -1
        let cleared = await request("command", ["name": "setReviewDraft", "args": ["documentKey": reviewKey, "expectedVersion": version]])
        let pass = stored["status"] as? String == "stored" && same && other["draft"] == nil && other["available"] as? Bool == true
            && cleared["status"] as? String == "stored"
        return .init(name: "code-comment-recovery-copy", pass: pass,
                     detail: "stored \(stored); read back the same \(same); another conversation \(other); cleared \(cleared)")
    }

    func toolRows(workspace: EditorWorkspace, batch: String, question: String) async -> Verification.Check {
        workspace.projectView = project.view
        let command = LiveCommand(requestId: UUID().uuidString, workspace: workspace.id.uuidString, document: workspace.liveDocumentID.uuidString,
                                  op: "comments", commentState: "open", offset: 0)
        let result = await workspace.handleLive(command)
        let encoded = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(result))) as? [String: Any] ?? [:]
        let rows = encoded["comments"] as? [[String: Any]] ?? []
        let places = rows.filter { $0["threadId"] as? String == batch }.compactMap { $0["code"] as? [String: Any] }
        let second = places.dropFirst().first
        let asked = rows.first { $0["commentId"] as? String == "\(question):0" }?["code"] as? [String: Any]
        let both = rows.compactMap { $0["code"] as? [String: Any] }.first { $0["side"] as? String == "both" && $0["oldLines"] != nil }
        let about = rows.compactMap { $0["code"] as? [String: Any] }.first { $0["lines"] == nil }
        let pass = result.status == "comments" && places.count == 5
            && second?["path"] as? String == "src/core/controller.ts" && second?["side"] as? String == "new"
            && second?["lines"] as? [Int] == [10, 10] && second?["comparison"] as? String == "Uncommitted"
            && places.first?["comparison"] as? String == "as it is now" && places.first?["side"] as? String == "file"
            && asked?["lines"] as? [Int] == [10, 10] && both?["oldLines"] as? [Int] == [9, 10] && about != nil
        return .init(name: "code-comments-tool-rows", pass: pass,
                     detail: "status \(result.status) \(result.message ?? ""); rows \(rows.count); batch places \(places); question \(String(describing: asked)); both \(String(describing: both)); file \(String(describing: about))")
    }

    /// An edit after the page read a side refuses the batch fresh with the sentence; so does a
    /// quote that the side does not hold.
    func digestRefusal(_ received: CheckConversation) async -> Verification.Check {
        let sentence = "Comment 1 is on lines that changed. Review it before sending."
        let item = CodeReviewSample.Item(subject: .file, compare: nil, path: "src/new.ts", side: .file, lines: [1, 1],
                                         quote: "export const fresh = 1;", text: "Name this constant.")
        let before = await anchor(item)
        let wrongQuote = await send([["text": item.text, "code": await anchor(item, quote: "export const fresh = 9;")]])
        try? ProjectFixture.write(fixture.root, item.path, "export const fresh = 2;\n")
        let changed = await send([["text": item.text, "code": before]])
        let question = await ask("Why?", named: ["code": before])
        let sentBefore = received.messages.count
        try? ProjectFixture.write(fixture.root, item.path, "export const fresh = 1;\n")
        func refused(_ reply: [String: Any], _ detail: String = sentence) -> Bool {
            reply["accepted"] as? Bool == false && reply["fresh"] as? Bool == true && reply["detail"] as? String == detail
        }
        return .init(name: "code-comment-digest-refusal",
            pass: refused(wrongQuote.reply) && refused(changed.reply) && refused(question.reply, "The lines changed. Review them before asking.")
                && received.messages.count == sentBefore,
            detail: "quote \(wrongQuote.reply); changed \(changed.reply); question \(question.reply); nothing sent \(received.messages.count == sentBefore)")
    }
}
#endif
