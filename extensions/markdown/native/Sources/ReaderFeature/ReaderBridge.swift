import CoreFoundation
import Foundation
import MarkdownCore

public enum ReaderBridgeError: Error, Equatable, Sendable, LocalizedError {
    case invalid(String)
    case oversized
    case staleGeneration
    case expectedMismatch
    case invalidRange
    /// The page speaks another envelope version: it and this executable came from different installs.
    case version

    public var errorDescription: String? {
        switch self {
        case .version: "The reader was updated. Close this pane, or quit Markdown Reader, and open it again."
        default: nil
        }
    }
}

public enum ReaderBridgeMessageType: String, Sendable {
    case ready, state, edits, agentRefused, render, lock, prompt, command, query, explorer
    /// Project and Explorer data requests answered by the pane's project service.
    case projectTree, projectFile, projectCompare, projectDiff, projectToken, projectLog
    case projectReviewed, projectSetReviewed

    public var isProject: Bool { rawValue.hasPrefix("project") }
}

public enum ReaderBridgeLock: String, Codable, Sendable { case reading, writing }
public enum ReaderBridgeOrigin: String, Sendable { case person, agent, history }

public struct ReaderBridgeRange: Equatable, Sendable {
    public let start: Int
    public let end: Int
    public init(start: Int, end: Int) { self.start = start; self.end = end }

    /// A caret at either edge of a held passage belongs to that passage.
    public func overlaps(_ other: Self) -> Bool {
        if start == end { return other.start <= start && start <= other.end }
        if other.start == other.end { return start <= other.start && other.start <= end }
        return start < other.end && other.start < end
    }
}

public struct ReaderBridgeScroll: Equatable, Sendable {
    public let blockStart: Int
    public let offsetY: Double
    public init(blockStart: Int, offsetY: Double) { self.blockStart = blockStart; self.offsetY = offsetY }
}

public struct ReaderBridgeFindState: Equatable, Sendable {
    public let query: String
    public let count: Int
    public let index: Int
    public init(query: String, count: Int, index: Int) { self.query = query; self.count = count; self.index = index }
}

public struct ReaderBridgeSelection: Equatable, Sendable {
    public let text: String
    public let start: Int
    public let end: Int
    public init(text: String, start: Int, end: Int) { self.text = text; self.start = start; self.end = end }
}

public struct ReaderBridgePageState: Equatable, Sendable {
    public var lock: ReaderBridgeLock
    public var canUndo: Bool
    public var canRedo: Bool
    public var canBack: Bool
    public var canForward: Bool
    public var hasSelection: Bool
    public var editingPending = false
    public var findOpen: Bool
    public var held: ReaderBridgeRange?
    public var activeBlock: ReaderBridgeRange?
    public var scroll: ReaderBridgeScroll
    public var find: ReaderBridgeFindState?
    public var selection: ReaderBridgeSelection?
    public var overlay: String?

    public init(lock: ReaderBridgeLock = .reading, canUndo: Bool = false, canRedo: Bool = false,
                canBack: Bool = false, canForward: Bool = false, hasSelection: Bool = false, findOpen: Bool = false, held: ReaderBridgeRange? = nil,
                activeBlock: ReaderBridgeRange? = nil, scroll: ReaderBridgeScroll = .init(blockStart: 0, offsetY: 0),
                find: ReaderBridgeFindState? = nil, selection: ReaderBridgeSelection? = nil, overlay: String? = nil) {
        self.lock = lock; self.canUndo = canUndo; self.canRedo = canRedo
        self.canBack = canBack; self.canForward = canForward
        self.hasSelection = hasSelection; self.findOpen = findOpen
        self.held = held; self.activeBlock = activeBlock; self.scroll = scroll
        self.find = find; self.selection = selection; self.overlay = overlay
    }

    public init(fields: [String: Any]) throws {
        guard let lock = ReaderBridgeLock(rawValue: try BridgeField.string(fields, "lock", limit: 16)) else {
            throw ReaderBridgeError.invalid("lock")
        }
        var overlay: String?
        if let value = fields["overlay"], !(value is NSNull) {
            try BridgeField.choice(fields, "overlay", values: ["review", "image", "details", "source"])
            overlay = value as? String
        }
        self.init(lock: lock, canUndo: try BridgeField.bool(fields, "canUndo"),
                  canRedo: try BridgeField.bool(fields, "canRedo"),
                  canBack: try BridgeField.bool(fields, "canBack"),
                  canForward: try BridgeField.bool(fields, "canForward"),
                  hasSelection: try BridgeField.bool(fields, "hasSelection"),
                  findOpen: try BridgeField.bool(fields, "findOpen"),
                  held: try BridgeField.optionalRange(fields, "held"),
                  activeBlock: try BridgeField.optionalRange(fields, "activeBlock"),
                  scroll: try BridgeField.scroll(fields, "scroll"), overlay: overlay)
        if fields["editingPending"] != nil { editingPending = try BridgeField.bool(fields, "editingPending") }
        if fields["find"] != nil {
            let value = try BridgeField.object(fields, "find")
            try BridgeField.keys(value, allowed: ["query", "count", "index"])
            let count = try BridgeField.integer(value, "count")
            let index = try BridgeField.number(value, "index", magnitude: Double(ReaderBridgeCodec.maxInteger))
            guard index >= -1, index.rounded(.towardZero) == index, index <= Double(count) else {
                throw ReaderBridgeError.invalid("find index")
            }
            find = .init(query: try BridgeField.string(value, "query", limit: 8192, empty: true), count: count, index: Int(index))
        }
        if fields["selection"] != nil {
            let value = try BridgeField.object(fields, "selection")
            try BridgeField.keys(value, allowed: ["text", "start", "end"])
            let range = try BridgeField.range(value)
            selection = .init(text: try BridgeField.string(value, "text", limit: ReaderBridgeCodec.messageLimit, empty: true),
                              start: range.start, end: range.end)
        }
    }
}

