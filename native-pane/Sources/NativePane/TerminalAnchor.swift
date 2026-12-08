import AppKit
import ApplicationServices
import OSLog

enum Concealment: String, Sendable {
    case screenLocked = "screen locked"
    case minimised = "host window minimised"
    case applicationHidden = "host application hidden"
    case detached = "terminal element detached"
    case windowNotVerified = "no verified on-screen host window"
    case backingWindowLost = "host window no longer backs the pane during a stalled read"
}

/// Finds the on-screen element that shows this process's terminal and follows its place.
///
/// The process prints a marker in the first row of its own terminal screen. The anchor searches
/// the accessibility text areas of running applications for that marker, reading at most a short
/// start of each text area's visible text. A found element must then show a new marker that the
/// process prints, so that a copy of the screen elsewhere, such as captured output in another
/// pane, never qualifies. While it follows the element, the anchor reads the element's frame, the
/// state of its window and the content of the same window that covers it, and checks that the
/// element still shows the marker. When the pane's environment offers a stacking command
/// (`docs/conventions/pane-stacking.md`), its reports decide which content lies above the pane;
/// otherwise the application's accessibility hit test decides.
///
/// The anchor names no terminal application: any application that exposes its terminal screen as
/// an accessibility text area with a visible character range qualifies. Accessibility access is
/// required; a process that a trusted application starts usually inherits that application's
/// access.
///
/// One background queue reads the accessibility tree. A separate queue checks the last known
/// window if a read stalls. The main actor receives the results, converts coordinates and
/// publishes the status.
@MainActor
public final class TerminalAnchor {
    public struct Placement: Equatable, Sendable {
        /// The element's frame in AppKit screen coordinates: origin at the bottom left of the
        /// primary screen, y upwards.
        public var frame: CGRect
        /// The process that owns the element.
        public var host: pid_t
        /// The window-server number of the window that contains the element, when known.
        public var window: CGWindowID?
        /// The lowest other window of the host that lies over the element, such as a command
        /// palette or a dialog that the host shows above the window that contains the element.
        var coveredBy: CGWindowID?
        /// Parts of the frame that other content of the same window lies over, such as a floating
        /// pane above a tiled one, in AppKit screen coordinates.
        var covers: [CGRect]
        /// A verified client control over this pane, not a region in the terminal layout.
        public var clientCover: CGRect? = nil
        /// The control's own window, if it is separate from the terminal's backing window.
        public var clientControlWindow: CGWindowID? = nil

        /// Whether the covers together leave nothing of the frame visible.
        public var coveredEntirely: Bool {
            CoverRegion.coversEntirely(frame, holes: covers)
        }
    }

    public enum Status: Equatable, Sendable {
        /// This process has no accessibility access, so it cannot find or follow its terminal.
        case untrusted
        /// No element shows the marker now: the terminal is not on screen, for example in a tab
        /// that its application does not show, or its application is not running.
        case searching
        /// The element is on screen at this place.
        case placed(Placement)
        /// The element exists, but its window is not on screen: minimised, hidden, on another
        /// Space or behind a locked screen.
        case concealed(Placement)
    }

    /// The text that the terminal must show in its first row. It changes when a search finds an
    /// element; `onMarker` then asks the terminal to show the new text.
    public private(set) var marker = TerminalAnchor.newMarker()
    public private(set) var status: Status = .searching
    var onChange: ((Status) -> Void)?
    var onMarker: (() -> Void)?
    /// The placement is unchanged, but the panel is outside its place in the window stack.
    var onOrderLost: (() -> Void)?

