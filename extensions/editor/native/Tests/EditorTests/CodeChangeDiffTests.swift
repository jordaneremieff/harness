import Foundation
import Testing
@testable import Editor

struct CodeChangeDiffTests {
    @Test func linesAndHunksKeepExactUnicodeAndDelimiters() throws {
        let base = "😀 unchanged\ne\u{301} old\nspacer\nremove\nshared\nlast\n"
        let current = "😀 unchanged\né new\nspacer\nshared\ninsert\nlast"
        let diff = try #require(CodeChangeDiff.compare(base: base, current: current))
        #expect(diff.oldLines.map(\.text).joined().utf8.elementsEqual(base.utf8))
        #expect(diff.newLines.map(\.text).joined().utf8.elementsEqual(current.utf8))
        #expect(diff.oldLines[1].range == NSRange(location: 13, length: 7))
        #expect(diff.newLines[1].range == NSRange(location: 13, length: 6))
        #expect(diff.marks == [CodeChangeMark(line: 1, kind: .modified), CodeChangeMark(line: 3, kind: .deleted),
                              CodeChangeMark(line: 4, kind: .added), CodeChangeMark(line: 5, kind: .modified)])
        #expect(diff.removed == 3 && diff.added == 3)
        #expect(diff.hunks.map(\.oldLines) == [1..<2, 3..<4, 5..<6])
        #expect(diff.hunks.map(\.newLines) == [1..<2, 3..<3, 4..<6])
        try verifyInverses(diff, base: base, current: current)
    }

    @Test func separatedMarksAndAChangeToOnlyTheTerminalDelimiter() throws {
        let diff = try #require(CodeChangeDiff.compare(base: "a\nold\nb\nremoved\nc\n", current: "a\nnew\nb\nc\nextra\n"))
        #expect(diff.marks == [CodeChangeMark(line: 1, kind: .modified), CodeChangeMark(line: 3, kind: .deleted),
                              CodeChangeMark(line: 4, kind: .added)])
        let terminal = try #require(CodeChangeDiff.compare(base: "a\n", current: "a"))
        #expect(terminal.marks == [CodeChangeMark(line: 0, kind: .modified)])
        #expect(terminal.added == 1 && terminal.removed == 1)
    }

    @Test(arguments: [("", ""), ("", "\n"), ("\n", ""), ("a\n", "a"), ("a", "a\n"), ("a\n", "a\n\n"),
                      ("a\nextra\n", "a\n"), ("a\n", "a\nextra"), ("one\r\n", "one\n"), ("\u{e9}\n", "e\u{301}\n")])
    func terminalAndEmptyLinesHaveNoPhantomRow(base: String, current: String) throws {
        let diff = try #require(CodeChangeDiff.compare(base: base, current: current))
        func lineCount(_ text: String) -> Int {
            text.utf8.filter { $0 == 10 }.count + (text.utf8.last.map { $0 == 10 ? 0 : 1 } ?? 0)
        }
        #expect(diff.oldLines.count == lineCount(base))
        #expect(diff.newLines.count == lineCount(current))
        #expect(diff.hunks.count == (base.isEmpty && current.isEmpty ? 0 : 1))
        try verifyInverses(diff, base: base, current: current)
    }

    @Test func keepsSeparatedChangedWordsAndGraphemeOffsets() throws {
        let base = "    👩🏽‍🚀 old / same middle / left end\n"
        let current = "\t👨🏽‍🚀 new / same middle / right end\n"
        let diff = try #require(CodeChangeDiff.compare(base: base, current: current))
        let hunk = try #require(diff.hunks.first)
        func highlighted(_ text: String, _ ranges: [NSRange]) -> [String] {
            ranges.map { (text as NSString).substring(with: $0) }
        }
        #expect(highlighted(base, hunk.oldWords[0]) == ["👩🏽‍🚀", "old", "left"])
        #expect(highlighted(current, hunk.newWords[0]) == ["👨🏽‍🚀", "new", "right"])
        let delimiter = try #require(CodeChangeDiff.compare(base: "a\n", current: "a")?.hunks.first)
        #expect(delimiter.oldWords == [[]] && delimiter.newWords == [[]])
    }

    @Test(arguments: [("    let one = 7;\n", "\tprint(debug);\n"),
                      ("    return count\n", "\treturn count\n"),
                      ("a b b\n", "a a a a z\n"),
                      ("x\n", "x long replacement\n"),
                      ("x long replacement\n", "x\n")])
    func unrelatedOrIndentOnlyRowsKeepLineChangesWithoutWordMarks(base: String, current: String) throws {
        let diff = try #require(CodeChangeDiff.compare(base: base, current: current))
        let hunk = try #require(diff.hunks.first)
        #expect(diff.added == 1 && diff.removed == 1)
        #expect(hunk.oldWords == [[]] && hunk.newWords == [[]])
    }

    @Test func twoTokenLinesKeepATokenSubstitutionAtTheOverlapBoundary() throws {
        let base = "    x = 1\n", current = "\tx = 2\n"
        let hunk = try #require(CodeChangeDiff.compare(base: base, current: current)?.hunks.first)
        #expect(hunk.oldWords == [[NSRange(location: 8, length: 1)]])
        #expect(hunk.newWords == [[NSRange(location: 5, length: 1)]])
    }

    @Test(arguments: [false, true])
    func largeInterleavedEditsRetainSeparatedHunksWithRepeatedOrUniqueContext(repeated: Bool) throws {
        let edits = 300
        func lines(_ side: String) -> String {
            (0..<edits).map { "\(side) \($0)\n" + (repeated ? "keep\n" : "keep \($0)\n") }.joined()
        }
        let base = lines("old"), current = lines("new")
        let diff = try #require(CodeChangeDiff.compare(base: base, current: current))
        #expect(diff.hunks.count == edits)
        #expect(diff.added == edits && diff.removed == edits)
        #expect(diff.hunks.map(\.sourceLine) == (0..<edits).map { $0 * 2 })
        try verifyInverses(diff, base: base, current: current)
    }

    @Test func refusesAnIdentityFromAnotherComparisonAndStepsByHunk() throws {
        let base = "same\na\nb\nsame\nc\nend\n"
        let current = "same\n1\n2\nsame\n3\nend\n"
        let first = try #require(CodeChangeDiff.compare(base: base, current: current))
        let next = try #require(CodeChangeDiff.compare(base: base, current: current))
        let stale = try #require(first.hunks.first).id
        #expect(next.hunk(stale) == nil && next.inverse(stale) == nil)
        #expect(first.hunk(atLine: 2)?.id == stale)
        #expect(first.nextHunk(fromLine: 1, direction: 1)?.sourceLine == 4)
        #expect(first.nextHunk(fromLine: 2, direction: -1)?.sourceLine == 4)
        #expect(first.nextHunk(fromLine: 4, direction: 1)?.sourceLine == 1)
    }

    @Test func cancellationAndInputBoundDoNotMasqueradeAsCleanComparisons() async {
        let huge = String(repeating: "a", count: 2 * 1024 * 1024 + 1)
        #expect(CodeChangeDiff.compare(base: huge, current: "") == nil)
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return CodeChangeDiff.compare(base: "old", current: "new")
        }
        #expect(await task.value == nil)
    }

    private func verifyInverses(_ diff: CodeChangeDiff, base: String, current: String) throws {
        let restored = NSMutableString(string: current)
        for hunk in diff.hunks.reversed() {
            let inverse = try #require(diff.inverse(hunk.id))
            #expect(restored.substring(with: inverse.range).utf8.elementsEqual(inverse.expected.utf8))
            #expect((base as NSString).substring(with: hunk.oldRange).utf8.elementsEqual(inverse.replacement.utf8))
            restored.replaceCharacters(in: inverse.range, with: inverse.replacement)
        }
        #expect((restored as String).utf8.elementsEqual(base.utf8))
    }
}
