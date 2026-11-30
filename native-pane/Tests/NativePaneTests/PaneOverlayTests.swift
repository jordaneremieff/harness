import AppKit
import OSLog
import Testing
@testable import NativePane

@MainActor
struct PaneOverlayTests {
    @Test func keepsTheBottomFixedWhenTheSplitMovesByAFractionOfAPoint() {
        let overlay = PaneOverlay(background: { .black }, logger: Logger(subsystem: "test.NativePane", category: "overlay"))
        overlay.ready = false
        func placed(y: CGFloat, height: CGFloat) -> TerminalAnchor.Placement {
            TerminalAnchor.Placement(frame: CGRect(x: 987.5, y: y, width: 803.5, height: height), host: 0, window: nil,
                                     coveredBy: nil, covers: [])
        }
        overlay.apply(.placed(placed(y: 88.812, height: 185.5)))
        #expect(overlay.visibility == .notReady)
        #expect(overlay.window.frame == CGRect(x: 988, y: 89, width: 803, height: 185))
        overlay.apply(.placed(placed(y: 89.112, height: 160.5)))
        #expect(overlay.window.frame == CGRect(x: 988, y: 89, width: 803, height: 161))
    }

    @Test func distinguishesAFullCoverFromAnUnconfirmedOrConcealedAnchor() {
        let overlay = PaneOverlay(background: { .black }, logger: Logger(subsystem: "test.NativePane", category: "overlay"))
        overlay.ready = false
        let frame = CGRect(x: 10, y: 10, width: 390, height: 290)
        let placement = TerminalAnchor.Placement(frame: frame, host: 0, window: nil, coveredBy: nil, covers: [frame])
        overlay.apply(.placed(placement))
        #expect(overlay.visibility == .covered)
        overlay.apply(.concealed(placement))
        #expect(overlay.visibility == .concealed)
        overlay.apply(.searching)
        #expect(overlay.visibility == .searching)
        overlay.apply(.untrusted)
        #expect(overlay.visibility == .untrusted)
        #expect(!overlay.window.isVisible)
    }
}
