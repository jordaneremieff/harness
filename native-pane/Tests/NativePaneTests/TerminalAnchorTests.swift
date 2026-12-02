import CoreGraphics
import Testing
@testable import NativePane

/// Pure parts of the pane reader's placement: coordinates, window matching and terminal text.
@Suite struct TerminalPlacement {
    @Test func convertsAccessibilityFramesToAppKitScreenCoordinates() {
        let pane = CGRect(x: 250, y: 75, width: 1260, height: 470)
        #expect(TerminalAnchor.appKitRect(pane, primaryHeight: 1117) == CGRect(x: 250, y: 572, width: 1260, height: 470))
        // A display above the primary display has negative accessibility y and AppKit y above its height.
        let above = CGRect(x: 0, y: -900, width: 800, height: 600)
        #expect(TerminalAnchor.appKitRect(above, primaryHeight: 1117) == CGRect(x: 0, y: 1417, width: 800, height: 600))
    }

    @Test func matchesOnlyTheHostsNormalWindowAtTheFrame() {
        let frame = CGRect(x: 0, y: 31, width: 1518, height: 522)
        func info(pid: Int32 = 42, layer: Int = 0, x: Double = 0, y: Double = 31, width: Double = 1518) -> [String: Any] {
            [kCGWindowOwnerPID as String: pid, kCGWindowLayer as String: layer, kCGWindowNumber as String: 7,
             kCGWindowBounds as String: ["X": x, "Y": y, "Width": width, "Height": 522.0]]
        }
        #expect(TerminalAnchor.matches(info(), host: 42, frame: frame))
        #expect(TerminalAnchor.matches(info(x: 1.5), host: 42, frame: frame))
        #expect(!TerminalAnchor.matches(info(pid: 43), host: 42, frame: frame))
        #expect(!TerminalAnchor.matches(info(layer: 3), host: 42, frame: frame))
        #expect(!TerminalAnchor.matches(info(width: 1500), host: 42, frame: frame))
    }

    @Test func aShrinkingOrOffscreenHostDoesNotBackThePane() {
        let pane = CGRect(x: 1323, y: 185, width: 469, height: 720)
        func info(_ frame: CGRect, onScreen: Bool = true, pid: Int32 = 42) -> [String: Any] {
            [kCGWindowOwnerPID as String: pid, kCGWindowLayer as String: 0, kCGWindowIsOnscreen as String: onScreen,
             kCGWindowBounds as String: frame.dictionaryRepresentation]
        }
        let full = CGRect(x: 543, y: 103, width: 1257, height: 810)
        let shrinking = CGRect(x: 654, y: 356, width: 1070, height: 755)
        #expect(TerminalAnchor.backsPane(info(full), host: 42, pane: pane))
        #expect(!TerminalAnchor.backsPane(info(shrinking), host: 42, pane: pane))
        #expect(!TerminalAnchor.backsPane(info(full, onScreen: false), host: 42, pane: pane))
        #expect(!TerminalAnchor.backsPane(info(full, pid: 43), host: 42, pane: pane))
        #expect(!TerminalAnchor.backsPane(nil, host: 42, pane: pane))
    }

