import AppPaneCore
import CoreGraphics
import Testing

struct PresentationTests {
    private let pane = CGRect(x: 100, y: 100, width: 400, height: 200)
    private let backing = Presentation.Surface(number: 1, owner: 10)
    private let direct = Presentation.Surface(number: 2, owner: 20)
    private let mirror = Presentation.Surface(number: 3, owner: 30)

    @Test func onlyTheExactSurfaceAboveTheBackingWindowQualifies() {
        let terminal = ServerWindow(number: 1, owner: 10, bounds: CGRect(x: 50, y: 50, width: 600, height: 500))
        let window = ServerWindow(number: 2, owner: 20, bounds: pane)
        let panel = ServerWindow(number: 3, owner: 30, bounds: pane)
        let overlap = ServerWindow(number: 4, owner: 40, bounds: pane.offsetBy(dx: 15, dy: 20))
        let stale = ServerWindow(number: 2, owner: 21, bounds: pane)
        let hidden = ServerWindow(number: 2, owner: 20, bounds: pane, onScreen: false)
        let misplaced = ServerWindow(number: 2, owner: 20, bounds: pane.offsetBy(dx: 3, dy: 0))
        func evidence(_ windows: [ServerWindow], for surface: Presentation.Surface) -> Bool {
            Presentation.evidenced(pane: pane, backing: backing, content: surface, windows: windows)
        }
        #expect(evidence([window, terminal], for: direct))
        #expect(evidence([panel, terminal, window], for: mirror))
        for windows in [[window], [terminal, window], [stale, terminal], [hidden, terminal], [misplaced, terminal], [overlap, window, terminal]] {
            #expect(!evidence(windows, for: direct))
        }
        #expect(!evidence([overlap, panel, terminal], for: mirror))
        #expect(!evidence([panel, terminal], for: direct))
    }

    @Test func yieldsTheAssociatedWindowOnlyWhenItObstructsTheClientControl() {
        let terminal = ServerWindow(number: 1, owner: 10, bounds: pane)
        let dock = ServerWindow(number: 2, owner: 20, bounds: pane)
        let control = pane.insetBy(dx: 20, dy: 20)
        let sheet = ServerWindow(number: 4, owner: 10, bounds: control)
        let stolen = ServerWindow(number: 2, owner: 21, bounds: pane)
        let away = ServerWindow(number: 2, owner: 20, bounds: pane.offsetBy(dx: 600, dy: 0))
        func obstructs(_ windows: [ServerWindow], sheet: CGWindowID? = nil) -> Bool {
            Presentation.obstructs(control: control, controlWindow: sheet, backing: backing, content: direct, windows: windows)
        }
        #expect(obstructs([dock, terminal]))
        #expect(obstructs([dock, sheet, terminal], sheet: 4))
        #expect(!obstructs([sheet, dock, terminal], sheet: 4))
        #expect(!obstructs([dock, terminal], sheet: 4))
        #expect(!obstructs([terminal, dock]))
        #expect(!obstructs([stolen, terminal]))
        #expect(!obstructs([away, terminal]))
    }

    @Test func exactStatusDistinguishesAndRevokesPresentationEvidence() {
        let start = ContinuousClock.now
        var status = PresentationStatus(started: start)
        let prefix = "\u{1B}]7501;id=app-pane/presentation:state=idle:app=app-pane:msg="
        #expect(status.update(at: start) { nil } == nil)
        #expect(status.update(at: start) { .acquired } == prefix + "V2luZG93IGFjcXVpcmVk\u{1B}\\")
        #expect(status.update(at: start) { .docked } == prefix + "UGFuZSBkb2NrZWQ=\u{1B}\\")
        #expect(status.update(at: start) { .presented } == prefix + "UHJlc2VudGVk\u{1B}\\")
        #expect(status.update(at: start) { .presented } == nil)
        #expect(status.update(at: start) { .docked } == prefix + "UGFuZSBkb2NrZWQ=\u{1B}\\")
        #expect(status.update(at: start) { nil } == "\u{1B}]7501;id=app-pane/presentation:state=clear\u{1B}\\")
    }

    @Test func onlyExplicitLaunchSamplesAndTheDeadlineClearsOnce() {
        let start = ContinuousClock.now
        var verified = PresentationStatus(started: start)
        var plan = PresentationStatus(started: nil)
        var verifiedScans = 0
        var planScans = 0
        var expiredScans = 0
        var expiryFrames: [String] = []
        for tick in 0..<128 {
            let now = start.advanced(by: .milliseconds(tick * 250))
            let expired = now >= start.advanced(by: PresentationStatus.duration)
            if let frame = verified.update(at: now, evidence: {
                if expired { expiredScans += 1 }
                verifiedScans += 1
                return .presented
            }), expired { expiryFrames.append(frame) }
            #expect(plan.update(at: now) { planScans += 1; return .presented } == nil)
        }
        #expect(planScans == 0)
        #expect(expiredScans == 0)
        #expect(verifiedScans == 76)
        #expect(expiryFrames == ["\u{1B}]7501;id=app-pane/presentation:state=clear\u{1B}\\"])
    }
}