public struct ReaderBridgeEdit: Equatable, Sendable {
    public let start: Int
    public let end: Int
    public let text: String
    public let expected: String
    public var range: ReaderBridgeRange { .init(start: start, end: end) }
    public init(start: Int, end: Int, text: String, expected: String) {
        self.start = start; self.end = end; self.text = text; self.expected = expected
    }
}

public struct ReaderBridgeChange: Equatable, Sendable {
    public let baseGeneration: Int
    public let generation: Int
    public let origin: ReaderBridgeOrigin
    public let operationId: String?
    public let edits: [ReaderBridgeEdit]
    public init(baseGeneration: Int, generation: Int, origin: ReaderBridgeOrigin,
                operationId: String? = nil, edits: [ReaderBridgeEdit]) {
        self.baseGeneration = baseGeneration; self.generation = generation
        self.origin = origin; self.operationId = operationId; self.edits = edits
    }

    public init(fields: [String: Any]) throws {
        guard let origin = ReaderBridgeOrigin(rawValue: try BridgeField.string(fields, "origin", limit: 16)) else {
            throw ReaderBridgeError.invalid("origin")
        }
        let base = try BridgeField.integer(fields, "baseGeneration")
        let generation = try BridgeField.integer(fields, "generation")
        guard generation == base + 1 else { throw ReaderBridgeError.invalid("generation") }
        guard let records = fields["edits"] as? [[String: Any]], !records.isEmpty, records.count <= ReaderBridgeCodec.editLimit else {
            throw ReaderBridgeError.invalid("edits")
        }
        var edits: [ReaderBridgeEdit] = []
        var previousEnd = 0, previousStart = -1
        for record in records {
            try BridgeField.keys(record, allowed: ["start", "end", "text", "expected"])
            let range = try BridgeField.range(record)
            guard range.start >= previousEnd, range.start != previousStart else { throw ReaderBridgeError.invalid("edits order") }
            let text = try BridgeField.string(record, "text", limit: ReaderBridgeCodec.sourceLimit, empty: true)
            let expected = try BridgeField.string(record, "expected", limit: ReaderBridgeCodec.sourceLimit, empty: true)
            guard expected.utf16.count == range.end - range.start else { throw ReaderBridgeError.invalid("expected length") }
            edits.append(.init(start: range.start, end: range.end, text: text, expected: expected))
            previousEnd = range.end; previousStart = range.start
        }
        self.init(baseGeneration: base, generation: generation, origin: origin,
                  operationId: try BridgeField.optionalString(fields, "operationId", limit: 256), edits: edits)
    }
}

public struct ReaderBridgeMessage {
    public let type: ReaderBridgeMessageType
    public let id: String?
    /// Validated wire fields, excluding the envelope's v, type and id.
    public let fields: [String: Any]
    public let change: ReaderBridgeChange?
    public let pageState: ReaderBridgePageState?
    public let explorerState: ExplorerState?
}

/// Validates bridge envelopes and applies the transport's independent UTF-8 byte budgets.
public enum ReaderBridgeCodec {
    /// The version of every envelope between the page and the native shell. Each half refuses
    /// every other version.
    public static let envelopeVersion = 7
    public static let messageLimit = 256 * 1024
    public static let sourceLimit = 2 * 1024 * 1024
    public static let renderedLimit = 16 * 1024 * 1024
    public static let editListLimit = 5 * 1024 * 1024
    public static let reviewDraftLimit = 4 * 1024 * 1024
    public static let editLimit = 1024
    public static let maxInteger = 9_007_199_254_740_991

    public static func decode(body: Any) throws -> ReaderBridgeMessage {
        guard let object = body as? [String: Any], JSONSerialization.isValidJSONObject(object) else {
            throw ReaderBridgeError.invalid("object")
        }
        return try decodeObject(object)
    }