    /// One step of the worker.
    private let read: @Sendable (String) -> AnchorWorker.Result
    /// The window server's record of one window.
    private let windowInfo: @Sendable (CGWindowID) -> [String: Any]?
    private let idleInterval: TimeInterval?
    private let feed: StackingFeed?
    private let logger: Logger?
    private(set) var concealment: Concealment?
    private let queue = DispatchQueue(label: "local.harness.markdown-reader.terminal-anchor", qos: .userInitiated)
    private let backingQueue = DispatchQueue(label: "local.harness.native-pane.backing-window", qos: .userInitiated)
    private var timer: Timer?
    private var interval: TimeInterval = 0
    private var stepRunning = false
    private var stepGeneration = 0
    private var backingCheckRunning = false
    /// The step during which a window-server check hid the panel.
    private var concealedDuring: Int?
    /// Time after the start of a step after which it counts as stalled and the backing window
    /// is checked, independent of the poll interval.
    private static let stallTime: TimeInterval = 0.1
    private let eventDriven: Bool
    private var subscription: AnchorWorker.Subscription?
    private var wakePending = false
    private var fastUntil = Date.distantPast

    /// Starts the stacking command that the pane's environment offers, if any.
    init(eventDriven: Bool, logger: Logger?, panel: CGWindowID? = nil) {
        self.eventDriven = eventDriven
        self.logger = logger
        feed = StackingFeed.start(logger: logger)
        let worker = AnchorWorker(feed: feed, eventDriven: eventDriven, logger: logger, panel: panel)
        read = { worker.step(marker: $0) }
        windowInfo = Self.windowServerInfo
        idleInterval = nil
        feed?.onReport = { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.wake() } }
        }
    }

    /// Follows the results of `read` instead of the accessibility tree, at `idleInterval` while
    /// nothing changes.
    init(read: @escaping @Sendable (String) -> AnchorWorker.Result,
         windowInfo: @escaping @Sendable (CGWindowID) -> [String: Any]?, idleInterval: TimeInterval) {
        eventDriven = false
        feed = nil
        logger = nil
        self.read = read
        self.windowInfo = windowInfo
        self.idleInterval = idleInterval
    }

    private nonisolated static func windowServerInfo(_ number: CGWindowID) -> [String: Any]? {
        (CGWindowListCopyWindowInfo(.optionIncludingWindow, number) as? [[String: Any]])?.first
    }

    static func newMarker() -> String {
        "reader-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12).lowercased()
    }

    /// Starts following. The first status arrives after the first step.
    func start() {
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(AnchorWorker.messagingTimeout))
        schedule(interval: 0.1)
        step()
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        install(nil)
        wakePending = false
        feed?.stop()
    }

    /// Reads the element again soon and follows it closely for a short time, for a change that
    /// the caller saw first, such as a new terminal size.
    public func refresh() {
        fastUntil = Date().addingTimeInterval(eventDriven ? 0.4 : 1.5)
        wake()
    }

    private func wake() {
        guard timer != nil else { return }
        if stepRunning { wakePending = true } else { step() }
    }

    private func install(_ next: AnchorWorker.Subscription?) {
        guard subscription !== next else { return }
        if let subscription {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(subscription.observer), .commonModes)
            subscription.wake = nil
        }
        subscription = next
        if let next {
            next.wake = { [weak self] in self?.wake() }
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(next.observer), .commonModes)
        }
    }

    private func schedule(interval: TimeInterval) {
        guard interval != self.interval || timer == nil else { return }
        self.interval = interval
        timer?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.step() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    /// Runs one step on the background queue. A step that is still running, for example
    /// because an application answers slowly, is never queued twice. A step that runs longer
    /// than `stallTime` checks the host window, whatever the poll interval.
    private func step() {
        guard timer != nil else { return }
        if stepRunning {
            checkBackingWindow()
            return
        }
        stepRunning = true
        stepGeneration &+= 1
        // Faster poll ticks already check an in-flight step.
        if interval > Self.stallTime, case .placed(let shown) = status, shown.window != nil {
            let generation = stepGeneration
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.stallTime) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.timer != nil, self.stepRunning, self.stepGeneration == generation else { return }
                    self.checkBackingWindow()
                }
            }
        }
        let read = read
        let marker = marker
        queue.async { [weak self] in
            let result = read(marker)
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.finish(result) }
            }
        }
    }

    /// The host can stop answering AX requests throughout its minimise animation, while
    /// its window shrinks out from under the panel. Check the last verified window without
    /// waiting for the AX queue. Only a placement from a step that starts after the check can
    /// show the panel again.
    private func checkBackingWindow() {
        guard !backingCheckRunning, case .placed(let shown) = status, let number = shown.window else { return }
        backingCheckRunning = true
        let generation = stepGeneration
        let pane = Self.appKitRect(shown.frame, primaryHeight: NSScreen.screens.first?.frame.height ?? 0)
        let windowInfo = windowInfo
        backingQueue.async { [weak self] in
            let backed = Self.backsPane(windowInfo(number), host: shown.host, pane: pane)
            DispatchQueue.main.async {
                guard let self else { return }
                self.backingCheckRunning = false
                guard !backed, self.timer != nil, self.stepRunning, self.stepGeneration == generation,
                      self.status == .placed(shown) else { return }
                self.concealedDuring = generation
                self.recordConcealment(.backingWindowLost)
                self.status = .concealed(shown)
                self.onChange?(self.status)
            }
        }
    }

    private func recordConcealment(_ reason: Concealment?) {
        guard reason != concealment else { return }
        concealment = reason
        if let reason { logger?.notice("anchor concealed: \(reason.rawValue, privacy: .public)") }
    }

    private func finish(_ result: AnchorWorker.Result) {
        stepRunning = false
        let concealedNow = concealedDuring == stepGeneration
        concealedDuring = nil
        guard timer != nil else { return }
        install(result.subscription)
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        let next: Status
        var orderLost = false
        switch result.state {
        case .untrusted: next = .untrusted
        case .searching: next = .searching
        case .placed where concealedNow:
            // This step may have read its place before the check; read it again.
            next = status
            wakePending = true
        case .placed(let raw):
            next = .placed(raw.placement(primaryHeight: primaryHeight))
            orderLost = raw.orderLost
        case .concealed(let raw, let reason):
            recordConcealment(reason)
            next = .concealed(raw.placement(primaryHeight: primaryHeight))
        case .unchanged: next = status
        case .found:
            // A window over a place that the anchor no longer follows hides until the found
            // element is confirmed.
            switch status {
            case .placed, .concealed: next = .searching
            case .searching, .untrusted: next = status
            }
            marker = Self.newMarker()
            fastUntil = Date().addingTimeInterval(1)
            onMarker?()
        }
        if case .placed(let shown) = next, case .placed(let before) = status, shown != before, !eventDriven {
            fastUntil = Date().addingTimeInterval(1)
        }
        switch next {
        case .concealed: break
        default: recordConcealment(nil)
        }
        if next != status {
            status = next
            onChange?(next)
        } else if orderLost {
            onOrderLost?()
        }
        let idle = idleInterval ?? (eventDriven && subscription?.paneGeometry == true ? 0.5 : 0.1)
        schedule(interval: result.slow ? 1 : Date() < fastUntil ? (eventDriven ? 1.0 / 30 : 1.0 / 60) : idle)
        if wakePending { wakePending = false; step() }
    }

    // MARK: - Pure helpers

    /// The visible part of a window with holes, as `CoverRegion` computes it. Nil without holes.
    nonisolated static func maskPath(bounds: CGRect, holes: [CGRect]) -> CGPath? {
        guard !holes.isEmpty else { return nil }
        let path = CGMutablePath()
        for rect in CoverRegion.visible(bounds, holes: holes) { path.addRect(rect) }
        return path
    }

    /// Converts an accessibility rectangle (origin at the top left of the primary screen, y
    /// downwards) to AppKit screen coordinates.
    nonisolated static func appKitRect(_ rect: CGRect, primaryHeight: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    /// Whether a window-server record is a normal-level window of `host` at `frame`, given in
    /// accessibility (top-left) coordinates.
    nonisolated static func matches(_ info: [String: Any], host: pid_t, frame: CGRect) -> Bool {
        guard (info[kCGWindowOwnerPID as String] as? pid_t) == host, (info[kCGWindowLayer as String] as? Int) == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
        else { return false }
        return abs(rect.minX - frame.minX) < 2 && abs(rect.minY - frame.minY) < 2
            && abs(rect.width - frame.width) < 2 && abs(rect.height - frame.height) < 2
    }

    /// Whether the drawn host window still backs the pane, in accessibility coordinates.
    nonisolated static func backsPane(_ info: [String: Any]?, host: pid_t, pane: CGRect) -> Bool {
        guard let info, (info[kCGWindowIsOnscreen as String] as? Bool) == true,
              (info[kCGWindowOwnerPID as String] as? pid_t) == host, (info[kCGWindowLayer as String] as? Int) == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
        else { return false }
        return rect.insetBy(dx: -2, dy: -2).contains(pane)
    }

    /// The one record that names the window, or nil when none or several do. Several windows of
    /// one application at the same frame are told apart by title.
    nonisolated static func uniqueWindow(_ records: [[String: Any]], host: pid_t, frame: CGRect, title: String?) -> CGWindowID? {
        let candidates = records.filter { matches($0, host: host, frame: frame) }
        let chosen = candidates.count > 1 ? candidates.filter { ($0[kCGWindowName as String] as? String) == title } : candidates
        guard chosen.count == 1 else { return nil }
        return chosen[0][kCGWindowNumber as String] as? CGWindowID
    }
}

