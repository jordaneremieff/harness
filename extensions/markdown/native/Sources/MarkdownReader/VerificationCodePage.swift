#if READER_CHECKS
import AppKit
import MarkdownCore
import ReaderFeature
import WebKit

/// The review loop of the project page through real mouse and key events in the offscreen panel:
/// select code, right-click, Ask now or add to the batch, send, read replies, close and reopen.
/// The page has one Ask card (`#askcard`), which opens in its own row under the last line of its
/// anchor; marks in the gutter open it again.
extension ProjectCheckSession {
    // MARK: - Helpers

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

    static let line = { (side: String, number: Int) in "[data-comment-side=\"\(side)\"][data-comment-line=\"\(number)\"]" }
    static let row = { (side: String, number: Int) in "[data-comment-row=\"\(side):\(number)\"]" }
    static let pending = "return JSON.stringify((window.projectReview?.pending() ?? []).map(p => [p.text, p.code.side, p.code.lines, p.code.path]));"
    static let pendingCount = "return (window.projectReview?.pending() ?? []).length;"
    static let parkedCount = "return (window.projectReview?.parked() ?? []).length;"
    /// The rows that carry the chosen tint, in document order, by side and line.
    static let picked = "return [...document.querySelectorAll('#changes-lines [data-comment-pick]')].map(e => e.dataset.commentRow).join(',');"
    static let card = "#askcard"

    func count(_ selector: String) async -> Int {
        (await js("return document.querySelectorAll(s).length;", ["s": selector]) as? NSNumber)?.intValue ?? -1
    }

    func visible(_ selector: String) async -> Bool {
        await js("const e = document.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight;",
                 ["s": selector]) as? Bool == true
    }

    func top(_ selector: String) async -> Double {
        (await js("const e = document.querySelector(s); return e ? e.getBoundingClientRect().top : -99999;", ["s": selector]) as? NSNumber)?.doubleValue ?? -99999
    }

    /// The pending comments, the set-aside ones and the asked threads, as the page's test entry gives them.
    func pendingList() async -> [[String: Any]] {
        await js("return window.projectReview?.pending() ?? [];") as? [[String: Any]] ?? []
    }

    /// A pending comment's anchor by its text.
    func pendingCode(_ text: String) async -> [String: Any]? {
        await pendingList().first { $0["text"] as? String == text }?["code"] as? [String: Any]
    }

    /// The window point of a page point.
    func windowPoint(_ x: Double, _ y: Double) -> NSPoint {
        let view = page.webView
        return view.convert(NSPoint(x: x, y: view.isFlipped ? y : view.bounds.height - y), to: nil)
    }

