import AppKit
import OSLog

@MainActor
public final class PaneOverlay: NSObject, NSWindowDelegate {
    public let anchor: TerminalAnchor
    public let window: PaneWindow
    public let content: PaneContentView
    private var placement: TerminalAnchor.Placement?
    private var activation: NSObjectProtocol?
    private(set) var visibility: Visibility?
    public var onChange: (() -> Void)?
    public var ready = true {
        didSet { if ready != oldValue { apply(anchor.status) } }
    }

    enum Visibility: String {
        case shown
        case belowHostWindow = "ordered below another host window"
        case notReady = "hidden: content not ready"
        case notVisible = "not visible after AppKit order"
        case covered = "hidden: pane fully covered"
        case concealed = "hidden: anchor concealed"
        case searching = "hidden: no confirmed anchor"
        case untrusted = "hidden: accessibility not trusted"
        case focusTransfer = "hidden: return focus to terminal"
        case closed = "hidden: window closed"
        case stopped = "hidden: overlay stopped"
    }

    private func recordVisibility(_ next: Visibility) {
        guard next != visibility else { return }
        visibility = next
        paneLog.notice("overlay: \(next.rawValue, privacy: .public)")
    }

    public func start() {
        if case .searching = anchor.status { recordVisibility(.searching) }
        anchor.onChange = { [weak self] in self?.apply($0) }
        anchor.onOrderLost = { [weak self] in self?.restoreOrder() }
        anchor.onMarker = { [weak self] in self?.onChange?() }
        anchor.start()
        activation = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.order() } }
    }

    public func stop() {
        anchor.stop()
        window.orderOut(nil)
        recordVisibility(.stopped)
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
        activation = nil
    }

    private let paneLog: Logger

    public init(background: @escaping () -> NSColor, logger: Logger, eventDriven: Bool = false) {
        paneLog = logger
        let bounds = NSRect(x: 0, y: 0, width: 640, height: 480)
        content = PaneContentView(frame: bounds, background: background)
        let window = PaneWindow(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        self.window = window
        anchor = TerminalAnchor(eventDriven: eventDriven, logger: logger, panel: CGWindowID(exactly: window.windowNumber))
        window.contentView = content
        window.isOpaque = false
        window.backgroundColor = .clear
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.becomesKeyOnlyIfNeeded = false
        window.hasShadow = false
        window.animationBehavior = .none
        window.isMovable = false
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        super.init()
        window.delegate = self
    }

    /// AppKit places windows on whole points and expands a fractional frame outward. The terminal
    /// reports pane edges that move by a fraction of a point when its split layout changes, so an
    /// expanded frame would move the whole pane by a point. Each edge goes to its nearest point.
    static func snapped(_ rect: CGRect) -> CGRect {
        let minX = rect.minX.rounded(), minY = rect.minY.rounded()
        return CGRect(x: minX, y: minY, width: rect.maxX.rounded() - minX, height: rect.maxY.rounded() - minY)
    }

    /// Shows the window over the pane, with holes where other content of the terminal's window
    /// lies over the pane, or hides it.
    func apply(_ status: TerminalAnchor.Status) {
        switch status {
        case .placed(let shown) where !shown.coveredEntirely:
            placement = shown
            let frame = Self.snapped(shown.frame)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            content.prepareBase(width: frame.width, paneHeight: frame.height)
            if window.frame != frame { window.setFrame(frame, display: true) }
            CATransaction.commit()
            let holes = shown.covers.map { $0.offsetBy(dx: -frame.minX, dy: -frame.minY) }
            if holes != content.holes { content.holes = holes }
            if ready, !window.isVisible { window.orderFrontRegardless() }
            order()
            recordOrder(shown)
        case .placed: hide(.covered)
        case .concealed: hide(.concealed)
        case .searching: hide(.searching)
        case .untrusted: hide(.untrusted)
        }
        onChange?()
    }

    private func recordOrder(_ shown: TerminalAnchor.Placement) {
        if window.isVisible {
            recordVisibility(shown.coveredBy == nil ? .shown : .belowHostWindow)
        } else {
            recordVisibility(ready ? .notVisible : .notReady)
        }
    }

    private func hide(_ reason: Visibility) {
        placement = nil
        if window.isVisible { window.orderOut(nil) }
        recordVisibility(reason)
    }

    /// Keeps the window above its host's window. While the host or this app is the active
    /// application the window floats, so that activating the host never covers it. It sits at the
    /// normal level just above the host window when another application is active, so other
    /// applications cover both, and while another window of the host lies over the pane, so that
    /// window, such as a command palette, stays on top.
    private func order() {
        guard let placement, window.isVisible else { return }
        let active = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if placement.coveredBy == nil, active == placement.host || active == ProcessInfo.processInfo.processIdentifier {
            if window.level != .floating { window.level = .floating }
            window.orderFrontRegardless()
        } else {
            restoreOrder()
        }
    }

    /// Restore the panel immediately above its backing window without crossing a dialog or
    /// another application that is already above the host. The content and focus do not change.
    func restoreOrder() {
        guard ready, window.isVisible, let placement else { return }
        if window.level != .normal { window.level = .normal }
        if let number = placement.window { window.order(.above, relativeTo: Int(number)) }
    }

    /// Gives the keyboard back to the terminal. The pane is a non-activating panel, so the
    /// terminal application usually stays frontmost while the panel holds the key window;
    /// activating the terminal alone then changes nothing. Ordering the panel out and back in
    /// without making it key returns key status to the terminal's window.
    public func releaseFocus() {
        guard let placement, let application = NSRunningApplication(processIdentifier: placement.host) else { return }
        if window.isKeyWindow, window.isVisible {
            window.orderOut(nil)
            recordVisibility(.focusTransfer)
            window.orderFrontRegardless()
            order()
            recordOrder(placement)
        }
        application.activate()
    }

    public func windowWillClose(_ notification: Notification) {
        recordVisibility(.closed)
        window.onClose?()
    }

}

