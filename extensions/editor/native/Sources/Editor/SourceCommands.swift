import AppKit

struct SourceMenuLocation {
    enum Area { case text, gutter, minimap }
    let area: Area
    let line: Int?
    let insertion: Int
    let selection: [NSRange]
    let anchor: NSRange?
}

@MainActor
struct SourceCommandTarget {
    let editor: CodeEditor
    let location: SourceMenuLocation
    let change: CodeChangeHunkID?
    private let document: String
    private let generation: Int
    private let available: @MainActor () -> Bool
    private let activateGroup: @MainActor () -> Bool

    init(editor: CodeEditor, location: SourceMenuLocation,
         isAvailable: @escaping @MainActor () -> Bool, activate: @escaping @MainActor () -> Bool) {
        self.editor = editor
        self.location = location
        change = location.line.flatMap(editor.change(atLine:))
        document = editor.doc
        generation = editor.editGeneration
        available = isAvailable
        activateGroup = activate
    }

    var line: Int? { location.line }
    var selection: [NSRange] { location.selection }
    var anchor: NSRange? { location.anchor }
    var selectedAnchor: NSRange? { selection.isEmpty ? nil : anchor }
    var ranges: [NSRange] { selection.isEmpty ? [NSRange(location: location.insertion, length: 0)] : selection }

    func isAvailable() -> Bool { matchesDraft && available() }
    func activate() -> Bool { isAvailable() && activateGroup() }

    func reportStale() {
        if !matchesDraft { editor.onStatus?("The text changed. Open the menu again.") }
    }

    private var matchesDraft: Bool { editor.doc == document && editor.editGeneration == generation }
}

struct SourceCommandAction {
    let title: (@MainActor (SourceCommandTarget) -> String)?
    let isEnabled: @MainActor (SourceCommandTarget) -> Bool
    let isOn: (@MainActor (SourceCommandTarget) -> Bool)?
    let run: @MainActor (SourceCommandTarget) -> Void

    init(title: (@MainActor (SourceCommandTarget) -> String)? = nil,
         isEnabled: @escaping @MainActor (SourceCommandTarget) -> Bool = { _ in true },
         isOn: (@MainActor (SourceCommandTarget) -> Bool)? = nil,
         run: @escaping @MainActor (SourceCommandTarget) -> Void) {
        self.title = title
        self.isEnabled = isEnabled
        self.isOn = isOn
        self.run = run
    }
}

extension CommandMenuEntry {
    static func copyPath(relative: CommandMenuEntry, full: CommandMenuEntry, reference: CommandMenuEntry? = nil) -> Self {
        .submenu("Copy Path", [relative, full] + (reference.map { [$0] } ?? []))
    }
}

extension CommandRegistry {
    func sourceMenu(for target: SourceCommandTarget) -> NSMenu {
        let paths = CommandMenuEntry.copyPath(relative: "file.copyRelativePath", full: "file.copyPath", reference: "file.copyReference")
        let fold: CommandMenuEntry = .command(
            target.line.map(target.editor.textView.isFolded(line:)) == true ? "fold.unfold" : "fold.selection")
        let engagement: [CommandMenuEntry] = ["collaboration.ask", "collaboration.addNote"]
        let changes: [CommandMenuEntry] = ["git.showChange", "git.revertChange", "change.next", "change.previous", "git.toggleDiff"]
        let groups: [[CommandMenuEntry]]
        switch target.location.area {
        case .text:
            groups = [
                engagement,
                ["edit.cut", "edit.copy", "edit.paste", "edit.selectAll"],
                ["find.find", "find.project", .submenu("Go to", ["go.line", "go.symbol", "bracket.jump"])],
                ["text.lineComment", fold, .submenu("Edit", ["find.replace", "line.select", "text.indent", "text.outdent"])],
                changes,
                [paths, "file.revealSidebar", "file.revealFinder", "git.fileHistory"],
                ["collaboration.noteFile"],
            ]
        case .gutter:
            groups = [
                engagement,
                ["line.select", "line.copy", paths],
                [fold],
                changes,
                ["view.lineNumbers", "view.gitGutter", "view.foldButtons"],
                ["collaboration.noteFile"],
            ]
        case .minimap:
            groups = [["view.minimap", "git.toggleDiff", "collaboration.paneNote"]]
        }
        return menu(entries: groups, at: target, hideUnavailable: true, alwaysShow: ["edit.cut", "edit.copy", "edit.paste"])
    }
}

