import Foundation

/// Splits the backend's stdout into complete lines. A line longer than the limit is dropped whole,
/// so one oversized message cannot grow memory or shift later messages.
public struct LineBuffer: Sendable {
    public static let limit = 8 * 1024 * 1024
    private var pending = Data()
    private var discarding = false

    public init() {}

    public mutating func append(_ bytes: Data) -> [Data] {
        var lines: [Data] = []
        var rest = bytes[...]
        while let newline = rest.firstIndex(of: 0x0A) {
            let part = rest[rest.startIndex..<newline]
            if discarding {
                discarding = false
            } else if pending.count + part.count <= Self.limit {
                pending.append(part)
                if !pending.isEmpty { lines.append(pending) }
            }
            pending = Data()
            rest = rest[rest.index(after: newline)...]
        }
        if !discarding {
            if pending.count + rest.count > Self.limit {
                pending = Data()
                discarding = true
            } else {
                pending.append(rest)
            }
        }
        return lines
    }
}

/// One message from the backend: the answer to a request, or an event the page receives as it comes.
public enum BackendMessage: Equatable {
    case reply(id: Int, ok: Bool, json: String)
    case event(json: String)
    /// The backend could not read a request well enough to name it; no reply will name it either.
    case refused(json: String)

    public static func parse(_ line: Data) -> BackendMessage? {
        guard let object = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
              let json = String(data: line, encoding: .utf8) else { return nil }
        if let id = object["id"] as? Int, let ok = object["ok"] as? Bool { return .reply(id: id, ok: ok, json: json) }
        if object["event"] as? String == "protocol-error" { return .refused(json: json) }
        if object["event"] is String { return .event(json: json) }
        return nil
    }
}

/// The page's operations. The native shell owns the local ones; the backend answers the rest.
public enum PageOperation: String, CaseIterable, Sendable {
    case `init`, preview, start, agents, more, watch, unwatch, earlier, send, stop, reconnect, control, timers, commands, profile
    case profileSave = "profile-save"
    case details, result
    case taskGraph = "task-graph"
    case taskGraphStop = "task-graph-stop"
    case views
    case viewModule = "view-module"
    case viewRequest = "view-request"
    case viewPane = "view-pane"
    case threads, thread
    case threadPost = "thread-post"
    case efforts
    case effortObserve = "effort-observe"
    case effortMessage = "effort-message"
    case ready, close, checkSnapshot

    public var local: Bool { [.ready, .close, .checkSnapshot].contains(self) }
}
