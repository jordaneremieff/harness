import CoreGraphics
import Testing
@testable import NativePane

@Suite struct ClientCoverTests {
    struct Screen {
        let tree = ModelTree()
        let windowFrame = CGRect(x: 0, y: 0, width: 800, height: 640)
        let paneFrame = CGRect(x: 360, y: 30, width: 440, height: 610)
        let picker = CGRect(x: 260, y: 100, width: 320, height: 240)
        let window: Int
        let pane: Int

        init() {
            window = tree.add("AXWindow", windowFrame, window: 1)
            pane = tree.add("AXTextArea", paneFrame, parent: window)
            tree.activeWindow = window
            tree.focused = pane
        }

        func search(in group: Int) -> Int {
            tree.add("AXTextArea", CGRect(x: 280, y: 116, width: 265, height: 20), parent: group)
        }

        func scan(separate: (id: CGWindowID, frame: CGRect)? = nil, expired: () -> Bool = { false }) -> ClientCover.Observation {
            ClientCover.scan(tree, host: 1, window: window, windowFrame: windowFrame, pane: pane,
                             paneFrame: paneFrame, separate: separate, expired: expired)
        }
    }

    @Test func seesFocusedSheetEvenWhenTheLayoutReportsNoOverlap() {
        let screen = Screen()
        let sheet = screen.tree.add("AXSheet", screen.picker, parent: screen.window)
        screen.tree.focused = screen.search(in: sheet)
        let layout = StackingReport(pane: CGRect(x: 0.45, y: 0, width: 0.55, height: 1), above: [])
        #expect(CoverScan.scan(screen.tree, element: screen.pane, frame: screen.paneFrame,
                               window: screen.window, application: 1, stacking: layout) == .covers([]))
        #expect(screen.scan() == .covered(screen.picker.intersection(screen.paneFrame)))
        screen.tree.focused = screen.pane
        #expect(screen.scan() == .clear)
    }

    @Test func needsAnInteriorCollectionBesideTheFocusedQuery() {
        let screen = Screen()
        let group = screen.tree.add("AXGroup", screen.picker, parent: screen.window)
        screen.tree.focused = screen.search(in: group)
        #expect(screen.scan() == .clear)
        let scroll = screen.tree.add("AXScrollArea", screen.picker, parent: group)
        screen.tree.add("AXList", screen.picker, parent: scroll)
        #expect(screen.scan() == .covered(screen.picker.intersection(screen.paneFrame)))
        screen.tree.items[group]?.frame = screen.windowFrame
        #expect(screen.scan() == .clear)
    }

    @Test func ignoresAnOrdinaryFloatingTerminalEvenWhenFocusedAndOverlapping() {
        let screen = Screen()
        let group = screen.tree.add("AXGroup", screen.picker, parent: screen.window)
        let terminal = screen.tree.add("AXTextArea", screen.picker, parent: group)
        screen.tree.focused = terminal
        #expect(screen.scan() == .clear)
    }

    @Test func requiresTheSeparateFocusedDialogToMatchTheVerifiedWindowStack() {
        let screen = Screen()
        let other = screen.tree.add("AXWindow", screen.picker, window: 1)
        screen.tree.activeWindow = other
        #expect(screen.scan(separate: (27, screen.picker)) == .clear)
        screen.tree.subroles[other] = "AXSystemDialog"
        #expect(screen.scan() == .clear)
        #expect(screen.scan(separate: (27, screen.picker.offsetBy(dx: 30, dy: 0))) == .clear)
        #expect(screen.scan(separate: (27, screen.picker)) == .covered(screen.picker.intersection(screen.paneFrame), window: 27))
    }

    @Test func preservesOnlyTheSameVerifiedPlacementWhenAReadDoesNotAnswer() {
        let screen = Screen()
        var cache = ClientCover.Cache()
        cache.update(window: 7, frame: screen.paneFrame, .covered(screen.picker, window: 8))
        screen.tree.late.insert(screen.window)
        let unavailable = screen.scan()
        #expect(unavailable == .unanswered)
        #expect(screen.scan(expired: { true }) == .unanswered)
        cache.update(window: 7, frame: screen.paneFrame, unavailable)
        #expect(cache.region == screen.picker)
        #expect(cache.controlWindow == 8)
        cache.update(window: 9, frame: screen.paneFrame, unavailable)
        #expect(cache.region == nil && cache.controlWindow == nil)
        cache.update(window: 9, frame: screen.paneFrame, .covered(screen.picker))
        cache.update(window: 9, frame: screen.paneFrame, .clear)
        #expect(cache.region == nil)
    }
}
