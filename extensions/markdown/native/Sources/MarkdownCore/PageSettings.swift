import Foundation

/// Reading settings that the page applies without replacing the document or its history.
public struct PageSettings: Sendable, Equatable, Codable {
    public var wrapCode: Bool

    public init(wrapCode: Bool = false) {
        self.wrapCode = wrapCode
    }
}
