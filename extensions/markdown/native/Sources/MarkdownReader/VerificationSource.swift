import AppKit
import CryptoKit
import EditorFeature
import MarkdownCore
import ReaderFeature
import WebKit

/// The Read and Source journey of the bundled page with real key and mouse events, in an offscreen
/// panel that never takes the person's focus. Destination bytes are read from disk outside the
/// page and the native mirror. Saving a stored document needs the bundled writer, so run this mode
/// from an installed app bundle.
@MainActor
struct SourceVerification {
    let windows: WindowManager
    let images: URL?

    func run(output: String?) async -> Int32 {
        let workspace = FileManager.default.temporaryDirectory.appendingPathComponent("markdown-reader-source-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: workspace) }
        var checks: [Verification.Check] = []
        var keep: [NSWindow] = []
        PlaceLineProbe.findings = []
        SourceLayerProbe.reset()
        OverflowProbe.start(mode: "source-check", images: images)
        do {
            if let images { try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true) }
            let store = try VerifyStore(root: workspace.appendingPathComponent("store"))
            let context = Context(windows: windows, workspace: workspace, store: store)
            checks += await context.sourceJourney(images: images, keep: &keep)
            checks.append(await context.sourceAlignment(keep: &keep))
            checks.append(await context.capturedSourceCopy(keep: &keep))
            checks.append(await context.localFileExplicitSave(keep: &keep))
            checks.append(await context.copyPath(images: images, keep: &keep))
            _ = await context.narrowFileName(keep: &keep)
            checks.append(await context.placeLineClearsTheText(keep: &keep))
            checks.append(await context.typingAtStarts(keep: &keep))
            checks.append(await context.typingCost(keep: &keep))
            checks.append(await context.otherVersionRefused(images: images, keep: &keep))
            checks.append(await context.zoomKeysAndRow(zoom: windows.zoom, keep: &keep))
            checks.append(await context.zoomKeepsReadingPosition(zoom: windows.zoom, keep: &keep))
            await context.zoomReviewDocument(keep: &keep)
        } catch {
            checks.append(.init(name: "setup", pass: false, detail: String(describing: error)))
        }
        for window in keep { window.close() }
        checks.append(PlaceLineProbe.check)
        checks.append(SourceLayerProbe.check)
        checks.append(SourceLayerProbe.geometryCheck)
        checks.append(OverflowProbe.finish())
        let pass = checks.allSatisfy(\.pass)
        CheckRunner.emit(["pass": pass, "macOS": ProcessInfo.processInfo.operatingSystemVersionString,
                          "checks": checks.map(\.json)], to: output)
        return pass ? 0 : 1
    }
}

/// Real input to an offscreen panel that WebKit treats as key, as in the existing real-input checks.
@MainActor
struct PageInput {
    let window: NSWindow
    let model: ReaderModel
    let context: Context

    func key(_ code: UInt16, _ characters: String, flags: NSEvent.ModifierFlags = []) async {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) else { continue }
            if type == .keyDown, window.performKeyEquivalent(with: event) || NSApp.mainMenu?.performKeyEquivalent(with: event) == true { continue }
            window.sendEvent(event)
        }
        _ = await context.js(model, "await new Promise(r => setTimeout(r, 40)); return true;")
    }

    func type(_ text: String) async {
        for character in text { await key(0, String(character)) }
        _ = await context.js(model, "await new Promise(r => setTimeout(r, 120)); return true;")
        await SourceLayerProbe.run(context, model, "typed \(text.debugDescription)")
    }

    func command(_ code: UInt16, _ character: String) async { await key(code, character, flags: [.command]) }

    func click(selector: String) async -> Bool {
        let rect = await context.js(model, "const e = document.querySelector(s); if (!e || e.hidden) return []; const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.width];", ["s": selector]) as? [Double] ?? []
        guard rect.count == 3, rect[2] > 0 else { return false }
        await click(x: rect[0], y: rect[1])
        return true
    }

    func click(x: Double, y: Double) async {
        let view = model.page.webView
        let point = view.convert(NSPoint(x: x, y: view.isFlipped ? y : view.bounds.height - y), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0) else { continue }
            NSApp.sendEvent(event)
            _ = await context.js(model, "await new Promise(r => setTimeout(r, 60)); return true;")
        }
        _ = await context.js(model, "await new Promise(r => setTimeout(r, 120)); return true;")
    }
}

extension Context {
    static let sourceFixture: String = {
        let wrap = (1...40).map { "word\($0)" }.joined(separator: " ")
        return "---\ntitle: Source check\n---\n\n# Source check\r\n\r\nFirst paragraph with *emphasis*, **strong**, `code`, and a [link](https://example.com).\r\n\r\n"
            + "- item one\r- item two\n  1. nested\n\n> quoted line\n\n```swift\nlet value = 42 // answer\n```\n\n"
            + "| a | b |\n|---|---|\n| 1 | 2 |\n\nWide 漢字かな and emoji 👩‍💻🇦🇺 on a line that wraps \(wrap)\n\n\tTabbed line\n\n"
            + (1...24).map { "## Section \($0)\n\nParagraph \($0) keeps the page long enough to scroll." }.joined(separator: "\n\n") + "\n"
    }()

