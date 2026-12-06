import AppKit

struct SessionLayout: Codable, Equatable {
    struct Group: Codable, Equatable {
        var id: Int
        var keys: [String]
        var selected: String?
    }

    var arrangement: WorkspaceArrangement
    var fixedLayout: Bool
    var groups: [Group]
    var active: Int
    var sidebar: String?
    var lastSidebar: String
    var sidebarWidth: Double?
    var expandedFolders: [String]
    var splitWeights: [Double]
    var positions: [String: WorkspacePosition]
    var previewKeys: [String]
    var hiddenViews: [String: Int]

    static func read(_ file: URL) throws -> Self {
        try JSONDecoder().decode(Self.self, from: Data(contentsOf: file))
    }

    var canRestore: Bool {
        groups.count == arrangement.count && Set(groups.map(\.id)).count == groups.count &&
            groups.allSatisfy { (0...1_000_000).contains($0.id) }
    }

    /// An existing layout is writable only after this workspace restored one.
    func write(_ file: URL, replacingRestoredLayout: Bool) throws -> Bool {
        if !replacingRestoredLayout, FileManager.default.fileExists(atPath: file.path) { return false }
        let encoded = try JSONEncoder().encode(self)
        if replacingRestoredLayout {
            let prior: Data?
            do { prior = try Data(contentsOf: file) }
            catch CocoaError.fileReadNoSuchFile { prior = nil }
            if let prior {
                guard try JSONDecoder().decode(Self.self, from: prior).canRestore else { return false }
                try replaceFileAtomically(file, with: Self.preservingMembers(of: prior, in: encoded))
                return true
            }
        }
        do { try replaceFileAtomically(file, with: encoded, onlyIfMissing: true) }
        catch CocoaError.fileWriteFileExists { return false }
        return true
    }

    private static func record(_ data: Data) throws -> NSDictionary {
        guard let object = try JSONSerialization.jsonObject(with: data) as? NSDictionary else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return object
    }

    /// Keep fields on surviving groups and views. The known arrays and maps still control which records exist.
    private static func preservingMembers(of prior: Data, in encoded: Data) throws -> Data {
        let old = try record(prior)
        let fresh = try record(encoded)
        let result = overlay(old, with: fresh, clearing: ["sidebar", "sidebarWidth"])
        let groups = fresh["groups"] as? [NSDictionary] ?? []
        let oldGroups = old["groups"] as? [NSDictionary] ?? []
        var byID: [Int: NSDictionary] = [:]
        for group in oldGroups {
            guard let id = group["id"] as? Int, byID.updateValue(group, forKey: id) == nil else {
                throw CocoaError(.fileReadCorruptFile)
            }
        }
        result["groups"] = groups.map { group in
            overlay((group["id"] as? Int).flatMap { byID[$0] }, with: group, clearing: ["selected"])
        }
        let oldPositions = old["positions"] as? NSDictionary
        let positions = NSMutableDictionary()
        for (key, value) in fresh["positions"] as? NSDictionary ?? [:] {
            guard let key = key as? String, let position = value as? NSDictionary else { continue }
            let prior = oldPositions?[key] as? NSDictionary
            let merged = overlay(prior, with: position, clearing: ["viewport"])
            if let anchor = position["viewport"] as? NSDictionary {
                merged["viewport"] = overlay(prior?["viewport"] as? NSDictionary, with: anchor)
            }
            let selections = position["selections"] as? [NSDictionary] ?? []
            let oldSelections = prior?["selections"] as? [NSDictionary] ?? []
            merged["selections"] = selections.enumerated().map { index, selection in
                overlay(oldSelections.indices.contains(index) ? oldSelections[index] : nil, with: selection)
            }
            positions[key] = merged
        }
        result["positions"] = positions
        guard JSONSerialization.isValidJSONObject(result) else { throw CocoaError(.fileWriteInapplicableStringEncoding) }
        return try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    }

    private static func overlay(_ prior: NSDictionary?, with fresh: NSDictionary, clearing optionalKeys: [String] = []) -> NSMutableDictionary {
        let result = prior?.mutableCopy() as? NSMutableDictionary ?? NSMutableDictionary()
        for key in optionalKeys { result.removeObject(forKey: key) }
        for (key, value) in fresh {
            if let key = key as? String { result[key] = value }
        }
        return result
    }
}

struct WorkspacePosition: Codable, Equatable {
    struct Selection: Codable, Equatable {
        var location: Int
        var length: Int

        func clamped(to count: Int) -> NSRange {
            let start = min(count, max(0, location))
            return NSRange(location: start, length: min(count - start, max(0, length)))
        }
    }

    struct ViewportAnchor: Codable, Equatable {
        let character: Int
        let offset: Double
    }

    let selections: [Selection]
    let horizontal: Double
    let vertical: Double
    let viewport: ViewportAnchor?

    @MainActor init(_ editor: CodeEditor) {
        selections = editor.findSelections.map { Selection(location: $0.location, length: $0.length) }
        let origin = editor.scroll.contentView.bounds.origin
        horizontal = origin.x
        vertical = origin.y
        let text = editor.textView
        let count = text.textStorage?.length ?? 0
        if origin.y > 0, count > 0, let container = text.textContainer, let manager = text.layoutManager {
            let localY = origin.y - text.textContainerOrigin.y
            let point = NSPoint(x: container.lineFragmentPadding, y: max(0, localY))
            let character = min(count - 1, manager.characterIndex(for: point, in: container, fractionOfDistanceBetweenInsertionPoints: nil))
            if let line = Self.line(at: character, in: text) {
                viewport = ViewportAnchor(character: character, offset: origin.y - line.minY)
            } else { viewport = nil }
        } else { viewport = nil }
    }

    @MainActor func apply(to editor: CodeEditor) {
        let length = editor.textView.textStorage?.length ?? 0
        let ranges = selections.map { $0.clamped(to: length) }
        if !ranges.isEmpty { editor.selectFound(ranges, reveal: nil) }
        let text = editor.textView
        let clip = editor.scroll.contentView
        guard horizontal.isFinite, vertical.isFinite else { return }
        var y = vertical
        if let viewport, viewport.character >= 0, viewport.character < length, viewport.offset.isFinite {
            // TextKit lays out distant lines on demand. The same text can have a different
            // estimated y coordinate before the first scroll, or after a pane width change.
            text.scrollRangeToVisible(NSRange(location: viewport.character, length: 1))
            if let line = Self.line(at: viewport.character, in: text) { y = line.minY + viewport.offset }
        }
        let requested = NSRect(origin: NSPoint(x: horizontal, y: y), size: clip.bounds.size)
        clip.scroll(to: clip.constrainBoundsRect(requested).origin)
        editor.scroll.reflectScrolledClipView(clip)
    }

    @MainActor private static func line(at character: Int, in text: NSTextView) -> NSRect? {
        guard let manager = text.layoutManager else { return nil }
        let glyphs = manager.glyphRange(forCharacterRange: NSRange(location: character, length: 1), actualCharacterRange: nil)
        guard glyphs.length > 0 else { return nil }
        let line = manager.lineFragmentRect(forGlyphAt: glyphs.location, effectiveRange: nil)
        return line.offsetBy(dx: text.textContainerOrigin.x, dy: text.textContainerOrigin.y)
    }
}
