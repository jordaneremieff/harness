import AppKit
import Darwin
import Foundation
import WebKit

/// Finds a WebKit content process for offscreen verification.
enum ProcessProbe {
    /// The content process of the web view inside a window, read through WebKit's private
    /// `_webProcessIdentifier` key. Check modes use it to act on exactly their own page.
    @MainActor
    static func webContentProcess(of window: NSWindow) -> pid_t? {
        func find(_ view: NSView) -> WKWebView? {
            if let web = view as? WKWebView { return web }
            for child in view.subviews { if let web = find(child) { return web } }
            return nil
        }
        guard let content = window.contentView, let web = find(content),
              let pid = web.value(forKey: "_webProcessIdentifier") as? Int32, pid > 0 else { return nil }
        return pid
    }
}
