import AppKit

@MainActor
struct EditorClipboard {
    var pasteboard: NSPasteboard = .general
    var notify: ((String) -> Void)?

    @discardableResult
    func write(_ text: String, notice: String?) -> Bool {
        pasteboard.clearContents()
        guard pasteboard.setString(text, forType: .string) else {
            notify?("Could not copy to the clipboard.")
            return false
        }
        if let notice { notify?(notice) }
        return true
    }
}
