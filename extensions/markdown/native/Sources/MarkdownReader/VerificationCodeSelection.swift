#if READER_CHECKS
import AppKit

/// Right-click behaviour of the project page: a code selection survives a secondary click on any
/// of its words, and the card's message field has the reader's field menu.
extension ProjectCheckSession {
    func selectionAndFieldChecks() async -> [Verification.Check] {
        [await rightClickKeepsSelection(), await fieldMenu()]
    }

    func rightClickKeepsSelection() async -> Verification.Check {
        let row = Self.row("new", 10), next = Self.row("new", 11)
        let line = CodeReviewSample.newLine10 as NSString
        let start = line.range(of: "step7").location, end = line.range(of: "{").location - 1
        let words: [(String, Int)] = [("first", start + 2), ("middle", line.range(of: "number").location + 2), ("last", end - 2)]
        var notes: [String] = []
        var pass = true
        func firstRect() async -> NSPoint? {
            guard let p = await js("const s = getSelection(); if (!s.rangeCount) return []; const r = [...s.getRangeAt(0).getClientRects()].filter(r => r.width > 2)[0]; return r ? [r.left + r.width / 2, r.top + r.height / 2] : [];") as? [Double], p.count == 2 else { return nil }
            return windowPoint(p[0], p[1])
        }
        func attempt(_ label: String, from: (row: String, offset: Int), to: (row: String, offset: Int), click: (row: String, offset: Int)?) async {
            let selected = await selectText(from: from, to: to)
            let at: NSPoint? = if let click { await textPoint(click.row, offset: click.offset, end: false) } else { await firstRect() }
            guard let point = at else { pass = false; notes.append("\(label): no point"); return }
            let prevented = await rightClick(at: point)
            let live = await text("return getSelection().toString();")
            let items = await menuItems()
            CheckRunner.checkPasteboard.clearContents()
            _ = await choose("copyLocation")
            _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
            let copied = CheckRunner.checkPasteboard.string(forType: .string) ?? ""
            _ = await selectText(from: from, to: to)
            _ = await rightClick(at: point)
            _ = await choose("ask")
            _ = await wait(seconds: 2) { await self.cardState()["open"] as? Bool == true }
            let quote = await text("return document.querySelector('#askcard .ask-body .quote pre')?.textContent ?? '';")
            _ = await press("#askcard [data-action=\"dismiss\"]")
            let ok = !selected.isEmpty && prevented && live == selected && items.contains("ask") && copied.contains("\n\(selected)\n```") && quote == selected
            pass = pass && ok
            notes.append("\(label): selected [\(selected)], after right-click [\(live)], menu \(items), copied whole \(copied.contains("\n\(selected)\n```")), card quote [\(quote)]")
        }
        for (label, offset) in words { await attempt("\(label) word", from: (row, start), to: (row, end), click: (row, offset)) }
        await attempt("first word of two lines", from: (row, start), to: (next, end), click: (row, start + 2))
        let seven = line.range(of: "7;").location
        await attempt("one-character first token", from: (row, seven), to: (next, end), click: nil)
        // Rows of both sides are copied in a diff fence, as the message to the agent fences them.
        _ = await selectText(from: (Self.row("old", 10), start), to: (row, end))
        if let point = await firstRect() { _ = await rightClick(at: point) }
        CheckRunner.checkPasteboard.clearContents()
        _ = await choose("copyLocation")
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        let both = CheckRunner.checkPasteboard.string(forType: .string) ?? ""
        let diffFence = both.contains("of Uncommitted\n```diff\n-")
        pass = pass && diffFence
        notes.append("both sides copied in a diff fence \(diffFence) [\(both.prefix(200))]")
        return .init(name: "code-right-click-keeps-the-selection", pass: pass, detail: notes.joined(separator: "; "))
    }

    func fieldMenu() async -> Verification.Check {
        _ = await rightClickRow(Self.row("new", 14))
        _ = await choose("commentLine")
        let typed = await typeInCard("xyz")
        guard let p = await js("""
            const f = document.querySelector('#askcard .composer textarea'); if (!f) return [];
            const r = f.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
            let zoom = 1; for (let n = f; n; n = n.parentElement) zoom *= parseFloat(getComputedStyle(n).zoom) || 1;
            return [[x, y], [x * zoom, y * zoom], [x / zoom, y / zoom]].find(([a, b]) => document.elementFromPoint(a, b) === f) ?? [];
            """) as? [Double], p.count == 2 else {
            return .init(name: "code-card-field-menu", pass: false, detail: "no field")
        }
        let prevented = await rightClick(at: windowPoint(p[0], p[1]))
        let items = await menuItems()
        CheckRunner.checkPasteboard.clearContents()
        CheckRunner.checkPasteboard.setString("Pasted.", forType: .string)
        let chose = await choose("paste")
        let field = "return document.querySelector('#askcard .composer textarea')?.value ?? '';"
        let pasted = await wait(seconds: 2) { (await self.text(field)).hasSuffix("Pasted.") }
        let value = await text(field)
        await key(53, "\u{1b}")
        let four = items.map { $0.replacingOccurrences(of: "!", with: "") } == ["cut", "copy", "paste", "selectAll"]
        let pass = typed && prevented && four && chose && pasted
        return .init(name: "code-card-field-menu", pass: pass,
            detail: "typed \(typed); prevented \(prevented); menu \(items); paste chosen \(chose) → [\(value)]")
    }
}
#endif
