import Foundation

public enum WindowDisposition {
    case ownedBrowser, borrowedBrowser, isolated

    public var followsReplacement: Bool { self == .borrowedBrowser }

    public func restoresGeometry(changed: Bool) -> Bool {
        switch self {
        case .ownedBrowser: false
        case .borrowedBrowser: true
        case .isolated: changed
        }
    }
}

public enum WindowIsolation {
    public enum Choice: Equatable {
        case waiting, ambiguous, selected(Int)
    }

    /// A new-instance receipt needs the exact application and a live, previously absent process.
    public static func acceptsLaunch(app: URL, returned: URL?, pid: Int32, priorPIDs: Set<Int32>,
                                     wasRunning: Bool, isCurrent: Bool) -> Bool {
        guard pid > 0, !priorPIDs.contains(pid), !wasRunning, isCurrent, let returned else { return false }
        return canonical(app).path == canonical(returned).path
    }

    public static func document(_ text: String) -> URL? {
        if text.hasPrefix("/") { return canonical(URL(fileURLWithPath: text)) }
        guard let url = URL(string: text), url.isFileURL, url.host().map({ $0.isEmpty || $0 == "localhost" }) ?? true,
              url.path.hasPrefix("/") else { return nil }
        return canonical(url)
    }

    public static func canonical(_ url: URL) -> URL { url.standardizedFileURL.resolvingSymlinksInPath() }

    /// A new process alone does not distinguish a restored document from the requested one.
    public static func fresh(documents: [URL?], target: URL) -> Choice {
        if documents.count > 1 { return .ambiguous }
        guard let candidate = documents.first ?? nil, canonical(candidate).path == canonical(target).path else { return .waiting }
        return .selected(0)
    }

    public static func attach(titles: [String?], title: String) -> Choice {
        guard !titles.contains(nil) else { return .waiting }
        let matches = titles.indices.filter { titles[$0]?.localizedCaseInsensitiveContains(title) == true }
        if matches.count > 1 { return .ambiguous }
        return matches.first.map(Choice.selected) ?? .waiting
    }
}
