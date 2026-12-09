import AppKit
import ReaderFeature

/// Page steps that the checks share for the Read and Source surfaces. Source is one native text
/// field over a highlight layer; its offsets here are display offsets, where each line break is
/// one unit, as in the field's own value.
extension Context {
    /// Opens Source by the page command that a host with the Source editor maps to it.
    @discardableResult
    func openSource(_ model: ReaderModel) async -> Bool {
        await model.sendCommand("toggleLock", args: ["lock": "writing"])
        return await wait(seconds: 3) { await surfaceShown(model) == "source" }
    }

    /// Returns to Read by the same page command.
    @discardableResult
    func closeSource(_ model: ReaderModel) async -> Bool {
        await model.sendCommand("toggleLock", args: ["lock": "reading"])
        return await wait(seconds: 3) { await surfaceShown(model) == "read" }
    }

    /// The surface that the page reports: "read", "source", or empty for a host without Source.
    func surfaceShown(_ model: ReaderModel) async -> String {
        await js(model, "return document.getElementById('app')?.dataset.surface ?? '';") as? String ?? ""
    }

    /// Selects the `occurrence`th `text` in the Source field, or places the caret after it.
    @discardableResult
    func selectInSource(_ model: ReaderModel, _ text: String, occurrence: Int = 1, caretAfter: Bool = false) async -> Bool {
        await js(model, """
        const f = document.getElementById('source-input');
        if (!f || document.getElementById('source').hidden) return false;
        let at = -1;
        for (let seen = 0; seen < occurrence; seen++) { at = f.value.indexOf(text, at + 1); if (at < 0) return false; }
        const start = caretAfter ? at + text.length : at, end = at + text.length;
        f.focus();
        f.setSelectionRange(start, end);
        document.dispatchEvent(new Event('selectionchange'));
        await new Promise(r => setTimeout(r, 120));
        return f.selectionStart === start && f.selectionEnd === end;
        """, ["text": text, "occurrence": occurrence, "caretAfter": caretAfter]) as? Bool == true
    }

    /// Types `text` after the first `anchor` in the Source field as the field's own input events.
    func typeInSource(_ model: ReaderModel, after anchor: String, _ text: String) async -> Bool {
        guard await selectInSource(model, anchor, caretAfter: true) else { return false }
        return await js(model, """
        const f = document.getElementById('source-input');
        const typed = document.execCommand('insertText', false, text);
        await new Promise(r => setTimeout(r, 60));
        return typed && document.activeElement === f;
        """, ["text": text]) as? Bool == true
    }

    /// The Source field's text and selected text.
    func sourceField(_ model: ReaderModel) async -> (value: String, selected: String) {
        let value = await js(model, "const f = document.getElementById('source-input'); return f ? [f.value, f.value.slice(f.selectionStart, f.selectionEnd)] : [];") as? [String] ?? []
        return (value.first ?? "", value.count == 2 ? value[1] : "")
    }

    /// The client rectangle [left, top, right, bottom] of the `occurrence`th `text` in Source,
    /// measured on the highlight layer, which shares the field's metrics and scroll.
    /// With `whole`, the rectangle bounds every line of the text; otherwise it is the first line's.
    func sourceRect(_ model: ReaderModel, _ text: String, occurrence: Int = 1, whole: Bool = false) async -> [Double] {
        await js(model, """
        const f = document.getElementById('source-input'), layer = document.getElementById('source-highlight');
        if (!f || !layer) return [];
        let at = -1;
        for (let seen = 0; seen < occurrence; seen++) { at = f.value.indexOf(text, at + 1); if (at < 0) return []; }
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        let node, offset = 0, start = null, end = null;
        while ((node = walker.nextNode())) {
          const length = node.data.length;
          if (!start && at < offset + length) start = [node, at - offset];
          if (start && at + text.length <= offset + length) { end = [node, at + text.length - offset]; break; }
          offset += length;
        }
        if (!start || !end) return [];
        const range = document.createRange(); range.setStart(...start); range.setEnd(...end);
        const r = (whole ? null : range.getClientRects()[0]) ?? range.getBoundingClientRect();
        return [r.left, r.top, r.right, r.bottom];
        """, ["text": text, "occurrence": occurrence, "whole": whole]) as? [Double] ?? []
    }

    /// Delivers the next document envelopes without the Source capability, as an older native
    /// host does after an in-place app replacement loads the new page.
    func withholdSourceCapability(_ model: ReaderModel) async -> Bool {
        await js(model, """
        const receive = reader.receive;
        reader.receive = (m) => {
          if (m && m.type === 'document' && 'sourceEditor' in m) { m = { ...m }; delete m.sourceEditor; }
          return receive(m);
        };
        return true;
        """) as? Bool == true
    }
}

extension Context {
    /// Opens Source and selects a whole paragraph there: one 160 px below the field's top, or one
    /// that ends just above its bottom edge. The result is the selection's [top, bottom, left,
    /// right], the field's scroll and the selected text, as the Read probe of the same check gives.
    func sourceSelection(_ model: ReaderModel, nearBottom: Bool) async -> [Any] {
        guard await openSource(model) else { return [] }
        let paragraph = await js(model, """
        const f = document.getElementById('source-input');
        const lines = f.value.split('\\n').filter(l => l.startsWith('Paragraph '));
        return lines[nearBottom ? 30 : 20] ?? '';
        """, ["nearBottom": nearBottom]) as? String ?? ""
        let first = await sourceRect(model, paragraph, whole: true)
        guard first.count == 4 else { return [] }
        _ = await js(model, """
        const f = document.getElementById('source-input'), box = f.getBoundingClientRect();
        f.scrollTop += nearBottom ? rect[3] - box.bottom + 40 : rect[1] - box.top - 160;
        await new Promise(r => setTimeout(r, 120));
        return true;
        """, ["rect": first, "nearBottom": nearBottom])
        guard await selectInSource(model, paragraph) else { return [] }
        let rect = await sourceRect(model, paragraph, whole: true)
        let scroll = await js(model, "return document.getElementById('source-input').scrollTop;") as? Double ?? -1
        guard rect.count == 4 else { return [] }
        return [rect[1], rect[3], rect[0], rect[2], scroll, paragraph]
    }
}
