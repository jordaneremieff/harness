import Foundation

/// The person's mark on a stored document: in the Inbox, kept, or in the Trash. The store keeps it
/// in `standing.json` beside `document.json`; a document without the file is in the Inbox. Only the
/// TypeScript store writes the file; the reader reads it.
public enum Standing: String, Sendable, Codable, CaseIterable {
    case inbox
    case kept
    case trash

    /// The largest `standing.json` the reader reads.
    public static let recordBytes = 4 * 1024
    public static let fileName = "standing.json"
}

/// One reading of `standing.json`. A file that is absent, too large, unreadable or not exactly one
/// of the two shapes reads as the Inbox; the next change replaces it.
public struct StandingRecord: Sendable, Equatable {
    public var standing: Standing
    /// The standing that Restore returns to; set only in the Trash.
    public var from: Standing?
    public var at: String?

    public static let inbox = StandingRecord(standing: .inbox, from: nil, at: nil)

    public init(standing: Standing, from: Standing?, at: String?) {
        self.standing = standing
        self.from = from
        self.at = at
    }

    /// Parses the exact current shapes: kept `{version, standing, at}`, trash `{version, standing, from, at}`.
    public static func parse(_ data: Data) -> StandingRecord {
        guard data.count <= Standing.recordBytes,
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              (object["version"] as? NSNumber).map({ CFGetTypeID($0) != CFBooleanGetTypeID() && $0.intValue == 1 && $0.doubleValue == 1 }) == true,
              let at = object["at"] as? String, !at.isEmpty, at.utf8.count <= 64 else { return .inbox }
        switch object["standing"] as? String {
        case "kept":
            guard Set(object.keys) == ["version", "standing", "at"] else { return .inbox }
            return StandingRecord(standing: .kept, from: nil, at: at)
        case "trash":
            guard Set(object.keys) == ["version", "standing", "from", "at"],
                  let from = (object["from"] as? String).flatMap(Standing.init(rawValue:)), from != .trash else { return .inbox }
            return StandingRecord(standing: .trash, from: from, at: at)
        default:
            return .inbox
        }
    }
}

extension DirectoryStore {
    /// The standing of a document, read from its own directory. A document that does not exist is
    /// an error; a missing or invalid standing file is the Inbox.
    public func standing(_ id: String) throws -> StandingRecord {
        let directory = try documentLocation(id)
        return Self.readStanding(in: directory)
    }

    static func readStanding(in directory: URL) -> StandingRecord {
        let url = directory.appendingPathComponent(Standing.fileName)
        guard let data = try? FileAccess.readRegularFile(url, limit: Standing.recordBytes, missing: .notFound(Standing.fileName)) else {
            return .inbox
        }
        return StandingRecord.parse(data)
    }
}