    func mouse(_ type: NSEvent.EventType, at point: NSPoint, flags: NSEvent.ModifierFlags = []) async {
        let pressed: Float = [.leftMouseDown, .leftMouseDragged, .rightMouseDown].contains(type) ? 1 : 0
        guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: pressed) else { return }
        NSApp.sendEvent(event)
        _ = await js("await new Promise(r => setTimeout(r, 40)); return true;")
    }

    /// The page point of a character offset in the code text of a row: the left edge of the
    /// character there, or the right edge of the one before it for an end.
    func textPoint(_ row: String, offset: Int, end: Bool) async -> NSPoint? {
        let script = """
            const row = document.querySelector(r), tx = row?.querySelector('span.tx'); if (!tx) return [];
            const walker = document.createTreeWalker(tx, NodeFilter.SHOW_TEXT); let left = o, node;
            while ((node = walker.nextNode())) { if (end ? left <= node.length : left < node.length) break; left -= node.length; }
            if (!node) return [];
            const range = document.createRange();
            if (end) { range.setStart(node, Math.max(0, left - 1)); range.setEnd(node, left); }
            else { range.setStart(node, left); range.setEnd(node, Math.min(node.length, left + 1)); }
            const b = range.getBoundingClientRect();
            return [end ? b.right - 0.5 : b.left + 0.5, b.top + b.height / 2];
            """
        guard let point = await js(script, ["r": row, "o": offset, "end": end]) as? [Double], point.count == 2 else { return nil }
        return windowPoint(point[0], point[1])
    }

    /// Selects code text with a real press, drag and release, from an offset in one row to an
    /// offset in another (an end offset), and returns the page's selected text.
    @discardableResult
    func selectText(from start: (row: String, offset: Int), to end: (row: String, offset: Int)) async -> String {
        _ = await js("getSelection().removeAllRanges(); document.querySelector(r)?.scrollIntoView({ block: 'center', inline: 'start' }); await new Promise(r => setTimeout(r, 120)); return true;",
                     ["r": start.row])
        // A press in the strip at the right edge of a scroller lands on its scroll bar: a start
        // that close to the edge moves left first.
        _ = await js("""
            const row = document.querySelector(r), view = row?.closest('.project-scroll'), tx = row?.querySelector('span.tx'); if (!view || !tx) return false;
            const walker = document.createTreeWalker(tx, NodeFilter.SHOW_TEXT); let left = o, node;
            while ((node = walker.nextNode())) { if (left < node.length) break; left -= node.length; }
            if (!node) return false;
            const range = document.createRange(); range.setStart(node, left); range.setEnd(node, Math.min(node.length, left + 1));
            const edge = view.getBoundingClientRect().right - 24, right = range.getBoundingClientRect().right;
            if (right > edge) view.scrollLeft += right - edge + 48;
            await new Promise(r => setTimeout(r, 60)); return true;
            """, ["r": start.row, "o": start.offset])
        guard let a = await textPoint(start.row, offset: start.offset, end: false),
              let b = await textPoint(end.row, offset: end.offset, end: true) else { return "" }
        await mouse(.leftMouseDown, at: a)
        await mouse(.leftMouseDragged, at: NSPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2))
        await mouse(.leftMouseDragged, at: b)
        await mouse(.leftMouseUp, at: b)
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        return await text("return getSelection().toString();")
    }

    /// A real right-click at a page point. A listener of the check, after the page's own, records
    /// whether the page prevented the system menu; it prevents it itself only when the page did
    /// not, so that a failure cannot open a modal menu.
    func rightClick(at point: NSPoint) async -> Bool {
        _ = await js("""
            window.__contextMenu = null;
            if (!window.__contextMenuProbe) {
                window.__contextMenuProbe = true;
                window.addEventListener('contextmenu', e => {
                    window.__contextMenu = { prevented: e.defaultPrevented };
                    if (!e.defaultPrevented) e.preventDefault();
                });
            }
            return true;
            """)
        await mouse(.rightMouseDown, at: point)
        await mouse(.rightMouseUp, at: point)
        _ = await js("await new Promise(r => setTimeout(r, 200)); return true;")
        return await js("return window.__contextMenu?.prevented ?? false;") as? Bool == true
    }

    /// A right-click on selected code text that is in view, as a person right-clicks what he sees.
    /// A long line scrolls sideways while it is selected, so the start of the selection can lie
    /// outside the code view.
    func rightClickSelection() async -> Bool {
        guard let point = await js("""
            const s = getSelection(); if (!s.rangeCount) return [];
            const range = s.getRangeAt(0);
            for (const r of [...range.getClientRects()].filter(r => r.width > 2)) {
                const x = r.left + Math.min(r.width / 2, 20), y = r.top + r.height / 2;
                const hit = document.elementFromPoint(x, y);
                if (hit?.closest('span.tx') && range.intersectsNode(hit)) return [x, y];
            }
            return [];
            """) as? [Double], point.count == 2 else { return false }
        return await rightClick(at: windowPoint(point[0], point[1]))
    }

    /// A right-click on a row's code text without a selection.
    func rightClickRow(_ row: String) async -> Bool {
        _ = await js("getSelection().removeAllRanges(); document.querySelector(r)?.scrollIntoView({ block: 'center', inline: 'start' }); await new Promise(r => setTimeout(r, 150)); return true;", ["r": row])
        guard let point = await textPoint(row, offset: 4, end: false) else { return false }
        return await rightClick(at: point)
    }

    /// The ids of the open context menu's items, in order, with a trailing `!` for a disabled one.
    func menuItems() async -> [String] {
        await js("""
            const m = document.querySelector('[data-role="context-menu"]'); if (!m || !m.getClientRects().length) return [];
            return [...m.querySelectorAll('.item[data-id]')].filter(e => e.getClientRects().length)
                .map(e => e.dataset.id + (e.getAttribute('aria-disabled') === 'true' ? '!' : ''));
            """) as? [String] ?? []
    }

    func choose(_ item: String) async -> Bool { await press("[data-role=\"context-menu\"] .item[data-id=\"\(item)\"]") }

    /// The open card: where it sits, its thread, how many cards are open, and its quote and reply.
    func cardState() async -> [String: Any] {
        await js("""
            const c = document.getElementById('askcard'), open = c?.hasAttribute('data-open') ?? false;
            const row = c?.closest('.code-ask-row');
            return { open, end: row?.dataset.anchorEnd ?? '', thread: c?.dataset.threadId ?? '',
                     cards: document.querySelectorAll('[data-role="ask-card"][data-open]').length,
                     quote: c?.querySelector('.ask-body .quote')?.textContent ?? '', reply: c?.querySelector('.reply .reply-md')?.textContent ?? '',
                     status: c?.querySelector('.ask-status')?.textContent ?? '', expanded: c?.hasAttribute('data-expanded') ?? false };
            """) as? [String: Any] ?? [:]
    }

    /// Types into the card's message field, focused as a person focuses it.
    func typeInCard(_ value: String, followUp: Bool = false) async -> Bool {
        let field = followUp ? "#askcard .composer.follow-up textarea" : "#askcard .composer:not(.follow-up) textarea"
        guard await wait(seconds: 3, until: { await self.count(field) == 1 }) else { return false }
        _ = await press(field)
        await type(value)
        return await js("return document.querySelector(s)?.value ?? '';", ["s": field]) as? String == value
    }

    func commandReturn(shift: Bool = false) async {
        await key(36, "\r", flags: shift ? [.command, .shift] : .command)
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
    }

    /// Opens the batch list from the tray.
    func openTray() async {
        if await js("return document.getElementById('ask-batch-list')?.matches(':popover-open') ?? false;") as? Bool == true { return }
        _ = await press("#ask-batch-open")
        _ = await wait(seconds: 2) { await self.js("return document.getElementById('ask-batch-list')?.matches(':popover-open') ?? false;") as? Bool == true }
    }

    func closePopovers() async {
        _ = await js("for (const p of document.querySelectorAll(':popover-open')) p.hidePopover(); return true;")
    }

    /// Expands every gap of the shown difference with real clicks, as a person does.
    func expandGaps() async {
        for _ in 0..<6 {
            guard let point = await js("const g = document.querySelector('#changes-lines .dl.gap .gap-n'); if (!g) return []; g.scrollIntoView({ block: 'center' }); const r = g.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];") as? [Double],
                  point.count == 2 else { return }
            await clickPoint(x: point[0], y: point[1])
        }
    }

    /// A real click on the first visible match after it scrolls to the middle of its scroller.
    @discardableResult
    func press(_ selector: String, text: String? = nil) async -> Bool {
        guard let point = await js("""
            const e = [...document.querySelectorAll(s)].find(e => e.getClientRects().length && (!t || e.textContent.includes(t))); if (!e) return [];
            e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
            // CSS zoom on a card scales its client rectangles apart from hit testing; take the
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

    /// A range by drag over line numbers, as the page takes it: `pointerdown` on a number cell,
    /// `pointerover` on the row of the last line, `pointerup` on the window.
    func dragNumbers(from start: String, to row: String) async -> Bool {
        await js("""
            const a = document.querySelector(s), b = document.querySelector(r); if (!a || !b) return false;
            a.scrollIntoView({ block: 'nearest' });
            const init = { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, button: 0, buttons: 1, pointerType: 'mouse' };
            a.dispatchEvent(new PointerEvent('pointerdown', init));
            b.dispatchEvent(new PointerEvent('pointerover', init));
            window.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
            await new Promise(r => setTimeout(r, 200));
            return true;
            """, ["s": start, "r": row]) as? Bool == true
    }

    /// Whether the floating tray covers part of an element.
    func trayCovers(_ selector: String) async -> Bool {
        await js("""
            const t = document.getElementById('ask-batch-tray'), e = document.querySelector(s);
            if (!t || t.hidden || !e) return false;
            const a = t.getBoundingClientRect(), b = e.getBoundingClientRect();
            return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            """, ["s": selector]) as? Bool == true
    }

    /// The markup around a selector, for a failure's detail.
    func markup(_ selector: String) async -> String {
        let html = await js("const e = document.querySelector(s); return e ? e.outerHTML : 'none';", ["s": selector]) as? String ?? "none"
        return String(html.prefix(600))
    }

    func showChanges(_ path: String) async {
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: path, compare: .uncommitted))
        _ = await wait(seconds: 5) { await self.count("#changes-lines [data-comment-row]") > 0 }
        await expandGaps()
    }

    func showFile(_ path: String) async {
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: path))
        _ = await wait(seconds: 5) { await self.count("#files-lines [data-comment-row]") > 0 }
    }

    // MARK: - The checks

    func pageChecks(_ received: CheckConversation, link: @escaping () -> ProjectReviewLink?, images: URL?) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        var written: [String] = []
        let controller = CodeReviewSample.controller
        // The added file gains a second added line for a selection across two added lines.
        try? ProjectFixture.write(fixture.root, "src/new.ts", "export const fresh = 1;\nexport const later = 2;\n")
        await setLive(true)
        await showChanges(controller)

        checks += await selectionAndFieldChecks()
        let asked = await askOnAddedLine(received, images: images)
        checks.append(asked.check); written += asked.images
        checks.append(await oneCardAtATime(thread: asked.thread))
        let flow = await cardInFlow(images: images)
        checks.append(flow.check); written += flow.images
        checks.append(await selections(images: images))
        checks.append(await menuWithoutSelection())
        checks.append(await marks())
        let keys = await keysAndSend(received, images: images)
        checks.append(keys.check); written += keys.images
        // With no batch pending, the Ask card offers Send now first.
        checks.append(await retryAfterLostReceipt(received))
        checks.append(await closeAndReopen())
        checks.append(await editCommandsInTheCard())
        checks.append(await recoveryAfterReload())
        let tray = await countsAndTray(images: images)
        checks.append(tray.check); written += tray.images
        let outdated = await outdatedComment(images: images)
        checks.append(outdated.check); written += outdated.images
        checks.append(await withoutConversation(link: link))
        checks.append(await reopen(link: link))
        checks.append(await sameLook())
        let hidden = await hiddenComments(images: images)
        checks.append(hidden.check); written += hidden.images
        checks.append(.init(name: "code-comment-images-written", pass: images == nil || written.allSatisfy { $0.hasSuffix(".png") },
            detail: images == nil ? "no image directory" : written.joined(separator: ", ")))
        return checks
    }

    /// Parity rows 1, 2, 4, 7, 9 and 22, and the operator's gesture: select inside an added line,
    /// the strip offers Ask, Comment and Copy with location; right-click shows the reader's menu,
    /// never the system menu; Ask about this opens the card under the line and sends now; the
    /// reply shows on the card; a follow-up continues the thread.
    func askOnAddedLine(_ received: CheckConversation, images: URL?) async -> (check: Verification.Check, thread: String, images: [String]) {
        var written: [String] = []
        let part = CodeReviewSample.askPart
        let selected = await selectText(from: (Self.row("new", 10), part[0]), to: (Self.row("new", 10), part[1]))
        let strip = await wait(seconds: 2) { await self.count("[data-role=\"selection-strip\"][data-open]") == 1 }
        let stripButtons = await js("return [...document.querySelectorAll('[data-role=\"selection-strip\"] [data-action]')].map(b => b.dataset.action);") as? [String] ?? []
        written += await shots("code-selection-strip", images: images)
        let prevented = await rightClickSelection()
        let items = await menuItems()
        written += await shots("code-context-menu", images: images)
        let aboveBefore = await top(Self.row("new", 9))
        let chose = await choose("ask")
        let opened = await wait(seconds: 3) { await self.cardState()["open"] as? Bool == true }
        let card = await cardState()
        let aboveAfter = await top(Self.row("new", 9))
        let typed = await typeInCard(CodeReviewSample.askText)
        let before = received.messages.count
        await commandReturn()
        let sent = await wait(seconds: 5) { received.messages.count == before + 1 }
        let first = received.messages.last
        let thread = first?.request ?? ""
        _ = project.receivePromptState(request: thread, thread: thread, state: "answered", detail: CodeReviewSample.askReply)
        let replied = await wait(seconds: 5) { (await self.cardState()["reply"] as? String ?? "").contains("step7 now scales its input") }
        written += await shots("code-ask-card-reply", images: images)
        let followTyped = await typeInCard(CodeReviewSample.followUpText, followUp: true)
        await commandReturn()
        let followed = await wait(seconds: 5) { received.messages.count == before + 2 }
        let follow = received.messages.last
        let expectedItems: Set<String> = ["ask", "comment", "copy", "copyLocation", "find", "openFiles"]
        let pass = selected == "value * 7" && strip && Set(stripButtons).isSuperset(of: ["ask", "comment", "copy-location"]) && prevented
            // New line 10 already ends sent comments and a question, so Open Question tops its menu, as on documents.
            && ["openQuestion", "openComment"].contains(items.first ?? "") && items.dropFirst().first == "ask" && Set(items).isSuperset(of: expectedItems)
            && chose && opened && card["end"] as? String == "new:10" && card["cards"] as? Int == 1 && abs(aboveBefore - aboveAfter) < 0.5
            && typed && sent && first?.text == CodeReviewSample.expectedAsk(root: fixture.root) && replied
            && followTyped && followed && follow?.follows == thread && follow?.text == CodeReviewSample.expectedFollowUp
        return (.init(name: "code-select-added-line-ask-and-follow-up", pass: pass,
            detail: "selected [\(selected)]; strip \(strip) \(stripButtons); contextmenu prevented \(prevented); menu \(items); chose ask \(chose); card \(card); line above \(aboveBefore) → \(aboveAfter); typed \(typed); sent \(sent) exact \(first?.text == CodeReviewSample.expectedAsk(root: fixture.root)); reply on card \(replied); follow-up \(followTyped)/\(followed) follows \(follow?.follows == thread) exact \(follow?.text == CodeReviewSample.expectedFollowUp)"
                + (first?.text == CodeReviewSample.expectedAsk(root: fixture.root) ? "" : "; message:\n\(first?.text ?? "none")")), thread, written)
    }

    /// The one-card model and parity rows 6, 8 and 16: Expand discussion and back; dismiss closes
    /// the row and the lines below return; the mark opens the card again; a draft in a card he
    /// leaves comes back.
    func oneCardAtATime(thread: String) async -> Verification.Check {
        _ = await press("#askcard [data-action=\"expand\"]")
        let expanded = await cardState()["expanded"] as? Bool == true
        _ = await press("#askcard [data-action=\"expand\"]")
        let back = await cardState()["expanded"] as? Bool == false
        let belowOpen = await top(Self.row("new", 11))
        _ = await press("#askcard [data-action=\"dismiss\"]")
        let closed = await wait(seconds: 2) {
            let rows = await self.count(".code-ask-row"), open = await self.cardState()["open"] as? Bool
            return rows == 0 && open == false
        }
        let belowClosed = await top(Self.row("new", 11))
        let mark = await count("\(Self.row("new", 10)) button.code-mark[data-mark-kind=\"asked\"]")
        _ = await press("\(Self.row("new", 10)) button.code-mark")
        let reopened = await wait(seconds: 2) { await self.cardState()["thread"] as? String == thread }
        let belowReopened = await top(Self.row("new", 11))
        _ = await press("#askcard [data-action=\"dismiss\"]")
        // A draft he leaves stays with its lines.
        _ = await rightClickRow(Self.row("new", 12))
        _ = await choose("commentLine")
        _ = await typeInCard("Draft kept")
        await key(53, "\u{1b}")
        let dismissed = await wait(seconds: 2) { (await self.cardState()["open"] as? Bool) == false }
        _ = await rightClickRow(Self.row("new", 12))
        _ = await choose("commentLine")
        let draft = await text("return document.querySelector('#askcard .composer:not(.follow-up) textarea')?.value ?? '';")
        await key(53, "\u{1b}")
        let pass = expanded && back && closed && belowClosed < belowOpen - 20 && mark == 1 && reopened && abs(belowReopened - belowOpen) < 0.5
            && dismissed && draft == "Draft kept"
        return .init(name: "code-card-one-at-a-time", pass: pass,
            detail: "expand \(expanded), back \(back); dismissed \(closed); line below \(belowOpen) → \(belowClosed) → \(belowReopened) on reopen; asked marks on new 10 \(mark); mark reopened the thread \(reopened); Escape kept the draft \(dismissed) → [\(draft)]")
    }

    /// Parity row 4 and the in-flow rule: a drag over the numbers of lines 16–18 opens the card in
    /// its own row under line 18, no code row overlaps it, the tray does not cover it, the chosen
    /// lines keep their tint while it is open.
    func cardInFlow(images: URL?) async -> (check: Verification.Check, images: [String]) {
        let opened = await dragNumbers(from: Self.line("new", 16), to: Self.row("new", 18))
        _ = await js("document.querySelector(s)?.scrollIntoView({ block: 'start', inline: 'start' }); await new Promise(r => setTimeout(r, 100)); return true;",
                     ["s": Self.row("new", 15)])
        let geometry = await js("""
            const c = document.getElementById('askcard'), row = c?.closest('.code-ask-row'); if (!row) return null;
            const r = row.getBoundingClientRect(), line = document.querySelector(s)?.getBoundingClientRect();
            const rows = [...document.querySelectorAll('#changes-lines [data-comment-row]')].filter(e => !e.contains(row)).filter(e => {
                const x = e.getBoundingClientRect(); return x.bottom > r.top + 0.5 && x.top < r.bottom - 0.5 && x.height > 0; });
            return { end: row.dataset.anchorEnd, below: line ? r.top >= line.bottom - 0.5 : false, overlaps: rows.length,
                     head: c.textContent.includes('lines 16–18') };
            """, ["s": Self.row("new", 18)]) as? [String: Any]
        let chosen = await text(Self.picked)
        let written = await shots("comment-composer", images: images)
        _ = await js("const v = document.getElementById('changes-scroll'); v.scrollTop = v.scrollHeight; await new Promise(r => setTimeout(r, 100)); return true;")
        let covered = await trayCovers("#askcard")
        await key(53, "\u{1b}")
        let closed = await wait(seconds: 2) { (await self.cardState()["open"] as? Bool) == false }
        let afterClose = await text(Self.picked)
        let pass = opened && geometry?["end"] as? String == "new:18" && geometry?["below"] as? Bool == true && geometry?["overlaps"] as? Int == 0
            && geometry?["head"] as? Bool == true && chosen == "new:16,new:17,new:18" && !covered && closed && afterClose.isEmpty
        return (.init(name: "code-card-in-flow-under-a-dragged-range", pass: pass,
            detail: "dragged \(opened); card \(String(describing: geometry)); chosen rows [\(chosen)]; tray covers the card \(covered); Escape closed it \(closed); chosen after [\(afterClose)]"), written)
    }

    /// The selections the operator named, each through a real drag and a right-click:
    /// across two added lines, on a removed line, across a removed and an added row ("both"), and
    /// in Files. Each becomes a pending comment with the anchor the contract gives it.
    func selections(images: URL?) async -> Verification.Check {
        var notes: [String] = []
        var pass = true
        func comment(_ label: String, _ text: String, expect: ([String: Any]) -> Bool) async {
            let prevented = await rightClickSelection()
            let items = await menuItems()
            let chose = await choose("comment")
            let typed = await typeInCard(text)
            await commandReturn()
            let code = await pendingCode(text)
            let ok = prevented && items.contains("comment") && chose && typed && code.map(expect) == true
            pass = pass && ok
            notes.append("\(label): prevented \(prevented), menu \(items), typed \(typed), anchor \(String(describing: code))")
        }
        await showChanges("src/new.ts")
        let twoAdded = await selectText(from: (Self.row("new", 1), 13), to: (Self.row("new", 2), 12))
        await comment("two added lines [\(twoAdded)]", "Across two added lines.") { code in
            code["side"] as? String == "new" && code["lines"] as? [Int] == [1, 2] && code["quote"] as? String == "fresh = 1;\nexport const"
                && code["part"] as? [Int] == [13, 36]
        }
        await showChanges(CodeReviewSample.controller)
        let part = CodeReviewSample.askPart
        let removed = await selectText(from: (Self.row("old", 10), part[0]), to: (Self.row("old", 10), part[1]))
        await comment("removed line [\(removed)]", "On the removed line.") { code in
            code["side"] as? String == "old" && code["lines"] as? [Int] == [10, 10] && code["quote"] as? String == "value + 7" && code["part"] as? [Int] == part
        }
        let both = await selectText(from: (Self.row("new", 9), 2), to: (Self.row("new", 10), CodeReviewSample.newLine10.utf16.count))
        await comment("removed and added rows [\(both)]", "Across both sides.") { code in
            code["side"] as? String == "both" && code["lines"] as? [Int] == [9, 10] && code["oldLines"] as? [Int] == [9, 10]
                && code["quote"] as? String == CodeReviewSample.bothQuote
        }
        await showFile("README.md")
        let files = await selectText(from: (Self.row("file", 1), 2), to: (Self.row("file", 1), 9))
        await comment("Files [\(files)]", "Name the guide here.") { code in
            code["side"] as? String == "file" && code["subject"] as? String == "file" && code["lines"] as? [Int] == [1, 1]
        }
        return .init(name: "code-select-and-comment-on-every-side", pass: pass, detail: notes.joined(separator: "; "))
    }

    /// Without a selection, the menu on a line offers Ask about this line, Add comment on this
    /// line and Ask about the file (Files) or these changes (Changes).
    func menuWithoutSelection() async -> Verification.Check {
        _ = await rightClickRow(Self.row("file", 3))
        let files = await menuItems()
        await key(53, "\u{1b}")
        await showChanges(CodeReviewSample.controller)
        _ = await rightClickRow(Self.row("new", 40))
        let changes = await menuItems()
        await key(53, "\u{1b}")
        // On a selection in an unmarked line, Ask about this tops the menu.
        let selected = await selectText(from: (Self.row("new", 40), 2), to: (Self.row("new", 40), 8))
        let prevented = await rightClickSelection()
        let onSelection = await menuItems()
        await key(53, "\u{1b}")
        let clean = { (items: [String]) in items.map { $0.replacingOccurrences(of: "!", with: "") } }
        let pass = Set(clean(files)).isSuperset(of: ["askLine", "commentLine", "askFile"]) && Set(clean(changes)).isSuperset(of: ["askLine", "commentLine", "askChanges"])
            && prevented && onSelection.first == "ask" && Set(clean(onSelection)).isSuperset(of: ["comment", "copy", "copyLocation", "find", "openFiles"])
        return .init(name: "code-menu-on-a-line-without-selection", pass: pass,
                     detail: "Files \(files); Changes \(changes); selection [\(selected)] on unmarked new 40: prevented \(prevented), menu \(onSelection)")
    }

    /// Parity rows 15 and 16: marked rows carry their state; the menu on a marked line starts with
    /// Open Comment or Open Question; clicks on a mark cycle through the items that end there.
    func marks() async -> Verification.Check {
        let marked = await js("return [...document.querySelectorAll('#changes-lines [data-comment-mark]')].map(e => e.dataset.commentRow + '=' + e.dataset.commentMark);") as? [String] ?? []
        _ = await rightClickRow(Self.row("new", 10))
        let items = await menuItems()
        await key(53, "\u{1b}")
        // Several items end on new line 10: the questions, the sent batch comment and the pending
        // comment across both sides. Each click on the mark opens the next card; the card stays open.
        var opened: [String] = []
        for _ in 0..<3 {
            _ = await press("\(Self.row("new", 10)) button.code-mark")
            _ = await wait(seconds: 2) { await self.cardState()["open"] as? Bool == true }
            let state = await cardState()
            opened.append((state["thread"] as? String ?? "") + "|" + (state["quote"] as? String ?? "").prefix(16))
        }
        _ = await press("#askcard [data-action=\"dismiss\"]")
        let changed = zip(opened, opened.dropFirst()).allSatisfy { $0 != $1 }
        let pass = marked.contains("old:10=pending") && marked.contains("new:10=pending") && ["openComment", "openQuestion"].contains(items.first ?? "")
            && Set(opened).count >= 2 && changed
        return .init(name: "code-marks-open-and-cycle", pass: pass, detail: "marked rows \(marked); menu on a marked line \(items); cards opened in turn \(opened)")
    }

    /// Parity rows 11, 13, 14 and 21: with a batch pending, Cmd+Return in a card adds; Cmd+Return
    /// in the overall field sends the batch with the overall comment first; Shift+Cmd+Return in a
    /// new comment adds it and sends it. Replies show on the sent cards.
    func keysAndSend(_ received: CheckConversation, images: URL?) async -> (check: Verification.Check, images: [String]) {
        await showChanges(CodeReviewSample.controller)
        let before = await number(Self.pendingCount)
        _ = await rightClickRow(Self.row("new", 20))
        _ = await choose("commentLine")
        _ = await typeInCard("Added with Command-Return.")
        await commandReturn()
        let added = await number(Self.pendingCount)
        await openTray()
        var written = await shots("comment-two-pending-tray", images: images)
        let pill = await text("return (document.getElementById('ask-batch-open')?.textContent ?? '').trim();")
        _ = await press("#ask-batch-list .batch-overall-field")
        await type("Overall for the batch.")
        let sentBefore = received.messages.count
        await commandReturn()
        let sent = await wait(seconds: 5) { received.messages.count == sentBefore + 1 }
        let batch = received.messages.last?.text ?? ""
        let afterSend = await number(Self.pendingCount)
        await closePopovers()
        if let request = received.messages.last?.request, sent {
            _ = project.receivePromptState(request: request, thread: request, state: "answered", detail: "Done for all of them.")
        }
        // The sent comment on new lines 20 opens from its mark with the reply.
        await showChanges(CodeReviewSample.controller)
        _ = await press("\(Self.row("new", 20)) button.code-mark")
        let replied = await wait(seconds: 5) { (await self.cardState()["reply"] as? String ?? "").contains("Done for all of them.") }
        written += await shots("comment-sent-reply", narrow: true, images: images)
        _ = await press("#askcard [data-action=\"dismiss\"]")
        _ = await rightClickRow(Self.row("new", 24))
        _ = await choose("commentLine")
        _ = await typeInCard("Added and sent at once.")
        let singleBefore = received.messages.count
        await commandReturn(shift: true)
        let single = await wait(seconds: 5) { received.messages.count == singleBefore + 1 }
        let singleText = received.messages.last?.text ?? ""
        let marks = batch.contains("⟦") && batch.contains("⟧ mark the selected text in each source excerpt.")
        let pass = added == before + 1 && pill.contains("\(added)") && sent && afterSend == 0
            && batch.contains("Overall comment:\nOverall for the batch.") && batch.contains("old lines 9–10 and new lines 9–10 of Uncommitted:\n```diff\n")
            && batch.contains("\nAdded with Command-Return.") && marks && replied
            && single && singleText.contains("The person sent 1 comment") && singleText.contains("Added and sent at once.")
        return (.init(name: "code-keys-add-and-send", pass: pass,
            detail: "pending \(before) → \(added) (pill [\(pill)]); overall Cmd+Return sent \(sent) (\(batch.utf8.count) bytes), pending after \(afterSend); marks \(marks); reply on the sent card \(replied); Shift+Cmd+Return sent \(single)"
                + (pass ? "" : "; batch:\n\(batch)")), written)
    }

    /// Presses the open or closed control of the comment with this text in the open batch card.
    func pressCommentState(_ text: String) async -> Bool {
        let marked = await js("""
            for (const e of document.querySelectorAll('[data-check-target]')) e.removeAttribute('data-check-target');
            const entry = [...document.querySelectorAll('#askcard [data-comment-ordinal]')].find(e => e.textContent.includes(t));
            const control = entry?.querySelector('[data-action="state"]'); if (!control) return false;
            control.setAttribute('data-check-target', ''); return true;
            """, ["t": text]) as? Bool == true
        guard marked else { return false }
        return await press("[data-check-target]")
    }

    /// Parity rows 17 and 18: Close on a sent comment removes its mark and lists it under Closed;
    /// Reopen restores it without a message. Close on a pending comment sets it aside, out of
    /// Send; reopening puts it back.
    func closeAndReopen() async -> Verification.Check {
        _ = await js("document.querySelector(r)?.scrollIntoView({ block: 'center', inline: 'start' }); await new Promise(r => setTimeout(r, 150)); return true;",
                     ["r": Self.row("new", 20)])
        let markPressed = await press("\(Self.row("new", 20)) button.code-mark")
        let markHit = await lastHit()
        _ = await wait(seconds: 2) { await self.cardState()["end"] as? String == "new:20" }
        let opened = await cardState()
        let pressedClose = await pressCommentState("Added with Command-Return.")
        let closed = await wait(seconds: 3) {
            await self.js("return (window.projectReview?.sent() ?? []).some(r => r.code?.lines?.[0] === 20 && r.commentState === 'closed');") as? Bool == true
        }
        let markGone = await wait(seconds: 3) { await self.count("\(Self.row("new", 20)) button.code-mark") == 0 }
        _ = await press("#b-ask")
        _ = await press("#activity .review-filters button[data-filter=\"closed\"]")
        let listed = await count("#activity button.thread[data-comment-id]")
        // A closed comment opens the shared card, where Reopen restores it.
        _ = await press("#activity button.thread[data-comment-id]")
        _ = await wait(seconds: 2) { await self.cardState()["open"] as? Bool == true }
        _ = await pressCommentState("Added with Command-Return.")
        let reopened = await wait(seconds: 3) {
            await self.js("return (window.projectReview?.sent() ?? []).some(r => r.code?.lines?.[0] === 20 && r.commentState === 'open');") as? Bool == true
        }
        await closePopovers()
        // A pending comment set aside leaves the batch and comes back.
        _ = await rightClickRow(Self.row("new", 30))
        _ = await choose("commentLine")
        _ = await typeInCard("Set aside, then back.")
        await commandReturn()
        let pendingBefore = await number(Self.pendingCount)
        _ = await press("\(Self.row("new", 30)) button.code-mark")
        _ = await press("#askcard [data-action=\"park\"]")
        let parked = await wait(seconds: 2) { await self.number(Self.parkedCount) == 1 }
        let pendingParked = await number(Self.pendingCount)
        _ = await press("#b-ask")
        _ = await press("#activity .review-filters button[data-filter=\"closed\"]")
        _ = await press("#activity [data-parked-index]")
        _ = await press("[data-action=\"unpark\"]")
        let back = await wait(seconds: 2) {
            let parked = await self.number(Self.parkedCount), pending = await self.number(Self.pendingCount)
            return parked == 0 && pending == pendingBefore
        }
        await closePopovers()
        let pass = closed && markGone && listed > 0 && reopened && parked && pendingParked == pendingBefore - 1 && back
        return .init(name: "code-close-and-reopen", pass: pass,
            detail: "mark pressed \(markPressed) (\(markHit)); card \(opened["thread"] ?? "") \(opened["end"] ?? ""), close pressed \(pressedClose); sent closed \(closed), mark gone \(markGone), listed under Closed \(listed), reopened \(reopened); pending \(pendingBefore), set aside \(parked) → pending \(pendingParked), back \(back)")
    }

    /// Parity row 24: a question whose receipt was lost offers Retry; Retry reconciles the same
    /// request without another delivery, the answer shows on its card, and a later batch goes out.
    func retryAfterLostReceipt(_ received: CheckConversation) async -> Verification.Check {
        await showChanges(CodeReviewSample.controller)
        received.dropNextReceipt = true
        let before = received.messages.count, retriesBefore = received.retries
        _ = await rightClickRow(Self.row("new", 50))
        let items = await menuItems()
        _ = await choose("askLine")
        let typedAsk = await typeInCard("Lost receipt, then retried.")
        let buttons = await js("return [...document.querySelectorAll('#askcard [data-action]')].filter(e => e.getClientRects().length).map(e => e.dataset.action + '=' + e.textContent.trim());") as? [String] ?? []
        await commandReturn()
        let unconfirmed = await wait(seconds: 5) { await self.count("#askcard [data-action=\"retry\"]") > 0 }
        let request = received.messages.last?.request ?? ""
        _ = await press("#askcard [data-action=\"retry\"]")
        let reconciled = await wait(seconds: 5) { received.retries == retriesBefore + 1 }
        _ = project.receivePromptState(request: request, thread: request, state: "answered", detail: "Retried and answered.")
        let replied = await wait(seconds: 5) { (await self.cardState()["reply"] as? String ?? "").contains("Retried and answered.") }
        let failure = await text("return (document.querySelector('#askcard .send-failure, #askcard .ask-refused')?.textContent ?? '').trim();")
        _ = await press("#askcard [data-action=\"dismiss\"]")
        let delivered = received.messages.count
        // A later batch goes out.
        _ = await rightClickRow(Self.row("new", 52))
        _ = await choose("commentLine")
        _ = await typeInCard("Sent after the retry.")
        await commandReturn(shift: true)
        let later = await wait(seconds: 5) { received.messages.count == delivered + 1 }
        _ = await press("#askcard [data-action=\"dismiss\"]")
        _ = await wait(seconds: 2) { (await self.cardState()["open"] as? Bool) == false }
        // A batch whose receipt was lost: the page sends the same request again, and the reader
        // reconciles it with the same inputs instead of refusing it as different.
        received.dropNextReceipt = true
        let code = await bothAnchor()
        let batchDeliveries = received.messages.count, batchRetries = received.retries
        let (batch, lost) = await sendBatch(id: nil, [["text": "Lost batch receipt.", "code": code]])
        _ = await sendBatch(id: batch, [["text": "Lost batch receipt.", "code": code]])
        let retried = await sendBatch(id: batch, [["text": "Lost batch receipt.", "code": code]]).reply
        let batchPass = lost["uncertain"] as? Bool == true && retried["accepted"] as? Bool == true
            && received.messages.count == batchDeliveries + 1 && received.retries == batchRetries + 2
        let pass = unconfirmed && delivered == before + 1 && reconciled && replied && later
            && received.messages.last(where: { $0.request != batch })?.text.contains("Sent after the retry.") == true && batchPass
        return .init(name: "code-question-retry-after-lost-receipt", pass: pass,
            detail: "question: menu \(items), typed \(typedAsk), buttons \(buttons); Retry offered \(unconfirmed); deliveries \(before) → \(delivered) (one); retry reconciled the same request \(reconciled); reply on the card \(replied); refusal [\(failure)]; later batch sent \(later); batch: first \(lost), retry \(retried), one delivery \(received.messages.count == batchDeliveries + 1)")
    }

    /// Parity row 5: the reader's own Edit menu items Undo, Redo and Select All, sent as the menu
    /// sends them, act on the card's field while the project is shown and on the document page
    /// while a document is shown. The offscreen panel never becomes key, so the route names it.
    func editCommandsInTheCard() async -> Verification.Check {
        guard let delegate = NSApp.delegate as? AppDelegate, let menu = delegate.editMenu().submenu else {
            return .init(name: "code-card-field-edit-commands", pass: false, detail: "no reader menu")
        }
        func menuItem(_ title: String) -> NSMenuItem? { menu.items.first { $0.title == title } }
        guard let undo = menuItem("Undo"), let redo = menuItem("Redo"), let selectAll = menuItem("Select All") else {
            return .init(name: "code-card-field-edit-commands", pass: false, detail: "menu items \(menu.items.map(\.title))")
        }
        let route = delegate.editRoute
        delegate.editRoute = { [container] in
            PageEditRoute(container: container, surface: container.showingProject ? nil : container.document)
        }
        defer { delegate.editRoute = route }
        func send(_ item: NSMenuItem) async -> Bool {
            guard delegate.validateMenuItem(item), let action = item.action else { return false }
            let sent = NSApp.sendAction(action, to: item.target, from: item)
            _ = await js("await new Promise(r => setTimeout(r, 150)); return true;")
            return sent
        }

        await showChanges(CodeReviewSample.controller)
        _ = await rightClickRow(Self.row("new", 56))
        _ = await choose("commentLine")
        let typed = await typeInCard("Undo me")
        let field = "#askcard .composer:not(.follow-up) textarea"
        let selectSent = await send(selectAll)
        let whole = await js("const t = document.querySelector(s); return t && document.activeElement === t && t.selectionStart === 0 && t.selectionEnd === t.value.length && t.value.length > 0;",
                             ["s": field]) as? Bool == true
        let selected = selectSent && whole
        let undone = await send(undo)
        let afterUndo = await js("return document.querySelector(s)?.value ?? '';", ["s": field]) as? String ?? ""
        let redone = await send(redo)
        let afterRedo = await js("return document.querySelector(s)?.value ?? '';", ["s": field]) as? String ?? ""
        _ = await js("const t = document.querySelector(s); if (t) { t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); } return true;", ["s": field])
        await key(53, "\u{1b}")

        // With a document shown, the same items act on the document page as before.
        let guide = DocumentReference.file(path: fixture.root + "/docs/guide.md")
        _ = await container.openFileTab(path: fixture.root + "/docs/guide.md", preview: false)
        let documentShown = await wait(seconds: 10) {
            !self.container.showingProject && self.container.document.model.snapshot?.reference == guide && self.container.document.model.page.documentReady
        }
        let documentView = container.document.model.page.webView
        _ = try? await documentView.callAsyncJavaScript("getSelection().removeAllRanges(); return true;", arguments: [:], in: nil, contentWorld: .page)
        let documentSelected = await send(selectAll)
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        let documentText = (try? await documentView.callAsyncJavaScript("return getSelection().toString();", arguments: [:], in: nil, contentWorld: .page)) as? String ?? ""
        let undoRule = delegate.validateMenuItem(undo) == container.document.commandEnabled("undo")
        let fieldUntouched = await js("return document.querySelector(s)?.value ?? '';", ["s": field]) as? String ?? ""
        container.showProjectPage()
        let backToProject = container.showingProject
        let pass = typed && selected && undone && afterUndo != "Undo me" && redone && afterRedo == "Undo me"
            && documentShown && documentSelected && documentText.contains("Read the source first.") && undoRule && fieldUntouched.isEmpty && backToProject
        return .init(name: "code-card-field-edit-commands", pass: pass,
            detail: "project: typed \(typed); Select All selected the field \(selected); Undo \(undone) → [\(afterUndo)]; Redo \(redone) → [\(afterRedo)]; document: shown \(documentShown); Select All \(documentSelected) → [\(documentText.prefix(60))]; Undo follows the document rule \(undoRule); card field untouched \(fieldUntouched.isEmpty); back to the project \(backToProject)")
    }

    /// Parity row 25: a reload keeps unsent comments, a set-aside comment and the overall comment.
    func recoveryAfterReload() async -> Verification.Check {
        _ = await rightClickRow(Self.row("new", 32))
        _ = await choose("commentLine")
        _ = await typeInCard("Kept across a reload.")
        await commandReturn()
        _ = await press("\(Self.row("new", 32)) button.code-mark")
        _ = await press("#askcard [data-action=\"park\"]")
        await openTray()
        _ = await press("#ask-batch-list .batch-overall-field")
        await type("Overall kept.")
        await closePopovers()
        let before = (await text(Self.pending), await number(Self.parkedCount))
        _ = await js("await window.reader?.flushReviewDrafts?.(); await new Promise(r => setTimeout(r, 500)); return true;")
        await setLive(true)
        let restored = await wait(seconds: 5) {
            let pending = await self.text(Self.pending), parked = await self.number(Self.parkedCount)
            return pending == before.0 && parked == before.1
        }
        await openTray()
        let overall = await text("return document.querySelector('#ask-batch-list .batch-overall-field')?.value ?? '';")
        await closePopovers()
        return .init(name: "code-recovery-after-reload", pass: restored && before.1 == 1 && overall == "Overall kept.",
                     detail: "pending \(before.0); set aside \(before.1); restored \(restored); overall [\(overall)]")
    }

    /// Comments under hidden lines: a comment on a revealed unchanged line anchors to the new side;
    /// when Show all and Collapse hide the line again, its gap row shows the mark and the count, and
    /// opening the comment from the tray or from that mark shows its lines with the card under them.
    func hiddenComments(images: URL?) async -> (check: Verification.Check, images: [String]) {
        let path = "src/commented.ts"
        do {
            try ProjectFixture.write(fixture.root, path, Self.contextText(changed: []))
            try ProjectFixture.git(fixture.root, ["add", "--", path])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the commented file"])
            try ProjectFixture.write(fixture.root, path, Self.contextText(changed: [60, 140]))
        } catch {
            return (.init(name: "context-comments-on-hidden-lines", pass: false, detail: "setup: \(error)"), [])
        }
        let shown = await openDiff(path, added: 2)
        _ = await js(Self.contextHelpers)
        let revealed = await clickGap("73 unchanged lines", "below")
        _ = await rightClickRow(Self.row("new", 68))
        _ = await choose("commentLine")
        let typed = await typeInCard("On a revealed line.")
        await commandReturn()
        let code = await pendingCode("On a revealed line.") ?? [:]
        let anchored = code["side"] as? String == "new" && (code["lines"] as? [Int]) == [68, 68]
        _ = await press("#askcard [data-action=\"dismiss\"]")
        let gapMark = "return window.__ctx.gap('73 unchanged lines')?.querySelector('.hidden-mark')?.textContent ?? '';"
        let toggle = "return document.querySelector('#changes-head .all-b')?.title.startsWith('Collapse') ? 1 : 0;"
        // Show all, then Collapse to changes: line 68 is hidden again.
        await key(0, "å", flags: [.command, .option])
        _ = await wait(seconds: 5) { await self.number(toggle) == 1 }
        await key(0, "å", flags: [.command, .option])
        let collapsed = await wait(seconds: 5) {
            let shownAgain = await self.visible(Self.row("new", 68))
            return await self.number(toggle) == 0 && !shownAgain
        }
        let mark = await text(gapMark)
        let written = await contextImages("hidden-comment", gap: "73 unchanged lines", to: images)
        // From the tray: the line shows again, with the card under it.
        await openTray()
        let chose = await press("#ask-batch-list button.batch-row-open", text: "line 68")
        let fromTray = await wait(seconds: 5) {
            let end = await self.cardState()["end"] as? String
            return await self.visible(Self.row("new", 68)) && end == "new:68"
        }
        let markGone = await text(gapMark).isEmpty
        _ = await press("#askcard [data-action=\"dismiss\"]")
        await closePopovers()
        // From the gap row's mark, after Show all and Collapse again.
        await key(0, "å", flags: [.command, .option])
        _ = await wait(seconds: 5) { await self.number(toggle) == 1 }
        await key(0, "å", flags: [.command, .option])
        _ = await wait(seconds: 5) { await self.number(toggle) == 0 }
        let pressed = await press(".dl.gap .hidden-mark")
        let fromMark = await wait(seconds: 5) {
            let end = await self.cardState()["end"] as? String
            return await self.visible(Self.row("new", 68)) && end == "new:68"
        }
        _ = await press("#askcard [data-action=\"dismiss\"]")
        let pass = shown && revealed.pass && typed && anchored && collapsed && mark == "1 comment" && chose && fromTray && markGone
            && pressed && fromMark
        return (.init(name: "context-comments-on-hidden-lines", pass: pass,
            detail: "diff \(shown); revealed 64-73 \(revealed.pass); comment typed \(typed), anchor \(code["side"] ?? "?") \(code["lines"] ?? "?"); "
                + "Show all then Collapse hid it \(collapsed); gap row mark \"\(mark)\"; from the tray \(chose) → line and card shown \(fromTray), gap mark gone \(markGone); "
                + "from the gap mark \(pressed) → line and card shown \(fromMark)"), written)
    }

    /// Parity rows 11 and 12: counts per file in the list and the tree; a batch row opens its file
    /// and comparison, scrolls its lines into view, then opens the card.
    func countsAndTray(images: URL?) async -> (check: Verification.Check, images: [String]) {
        await showChanges(CodeReviewSample.controller)
        let listCount = await text("return [...document.querySelectorAll('#changes-list .tree-row[data-comment-count]')].map(e => (e.querySelector('.name')?.textContent ?? '') + '=' + e.dataset.commentCount).join(',');")
        // A closed folder shows the sum of the comments on its files.
        let folder = await text("""
        const rows = [...document.querySelectorAll('#changes-list .tree-row')], file = rows.find(r => r.dataset.kind === 'file' && r.dataset.commentCount);
        if (!file) return '';
        const level = Number(file.getAttribute('aria-level'));
        const above = rows.filter(r => r.dataset.kind === 'dir' && Number(r.getAttribute('aria-level')) < level && r.getBoundingClientRect().top < file.getBoundingClientRect().top);
        return above.at(-1)?.querySelector('.name')?.textContent ?? '';
        """)
        var folderCount = ""
        if !folder.isEmpty {
            await clickRow(folder)
            folderCount = await text("return [...document.querySelectorAll('#changes-list .tree-row[data-kind=\"dir\"]')].find(r => r.querySelector('.name')?.textContent === f)?.dataset.commentCount ?? '';".replacingOccurrences(of: "=== f", with: "=== '\(folder)'"))
            await clickRow(folder)
        }
        let fileCount = listCount.split(separator: ",").first.map { String($0.split(separator: "=").last ?? "") } ?? ""
        await showFile("README.md")
        let written = await shots("comment-plain-file", images: images)
        let treeCount = await text("return [...document.querySelectorAll('#tree .tree-row[data-comment-count]')].map(e => (e.querySelector('.name')?.textContent ?? '') + '=' + e.dataset.commentCount).join(',');")
        await openTray()
        let rows = await count("#ask-batch-list button.batch-row-open[data-batch-index]")
        let chose = await press("#ask-batch-list button.batch-row-open", text: "line 30")
        let shown = await wait(seconds: 5) {
            let view = await self.text(Self.viewName), line = await self.visible(Self.row("new", 30)), end = await self.cardState()["end"] as? String
            return view == "changes" && line && end == "new:30"
        }
        _ = await press("#askcard [data-action=\"dismiss\"]")
        let pass = listCount.contains("controller.ts=") && treeCount.contains("README.md=") && rows >= 1 && chose && shown
            && !folderCount.isEmpty && folderCount == fileCount
        return (.init(name: "code-comments-counts-and-tray", pass: pass,
            detail: "list counts [\(listCount)]; closed folder \(folder) sums \(folderCount); tree counts [\(treeCount)]; batch rows \(rows); row opened \(chose) → file, line and card shown \(shown)"), written)
    }

    /// Parity row 20: a file that changed under a pending comment shows it as outdated at the top
    /// of the file; Find this text lists exact matches and choosing one moves the comment.
    func outdatedComment(images: URL?) async -> (check: Verification.Check, images: [String]) {
        let path = "src/feature.ts"
        await showFile(path)
        _ = await rightClickRow(Self.row("file", 1))
        _ = await choose("commentLine")
        let added = await typeInCard("Rename the flag.")
        await commandReturn()
        try? ProjectFixture.write(fixture.root, path, "// moved\nexport const feature = true;\n")
        await showFile("README.md")
        await showFile(path)
        let outdated = await wait(seconds: 5) { await self.count(".code-outdated .code-outdated-item [data-action=\"find\"]") > 0 }
        let written = await shots("comment-outdated", images: images)
        _ = await press(".code-outdated [data-action=\"find\"]")
        let match = await wait(seconds: 3) { await self.count("[data-match-line=\"2\"]") > 0 }
        _ = await press("[data-match-line=\"2\"]")
        let moved = await wait(seconds: 3) {
            await self.text("return JSON.stringify((window.projectReview?.pending() ?? []).filter(p => p.code.path === 'src/feature.ts').map(p => p.code.lines));") == "[[2,2]]"
        }
        _ = await press("#askcard [data-action=\"dismiss\"]")
        return (.init(name: "code-comment-outdated-and-find", pass: added && outdated && match && moved,
            detail: "comment added \(added); outdated with Find \(outdated); match at line 2 \(match); moved \(moved)"), written)
    }

    /// Parity row 29: without a conversation both Send buttons are disabled with the sentence, and
    /// a comment can still be added.
    func withoutConversation(link: @escaping () -> ProjectReviewLink?) async -> Verification.Check {
        project.reviewLink = { nil }
        await setLive(false)
        await showFile("README.md")
        _ = await rightClickRow(Self.row("file", 3))
        _ = await choose("commentLine")
        _ = await typeInCard("Offline note.")
        await commandReturn()
        await openTray()
        let disabled = await js("const a = document.getElementById('ask-batch-send'), b = document.querySelector('#ask-batch-list [data-action=\"send\"]'); return a && b ? a.disabled && b.disabled : null;") as? Bool
        let reason = await text("return (document.querySelector('#ask-batch-list .send-reason')?.textContent ?? '').trim();")
        let kept = await text(Self.pending)
        await closePopovers()
        project.reviewLink = link
        await setLive(true)
        return .init(name: "code-comment-without-conversation",
            pass: disabled == true && reason == ProjectSurface.noConversation && kept.contains("Offline note."),
            detail: "send disabled \(String(describing: disabled)); reason \(reason); pending \(kept)")
    }

    /// Parity row 19: a fresh project surface of the same conversation shows the sent comments
    /// with their replies and states; the asked question opens with its latest answer.
    func reopen(link: @escaping () -> ProjectReviewLink?) async -> Verification.Check {
        let fresh = ProjectSurface(state: state, platform: CheckRunner.platform(), stateDirectory: stateDirectory)
        fresh.reviewLink = link
        fresh.live = true
        let panel = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 820, height: 760),
                                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.contentView = fresh
        panel.orderFrontRegardless()
        defer { fresh.close(); panel.close() }
        let shown = await fresh.show(ProjectSubject(root: fixture.root, view: .changes, path: CodeReviewSample.controller, compare: .uncommitted))
        func js(_ body: String) async -> Any? { try? await fresh.page.callJavaScript(body, arguments: [:], contentWorld: .page) }
        let deadline = Date().addingTimeInterval(5)
        var found: [String: Any] = [:]
        while Date() < deadline {
            found = await js("""
                const asks = window.projectReview?.asks() ?? [], sent = window.projectReview?.sent() ?? [];
                const answered = asks.find(a => a.messages?.some(m => (m.detail ?? '').includes('step58 too')));
                return { asks: asks.length, answered: !!answered, sent: sent.length, open: sent.filter(r => r.commentState === 'open').length };
                """) as? [String: Any] ?? [:]
            if found["answered"] as? Bool == true, (found["sent"] as? Int ?? 0) > 0 { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return .init(name: "code-comments-reopen-shows-replies", pass: shown && found["answered"] as? Bool == true && (found["open"] as? Int ?? 0) > 0,
                     detail: "shown \(shown); \(found)")
    }

    /// Accepted design point 1: the card, the tray and the state control of the project page take
    /// the document page's classes and colours, in light and dark.
    func sameLook() async -> Verification.Check {
        await showChanges(CodeReviewSample.controller)
        _ = await press("\(Self.row("new", 20)) button.code-mark")
        _ = await wait(seconds: 2) { await self.cardState()["open"] as? Bool == true }
        // Each element with the chain of its ancestors below #askcard (or the tray), so that the
        // document page rebuilds the same context inside its own card.
        let probe = """
            const look = e => { const s = getComputedStyle(e); return { bg: s.backgroundColor, fg: s.color, border: s.borderTopColor }; };
            const describe = (e, root) => {
                if (!e) return null;
                const chain = []; for (let n = e; n && n !== root; n = n.parentElement)
                    chain.unshift({ tag: n.tagName.toLowerCase(), cls: [...n.classList].filter(c => !c.startsWith('code-')).join(' ') });
                return { root: root.id, chain, cls: [...e.classList].filter(c => !c.startsWith('code-')).sort().join(' '), ...look(e) };
            };
            const card = document.getElementById('askcard'), tray = document.getElementById('ask-batch-tray');
            return { card: describe(card, card), tray: describe(tray, tray), state: describe(card.querySelector('.comment-state'), card) };
            """
        let documentView = container.document.model.page.webView
        var results: [String] = []
        var pass = true
        for dark in [false, true] {
            await appearance(dark: dark)
            let projectLook = await js(probe) as? [String: Any] ?? [:]
            let documentLook = (try? await documentView.callAsyncJavaScript("""
                const out = {};
                for (const [k, v] of Object.entries(look)) {
                    const root = v && document.getElementById(v.root); if (!root) { out[k] = null; continue; }
                    // The project page shows its tray and card; the document page shows them the same way here.
                    const hidden = root.hidden; root.hidden = false;
                    let parent = root, top = null;
                    for (const link of v.chain) { const n = document.createElement(link.tag); n.className = link.cls; parent.append(n); top ??= n; parent = n; }
                    const s = getComputedStyle(parent);
                    out[k] = { root: v.root, chain: v.chain, cls: v.cls, bg: s.backgroundColor, fg: s.color, border: s.borderTopColor };
                    top?.remove(); root.hidden = hidden;
                }
                return out;
                """, arguments: ["look": projectLook], in: nil, contentWorld: .page)) as? [String: Any] ?? [:]
            let same = ["card", "tray", "state"].allSatisfy { key in
                guard let a = projectLook[key] as? [String: Any], let b = documentLook[key] as? [String: Any], !(a["cls"] as? String ?? "").isEmpty else { return false }
                return ["bg", "fg", "border"].allSatisfy { (a[$0] as? String) == (b[$0] as? String) }
            }
            pass = pass && same
            results.append("\(dark ? "dark" : "light"): project \(projectLook) document \(documentLook)")
        }
        await appearance(dark: false)
        _ = await press("#askcard [data-action=\"dismiss\"]")
        return .init(name: "code-comments-same-look", pass: pass, detail: results.joined(separator: "; "))
    }
}
#endif
