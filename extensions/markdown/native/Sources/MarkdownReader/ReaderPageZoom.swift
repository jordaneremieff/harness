import AppKit
import NativePane
import ReaderFeature

/// The one page zoom of the reader process. NativePane's `PageZoom` keeps the level in the app's
/// defaults and steps it from the View menu; each level reaches every reader page through
/// `ReaderZoom`, whose steps from the page's zoom row come back here.
@MainActor
enum ReaderPageZoom {
    /// The defaults suite of one check process, so that check runs at the same time never share a
    /// level. The check empties it at start and removes it before it exits.
    static let checkSuite = "local.harness.markdown-reader.check.\(ProcessInfo.processInfo.processIdentifier)"

    static func make(defaults: UserDefaults) -> PageZoom {
        let zoom = PageZoom(defaults: defaults) { level in
            ReaderZoom.shared.update(level: level, canIn: PageZoom.step(level, by: 1) != nil, canOut: PageZoom.step(level, by: -1) != nil)
        }
        ReaderZoom.shared.step = { [weak zoom] step in
            switch step {
            case 1: zoom?.zoomIn(nil)
            case -1: zoom?.zoomOut(nil)
            default: zoom?.actualSize(nil)
            }
        }
        return zoom
    }

    /// Scratch defaults for a check, so that a check never reads or keeps the person's level.
    static func checkDefaults() -> UserDefaults {
        let defaults = UserDefaults(suiteName: checkSuite) ?? UserDefaults()
        defaults.removePersistentDomain(forName: checkSuite)
        return defaults
    }

    /// The zoom's three View menu items (Bigger Text, Smaller Text, Default Text Size), aimed at it.
    static func menuItems(_ zoom: PageZoom) -> [NSMenuItem] {
        guard let menu = zoom.menu().submenu else { return [] }
        let items = menu.items
        menu.removeAllItems()
        return items
    }
}
