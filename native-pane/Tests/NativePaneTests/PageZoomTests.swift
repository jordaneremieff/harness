import AppKit
import Testing
@testable import NativePane

@MainActor
@Test func pageZoomStepsKeepsAndRestoresItsLevel() throws {
    let suite = "PageZoomTests-\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    var applied: [Double] = []
    let zoom = PageZoom(defaults: defaults) { applied.append($0) }
    #expect(applied == [1], "a first launch applies actual size")
    zoom.zoomIn(nil)
    zoom.zoomIn(nil)
    #expect(zoom.level == 1.25)
    zoom.zoomOut(nil)
    #expect(applied == [1, 1.1, 1.25, 1.1])
    var restored: [Double] = []
    _ = PageZoom(defaults: defaults) { restored.append($0) }
    #expect(restored == [1.1], "the kept level applies at the next launch")
    zoom.actualSize(nil)
    #expect(zoom.level == 1)
    for _ in 0..<20 { zoom.zoomOut(nil) }
    #expect(zoom.level == 0.5, "the range ends at half size")
    let items = try #require(zoom.menu().submenu?.items)
    #expect(items.map(\.keyEquivalent) == ["=", "-", "0"])
    #expect(items.map(\.title) == ["Bigger Text", "Smaller Text", "Default Text Size"])
    #expect(items.allSatisfy { $0.keyEquivalentModifierMask == .command && $0.target === zoom })
    #expect(!zoom.validateMenuItem(items[1]), "Smaller Text is off at the smallest level")
    defaults.set(1.33, forKey: "PageZoom")
    var unknown: [Double] = []
    _ = PageZoom(defaults: defaults) { unknown.append($0) }
    #expect(unknown == [1], "a kept value that is not a level gives actual size")
}
