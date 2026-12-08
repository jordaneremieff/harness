import CoreGraphics
import Foundation

/// A current placement and a window-server surface above the exact terminal backing window.
/// Window order and bounds are evidence of placement, not a readback of composited pixels.
public enum Presentation {
    public struct Surface {
        public let number: CGWindowID
        public let owner: pid_t

        public init(number: CGWindowID, owner: pid_t) {
            self.number = number
            self.owner = owner
        }
    }

    /// A docked app only needs to move if its own visible surface lies over the control.
    public static func obstructs(control: CGRect, controlWindow: CGWindowID?, backing: Surface, content: Surface, windows: [ServerWindow]) -> Bool {
        let screen = windows.filter(\.onScreen)
        guard let base = screen.firstIndex(where: { $0.number == backing.number && $0.owner == backing.owner }),
              let surface = screen.firstIndex(where: { $0.number == content.number && $0.owner == content.owner }),
              surface < base else { return false }
        if let controlWindow {
            guard let order = screen.firstIndex(where: { $0.number == controlWindow && $0.owner == backing.owner }),
                  surface < order, order < base else { return false }
        }
        return screen[surface].bounds.intersects(control)
    }

    public static func evidenced(
        pane: CGRect, backing: Surface, content: Surface, windows: [ServerWindow]
    ) -> Bool {
        let screen = windows.filter(\.onScreen)
        guard !pane.isEmpty,
              let base = screen.firstIndex(where: { $0.number == backing.number && $0.owner == backing.owner }),
              let surface = screen.firstIndex(where: { $0.number == content.number && $0.owner == content.owner }),
              surface < base,
              screen[base].bounds.insetBy(dx: -1, dy: -1).contains(pane),
              Docking.check(screen[surface].bounds, target: pane) != .missed else { return false }
        // Bounds cannot prove transparency. Do not claim presentation when another window
        // above this surface overlaps the pane.
        return !screen[..<surface].contains { $0.bounds.intersects(pane) }
    }
}

/// One launch observation window, with enough time for an acknowledgement and its bounded read.
public struct PresentationStatus {
    public enum Stage: String {
        case acquired = "Window acquired"
        case docked = "Pane docked"
        case presented = "Presented"
    }

    public static let duration: Duration = .seconds(19)
    private let deadline: ContinuousClock.Instant?
    private var stage: Stage?

    public init(started: ContinuousClock.Instant?) {
        deadline = started?.advanced(by: Self.duration)
    }

    /// No evidence work runs for plan callers or after expiry, including when a record needs clearing.
    public mutating func update(at now: ContinuousClock.Instant, evidence: () -> Stage?) -> String? {
        let next = deadline.map { now < $0 } == true ? evidence() : nil
        guard next != stage else { return nil }
        stage = next
        let value = next.map { "state=idle:app=app-pane:msg=\(Data($0.rawValue.utf8).base64EncodedString())" } ?? "state=clear"
        return "\u{1B}]7501;id=app-pane/presentation:\(value)\u{1B}\\"
    }
}