    private static func decodeObject(_ object: [String: Any]) throws -> ReaderBridgeMessage {
        guard try BridgeField.integer(object, "v") == envelopeVersion else { throw ReaderBridgeError.version }
        guard let type = ReaderBridgeMessageType(rawValue: try BridgeField.string(object, "type", limit: 32)) else {
            throw ReaderBridgeError.invalid("type")
        }
        if type == .edits { try validateArrayGroup(object, key: "edits", limit: editListLimit) }
        else if type == .command, object["name"] as? String == "setReviewDraft" {
            var metadata = object
            var args = try BridgeField.object(object, "args")
            args.removeValue(forKey: "draft")
            metadata["args"] = args
            try validateJSONSize(metadata, limit: messageLimit)
        } else { try validateJSONSize(object, limit: messageLimit) }
        let id = try BridgeField.optionalString(object, "id", limit: 256)
        var fields = object
        fields.removeValue(forKey: "v"); fields.removeValue(forKey: "type"); fields.removeValue(forKey: "id")
        var change: ReaderBridgeChange?
        var pageState: ReaderBridgePageState?
        var explorerState: ExplorerState?
        switch type {
        case .ready:
            try BridgeField.keys(fields, allowed: [])
        case .state:
            try BridgeField.keys(fields, allowed: ["lock", "overlay", "canUndo", "canRedo", "canBack", "canForward", "hasSelection", "findOpen", "held", "activeBlock", "scroll", "find", "selection", "editingPending"])
            pageState = try ReaderBridgePageState(fields: fields)
        case .edits:
            try BridgeField.keys(fields, allowed: ["presentation", "baseGeneration", "generation", "origin", "operationId", "edits"])
            try validateIdentity(fields, "presentation")
            change = try ReaderBridgeChange(fields: fields)
        case .agentRefused:
            try BridgeField.keys(fields, allowed: ["operationId", "reason", "range"])
            _ = try BridgeField.string(fields, "operationId", limit: 256)
            try BridgeField.choice(fields, "reason", values: ["held", "stale"])
            _ = try BridgeField.optionalRange(fields, "range")
        case .render:
            try BridgeField.keys(fields, allowed: ["generation", "full"])
            _ = try BridgeField.integer(fields, "generation")
            if fields["full"] != nil { _ = try BridgeField.bool(fields, "full") }
        case .lock:
            try BridgeField.keys(fields, allowed: ["lock"])
            try BridgeField.choice(fields, "lock", values: ["reading", "writing"])
        case .prompt where (fields["documentKey"] as? String)?.hasPrefix(projectReviewPrefix) == true:
            try validateCodePrompt(fields)
        case .prompt:
            try BridgeField.keys(fields, allowed: ["documentKey", "presentation", "authoredRevision", "requestId", "threadId", "quote", "quoteRange", "passageAnchor", "text", "annotations", "overall", "generation"])
            try validateIdentity(fields, "documentKey")
            try validateIdentity(fields, "presentation")
            _ = try BridgeField.string(fields, "requestId", limit: 256)
            _ = try BridgeField.string(fields, "threadId", limit: 256)
            _ = try BridgeField.integer(fields, "generation")
            if let value = fields["annotations"] {
                if fields["authoredRevision"] != nil {
                    guard fields["overall"] != nil, try BridgeField.integer(fields, "authoredRevision") > 0 else {
                        throw ReaderBridgeError.invalid("authoredRevision")
                    }
                }
                guard fields["text"] == nil, fields["quote"] == nil, fields["quoteRange"] == nil, fields["passageAnchor"] == nil,
                      let annotations = value as? [[String: Any]], (1...50).contains(annotations.count) else {
                    throw ReaderBridgeError.invalid("annotations")
                }
                for annotation in annotations {
                    try BridgeField.keys(annotation, allowed: ["text", "quote", "quoteRange", "passageAnchor", "authoredRevision"])
                    try validateAnnotation(annotation, nonblank: true)
                }
                // The overall comment of a batch, when the page sends one, has text.
                if let overall = try BridgeField.optionalString(fields, "overall", limit: 64 * 1024),
                   overall.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    throw ReaderBridgeError.invalid("overall")
                }
            } else {
                guard fields["overall"] == nil else { throw ReaderBridgeError.invalid("overall") }
                try validateAnnotation(fields)
            }
        case .command:
            try BridgeField.keys(fields, allowed: ["name", "args"])
            try validateCommand(fields)
        case .query:
            try validateQuery(fields)
        case .explorer:
            try BridgeField.keys(fields, allowed: ["state"])
            explorerState = try ExplorerState(json: BridgeField.object(fields, "state"))
        case .projectTree, .projectFile, .projectCompare, .projectDiff, .projectToken, .projectLog,
             .projectReviewed, .projectSetReviewed:
            try validateProject(type, fields)
        }
        return ReaderBridgeMessage(type: type, id: id, fields: fields, change: change, pageState: pageState, explorerState: explorerState)
    }

    /// The review key of a project page: this prefix and the canonical root.
    public static let projectReviewPrefix = "project:"

    /// A document page names its review by an issued document key, a project page by its review key.
    private static func validateReviewKey(_ fields: [String: Any]) throws {
        let value = try BridgeField.string(fields, "documentKey", limit: projectReviewPrefix.utf8.count + 4096)
        if value.hasPrefix(projectReviewPrefix) {
            let root = value.dropFirst(projectReviewPrefix.count)
            guard root.hasPrefix("/"), !root.utf8.contains(0) else { throw ReaderBridgeError.invalid("documentKey") }
        } else {
            guard value.utf8.count <= 36, UUID(uuidString: value) != nil else { throw ReaderBridgeError.invalid("documentKey") }
        }
    }

    /// A prompt from the project page has no document generation or presentation. A batch has
    /// comments with text and code lines; a question has text and, when it starts its thread, its
    /// lines (`code`) or its file (`about`); a follow-up has text only.
    private static func validateCodePrompt(_ fields: [String: Any]) throws {
        try BridgeField.keys(fields, allowed: ["documentKey", "requestId", "threadId", "annotations", "overall", "authoredRevision", "text", "code", "about"])
        try validateReviewKey(fields)
        let request = try BridgeField.string(fields, "requestId", limit: 256), thread = try BridgeField.string(fields, "threadId", limit: 256)
        guard UUID(uuidString: request) != nil, UUID(uuidString: thread) != nil else { throw ReaderBridgeError.invalid("threadId") }
        guard let value = fields["annotations"] else {
            guard fields["overall"] == nil, fields["authoredRevision"] == nil else { throw ReaderBridgeError.invalid("overall") }
            try validateAnnotation(fields, nonblank: true)
            let named = (fields["code"] != nil ? 1 : 0) + (fields["about"] != nil ? 1 : 0)
            guard request == thread ? named == 1 : named == 0 else { throw ReaderBridgeError.invalid("code") }
            if fields["code"] != nil, CodeAnchor(json: fields["code"]) == nil { throw ReaderBridgeError.invalid("code") }
            if fields["about"] != nil, CodeAbout(json: fields["about"]) == nil { throw ReaderBridgeError.invalid("about") }
            return
        }
        guard request == thread, fields["text"] == nil, fields["code"] == nil, fields["about"] == nil else { throw ReaderBridgeError.invalid("threadId") }
        if fields["authoredRevision"] != nil {
            guard fields["overall"] != nil, try BridgeField.integer(fields, "authoredRevision") > 0 else { throw ReaderBridgeError.invalid("authoredRevision") }
        }
        guard let annotations = value as? [[String: Any]], (1...50).contains(annotations.count) else {
            throw ReaderBridgeError.invalid("annotations")
        }
        for annotation in annotations {
            try BridgeField.keys(annotation, allowed: ["text", "code", "authoredRevision"])
            try validateAnnotation(annotation, nonblank: true)
            guard CodeAnchor(json: annotation["code"]) != nil else { throw ReaderBridgeError.invalid("code") }
        }
        if let overall = try BridgeField.optionalString(fields, "overall", limit: 64 * 1024),
           overall.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw ReaderBridgeError.invalid("overall")
        }
    }

    private static func validateProject(_ type: ReaderBridgeMessageType, _ fields: [String: Any]) throws {
        func path(_ key: String, optional: Bool = false) throws {
            if optional, fields[key] == nil { return }
            guard ProjectPath.isValid(try BridgeField.string(fields, key, limit: 4096)) else { throw ReaderBridgeError.invalid(key) }
        }
        func compare() throws {
            guard ProjectCompare(json: fields["compare"]) != nil else { throw ReaderBridgeError.invalid("compare") }
        }
        switch type {
        case .projectTree:
            try BridgeField.keys(fields, allowed: ["path"])
            try path("path", optional: true)
        case .projectLog:
            try BridgeField.keys(fields, allowed: [])
        case .projectFile:
            try BridgeField.keys(fields, allowed: ["path", "side"])
            try path("path")
            _ = try BridgeField.optionalString(fields, "side", limit: 64)
        case .projectCompare, .projectToken, .projectReviewed:
            try BridgeField.keys(fields, allowed: ["compare"])
            try compare()
        case .projectDiff:
            try BridgeField.keys(fields, allowed: ["compare", "path", "oldPath", "context"])
            try compare()
            try path("path")
            try path("oldPath", optional: true)
            if let context = fields["context"], context as? String != "full" {
                guard try BridgeField.integer(fields, "context", max: 1_000_000) >= 0 else { throw ReaderBridgeError.invalid("context") }
            }
        case .projectSetReviewed:
            try BridgeField.keys(fields, allowed: ["compare", "path", "oldDigest", "newDigest", "reviewed"])
            try compare()
            try path("path")
            // An added file has no old side and a deleted file no new side: that digest is empty.
            _ = try BridgeField.string(fields, "oldDigest", limit: 80, empty: true)
            _ = try BridgeField.string(fields, "newDigest", limit: 80, empty: true)
            _ = try BridgeField.bool(fields, "reviewed")
        default: throw ReaderBridgeError.invalid("type")
        }
    }

    private static func validateIdentity(_ fields: [String: Any], _ key: String) throws {
        let value = try BridgeField.string(fields, key, limit: 36)
        guard UUID(uuidString: value) != nil else { throw ReaderBridgeError.invalid(key) }
    }

    private static func validateAnnotation(_ fields: [String: Any], nonblank: Bool = false) throws {
        let text = try BridgeField.string(fields, "text", limit: 64 * 1024)
        if fields["authoredRevision"] != nil, try BridgeField.integer(fields, "authoredRevision") < 1 {
            throw ReaderBridgeError.invalid("authoredRevision")
        }
        if nonblank && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw ReaderBridgeError.invalid("text")
        }
        _ = try BridgeField.optionalString(fields, "quote", limit: 64 * 1024, empty: true)
        let range = try BridgeField.optionalRange(fields, "quoteRange")
        if fields["passageAnchor"] != nil {
            guard let range else { throw ReaderBridgeError.invalid("quoteRange") }
            try validatePassageAnchor(BridgeField.object(fields, "passageAnchor"), quote: fields["quote"], range: range)
        }
    }

    /// Validates a complete native-to-page envelope before WebKit receives it.
    public static func validateNativeEnvelope(_ fields: [String: Any]) throws {
        guard JSONSerialization.isValidJSONObject(fields) else { throw ReaderBridgeError.invalid("object") }
        guard try BridgeField.integer(fields, "v") == envelopeVersion else { throw ReaderBridgeError.invalid("v") }
        let type = try BridgeField.string(fields, "type", limit: 32)
        _ = try BridgeField.optionalString(fields, "id", limit: 256)
        switch type {
        case "document":
            guard let source = fields["source"] as? String else { throw ReaderBridgeError.invalid("source") }
            guard source.utf8.count <= sourceLimit else { throw ReaderBridgeError.oversized }
            if fields["position"] != nil { _ = try BridgeField.scroll(fields, "position") }
            if fields["base"] != nil {
                let base = try BridgeField.object(fields, "base")
                try BridgeField.keys(base, allowed: ["presentation", "generation"])
                try validateIdentity(base, "presentation")
                guard try BridgeField.integer(fields, "generation") == BridgeField.integer(base, "generation") + 1 else {
                    throw ReaderBridgeError.invalid("base generation")
                }
            }
            // The blocks and the outline come from the rendering, so each takes the rendered bound;
            // a document with thousands of headings has an outline far above a message's bound.
            var rendered = fields
            rendered.removeValue(forKey: "source")
            guard let headings = rendered.removeValue(forKey: "headings") as? [[String: Any]] else { throw ReaderBridgeError.invalid("headings") }
            try validateJSONSize(headings, limit: renderedLimit)
            try validateArrayGroup(rendered, key: "blocks", limit: renderedLimit)
        case "agentApply":
            try validateArrayGroup(fields, key: "edits", limit: editListLimit)
        case "reviewChanged":
            try BridgeField.keys(fields, allowed: ["v", "type"])
        case "empty":
            try BridgeField.keys(fields, allowed: ["v", "type"])
        case "explorer":
            try BridgeField.keys(fields, allowed: ["v", "type", "state"])
            _ = try ExplorerState(json: BridgeField.object(fields, "state"))
            try validateJSONSize(fields, limit: messageLimit)
        case "pane", "project", "projectNavigate", "standing":
            try validateJSONSize(fields, limit: messageLimit)
        case "documentMetadata", "ack", "refused", "claim", "release", "promptState", "connectionState", "saveState", "command", "notice":
            try validateJSONSize(fields, limit: messageLimit)
        default: throw ReaderBridgeError.invalid("type")
        }
    }

    /// The reply includes v/type/ok/id. Only its request grants a large render or review group.
    public static func validateReply(_ fields: [String: Any], request: ReaderBridgeMessage) throws {
        guard JSONSerialization.isValidJSONObject(fields) else { throw ReaderBridgeError.invalid("object") }
        guard try BridgeField.integer(fields, "v") == envelopeVersion,
              try BridgeField.string(fields, "type", limit: 32) == "reply" else { throw ReaderBridgeError.invalid("reply") }
        let id = try BridgeField.optionalString(fields, "id", limit: 256)
        guard id == request.id else { throw ReaderBridgeError.invalid("reply id") }
        let ok = try BridgeField.bool(fields, "ok")
        if !ok { try validateJSONSize(fields, limit: messageLimit); return }
        if request.type == .render {
            try validateArrayGroup(fields, key: "blocks", limit: renderedLimit)
        } else if request.type.isProject {
            try validateProjectReply(fields, request: request)
        } else if request.type == .command, request.fields["name"] as? String == "readClipboard" {
            guard let text = fields["text"] as? String else { throw ReaderBridgeError.invalid("text") }
            guard text.utf8.count <= sourceLimit else { throw ReaderBridgeError.oversized }
            var metadata = fields
            metadata.removeValue(forKey: "text")
            try validateJSONSize(metadata, limit: messageLimit)
        } else if request.type == .query, request.fields["kind"] as? String == "reviewDraft" {
            try BridgeField.keys(fields, allowed: ["v", "type", "ok", "id", "available", "version", "draft"])
            let available = try BridgeField.bool(fields, "available"), version = try BridgeField.integer(fields, "version")
            guard available || version == 0 else { throw ReaderBridgeError.invalid("version") }
            var metadata = fields
            if metadata.removeValue(forKey: "draft") != nil {
                guard available, version > 0 else { throw ReaderBridgeError.invalid("draft") }
                try validateReviewDraft(BridgeField.object(fields, "draft"))
            }
            try validateJSONSize(metadata, limit: messageLimit)
        } else if request.type == .command, request.fields["name"] as? String == "setReviewDraft" {
            try validateJSONSize(fields, limit: messageLimit)
            try BridgeField.keys(fields, allowed: ["v", "type", "ok", "id", "status", "version", "message"])
            try BridgeField.choice(fields, "status", values: ["stored", "stale", "busy", "error"])
            _ = try BridgeField.optionalString(fields, "message", limit: 8192)
            if fields["version"] != nil { _ = try BridgeField.integer(fields, "version") }
            if fields["status"] as? String == "stored" {
                let args = try BridgeField.object(request.fields, "args")
                guard try BridgeField.integer(fields, "version") == BridgeField.integer(args, "expectedVersion") + 1 else {
                    throw ReaderBridgeError.invalid("version")
                }
            }
        } else if request.type == .query, request.fields["kind"] as? String == "reviewComments" {
            if fields["pending"] != nil {
                try BridgeField.keys(fields, allowed: ["v", "type", "ok", "id", "pending"])
                guard try BridgeField.bool(fields, "pending") else { throw ReaderBridgeError.invalid("pending") }
            } else { try validateArrayGroup(fields, key: "comments", limit: renderedLimit) }
        } else if request.type == .query, let group = ["library": "rows", "librarySearch": "rows"][request.fields["kind"] as? String ?? ""] {
            // A listing of a whole store has the rendered budget.
            try validateArrayGroup(fields, key: group, limit: renderedLimit)
        } else if request.type == .query, ["review", "markdown"].contains(request.fields["kind"] as? String) {
            guard let html = fields["html"] as? String else { throw ReaderBridgeError.invalid("html") }
            guard html.utf8.count <= renderedLimit else { throw ReaderBridgeError.oversized }
            var metadata = fields
            metadata.removeValue(forKey: "html")
            try validateJSONSize(metadata, limit: messageLimit)
        } else {
            try validateJSONSize(fields, limit: messageLimit)
        }
    }

    /// Project replies carry a tree, a file, a changed-file list or a difference; each large part
    /// has the rendered budget, the text of a file the source budget, and the rest the message budget.
    private static func validateProjectReply(_ fields: [String: Any], request: ReaderBridgeMessage) throws {
        var metadata = fields
        let groups: [String] = switch request.type {
        case .projectTree: ["entries"]
        case .projectCompare: ["files"]
        case .projectDiff: ["rows", "hunks"]
        case .projectReviewed: ["items"]
        default: []
        }
        for key in groups {
            guard let records = metadata.removeValue(forKey: key) as? [[String: Any]] else { throw ReaderBridgeError.invalid(key) }
            try validateJSONSize(records, limit: renderedLimit)
        }
        if request.type == .projectFile, let text = metadata.removeValue(forKey: "text") {
            guard let text = text as? String else { throw ReaderBridgeError.invalid("text") }
            guard text.utf8.count <= sourceLimit else { throw ReaderBridgeError.oversized }
        }
        try validateJSONSize(metadata, limit: messageLimit)
    }

    private static func validateArrayGroup(_ fields: [String: Any], key: String, limit: Int) throws {
        guard let records = fields[key] as? [[String: Any]] else { throw ReaderBridgeError.invalid(key) }
        try validateJSONSize(records, limit: limit)
        var metadata = fields
        metadata.removeValue(forKey: key)
        try validateJSONSize(metadata, limit: messageLimit)
    }

    private static func validateJSONSize(_ value: Any, limit: Int) throws {
        guard JSONSerialization.isValidJSONObject(value) else { throw ReaderBridgeError.invalid("JSON") }
        let data = try JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])
        guard data.count <= limit else { throw ReaderBridgeError.oversized }
    }

    private static func validatePassageAnchor(_ a: [String: Any], quote: Any?, range: ReaderBridgeRange?) throws {
        try BridgeField.keys(a, allowed: ["text", "contexts", "headings", "rendered"])
        let text = try BridgeField.string(a, "text", limit: 16 * 1024)
        guard let quote = quote as? String, !quote.isEmpty, quote.utf8.count <= 8192,
              let contexts = a["contexts"] as? [[String: Any]], contexts.count <= 2,
              range.map({ $0.end - $0.start == text.utf16.count }) ?? true else { throw ReaderBridgeError.invalid("passageAnchor") }
        for c in contexts {
            try BridgeField.keys(c, allowed: ["before", "after"])
            let before = try BridgeField.string(c, "before", limit: 192, empty: true)
            let after = try BridgeField.string(c, "after", limit: 192, empty: true)
            guard before.utf16.count <= 64, after.utf16.count <= 64,
                  (before + after).unicodeScalars.contains(where: { !$0.properties.isWhitespace && $0.value != 0xFEFF }) else { throw ReaderBridgeError.invalid("contexts") }
        }
        if a["headings"] != nil {
            guard let headings = a["headings"] as? [String], headings.count <= 6,
                  headings.allSatisfy({ $0.utf16.count <= 256 }) else { throw ReaderBridgeError.invalid("headings") }
        }
        if a["rendered"] != nil {
            let r = try BridgeField.object(a, "rendered")
            try BridgeField.keys(r, allowed: ["before", "text", "after"])
            let rendered = try BridgeField.string(r, "text", limit: 8192)
            guard rendered.utf8.elementsEqual(quote.utf8) else { throw ReaderBridgeError.invalid("rendered text") }
            for key in ["before", "after"] {
                let side = try BridgeField.string(r, key, limit: 768, empty: true)
                guard side.utf16.count <= 256 else { throw ReaderBridgeError.invalid(key) }
            }
        }
    }

    private static func optionalRevision(_ fields: [String: Any], _ key: String) throws {
        if fields[key] != nil, try BridgeField.integer(fields, key) == 0 { throw ReaderBridgeError.invalid(key) }
    }

    private static func validateDraftComment(_ c: [String: Any]) throws -> String {
        if c["code"] != nil {
            // A pending comment on code: its text and its lines.
            try BridgeField.keys(c, allowed: ["text", "code"])
            guard CodeAnchor(json: c["code"]) != nil else { throw ReaderBridgeError.invalid("code") }
            return try BridgeField.string(c, "text", limit: 64 * 1024, empty: true)
        }
        try BridgeField.keys(c, allowed: ["text", "quote", "authoredRevision", "range", "sourceAnchor", "anchorDigest"])
        let text = try BridgeField.string(c, "text", limit: 64 * 1024, empty: true)
        _ = try BridgeField.optionalString(c, "quote", limit: 8192)
        try optionalRevision(c, "authoredRevision")
        if let digest = try BridgeField.optionalString(c, "anchorDigest", limit: 71) {
            guard digest.utf8.count == 71, digest.hasPrefix("sha256:"),
                  digest.utf8.dropFirst(7).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
                throw ReaderBridgeError.invalid("anchorDigest")
            }
        }
        if c["range"] is NSNull { throw ReaderBridgeError.invalid("range") }
        let range = try BridgeField.optionalRange(c, "range")
        if c["sourceAnchor"] != nil { try validatePassageAnchor(BridgeField.object(c, "sourceAnchor"), quote: c["quote"], range: range) }
        return text
    }

    /// Only definitely unsent batch fields cross the private recovery boundary.
    public static func validateReviewDraft(_ draft: [String: Any]) throws {
        try validateJSONSize(draft, limit: reviewDraftLimit)
        try BridgeField.keys(draft, allowed: ["comments", "overall", "overallRevision", "parked"])
        let overall = try BridgeField.string(draft, "overall", limit: 64 * 1024, empty: true)
        try optionalRevision(draft, "overallRevision")
        let parkedValue: Any = draft["parked"] ?? []
        guard let comments = draft["comments"] as? [[String: Any]], let parked = parkedValue as? [[String: Any]],
              comments.count + parked.count <= 512, !comments.isEmpty || !parked.isEmpty || !overall.isEmpty else {
            throw ReaderBridgeError.invalid("draft")
        }
        for c in comments { _ = try validateDraftComment(c) }
        for p in parked {
            let text = try BridgeField.string(p, "text", limit: 64 * 1024, empty: true)
            if p["comment"] != nil {
                try BridgeField.keys(p, allowed: ["text", "index", "comment"])
                _ = try BridgeField.integer(p, "index", max: 511)
                let commentText = try validateDraftComment(BridgeField.object(p, "comment"))
                guard commentText.utf8.elementsEqual(text.utf8) else { throw ReaderBridgeError.invalid("parked text") }
            } else {
                try BridgeField.keys(p, allowed: ["text", "index", "authoredRevision"])
                guard try BridgeField.number(p, "index", magnitude: 1) == -1 else { throw ReaderBridgeError.invalid("index") }
                try optionalRevision(p, "authoredRevision")
            }
        }
    }

    private static func validateQuery(_ fields: [String: Any]) throws {
        let kind = try BridgeField.string(fields, "kind", limit: 32)
        switch kind {
        case "reviewComments", "reviewDraft":
            try BridgeField.keys(fields, allowed: ["kind", "documentKey"])
            try validateReviewKey(fields)
        case "details":
            try BridgeField.keys(fields, allowed: ["kind"])
        case "review":
            try BridgeField.keys(fields, allowed: ["kind", "against"])
            if let value = fields["against"] as? String {
                guard value == "previous" || value == "base" else { throw ReaderBridgeError.invalid("against") }
            } else { _ = try BridgeField.integer(fields, "against") }
        case "image":
            try BridgeField.keys(fields, allowed: ["kind", "index"])
            _ = try BridgeField.integer(fields, "index")
        case "library":
            try BridgeField.keys(fields, allowed: ["kind", "scope", "sort"])
            try BridgeField.choice(fields, "scope", values: libraryScopes)
            try BridgeField.choice(fields, "sort", values: ["updated", "read"])
        case "librarySearch":
            try BridgeField.keys(fields, allowed: ["kind", "scope", "text"])
            try BridgeField.choice(fields, "scope", values: libraryScopes)
            let text = try BridgeField.string(fields, "text", limit: 4 * 200)
            guard (1...200).contains(text.count) else { throw ReaderBridgeError.invalid("text") }
        case "markdown":
            try BridgeField.keys(fields, allowed: ["kind", "text"])
            _ = try BridgeField.string(fields, "text", limit: messageLimit, empty: true)
        default: throw ReaderBridgeError.invalid("query kind")
        }
    }

    static let libraryScopes: Set<String> = ["inbox", "kept", "drafts", "repository", "trash"]

    private static func validateCommand(_ fields: [String: Any]) throws {
        let name = try BridgeField.string(fields, "name", limit: 32)
        let args: [String: Any]
        if fields["args"] != nil { args = try BridgeField.object(fields, "args") } else { args = [:] }
        switch name {
        case "setReviewDraft":
            try BridgeField.keys(args, allowed: ["documentKey", "expectedVersion", "draft"])
            try validateReviewKey(args)
            _ = try BridgeField.integer(args, "expectedVersion", max: maxInteger - 1)
            if args["draft"] != nil { try validateReviewDraft(BridgeField.object(args, "draft")) }
        case "setReviewComment":
            try BridgeField.keys(args, allowed: ["documentKey", "commentId", "commentState", "expectedVersion"])
            try validateReviewKey(args)
            _ = try BridgeField.string(args, "commentId", limit: 39)
            try BridgeField.choice(args, "commentState", values: ["open", "closed"])
            guard try BridgeField.integer(args, "expectedVersion") > 0 else { throw ReaderBridgeError.invalid("expectedVersion") }
        case "setStanding":
            try BridgeField.keys(args, allowed: ["documents", "action"])
            try BridgeField.choice(args, "action", values: ["keep", "unkeep", "trash", "restore"])
            guard let documents = args["documents"] as? [Any], (1...500).contains(documents.count),
                  documents.allSatisfy({ ($0 as? String).map(Identifiers.isDocumentId) == true }),
                  Set(documents.compactMap { $0 as? String }).count == documents.count else { throw ReaderBridgeError.invalid("documents") }
        case "tabActivate", "tabClose", "tabKeep":
            try BridgeField.keys(args, allowed: ["id"])
            try validateIdentity(args, "id")
        case "explorerOpenPath":
            try BridgeField.keys(args, allowed: ["path", "preview"])
            guard ProjectPath.isValid(try BridgeField.string(args, "path", limit: 4096)) else { throw ReaderBridgeError.invalid("path") }
            _ = try BridgeField.bool(args, "preview")
        case "explorerOpenChange":
            try BridgeField.keys(args, allowed: ["compare", "path"])
            guard ProjectCompare(json: args["compare"]) != nil else { throw ReaderBridgeError.invalid("compare") }
            if args["path"] != nil {
                guard ProjectPath.isValid(try BridgeField.string(args, "path", limit: 4096)) else { throw ReaderBridgeError.invalid("path") }
            }
        case "explorerOpenLibrary":
            try BridgeField.keys(args, allowed: ["ref", "preview"])
            _ = try BridgeField.string(args, "ref", limit: 8192)
            _ = try BridgeField.bool(args, "preview")
        case "returnFocus", "newDraft", "tabNew", "toggleExplorer", "chooseStore", "readClipboard", "showLatest", "save", "openFolder":
            try BridgeField.keys(args, allowed: [])
        case "openProject":
            try BridgeField.keys(args, allowed: ["root"])
            let root = try BridgeField.string(args, "root", limit: 4096)
            guard root.hasPrefix("/") else { throw ReaderBridgeError.invalid("root") }
        case "pickImage":
            try BridgeField.keys(args, allowed: ["generation", "range"])
            _ = try BridgeField.integer(args, "generation")
            let sourceRange = try BridgeField.object(args, "range")
            try BridgeField.keys(sourceRange, allowed: ["start", "end"])
            _ = try BridgeField.range(sourceRange)
        case "openLink":
            try BridgeField.keys(args, allowed: ["href"])
            _ = try BridgeField.string(args, "href", limit: 8192)
        case "copy":
            try BridgeField.keys(args, allowed: ["text"])
            _ = try BridgeField.string(args, "text", limit: messageLimit, empty: true)
        case "export":
            try BridgeField.keys(args, allowed: ["format"])
            try BridgeField.choice(args, "format", values: ["archive", "sharing", "pdf"])
        case "open":
            try BridgeField.keys(args, allowed: ["ref"])
            _ = try BridgeField.string(args, "ref", limit: 8192)
        case "zoom":
            try BridgeField.keys(args, allowed: ["step"])
            guard [1, -1, 0].contains(try BridgeField.number(args, "step", magnitude: 1)) else { throw ReaderBridgeError.invalid("step") }
        case "showRevision":
            try BridgeField.keys(args, allowed: ["n"])
            _ = try BridgeField.integer(args, "n")
        case "saveSettings":
            try BridgeField.keys(args, allowed: ["patch"])
            let patch = try BridgeField.object(args, "patch")
            try BridgeField.keys(patch, allowed: ["codeWrap", "appearance", "darkTheme", "explorerWidth", "explorerOpen"])
            for key in ["codeWrap", "explorerOpen"] where patch[key] != nil { _ = try BridgeField.bool(patch, key) }
            if patch["appearance"] != nil { try BridgeField.choice(patch, "appearance", values: ["system", "light", "dark"]) }
            if patch["darkTheme"] != nil { try BridgeField.choice(patch, "darkTheme", values: Set(ReadingStateStore.darkThemes)) }
            if patch["explorerWidth"] != nil {
                let width = try BridgeField.number(patch, "explorerWidth", magnitude: 4096)
                guard width >= 0 else { throw ReaderBridgeError.invalid("explorerWidth") }
            }
        default: throw ReaderBridgeError.invalid("command")
        }
    }
}

