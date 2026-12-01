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
    }

    enum Row {
        case line(Line)
        case omission(id: Int, count: Int)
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
    private var changeRuns: [Int] = []
    private(set) var count = 0

    init(_ comparison: CodeChangeDiff) {
        self.comparison = comparison
        guard !comparison.hunks.isEmpty else { return }
        var old = 0
        var new = 0
        for (index, hunk) in comparison.hunks.enumerated() {
            appendContext(old: old, new: new, length: hunk.oldLines.lowerBound - old,
                          keepFirst: index > 0, keepLast: true)
            changeRuns.append(runs.count)
            append(.change(index), count: hunk.oldLines.count + hunk.newLines.count)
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
        guard changeRuns.indices.contains(index) else { return nil }
        return runs[changeRuns[index]].start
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
