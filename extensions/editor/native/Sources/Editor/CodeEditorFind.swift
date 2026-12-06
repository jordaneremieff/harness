import AppKit

extension CodeEditor {
    var findText: NSString { textView.textStorage?.mutableString ?? "" }

    var findSelections: [NSRange] { textView.sourceSelections }

    func selectFound(_ ranges: [NSRange], reveal: NSRange?) {
        textView.select(ranges, reveal: reveal)
    }

    func markFound(_ ranges: [NSRange], current: NSRange?) {
        let length = findText.length
        textView.foundRanges = ranges.filter { $0.location >= 0 && $0.location <= length && $0.length > 0 && $0.length <= length - $0.location }
            .sorted { $0.location < $1.location }
        textView.foundCurrent = current
        let stride = max(1, textView.lineCount / 600)
        textView.mapFindLines = Set(textView.foundRanges.map { textView.line(at: $0.location) / stride * stride }).sorted()
        textView.invalidateAdornment()
    }

    @discardableResult
    func replaceFound(_ ranges: [NSRange], with replacements: [String]) -> Bool {
        guard ranges.count == replacements.count else { return false }
        return textView.edit(zip(ranges, replacements).map { TextEdit(range: $0, replacement: $1) }, reveal: false)
    }
}
