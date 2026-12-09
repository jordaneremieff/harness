import AppKit
import MarkdownCore
import NativePane
import ReaderFeature
import WebKit

/// The page zoom on each reader surface: real Command-=, Command-- and Command-0 key events
/// reach the process's one zoom through the View menu items and set the web view's page zoom;
/// the page's zoom row steps the same zoom and shows the level as a percentage in step with the
/// keys; a new zoom on the same defaults reads the kept level; and the bundled styles carry no
/// text-size multiplier of their own.
@MainActor
enum ZoomCheck {
    static let name = "page-zoom-keys-and-row"
    private static let bigger: (code: UInt16, character: String) = (24, "=")
    private static let smaller: (code: UInt16, character: String) = (27, "-")
    private static let actual: (code: UInt16, character: String) = (29, "0")

    /// Runs `body` with a main menu that holds the zoom's items, as the app's View menu does.
    /// Check modes have no menu bar of their own.
    static func withMenu<T>(_ zoom: PageZoom, _ body: () async -> T) async -> T {
        let previous = NSApp.mainMenu
        let view = NSMenu(title: "View")
        for item in ReaderPageZoom.menuItems(zoom) { view.addItem(item) }
        let holder = NSMenuItem(title: "View", action: nil, keyEquivalent: "")
        holder.submenu = view
        let main = NSMenu()
        main.addItem(holder)
        NSApp.mainMenu = main
        defer { NSApp.mainMenu = previous }
        return await body()
    }

    /// Opens or closes the text and appearance panel, which holds the zoom row, with its bar button.
    private static func panel(_ view: WKWebView, open: Bool) async -> Bool {
        let script = """
        const p = document.getElementById('viewpanel'), b = document.getElementById('b-view');
        if (!p || !b) return false;
        if (p.matches(':popover-open') !== open) b.click();
        await new Promise(r => setTimeout(r, 120));
        return p.matches(':popover-open') === open && (!open || !!p.querySelector('[data-role="zoom-level"]'));
        """
        return (try? await view.callAsyncJavaScript(script, arguments: ["open": open], in: nil, contentWorld: .page)) as? Bool == true
    }

    /// The failures of one surface; empty when every key and row step lands. The keys go with the
    /// panel closed; its row, once built, follows them while hidden.
    static func surface(_ label: String, view: WKWebView, window: NSWindow, zoom: PageZoom) async -> [String] {
        var failures: [String] = []
        zoom.set(1)
        window.makeFirstResponder(view)
        guard await panel(view, open: true), await panel(view, open: false) else { return ["\(label): the text and appearance panel holds no zoom row"] }
        window.makeFirstResponder(view)
        for (key, level) in [(bigger, 1.1), (smaller, 1), (smaller, 0.9), (actual, 1)] {
            press(key, window: window)
            if let failure = await reached(level, view: view, step: "\(label) ⌘\(key.character)") { failures.append(failure) }
        }
        guard await panel(view, open: true) else { return failures + ["\(label): the panel did not open"] }
        for (role, level) in [("zoom-in", 1.1), ("zoom-level", 1), ("zoom-out", 0.9), ("zoom-level", 1)] {
            let clicked = (try? await view.callAsyncJavaScript(
                "const b = document.querySelector('[data-role=\"' + role + '\"]'); if (!b || b.disabled) return false; b.click(); return true;",
                arguments: ["role": role], in: nil, contentWorld: .page)) as? Bool == true
            if !clicked { failures.append("\(label) \(role): no enabled control"); continue }
            if let failure = await reached(level, view: view, step: "\(label) \(role)") { failures.append(failure) }
        }
        for (level, role) in [(3.0, "zoom-in"), (0.5, "zoom-out")] {
            zoom.set(level)
            let disabled = await wait(view) {
                (try? await view.callAsyncJavaScript("return document.querySelector('[data-role=\"' + role + '\"]')?.disabled === true;",
                                                     arguments: ["role": role], in: nil, contentWorld: .page)) as? Bool == true
            }
            if !disabled { failures.append("\(label) \(role) stays enabled at \(percent(level))") }
        }
        zoom.set(1)
        _ = await panel(view, open: false)
        return failures
    }

