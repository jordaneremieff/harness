import AppKit
import NativePane
import MacPlatform
import MarkdownCore
import ReaderFeature
import WebKit

/// Runs image export, the offscreen WebKit verification and measurements.
@MainActor
struct CheckRunner {
    let mode: LaunchMode
    let windows: WindowManager
    /// The connection that a `--live` launch file supplied, for the Ask check.
    var live: CollaborationConfiguration?

    /// Check modes never replace the user's clipboard. Each run has its own, so that runs at the
    /// same time do not paste each other's text; the run releases it when it ends.
    static let checkPasteboard = NSPasteboard(name: NSPasteboard.Name("local.harness.markdown-reader.check.\(getpid())"))

    static func platform() -> ReaderPlatform {
        ReaderPlatform(
            copyText: { text in
                checkPasteboard.clearContents()
                checkPasteboard.setString(text, forType: .string)
            },
            openExternal: { _ in false },
           
            returnToTerminal: { _ in TerminalReturnResult(pane: .unavailable("check mode"), application: .failed("check mode")) },
            readText: { checkPasteboard.string(forType: .string) }
        )
    }

    func run() async {
        let status: Int32
        switch mode {
        case .exportImage(let input, let output, let width, let maxHeight, let appearance, let review, let darkTheme, let click, let answer):
            if let darkTheme { windows.state.setPresentation(darkTheme: darkTheme) }
            status = await exportImage(input: input, output: output, width: width, maxHeight: maxHeight, appearance: appearance, review: review, click: click, answer: answer)
        #if READER_CHECKS
        case .verify(let output, let only, let images):
            status = await Verification(windows: windows, only: only, images: images.map { URL(fileURLWithPath: $0) }).run(output: output)
        case .sourceCheck(let output, let images):
            status = await SourceVerification(windows: windows, images: images.map { URL(fileURLWithPath: $0) }).run(output: output)
        case .projectCheck(let output, let images, let launchFile):
            if let launchFile {
                status = await ProjectLaunchVerification(launchFile: launchFile).run(output: output)
            } else {
                status = await ProjectVerification(windows: windows, images: images.map { URL(fileURLWithPath: $0) }).run(output: output)
            }
        case .libraryCheck(let output, let images):
            status = await LibraryVerification(windows: windows, images: images.map { URL(fileURLWithPath: $0) }).run(output: output)
        case .codeAskCheck(let check):
            status = await codeAskCheck(check)
        case .askCheck(let store, let document, let text, let seconds, let output):
            status = await askCheck(store: store, document: document, text: text, seconds: seconds, output: output)
        #else
        case .verify, .sourceCheck, .projectCheck, .libraryCheck, .codeAskCheck, .askCheck:
            FileHandle.standardError.write(Data(TerminalText.line("This reader build has no checks; install a check build with node build.mts --checks.").utf8))
            status = 2
        #endif
        case .usage(let text):
            FileHandle.standardError.write(Data(TerminalText.line("usage: MarkdownReader \(text)").utf8))
            status = 2
        case .direct, .pane, .editor, .project:
            status = 0
        }
        Self.checkPasteboard.releaseGlobally()
        UserDefaults.standard.removePersistentDomain(forName: ReaderPageZoom.checkSuite)
        exit(status)
    }

    /// WebKit needs an ordered window for layout, but a check must not activate the app.
    /// A panel that WebKit treats as the key window, as the pane's window is after a person clicks
    /// it, for checks that send real key and mouse events. It never becomes the key window of the
    /// system, so the person's keyboard and focus stay in their own windows while a check runs:
    /// their typing never reaches a check, and a check never takes their typing.
    final class FocusedPanel: NSPanel {
        override var isKeyWindow: Bool { true }
        override var canBecomeKey: Bool { false }
    }

