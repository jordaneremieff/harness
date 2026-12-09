import AgentAppCore
import AppKit
import NativePane
import OSLog

/// The pane: the native overlay over the Rex float that started the app, the page inside it and
/// the backend behind it. The terminal shows a short status and closes the app on Ctrl-C.
@MainActor
final class AgentHost {
    private let overlay = PaneOverlay(background: {
        NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
                ? NSColor(srgbRed: 18 / 255, green: 21 / 255, blue: 26 / 255, alpha: 1)
                : NSColor(srgbRed: 245 / 255, green: 246 / 255, blue: 249 / 255, alpha: 1)
        }
    }, logger: Logger(subsystem: "local.harness.agent-app", category: "pane"), eventDriven: true)
    private let terminal: PaneTerminal?
    let page: AgentPage
    let backend: Backend
    var capture: ((String) async throws -> Void)?
    private var closing = false
    /// The page's zoom, kept across launches; the menu's View items step it.
    private(set) var zoom: PageZoom?
    private var events: Task<Void, Never>?
    private var wantsFocus = true

    init(terminal: PaneTerminal?, backend: Backend.Launch, checkFrame: CGRect? = nil) throws {
        self.terminal = terminal
        self.backend = Backend(backend)
        page = try AgentPage(frame: checkFrame ?? overlay.content.bounds, check: checkFrame != nil)
        page.schemes.views = { [weak self] path in
            guard let self else { throw AppFailure("This Agent app closed.") }
            let reply = try await self.backend.request(PageOperation.viewModule.rawValue, ["path": path])
            guard let parsed = try JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any],
                  parsed["ok"] as? Bool == true, let result = parsed["result"] as? [String: Any],
                  let text = result["text"] as? String else { throw URLError(.fileDoesNotExist) }
            return text
        }
        page.receive = { [weak self] op, fields in
            guard let self else { throw AppFailure("This Agent app closed.") }
            return try await self.handle(op, fields)
        }
        // One chain keeps events in the order the backend wrote them.
        self.backend.onEvent = { [weak self] json in
            guard let self else { return }
            let previous = self.events
            self.events = Task { await previous?.value; await self.page.send("backend", ["json": json]) }
        }
        // The exit notice follows the events the backend wrote before it ended.
        self.backend.onExit = { [weak self] reason in
            guard let self else { return }
            let previous = self.events
            self.events = Task { await previous?.value; await self.page.send("disconnected", ["reason": reason]) }
        }
    }

    func start() throws {
        try backend.start()
        guard let terminal else { return }
        let zoom = PageZoom { [weak page] level in page?.view.pageZoom = level }
        self.zoom = zoom
        NSApp.mainMenu = Self.menu(zoom: zoom)
        overlay.ready = false
        overlay.content.addSubview(page.view)
        overlay.onChange = { [weak self] in self?.place() }
        overlay.window.onClose = { [weak self] in self?.finish() }
        overlay.window.onCancel = { [weak self] in Task { await self?.page.send("cancel") } }
        page.onFailure = { [weak self] reason in
            guard let self else { return }
            self.overlay.ready = false
            self.draw(reason)
        }
        terminal.onResize = { [weak self] in self?.overlay.anchor.refresh() }
        terminal.onHangUp = { [weak self] in self?.finish() }
        terminal.onTerminate = { [weak self] in self?.finish() }
        terminal.onBytes = { [weak self] bytes in
            guard let self else { return }
            if bytes.contains(3) || bytes.contains(4) { finish() }
            else { wantsFocus = true; place() }
        }
        terminal.enter()
        terminal.start()
        draw("Opening the agent window.")
        overlay.start()
        page.load()
    }

    private func draw(_ status: String) {
        terminal?.draw(title: "Agents", identity: "Durable agents", status: status,
                       keys: "Click or press a key to focus the window. Ctrl-C closes.", command: nil, marker: overlay.anchor.marker)
    }

    private func place() {
        guard let terminal else { return }
        terminal.drawMarker(overlay.anchor.marker)
        if wantsFocus, overlay.window.isVisible {
            wantsFocus = false
            overlay.window.makeKeyAndOrderFront(nil)
            overlay.window.makeFirstResponder(page.view)
        }
    }

    private func handle(_ op: PageOperation, _ fields: [String: Any]) async throws -> String {
        guard !closing else { throw AppFailure("This Agent app is closing.") }
        switch op {
        case .ready:
            if terminal != nil { overlay.ready = true }
            place()
            return "{\"ok\":true}"
        case .close:
            guard terminal != nil else { throw AppFailure("The check owns this window's lifetime.") }
            finish()
            return "{\"ok\":true}"
        case .checkSnapshot:
            guard let capture, let name = fields["name"] as? String else { throw AppFailure("Snapshot unavailable.") }
            try await capture(name)
            return "{\"ok\":true}"
        default:
            return try await backend.request(op.rawValue, fields)
        }
    }

    func finishCheck() { closing = true; backend.stop() }

    /// The window goes at once; the backend gets time to finish a start or a message already sent.
    private func finish() {
        guard !closing else { return }
        closing = true
        overlay.releaseFocus()
        overlay.stop()
        terminal?.leave(before: .now() + .milliseconds(600))
        backend.stop(grace: 20) { exit(0) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { exit(0) }
    }

    static func menu(zoom: PageZoom) -> NSMenu {
        let menu = NSMenu()
        let app = NSMenu()
        let appItem = NSMenuItem()
        appItem.submenu = app
        menu.addItem(appItem)
        app.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = NSMenu(title: "Edit")
        let editItem = NSMenuItem()
        editItem.submenu = edit
        menu.addItem(editItem)
        for (title, selector, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        menu.addItem(zoom.menu())
        return menu
    }
}