/// A native mirror changes only after every edit passes generation, scalar-boundary and exact-byte checks.
public struct ReaderSourceMirror: Sendable {
    public private(set) var source: String
    public private(set) var generation: Int
    public var digest: String { Digest.sha256(Data(source.utf8)) }

    public init(source: String, generation: Int = 0) throws {
        guard source.utf8.count <= ReaderBridgeCodec.sourceLimit else { throw ReaderBridgeError.oversized }
        guard generation >= 0, generation <= ReaderBridgeCodec.maxInteger else { throw ReaderBridgeError.invalid("generation") }
        self.source = source; self.generation = generation
    }

    public mutating func apply(_ change: ReaderBridgeChange) throws {
        guard change.baseGeneration == generation, generation < ReaderBridgeCodec.maxInteger,
              change.generation == generation + 1 else { throw ReaderBridgeError.staleGeneration }
        guard !change.edits.isEmpty, change.edits.count <= ReaderBridgeCodec.editLimit else { throw ReaderBridgeError.invalid("edits") }
        let units = Array(source.utf16)
        var previousEnd = 0
        var output: [UInt16] = []
        for edit in change.edits {
            guard edit.start >= previousEnd, edit.end >= edit.start, edit.end <= units.count,
                  Self.isBoundary(edit.start, in: units), Self.isBoundary(edit.end, in: units) else {
                throw ReaderBridgeError.invalidRange
            }
            guard units[edit.start..<edit.end].elementsEqual(edit.expected.utf16) else { throw ReaderBridgeError.expectedMismatch }
            guard edit.text.utf8.count <= ReaderBridgeCodec.sourceLimit else { throw ReaderBridgeError.oversized }
            output.append(contentsOf: units[previousEnd..<edit.start])
            output.append(contentsOf: edit.text.utf16)
            guard output.count <= ReaderBridgeCodec.sourceLimit else { throw ReaderBridgeError.oversized }
            previousEnd = edit.end
        }
        output.append(contentsOf: units[previousEnd...])
        let next = String(decoding: output, as: UTF16.self)
        guard next.utf8.count <= ReaderBridgeCodec.sourceLimit else { throw ReaderBridgeError.oversized }
        source = next
        generation = change.generation
    }

