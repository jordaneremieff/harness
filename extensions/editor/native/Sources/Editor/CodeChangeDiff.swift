import Foundation

enum CodeChangeKind: Sendable, Equatable {
    case added, modified, deleted
}

struct CodeChangeMark: Sendable, Equatable {
    let line: Int
    let kind: CodeChangeKind
}

struct CodeChangeLine: Sendable {
    /// Includes the line feed when present. A final line feed does not create another line.
    let text: String
    let range: NSRange
}

struct CodeChangeHunkID: Sendable, Hashable {
    fileprivate let comparison: UUID
    fileprivate let index: Int
}

struct CodeChangeHunk: Sendable {
    let id: CodeChangeHunkID
    let oldLines: Range<Int>
    let newLines: Range<Int>
    let oldRange: NSRange
    let newRange: NSRange
    let sourceLine: Int
    /// Each entry holds line-relative UTF-16 ranges for the corresponding changed line.
    let oldWords: [[NSRange]]
    let newWords: [[NSRange]]
}

struct CodeChangeDiff: Sendable {
    let id: UUID
    let oldLines: [CodeChangeLine]
    let newLines: [CodeChangeLine]
    let hunks: [CodeChangeHunk]
    let added: Int
    let removed: Int
    let marks: [CodeChangeMark]
    let gutter: [Int: CodeChangeKind]

    func index(of id: CodeChangeHunkID) -> Int? {
        guard id.comparison == self.id, hunks.indices.contains(id.index) else { return nil }
        return id.index
    }

    func hunk(_ id: CodeChangeHunkID) -> CodeChangeHunk? { index(of: id).map { hunks[$0] } }

    func hunk(atLine line: Int) -> CodeChangeHunk? {
        var lower = 0, upper = hunks.count
        while lower < upper {
            let middle = (lower + upper) / 2
            if hunks[middle].sourceLine <= line { lower = middle + 1 }
            else { upper = middle }
        }
        guard lower > 0 else { return nil }
        let hunk = hunks[lower - 1]
        return hunk.newLines.contains(line) || hunk.sourceLine == line ? hunk : nil
    }

    func nextHunk(fromLine line: Int, direction: Int) -> CodeChangeHunk? {
        if let hunk = hunk(atLine: line) {
            let offset = direction > 0 ? 1 : hunks.count - 1
            return hunks[(hunk.id.index + offset) % hunks.count]
        }
        if direction > 0 { return hunks.first { $0.sourceLine > line } ?? hunks.first }
        return hunks.last { $0.sourceLine < line } ?? hunks.last
    }

    func inverse(_ id: CodeChangeHunkID) -> (range: NSRange, expected: String, replacement: String)? {
        guard let hunk = hunk(id) else { return nil }
        return (hunk.newRange, newLines[hunk.newLines].map(\.text).joined(), oldLines[hunk.oldLines].map(\.text).joined())
    }