/// The panel's content, with holes where other content of the terminal's window lies
/// over the pane. A hole is transparent, so the content below shows through it, and the panel
/// takes no clicks there.
public final class PaneContentView: NSView {
    /// Rectangles in this view's coordinates.
    var holes: [CGRect] = [] {
        didSet { if holes != oldValue { updateMask() } }
    }

    private let background: () -> NSColor
    private let base = CALayer()

    init(frame: NSRect, background: @escaping () -> NSColor) {
        self.background = background
        super.init(frame: frame)
        wantsLayer = true
        layer?.addSublayer(base)
        prepareBase(width: frame.width, paneHeight: frame.height)
    }

    public required init?(coder: NSCoder) { nil }

    public override var wantsUpdateLayer: Bool { true }

    public override func updateLayer() {
        base.backgroundColor = background().cgColor
    }

    func prepareBase(width: CGFloat, paneHeight: CGFloat) {
        base.frame = CGRect(x: 0, y: 0, width: width, height: max(0, paneHeight))
    }

    public override func layout() {
        super.layout()
        updateMask()
    }

    public override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        if holes.contains(where: { $0.contains(local) }) { return nil }
        return super.hitTest(point)
    }

    private func updateMask() {
        guard let layer else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        guard let path = TerminalAnchor.maskPath(bounds: bounds, holes: holes) else {
            layer.mask = nil
            return
        }
        let mask = (layer.mask as? CAShapeLayer) ?? CAShapeLayer()
        mask.frame = bounds
        mask.fillRule = .nonZero
        mask.path = path
        layer.mask = mask
    }
}

/// A non-activating panel whose first click reaches the page.
public final class PaneWindow: NSPanel {
    public var onCancel: (() -> Void)?
    public var onClose: (() -> Void)?

    public override var canBecomeKey: Bool { true }
    public override var canBecomeMain: Bool { true }

    public override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, !isKeyWindow { makeKey() }
        super.sendEvent(event)
    }

    public override func cancelOperation(_ sender: Any?) {
        onCancel?()
    }

    public override func performClose(_ sender: Any?) {
        if let onClose { onClose() } else { close() }
    }

    /// A window without a close button disables Close in the menu; this one closes by its own
    /// control, Command-W and Command-Q.
    public override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        item.action == #selector(performClose(_:)) ? true : super.validateUserInterfaceItem(item)
    }
}