/// The accessibility and window-server work of a `TerminalAnchor`. It runs only on the anchor's
/// queue, one step at a time, and keeps its state there.
final class AnchorWorker: @unchecked Sendable {
    struct RawPlacement: Sendable {
        var frame: CGRect
        var host: pid_t
        var window: CGWindowID?
        var coveredBy: CGWindowID?
        var covers: [CGRect] = []
        var clientCover: CGRect?
        var clientControlWindow: CGWindowID?
        var orderLost = false

        func placement(primaryHeight: CGFloat) -> TerminalAnchor.Placement {
            TerminalAnchor.Placement(
                frame: TerminalAnchor.appKitRect(frame, primaryHeight: primaryHeight),
                host: host,
                window: window,
                coveredBy: coveredBy,
                covers: covers.map { TerminalAnchor.appKitRect($0, primaryHeight: primaryHeight) },
                clientCover: clientCover.map { TerminalAnchor.appKitRect($0, primaryHeight: primaryHeight) },
                clientControlWindow: clientControlWindow
            )
        }
    }

    enum State: Sendable {
        case untrusted, searching, unchanged
        /// A text area shows the marker; the terminal must show a new marker to confirm it.
        case found
        case placed(RawPlacement)
        case concealed(RawPlacement, Concealment)
    }