    private static func press(_ key: (code: UInt16, character: String), window: NSWindow) {
        guard let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command],
                                           timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                                           characters: key.character, charactersIgnoringModifiers: key.character, isARepeat: false, keyCode: key.code) else { return }
        if !window.performKeyEquivalent(with: event) { _ = NSApp.mainMenu?.performKeyEquivalent(with: event) }
    }

    private static func percent(_ level: Double) -> String { "\(Int((level * 100).rounded()))%" }

    private static func shown(_ view: WKWebView) async -> String {
        (try? await view.callAsyncJavaScript("return (document.querySelector('[data-role=\"zoom-level\"]')?.textContent ?? '').trim();",
                                             arguments: [:], in: nil, contentWorld: .page)) as? String ?? ""
    }

    private static func reached(_ level: Double, view: WKWebView, step: String) async -> String? {
        let expected = percent(level)
        if await wait(view, until: {
            guard abs(view.pageZoom - level) < 0.001 else { return false }
            return await shown(view).contains(expected)
        }) { return nil }
        return "\(step): page zoom \(view.pageZoom), row shows \"\(await shown(view))\", expected \(level) and \(expected)"
    }

    private static func wait(_ view: WKWebView, until condition: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if await condition() { return true }
            _ = try? await view.callAsyncJavaScript(CheckRunner.settleFrame, arguments: [:], in: nil, contentWorld: .page)
        }
        return await condition()
    }

    /// The mode's check over its surfaces, with the kept level and the bundled styles.
    static func check(_ surfaces: [(String, [String])], zoom: PageZoom) -> Verification.Check {
        zoom.set(1.5)
        let relaunch = UserDefaults(suiteName: ReaderPageZoom.checkSuite).map { PageZoom(defaults: $0) { _ in }.level }
        zoom.set(1)
        let styles = Bundle.main.resourceURL?.appendingPathComponent("web/styles")
        let files = (try? FileManager.default.contentsOfDirectory(at: styles ?? URL(fileURLWithPath: "/nonexistent"), includingPropertiesForKeys: nil))?
            .filter { $0.pathExtension == "css" } ?? []
        let multiplier = files.filter { (try? String(contentsOf: $0, encoding: .utf8))?.contains("--zoom") == true }.map(\.lastPathComponent)
        let failures = surfaces.flatMap(\.1)
        let pass = failures.isEmpty && !surfaces.isEmpty && relaunch == 1.5 && !files.isEmpty && multiplier.isEmpty
        return .init(name: name, pass: pass,
                     detail: "surfaces \(surfaces.map(\.0).joined(separator: ", ")): \(failures.isEmpty ? "keys and row in step" : failures.prefix(8).joined(separator: "; "))"
                        + "; relaunch reads \(relaunch.map { String($0) } ?? "nothing") (kept 1.5)"
                        + "; \(files.count) style files, \(multiplier.isEmpty ? "none with --zoom" : "--zoom in \(multiplier.joined(separator: ", "))")")
    }
}

