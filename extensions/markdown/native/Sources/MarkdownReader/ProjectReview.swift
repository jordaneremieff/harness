import Foundation
import MarkdownCore
import ReaderFeature

/// The conversation that receives a project's comments, and the review sheets of this reader.
@MainActor
struct ProjectReviewLink {
    let conversation: String
    let comments: ReaderReviewComments
    /// Sends one batch, whose request ID is also its thread ID, to the conversation.
    let submit: @MainActor (_ requestId: String, _ annotations: [CollaborationClient.Annotation], _ overall: String?, _ authoredRevision: Int?,
                 _ root: String) async -> CollaborationClient.PromptSubmission
    /// Sends one question: a first question with its code, or a follow-up in its thread.
    let ask: @MainActor (_ requestId: String, _ threadId: String, _ text: String, _ question: CollaborationClient.CodeQuestion?)
        async -> CollaborationClient.PromptSubmission
    /// True while the conversation knows nothing of the request, so that a refusal sent nothing.
    let isFresh: @MainActor (String) -> Bool
}

/// The review loop of the project page: one sheet per conversation and project root, the private
/// batch draft, and sending a batch of comments on code. The page names the review by its
/// `reviewKey`; native reads every quoted line itself before it sends.
extension ProjectSurface {
    static let noConversation = "No Pi conversation is connected. Open this folder from Pi to send comments."

    /// `project:` and the canonical root of the open project.
    var reviewKey: String? { repository.map { ReaderBridgeCodec.projectReviewPrefix + $0.root } }

    func reviewScope(_ fields: [String: Any]) throws -> (link: ProjectReviewLink, scope: ReviewScope)? {
        guard let key = fields["documentKey"] as? String, key == reviewKey else { throw ReviewStoreError.stale }
        guard let link = reviewLink() else { return nil }
        return (link, ReviewScope(conversation: link.conversation, document: key))
    }

    func reviewSheet(_ fields: [String: Any]) async throws -> [String: Any] {
        guard case let (link, scope)? = try reviewScope(fields) else { return ["available": false, "comments": [], "revision": 0] }
        let sheet = try await link.comments.sheet(scope: scope)
        guard reviewKey == scope.document else { throw ReviewStoreError.stale }
        return ["available": true, "revision": sheet.revision, "comments": try JSONSerialization.jsonObject(with: JSONEncoder().encode(sheet.comments))]
    }

