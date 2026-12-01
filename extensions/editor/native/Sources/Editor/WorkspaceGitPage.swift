import AppKit

/// The comparison facts for one draft. Absence in the selected tree is a valid empty base;
/// absence of facts is not. The source editor keeps ownership of its text and undo manager.
@MainActor
final class WorkspaceGitPage {
    private enum Base { case pending, outside, unavailable(String), comparable(exists: Bool) }
    private var base: Base = .pending
    private let revert: ((CodeChangeHunkID) -> Void)?
    private(set) var prefix: String?
    let stage: FileDiffStage

    init(editor: CodeEditor, revert: ((CodeChangeHunkID) -> Void)? = nil) {
        self.revert = revert
        stage = FileDiffStage(source: editor.view, path: editor.doc)
        stage.update(.notComparable)
    }

    var offersComparison: Bool {
        if case .outside = base { return false }; return true
    }

    var hasExistingBase: Bool {
        if case .comparable(exists: true) = base { return true }; return false
    }

    func showDiff(hunk: CodeChangeHunkID? = nil, focus: Bool = true) {
        if case .pending = base { stage.update(.loading) }
        stage.showDiff(hunk: hunk, focus: focus)
    }

    func button(for editor: CodeEditor) -> (title: String, help: String)? {
        let action = stage.isShowingDiff ? "Show Source" : "Show Diff"
        let shortcut = "cmd+option+Y"
        switch base {
        case .outside: return nil
        case .pending: return ("Diff", "\(action) · checking Git (\(shortcut))")
        case .unavailable(let reason): return ("Diff unavailable", "\(action): \(reason) (\(shortcut))")
        case .comparable:
            guard let diff = editor.comparison else {
                return editor.comparisonPending ? ("Diff", "\(action) · comparing (\(shortcut))") : ("Diff unavailable", "\(action): the comparison exceeds the limit (\(shortcut))")
            }
            let changes = diff.hunks.count
            let title = changes == 0 ? (stage.isShowingDiff ? "Source" : "Diff") : changes == 1 ? "1 change" : "\(changes) changes"
            return (title, "\(action): +\(diff.added) −\(diff.removed) lines (\(shortcut))")
        }
    }

    func install(_ reply: Fields?, editor: CodeEditor) {
        prefix = reply?["prefix"] as? String
        switch (reply?["state"] as? String, reply?["text"] as? String) {
        case ("text", let text?): base = .comparable(exists: true); editor.setBaseText(text)
        case ("absent", _): base = .comparable(exists: false); editor.setBaseText("")
        case ("notRepository", _): base = .outside; editor.setBaseText(nil)
        case ("limited", _): base = .unavailable("The comparison exceeds the Git read limit."); editor.setBaseText(nil)
        default: base = .unavailable("The comparison text is unavailable."); editor.setBaseText(nil)
        }
        update(editor)
    }

    func update(_ editor: CodeEditor) {
        let allowsRevert = hasExistingBase && !editor.conflicted && editor.textView.isEditable && revert != nil
        if allowsRevert != (stage.onRevertHunk != nil) { stage.onRevertHunk = allowsRevert ? revert : nil }
        switch base {
        case .pending: stage.update(stage.isShowingDiff ? .loading : .notComparable)
        case .outside: stage.update(.notComparable)
        case .unavailable(let message): stage.update(.unavailable(message))
        case .comparable:
            if let model = editor.comparison { stage.update(.ready(model)) }
            else if editor.comparisonPending { stage.update(.loading) }
            else { stage.update(.unavailable("This comparison is too large to display.")) }
        }
    }
}

/// A comparison without a writable document never enters the shared drafts or the stored layout.
@MainActor
final class WorkspaceReadOnlyChange {
    let path: String
    let detail: String
    let stage: FileDiffStage

    init(path: String, detail: String) {
        self.path = path
        self.detail = detail
        self.stage = FileDiffStage(source: nil, path: path)
    }
}
