import AgentAppCore
import AppKit
import WebKit

/// The app's one web page. Messages carry an operation and a JSON body; replies are JSON text that
/// the page parses itself.
@MainActor
final class AgentPage: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    let address: URL
    let view: WKWebView
    var receive: ((PageOperation, [String: Any]) async throws -> String)?
    var onFailure: ((String) -> Void)?
    var onLoad: (() -> Void)?
    let schemes: AppSchemeHandler

    init(frame: CGRect, check: Bool = false) throws {
        guard let root = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true),
              FileManager.default.isReadableFile(atPath: root.appendingPathComponent("index.html").path) else {
            throw AppFailure("The Agent app is missing its interface files.")
        }
        var parts = URLComponents(string: "\(AppResources.scheme)://app/index.html")!
        if check { parts.queryItems = [URLQueryItem(name: "check", value: "1")] }
        address = parts.url!
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.tabFocusesLinks = true
        let schemes = AppSchemeHandler(resources: AppResources(root: root))
        configuration.setURLSchemeHandler(schemes, forURLScheme: AppResources.scheme)
        self.schemes = schemes
        view = PaneWebView(frame: frame, configuration: configuration)
        view.autoresizingMask = [.width, .height]
        super.init()
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "agent")
        view.navigationDelegate = self
    }

    func load() { view.load(URLRequest(url: address)) }

    /// Deliver one event; false when the page has no handler yet.
    @discardableResult
    func send(_ type: String, _ fields: [String: Any] = [:]) async -> Bool {
        var message = fields
        message["type"] = type
        do {
            return try await view.callAsyncJavaScript("if (!globalThis.agentEvent) return false; globalThis.agentEvent(event); return true;", arguments: ["event": message], in: nil, contentWorld: .page) as? Bool == true
        } catch { return false }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == address,
              message.frameInfo.securityOrigin.protocol == AppResources.scheme,
              message.frameInfo.securityOrigin.host == "app",
              let envelope = message.body as? [String: Any], let name = envelope["op"] as? String,
              let op = PageOperation(rawValue: name), let text = envelope["body"] as? String,
              let fields = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              let receive else {
            return (nil, "Invalid Agent app message.")
        }
        do { return (try await receive(op, fields), nil) }
        catch { return (nil, error.localizedDescription) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.targetFrame?.isMainFrame == true && action.request.url == address ? .allow : .cancel
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { onLoad?() }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { onFailure?("The Agent app's page stopped. Run /agent new again.") }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { onFailure?(error.localizedDescription) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { onFailure?(error.localizedDescription) }
}

private final class PaneWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