extension Context {
    /// Read and Source of one local file in a panel that WebKit treats as key.
    func zoomKeysAndRow(zoom: PageZoom, keep: inout [NSWindow]) async -> Verification.Check {
        do {
            let file = workspace.appendingPathComponent("zoom.md")
            try Data(Self.sourceFixture.utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: file.path), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("zoom-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 800, height: 700, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            let view = model.page.webView
            let results = await ZoomCheck.withMenu(zoom) {
                let read = await ZoomCheck.surface("Read", view: view, window: window, zoom: zoom)
                await model.sendCommand("showSource")
                guard await wait(seconds: 10, until: { await pageSurface(model).first == "source" }) else { return [("Read", read), ("Source", ["Source did not open"])] }
                return [("Read", read), ("Source", await ZoomCheck.surface("Source", view: view, window: window, zoom: zoom))]
            }
            return ZoomCheck.check(results, zoom: zoom)
        } catch {
            return .init(name: ZoomCheck.name, pass: false, detail: String(describing: error))
        }
    }
}

extension ProjectCheckSession {
    /// Files and Changes of the check's project.
    func zoomKeysAndRow(zoom: PageZoom) async -> Verification.Check {
        let results = await ZoomCheck.withMenu(zoom) {
            var results: [(String, [String])] = []
            for view in [ProjectSubject.View.files, .changes] {
                let label = view == .files ? "Files" : "Changes"
                guard await navigate(ProjectSubject(root: fixture.root, view: view, compareDefault: true)) else {
                    results.append((label, ["\(label) did not open"]))
                    continue
                }
                results.append((label, await ZoomCheck.surface(label, view: page.webView, window: window, zoom: zoom)))
            }
            return results
        }
        return ZoomCheck.check(results, zoom: zoom)
    }
}

/// Where the Source layer draws each marker compared with where the field puts it, at the grid's
/// widths and levels. The field's line comes from a mirror of its text in a box with the field's
/// computed type and width, which is where its caret sits; the layer's from a range in its text.
/// A layer that wraps differently from the field moves the caret and selection off their text.
@MainActor
extension SourceLayerProbe {
    static var geometrySteps = 0
    static var geometryFailures: [String] = []

    static let geometryScript = """
    const f = document.getElementById('source-input'), l = document.querySelector('[data-role="source-highlight"]');
    if (!f || !l || document.getElementById('app')?.dataset.surface !== 'source') return null;
    const nodes = [], starts = [];
    const walker = document.createTreeWalker(l, NodeFilter.SHOW_TEXT);
    let text = '', node;
    while ((node = walker.nextNode())) { starts.push(text.length); nodes.push(node); text += node.data; }
    const top = l.getBoundingClientRect().top - l.scrollTop;
    const layerAt = offset => {
      const i = starts.findLastIndex(s => s <= offset);
      if (i < 0) return null;
      const r = document.createRange();
      r.setStart(nodes[i], offset - starts[i]); r.setEnd(nodes[i], Math.min(nodes[i].length, offset - starts[i] + 1));
      return r.getBoundingClientRect().top - top;
    };
    const cs = getComputedStyle(f), mirror = document.createElement('div');
    for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'tabSize', 'overflowWrap', 'wordBreak',
      'paddingLeft', 'paddingRight', 'paddingTop', 'boxSizing', 'textIndent', 'fontVariantLigatures', 'fontKerning', 'fontFeatureSettings', 'textRendering'])
      mirror.style[p] = cs[p];
    mirror.style.cssText += ';position:absolute;visibility:hidden;left:0;top:0;white-space:pre-wrap;border:0';
    mirror.style.width = f.clientWidth + 'px';
    document.body.append(mirror);
    const lines = [];
    for (const marker of markers) {
      const offset = f.value.indexOf(marker);
      if (offset < 0) continue;
      mirror.textContent = f.value.slice(0, offset);
      const caret = document.createElement('span'); caret.textContent = 'X'; mirror.append(caret);
      lines.push([marker, Math.round(layerAt(offset) ?? -1), Math.round(caret.offsetTop)]);
    }
    mirror.remove();
    return { lines, lineHeight: parseFloat(cs.lineHeight) || 0, heights: [f.scrollHeight, l.scrollHeight] };
    """

