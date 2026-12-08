import CoreGraphics
import Darwin

/// A terminal's layout does not include dialogs and search palettes drawn by its client.
/// Require positive evidence from the focused branch, independently of pane hit testing.
enum ClientCover {
    enum Observation: Equatable {
        case clear
        case covered(CGRect, window: CGWindowID? = nil)
        case unanswered
    }

    struct Cache {
        private var window: CGWindowID?
        private var frame: CGRect?
        private(set) var region: CGRect?
        private(set) var controlWindow: CGWindowID?

        mutating func update(window: CGWindowID?, frame: CGRect, _ observation: Observation) {
            if self.window != window || self.frame != frame {
                region = nil
                controlWindow = nil
            }
            self.window = window
            self.frame = frame
            switch observation {
            case .clear:
                region = nil
                controlWindow = nil
            case .covered(let bounds, let control):
                region = window == nil ? nil : bounds
                controlWindow = window == nil ? nil : control
            case .unanswered: break
            }
        }
    }

    private static let dialogs: Set<String> = ["AXDialog", "AXSystemDialog", "AXSheet", "AXPopover"]
    private static let fields: Set<String> = ["AXSearchField", "AXTextField", "AXTextArea", "AXComboBox"]
    private static let collections: Set<String> = ["AXList", "AXTable", "AXOutline"]

    static func scan<T: AccessibilityTree>(
        _ tree: T, host: pid_t, window: T.Node, windowFrame: CGRect, pane: T.Node, paneFrame: CGRect,
        separate: (id: CGWindowID, frame: CGRect)?, expired: () -> Bool
    ) -> Observation {
        var remaining = 52
        func read<V>(_ request: () -> Reply<V>) throws -> V? {
            guard remaining > 0, !expired() else { throw Unanswered.request }
            remaining -= 1
            switch request() {
            case .value(let value): return value
            case .missing: return nil
            case .busy: throw Unanswered.request
            }
        }
        func isDialog(_ node: T.Node, role: String) throws -> Bool {
            if dialogs.contains(role) { return true }
            if role == "AXWindow" || role == "AXGroup" { return try read { tree.subrole(node) }.map(dialogs.contains) ?? false }
            return false
        }
        func visible(_ rect: CGRect, window: CGWindowID? = nil) -> Observation {
            let overlap = rect.intersection(paneFrame)
            return overlap.isEmpty ? .clear : .covered(overlap, window: window)
        }
        func collection(in group: T.Node, excluding branch: T.Node) throws -> Bool {
            for child in try read({ tree.children(group) })?.prefix(8) ?? [] where !tree.same(child, branch) {
                let role = try read { tree.role(child) }
                if let role, collections.contains(role) { return true }
                if role == "AXScrollArea" {
                    for item in try read({ tree.children(child) })?.prefix(4) ?? [] {
                        if let role = try read({ tree.role(item) }), collections.contains(role) { return true }
                    }
                }
            }
            return false
        }
        do {
            guard let focused = try read({ tree.focusedWindow(host) }) else { return .clear }
            if !tree.same(focused, window) {
                // WindowServer already places this same-host cover above the exact backing window.
                guard let separate, let role = try read({ tree.role(focused) }),
                      try isDialog(focused, role: role), let frame = try read({ tree.frame(focused) }),
                      abs(frame.minX - separate.frame.minX) <= 2, abs(frame.minY - separate.frame.minY) <= 2,
                      abs(frame.maxX - separate.frame.maxX) <= 2, abs(frame.maxY - separate.frame.maxY) <= 2 else { return .clear }
                return visible(frame, window: separate.id)
            }
            guard let focus = try read({ tree.focusedElement(host) }), !tree.same(focus, pane),
                  let focusRole = try read({ tree.role(focus) }) else { return .clear }
            let top = windowFrame.insetBy(dx: 12, dy: 12)
            var node = focus
            var child = focus
            var candidate: CGRect?
            var field: CGRect?
            if fields.contains(focusRole), let bounds = try read({ tree.frame(focus) }), bounds.height <= 44 { field = bounds }
            for depth in 0..<10 {
                if tree.same(node, window) { return candidate.map { visible($0) } ?? .clear }
                if tree.same(node, pane) { return .clear }
                let role = depth == 0 ? focusRole : try read { tree.role(node) }
                if let role, candidate == nil {
                    if try isDialog(node, role: role), let bounds = try read({ tree.frame(node) }),
                       !bounds.isEmpty, windowFrame.intersects(bounds) {
                        candidate = bounds.intersection(windowFrame)
                    } else if depth > 0, role == "AXGroup", let field,
                              let bounds = try read({ tree.frame(node) }), bounds.height >= 64,
                              bounds.width >= 140, top.contains(bounds), bounds.contains(field),
                              bounds.intersects(paneFrame), try collection(in: node, excluding: child) {
                        candidate = bounds
                    }
                }
                guard let parent = try read({ tree.parent(node) }) else { return .clear }
                child = node
                node = parent
            }
            return .unanswered
        } catch {
            return .unanswered
        }
    }

    private enum Unanswered: Error { case request }
}
