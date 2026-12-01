import Foundation

/// The table indexes runs, not views or a flattened copy of the comparison. Expanding an
/// omission changes that run's display length without copying the unchanged lines.
struct FileDiffRows {
    enum Kind: Equatable { case context, removed, added }

    struct Line {
        let kind: Kind
        let oldLine: Int?
        let newLine: Int?
        let sourceLine: Int
        let hunk: Int?
        let text: CodeChangeLine
        let words: [NSRange]

        func sourceDestination(in comparison: CodeChangeDiff) -> Int? {
            if let newLine { return newLine }
            guard let oldLine, let hunk else { return nil }
            let change = comparison.hunks[hunk]
            let counterpart = change.newLines.lowerBound + oldLine - change.oldLines.lowerBound
            return change.newLines.contains(counterpart) ? counterpart : nil
        }

        func reference(path: String, liveSource: Bool, revision: String?) -> String? {
            if let newLine, liveSource { return "\(path):\(newLine + 1)" }
            let file = revision.map { "\(path) (commit \($0))" } ?? path
            if let newLine { return "\(file) (new line \(newLine + 1))" }
            if let oldLine { return "\(file) (old line \(oldLine + 1))" }
            return nil
        }

        func anchor(in comparison: CodeChangeDiff) -> Anchor? {
            if let hunk { return .change(comparison.hunks[hunk].id) }
            return oldLine.map(Anchor.context)
        }
    }

    enum Anchor {
        case change(CodeChangeHunkID)
        case context(oldLine: Int)
    }

    enum Row {
        case line(Line)
        case omission(id: Int, count: Int)
    }

    struct PositionAnchor {
        enum Side { case context, omitted, removed, added(Int) }

        let oldLine: Int
        let side: Side

        var isChange: Bool {
            switch side {
            case .removed, .added: true
            case .context, .omitted: false
            }
        }
    }

    private enum Content {
        case context(old: Int, new: Int, count: Int)
        case omission(old: Int, new: Int, count: Int)
        case change(Int)
    }

    private struct Run {
        let content: Content
        var start: Int
        var count: Int
    }

    let comparison: CodeChangeDiff
    private var runs: [Run] = []
    private var changeRuns: [Int: Int] = [:]
    private(set) var count = 0

    init(_ comparison: CodeChangeDiff, only hunk: CodeChangeHunkID? = nil) {
        self.comparison = comparison
        if let hunk {
            if let index = comparison.index(of: hunk) { appendChange(index) }
            return
        }
        guard !comparison.hunks.isEmpty else { return }
        var old = 0
        var new = 0
        for (index, hunk) in comparison.hunks.enumerated() {
            appendContext(old: old, new: new, length: hunk.oldLines.lowerBound - old,
                          keepFirst: index > 0, keepLast: true)
            appendChange(index)
            old = hunk.oldLines.upperBound
            new = hunk.newLines.upperBound
        }
        appendContext(old: old, new: new, length: comparison.oldLines.count - old,
                      keepFirst: true, keepLast: false)
    }

    subscript(index: Int) -> Row? {
        guard (0..<count).contains(index) else { return nil }
        let id = runIndex(containing: index)
        let run = runs[id]
        let offset = index - run.start
        switch run.content {
        case .context(let old, let new, _):
            return contextRow(old: old + offset, new: new + offset)
        case .omission(let old, let new, let length):
            return run.count == 1 ? .omission(id: id, count: length) : contextRow(old: old + offset, new: new + offset)
        case .change(let id):
            let hunk = comparison.hunks[id]
            if offset < hunk.oldLines.count {
                let old = hunk.oldLines.lowerBound + offset
                // A replacement row pairs by position; excess old rows have no exact source line.
                let destination = hunk.newLines.isEmpty ? hunk.sourceLine
                    : hunk.newLines.lowerBound + min(offset, hunk.newLines.count - 1)
                return .line(Line(kind: .removed, oldLine: old, newLine: nil, sourceLine: destination, hunk: id,
                                  text: comparison.oldLines[old], words: hunk.oldWords[offset]))
            }
            let added = offset - hunk.oldLines.count
            let new = hunk.newLines.lowerBound + added
            return .line(Line(kind: .added, oldLine: nil, newLine: new, sourceLine: new, hunk: id,
                              text: comparison.newLines[new], words: hunk.newWords[added]))
        }
    }

    func firstRow(ofChange index: Int) -> Int? {
        guard let runIndex = changeRuns[index] else { return nil }
        return runs[runIndex].start
    }