    /// Measures the open Source surface of `model` at each grid width and level.
    static func geometry(_ context: Context, _ model: ReaderModel, window: NSWindow, markers: [String], label: String) async {
        let view = model.page.webView
        let size = window.contentLayoutRect.size, zoom = view.pageZoom
        for width in [800.0, 420] {
            for level in OverflowProbe.levels where width / level >= OverflowProbe.floor {
                OverflowProbe.resize(window, width: width, height: size.height)
                view.pageZoom = level
                _ = await OverflowProbe.settle(view)
                guard let value = await context.js(model, geometryScript, ["markers": markers]) as? [String: Any] else {
                    geometryFailures.append("\(label) \(Int(width))×\(level): Source not shown")
                    continue
                }
                geometrySteps += 1
                let lines = value["lines"] as? [[Any]] ?? []
                let heights = value["heights"] as? [Double] ?? []
                var wrong = lines.compactMap { line -> String? in
                    guard line.count == 3, let layer = line[1] as? Int, let field = line[2] as? Int else { return "unreadable marker" }
                    return abs(layer - field) > 2 ? "\"\(line[0])\" layer \(layer) field \(field)" : nil
                }
                if lines.count != markers.count { wrong.append("\(lines.count) of \(markers.count) markers found") }
                if heights.count == 2, abs(heights[0] - heights[1]) > 2 { wrong.append("heights field \(Int(heights[0])) layer \(Int(heights[1]))") }
                if !wrong.isEmpty { geometryFailures.append("\(label) \(Int(width))×\(String(format: "%g", level)): " + wrong.joined(separator: ", ")) }
            }
        }
        OverflowProbe.resize(window, width: size.width, height: size.height)
        view.pageZoom = zoom
        _ = await OverflowProbe.settle(view)
    }

    static var geometryCheck: Verification.Check {
        .init(name: "source-layer-lines-up-with-the-field-at-every-zoom", pass: geometrySteps > 0 && geometryFailures.isEmpty,
              detail: "\(geometrySteps) width and zoom states compared, \(geometryFailures.count) with a marker more than 2 px off its field line. "
                + geometryFailures.prefix(6).joined(separator: "; "))
    }
}

extension Context {
    /// A document with long code lines, wide tables, long links, a long word and a long file name,
    /// the states where Read, Source and the place line give way at a large zoom.
    static let zoomFileName = "a-really-long-document-file-name-for-the-place-line-review.md"
    static let zoomFixture: String = {
        let url = "https://example.invalid/" + String(repeating: "segment/", count: 40) + "?" + (0..<60).map { "k\($0)=v\($0)" }.joined(separator: "&")
        let word = String(repeating: "x", count: 400)
        return """
        # Zoom review document

        A paragraph with ordinary text and an *emphasis*. It has a second sentence to give the line some length, and a third one that goes on for a while so that it wraps at every width.

        ## Long code

        ```ts
        const value = compute({alpha: 1, beta: 2, gamma: 3}); // \(word) end-of-line
        const short = 1;
        ```

        Inline code `\(String(word.prefix(160)))` in a sentence.

        ## Wide table

        | Column one | Column two | Column three | Column four | Column five | Column six | Column seven | Column eight |
        | --- | --- | --- | --- | --- | --- | --- | --- |
        | cell text 1 | cell text 2 | cell text 3 | cell text 4 | cell text 5 | cell text 6 | cell text 7 | cell text 8 |

        ## Table with a long URL

        | Name | Link |
        | --- | --- |
        | reference | \(url) |

        ## Long links

        <\(url)>

        A bare link \(url) inside a sentence that continues after it.

        [Read the very long link text that describes a destination in great detail and keeps going](\(url))

        ## Long word

        \(word)

        - item one
        - \(String(word.prefix(200)))
        - item three

        ## After

        The end.

        """
    }()

    /// The review document in Read and in Source: the grid and the place line at each, and the
    /// Source layer's geometry at every grid width and level.
    func zoomReviewDocument(keep: inout [NSWindow]) async {
        do {
            let file = workspace.appendingPathComponent(Self.zoomFileName)
            try Data(Self.zoomFixture.utf8).write(to: file)
            let state = ReadingStateStore(directory: nil)
            let model = ReaderModel(reference: .file(path: FileAccess.canonicalPath(file.path)), platform: CheckRunner.platform(), state: state)
            let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: workspace.appendingPathComponent("zoom-review-drafts"))
            defer { withExtendedLifetime(surface) {} }
            let window = CheckRunner.offscreenWindow(page: model.page, width: 800, height: 700, focused: true)
            keep.append(window)
            await model.open(origin: nil)
            try await CheckRunner.preparePageForCheck(model)
            await PlaceLineProbe.run(model.page.webView, "step zoom-review read")
            await model.sendCommand("showSource")
            guard await wait(seconds: 10, until: { await pageSurface(model).first == "source" }) else {
                SourceLayerProbe.geometryFailures.append("zoom review: Source did not open")
                return
            }
            await PlaceLineProbe.run(model.page.webView, "step zoom-review source")
            await SourceLayerProbe.geometry(self, model, window: window, markers: ["## Wide table", "## Long links", "## Long word", "## After", "The end."], label: "zoom review")
            await model.close()
        } catch {
            SourceLayerProbe.geometryFailures.append("zoom review: \(error)")
        }
    }

