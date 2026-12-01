import AppKit

/// The comparison facts for one draft. Absence in the selected tree is a valid empty base;
/// absence of facts is not. The source editor keeps ownership of its text and undo manager.
@MainActor
final class WorkspaceGitPage {
    private enum Base { case pending, outside, unavailable(String), comparable(exists: Bool) }
    private var base: Base = .pending
    private var checkingBase = false
    private var changingBase = false
    private let revert: ((CodeChangeHunkID) -> Void)?
    private(set) var prefix: String?
    let stage: FileDiffStage

    init(editor: CodeEditor, revert: ((CodeChangeHunkID) -> Void)? = nil) {
        self.revert = revert
        stage = FileDiffStage(source: editor.view, path: editor.doc)
        stage.stepsAcrossFiles = true
        stage.update(.notComparable)
    }

    var offersComparison: Bool {
        if case .outside = base { return false }; return true
    }

    var hasExistingBase: Bool {
        if !checkingBase, case .comparable(exists: true) = base { return true }; return false
    }

    func invalidate(_ editor: CodeEditor, changingBase: Bool = false) {
        checkingBase = true
        stage.onRevertHunk = nil
        editor.closeChangePeek()
        if changingBase {
            self.changingBase = true
            stage.invalidateComparisonForBaseChange()
            editor.setBaseText(nil)
        }
    }

    func showDiff(hunk: CodeChangeHunkID? = nil, focus: Bool = true) {
        if case .pending = base { stage.update(.loading) }
        stage.showDiff(hunk: hunk, focus: focus)
    }

    func button(for editor: CodeEditor) -> (title: String, help: String)? {
        let action = stage.isShowingDiff ? "Show Source" : "Show Diff"
        let shortcut = "cmd+option+Y"
        func compared(_ title: String) -> String {
            stage.comparisonCommit.map { "\(title) vs \($0.prefix(7))" } ?? title
        }
        if changingBase { return ("Diff", "\(action) · checking Git (\(shortcut))") }
        switch base {
        case .outside: return nil
        case .pending: return ("Diff", "\(action) · checking Git (\(shortcut))")
        case .unavailable(let reason): return (compared("Diff unavailable"), "\(action): \(reason) (\(shortcut))")
        case .comparable:
            guard let diff = editor.comparison else {
                return editor.comparisonPending ? (compared("Diff"), "\(action) · comparing (\(shortcut))")
                    : (compared("Diff unavailable"), "\(action): the comparison exceeds the limit (\(shortcut))")
            }
            let changes = diff.hunks.count
            let title: String
            if changes == 0, stage.comparisonCommit == nil { title = stage.isShowingDiff ? "Source" : "Diff" }
            else { title = compared(changes == 1 ? "1 change" : "\(changes) changes") }
            return (title, "\(action): +\(diff.added) −\(diff.removed) lines (\(shortcut))")
        }
    }

    struct Prepared {
        let base: Fields
        let comparison: CodeChangeDiff
    }

    func install(_ reply: Fields?, editor: CodeEditor, prepared: CodeChangeDiff? = nil) {
        let nextPrefix = reply?["prefix"] as? String
        let comparedWith = nextPrefix == nil ? nil : NavigatorCommit.objectID(reply?["comparedWith"])
        if !changingBase, stage.comparisonCommit != comparedWith { invalidate(editor, changingBase: true) }
        prefix = nextPrefix
        checkingBase = false
        changingBase = false
        stage.comparisonCommit = comparedWith
        switch (reply?["state"] as? String, reply?["text"] as? String) {
        case ("text", let text?): base = .comparable(exists: true); editor.setBaseText(text, prepared: prepared)
        case ("absent", _): base = .comparable(exists: false); editor.setBaseText("", prepared: prepared)
        case ("notRepository", _): base = .outside; editor.setBaseText(nil)
        case ("limited", _): base = .unavailable("The comparison exceeds the Git read limit."); editor.setBaseText(nil)
        default: base = .unavailable("The comparison text is unavailable."); editor.setBaseText(nil)
        }
        update(editor)
    }

    func update(_ editor: CodeEditor) {
        if changingBase { stage.update(.loading); return }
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
    let commitRevision: String?
    private(set) var detail: String
    let stage: FileDiffStage
    private(set) var workingPrefix: String?
    private(set) var workingRevision = 0
    private(set) var needsWorkingRefresh = false

    init(path: String, detail: String, commitRevision: String? = nil) {
        self.path = path
        self.commitRevision = commitRevision
        self.detail = detail
        self.stage = FileDiffStage(source: nil, path: path, historicalRevision: commitRevision)
    }

    func invalidateWorking(changingBase: Bool = false) {
        workingRevision += 1
        needsWorkingRefresh = true
        if changingBase { stage.invalidateComparisonForBaseChange() }
        else { stage.update(.loading) }
    }

    func installWorking(_ result: FileDiffStage.Comparison, prefix: String?) {
        workingRevision += 1
        if let prefix { workingPrefix = prefix }
        needsWorkingRefresh = false
        stage.update(result)
    }

    func installFixed(_ result: FileDiffStage.Comparison, detail: String? = nil) {
        if let detail { self.detail = detail }
        workingRevision += 1
        workingPrefix = nil
        needsWorkingRefresh = false
        stage.comparisonCommit = nil
        stage.onCompareWithLastCommit = nil
        stage.update(result)
    }

    static func workingContent(path: String, changes: Fields?, base: Fields?) async -> FileDiffStage.Comparison {
        guard let prefix = base?["prefix"] as? String, changes?["repo"] as? Bool == true,
              changes?["prefix"] as? String == prefix, let files = changes?["files"] as? [Fields] else {
            return .unavailable("The working-tree comparison is unavailable.")
        }
        let before: String
        if let file = files.first(where: { $0["path"] as? String == path }) {
            switch file["source"] as? String {
            case "present": return .unavailable("The file is back on disk. Open it from Files to view its current text.")
            case "absent":
                guard base?["state"] as? String == "text", let text = base?["text"] as? String else {
                    return .unavailable("The deleted text is unavailable.")
                }
                guard !text.isEmpty else { return .unavailable("The file is deleted. The last committed file had no text.") }
                before = text
            default: return .unavailable("The working-tree file could not be verified.")
            }
        } else {
            // A missing row is conclusive only in a complete result from the same repository.
            guard changes?["limited"] as? Bool == false else {
                return .unavailable("The Git read limit prevents a complete comparison.")
            }
            before = ""
        }
        let job = Task.detached(priority: .utility) { CodeChangeDiff.compare(base: before, current: "") }
        let model = await withTaskCancellationHandler(operation: { await job.value }, onCancel: { job.cancel() })
        return model.map(FileDiffStage.Comparison.ready) ?? .unavailable("This comparison is too large to display.")
    }
}