extension WorkspaceScreen {
    func registerSourceCommands(copyPath: @escaping @MainActor (String, Bool) -> Void,
                                revealInSidebar: @escaping @MainActor (String) -> Void,
                                revealInFinder: @escaping @MainActor (String) -> Void,
                                noteOnFile: @escaping @MainActor (String) -> Void) {
        func add(_ id: String, _ title: String, category: String, keys: String? = nil, requiresSource: Bool = true,
                 sourceTitle: (@MainActor (SourceCommandTarget) -> String)? = nil,
                 enabled: @escaping @MainActor (CodeEditor, SourceCommandTarget?) -> Bool = { _, _ in true },
                 run: @escaping @MainActor (CodeEditor, SourceCommandTarget?) -> Void) {
            let atSource = SourceCommandAction(title: sourceTitle, isEnabled: { enabled($0.editor, $0) }, run: { run($0.editor, $0) })
            registry.register(EditorCommand(id, title, category: category, keys: keys,
                isEnabled: { [weak self] in
                    let editor = requiresSource ? self?.currentSourceEditor : self?.currentEditor
                    return editor.map { enabled($0, nil) } == true
                }, source: atSource) { [weak self] in
                guard let editor = requiresSource ? self?.currentSourceEditor : self?.currentEditor else { return }
                run(editor, nil)
            })
        }
        func canEdit(_ editor: CodeEditor) -> Bool { editor.textView.isEditable && !editor.textView.hasMarkedText() }
        func canCopy(_ editor: CodeEditor, _ target: SourceCommandTarget?) -> Bool {
            let view = editor.textView
            let ranges = target?.ranges ?? view.sourceSelections
            return ranges.contains { $0.length > 0 } ||
                (view.sourceSettings.copyLineWithEmptySelection && (target == nil || target?.line != nil) && view.source.length > 0)
        }
        add("edit.cut", "Cut", category: "Edit", keys: "cmd+X", enabled: { canEdit($0) && canCopy($0, $1) }) { editor, target in
            editor.textView.copy(cut: true, ranges: target?.ranges, preserveSelection: target?.selection.isEmpty == true)
        }
        add("edit.copy", "Copy", category: "Edit", keys: "cmd+C", enabled: canCopy) { editor, target in
            editor.textView.copy(cut: false, ranges: target?.ranges)
        }
        add("edit.paste", "Paste", category: "Edit", keys: "cmd+V", enabled: { editor, _ in
            canEdit(editor) && editor.textView.clipboard.pasteboard.availableType(from: [.string]) != nil
        }) { editor, target in
            // Preserve an unrelated selection. A bare caret follows the pasted text as usual.
            let previous = editor.textView.sourceSelections
            let preserve = target?.selection.isEmpty == true && (previous.count > 1 || previous.contains { $0.length > 0 })
            if !preserve {
                guard target?.activate() != false else { return }
                editor.focus()
            }
            editor.textView.paste(from: editor.textView.clipboard.pasteboard, reindent: false, ranges: target?.ranges, preserveSelection: preserve)
        }
        add("edit.selectAll", "Select All", category: "Edit", keys: "cmd+A", enabled: { editor, _ in editor.textView.source.length > 0 }) { editor, target in
            guard target?.activate() != false else { return }
            editor.focus()
            editor.textView.selectAll(nil)
        }
        func copyLineLocation(_ editor: CodeEditor, _ target: SourceCommandTarget?) -> Int? {
            if let target { return target.line }
            return editor.textView.line(at: editor.textView.selectedRange().location)
        }
        add("line.copy", "Copy Line", category: "Line", enabled: { editor, target in
            copyLineLocation(editor, target).map { editor.textView.lineRange($0).length > 0 } ?? false
        }) { editor, target in
            guard let line = copyLineLocation(editor, target) else { return }
            let range = editor.textView.lineRange(line)
            editor.textView.copy(cut: false, ranges: [range], forceLines: true)
        }
        func path(_ id: String, _ title: String, category: String = "File", submenuTitle: String? = nil,
                  run: @escaping @MainActor (String) -> Void) {
            add(id, title, category: category, requiresSource: false, sourceTitle: { _ in submenuTitle ?? title },
                enabled: { editor, _ in !editor.doc.hasPrefix("scratch:") }) { editor, _ in run(editor.doc) }
        }
        path("file.copyPath", "Copy Path", submenuTitle: "Full Path") { copyPath($0, false) }
        path("file.copyRelativePath", "Copy Relative Path", submenuTitle: "Relative Path") { copyPath($0, true) }
        path("file.revealSidebar", "Reveal in Sidebar", run: revealInSidebar)
        path("file.revealFinder", "Reveal in Finder", run: revealInFinder)
        path("collaboration.noteFile", "Note on This File…", category: "Conversations", run: noteOnFile)
        add("file.copyReference", "Copy Reference", category: "File", sourceTitle: { _ in "Reference" }, enabled: { editor, target in
            !editor.doc.hasPrefix("scratch:") && (target == nil || target?.line != nil)
        }) { editor, target in
            let view = editor.textView
            let selected: NSRange?
            if let target { selected = target.selectedAnchor }
            else { selected = view.selections.last?.range }
            let first = selected.map { view.line(at: $0.location) } ?? target?.line ?? view.line(at: view.selectedRange().location)
            let last = selected.map { view.line(at: max($0.location, NSMaxRange($0) - 1)) } ?? first
            let location = first == last ? "\(first + 1)" : "\(first + 1)-\(last + 1)"
            view.clipboard.write("\(editor.doc):\(location)", notice: "Reference copied.")
        }
        func note(_ id: String, _ title: String, keys: String? = nil, asking: Bool) {
            func anchor(_ editor: CodeEditor, _ target: SourceCommandTarget?) -> NSRange? {
                if let target { return target.anchor }
                return editor.textView.selections.last?.range
            }
            add(id, title, category: "Conversations", keys: keys, sourceTitle: { target in
                guard target.location.area == .gutter else { return title }
                return asking ? "Ask About Line…" : "Add Note on Line…"
            }, enabled: { editor, target in
                anchor(editor, target).map { editor.canEngage($0, asking: asking) } == true
            }) { editor, target in
                guard let range = anchor(editor, target) else { return }
                if asking {
                    guard target?.activate() != false else { return }
                    editor.ask(range)
                } else { editor.addNote(range) }
            }
        }
        note("collaboration.ask", "Ask…", keys: "cmd+shift+A", asking: true)
        note("collaboration.addNote", "Add Note…", asking: false)
    }
}
