import Observation
import WebKit

/// The page zoom of every reader page in the process. The app owns the level and its steps and
/// reports each level here; every live reader web view takes it as its `pageZoom`, so the whole
/// page scales together and its width rules reflow it. A page created later takes the current
/// level at creation, and each page's owner sends `payload` with the page's settings.
@MainActor
@Observable
public final class ReaderZoom {
    public static let shared = ReaderZoom()

    /// The level as a fraction of actual size.
    public private(set) var level = 1.0
    public private(set) var canIn = true
    public private(set) var canOut = true
    /// Steps the zoom: 1 bigger, -1 smaller, 0 back to actual size. The app connects its zoom.
    @ObservationIgnored public var step: ((Int) -> Void)?
    @ObservationIgnored private let views = NSHashTable<WKWebView>.weakObjects()

    /// The zoom state that the page shows in its zoom row.
    public var payload: [String: Any] { ["level": level, "canIn": canIn, "canOut": canOut] }

    public func update(level: Double, canIn: Bool, canOut: Bool) {
        self.level = level
        self.canIn = canIn
        self.canOut = canOut
        for view in views.allObjects { view.pageZoom = level }
    }

    func attach(_ view: WKWebView) {
        views.add(view)
        view.pageZoom = level
    }

    /// Calls `change` once after each later change of the state, while `owner` lives.
    public func follow<Owner: AnyObject & Sendable>(_ owner: Owner, _ change: @escaping @MainActor (Owner) async -> Void) {
        _ = withObservationTracking { (level, canIn, canOut) } onChange: { [weak owner] in
            Task { @MainActor [weak owner] in
                guard let owner else { return }
                self.follow(owner, change)
                await change(owner)
            }
        }
    }
}