    struct Result: Sendable {
        var state: State
        /// Ask for the next step in a second, for a locked screen or missing access.
        var slow = false
        var subscription: Subscription?
    }

    /// Longest wait for one answer of an application.
    static let messagingTimeout: TimeInterval = 0.25
    /// Time after the start of a step after which its search starts no new request. The title
    /// reads before the search count towards it; the search still makes one request, so every
    /// step moves it forward. A request that is already waiting can take up to the messaging
    /// timeout.
    static let stepAllowance: TimeInterval = 0.1
    /// Time a found element has to show the new marker.
    static let confirmTime: TimeInterval = 0.6
    /// Consecutive reads without the marker after which the followed element counts as gone,
    /// for example because the application now uses it for another terminal, once they also
    /// span `missTime`. Fast polling after a layout change reads several times within a frame of
    /// the terminal's redraw, so a count alone would drop a pane that is still on screen.
    static let missLimit = 3
    static let missTime: TimeInterval = 0.5
    /// Time between two scans for covering content while the element's frame stays the same.
    static let coverInterval: TimeInterval = 0.25
    /// Time after which a scan for covering content starts no new request; an unfinished scan
    /// keeps the last covers.
    static let scanAllowance: TimeInterval = 0.3
    /// While the application that last showed the marker runs, only every this many rounds
    /// search the other applications as well.
    static let wideRoundEvery = 8

