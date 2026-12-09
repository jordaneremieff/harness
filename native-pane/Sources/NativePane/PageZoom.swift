import AppKit

/// Zoom for an app's page: the standard View menu items (Cmd+=, Cmd+-, Cmd+0) step through fixed
/// levels, the app applies each level to its page, and the level is kept across launches in the
/// app's own defaults. The package holds no page; `apply` receives the level to set.
@MainActor
public final class PageZoom: NSObject {
    /// The levels the menu steps through, as fractions of actual size.
    public static let levels: [Double] = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
    private static let key = "PageZoom"

    public private(set) var level: Double
    private let defaults: UserDefaults
    private let apply: (Double) -> Void

    /// Reads the kept level and applies it once.
    public init(defaults: UserDefaults = .standard, apply: @escaping (Double) -> Void) {
        self.defaults = defaults
        self.apply = apply
        let kept = defaults.double(forKey: Self.key)
        level = Self.levels.contains(kept) ? kept : 1
        super.init()
        apply(level)
    }

    /// The next level above or below `level`, or nil at the end of the range.
    public static func step(_ level: Double, by direction: Int) -> Double? {
        if direction > 0 { return levels.first { $0 > level + 0.001 } }
        return levels.last { $0 < level - 0.001 }
    }

    public func set(_ value: Double) {
        guard Self.levels.contains(value) else { return }
        level = value
        defaults.set(value, forKey: Self.key)
        apply(value)
    }

    @objc public func zoomIn(_ sender: Any?) { Self.step(level, by: 1).map(set) }
    @objc public func zoomOut(_ sender: Any?) { Self.step(level, by: -1).map(set) }
    @objc public func actualSize(_ sender: Any?) { set(1) }

    /// The View menu with the three zoom items, aimed at this zoom, worded as in the Markdown reader.
    public func menu() -> NSMenuItem {
        let menu = NSMenu(title: "View")
        for (title, action, key) in [
            ("Bigger Text", #selector(zoomIn(_:)), "="),
            ("Smaller Text", #selector(zoomOut(_:)), "-"),
            ("Default Text Size", #selector(actualSize(_:)), "0"),
        ] {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.target = self
            menu.addItem(item)
        }
        let holder = NSMenuItem(title: "View", action: nil, keyEquivalent: "")
        holder.submenu = menu
        return holder
    }
}

extension PageZoom: NSMenuItemValidation {
    public func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(zoomIn(_:)): Self.step(level, by: 1) != nil
        case #selector(zoomOut(_:)): Self.step(level, by: -1) != nil
        case #selector(actualSize(_:)): level != 1
        default: true
        }
    }
}
