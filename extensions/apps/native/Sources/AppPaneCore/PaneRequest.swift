import Foundation

/// What one pane shows: a window of one application, chosen on the command line.
public struct PaneRequest: Equatable, Sendable {
    /// An application name, a bundle identifier, or an absolute path to an application bundle.
    public var app: String
    /// An http or https address that a new browser window opens.
    public var url: URL?
    /// Text that the title of an existing window contains.
    public var window: String?
    public var path: String?
    public var windowIsolation: Bool

    public init(app: String, url: URL? = nil, window: String? = nil, path: String? = nil, windowIsolation: Bool = false) {
        self.app = app
        self.url = url
        self.window = window
        self.path = path
        self.windowIsolation = windowIsolation
    }

    public struct Invalid: Error, Equatable, CustomStringConvertible {
        public var description: String
    }

    public static let usage = "usage: AppPane [--window-isolation-v1] --app <app> [--url <http or https address> | --window <title text> | --path <absolute file or folder>]"

    public static func parse(_ arguments: [String]) throws(Invalid) -> PaneRequest {
        var app: String?
        var url: URL?
        var window: String?
        var path: String?
        let isolation = arguments.first == "--window-isolation-v1"
        var index = isolation ? 1 : 0
        while index < arguments.count {
            let flag = arguments[index]
            guard index + 1 < arguments.count else { throw Invalid(description: "\(flag) needs a value. \(usage)") }
            let value = arguments[index + 1]
            switch flag {
            case "--app" where app == nil:
                guard let text = Self.text(value, limit: 1024) else { throw Invalid(description: "The application is empty or too long.") }
                app = text
            case "--url" where url == nil:
                url = try address(value)
            case "--window" where window == nil:
                guard let text = Self.text(value, limit: 256) else { throw Invalid(description: "The window title text is empty or too long.") }
                window = text
            case "--path" where path == nil:
                path = try filePath(value)
            default:
                throw Invalid(description: "Unexpected argument \(flag). \(usage)")
            }
            index += 2
        }
        guard let app else { throw Invalid(description: usage) }
        if [url != nil, window != nil, path != nil].filter({ $0 }).count > 1 {
            throw Invalid(description: "Use only one of --url, --window, and --path.")
        }
        if (path != nil && !isolation) || (isolation && url != nil) { throw Invalid(description: usage) }
        return PaneRequest(app: app, url: url, window: window, path: path, windowIsolation: isolation)
    }

    public enum Selection: Equatable, Sendable {
        case browser
        case fresh(path: String?)
        case attach(title: String)
    }

    public func selection(browser: Bool) throws(Invalid) -> Selection {
        if browser {
            guard !windowIsolation, path == nil else { throw Invalid(description: "A browser request does not accept a file or folder target.") }
            return .browser
        }
        guard windowIsolation, url == nil else {
            throw Invalid(description: "This non-browser request does not specify window isolation. Use the current App Pane tool or --window-isolation-v1.")
        }
        return window.map { .attach(title: $0) } ?? .fresh(path: path)
    }

    static func filePath(_ value: String) throws(Invalid) -> String {
        guard value.hasPrefix("/"), value.utf8.count <= 4096,
              !value.unicodeScalars.contains(where: { [.control, .format, .surrogate].contains($0.properties.generalCategory) }) else {
            throw Invalid(description: "The target must be an absolute file or folder path without control or format characters.")
        }
        return value
    }

    /// An http or https address of at most 2,048 characters without whitespace or control characters.
    public static func address(_ value: String) throws(Invalid) -> URL {
        guard value.count <= 2048,
              !value.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }),
              let url = URL(string: value), let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = url.host(), !host.isEmpty else {
            throw Invalid(description: "The address must be an http or https URL.")
        }
        return url
    }

    /// Trimmed text without control characters, or nil when it is empty or longer than `limit`.
    static func text(_ value: String, limit: Int) -> String? {
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.count <= limit,
              !trimmed.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { return nil }
        return trimmed
    }
}