    static func offscreenWindow(page: ReaderWebPage, width: Double, height: Double = 1000, focused: Bool = false) -> NSWindow {
        let window = (focused ? FocusedPanel.self : NSPanel.self).init(contentRect: NSRect(x: -20000, y: -20000, width: width, height: height), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.isExcludedFromWindowsMenu = true
        window.contentView = page.webView
        page.webView.frame = NSRect(x: 0, y: 0, width: width, height: height)
        page.webView.autoresizingMask = [.width, .height]
        page.webView.isInspectable = true
        window.orderFrontRegardless()
        #if READER_CHECKS
        OverflowProbe.register(page.webView)
        #endif
        return window
    }

    static func reference(for path: String) throws -> (DocumentReference, Int?, String?) {
        let target = try OpenIntake.classify(URL(fileURLWithPath: path))
        if case .stored(_, let request, _) = target { return (target.reference, request.revision, request.digest) }
        return (target.reference, nil, nil)
    }

    static func emit(_ object: [String: Any], to output: String?) {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])) ?? Data()
        if let output { try? data.write(to: URL(fileURLWithPath: output)) }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    }

    static func requireReady(_ model: ReaderModel) throws {
        if case .failed(let message) = model.phase { throw CheckError.unavailable(message) }
        if let failure = model.failure { throw CheckError.unavailable(failure) }
        guard model.phase == .ready, model.page.isReady else {
            throw CheckError.unavailable("The bundled reader page is not ready; no substitute page was loaded.")
        }
    }

    /// Waits for one display frame, or 60 ms when the window does not draw frames. WebKit
    /// delivers no animation frames to the off-screen windows that check modes use.
    static let settleFrame = "await Promise.race([new Promise(r => requestAnimationFrame(r)), new Promise(r => setTimeout(r, 60))]); return true;"

    /// Accepts the export's own question and answers the page's review queries for a file without
    /// review data.
    static func answerExportReply(_ message: [String: Any], accepted: ((request: String, thread: String)) -> Void) -> [String: Any] {
        if message["type"] as? String == "prompt", let request = message["requestId"] as? String, let thread = message["threadId"] as? String {
            accepted((request, thread))
            return ["accepted": true]
        }
        guard message["type"] as? String == "query" else { return [:] }
        switch message["kind"] as? String {
        case "reviewDraft": return ["available": false, "version": 0]
        case "reviewComments": return ["available": false, "revision": 0, "comments": []]
        default: return [:]
        }
    }

    /// Opens the Ask card about the document, sends a question and delivers `text` as its answer.
    static func showAnswer(_ text: String, model: ReaderModel, prompt: () -> (request: String, thread: String)?) async throws {
        let sent = try await model.page.callJavaScript("""
        document.getElementById('b-ask').click();
        await new Promise(r => setTimeout(r, 30));
        const item = [...document.querySelectorAll('#activity button')].find(b => b.textContent.includes('Ask about this document'));
        if (!item) return false;
        item.click();
        await new Promise(r => setTimeout(r, 30));
        const field = document.querySelector('[data-role="ask-card"] textarea');
        if (!field) return false;
        field.value = 'Summarise the document.';
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: field.value }));
        const send = document.querySelector('[data-role="ask-card"] .send');
        if (!send || send.disabled) return false;
        send.click();
        return true;
        """) as? Bool
        guard sent == true else { throw CheckError.unavailable("The Ask card did not send its question.") }
        let deadline = Date().addingTimeInterval(3)
        while prompt() == nil, Date() < deadline { _ = try await model.page.callJavaScript(settleFrame) }
        guard let current = prompt() else { throw CheckError.unavailable("The question did not reach the export.") }
        let (request, thread) = current
        for state in ["sent", "working"] {
            _ = try await model.sendEnvelope(["v": ReaderBridgeCodec.envelopeVersion, "type": "promptState", "requestId": request, "threadId": thread, "state": state])
        }
        _ = try await model.sendEnvelope(["v": ReaderBridgeCodec.envelopeVersion, "type": "promptState", "requestId": request, "threadId": thread, "state": "answered", "detail": text])
        _ = try await model.page.callJavaScript("await new Promise(r => setTimeout(r, 200)); return true;")
    }

    static func preparePageForCheck(_ model: ReaderModel) async throws {
        try requireReady(model)
        _ = try await model.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")
    }

    enum CheckError: Error, CustomStringConvertible {
        case unavailable(String)
        var description: String { switch self { case .unavailable(let message): message } }
    }

    func exportImage(input: String, output: String, width: Double, maxHeight: Double, appearance: String?, review: String?, click: String? = nil, answer: String? = nil) async -> Int32 {
        if let appearance { NSApp.appearance = NSAppearance(named: appearance == "dark" ? .darkAqua : .aqua) }
        do {
            let (reference, revision, digest) = try Self.reference(for: input)
            let model = ReaderModel(reference: reference, platform: Self.platform(), state: windows.state)
            let window = Self.offscreenWindow(page: model.page, width: width)
            defer { window.close() }
            var prompt: (request: String, thread: String)?
            if answer != nil { model.page.onMessage = { message in Self.answerExportReply(message) { prompt = $0 } } }
            await model.open(revision: revision, digest: digest, origin: nil)
            try await Self.preparePageForCheck(model)
            if let answer {
                let text = try String(contentsOfFile: answer, encoding: .utf8)
                try await Self.showAnswer(text, model: model) { prompt }
            }
            if let review {
                await model.reviewChanges(base: Int(review), target: model.snapshot?.revision)
                guard model.review.shown != nil else {
                    throw CheckError.unavailable(model.review.failure ?? "The comparison did not appear.")
                }
            }
            let page = model.page
            if let click {
                let clicked = try await page.callJavaScript("const target = document.querySelector(selector); if (!target) return false; target.click(); return true;", arguments: ["selector": click]) as? Bool
                guard clicked == true else { throw CheckError.unavailable("No control matches \(click).") }
                _ = try await page.callJavaScript(Self.settleFrame)
            }
            let fullHeight = try await page.callJavaScript("return document.documentElement.scrollHeight") as? Double ?? 1000
            let height = min(max(fullHeight, 400), maxHeight)
            window.setContentSize(NSSize(width: width, height: height))
            window.contentView?.layoutSubtreeIfNeeded()
            _ = try await page.callJavaScript(Self.settleFrame)
            let configuration = WKSnapshotConfiguration()
            configuration.rect = CGRect(x: 0, y: 0, width: width, height: height)
            configuration.snapshotWidth = NSNumber(value: width)
            let image = try await page.webView.takeSnapshot(configuration: configuration)
            guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff), let png = bitmap.representation(using: .png, properties: [:]) else {
                throw CheckError.unavailable("The exported image could not be encoded as PNG.")
            }
            try png.write(to: URL(fileURLWithPath: output))
            Self.emit([
                "ok": true, "output": output, "bytes": png.count,
                "width": image.size.width, "height": image.size.height,
                "title": model.snapshot?.title ?? "",
                "summary": model.snapshot.map { Provenance.summary($0, rendered: model.rendered, latestRevision: model.latestRevision) } ?? "",
                "totalMilliseconds": model.timings?.totalMilliseconds ?? 0,
                "review": model.review.shown.map { "revision \($0.base) to \($0.target): \($0.line)" } ?? "",
                "documentHeight": fullHeight, "clipped": fullHeight > maxHeight,
            ], to: nil)
            await model.close()
            return 0
        } catch {
            Self.emit(["ok": false, "error": String(describing: error)], to: nil)
            return 1
        }
    }
}
