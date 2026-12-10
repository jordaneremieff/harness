#if READER_CHECKS
import AppKit
import Foundation
import MarkdownCore
import ReaderFeature

extension CheckRunner {
    /// Opens a folder's uncommitted changes as a live project window does, with the launch's own
    /// connection to its Pi conversation, in an offscreen panel. Through real mouse, menu and key
    /// events it asks about lines of a file and waits for the answer, then adds two comments on
    /// other lines, writes an overall comment and sends the batch, and waits for that answer.
    ///
    /// The bridge's received bytes are not visible in this process. The report gives the bytes of
    /// each message that the reader composes again, with the same functions and its own reading
    /// of the lines, from what the page sent.
    func codeAskCheck(_ check: CodeAskCheck) async -> Int32 {
        var report: [String: Any] = ["root": check.root, "file": check.file, "lines": "\(check.lines.lowerBound)-\(check.lines.upperBound)"]
        func finish(_ pass: Bool, _ detail: String) -> Int32 {
            report["pass"] = pass
            report["detail"] = detail
            CheckRunner.emit(report, to: check.output)
            return pass ? 0 : 1
        }
        guard let live else { return finish(false, "The launch's live connection was not available; nothing was sent.") }
        guard let root = ProjectRepository.canonical(check.root) else { return finish(false, "\(check.root) is not a folder.") }
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("markdown-reader-code-ask-check-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: scratch) }
        let workspace = EditorWorkspace(directory: scratch.appendingPathComponent("Drafts"), store: nil)
        workspace.startCollaboration(live, requiresRenderedStart: true)
        defer { workspace.collaboration?.stop() }
        let session: ProjectCheckSession
        do {
            session = try await ProjectCheckSession.open(fixture: ProjectFixture(root: root), state: scratch.appendingPathComponent("state"),
                                                         windows: windows, workspace: workspace)
        } catch { return finish(false, "The project did not open: \(error)") }
        defer { session.close() }
        let result = await session.codeRoundTrip(check, workspace: workspace)
        report.merge(result.report) { _, new in new }
        return finish(result.pass, result.detail)
    }
}

extension ProjectCheckSession {
    func codeRoundTrip(_ check: CodeAskCheck, workspace: EditorWorkspace) async -> (pass: Bool, detail: String, report: [String: Any]) {
        var report: [String: Any] = [:]
        func finish(_ pass: Bool, _ detail: String) -> (pass: Bool, detail: String, report: [String: Any]) { (pass, detail, report) }
        await showChanges(check.file)
        let connected = await wait(seconds: 15) { workspace.collaboration?.connectionStatus.hasPrefix("Connected") == true }
        report["connection"] = workspace.collaboration?.connectionStatus ?? "none"
        guard connected else { return finish(false, "The live connection did not connect.") }
        guard let repository = project.repository else { return finish(false, "The project has no repository.") }
        func length(_ row: String) async -> Int {
            (await js("return document.querySelector(r)?.querySelector('span.tx')?.textContent.length ?? -1;", ["r": row]) as? NSNumber)?.intValue ?? -1
        }
        func lines(_ side: String, _ first: Int, _ last: Int) async -> String {
            _ = await selectText(from: (Self.row(side, first), 0), to: (Self.row(side, last), await length(Self.row(side, last))))
            return await text("return getSelection().toString();")
        }
        let first = check.lines.lowerBound, last = check.lines.upperBound
        guard await length(Self.row("new", first)) >= 0, await length(Self.row("new", last)) >= 0 else {
            return finish(false, "New lines \(first)–\(last) of \(check.file) are not shown in Uncommitted.")
        }

        // 1. Ask about the lines: drag-select, right-click, Ask about This, type, Command-Return.
        var ask: [String: Any] = [:]
        ask["selected"] = await lines("new", first, last)
        ask["contextMenuPrevented"] = await rightClickSelection()
        ask["menu"] = await menuItems()
        ask["chose"] = await choose("ask")
        ask["typed"] = await typeInCard(check.text)
        await commandReturn()
        let askState = "return (window.projectReview?.asks() ?? []).at(-1)?.messages?.at(-1)?.state ?? '';"
        let askSettled = await wait(seconds: check.seconds) { ["answered", "unanswered", "failed"].contains(await self.text(askState)) }
        ask["state"] = await text(askState)
        ask["card"] = await text("return document.getElementById('askcard')?.textContent ?? '';")
        let asked = await js("return (window.projectReview?.asks() ?? []).at(-1) ?? null;") as? [String: Any]
        if let anchor = CodeAnchor(json: asked?["code"]), let reading = (try? repository.reading(of: anchor)) ?? nil,
           let context = CollaborationClient.codeQuestionContext(root: repository.root, lines: .init(anchor: anchor, reading: reading), about: nil),
           let message = CollaborationClient.codeQuestionMessage(context: context, comment: check.text) {
            ask["messageBytes"] = message.utf8.count
        }
        report["ask"] = ask
        _ = await press("#askcard [data-action=\"dismiss\"]")

        // 2. Two comments on other lines, an overall comment, and Send from the list.
        var batch: [String: Any] = [:]
        let others = await js("""
            return [...document.querySelectorAll('#changes-lines [data-comment-row^="new:"]')].map(e => +e.dataset.commentRow.slice(4))
                .filter(n => n < f || n > l).sort((a, b) => Math.abs(a - l) - Math.abs(b - l)).slice(0, 2);
            """, ["f": first, "l": last]) as? [Int] ?? []
        guard others.count == 2 else { return finish(false, "The diff shows fewer than two other new lines.") }
        var added: [Bool] = []
        for (index, line) in others.enumerated() {
            _ = await lines("new", line, line)
            _ = await rightClickSelection()
            _ = await choose("comment")
            _ = await typeInCard(index == 0 ? check.comment : check.comment + " (2)")
            await commandReturn()
            added.append(await number(Self.pendingCount) == index + 1)
        }
        batch["lines"] = others
        batch["added"] = added
        let overall = "Answer each comment in one sentence."
        await openTray()
        _ = await press("#ask-batch-list .batch-overall-field")
        await type(overall)
        let before = Set((await js("return (window.projectReview?.sent() ?? []).map(r => r.threadId);") as? [String]) ?? [])
        batch["sent"] = await press("#ask-batch-list [data-action=\"send\"]")
        let sentThread = { () async -> String? in
            ((await self.js("return (window.projectReview?.sent() ?? []).map(r => r.threadId);") as? [String]) ?? []).first { !before.contains($0) }
        }
        let delivered = await wait(seconds: 20) { await sentThread() != nil }
        let thread = await sentThread()
        let answered = await wait(seconds: delivered ? check.seconds : 0) {
            guard let thread else { return false }
            return await self.keptReplies()[thread] != nil
        }
        batch["failure"] = await text("return (document.querySelector('#ask-batch-list .send-failure')?.textContent ?? '').trim();")
        if let thread { batch["answer"] = await keptReplies()[thread] ?? "" }
        await closePopovers()
        if answered {
            _ = await press("\(Self.row("new", others[0])) button.code-mark")
            _ = await wait(seconds: 3) { await self.cardState()["open"] as? Bool == true }
            batch["card"] = await text("return document.getElementById('askcard')?.textContent ?? '';")
        }
        if let thread {
            let rows = (await js("return (window.projectReview?.sent() ?? []).filter(r => r.threadId === t);", ["t": thread]) as? [[String: Any]]) ?? []
            var annotations: [CollaborationClient.Annotation] = []
            for row in rows.sorted(by: { ($0["ordinal"] as? Int ?? 0) < ($1["ordinal"] as? Int ?? 0) }) where row["kind"] as? String == "annotation" {
                guard let anchor = CodeAnchor(json: row["code"]), let reading = (try? repository.reading(of: anchor)) ?? nil else { continue }
                annotations.append(.init(text: row["text"] as? String ?? "", quote: nil, code: .init(anchor: anchor, reading: reading)))
            }
            let overallText = rows.first { $0["kind"] as? String == "overall" }?["text"] as? String
            if let message = try? CollaborationClient.codeBatchMessage(annotations, root: repository.root, overall: overallText) {
                batch["messageBytes"] = message.utf8.count
            }
        }
        report["batch"] = batch
        let pass = askSettled && ask["state"] as? String == "answered" && ask["typed"] as? Bool == true
            && added == [true, true] && delivered && answered
        return finish(pass, pass ? "Both requests reached the conversation and their answers show on the cards."
            : "Ask \(ask["state"] ?? "none"); batch delivered \(delivered), answered \(answered).")
    }
}
#endif
