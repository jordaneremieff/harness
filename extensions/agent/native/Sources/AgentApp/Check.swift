import AppKit
import NativePane
import WebKit

/// Renders the page with its real backend in a transparent window on screen that ignores the mouse,
/// so WebKit treats the page as visible and nothing shows. Runs a trusted script, then saves
/// snapshots in both appearances at a wide and a narrow width.
@MainActor
enum AgentCheck {
    static func run(launch: Backend.Launch, script: URL, output: URL) async -> Never {
        let deadline = DispatchWorkItem {
            FileHandle.standardError.write(Data("Agent app check timed out.\n".utf8))
            exit(1)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 85, execute: deadline)
        do {
            try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
            try await check(launch, script, output)
            deadline.cancel()
            exit(0)
        } catch {
            let detail = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String
            FileHandle.standardError.write(Data("Agent app check: \(detail ?? error.localizedDescription)\n".utf8))
            exit(1)
        }
    }

    private static func check(_ launch: Backend.Launch, _ scriptURL: URL, _ directory: URL) async throws {
        let bytes = try Data(contentsOf: scriptURL)
        guard bytes.count <= 262_144, let script = String(data: bytes, encoding: .utf8) else {
            throw AppFailure("Use a UTF-8 script under 256 KiB.")
        }
        let frame = CGRect(x: 0, y: 0, width: 820, height: 600)
        let host = try AgentHost(terminal: nil, backend: launch, checkFrame: frame)
        let page = host.page
        let window = mount(page, 820)
        defer { window.close() }
        host.capture = { [weak page] name in
            guard let page, name.range(of: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", options: .regularExpression) != nil else {
                throw AppFailure("Use a simple snapshot name of at most 64 characters.")
            }
            try await snapshot(page, directory.appendingPathComponent("capture-\(name).png"))
        }
        try host.start()
        defer { host.finishCheck() }
        try await ready(page)
        let result = try await page.view.callAsyncJavaScript("return JSON.stringify((await (async () => {\n\(script)\n})()) ?? null);", arguments: [:], in: nil, contentWorld: .page)
        guard let json = result as? String else { throw AppFailure("The check did not return JSON.") }
        try Data((json + "\n").utf8).write(to: directory.appendingPathComponent("result.json"), options: .atomic)
        for theme in ["light", "dark"] {
            for (width, height) in [(820, 600), (420, 760)] { try await capture(page, window, width, height, theme, directory) }
        }
        // Zoom reflows the page: no level may widen it past the window.
        for zoom in PageZoom.levels where [0.75, 1.5, 2].contains(zoom) {
            page.view.pageZoom = zoom
            try await capture(page, window, 820, 600, "light", directory, suffix: "-zoom\(Int(zoom * 100))")
        }
    }

    private final class CheckPanel: NSPanel {
        override var canBecomeKey: Bool { true }
    }

    private static func mount(_ page: AgentPage, _ width: Int) -> NSWindow {
        let frame = NSRect(origin: NSScreen.main?.visibleFrame.origin ?? .zero, size: CGSize(width: width, height: 600))
        let window = CheckPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.contentView = page.view
        window.orderFrontRegardless()
        return window
    }

    private static func ready(_ page: AgentPage) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            page.onLoad = { [weak page] in
                page?.onLoad = nil
                page?.onFailure = nil
                continuation.resume()
            }
            page.onFailure = { [weak page] reason in
                page?.onLoad = nil
                page?.onFailure = nil
                continuation.resume(throwing: AppFailure(reason))
            }
            page.load()
        }
        let script = """
        const root = document.documentElement;
        if (root.dataset.ready !== 'true') await new Promise((resolve, reject) => {
          const observer = new MutationObserver(() => { if (root.dataset.ready === 'true') { observer.disconnect(); resolve(); } });
          observer.observe(root, { attributes: true });
          setTimeout(() => { observer.disconnect(); reject(new Error('The page did not become ready: ' + document.body.innerText)); }, 20000);
        });
        if (document.visibilityState !== 'visible') throw new Error('The check page is hidden');
        return true;
        """
        _ = try await page.view.callAsyncJavaScript(script, arguments: [:], in: nil, contentWorld: .page)
    }

    private static func capture(_ page: AgentPage, _ window: NSWindow, _ width: Int, _ height: Int, _ theme: String, _ directory: URL, suffix: String = "") async throws {
        window.appearance = NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
        window.setContentSize(CGSize(width: width, height: height))
        let script = """
        document.documentElement.dataset.theme = theme;
        const main = document.querySelector('main');
        if (main.scrollWidth > main.clientWidth + 1) throw Error('Horizontal overflow at ' + innerWidth);
        const page = document.documentElement;
        if (page.scrollWidth > page.clientWidth + 1) throw Error('Page wider than the window at ' + innerWidth);
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        return true;
        """
        _ = try await page.view.callAsyncJavaScript(script, arguments: ["theme": theme], in: nil, contentWorld: .page)
        try await snapshot(page, directory.appendingPathComponent("agent-\(theme)-\(width < 600 ? "narrow" : "wide")\(suffix).png"))
    }

    private static func snapshot(_ page: AgentPage, _ url: URL) async throws {
        let configuration = WKSnapshotConfiguration()
        configuration.rect = page.view.bounds
        configuration.afterScreenUpdates = true
        let png = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
            page.view.takeSnapshot(with: configuration) { image, error in
                if let error { continuation.resume(throwing: error); return }
                guard let bytes = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: bytes),
                      let png = bitmap.representation(using: .png, properties: [:]) else {
                    continuation.resume(throwing: AppFailure("Could not encode a snapshot.")); return
                }
                continuation.resume(returning: png)
            }
        }
        try png.write(to: url, options: .atomic)
        print(url.path)
    }
}