    /// A heading scrolled to the top of Read stays at the top of the view at 300% and after the
    /// return to 100%, within one line.
    func zoomKeepsReadingPosition(zoom: PageZoom, keep: inout [NSWindow]) async -> Verification.Check {
        let name = "zoom-keeps-the-reading-position"
        do {
            let model = try await openFile("zoom-position.md", Self.sourceFixture, keep: &keep)
            let view = model.page.webView
            zoom.set(1)
            _ = await OverflowProbe.settle(view)
            let measure = """
            const s = document.querySelector('[data-role="scroller"]');
            const h = [...document.querySelectorAll('[data-role="document"] h2')].find(e => e.textContent.trim() === 'Section 12');
            if (!s || !h) return null;
            if (place) { h.scrollIntoView({ block: 'start' }); await new Promise(r => setTimeout(r, 600)); }
            const top = h.getBoundingClientRect().top - s.getBoundingClientRect().top;
            return [top, parseFloat(getComputedStyle(h).lineHeight) || h.getBoundingClientRect().height, s.clientHeight];
            """
            guard let before = await js(model, measure, ["place": true]) as? [Double], before.count == 3 else {
                return .init(name: name, pass: false, detail: "The heading was not found.")
            }
            zoom.set(3)
            _ = await OverflowProbe.settle(view)
            _ = await js(model, "await new Promise(r => setTimeout(r, 300)); return true;")
            let zoomed = await js(model, measure, ["place": false]) as? [Double] ?? []
            zoom.set(1)
            _ = await OverflowProbe.settle(view)
            _ = await js(model, "await new Promise(r => setTimeout(r, 300)); return true;")
            let after = await js(model, measure, ["place": false]) as? [Double] ?? []
            let atZoom = zoomed.count == 3 && zoomed[0] >= -zoomed[1] && zoomed[0] <= before[0] + zoomed[1]
            let back = after.count == 3 && abs(after[0] - before[0]) <= before[1]
            await model.close()
            func shown(_ v: [Double]) -> String { v.count == 3 ? "top \(Int(v[0].rounded())) (line \(Int(v[1].rounded())))" : "not measured" }
            return .init(name: name, pass: atZoom && back,
                         detail: "Section 12 at 100% \(shown(before)); at 300% \(shown(zoomed)), at the top \(atZoom); back at 100% \(shown(after)), within one line \(back)")
        } catch {
            return .init(name: name, pass: false, detail: String(describing: error))
        }
    }
}

extension ProjectCheckSession {
    /// An untracked file with a long name, in Changes and in Files: the place line and the grid
    /// reach the states where the name gives way. The file goes again afterwards.
    func longUntrackedName() async {
        let path = "src/new-uncommitted-file-with-a-deliberately-long-name.ts"
        do { try ProjectFixture.write(fixture.root, path, "export const fresh = 2;\n") } catch {
            PlaceLineProbe.findings.append(.init(label: "long untracked name", shown: false, pass: false, values: String(describing: error)))
            return
        }
        defer { try? FileManager.default.removeItem(atPath: fixture.root + "/" + path) }
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .staged))
        for view in [ProjectSubject.View.changes, .files] {
            let subject = ProjectSubject(root: fixture.root, view: view, path: path, compare: view == .changes ? .uncommitted : nil)
            _ = await navigate(subject)
            _ = await wait(seconds: 5) { await text(Self.location).contains("deliberately-long-name") }
            await PlaceLineProbe.run(page.webView, "step long untracked name in \(view.rawValue)")
        }
    }
}