    /// Nil means cancellation or input above the comparison bounds, not a clean comparison.
    static func compare(base: String, current: String) -> Self? {
        let id = UUID()
        var vocabulary = Vocabulary()
        guard let old = lines(in: base, vocabulary: &vocabulary),
              let new = lines(in: current, vocabulary: &vocabulary) else { return nil }
        var matcher = CodeDiffMatcher(budget: 1_200_000, depth: 192)
        let changes = matcher.changes(from: old.ids, to: new.ids)
        var wordMatcher = CodeDiffMatcher(budget: 180_000, depth: 64)
        var wordUnits = 256 * 1024
        var hunks: [CodeChangeHunk] = [], marks: [CodeChangeMark] = []
        var gutter: [Int: CodeChangeKind] = [:]
        var added = 0, removed = 0
        for change in changes {
            if Task.isCancelled { return nil }
            let a = change.old, b = change.new
            let sourceLine = max(0, min(b.lowerBound, new.lines.count - 1))
            let delimiter = delimiterPair(a, in: old.lines, b, in: new.lines)
            let oldPairs = a.lowerBound..<(delimiter?.old ?? a.upperBound)
            let newPairs = b.lowerBound..<(delimiter?.new ?? b.upperBound)
            let paired = min(oldPairs.count, newPairs.count)
            var oldWords = Array(repeating: [NSRange](), count: a.count)
            var newWords = Array(repeating: [NSRange](), count: b.count)
            for (index, pair) in zip(oldPairs, newPairs).enumerated() where wordUnits > 0 && wordMatcher.budget > 0 {
                if Task.isCancelled { return nil }
                let oldLine = old.lines[pair.0], newLine = new.lines[pair.1]
                let units = oldLine.range.length + newLine.range.length
                guard units <= 2048, units <= wordUnits else { continue }
                wordUnits -= units
                (oldWords[index], newWords[index]) = wordChanges(oldLine.text, newLine.text, matcher: &wordMatcher)
            }
            let hunk = CodeChangeHunk(id: CodeChangeHunkID(comparison: id, index: hunks.count),
                oldLines: a, newLines: b, oldRange: span(a, old.lines, end: old.length),
                newRange: span(b, new.lines, end: new.length), sourceLine: sourceLine,
                oldWords: oldWords, newWords: newWords)
            hunks.append(hunk)
            if b.isEmpty {
                marks.append(CodeChangeMark(line: sourceLine, kind: .deleted))
                gutter[sourceLine] = .deleted
            } else {
                for (index, line) in b.enumerated() {
                    if index & 1023 == 0, Task.isCancelled { return nil }
                    let kind: CodeChangeKind = index < paired || line == delimiter?.new ? .modified : .added
                    marks.append(CodeChangeMark(line: line, kind: kind))
                    gutter[line] = kind
                }
            }
            added += b.count
            removed += a.count
        }
        guard !Task.isCancelled else { return nil }
        return Self(id: id, oldLines: old.lines, newLines: new.lines, hunks: hunks, added: added, removed: removed,
                    marks: marks, gutter: gutter)
    }

    private struct Vocabulary {
        // String equality normalises some Unicode spellings; comparison must not.
        private var ids: [Data: Int] = [:]
        mutating func id(_ bytes: some Collection<UInt8>) -> Int {
            let key = Data(bytes)
            if let existing = ids[key] { return existing }
            let next = ids.count
            ids[key] = next
            return next
        }
    }

    private static func lines(in text: String, vocabulary: inout Vocabulary) -> (lines: [CodeChangeLine], ids: [Int], length: Int)? {
        let bytes = text.utf8
        guard !Task.isCancelled, bytes.count <= 2 * 1024 * 1024 else { return nil }
        var lines: [CodeChangeLine] = [], ids: [Int] = []
        var start = bytes.startIndex, location = 0, length = 0
        var index = start, count = 0
        func append(through end: String.Index) -> Bool {
            // Bound row allocations even for a source that consists almost entirely of line feeds.
            guard lines.count < 120_000 else { return false }
            let fragment = bytes[start..<end]
            lines.append(CodeChangeLine(text: String(decoding: fragment, as: UTF8.self),
                                        range: NSRange(location: location, length: length)))
            ids.append(vocabulary.id(fragment))
            start = end
            location += length
            length = 0
            return true
        }
        while index < bytes.endIndex {
            if count & 4095 == 0, Task.isCancelled { return nil }
            let unit = bytes[index]
            bytes.formIndex(after: &index)
            if unit < 0x80 || unit >= 0xc0 { length += unit >= 0xf0 ? 2 : 1 }
            if unit == 10, !append(through: index) { return nil }
            count += 1
        }
        if start < index, !append(through: index) { return nil }
        return (lines, ids, location)
    }

    private static func span(_ rows: Range<Int>, _ lines: [CodeChangeLine], end: Int) -> NSRange {
        let start = rows.lowerBound < lines.count ? lines[rows.lowerBound].range.location : end
        let limit = rows.upperBound < lines.count ? lines[rows.upperBound].range.location : end
        return NSRange(location: start, length: limit - start)
    }