    func anchor(at row: Int) -> PositionAnchor? {
        switch self[row] {
        case .omission(let id, _):
            guard case .omission(let old, _, _) = runs[id].content else { return nil }
            return PositionAnchor(oldLine: old, side: .omitted)
        case .line(let line):
            if let old = line.oldLine { return PositionAnchor(oldLine: old, side: line.kind == .removed ? .removed : .context) }
            guard let index = line.hunk, let new = line.newLine else { return nil }
            let hunk = comparison.hunks[index]
            let offset = new - hunk.newLines.lowerBound
            let old = hunk.oldLines.lowerBound + min(offset, max(0, hunk.oldLines.count - 1))
            return PositionAnchor(oldLine: old, side: .added(offset))
        case nil:
            return nil
        }
    }

    mutating func revealContext(at anchor: PositionAnchor?) {
        guard let anchor, case .context = anchor.side, let index = runIndex(atOldLine: anchor.oldLine) else { return }
        _ = expand(index)
    }

    func row(at anchor: PositionAnchor, preferChange: Bool = false) -> Int? {
        if anchor.isChange, let index = nearestChange(atOldLine: anchor.oldLine), let first = firstRow(ofChange: index) {
            let hunk = comparison.hunks[index]
            if hunk.oldLines.contains(anchor.oldLine) || hunk.oldLines.lowerBound == anchor.oldLine {
                switch anchor.side {
                case .removed where !hunk.oldLines.isEmpty:
                    return first + anchor.oldLine - hunk.oldLines.lowerBound
                case .added(let offset) where !hunk.newLines.isEmpty:
                    return first + hunk.oldLines.count + min(offset, hunk.newLines.count - 1)
                default: return first
                }
            }
            if preferChange { return first }
        }
        guard let index = runIndex(atOldLine: anchor.oldLine) else { return count > 0 ? count - 1 : nil }
        let run = runs[index]
        let range = oldRange(of: run.content)
        return run.start + min(run.count - 1, max(0, anchor.oldLine - range.lowerBound))
    }

    private func nearestChange(atOldLine line: Int) -> Int? {
        var low = 0, high = comparison.hunks.count
        while low < high {
            let mid = (low + high) / 2
            if comparison.hunks[mid].oldLines.lowerBound < line { low = mid + 1 }
            else { high = mid }
        }
        if low == 0 { return comparison.hunks.isEmpty ? nil : 0 }
        let before = comparison.hunks[low - 1].oldLines
        let last = before.last ?? before.lowerBound
        if low == comparison.hunks.count || max(0, line - last) < comparison.hunks[low].oldLines.lowerBound - line {
            return low - 1
        }
        return low
    }

    private func runIndex(atOldLine line: Int) -> Int? {
        var low = 0, high = runs.count
        while low < high {
            let mid = (low + high) / 2
            if oldRange(of: runs[mid].content).upperBound <= line { low = mid + 1 }
            else { high = mid }
        }
        return runs.indices.contains(low) ? low : nil
    }

    private func oldRange(of content: Content) -> Range<Int> {
        switch content {
        case .context(let old, _, let count), .omission(let old, _, let count): old..<(old + count)
        case .change(let index): comparison.hunks[index].oldLines
        }
    }

    /// Returns the inserted rows so the table can retain its visible rows and selection.
    mutating func expand(_ id: Int) -> Range<Int>? {
        guard runs.indices.contains(id), runs[id].count == 1,
              case .omission(_, _, let length) = runs[id].content else { return nil }
        let start = runs[id].start
        let extra = length - 1
        runs[id].count = length
        for index in (id + 1)..<runs.count { runs[index].start += extra }
        count += extra
        return (start + 1)..<(start + length)
    }

    private func contextRow(old: Int, new: Int) -> Row {
        .line(Line(kind: .context, oldLine: old, newLine: new, sourceLine: new, hunk: nil,
                   text: comparison.newLines[new], words: []))
    }

    private func runIndex(containing index: Int) -> Int {
        var low = 0
        var high = runs.count
        while low < high {
            let mid = (low + high) / 2
            if runs[mid].start + runs[mid].count <= index { low = mid + 1 } else { high = mid }
        }
        return low
    }

    private mutating func append(_ content: Content, count length: Int) {
        guard length > 0 else { return }
        runs.append(Run(content: content, start: count, count: length))
        count += length
    }

    private mutating func appendChange(_ index: Int) {
        let hunk = comparison.hunks[index]
        changeRuns[index] = runs.count
        append(.change(index), count: hunk.oldLines.count + hunk.newLines.count)
    }

    private mutating func appendContext(old: Int, new: Int, length: Int, keepFirst: Bool, keepLast: Bool) {
        let leading = keepFirst ? 3 : 0
        let trailing = keepLast ? 3 : 0
        if length <= leading + trailing + 1 {
            append(.context(old: old, new: new, count: length), count: length)
        } else {
            append(.context(old: old, new: new, count: leading), count: leading)
            append(.omission(old: old + leading, new: new + leading, count: length - leading - trailing), count: 1)
            append(.context(old: old + length - trailing, new: new + length - trailing, count: trailing), count: trailing)
        }
    }
}