    @Test func checksThePanelAgainstTheBackingWindowAndItsOverlappingHostWindows() {
        let frame = CGRect(x: 120, y: 100, width: 380, height: 210)
        func row(_ id: CGWindowID, _ pid: pid_t, _ bounds: CGRect = frame, layer: Int = 0) -> [String: Any] {
            [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: pid, kCGWindowLayer as String: layer,
             kCGWindowIsOnscreen as String: true, kCGWindowBounds as String: bounds.dictionaryRepresentation]
        }
        let host = row(7, 42), panel = row(8, 43), dialog = row(9, 42), otherApp = row(10, 44)
        let beside = row(11, 42, frame.offsetBy(dx: frame.width, dy: 0)), floating = row(12, 42, layer: 3)
        func order(_ frontToBack: [[String: Any]]) -> (cover: CGWindowID?, lost: Bool) {
            AnchorWorker.windowOrder(frontToBack, host: 42, window: 7, panel: 8, over: frame)
        }
        #expect(!order([otherApp, beside, floating, panel, host]).lost)
        #expect(order([otherApp, beside, floating, panel, host]).cover == nil)
        #expect(order([otherApp, host]).lost)
        #expect(!order([dialog, otherApp, panel, host]).lost)
        #expect(order([dialog, otherApp, host]).lost)
        let secondDialog = row(13, 42)
        let aboveLowerDialog = order([dialog, panel, secondDialog, host])
        #expect(aboveLowerDialog.cover == 13)
        #expect(aboveLowerDialog.lost)
        #expect(!order([otherApp]).lost)
        #expect(!order([row(7, 99)]).lost)
        #expect(!order([row(7, 42, .zero)]).lost)
    }

    @Test func namesTheHostWindowOnlyWhenOneRecordFits() {
        let frame = CGRect(x: 0, y: 31, width: 1518, height: 522)
        func info(_ number: CGWindowID, title: String) -> [String: Any] {
            [kCGWindowOwnerPID as String: Int32(42), kCGWindowLayer as String: 0, kCGWindowNumber as String: number, kCGWindowName as String: title,
             kCGWindowBounds as String: ["X": 0.0, "Y": 31.0, "Width": 1518.0, "Height": 522.0]]
        }
        #expect(TerminalAnchor.uniqueWindow([info(7, title: "a")], host: 42, frame: frame, title: nil) == 7)
        #expect(TerminalAnchor.uniqueWindow([info(7, title: "a"), info(8, title: "b")], host: 42, frame: frame, title: "b") == 8)
        #expect(TerminalAnchor.uniqueWindow([info(7, title: "a"), info(8, title: "a")], host: 42, frame: frame, title: "a") == nil)
        #expect(TerminalAnchor.uniqueWindow([], host: 42, frame: frame, title: "a") == nil)
    }

    @Test func printableTextCannotControlTheTerminal() {
        let hostile = "Title\u{1B}]52;c;ZXZpbA==\u{07}\u{1B}[2J\u{9B}31m\u{202E}txet\u{2028}end\u{0}"
        let shown = TerminalText.printable(hostile)
        #expect(!shown.unicodeScalars.contains { $0.value < 0x20 || (0x7F...0x9F).contains($0.value) })
        #expect(!shown.contains("\u{202E}"))
        #expect(!shown.contains("\u{2028}"))
        #expect(shown.hasPrefix("Title]52;c;ZXZpbA==[2J31mtxetend"))
        #expect(TerminalText.printable("Reading notes ✓ — día 2") == "Reading notes ✓ — día 2")
    }

    @Test func fitsAndWrapsPlaceholderLines() {
        #expect(TerminalText.fit("abcdef", 4) == "abc…")
        #expect(TerminalText.fit("abc", 4) == "abc")
        #expect(TerminalText.wrap("one two three four", 9) == ["one two", "three", "four"])
        #expect(TerminalText.wrap("averyveryverylongword", 6) == ["avery…"])
    }

    @Test func boundsAndCleansAnErrorLine() {
        let storeId = "\u{1B}]52;c;aGVsbG8=\u{07}\u{1B}[2J\u{9B}31m"
        let line = TerminalText.line("Markdown Reader: md-1 cannot be shown: Invalid document identifier: \(storeId)" + String(repeating: "x", count: 1000))
        #expect(line.hasSuffix("\n"))
        #expect(line.count == 401)
        #expect(!line.dropLast().unicodeScalars.contains { $0.properties.generalCategory == .control })
        #expect(line.hasPrefix("Markdown Reader: md-1 cannot be shown: Invalid document identifier: ]52;c;aGVsbG8=[2J31m"))
    }
}