    /// A stored revision that the bundled TypeScript writer also accepts: its pointer and record
    /// carry canonical millisecond UTC timestamps.
    @discardableResult
    func writeStored(_ id: String, revision: Int, source: String, kind: String = "published") throws -> URL {
        let directory = try store.write(id, revision: revision, source: source, kind: kind,
                                        references: ["state": "inspected", "truncated": false, "omitted": 0, "items": [] as [Any]])
        let stamp = String(format: "2026-11-13T00:%02d:%02d.000Z", revision / 60 % 60, revision % 60)
        for file in [directory.appendingPathComponent("revision.json"), directory.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("document.json")] {
            guard var json = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any] else { continue }
            json["createdAt"] = "2026-11-13T00:00:00.000Z"
            json["title"] = "Check"
            if json["updatedAt"] != nil { json["updatedAt"] = stamp }
            else { json["contentOrigin"] = ["kind": "editor", "capturedAt": "2026-11-13T00:00:00.000Z"] }
            try JSONSerialization.data(withJSONObject: json).write(to: file, options: .atomic)
        }
        return directory
    }

    func storeBytes(_ id: String) -> (revision: Int, bytes: Data?) {
        let pointer = store.root.appendingPathComponent("documents/\(id)/document.json")
        guard let data = try? Data(contentsOf: pointer), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let revision = json["revision"] as? Int else { return (0, nil) }
        return (revision, try? Data(contentsOf: store.root.appendingPathComponent("documents/\(id)/revisions/\(revision)/source.md")))
    }

    func capture(_ model: ReaderModel, _ images: URL?, _ name: String) async -> String {
        await PlaceLineProbe.run(model.page.webView, "capture " + name)
        guard let images else { return "" }
        _ = await js(model, CheckRunner.settleFrame)
        let configuration = WKSnapshotConfiguration()
        let bounds = model.page.webView.bounds
        configuration.rect = bounds
        configuration.snapshotWidth = NSNumber(value: bounds.width)
        guard let image = try? await model.page.webView.takeSnapshot(configuration: configuration),
              let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else { return "\(name): not captured" }
        let url = images.appendingPathComponent(name + ".png")
        do { try png.write(to: url); return url.lastPathComponent } catch { return "\(name): \(error)" }
    }

    func pageSurface(_ model: ReaderModel) async -> [String] {
        await js(model, """
        const app = document.getElementById('app'), status = document.querySelector('[data-role="status"]');
        return [app?.dataset.surface ?? '', status?.dataset.dirty ?? '', status?.dataset.state ?? '', (status?.textContent ?? '').trim(), [...document.querySelectorAll('[data-role="notice"], .toast, [data-role="toast"]')].map(n => n.textContent.trim()).filter(Boolean).join(' | ')];
        """) as? [String] ?? []
    }

    func appearance(_ window: NSWindow, dark: Bool, _ model: ReaderModel) async {
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        NSApp.appearance = window.appearance
        _ = await js(model, "await new Promise(r => setTimeout(r, 250)); return true;")
    }

    /// The person's journey on a stored document: Read, Source, typing, no write without Save,
    /// Save, an agent edit, an outside revision, close and recovery.
    func sourceJourney(images: URL?, keep: inout [NSWindow]) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        let original = Self.sourceFixture
        let id = VerifyStore.newId()
        do {
            try writeStored(id, revision: 1, source: original)
            let state = ReadingStateStore(directory: nil)
            let drafts = workspace.appendingPathComponent("source-drafts")
            let model = ReaderModel(reference: store.reference(id), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: drafts)
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 820, height: 760, focused: true)
            keep.append(window)
            await appearance(window, dark: false, model)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            window.makeFirstResponder(model.page.webView)
            let input = PageInput(window: window, model: model, context: self)

            // Read: clean paper; a click on text makes nothing editable and changes nothing.
            let readStart = await pageSurface(model)
            let paragraph = await js(model, "const p = [...document.querySelectorAll('[data-role=\"document\"] p')].find(p => p.textContent.includes('First paragraph')); if (!p) return []; const r = p.getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2];") as? [Double] ?? []
            if paragraph.count == 2 { await input.click(x: paragraph[0], y: paragraph[1]) }
            let noEditable = await js(model, "return !document.querySelector('#doc [contenteditable]');") as? Bool == true
            let readImage = await capture(model, images, "read-light")
            // The page menu of Read: reading actions and one Edit in Source.
            let menu = await js(model, """
            const p = [...document.querySelectorAll('[data-role="document"] p')].find(p => p.textContent.includes('First paragraph'));
            const range = document.createRange(); range.selectNodeContents(p);
            getSelection().removeAllRanges(); getSelection().addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
            const r = p.getBoundingClientRect();
            p.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 40, clientY: r.top + r.height / 2 }));
            const m = document.querySelector('[data-role="context-menu"]');
            return m.hidden ? [] : [...m.querySelectorAll('.item')].map(i => i.dataset.id);
            """) as? [String] ?? []
            let menuImage = await capture(model, images, "read-context-menu-light")
            _ = await js(model, "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); getSelection().removeAllRanges(); return true;")
            let menuOK = menu.filter { $0 == "editInSource" }.count == 1 && !menu.contains("cut") && !menu.contains("paste")
            await appearance(window, dark: true, model)
            let readDark = await capture(model, images, "read-dark")
            await appearance(window, dark: false, model)
            await PlaceLineProbe.run(model.page.webView, "step read-is-clean-paper")
            checks.append(.init(name: "read-is-clean-paper", pass: readStart.first == "read" && noEditable && menuOK && storeBytes(id).revision == 1,
                detail: "surface \(readStart); click made nothing editable \(noEditable); page menu \(menu); images \(readImage) \(menuImage) \(readDark)"))

            // Position kept: scroll Read to a section, switch with Cmd+E, compare the top line of Source.
            _ = await js(model, "const h = [...document.querySelectorAll('[data-role=\"document\"] h2')].find(h => h.textContent.trim() === 'Section 12'); h?.scrollIntoView({ block: 'start' }); await new Promise(r => setTimeout(r, 300)); return true;")
            await input.command(14, "e")
            let switched = await wait(seconds: 3) { await pageSurface(model).first == "source" }
            // Source opens with the caret on the passage that was at the top of Read, scrolled to the top.
            let topLine = await js(model, """
            const f = document.getElementById('source-input'); if (!f) return '';
            const at = f.selectionStart, start = f.value.lastIndexOf('\\n', at - 1) + 1, end = f.value.indexOf('\\n', start);
            const nearTop = f.scrollTop > 0 && f.scrollTop < f.scrollHeight;
            return (nearTop ? '' : 'not scrolled: ') + f.value.slice(start, end < 0 ? undefined : end);
            """) as? String ?? ""
            let focused = await js(model, "return document.activeElement?.id ?? '';") as? String ?? ""
            let sourceImage = await capture(model, images, "source-light")
            await appearance(window, dark: true, model)
            let sourceDark = await capture(model, images, "source-dark")
            await appearance(window, dark: false, model)
            await input.command(14, "e")
            let backToRead = await wait(seconds: 3) { await pageSurface(model).first == "read" }
            // The first heading a person sees: below the bar and the place line, not behind them.
            let readTop = await js(model, "const chrome = Math.max(...[document.querySelector('.bar'), document.getElementById('place-line')].filter(e => e && !e.hidden).map(e => e.getBoundingClientRect().bottom)); const d = [...document.querySelectorAll('[data-role=\"document\"] h2')].map(h => [h.textContent.trim(), h.getBoundingClientRect()]).filter(x => x[1].bottom > chrome && x[1].top < 300); return d.length ? d[0][0] : '';") as? String ?? ""
            let positionKept = topLine.contains("Section 12") && readTop == "Section 12"
            await PlaceLineProbe.run(model.page.webView, "step source-switch-keeps-position")
            checks.append(.init(name: "source-switch-keeps-position", pass: switched && focused == "source-input" && backToRead && positionKept,
                detail: "Cmd+E to Source \(switched), focus '\(focused)', top Source text '\(topLine)', back to Read \(backToRead), Read top heading '\(readTop)'; images \(sourceImage) \(sourceDark)"))

            // Typing in Source changes only the draft; idle time, blur and a view switch write nothing.
            await input.command(14, "e")
            _ = await wait(seconds: 3) { await pageSurface(model).first == "source" }
            let anchor = "First paragraph with"
            let display = original.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            let caret = (display as NSString).range(of: anchor).location + (anchor as NSString).length
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(at, at); return true;", ["at": caret])
            await input.type(" typed")
            let expected = original.replacingOccurrences(of: anchor, with: anchor + " typed")
            let mirrored = await wait(seconds: 5) { Data(model.source.utf8) == Data(expected.utf8) }
            let dirtyState = await pageSurface(model)
            let unsavedImage = await capture(model, images, "source-unsaved-light")
            _ = await js(model, "await new Promise(r => setTimeout(r, 1500)); document.getElementById('b-read')?.focus(); return true;")
            await input.command(14, "e"); await input.command(14, "e")
            _ = await js(model, "await new Promise(r => setTimeout(r, 900)); return true;")
            let untouched = storeBytes(id)
            let noWrite = untouched.revision == 1 && untouched.bytes == Data(original.utf8)
            await PlaceLineProbe.run(model.page.webView, "step source-typing-writes-only-the-draft")
            checks.append(.init(name: "source-typing-writes-only-the-draft", pass: mirrored && noWrite && dirtyState.element(1) == "true" && dirtyState.element(3) == "Edited, not saved",
                detail: "exact mirror with CR, LF and CRLF outside the edit \(mirrored); after idle, blur and two view switches the store holds revision \(untouched.revision), original bytes \(noWrite); status \(dirtyState); image \(unsavedImage)"))

            // Cmd+S saves once; the bytes on disk are exact.
            _ = await js(model, "document.getElementById('source-input').focus(); return true;")
            await input.command(1, "s")
            let saved = await wait(seconds: 8) { storeBytes(id).revision == 2 }
            let savedBytes = storeBytes(id)
            let savedExact = savedBytes.bytes == Data(expected.utf8)
            let savedState = await wait(seconds: 3) { await pageSurface(model).element(1) == "false" } ? await pageSurface(model) : await pageSurface(model)
            let savedImage = await capture(model, images, "source-saved-light")
            await PlaceLineProbe.run(model.page.webView, "step explicit-save-writes-exact-bytes")
            checks.append(.init(name: "explicit-save-writes-exact-bytes", pass: saved && savedExact && savedState.element(1) == "false",
                detail: "Cmd+S wrote revision \(savedBytes.revision), bytes exact \(savedExact); status \(savedState); image \(savedImage)"))

            // An agent edit while Source is open: applied as its own change, the held passage refused, no save.
            guard let editor = surface.workspace, let document = editor.active else { throw CheckRunner.CheckError.unavailable("No draft after Save.") }
            func agent(_ old: String, _ new: String) async -> LiveResult {
                let text = document.text.source as NSString, range = text.range(of: old)
                return await editor.handleLive(LiveCommand(requestId: UUID().uuidString, workspace: editor.id.uuidString,
                    document: editor.liveDocumentID.uuidString, op: "apply", operationId: UUID().uuidString,
                    baseGeneration: document.text.generation, baseDigest: Digest.sha256(Data(document.text.source.utf8)),
                    edits: [LiveTextEdit(start: range.location, end: NSMaxRange(range), expected: old, replacement: new)]))
            }
            let typedCaret = (expected.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n") as NSString).range(of: "typed").location
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(at, at + 5); document.dispatchEvent(new Event('selectionchange')); await new Promise(r => setTimeout(r, 250)); return true;", ["at": typedCaret])
            let heldResult = await agent("with typed", "with agent")
            let farResult = await agent("Paragraph 20 keeps", "Paragraph 20 now keeps")
            let agentShown = await wait(seconds: 3) { await js(model, "return document.getElementById('source-input').value.includes('Paragraph 20 now keeps');") as? Bool == true }
            // The change arrives with its own notice: Show changes and Undo for that operation.
            let agentMarked = await js(model, "return [...document.querySelectorAll('[data-role=\"notice\"]')].some(n => n.textContent.includes('The agent changed') && n.textContent.includes('Undo'));") as? Bool == true
            let afterAgent = storeBytes(id)
            let agentState = await pageSurface(model)
            let agentImage = await capture(model, images, "source-agent-edit-light")
            await PlaceLineProbe.run(model.page.webView, "step agent-edit-in-source-stays-unsaved")
            checks.append(.init(name: "agent-edit-in-source-stays-unsaved", pass: heldResult.status == "busy" && farResult.status == "applied" && agentShown && agentMarked && afterAgent.revision == 2 && agentState.element(1) == "true",
                detail: "edit over the person's passage \(heldResult.status) \(heldResult.message ?? ""); distant edit \(farResult.status) \(farResult.message ?? ""), shown \(agentShown), marked \(agentMarked); store revision \(afterAgent.revision); status \(agentState); image \(agentImage)"))

            // An outside revision while edits are unsaved is a visible conflict; nothing is overwritten.
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); return true;")
            await input.type("Z")
            // The outside revision ends the document differently, where the person just typed.
            let outside = expected + "Outside tail.\n"
            try writeStored(id, revision: 3, source: outside)
            let conflict = await wait(seconds: 8) { await pageSurface(model).element(2) == "conflict" }
            let conflictState = await pageSurface(model)
            let conflictImage = await capture(model, images, "source-conflict-light")
            let outsideKept = storeBytes(id).bytes == Data(outside.utf8) && storeBytes(id).revision == 3
            await PlaceLineProbe.run(model.page.webView, "step outside-revision-is-a-visible-conflict")
            checks.append(.init(name: "outside-revision-is-a-visible-conflict", pass: conflict && outsideKept && document.session.isDirty,
                detail: "conflict \(conflict), status \(conflictState), outside revision kept \(outsideKept), draft unsaved \(document.session.isDirty); image \(conflictImage)"))

            // Close writes nothing; the retained draft reopens as unsaved text against the destination.
            let draftSource = document.text.source
            let closed = await editor.prepareToClose()
            let afterClose = storeBytes(id)
            let retained = try? await editor.drafts.load(id: document.session.record.id, branch: document.session.record.branch)
            await editor.closeViews()
            await model.close()
            let reopened = retained.map { $0.resumed() }
            let recovered = reopened.map { $0.source == draftSource && $0.savedSource != $0.source } ?? false
            await PlaceLineProbe.run(model.page.webView, "step close-writes-nothing-and-recovers")
            checks.append(.init(name: "close-writes-nothing-and-recovers", pass: closed && afterClose.revision == 3 && afterClose.bytes == Data(outside.utf8) && recovered,
                detail: "close confirmed \(closed); store revision \(afterClose.revision), outside bytes kept \(afterClose.bytes == Data(outside.utf8)); reopened draft holds the unsaved text \(recovered)"))
        } catch {
            checks.append(.init(name: "source-journey", pass: false, detail: String(describing: error)))
        }
        return checks
    }

    /// The highlight layer and the native field share metrics, wrapping and scroll, on hard text and a 2 MiB source.
    func sourceAlignment(keep: inout [NSWindow]) async -> Verification.Check {
        let name = "source-highlight-matches-the-field"
        do {
            let line = "Wide 漢字かな emoji 👩‍💻🇦🇺 tab\there " + String(repeating: "long-line-without-breaks", count: 40)
            var big = Self.sourceFixture
            let filler = (1...400).map { "Paragraph \($0) with *emphasis* and `code` " + String(repeating: "text ", count: 20) }.joined(separator: "\n\n")
            while big.utf8.count < 2 * 1024 * 1024 - 80_000 { big += "\n\n" + filler }
            big += "\n\n" + line + "\n"
            let file = workspace.appendingPathComponent("alignment.md")
            try Data(big.utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: file.path), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("alignment-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 700, height: 760, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            window.makeFirstResponder(model.page.webView)
            await model.sendCommand("showSource")
            _ = await wait(seconds: 8) { await pageSurface(model).first == "source" }
            let input = PageInput(window: window, model: model, context: self)
            func measure() async -> [String: Any] {
                await js(model, """
                const f = document.getElementById('source-input'), h = document.getElementById('source-highlight');
                if (!f || !h) return { missing: true };
                const a = getComputedStyle(f), b = getComputedStyle(h);
                const keys = ['fontFamily','fontSize','fontWeight','lineHeight','letterSpacing','wordSpacing','tabSize','whiteSpace','wordBreak','overflowWrap','paddingTop','paddingLeft','paddingRight','borderTopWidth','borderLeftWidth','boxSizing','textIndent','fontVariantLigatures','fontKerning'];
                const differ = keys.filter(k => a[k] !== b[k]).map(k => `${k}: ${a[k]} | ${b[k]}`);
                const text = h.textContent.replace(/\\n$/, '') === f.value.replace(/\\n$/, '');
                const fr = f.getBoundingClientRect(), hr = h.getBoundingClientRect();
                f.scrollTop = Math.floor(f.scrollHeight * 0.6); f.dispatchEvent(new Event('scroll'));
                await new Promise(r => setTimeout(r, 120));
                const scrollMatch = Math.abs((h.scrollTop || 0) - f.scrollTop) < 1 || Math.abs(-parseFloat((getComputedStyle(h.firstElementChild ?? h).transform.split(',')[5] ?? '0')) - f.scrollTop) < 1;
                const sec = document.getElementById('source').getBoundingClientRect(), fra = f.parentElement.getBoundingClientRect();
                return { differ, text, heights: [f.scrollHeight, h.scrollHeight], widths: [fr.width, hr.width, f.clientWidth, h.clientWidth], boxes: [sec.top, sec.height, fra.height, fr.height, hr.height, f.clientHeight, h.clientHeight, innerHeight].map(Math.round), scrollMatch, length: f.value.length };
                """) as? [String: Any] ?? [:]
            }
            let first = await measure()
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(f.value.length - 5, f.value.length - 5); return true;")
            let start = ContinuousClock.now
            await input.type("Q")
            let latency = ContinuousClock.now - start
            let second = await measure()
            let heights = first["heights"] as? [Double] ?? []
            // The field fills the window below the bar, so the text shows to the bottom edge.
            let boxes = first["boxes"] as? [Double] ?? []
            let fills = boxes.count == 8 && boxes[1] > 0 && abs(boxes[0] + boxes[1] - boxes[7]) < 2 && abs(boxes[3] - boxes[1]) < 2
            let pass = fills && (first["differ"] as? [String])?.isEmpty == true && first["text"] as? Bool == true
                && heights.count == 2 && abs(heights[0] - heights[1]) < 1 && first["scrollMatch"] as? Bool == true
                && second["text"] as? Bool == true
            await PlaceLineProbe.run(model.page.webView, "step sourceAlignment")
            await model.close()
            return .init(name: name, pass: pass, detail: "source \(big.utf8.count) bytes; first \(first); after typing (\(latency)) \(second)")
        } catch { return .init(name: name, pass: false, detail: String(describing: error)) }
    }

    /// The page's work for one typed key in Source at about 20 KB, 200 KB and 2 MiB: from the
    /// field's beforeinput to the end of the input handlers, plus the deferred work until the next
    /// timer turn. Real keys; the median of five.
    /// Real keys at the places where a chunk of the highlight layer starts: the document start, a
    /// paragraph start, the line after an opening fence, and the end. After each key the layer must
    /// draw exactly the text of the field.
    func typingAtStarts(keep: inout [NSWindow]) async -> Verification.Check {
        let name = "source-typing-at-chunk-starts"
        let original = "$ARGUMENTS opens the document.\n\nSecond paragraph here.\n\n```js\nconst a = 1\n```\n\nLast paragraph."
        do {
            let file = workspace.appendingPathComponent("starts.md")
            try Data(original.utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: file.path), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("starts-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 800, height: 700, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            window.makeFirstResponder(model.page.webView)
            await model.sendCommand("showSource")
            _ = await wait(seconds: 10) { await pageSurface(model).first == "source" }
            let input = PageInput(window: window, model: model, context: self)
            let before = SourceLayerProbe.failures.count, steps = SourceLayerProbe.steps
            var expected = original
            for (needle, typed) in [("$ARGUMENTS", "Edited from Config. "), ("Second", "New "), ("const", "x"), ("", "!")] {
                let at = needle.isEmpty ? (expected as NSString).length : (expected as NSString).range(of: needle).location
                _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(at, at); return true;", ["at": at])
                // One key at a time: each next key lands where the previous one moved the chunk start.
                for character in typed { await input.type(String(character)) }
                expected = (expected as NSString).replacingCharacters(in: NSRange(location: at, length: 0), with: typed)
            }
            let mirrored = await wait(seconds: 5) { model.source == expected }
            let failed = Array(SourceLayerProbe.failures.dropFirst(before))
            return .init(name: name, pass: mirrored && failed.isEmpty && SourceLayerProbe.steps - steps >= 25,
                detail: "\(SourceLayerProbe.steps - steps) keys compared, \(failed.count) with a layer that differs from the field; draft has the typed text \(mirrored). \(failed.prefix(4).joined(separator: "; "))")
        } catch {
            return .init(name: name, pass: false, detail: String(describing: error))
        }
    }

    func typingCost(keep: inout [NSWindow]) async -> Verification.Check {
        let name = "source-typing-cost"
        var rows: [String] = []
        var medium = Double.infinity
        for size in [20_000, 200_000, 2_000_000] {
            do {
                let paragraph = "Paragraph with *emphasis*, `code` and [a link](https://example.com) for typing cost.\n\n"
                var source = "# Cost\n\n```swift\nlet value = 42\n```\n\n"
                while source.utf8.count < size { source += paragraph }
                let file = workspace.appendingPathComponent("cost-\(size).md")
                try Data(source.utf8).write(to: file)
                let state = ReadingStateStore(directory: nil)
                let model = ReaderModel(reference: .file(path: file.path), platform: CheckRunner.platform(), state: state)
                let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("cost-\(size)-drafts"))
                defer { withExtendedLifetime(surface) {} }
                let window = CheckRunner.offscreenWindow(page: model.page, width: 800, height: 700, focused: true)
                keep.append(window)
                await model.open(origin: nil)
                try await CheckRunner.preparePageForCheck(model)
                window.makeFirstResponder(model.page.webView)
                await model.sendCommand("showSource")
                _ = await wait(seconds: 10) { await pageSurface(model).first == "source" }
                _ = await js(model, """
                const f = document.getElementById('source-input'); f.focus();
                const at = Math.floor(f.value.length / 2); f.setSelectionRange(at, at);
                window.costs = []; let t0 = 0;
                f.addEventListener('beforeinput', () => { t0 = performance.now(); }, true);
                window.addEventListener('input', () => {
                    const sync = performance.now() - t0;
                    setTimeout(() => {
                        // The layout that the next frame needs, forced here so that it is counted:
                        // first the native field, then the highlight layer.
                        const a = performance.now(); void f.scrollHeight;
                        const b = performance.now(); void document.getElementById('source-highlight').scrollHeight;
                        const c = performance.now();
                        window.costs.push([sync, c - t0, b - a, c - b]);
                    }, 0);
                });
                return true;
                """)
                let input = PageInput(window: window, model: model, context: self)
                for _ in 0..<5 { await input.key(0, "x") }
                _ = await js(model, "await new Promise(r => setTimeout(r, 200)); return true;")
                // The same keys in a bare field of the same size and style, without the page's
                // handlers or the highlight layer: what WebKit itself costs for this text.
                _ = await js(model, """
                const f = document.getElementById('source-input'), bare = document.createElement('textarea');
                bare.className = 'source-input'; bare.value = f.value; bare.style.position = 'fixed'; bare.style.inset = '80px 0 0 0';
                bare.style.color = 'black'; bare.style.webkitTextFillColor = 'black'; bare.style.zIndex = '99';
                document.body.append(bare); bare.focus(); bare.setSelectionRange(f.selectionStart, f.selectionStart);
                window.bareCosts = []; let b0 = 0;
                bare.addEventListener('beforeinput', () => { b0 = performance.now(); });
                bare.addEventListener('input', (e) => { e.stopPropagation(); setTimeout(() => window.bareCosts.push(performance.now() - b0), 0); });
                return true;
                """)
                for _ in 0..<5 { await input.key(0, "y") }
                _ = await js(model, "await new Promise(r => setTimeout(r, 200)); return true;")
                let bare = (await js(model, "return window.bareCosts;") as? [Double] ?? []).sorted()
                rows.append(String(format: "bare field %d bytes: median %.1f ms", source.utf8.count, bare.isEmpty ? -1 : bare[bare.count / 2]))
                let costs = await js(model, "return window.costs;") as? [[Double]] ?? []
                func middle(_ i: Int) -> Double { let v = costs.map { $0[i] }.sorted(); return v.isEmpty ? -1 : v[v.count / 2] }
                let totals = costs.map { $0[1] }.sorted(), syncs = costs.map { $0[0] }.sorted()
                let median = totals.isEmpty ? Double.infinity : totals[totals.count / 2]
                if size == 200_000 { medium = median }
                rows.append(String(format: "%d bytes: median %.1f ms (input handlers %.1f, field layout %.1f, highlight layout %.1f) over %d keys", source.utf8.count, median, syncs.isEmpty ? -1 : syncs[syncs.count / 2], middle(2), middle(3), totals.count))
                await PlaceLineProbe.run(model.page.webView, "step source-typing-cost \(size) bytes")
                await surface.workspace?.closeViews()
                await model.close()
            } catch { rows.append("\(size): \(error)") }
        }
        return .init(name: name, pass: medium <= 50, detail: rows.joined(separator: "; "))
    }

    /// A captured response stays immutable; editing it in Source makes a copy and the page says so.
    func capturedSourceCopy(keep: inout [NSWindow]) async -> Verification.Check {
        let name = "captured-source-edits-a-copy"
        do {
            let id = VerifyStore.newId(), source = "# Captured\n\nAgent answer text.\n"
            try writeStored(id, revision: 1, source: source, kind: "response")
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: store.reference(id), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("captured-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 800, height: 600, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            window.makeFirstResponder(model.page.webView)
            let input = PageInput(window: window, model: model, context: self)
            await input.command(14, "e")
            _ = await wait(seconds: 3) { await pageSurface(model).first == "source" }
            let notice = await js(model, "return document.body.innerText;") as? String ?? ""
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); return true;")
            await input.type("X")
            let copied = await wait(seconds: 5) { surface.workspace?.active.map { if case .copy = $0.session.record.destination { true } else { false } } ?? false }
            let original = try Data(contentsOf: store.root.appendingPathComponent("snapshots/\(id)/revisions/1/source.md")) == Data(source.utf8)
            let says = notice.localizedCaseInsensitiveContains("copy")
            await PlaceLineProbe.run(model.page.webView, "step capturedSourceCopy")
            await surface.workspace?.closeViews()
            await model.close()
            return .init(name: name, pass: copied && original && says, detail: "edit made a copy \(copied); original bytes kept \(original); page names the copy \(says)")
        } catch { return .init(name: name, pass: false, detail: String(describing: error)) }
    }

    /// Copy path puts the exact absolute path on the check pasteboard (never the person's), for a
    /// file and for a stored revision; says when unsaved edits are not in that file; and stays
    /// disabled for a draft that was never saved.
    /// The place line never covers text: at narrow, wide and short sizes the first Read block and
    /// the Source field start at or below its bottom, and a notice does not overlap it.
    func placeLineClearsTheText(keep: inout [NSWindow]) async -> Verification.Check {
        let name = "place-line-clears-the-text"
        do {
            let file = workspace.appendingPathComponent("a document whose long name wraps the place line.md")
            try Data("# First heading\n\nThe first paragraph.\n\n## Second\n\nMore text.\n".utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: FileAccess.canonicalPath(file.path)), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("place-line-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 820, height: 700, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            _ = await wait(seconds: 8) { model.phase == .ready }
            do { try await CheckRunner.preparePageForCheck(model) } catch {
                return .init(name: name, pass: false, detail: "\(error); phase \(model.phase); failure \(model.failure ?? "none")")
            }
            window.makeFirstResponder(model.page.webView)
            let input = PageInput(window: window, model: model, context: self)
            let placeBottom = "const l = document.getElementById('place-line'); if (!l || l.hidden || !l.getClientRects().length) return -1; return l.getBoundingClientRect().bottom;"
            func measure(_ body: String) async -> [Double] { await js(model, body) as? [Double] ?? [] }
            var pass = true
            var details: [String] = []
            for (width, height) in [(420.0, 700.0), (820.0, 700.0), (820.0, 260.0)] {
                window.setContentSize(NSSize(width: width, height: height))
                model.page.webView.frame = NSRect(x: 0, y: 0, width: width, height: height)
                _ = await js(model, "await new Promise(r => setTimeout(r, 300)); return true;")
                if await pageSurface(model).first != "read" {
                    await input.command(14, "e")
                    _ = await wait(seconds: 3) { await pageSurface(model).first == "read" }
                }
                await PlaceLineProbe.run(model.page.webView, "step place-line-clears-the-text \(Int(width))×\(Int(height)) read")
                let read = await measure("""
                const b = (() => { \(placeBottom) })();
                const first = document.querySelector('[data-role="document"]')?.querySelector('h1, h2, p, ul, ol, pre, blockquote, table');
                return [b, first ? first.getBoundingClientRect().top : -1];
                """)
                _ = try? await model.sendEnvelope(["v": ReaderBridgeCodec.envelopeVersion, "type": "notice", "tone": "info", "text": "A notice for the place-line check.", "actions": []])
                _ = await js(model, "await new Promise(r => setTimeout(r, 200)); return true;")
                let overlap = await measure("""
                const l = document.getElementById('place-line'); if (!l || l.hidden) return [0];
                const p = l.getBoundingClientRect();
                const hits = [...document.querySelectorAll('[data-role="notice"]')].filter(n => n.getClientRects().length).map(n => n.getBoundingClientRect())
                  .filter(r => r.top < p.bottom - 0.5 && r.bottom > p.top + 0.5 && r.left < p.right && r.right > p.left);
                return [hits.length];
                """)
                await input.command(14, "e")
                let switched = await wait(seconds: 3) { await pageSurface(model).first == "source" }
                let source = await measure("""
                const b = (() => { \(placeBottom) })(); const f = document.getElementById('source-input');
                return [b, f ? f.getBoundingClientRect().top : -1];
                """)
                await input.command(14, "e")
                _ = await wait(seconds: 3) { await pageSurface(model).first == "read" }
                await PlaceLineProbe.run(model.page.webView, "step place-line-clears-the-text \(Int(width))×\(Int(height)) source")
                let readOK = read.count == 2 && read[0] > 0 && read[1] >= read[0] - 0.5
                let sourceOK = switched && source.count == 2 && source[0] > 0 && source[1] >= source[0] - 0.5
                let noticeOK = overlap == [0]
                pass = pass && readOK && sourceOK && noticeOK
                details.append("\(Int(width))×\(Int(height)): place line bottom \(read.first ?? -1), Read block top \(read.last ?? -1) \(readOK ? "ok" : "covered"); Source field top \(source.last ?? -1) \(sourceOK ? "ok" : "covered"); notices over the place line \(overlap.first ?? -1)")
            }
            await model.close()
            return .init(name: name, pass: pass, detail: details.joined(separator: " | "))
        } catch {
            return .init(name: name, pass: false, detail: String(describing: error))
        }
    }

    /// A deep path with a long file name in a line too narrow for its last two components: the
    /// place line keeps the file name and gives way from the start of the tail. The probe records
    /// the result for `place-line-keeps-the-file-name`.
    @discardableResult
    func narrowFileName(keep: inout [NSWindow]) async -> String {
        let fileName = "a-really-long-module-name-for-the-check.md"
        do {
            // The check's private folder has a long generated name, so the last two components
            // do not fit the narrow line together.
            let file = workspace.appendingPathComponent(fileName)
            try Data("# Narrow\n\nText.\n".utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: FileAccess.canonicalPath(file.path)), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("narrow-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 820, height: 700, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            _ = await wait(seconds: 8) { model.phase == .ready }
            window.setContentSize(NSSize(width: 420, height: 700))
            model.page.webView.frame = NSRect(x: 0, y: 0, width: 420, height: 700)
            do { try await CheckRunner.preparePageForCheck(model) } catch {
                throw CheckRunner.CheckError.unavailable("\(error); phase \(model.phase); failure \(model.failure ?? "none"); page ready \(model.page.isReady)")
            }
            _ = await js(model, "await new Promise(r => setTimeout(r, 300)); return true;")
            let read = await PlaceLineProbe.run(model.page.webView, "narrow 420 read", narrowName: fileName)
            await model.sendCommand("showSource")
            _ = await wait(seconds: 3) { await pageSurface(model).first == "source" }
            let source = await PlaceLineProbe.run(model.page.webView, "narrow 420 source", narrowName: fileName)
            await model.close()
            return "narrow 420: read \(read.pass) (\(read.values)); source \(source.pass) (\(source.values))"
        } catch {
            PlaceLineProbe.findings.append(.init(label: "narrow 420", shown: false, pass: false, values: String(describing: error)))
            return "narrow 420: \(error)"
        }
    }

    func copyPath(images: URL?, keep: inout [NSWindow]) async -> Verification.Check {
        let name = "copy-path-names-the-exact-file"
        let pasteboard = CheckRunner.checkPasteboard
        func copied(_ model: ReaderModel, _ input: PageInput, shortcut: Bool) async -> (String?, String) {
            pasteboard.clearContents()
            if shortcut { await input.key(8, "c", flags: [.command, .option]) } else { _ = await input.click(selector: "#b-copy-path") }
            _ = await wait(seconds: 3) { pasteboard.string(forType: .string) != nil }
            let notice = await js(model, "return document.body.innerText;") as? String ?? ""
            return (pasteboard.string(forType: .string), notice)
        }
        do {
            var details: [String] = []
            var pass = true
            // A local file: its real absolute path, by the shortcut.
            let file = workspace.appendingPathComponent("copy path.md")
            try Data("# Path\n\nText.\n".utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let fileModel = ReaderModel(reference: .file(path: FileAccess.canonicalPath(file.path)), platform: CheckRunner.platform(), state: state)
            let fileSurface = ReaderSurface(model: fileModel, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("copy-path-drafts"))
            defer { withExtendedLifetime(fileSurface) {} }
            let fileWindow = CheckRunner.offscreenWindow(page: fileModel.page, width: 820, height: 600, focused: true)
            keep.append(fileWindow)
            await fileModel.open(origin: nil)
            try await CheckRunner.preparePageForCheck(fileModel)
            fileWindow.makeFirstResponder(fileModel.page.webView)
            let fileInput = PageInput(window: fileWindow, model: fileModel, context: self)
            let focusBefore = await js(fileModel, "return document.activeElement?.id ?? '';") as? String ?? ""
            let (filePath, fileNotice) = await copied(fileModel, fileInput, shortcut: true)
            let focusAfter = await js(fileModel, "return document.activeElement?.id ?? '';") as? String ?? ""
            let fileOK = filePath == FileAccess.canonicalPath(file.path) && fileNotice.contains("Copied path") && focusBefore == focusAfter
            pass = pass && fileOK
            details.append("file: \(filePath ?? "nil") ok \(fileOK), focus kept \(focusBefore == focusAfter)")
            // An elided path reads as one path: the folders end in "…" right against the file name.
            let joint = await js(fileModel, """
                const d = document.querySelector('#location .dir'), t = document.querySelector('#location .tail');
                return d && t ? [d.textContent.endsWith('…') ? 1 : 0, t.getBoundingClientRect().left - d.getBoundingClientRect().right] : [];
                """) as? [Double] ?? []
            let jointOK = joint.count == 2 && joint[0] == 1 && abs(joint[1]) < 1
            pass = pass && jointOK
            details.append("elided folders meet the name \(jointOK) \(joint)")
            let header = await capture(fileModel, images, "header-copy-path-light")
            details.append("image \(header)")
            await fileModel.close()

            // A stored revision: the revision's source.md, by the button; then unsaved edits change the words.
            let id = VerifyStore.newId()
            let revisionDir = try writeStored(id, revision: 2, source: "# Stored\n\nText.\n")
            let model = ReaderModel(reference: store.reference(id), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("copy-path-store-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 820, height: 600, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            window.makeFirstResponder(model.page.webView)
            let input = PageInput(window: window, model: model, context: self)
            let expected = FileAccess.canonicalPath(revisionDir.appendingPathComponent("source.md").path)
            let (storedPath, storedNotice) = await copied(model, input, shortcut: false)
            let storedOK = storedPath == expected && storedNotice.contains("revision 2")
            pass = pass && storedOK
            details.append("revision: \(storedPath ?? "nil") expected \(expected) ok \(storedOK)")
            await input.command(14, "e")
            _ = await wait(seconds: 3) { await pageSurface(model).first == "source" }
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); return true;")
            await input.type("X")
            _ = await wait(seconds: 3) { await pageSurface(model).element(1) == "true" }
            let (dirtyPath, dirtyNotice) = await copied(model, input, shortcut: true)
            let dirtyOK = dirtyPath == expected && dirtyNotice.contains("Unsaved edits are not in that file")
            pass = pass && dirtyOK
            details.append("unsaved: same path \(dirtyPath == expected), wording \(dirtyOK)")
            await PlaceLineProbe.run(model.page.webView, "step copyPath revision")
            await surface.workspace?.closeViews()
            await model.close()

            // A new scratchpad: visible, disabled, with the reason.
            let scratchState = ReadingStateStore(directory: nil)
            let scratchModel = ReaderModel(reference: .file(path: workspace.path), platform: CheckRunner.platform(), state: scratchState)
            let editor = EditorWorkspace(directory: workspace.appendingPathComponent("copy-path-scratch"), store: nil)
            let scratchSurface = ReaderSurface(model: scratchModel, state: scratchState, chrome: "pane", workspace: editor)
            defer { withExtendedLifetime(scratchSurface) {} }
            keep.append(CheckRunner.offscreenWindow(page: scratchModel.page, width: 820, height: 600))
            editor.add(DraftRecord(source: "Scratch"))
            try await prepareActiveDraft(editor, on: scratchModel, source: "Scratch")
            let disabled = await js(scratchModel, "const b = document.getElementById('b-copy-path'); return b ? [b.disabled, !b.hidden, document.body.innerText.includes('Not saved yet')] : [];") as? [Bool] ?? []
            let scratchOK = disabled == [true, true, true]
            pass = pass && scratchOK
            details.append("scratchpad disabled, visible, reason: \(disabled)")
            await PlaceLineProbe.run(scratchModel.page.webView, "step copyPath scratchpad")
            await editor.closeViews()
            await scratchModel.close()
            return .init(name: name, pass: pass, detail: details.joined(separator: "; "))
        } catch { return .init(name: name, pass: false, detail: String(describing: error)) }
    }

    /// A local file opened for editing saves only on Save, with its bytes and line endings exact.
    func localFileExplicitSave(keep: inout [NSWindow]) async -> Verification.Check {
        let name = "local-file-saves-only-on-save"
        do {
            let source = "# File\r\n\r\nLine one\rLine two\n"
            let file = workspace.appendingPathComponent("edit.md")
            try Data(source.utf8).write(to: file)
            let opened = try LocalFileSave.open(file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: file.path), platform: CheckRunner.platform(), state: state)
            let editor = EditorWorkspace(directory: workspace.appendingPathComponent("file-drafts"), store: nil)
            editor.add(DraftRecord(source: opened.source, destination: .file(opened.base), savedSource: opened.source))
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", workspace: editor)
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 800, height: 600, focused: true)
            keep.append(window)
            try await prepareActiveDraft(editor, on: model, source: source)
            window.makeFirstResponder(model.page.webView)
            let input = PageInput(window: window, model: model, context: self)
            await model.sendCommand("showSource")
            _ = await wait(seconds: 3) { await pageSurface(model).first == "source" }
            _ = await js(model, "const f = document.getElementById('source-input'); f.focus(); const i = f.value.indexOf('one') + 3; f.setSelectionRange(i, i); return true;")
            await input.type("!")
            let expected = source.replacingOccurrences(of: "Line one", with: "Line one!")
            _ = await wait(seconds: 3) { model.source == expected }
            _ = await js(model, "await new Promise(r => setTimeout(r, 1200)); return true;")
            let before = try Data(contentsOf: file) == Data(source.utf8)
            let clicked = await input.click(selector: "#b-save")
            let after = await wait(seconds: 5) { (try? Data(contentsOf: file)) == Data(expected.utf8) }
            let words = await pageSurface(model)
            await PlaceLineProbe.run(model.page.webView, "step localFileExplicitSave")
            await editor.closeViews()
            await model.close()
            return .init(name: name, pass: before && clicked && after, detail: "file unchanged before Save \(before); Save control clicked \(clicked); exact bytes after Save \(after); page \(words)")
        } catch { return .init(name: name, pass: false, detail: String(describing: error)) }
    }
}

private extension Array {
    func element(_ index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

/// After every typed text in this check mode, the Source highlight layer draws exactly the text of
/// the field. A layer that keeps an old chunk shows text that the field no longer holds.
@MainActor
enum SourceLayerProbe {
    static var steps = 0
    static var failures: [String] = []

    static func reset() { steps = 0; failures = []; geometrySteps = 0; geometryFailures = [] }

    static func run(_ context: Context, _ model: ReaderModel, _ label: String) async {
        let result = await context.js(model, """
        const f = document.getElementById('source-input'), l = document.querySelector('[data-role="source-highlight"]');
        if (!f || !l || document.getElementById('app')?.dataset.surface !== 'source') return [];
        return [f.value === l.textContent ? 1 : 0, f.value.length, l.textContent.length, f.selectionStart];
        """) as? [Int] ?? []
        guard result.count == 4 else { return }
        steps += 1
        if result[0] != 1 { failures.append("\(label): field \(result[1]) units, layer \(result[2]), caret \(result[3])") }
    }

    static var check: Verification.Check {
        .init(name: "source-layer-draws-the-field-text", pass: steps > 0 && failures.isEmpty,
              detail: "\(steps) typing steps compared, \(failures.count) failed. \(failures.prefix(5).joined(separator: "; "))")
    }
}

/// One probe of the place line, shared by the Source and project checks and run at every capture
/// and step: the file name is never elided and stays wholly on screen. The name may break across
/// lines when the line is too narrow for it; the folders give way first. A state passes when the
/// tail ends with the whole file name, every line of the tail lies inside the path's box and the
/// viewport, neither the tail nor the path overflows in either direction, and no line of the tail
/// meets the copy glyph. While folders are shown, the tail is the whole last two components on one
/// line and meets the folders without a gap; a tail on more than one line shows no folders.
@MainActor
enum PlaceLineProbe {
    static let script = """
    const t = document.querySelector('#location .tail'), d = document.querySelector('#location .dir');
    const g = document.querySelector('#b-copy-path .copy-glyph'), p = document.querySelector('#location');
    if (!t || !p || p.closest('[hidden]') || !p.checkVisibility()) return null;
    const box = r => [r.left, r.top, r.right, r.bottom];
    const range = document.createRange();
    range.selectNodeContents(t);
    const lines = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0).map(box);
    const gr = g && !g.hidden && g.getBoundingClientRect().width > 0 ? g.getBoundingClientRect() : null;
    const folders = d ? d.textContent : '';
    return {
      name: t.textContent, full: t.dataset.full ?? '', folders, lines,
      lineCount: new Set(lines.map(l => Math.round(l[1]))).size,
      viewport: document.documentElement.clientWidth, path: box(p.getBoundingClientRect()), glyph: gr ? box(gr) : null,
      overflow: [t.scrollWidth > t.clientWidth + 1, t.scrollHeight > t.clientHeight + 1, p.scrollWidth > p.clientWidth + 1, p.scrollHeight > p.clientHeight + 1],
      joint: folders && lines.length ? Math.abs(lines[0][0] - d.getBoundingClientRect().right) : 0,
    };
    """

    /// The place line's measure in the page's present layout, or nil when the page shows none.
    static func measure(_ view: WKWebView) async -> [String: Any]? {
        (try? await view.callAsyncJavaScript(script, arguments: [:], in: nil, contentWorld: .page)) as? [String: Any]
    }

    struct Finding {
        var label: String
        var shown: Bool
        var pass: Bool
        var values: String
    }

    static var findings: [Finding] = []

    /// Probes the place line of a page, then runs the overflow grid on the same state.
    /// `narrowName` names the file of a state where the line is too narrow for the last two
    /// components.
    @discardableResult
    static func run(_ view: WKWebView, _ label: String, narrowName: String? = nil) async -> Finding {
        let finding = await probe(view, label, narrowName: narrowName)
        await OverflowProbe.run(view, label)
        return finding
    }

    private static func probe(_ view: WKWebView, _ label: String, narrowName: String?) async -> Finding {
        _ = try? await view.callAsyncJavaScript(CheckRunner.settleFrame, arguments: [:], in: nil, contentWorld: .page)
        guard let value = await measure(view) else {
            let finding = Finding(label: label, shown: false, pass: narrowName == nil, values: "place line not shown")
            findings.append(finding)
            return finding
        }
        var (pass, values) = judge(value, narrowName: narrowName)
        if !pass {
            // Whether the state settles later: the failure stands, since the capture saw it.
            _ = try? await view.callAsyncJavaScript("await new Promise(r => setTimeout(r, 500)); return true;", arguments: [:], in: nil, contentWorld: .page)
            if let later = await measure(view) {
                let settled = judge(later, narrowName: narrowName)
                values += "; 500 ms later \(settled.0 ? "passes" : "still fails"): \(settled.1)"
            }
        }
        let finding = Finding(label: label, shown: true, pass: pass, values: values)
        findings.append(finding)
        return finding
    }

    /// Judges one measure. `narrowName` names the file that the narrow states must show whole.
    static func judge(_ value: [String: Any], narrowName: String?) -> (Bool, String) {
        let name = value["name"] as? String ?? "", full = value["full"] as? String ?? ""
        let folders = value["folders"] as? String ?? ""
        let file = full.split(separator: "/").last.map(String.init) ?? ""
        let lines = (value["lines"] as? [[Double]] ?? []).filter { $0.count == 4 }
        let lineCount = (value["lineCount"] as? Int) ?? lines.count
        let viewport = (value["viewport"] as? NSNumber)?.doubleValue ?? 0
        let path = value["path"] as? [Double] ?? [0, 0, 0, 0]
        let glyph = value["glyph"] as? [Double]
        let overflow = value["overflow"] as? [Bool] ?? [true]
        let joint = (value["joint"] as? NSNumber)?.doubleValue ?? 99
        let whole = !file.isEmpty && name.hasSuffix(file)
        let onScreen = lines.allSatisfy { $0[0] >= -0.5 && $0[2] <= viewport + 0.5 }
        let inside = path.count == 4 && lines.allSatisfy {
            $0[0] >= path[0] - 0.5 && $0[2] <= path[2] + 0.5 && $0[1] >= path[1] - 0.5 && $0[3] <= path[3] + 0.5
        }
        let clearOfGlyph = glyph.map { g in g.count == 4 && lines.allSatisfy { min($0[2], g[2]) - max($0[0], g[0]) <= 0.5 || min($0[3], g[3]) - max($0[1], g[1]) <= 0.5 } } ?? true
        let foldersShown = !folders.isEmpty && folders != "…"
        var pass = whole && !lines.isEmpty && onScreen && inside && !overflow.contains(true) && clearOfGlyph
        if lineCount > 1 { pass = pass && !foldersShown }
        if foldersShown { pass = pass && name == full && lineCount == 1 && joint < 1 }
        if let narrowName { pass = pass && name.hasSuffix(narrowName) }
        let boxes = lines.map { "\(Int($0[0].rounded()))–\(Int($0[2].rounded()))" }.joined(separator: ",")
        let values = "name \"\(name)\" (full \"\(full)\"), folders \"\(folders)\", whole \(whole), \(lineCount) lines [\(boxes)] in path "
            + "\(path.map { String(Int($0.rounded())) }.joined(separator: ",")) and viewport \(Int(viewport)), on screen \(onScreen), inside \(inside), "
            + "overflow [tail x, tail y, path x, path y] \(overflow), clear of glyph \(clearOfGlyph), joint \(String(format: "%.2f", joint))"
        return (pass, values)
    }

    /// The mode's check over every probed state. It also needs a narrow state and some shown
    /// states, so that a probe that never ran cannot pass.
    static var check: Verification.Check {
        let failed = findings.filter { !$0.pass }
        let shown = findings.filter(\.shown).count
        let narrow = findings.filter { $0.label.contains("narrow") && $0.shown }.count
        let samples = (failed.isEmpty ? findings.filter { $0.label.contains("narrow") } : failed).prefix(12)
            .map { "\($0.label): \($0.values)" }
        return .init(name: "place-line-keeps-the-file-name", pass: failed.isEmpty && shown > 0 && narrow > 0,
                     detail: "\(findings.count) states probed, \(shown) with the place line shown, \(narrow) narrow, \(failed.count) failed. "
                        + samples.joined(separator: " | "))
    }
}
