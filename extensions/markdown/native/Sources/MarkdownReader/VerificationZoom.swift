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