    /// A page that receives the project again shows the kept reply of each sent batch, as an
    /// answered prompt state of that batch.
    func replayReplies() async {
        guard let key = reviewKey, let link = reviewLink(),
              let sheet = try? await link.comments.sheet(scope: ReviewScope(conversation: link.conversation, document: key)) else { return }
        for reply in sheet.replies ?? [] {
            guard reviewKey == key else { return }
            _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "promptState", "documentKey": key,
                                      "requestId": reply.threadId, "threadId": reply.threadId, "state": "answered", "detail": reply.text])
        }
    }

    func reviewDraft(_ fields: [String: Any]) async throws -> [String: Any] {
        guard case let (link, scope)? = try reviewScope(fields) else { return ["available": false, "version": 0] }
        return try await ReviewScopeAccess.draftPage(scope: scope, directory: link.comments.store.directory)
    }

    func setReviewDraft(_ fields: [String: Any]) async -> [String: Any] {
        guard case let (link, scope)?? = try? reviewScope(fields) else {
            return ["status": "error", "message": "This private review draft has no bound project and conversation."]
        }
        return await ReviewScopeAccess.draftSet(fields, scope: scope, directory: link.comments.store.directory)
    }

    func setReviewComment(_ fields: [String: Any]) async -> [String: Any] {
        guard case let (link, scope)?? = try? reviewScope(fields) else {
            return ["status": "stale", "message": "This review no longer belongs to the shown project."]
        }
        return await ReviewScopeAccess.setComment(fields, scope: scope, comments: link.comments)
    }

    /// Reads each comment's sides now. A side whose digest changed, or lines that no longer read
    /// as the page quoted them, refuse the whole batch. Each comment keeps the page's anchor, which
    /// identifies the request, beside the reader's own reading.
    nonisolated static func reread(_ items: [(text: String, code: CodeAnchor)], in repository: ProjectRepository,
                                   changed: (Int) -> String = { "Comment \($0) is on lines that changed. Review it before sending." })
        -> Result<[(text: String, code: CollaborationClient.CodeLines)], ProjectReviewRefusal> {
        var checked: [(text: String, code: CollaborationClient.CodeLines)] = []
        for (index, item) in items.enumerated() {
            guard let reading = (try? repository.reading(of: item.code)) ?? nil else {
                return .failure(ProjectReviewRefusal(detail: changed(index + 1)))
            }
            checked.append((item.text, CollaborationClient.CodeLines(anchor: item.code, reading: reading)))
        }
        return .success(checked)
    }

    /// The anchor that the sheet keeps: the page's lines with the context the reader read.
    nonisolated static func kept(_ lines: CollaborationClient.CodeLines) -> CodeAnchor {
        var code = lines.anchor
        code.before = lines.reading.before; code.after = lines.reading.after
        return code
    }

    /// The page's anchor of a retried request. The request repeats its first message, so it needs
    /// no reading of its own.
    nonisolated static func unread(_ code: CodeAnchor) -> CollaborationClient.CodeLines {
        .init(anchor: code, reading: .init(lines: code.quote, before: code.before, after: code.after))
    }

    private func refusal(_ detail: String, fresh: Bool = true) -> [String: Any] { ["accepted": false, "fresh": fresh, "detail": detail] }

    func sendReview(_ message: [String: Any]) async -> [String: Any] {
        guard let request = message["requestId"] as? String, let uuid = UUID(uuidString: request),
              let thread = message["threadId"] as? String, let repository else { return refusal("The comments are invalid.") }
        let scoped: (link: ProjectReviewLink, scope: ReviewScope)?
        do { scoped = try reviewScope(message) } catch {
            return refusal("The shown project changed. Review your comments before another send.")
        }
        guard case let (link, scope)? = scoped else { return refusal(Self.noConversation) }
        let fresh = link.isFresh(request)
        let reviewRequest = ReaderReviewComments.Request(document: reviewDocument, id: uuid)
        let submission: CollaborationClient.PromptSubmission
        if let records = message["annotations"] as? [[String: Any]] {
            var items: [(text: String, code: CodeAnchor)] = []
            for (index, record) in records.enumerated() {
                guard let text = record["text"] as? String, let code = CodeAnchor(json: record["code"]) else {
                    return refusal("The comments are invalid.", fresh: fresh)
                }
                guard code.fits else { return refusal("Comment \(index + 1): " + CollaborationClient.quoteLimit, fresh: fresh) }
                items.append((text, code))
            }
            let overall = message["overall"] as? String, revision = message["authoredRevision"] as? Int
            // A retry repeats the inputs and message of its first send; only a new request reads the sides.
            var lines: [(text: String, code: CollaborationClient.CodeLines)] = items.map { ($0.text, Self.unread($0.code)) }
            if fresh {
                switch await Task.detached(operation: { [items] in Self.reread(items, in: repository) }).value {
                case .failure(let refusal): return self.refusal(refusal.detail)
                case .success(let checked): lines = checked
                }
                guard reviewKey == scope.document else { return refusal("The shown project changed. Review your comments before another send.") }
                link.comments.prepare(reviewRequest, scope: scope, comments: ReaderReviewComments.codeComments(
                    requestId: request, overall: overall, authoredRevision: revision, annotations: lines.map { ($0.text, Self.kept($0.code)) }))
            }
            reviewRequests[request] = (scope, link.comments)
            let annotations = lines.map { CollaborationClient.Annotation(text: $0.text, quote: $0.code.anchor.quote, code: $0.code) }
            submission = await link.submit(request, annotations, overall, revision, repository.root)
        } else {
            guard let text = message["text"] as? String else { return refusal("The question is invalid.") }
            var question: CollaborationClient.CodeQuestion?
            let code = message["code"].flatMap { CodeAnchor(json: $0) }, about = message["about"].flatMap { CodeAbout(json: $0) }
            if request == thread, !fresh {
                // A retry names the same lines or file as its first send, which it repeats.
                question = CollaborationClient.CodeQuestion(anchor: code, about: about, context: "")
            } else if request == thread {
                guard (code == nil) != (about == nil) else { return refusal("A question names its lines or its file.") }
                var lines: CollaborationClient.CodeLines?
                if let code {
                    guard code.fits else { return refusal(CollaborationClient.quoteLimit) }
                    switch await Task.detached(operation: { Self.reread([(text, code)], in: repository, changed: { _ in
                        "The lines changed. Review them before asking." }) }).value {
                    case .failure(let refusal): return self.refusal(refusal.detail)
                    case .success(let checked): lines = checked.first?.code
                    }
                }
                guard reviewKey == scope.document,
                      let context = CollaborationClient.codeQuestionContext(root: repository.root, lines: lines, about: about) else {
                    return refusal("The shown project changed. Review your question before another send.")
                }
                question = CollaborationClient.CodeQuestion(anchor: code, about: about, context: context)
                link.comments.prepare(reviewRequest, scope: scope, comments: ReaderReviewComments.codeQuestion(
                    requestId: request, text: text, code: lines.map(Self.kept), about: about))
            }
            reviewRequests[request] = (scope, link.comments)
            submission = await link.ask(request, thread, text, question)
        }
        switch submission {
        case .submitted:
            await retainReview(reviewRequest, comments: link.comments)
            return ["accepted": true]
        case .unknown(let retryable):
            return ["accepted": false, "uncertain": true, "retryable": retryable]
        case .refused(let detail):
            let fresh = link.isFresh(request)
            if fresh {
                link.comments.refused(reviewRequest)
                reviewRequests[request] = nil
            }
            return refusal(detail, fresh: fresh)
        }
    }

    func retainReview(_ request: ReaderReviewComments.Request, comments: ReaderReviewComments) async {
        do {
            try await comments.confirmed(request)
            signalReviewChange()
        } catch {
            _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "notice", "tone": "warn", "actions": [],
                "text": "The conversation received your comments, but the reader could not save their review state."])
        }
    }

    /// A prompt state of a batch that this page sent: the sheet keeps the batch once it reached the
    /// conversation and the agent's reply once it arrives. False for another page's request.
    @discardableResult
    func receivePromptState(request: String, thread: String, state: String, detail: String?) -> Bool {
        guard case let (scope, comments)? = reviewRequests[request], let uuid = UUID(uuidString: request) else { return false }
        let reviewRequest = ReaderReviewComments.Request(document: reviewDocument, id: uuid)
        if ["sent", "admitted", "working", "answered", "unanswered"].contains(state) {
            Task { [weak self] in
                await self?.retainReview(reviewRequest, comments: comments)
                guard state == "answered", let detail, !detail.isEmpty, let thread = UUID(uuidString: thread) else { return }
                do {
                    try await comments.reply(scope: scope, threadId: thread.uuidString.lowercased(), text: detail)
                    self?.signalReviewChange()
                } catch {}
            }
        } else if state == "failed" { comments.refused(reviewRequest) }
        var message: [String: Any] = ["v": ReaderBridgeCodec.envelopeVersion, "type": "promptState", "documentKey": scope.document,
                                      "requestId": request, "threadId": thread, "state": state]
        if let detail { message["detail"] = detail }
        Task { [weak self] in _ = try? await self?.page.send(message) }
        return true
    }

    /// Another writer changed a review sheet; the page reads its own again when it is this one.
    func reviewSheetChanged(identity: String) {
        guard let key = reviewKey, let link = reviewLink(),
              link.comments.identity(ReviewScope(conversation: link.conversation, document: key)) == identity else { return }
        signalReviewChange()
    }

    func signalReviewChange() {
        guard delivered else { return }
        Task { [weak self] in _ = try? await self?.page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "reviewChanged"]) }
    }
}

struct ProjectReviewRefusal: Error {
    let detail: String
}