    private let tree = LiveTree()
    private var search = AnchorSearch<LiveTree>()
    private var element: AXUIElement?
    private var windowElement: AXUIElement?
    /// The application whose element showed a confirmed marker last.
    private var host: pid_t?
    private var candidate: (found: AnchorSearch<LiveTree>.Found, marker: String, until: Date)?
    private var misses = 0
    private var firstMiss: Date?
    /// The window that last showed the element and its title then. A changed title, such as a
    /// switch to another tab of that window, starts the next round at once.
    private var lostWindow: (element: AXUIElement, title: String?)?
    private var lastFront: String?
    private var rounds = 0
    private var nextRound = Date.distantPast
    private var cachedWindow: CGWindowID?
    private var covers: [CGRect] = []
    private var detached = false
    private var coversFrame: CGRect?
    private var coversGeneration: Int?
    private var coversAt = Date.distantPast
    private var clientCover = ClientCover.Cache()
    private var clientCoverAt = Date.distantPast
    private var clientCoverFrame: CGRect?
    private var clientCoverWindow: CGWindowID?
    private let feed: StackingFeed?
    private let logger: Logger?
    private let panel: CGWindowID?
    private var lastCoverScan: CoverDiagnostic?

    private struct CoverDiagnostic: Equatable {
        let helper: String
        let source: CoverScan.Source?
        let outcome: String
    }

    final class Subscription: @unchecked Sendable {
        let observer: AXObserver
        private(set) var paneGeometry = false
        // Only the main run loop reads or writes wake. The worker registers before attachment.
        var wake: (@MainActor () -> Void)?

        init?(host: pid_t, element: AXUIElement, window: AXUIElement) {
            var raw: AXObserver?
            guard AXObserverCreate(host, { _, _, _, ref in
                guard let ref else { return }
                let subscription = Unmanaged<Subscription>.fromOpaque(ref).takeUnretainedValue()
                MainActor.assumeIsolated { subscription.wake?() }
            }, &raw) == .success, let raw else { return nil }
            observer = raw
            let context = Unmanaged.passUnretained(self).toOpaque()
            let app = AXUIElementCreateApplication(host)
            _ = AXObserverAddNotification(raw, app, kAXFocusedWindowChangedNotification as CFString, context)
            for target in [window, element] {
                _ = AXObserverAddNotification(raw, target, kAXUIElementDestroyedNotification as CFString, context)
                for name in [kAXMovedNotification, kAXResizedNotification] {
                    if AXObserverAddNotification(raw, target, name as CFString, context) == .success, CFEqual(target, element) {
                        paneGeometry = true
                    }
                }
            }
            for name in [kAXWindowMovedNotification, kAXWindowResizedNotification] {
                _ = AXObserverAddNotification(raw, window, name as CFString, context)
            }
        }
    }

    private let eventDriven: Bool
    private var subscription: Subscription?
    private var observedPair: (AXUIElement, AXUIElement)?

    init(feed: StackingFeed?, eventDriven: Bool = false, logger: Logger? = nil, panel: CGWindowID? = nil) {
        self.feed = feed
        self.eventDriven = eventDriven
        self.logger = logger
        self.panel = panel
    }

    func step(marker: String) -> Result {
        var result = readPlacement(marker: marker)
        if eventDriven, let element, let windowElement, let host {
            if observedPair.map({ !CFEqual($0.0, element) || !CFEqual($0.1, windowElement) }) ?? true {
                observedPair = (element, windowElement)
                subscription = Subscription(host: host, element: element, window: windowElement)
            }
        } else {
            observedPair = nil
            subscription = nil
        }
        result.subscription = subscription
        return result
    }

    private func readPlacement(marker: String) -> Result {
        let deadline = DispatchTime.now() + Self.stepAllowance
        guard AXIsProcessTrusted() else { return Result(state: .untrusted, slow: true) }
        // Nothing is visible behind a locked screen, and applications answer few accessibility
        // requests there; keep the last place and wait.
        if Self.screenLocked() {
            guard let element, let host = Self.pid(element), let frame = tree.frame(element).value else { return Result(state: .unchanged, slow: true) }
            return Result(state: .concealed(RawPlacement(frame: frame, host: host, window: cachedWindow, covers: covers), .screenLocked), slow: true)
        }
        if let candidate { return Result(state: confirm(candidate, marker: marker)) }
        if let element {
            if let state = follow(element, marker: marker) { return Result(state: state) }
            lose()
        }
        return Result(state: searchStep(marker: marker, deadline: deadline))
    }

