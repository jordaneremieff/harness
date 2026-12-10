import AppKit
import Foundation
import MarkdownCore
import WebKit

/// The native host of the reader page. The interface and its document history live in the page.
@MainActor
public final class ReaderWebPage: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    public let webView: WKWebView
    public private(set) var isReady = false
    public private(set) var documentReady = false
    public private(set) var presentation: String?
    public private(set) var documentKey: String?
    public var onDocumentReady: ((Bool) -> Void)?
    private var documentDelivery = 0
    public var onMessage: (([String: Any]) async throws -> [String: Any])?
    var receiveMessage: ((ReaderBridgeMessage) async throws -> [String: Any]?)?
    public var contentProcessTerminated: (() -> Void)?
    private var readyWaiters: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var loading = false
    private var navigated = false
    private var loadFailure: (any Error)?
    private var closed = false
    /// The page file of the application shell: `index.html` for documents, `project.html` for projects.
    public let entry: String

    public var isInspectable: Bool {
        get { webView.isInspectable }
        set { webView.isInspectable = newValue }
    }

    init(root: URL, assets: AssetTable, entry: String = "index.html") {
        self.entry = entry
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        // macOS 26.2 WebKit can stall on a single sign-on eligibility query for a registered
        // local scheme. The bundled page needs no sign-on. Use the private preference only
        // where its setter exists.
        if configuration.preferences.responds(to: NSSelectorFromString("_setExtensibleSSOEnabled:")) {
            configuration.preferences.setValue(false, forKey: "extensibleSSOEnabled")
        }
        configuration.setURLSchemeHandler(ReaderAppSchemeHandler(resources: ReaderAppResources(root: root)), forURLScheme: "reader-app")
        configuration.setURLSchemeHandler(AssetSchemeHandler(table: assets), forURLScheme: MarkdownRenderer.assetScheme)
        webView = FirstMouseWebView(frame: .zero, configuration: configuration)
        super.init()
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        ReaderZoom.shared.attach(webView)
        webView.setValue(false, forKey: "drawsBackground")
        webView.configuration.userContentController.addScriptMessageHandler(WeakReaderScriptHandler(page: self), contentWorld: .page, name: "reader")
    }

    public convenience init(webRoot: URL, entry: String = "index.html") {
        self.init(root: webRoot, assets: AssetTable(), entry: entry)
    }

    /// Loads only the application shell and waits for its ready message. No document HTML is loaded.
    public func load() async throws {
        guard !closed else { throw CancellationError() }
        if isReady { return }
        if let loadFailure { throw loadFailure }
        if !loading {
            loading = true
            navigated = false
            webView.load(URLRequest(url: URL(string: "reader-app://app/" + entry)!))
        }
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                if isReady { continuation.resume(); return }
                readyWaiters[id] = continuation
                Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(15))
                    self?.readyWaiters.removeValue(forKey: id)?.resume(throwing: URLError(.timedOut))
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.readyWaiters.removeValue(forKey: id)?.resume(throwing: CancellationError())
            }
        }
    }

    public func close() {
        guard !closed else { return }
        closed = true
        webView.stopLoading()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "reader", contentWorld: .page)
        isReady = false
        fail(CancellationError())
    }

    public func reload() async throws {
        invalidateDocument()
        isReady = false
        loading = false
        loadFailure = nil
        try await load()
    }

    public func callJavaScript(_ body: String, arguments: [String: Any] = [:], contentWorld: WKContentWorld = .page) async throws -> Any? {
        try await webView.callAsyncJavaScript(body, arguments: arguments, in: nil, contentWorld: contentWorld)
    }

    @discardableResult
    public func send(_ envelope: [String: Any]) async throws -> Any? {
        try await send(envelope, mayInstall: { true })
    }

    @discardableResult
    func send(_ envelope: [String: Any], mayInstall: @MainActor () -> Bool) async throws -> Any? {
        try ReaderBridgeCodec.validateNativeEnvelope(envelope)
        try Task.checkCancellation()
        let document = envelope["type"] as? String == "document"
        let empty = envelope["type"] as? String == "empty"
        let token = envelope["presentation"] as? String
        let key = (envelope["meta"] as? [String: Any])?["documentKey"] as? String
        if document {
            guard let token, UUID(uuidString: token) != nil, let key, UUID(uuidString: key) != nil else {
                throw ReaderBridgeError.invalid("Missing document identity")
            }
            supersedeDocumentDelivery()
        } else if empty {
            supersedeDocumentDelivery()
        }
        let delivery = documentDelivery
        try await load()
        let previous = (presentation, documentKey, documentReady)
        if document {
            try Task.checkCancellation()
            guard delivery == documentDelivery else { throw DisplayWait.Superseded() }
            guard mayInstall() else { throw CancellationError() }
            clearDocumentReceipt()
        } else if empty {
            try Task.checkCancellation()
            guard delivery == documentDelivery else { throw DisplayWait.Superseded() }
            clearDocumentReceipt()
        }
        let result = try await callJavaScript("return reader.receive(m)", arguments: ["m": envelope])
        if document {
            try Task.checkCancellation()
            guard delivery == documentDelivery, !closed, isReady else { throw DisplayWait.Superseded() }
            guard let accepted = result as? Bool else { throw ReaderBridgeError.invalid("Missing page receipt") }
            guard accepted else {
                (presentation, documentKey) = (previous.0, previous.1)
                setDocumentReady(previous.2)
                throw CancellationError()
            }
            presentation = token
            documentKey = key
            setDocumentReady(true)
        } else if envelope["type"] as? String == "documentMetadata", result as? Bool == true,
                  let token, token == presentation, let key, UUID(uuidString: key) != nil,
                  documentKey == envelope["previousDocumentKey"] as? String {
            documentKey = key
        } else if envelope["type"] as? String == "ack", result as? Bool == true,
                  let token, token == presentation, let key, UUID(uuidString: key) != nil {
            documentKey = key
        }
        return result
    }

    private func setDocumentReady(_ ready: Bool) {
        guard documentReady != ready else { return }
        documentReady = ready
        onDocumentReady?(ready)
    }

    /// A newer model request supersedes in-flight sends but leaves an already accepted page intact.
    func supersedeDocumentDelivery() { documentDelivery += 1 }

    private func invalidateDocument() {
        supersedeDocumentDelivery()
        clearDocumentReceipt()
    }

    private func clearDocumentReceipt() {
        presentation = nil
        documentKey = nil
        setDocumentReady(false)
    }

    public func snapshot(_ configuration: WKSnapshotConfiguration? = nil) async throws -> NSImage {
        try await webView.takeSnapshot(configuration: configuration)
    }

    @MainActor public struct ExportFormat {
        let configuration: WKPDFConfiguration
        public static func pdf() -> Self { Self(configuration: WKPDFConfiguration()) }
    }

    public func exported(as format: ExportFormat) async throws -> Data {
        try await webView.pdf(configuration: format.configuration)
    }

    public func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                                      replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        Task { @MainActor in
            var request: ReaderBridgeMessage?
            do {
                guard !closed else { throw CancellationError() }
                guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == "reader-app",
                      message.frameInfo.securityOrigin.host == "app" else { throw URLError(.noPermissionsToReadFile) }
                let decoded = try ReaderBridgeCodec.decode(body: message.body)
                request = decoded
                if decoded.type == .ready {
                    isReady = true
                    loading = false
                    let waiters = Array(readyWaiters.values)
                    readyWaiters.removeAll()
                    for waiter in waiters { waiter.resume() }
                }
                let owned = try await receiveMessage?(decoded)
                let result: [String: Any]
                if let owned { result = owned }
                else if let onMessage, let fields = message.body as? [String: Any] { result = try await onMessage(fields) }
                else { result = [:] }
                var reply = result
                reply["v"] = ReaderBridgeCodec.envelopeVersion; reply["type"] = "reply"; reply["ok"] = true
                if let id = decoded.id { reply["id"] = id }
                try ReaderBridgeCodec.validateReply(reply, request: decoded)
                replyHandler(reply, nil)
            } catch {
                // A page of another install ends this page's load; the reader says what happened.
                if error as? ReaderBridgeError == .version { fail(error) }
                let detail = String(decoding: error.localizedDescription.utf8.prefix(4096), as: UTF8.self)
                var reply: [String: Any] = ["v": ReaderBridgeCodec.envelopeVersion, "type": "reply", "ok": false, "error": detail]
                if let id = request?.id { reply["id"] = id }
                if let request {
                    do { try ReaderBridgeCodec.validateReply(reply, request: request) }
                    catch { replyHandler(nil, "The reader could not encode a bounded reply."); return }
                }
                replyHandler(reply, nil)
            }
        }
    }

    public func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        if loading, !navigated, navigationAction.targetFrame?.isMainFrame == true,
           url?.absoluteString == "reader-app://app/" + entry {
            navigated = true
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { fail(error) }
    public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { fail(error) }
    private func fail(_ error: any Error) {
        invalidateDocument()
        isReady = false
        loadFailure = error
        loading = false
        let waiters = Array(readyWaiters.values)
        readyWaiters.removeAll()
        for waiter in waiters { waiter.resume(throwing: error) }
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        isReady = false
        loading = false
        loadFailure = nil
        fail(URLError(.networkConnectionLost))
        loadFailure = nil
        contentProcessTerminated?()
    }
}

@MainActor
private final class WeakReaderScriptHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var page: ReaderWebPage?
    init(page: ReaderWebPage) { self.page = page }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard let page else { replyHandler(nil, "The reader closed."); return }
        page.userContentController(userContentController, didReceive: message, replyHandler: replyHandler)
    }
}

@MainActor
private final class FirstMouseWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    /// Control-Tab and Shift-Control-Tab cycle pane tabs instead of moving WebKit focus.
    override func keyDown(with event: NSEvent) {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let isTab = event.keyCode == 48 || event.charactersIgnoringModifiers == "\t" || event.charactersIgnoringModifiers == "\u{19}"
        if isTab, flags == .control || flags == [.control, .shift], window?.performKeyEquivalent(with: event) == true {
            return
        }
        super.keyDown(with: event)
    }

    /// The page draws the reader's own context menu and cancels WebKit's. Any menu that WebKit
    /// still builds, for example before the page has loaded, is emptied and its tracking cancelled.
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        ReaderContextMenu.suppress(menu)
    }
}

/// The native side of the reader's context menu: none. The page owns the menu and its actions.
public enum ReaderContextMenu {
    @MainActor public static func suppress(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.cancelTrackingWithoutAnimation()
    }
}