    private static func isBoundary(_ offset: Int, in units: [UInt16]) -> Bool {
        guard offset > 0, offset < units.count else { return true }
        return !(0xD800...0xDBFF).contains(units[offset - 1]) || !(0xDC00...0xDFFF).contains(units[offset])
    }
}

private enum BridgeField {
    static func keys(_ object: [String: Any], allowed: Set<String>) throws {
        guard Set(object.keys).isSubset(of: allowed) else { throw ReaderBridgeError.invalid("unknown field") }
    }
    static func isBool(_ value: Any) -> Bool {
        guard let number = value as? NSNumber else { return false }
        return CFGetTypeID(number) == CFBooleanGetTypeID()
    }
    static func bool(_ object: [String: Any], _ key: String) throws -> Bool {
        guard let value = object[key], isBool(value), let number = value as? NSNumber else { throw ReaderBridgeError.invalid(key) }
        return number.boolValue
    }
    static func number(_ object: [String: Any], _ key: String, magnitude: Double) throws -> Double {
        guard let number = object[key] as? NSNumber, !isBool(number) else { throw ReaderBridgeError.invalid(key) }
        let value = number.doubleValue
        guard value.isFinite, abs(value) <= magnitude else { throw ReaderBridgeError.invalid(key) }
        return value
    }
    static func integer(_ object: [String: Any], _ key: String, max: Int = ReaderBridgeCodec.maxInteger) throws -> Int {
        let value = try number(object, key, magnitude: Double(max))
        guard value >= 0, value.rounded(.towardZero) == value else { throw ReaderBridgeError.invalid(key) }
        return Int(value)
    }
    static func string(_ object: [String: Any], _ key: String, limit: Int, empty: Bool = false) throws -> String {
        guard let value = object[key] as? String, (empty || !value.isEmpty), value.utf8.count <= limit else { throw ReaderBridgeError.invalid(key) }
        return value
    }
    static func optionalString(_ object: [String: Any], _ key: String, limit: Int, empty: Bool = false) throws -> String? {
        guard object[key] != nil else { return nil }
        return try string(object, key, limit: limit, empty: empty)
    }
    static func object(_ object: [String: Any], _ key: String) throws -> [String: Any] {
        guard let value = object[key] as? [String: Any] else { throw ReaderBridgeError.invalid(key) }
        return value
    }
    static func choice(_ object: [String: Any], _ key: String, values: Set<String>) throws {
        guard values.contains(try string(object, key, limit: 80)) else { throw ReaderBridgeError.invalid(key) }
    }
    static func scroll(_ fields: [String: Any], _ key: String) throws -> ReaderBridgeScroll {
        let position = try object(fields, key)
        try keys(position, allowed: ["blockStart", "offsetY"])
        return .init(blockStart: try integer(position, "blockStart"),
                     offsetY: try number(position, "offsetY", magnitude: .greatestFiniteMagnitude))
    }
    static func range(_ object: [String: Any]) throws -> ReaderBridgeRange {
        let start = try integer(object, "start", max: ReaderBridgeCodec.sourceLimit)
        let end = try integer(object, "end", max: ReaderBridgeCodec.sourceLimit)
        guard start <= end else { throw ReaderBridgeError.invalid("range") }
        return .init(start: start, end: end)
    }
    static func optionalRange(_ object: [String: Any], _ key: String) throws -> ReaderBridgeRange? {
        guard let raw = object[key], !(raw is NSNull) else { return nil }
        guard let value = raw as? [String: Any] else { throw ReaderBridgeError.invalid(key) }
        try keys(value, allowed: ["start", "end"])
        return try range(value)
    }
}