    private static func delimiterPair(_ a: Range<Int>, in old: [CodeChangeLine], _ b: Range<Int>, in new: [CodeChangeLine])
        -> (old: Int, new: Int)? {
        guard let lastOld = a.last, let lastNew = b.last else { return nil }
        // Pair a terminal line with the same line plus LF even when another row was inserted or removed beside it.
        func partner(of line: CodeChangeLine, in options: Range<Int>, from lines: [CodeChangeLine]) -> Int? {
            let body = line.text.utf8
            for index in options.reversed() {
                if index & 1023 == 0, Task.isCancelled { return nil }
                let other = lines[index]
                if other.range.length == line.range.length + 1, other.text.utf8.last == 10,
                   other.text.utf8.dropLast().elementsEqual(body) { return index }
            }
            return nil
        }
        if old[lastOld].text.utf8.last != 10,
           let index = partner(of: old[lastOld], in: b, from: new) { return (lastOld, index) }
        if new[lastNew].text.utf8.last != 10,
           let index = partner(of: new[lastNew], in: a, from: old) { return (index, lastNew) }
        return nil
    }

    private static func wordChanges(_ old: String, _ new: String, matcher: inout CodeDiffMatcher) -> ([NSRange], [NSRange]) {
        var vocabulary = Vocabulary()
        let a = tokens(old, vocabulary: &vocabulary), b = tokens(new, vocabulary: &vocabulary)
        guard similarWords(a.meaningful, b.meaningful) else { return ([], []) }
        let changes = matcher.changes(from: a.ids, to: b.ids)
        func ranges(_ changes: [Range<Int>], in tokens: [NSRange]) -> [NSRange] {
            changes.compactMap { change in
                guard let first = change.first, let last = change.last else { return nil }
                return NSUnionRange(tokens[first], tokens[last])
            }
        }
        return (ranges(changes.map(\.old), in: a.ranges), ranges(changes.map(\.new), in: b.ranges))
    }

    private static func similarWords(_ a: [Int], _ b: [Int]) -> Bool {
        let needed = (max(a.count, b.count) + 1) / 2
        guard needed > 0, min(a.count, b.count) >= needed else { return false }
        var available: [Int: Int] = [:]
        for token in a { available[token, default: 0] += 1 }
        var overlap = 0
        for token in b {
            guard let count = available[token], count > 0 else { continue }
            overlap += 1
            if overlap == needed { return true }
            available[token] = count - 1
        }
        return false
    }

    private static func tokens(_ text: String, vocabulary: inout Vocabulary) -> (ids: [Int], ranges: [NSRange], meaningful: [Int]) {
        enum Kind { case space, word, punctuation }
        func kind(_ character: Character) -> Kind {
            if character.isWhitespace { return .space }
            return character.isLetter || character.isNumber || character == "_" ? .word : .punctuation
        }
        var ids: [Int] = [], ranges: [NSRange] = [], meaningful: [Int] = []
        var index = text.startIndex, offset = 0
        while index < text.endIndex, text[index] != "\n", text[index] != "\r\n" {
            let start = index, category = kind(text[index])
            text.formIndex(after: &index)
            if category != .punctuation {
                while index < text.endIndex, text[index] != "\n", text[index] != "\r\n", kind(text[index]) == category {
                    text.formIndex(after: &index)
                }
            }
            let token = text[start..<index]
            let length = token.utf16.count
            // Indentation changes affect the line tint, not the word ranges.
            if offset != 0 || category != .space {
                let id = vocabulary.id(token.utf8)
                ids.append(id)
                ranges.append(NSRange(location: offset, length: length))
                if category == .word || (category == .punctuation && token.unicodeScalars.contains(where: { $0.properties.isEmojiPresentation })) {
                    meaningful.append(id)
                }
            }
            offset += length
        }
        return (ids, ranges, meaningful)
    }
}
