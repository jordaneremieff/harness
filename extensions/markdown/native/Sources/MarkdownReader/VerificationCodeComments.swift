import AppKit
import MarkdownCore
import ReaderFeature
import WebKit

/// The batch of five comments on code that the project check sends and the unit tests compose:
/// a plain file, both sides of an uncommitted change, and both sides of named comparisons.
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
    var messages: [(request: String, text: String)] = []
    var known: Set<String> = []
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
                submit: { request, annotations, overall, revision, root in
                    do {
                        let text = try CollaborationClient.codeBatchMessage(annotations, root: root, overall: overall, authoredRevision: revision)
                        received.messages.append((request, text)); received.known.insert(request)
                        return .submitted
                    } catch let refusal as CollaborationClient.PromptRefusal { return .refused(refusal.detail) }
                    catch { return .refused("The batch could not be composed.") }
                },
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
        checks.append(await toolRows(workspace: workspace))
        checks.append(await digestRefusal(received, images: images))
        checks += await pageChecks(received, link: link, images: images)
        project.reviewLink = { nil }
        workspace.collaboration = nil
        return checks
    }

    private var reviewKey: String { ReaderBridgeCodec.projectReviewPrefix + fixture.root }

    /// Re-delivers the project, so that the page receives `live` again.
    func setLive(_ value: Bool) async {
        project.live = value
        try? await page.reload()
        _ = await wait(seconds: 5) { self.project.delivered }
        _ = try? await page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")
    }

    /// The anchor of a sample item, with the digest and lines that the page receives from Files or
    /// Changes. Its context is deliberately not the file's, which native must replace.
    func anchor(_ item: CodeReviewSample.Item, quote: String? = nil) async -> [String: Any] {
        var digest = ""
        if let compare = item.compare {
            let diff = await request("projectDiff", ["compare": compare.json, "path": item.path, "context": "full"])
            digest = diff[item.side == .old ? "oldDigest" : "newDigest"] as? String ?? ""
        } else {
            digest = await request("projectFile", ["path": item.path])["digest"] as? String ?? ""
        }
        var anchor: [String: Any] = ["subject": item.subject.rawValue, "path": item.path, "side": item.side.rawValue, "digest": digest,
                                     "lines": item.lines, "quote": quote ?? item.quote, "before": "page context", "after": ""]
        if let compare = item.compare { anchor["compare"] = compare.json }
        return anchor
    }

    func send(_ annotations: [[String: Any]], overall: String? = nil) async -> (id: String, reply: [String: Any]) {
        let id = UUID().uuidString.lowercased()
        var fields: [String: Any] = ["documentKey": reviewKey, "requestId": id, "threadId": id, "annotations": annotations]
        if let overall { fields["overall"] = overall }
        return (id, await request("prompt", fields))
    }

    func sheet() async -> [[String: Any]] {
        await request("query", ["kind": "reviewComments", "documentKey": reviewKey])["comments"] as? [[String: Any]] ?? []
    }

    // MARK: - Native: message, storage, tool rows, refusal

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
        let rows = await sheet()
        let stored = rows.compactMap { $0["code"] as? [String: Any] }
        // README.md line 1 has no line before it and an empty line and a sentence after it.
        let contexts = stored.first.map { ($0["before"] as? String ?? "?", $0["after"] as? String ?? "?") }
        let native = contexts.map { $0.0.isEmpty && $0.1 == "\nThe check opens [the guide](docs/guide.md)." } ?? false
        _ = project.receivePromptState(request: id, thread: id, state: "answered", detail: CodeReviewSample.reply)
        let replied = await wait(seconds: 5) {
            guard let link = self.project.reviewLink(),
                  let kept = try? await link.comments.sheet(scope: ReviewScope(conversation: link.conversation, document: self.reviewKey)) else { return false }
            return kept.replies?.contains { $0.threadId == id && $0.text == CodeReviewSample.reply } == true
        }
        return (.init(name: "code-comments-batch-message",
            pass: reply["accepted"] as? Bool == true && message == expected && fences == ["md", "ts", "ts", "ts", "ts"] && words.count == 5
                && rows.count == 6 && stored.count == 5 && native && replied,
            detail: "accepted \(reply); exact \(message == expected); bytes \(message.utf8.count); fences \(fences); words \(words); rows \(rows.count); context from native \(native) \(String(describing: contexts)); reply kept \(replied)"
                + (message == expected ? "" : "; message:\n\(message)")), id)
    }

    func toolRows(workspace: EditorWorkspace) async -> Verification.Check {
        workspace.projectView = project.view
        let command = LiveCommand(requestId: UUID().uuidString, workspace: workspace.id.uuidString, document: workspace.liveDocumentID.uuidString,
                                  op: "comments", commentState: "open", offset: 0)
        let result = await workspace.handleLive(command)
        let encoded = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(result))) as? [String: Any] ?? [:]
        let rows = encoded["comments"] as? [[String: Any]] ?? []
        let places = rows.compactMap { $0["code"] as? [String: Any] }
        let second = places.dropFirst().first
        let pass = result.status == "comments" && places.count == 5 && rows.count == 6
            && second?["path"] as? String == "src/core/controller.ts" && second?["side"] as? String == "new"
            && second?["lines"] as? [Int] == [10, 10] && second?["comparison"] as? String == "Uncommitted"
            && places.first?["comparison"] as? String == "as it is now" && places.first?["side"] as? String == "file"
        return .init(name: "code-comments-tool-rows", pass: pass,
                     detail: "status \(result.status) \(result.message ?? ""); rows \(rows.count); code \(places)")
    }

    /// An edit after the page read a side refuses the batch fresh with the sentence; so does a
    /// quote that the side does not hold. The page then shows the comment as outdated.
    func digestRefusal(_ received: CheckConversation, images: URL?) async -> Verification.Check {
        let sentence = "Comment 1 is on lines that changed. Review it before sending."
        let item = CodeReviewSample.Item(subject: .file, compare: nil, path: "src/new.ts", side: .file, lines: [1, 1],
                                         quote: "export const fresh = 1;", text: "Name this constant.")
        let before = await anchor(item)
        let wrongQuote = await send([["text": item.text, "code": await anchor(item, quote: "export const fresh = 9;")]])
        try? ProjectFixture.write(fixture.root, item.path, "export const fresh = 2;\n")
        let changed = await send([["text": item.text, "code": before]])
        let sentBefore = received.messages.count
        func refused(_ reply: [String: Any]) -> Bool {
            reply["accepted"] as? Bool == false && reply["fresh"] as? Bool == true && reply["detail"] as? String == sentence
        }
        let native = refused(wrongQuote.reply) && refused(changed.reply) && received.messages.count == sentBefore

        // The page: a pending comment on the old digest shows as outdated, and Find this text re-anchors it.
        try? ProjectFixture.write(fixture.root, item.path, "export const fresh = 1;\n")
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: item.path))
        _ = await wait(seconds: 5) { await self.count(Self.line("file", 1)) > 0 }
        let started = await click(Self.line("file", 1))
        let composer = await wait(seconds: 3) { await self.count(".code-composer textarea") == 1 }
        let added = await composeText("Name this constant.")
        // The file gains a line above the comment; reading it again shows the comment as outdated.
        try? ProjectFixture.write(fixture.root, item.path, "// moved\nexport const fresh = 1;\n")
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: "README.md"))
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: item.path))
        let outdated = await wait(seconds: 5) { await self.count(".code-outdated [data-action=\"find\"]") > 0 }
        let outdatedImages = await shots("comment-outdated", images: images)
        _ = await press(".code-outdated [data-action=\"find\"]")
        let findHit = await lastHit()
        let match = await wait(seconds: 3) { await self.count("[data-match-line=\"2\"]") > 0 }
        var outdatedMarkup = ""
        if !match {
            // Diagnosis only: whether a direct button activation lists the matches.
            _ = await js("document.querySelector('.code-outdated [data-action=\"find\"]')?.click(); await new Promise(r => setTimeout(r, 500)); return true;")
            outdatedMarkup = "after a direct activation: " + (await markup(".code-outdated"))
        }
        _ = await press("[data-match-line=\"2\"]")
        let moved = await wait(seconds: 3) {
            await self.text("return JSON.stringify((window.projectReview?.pending() ?? []).filter(p => p.code.path === 'src/new.ts').map(p => p.code.lines));") == "[[2,2]]"
        }
        // The re-anchored comment stays pending and goes with the later batch.
        return .init(name: "code-comment-digest-refusal", pass: native && started && composer && added && outdated && match && moved,
            detail: "native: quote \(wrongQuote.reply), changed \(changed.reply), nothing sent \(received.messages.count == sentBefore); page: composer \(started)/\(composer), added \(added), outdated with Find \(outdated), match at line 2 \(match) (press found \(findHit)), re-anchored \(moved); images \(outdatedImages) \(outdatedMarkup)")
    }

    // MARK: - The page

    /// 820 light and dark, and 420 light when the narrow pane matters.
    func shots(_ name: String, narrow: Bool = false, images: URL?) async -> [String] {
        guard images != nil else { return [] }
        var written: [String] = []
        for dark in [false, true] {
            await appearance(dark: dark)
            written.append(await capture("project-\(name)-820-\(dark ? "dark" : "light")", images: images))
        }
        await appearance(dark: false)
        if narrow {
            await width(420)
            written.append(await capture("project-\(name)-420-light", images: images))
            await width(820)
        }
        return written
    }

    func centre(_ selector: String) async -> NSPoint? {
        let script = """
        const e = [...document.querySelectorAll(s)].find(e => e.getClientRects().length); if (!e) return [];
        e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];
        """
        guard let rect = await js(script, ["s": selector]) as? [Double], rect.count == 2 else { return nil }
        let view = page.webView
        return view.convert(NSPoint(x: rect[0], y: view.isFlipped ? rect[1] : view.bounds.height - rect[1]), to: nil)
    }

    /// A range by drag, as the page takes it: `pointerdown` on a number cell, `pointerover` on the
    /// row of the last line, `pointerup` on the window.
    func drag(from start: String, to row: String) async -> Bool {
        let done = await js("""
            const a = document.querySelector(s), b = document.querySelector(r); if (!a || !b) return false;
            a.scrollIntoView({ block: 'nearest' });
            const init = { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, button: 0, buttons: 1, pointerType: 'mouse' };
            a.dispatchEvent(new PointerEvent('pointerdown', init));
            b.dispatchEvent(new PointerEvent('pointerover', init));
            window.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
            await new Promise(r => setTimeout(r, 150));
            return true;
            """, ["s": start, "r": row]) as? Bool
        return done == true
    }

    /// Opens the tray's list popover, where the items, the reason and Send live.
    func openTray() async {
        if await js("return document.getElementById('code-batch-list')?.matches(':popover-open') ?? false;") as? Bool == true { return }
        _ = await press("#code-batch-open")
    }

    static let line = { (side: String, number: Int) in "[data-comment-side=\"\(side)\"][data-comment-line=\"\(number)\"]" }
    static let row = { (side: String, number: Int) in "[data-comment-row=\"\(side):\(number)\"]" }
    static let pending = "return JSON.stringify((window.projectReview?.pending() ?? []).map(p => [p.text, p.code.side, p.code.lines, p.code.path]));"

    func count(_ selector: String) async -> Int {
        (await js("return document.querySelectorAll(s).length;", ["s": selector]) as? NSNumber)?.intValue ?? -1
    }

    func visible(_ selector: String) async -> Bool {
        await js("const e = document.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight;",
                 ["s": selector]) as? Bool == true
    }

    func composeText(_ text: String) async -> Bool {
        guard await wait(seconds: 3, until: { await self.count(".code-composer textarea") == 1 }) else { return false }
        _ = await js("document.querySelector('.code-composer textarea').focus(); return true;")
        await type(text)
        return await press(".code-composer [data-action=\"add\"]")
    }

    /// Expands every gap of the shown difference with real clicks, as a person does.
    func expandGaps() async {
        for _ in 0..<6 {
            guard let point = await js("const g = document.querySelector('#changes-lines .dl[data-kind=\"gap\"] .gap-b'); if (!g) return []; g.scrollIntoView({ block: 'center' }); const r = g.getBoundingClientRect(); return [r.left + 30, r.top + r.height / 2];") as? [Double],
                  point.count == 2 else { return }
            await clickPoint(x: point[0], y: point[1])
        }
    }

    /// A real click on the first visible match after it scrolls to the middle of its scroller, as
    /// a person brings a control into view before pressing it.
    @discardableResult
    func press(_ selector: String, text: String? = nil) async -> Bool {
        guard let point = await js("""
            const e = [...document.querySelectorAll(s)].find(e => e.getClientRects().length && (!t || e.textContent.includes(t))); if (!e) return [];
            e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
            // CSS zoom on the cards scales their client rectangles apart from hit testing; take the
            // first candidate point that hit testing maps to the element.
            let zoom = 1; for (let n = e; n; n = n.parentElement) zoom *= parseFloat(getComputedStyle(n).zoom) || 1;
            const candidates = [[x, y], [x * zoom, y * zoom], [x / zoom, y / zoom]];
            const on = ([px, py]) => { const h = document.elementFromPoint(px, py); return h === e || e.contains(h); };
            const point = candidates.find(on);
            const hit = document.elementFromPoint(x, y);
            window.__pressHit = point ? 'target' : (hit ? hit.tagName + '#' + hit.id + '.' + [...hit.classList].join('.') : 'nothing') + ' (zoom ' + zoom + ')';
            return point ?? [x, y];
            """, ["s": selector, "t": text ?? ""]) as? [Double], point.count == 2 else { return false }
        await clickPoint(x: point[0], y: point[1])
        return true
    }

    /// What the last press found at its point: `target`, or the element that covered it.
    func lastHit() async -> String { await text("return window.__pressHit ?? '';") }

    /// Whether the floating tray covers part of an element.
    func trayCovers(_ selector: String) async -> Bool {
        await js("""
            const t = document.getElementById('code-batch-tray'), e = document.querySelector(s);
            if (!t || t.hidden || !e) return false;
            const a = t.getBoundingClientRect(), b = e.getBoundingClientRect();
            return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            """, ["s": selector]) as? Bool == true
    }

    /// The comment-related markup around a selector, for a failure's detail.
    func markup(_ selector: String) async -> String {
        let html = await js("const e = document.querySelector(s); return e ? e.outerHTML : 'none';", ["s": selector]) as? String ?? "none"
        return String(html.prefix(600))
    }

    /// The rows that carry the chosen tint, in document order, by side and line.
    static let picked = "return [...document.querySelectorAll('#changes-lines [data-comment-pick]')].map(e => e.dataset.commentRow).join(',');"
    static let pendingCount = "return (window.projectReview?.pending() ?? []).length;"
    static let sentRows = "return JSON.stringify((window.projectReview?.sent() ?? []).map(r => [r.commentId, r.commentState]));"

    func pageChecks(_ received: CheckConversation, link: @escaping () -> ProjectReviewLink?, images: URL?) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        var written: [String] = []
        let controller = "src/core/controller.ts"
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: controller, compare: .uncommitted))
        _ = await wait(seconds: 5) { await self.count(Self.line("new", 10)) > 0 }
        await expandGaps()
        let expanded = await wait(seconds: 5) { await self.count(Self.row("new", 21)) > 0 }

        // A drag over the numbers of lines 16–18 opens the composer in the flow under the last line of the range.
        let opened = await drag(from: Self.line("new", 16), to: Self.row("new", 18))
        _ = await js("document.querySelector(s)?.scrollIntoView({ block: 'start' }); await new Promise(r => setTimeout(r, 100)); return true;",
                     ["s": Self.row("new", 15)])
        let geometry = await js("""
            const inner = document.querySelector('.code-composer'); if (!inner) return null;
            const c = inner.closest('.code-row') ?? inner;
            const r = c.getBoundingClientRect();
            const line = document.querySelector(s); const lr = line?.getBoundingClientRect();
            const rows = [...document.querySelectorAll('#changes-lines [data-comment-row]')].filter(e => !e.contains(c)).filter(e => {
                const x = e.getBoundingClientRect(); return x.bottom > r.top + 0.5 && x.top < r.bottom - 0.5 && x.height > 0; });
            return { end: inner.dataset.anchorEnd, below: lr ? r.top >= lr.bottom - 0.5 : false, overlaps: rows.length,
                     overlapping: rows.map(e => e.dataset.commentRow + ' ' + JSON.stringify(e.getBoundingClientRect()) + ' vs ' + JSON.stringify(r)).join('; '),
                     head: inner.textContent.includes('lines 16–18, new side') };
            """, ["s": Self.line("new", 18)]) as? [String: Any]
        // The lines of the open composer keep the chosen tint after the drag ends.
        let chosen = await text(Self.picked)
        let tinted = chosen == "new:16,new:17,new:18"
        written += await shots("comment-composer", images: images)
        let inFlow = opened && geometry?["end"] as? String == "new:18" && geometry?["below"] as? Bool == true && geometry?["overlaps"] as? Int == 0
            && geometry?["head"] as? Bool == true
        // Nothing covers the composer, also not the tray once the view rests at its end.
        _ = await js("const v = document.getElementById('changes-scroll'); v.scrollTop = v.scrollHeight; await new Promise(r => setTimeout(r, 100)); return true;")
        let covered = await trayCovers(".code-composer")
        _ = await press(".code-composer [data-action=\"cancel\"]")
        let cancelHit = await lastHit()
        let cancelled = await wait(seconds: 2) { await self.count(".code-composer") == 0 }
        let afterCancel = await text(Self.picked)
        checks.append(.init(name: "code-comment-composer-in-flow", pass: inFlow && tinted && !covered && cancelled && afterCancel.isEmpty,
            detail: "dragged over new 16–18 \(opened); composer \(String(describing: geometry)); chosen rows while open [\(chosen)]; tray covers the composer at the end of the view \(covered); Cancel closed it \(cancelled) (press found \(cancelHit)); chosen rows after Cancel [\(afterCancel)]"))

        // A drag over numbers takes a range; Cmd+D takes the lines of a selection inside code rows.
        let pendingAtStart = await number(Self.pendingCount)
        let dragged = await drag(from: Self.line("new", 12), to: Self.row("new", 14))
        let rangeEnd = await text("return document.querySelector('.code-composer')?.dataset.anchorEnd ?? '';")
        let rangeAdded = await composeText("Explain these steps.")
        let afterRange = await text(Self.pending)
        var rowMarkup = ""
        if !dragged { rowMarkup = "; row 14 " + (await markup(Self.row("new", 14))) }
        checks.append(.init(name: "code-comment-range-from-gutter-drag",
            pass: dragged && rangeEnd == "new:14" && rangeAdded && afterRange.contains("[\"Explain these steps.\",\"new\",[12,14],\"\(controller)\"]"),
            detail: "gaps expanded \(expanded); dragged \(dragged); composer under \(rangeEnd); pending \(afterRange)" + rowMarkup))

        let selected = await js("""
            function texts(row) {
                if (!row) return [];
                const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, { acceptNode: n =>
                    n.parentElement.closest('[data-comment-line], .sg, .no, button') || !n.textContent.trim() ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT });
                const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode); return nodes;
            }
            const a = texts(document.querySelector(r1)), b = texts(document.querySelector(r2));
            if (!a.length || !b.length) return false;
            document.querySelector(r1).scrollIntoView({ block: 'center' });
            const range = document.createRange(); range.setStart(a[0], 2); const last = b[b.length - 1]; range.setEnd(last, Math.min(6, last.length));
            const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); return true;
            """, ["r1": Self.row("new", 20), "r2": Self.row("new", 21)]) as? Bool == true
        await key(2, "d", flags: .command)
        let selectionEnd = await text("return document.querySelector('.code-composer')?.dataset.anchorEnd ?? '';")
        let selectionAdded = await composeText("Same for these.")
        let afterSelection = await text(Self.pending)
        checks.append(.init(name: "code-comment-cmd-d-selection",
            pass: selected && selectionEnd == "new:21" && selectionAdded && afterSelection.contains("[\"Same for these.\",\"new\",[20,21],\"\(controller)\"]"),
            detail: "selection made \(selected); composer under \(selectionEnd); pending \(afterSelection)"))

        // Pending and open sent comments count per file in the list and the tree; the tray lists the pending ones.
        let pendingNow = await number(Self.pendingCount)
        let sentOpen = await text("return JSON.stringify((window.projectReview?.sent() ?? []).filter(r => r.commentState === 'open').map(r => r.code.path));")
        let listCount = await text("return [...document.querySelectorAll('#changes-list .file-row[data-comment-count]')].map(e => (e.querySelector('.name')?.textContent ?? '') + '=' + e.dataset.commentCount).join(',');")
        await openTray()
        let trayItems = await count("[data-tray-index]")
        written += await shots("comment-two-pending-tray", images: images)
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: "README.md"))
        _ = await wait(seconds: 5) { await self.count(Self.line("file", 3)) > 0 }
        _ = await click(Self.line("file", 3))
        let fileAdded = await composeText("Link the guide from the first line.")
        written += await shots("comment-plain-file", images: images)
        let treeCount = await text("return [...document.querySelectorAll('#tree .tree-row[data-comment-count]')].map(e => (e.querySelector('.name')?.textContent ?? '') + '=' + e.dataset.commentCount).join(',');")
        await openTray()
        let trayOpened = await press("[data-tray-index]", text: "controller.ts")
        let navigated = await wait(seconds: 5) {
            let range = await self.visible(Self.line("new", 14)), selection = await self.visible(Self.line("new", 21))
            return await self.text(Self.viewName) == "changes" && (range || selection)
        }
        // controller.ts: two sent open comments (both sides of line 10) and the two pending ones.
        checks.append(.init(name: "code-comments-counts-and-tray",
            pass: listCount.contains("controller.ts=4") && trayItems == pendingNow && pendingNow >= 3 && fileAdded
                && treeCount.contains("README.md=2") && trayOpened && navigated,
            detail: "pending \(pendingAtStart) → \(pendingNow); sent open \(sentOpen); list counts [\(listCount)]; tray items \(trayItems); file comment \(fileAdded); tree counts [\(treeCount)]; tray item opened \(trayOpened) → line shown \(navigated)"))

        // Send from the tray; the reply shows on the sent cards.
        let before = received.messages.count
        await openTray()
        let sendReason = await text("return (document.querySelector('#code-batch-list .send-reason')?.textContent ?? '').trim();")
        let sent = await press("[data-action=\"send\"]")
        let delivered = await wait(seconds: 5) { received.messages.count == before + 1 }
        if let request = received.messages.last?.request, delivered {
            _ = project.receivePromptState(request: request, thread: request, state: "answered", detail: "Done for all of them.")
        }
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: controller, compare: .uncommitted))
        let cards = await wait(seconds: 5) {
            await self.text("return [...document.querySelectorAll('.code-card[data-comment-id] .reply')].map(e => e.textContent).join('|');")
                .contains("Done for all of them.")
        }
        written += await shots("comment-sent-reply", narrow: true, images: images)
        let failure = await text("return (document.querySelector('#code-batch-list .send-failure')?.textContent ?? '').trim();")
        checks.append(.init(name: "code-comments-sent-show-reply", pass: sent && delivered && cards,
            detail: "reason before send [\(sendReason)]; send \(sent); delivered \(delivered) (\(received.messages.last?.text.utf8.count ?? 0) bytes); failure [\(failure)]; reply on cards \(cards); sent \(await text(Self.sentRows))"))

        // Without a conversation a comment can still be written; Send is disabled with the sentence.
        project.reviewLink = { nil }
        await setLive(false)
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: "README.md"))
        _ = await wait(seconds: 5) { await self.count(Self.line("file", 2)) > 0 }
        _ = await click(Self.line("file", 2))
        let offlineAdded = await composeText("Offline note.")
        await openTray()
        let disabled = await js("const b = document.querySelector('[data-action=\"send\"]'), p = document.getElementById('code-batch-send'); return b && p ? b.disabled && p.disabled : null;") as? Bool
        let reason = await text("return (document.querySelector('#code-batch-list .send-reason')?.textContent ?? '').trim();")
        let kept = await text(Self.pending)
        checks.append(.init(name: "code-comment-without-conversation",
            pass: offlineAdded && disabled == true && reason == ProjectSurface.noConversation && kept.contains("Offline note."),
            detail: "comment added \(offlineAdded); send disabled \(String(describing: disabled)); reason \(reason); pending \(kept)"))
        project.reviewLink = link
        await setLive(true)

        checks.append(await reopen(link: link))
        checks.append(await sameLook())
        checks.append(.init(name: "code-comment-images-written", pass: images == nil || written.allSatisfy { $0.hasSuffix(".png") },
            detail: images == nil ? "no image directory" : written.joined(separator: ", ")))
        return checks
    }

    /// A fresh project surface of the same conversation shows the sent cards with their reply and state.
    func reopen(link: @escaping () -> ProjectReviewLink?) async -> Verification.Check {
        let fresh = ProjectSurface(state: state, platform: CheckRunner.platform(), chrome: "window", stateDirectory: stateDirectory)
        fresh.reviewLink = link
        fresh.live = true
        let panel = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 820, height: 760),
                                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.contentView = fresh
        panel.orderFrontRegardless()
        defer { fresh.close(); panel.close() }
        let shown = await fresh.show(ProjectSubject(root: fixture.root, view: .changes, path: "src/core/controller.ts", compare: .uncommitted))
        let deadline = Date().addingTimeInterval(5)
        var found: [String: Any] = [:]
        while Date() < deadline {
            found = (try? await fresh.page.callJavaScript("""
                const card = [...document.querySelectorAll('.code-card[data-comment-id]')].find(c => (c.querySelector('.reply')?.textContent ?? '').includes(r));
                return card ? { id: card.dataset.commentId, open: !card.hasAttribute('data-closed') } : {};
                """, arguments: ["r": "Restored the addition."], contentWorld: .page)) as? [String: Any] ?? [:]
            if found["id"] != nil { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return .init(name: "code-comments-reopen-shows-replies", pass: shown && found["id"] != nil && found["open"] as? Bool == true,
                     detail: "shown \(shown); card \(found)")
    }

    /// The card, the tray and the state control carry the document page's classes and colours.
    func sameLook() async -> Verification.Check {
        // A pending comment shows the tray; the sent cards stay under their lines.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: "src/core/controller.ts", compare: .uncommitted))
        _ = await wait(seconds: 5) { await self.count(Self.line("new", 10)) > 0 }
        _ = await click(Self.line("new", 11))
        _ = await composeText("Compare the look.")
        let probe = """
            const pick = e => { if (!e) return null; const s = getComputedStyle(e); return { cls: [...e.classList].filter(c => !c.startsWith('code-')).sort().join(' '), bg: s.backgroundColor, fg: s.color, border: s.borderTopColor }; };
            const card = document.querySelector('.code-card[data-comment-id]');
            return { card: pick(card?.matches('.ask-card') ? card : card?.querySelector('.ask-card')), tray: pick(document.getElementById('code-batch-tray')), state: pick(card?.querySelector('.comment-state')) };
            """
        let documentView = container.document.model.page.webView
        var results: [String] = []
        var pass = true
        for dark in [false, true] {
            await appearance(dark: dark)
            let projectLook = await js(probe) as? [String: Any] ?? [:]
            // The same classes built in the document page, under its body, take its rules.
            let documentLook = (try? await documentView.callAsyncJavaScript("""
                const out = {};
                for (const [k, v] of Object.entries(look)) {
                    if (!v) { out[k] = null; continue; }
                    const e = document.createElement(k === 'state' ? 'button' : 'div'); e.className = v.cls; document.body.append(e);
                    const s = getComputedStyle(e); out[k] = { cls: v.cls, bg: s.backgroundColor, fg: s.color, border: s.borderTopColor }; e.remove();
                }
                return out;
                """, arguments: ["look": projectLook], in: nil, contentWorld: .page)) as? [String: Any] ?? [:]
            let same = ["card", "tray", "state"].allSatisfy { key in
                guard let a = projectLook[key] as? [String: String], let b = documentLook[key] as? [String: String], !(a["cls"] ?? "").isEmpty else { return false }
                return a == b
            }
            pass = pass && same
            results.append("\(dark ? "dark" : "light"): project \(projectLook) document \(documentLook)")
        }
        await appearance(dark: false)
        return .init(name: "code-comments-same-look", pass: pass, detail: results.joined(separator: "; "))
    }
}