    // MARK: - Following

    /// The element's place and its window's state, or nil when the element is gone. A request
    /// that the application did not answer in time keeps the last state.
    private func follow(_ element: AXUIElement, marker: String) -> State? {
        let frame: CGRect
        switch tree.frame(element) {
        case .value(let value): frame = value
        case .busy: return .unchanged
        case .missing: return nil
        }
        guard frame.width >= 1, frame.height >= 1, let host = Self.pid(element) else { return nil }
        switch tree.visibleText(element, limit: AnchorSearch<LiveTree>.textLimit) {
        case .value(let text) where AnchorSearch<LiveTree>.shows(marker, text):
            misses = 0
            firstMiss = nil
        case .busy: break
        default:
            misses += 1
            let since = firstMiss ?? Date()
            firstMiss = since
            if misses >= Self.missLimit, Date().timeIntervalSince(since) >= Self.missTime { return nil }
        }
        let window = windowElement ?? tree.read(element, kAXWindowAttribute).value.flatMap(LiveTree.element)
        windowElement = window
        let windowFrame = window.flatMap { tree.frame($0).value }
        let minimised = window.flatMap { (tree.read($0, kAXMinimizedAttribute).value as? NSNumber)?.boolValue } ?? false
        let number = windowFrame.flatMap { verifiedWindow(host: host, frame: $0, title: window.flatMap(title)) }
        let stack = number.flatMap { CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .optionIncludingWindow], $0) as? [[String: Any]] }
        let order = number.flatMap { number in stack.map { Self.windowOrder($0, host: host, window: number, panel: panel, over: frame) } }
        if let number, let window, let windowFrame {
            if number != clientCoverWindow || frame != clientCoverFrame || Date() >= clientCoverAt.addingTimeInterval(Self.coverInterval) {
                let separate: (id: CGWindowID, frame: CGRect)? = order?.cover.flatMap { cover in
                    guard let row = stack?.first(where: { ($0[kCGWindowNumber as String] as? CGWindowID) == cover }),
                          let bounds = row[kCGWindowBounds as String] as? [String: Any],
                          let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
                    return (cover, rect)
                }
                let deadline = DispatchTime.now() + Self.stepAllowance
                let observed = ClientCover.scan(tree, host: host, window: window, windowFrame: windowFrame, pane: element,
                                                paneFrame: frame, separate: separate, expired: { DispatchTime.now() >= deadline })
                clientCover.update(window: number, frame: frame, observed)
                clientCoverAt = Date()
                clientCoverWindow = number
                clientCoverFrame = frame
            }
        } else {
            clientCover.update(window: nil, frame: frame, .clear)
            clientCoverWindow = nil
        }
        let stacking = feed?.latest
        if let window, frame != coversFrame || stacking?.generation != coversGeneration || Date() >= coversAt.addingTimeInterval(Self.coverInterval) {
            // A scan that runs out of time or requests keeps the last covers and runs again on
            // the next step.
            let scanDeadline = DispatchTime.now() + Self.scanAllowance
            var source: CoverScan.Source?
            let result = CoverScan.scan(tree, element: element, frame: frame, window: window, application: host, stacking: stacking?.report, observeSource: { source = $0 }, expired: { DispatchTime.now() >= scanDeadline })
            recordCoverScan(stacking?.report, source: source, result: result)
            switch result {
            case .covers(let found):
                covers = found
                detached = false
            case .detached: detached = true
            case nil: break
            }
            if result != nil {
                coversFrame = frame
                coversGeneration = stacking?.generation
                coversAt = Date()
            }
        }
        let placement = RawPlacement(frame: frame, host: host, window: number, coveredBy: order?.cover,
                                     covers: covers, clientCover: clientCover.region, clientControlWindow: clientCover.controlWindow,
                                     orderLost: order?.lost ?? false)
        let hidden = NSRunningApplication(processIdentifier: host)?.isHidden ?? false
        if minimised { return .concealed(placement, .minimised) }
        if hidden { return .concealed(placement, .applicationHidden) }
        if detached { return .concealed(placement, .detached) }
        if number == nil { return .concealed(placement, .windowNotVerified) }
        return .placed(placement)
    }

    private func recordCoverScan(_ report: StackingReport?, source: CoverScan.Source?, result: CoverScan.Result?) {
        guard let logger else { return }
        let helper: String
        switch report {
        case nil: helper = "no report"
        case .some(let report) where report.pane == nil: helper = "pane not in layout"
        case .some(let report) where report.above.isEmpty: helper = "layout without overlaps"
        default: helper = "layout with overlaps"
        }
        let outcome: String
        switch result {
        case .covers(let regions): outcome = regions.isEmpty ? "clear" : "covered"
        case .detached: outcome = "detached"
        case nil: outcome = "incomplete; kept previous covers"
        }
        let next = CoverDiagnostic(helper: helper, source: source, outcome: outcome)
        guard next != lastCoverScan else { return }
        lastCoverScan = next
        logger.notice("cover scan: helper=\(helper, privacy: .public) source=\(source?.rawValue ?? "undecided", privacy: .public) result=\(outcome, privacy: .public)")
    }

    private func lose() {
        if let windowElement { lostWindow = (windowElement, title(windowElement)) }
        element = nil
        windowElement = nil
        cachedWindow = nil
        covers = []
        detached = false
        coversFrame = nil
        coversGeneration = nil
        clientCover = ClientCover.Cache()
        clientCoverWindow = nil
        clientCoverFrame = nil
        misses = 0
        firstMiss = nil
        rounds = 0
        nextRound = .distantPast
        search = AnchorSearch()
    }

    /// The cached window number while that window is on screen at `frame`; otherwise a new
    /// lookup that must find exactly one window.
    private func verifiedWindow(host: pid_t, frame: CGRect, title: String?) -> CGWindowID? {
        if let cachedWindow,
           let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], cachedWindow) as? [[String: Any]])?.first,
           (info[kCGWindowIsOnscreen as String] as? Bool) == true,
           TerminalAnchor.matches(info, host: host, frame: frame) {
            return cachedWindow
        }
        let records = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        cachedWindow = TerminalAnchor.uniqueWindow(records, host: host, frame: frame, title: title)
        return cachedWindow
    }

    /// Reads the front-to-back stack down to the backing window. The panel belongs above that
    /// window and below any overlapping dialog of the host. Other apps are not evidence of loss.
    static func windowOrder(_ list: [[String: Any]], host: pid_t, window: CGWindowID, panel: CGWindowID?, over frame: CGRect) -> (cover: CGWindowID?, lost: Bool) {
        var cover: CGWindowID?
        var sawPanel = false
        var aboveCover = false
        for info in list {
            guard let number = info[kCGWindowNumber as String] as? CGWindowID else { continue }
            if number == window {
                let backed = TerminalAnchor.backsPane(info, host: host, pane: frame)
                return (cover, panel != nil && backed && (!sawPanel || aboveCover))
            }
            if number == panel { sawPanel = true; continue }
            guard (info[kCGWindowOwnerPID as String] as? pid_t) == host,
                  let layer = info[kCGWindowLayer as String] as? Int, layer < Int(CGWindowLevelForKey(.floatingWindow)),
                  let bounds = info[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary), rect.intersects(frame)
            else { continue }
            cover = number
            if sawPanel { aboveCover = true }
        }
        return (cover, false)
    }

    // MARK: - Search

    /// Accepts the found element when it shows the marker that the terminal printed after the
    /// search found it. An element that keeps the older marker is a copy of the terminal's text,
    /// such as captured output in another pane; the round then continues behind it, with the new
    /// marker that no earlier copy shows.
    private func confirm(_ candidate: (found: AnchorSearch<LiveTree>.Found, marker: String, until: Date), marker: String) -> State {
        let reply = tree.visibleText(candidate.found.element, limit: AnchorSearch<LiveTree>.textLimit)
        if marker != candidate.marker, case .value(let text) = reply, AnchorSearch<LiveTree>.shows(marker, text) {
            self.candidate = nil
            element = candidate.found.element
            windowElement = candidate.found.window
            host = candidate.found.application
            lostWindow = nil
            misses = 0
            firstMiss = nil
            rounds = 0
            return follow(candidate.found.element, marker: marker) ?? .searching
        }
        let gone: Bool
        if case .missing = reply { gone = true } else { gone = false }
        if !gone, Date() < candidate.until { return .unchanged }
        self.candidate = nil
        return .searching
    }

    /// Continues the current round, or starts a new one when it is due. A changed title of the
    /// window that last showed the element, or a change of the frontmost window, makes a round
    /// due at once.
    private func searchStep(marker: String, deadline: DispatchTime) -> State {
        let now = Date()
        if let lostWindow {
            let reply = tree.read(lostWindow.element, kAXTitleAttribute)
            if case .busy = reply {} else if (reply.value as? String) != lostWindow.title {
                self.lostWindow = nil
                nextRound = now
                if let host { search.prefer(host) }
            }
        }
        if let front = Self.frontmostApplication(), let frontTitle = frontWindowTitle(front), frontTitle != lastFront {
            lastFront = frontTitle
            nextRound = now
            search.prefer(front)
        }
        if search.roundComplete {
            guard now >= nextRound else { return .searching }
            rounds += 1
            search.begin(roundApplications())
        }
        if let found = search.run(tree, marker: marker, expired: { DispatchTime.now() >= deadline }) {
            candidate = (found, marker, Date().addingTimeInterval(Self.confirmTime))
            return .found
        }
        if search.roundComplete {
            nextRound = now.addingTimeInterval(rounds < 8 ? 0.25 : hostRunning ? 1 : 3)
        }
        return .searching
    }

    /// The applications of a new round: the one that showed the marker last, while it runs, and
    /// on every few rounds, or without such an application, also the frontmost application and
    /// every application with a window on screen, front to back.
    private func roundApplications() -> [pid_t] {
        let own = ProcessInfo.processInfo.processIdentifier
        var list: [pid_t] = []
        if let host, hostRunning {
            list.append(host)
            if rounds % Self.wideRoundEvery != 0 { return list }
        }
        if let front = Self.frontmostApplication(), front != own, !list.contains(front) { list.append(front) }
        for pid in Self.processesWithWindows() where pid != own && !list.contains(pid) { list.append(pid) }
        return list
    }

    private var hostRunning: Bool {
        guard let host, let application = NSRunningApplication(processIdentifier: host) else { return false }
        return !application.isTerminated
    }

    private func title(_ window: AXUIElement) -> String? {
        tree.read(window, kAXTitleAttribute).value as? String
    }

    /// The frontmost application and the title of its focused window; nil when the application
    /// does not answer in time.
    private func frontWindowTitle(_ front: pid_t) -> String? {
        switch tree.read(AXUIElementCreateApplication(front), kAXFocusedWindowAttribute) {
        case .busy: return nil
        case .missing: return "\(front):"
        case .value(let value):
            guard let window = LiveTree.element(value) else { return "\(front):" }
            switch tree.read(window, kAXTitleAttribute) {
            case .busy: return nil
            case .missing: return "\(front):"
            case .value(let title): return "\(front):" + ((title as? String) ?? "")
            }
        }
    }

    // MARK: - Window server facts

    static func screenLocked() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["CGSSessionScreenIsLocked"] as? Bool) == true || (session[kCGSessionOnConsoleKey as String] as? Bool) == false
    }

    static func frontmostApplication() -> pid_t? {
        NSWorkspace.shared.frontmostApplication?.processIdentifier
    }

    /// Processes that own a normal-level window on screen, front to back.
    static func processesWithWindows() -> [pid_t] {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
        var result: [pid_t] = []
        for info in list where (info[kCGWindowLayer as String] as? Int) == 0 {
            if let pid = info[kCGWindowOwnerPID as String] as? pid_t, !result.contains(pid) { result.append(pid) }
        }
        return result
    }

    static func pid(_ element: AXUIElement) -> pid_t? {
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success ? pid : nil
    }
}

