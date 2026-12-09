import AppKit
import NativePane
import Testing
@testable import Config

@MainActor
@Test func menuOffersTheSharedZoomItemsInAViewMenu() throws {
    let defaults = try #require(UserDefaults(suiteName: "config-menu-\(UUID().uuidString)"))
    var applied: [Double] = []
    let zoom = PageZoom(defaults: defaults) { applied.append($0) }
    let menu = ConfigHost.menu(zoom: zoom)
    let view = try #require(menu.items.first { $0.title == "View" }?.submenu)
    #expect(view.items.map(\.title) == ["Bigger Text", "Smaller Text", "Default Text Size"])
    #expect(view.items.map(\.keyEquivalent) == ["=", "-", "0"])
    #expect(view.items.allSatisfy { $0.target === zoom })
    zoom.zoomIn(nil)
    #expect(applied == [1, 1.1])
}
