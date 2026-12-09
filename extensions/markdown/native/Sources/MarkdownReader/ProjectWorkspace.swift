import AppKit
import EditorFeature
import MarkdownCore
import ReaderFeature

/// `--project`: shows a project folder in a window or over a terminal pane.
struct ProjectLaunch: Sendable {
    let surface: EditorLaunch.Surface
    let store: String
    let origin: LaunchOrigin?
    let subject: ProjectSubject

    static let usage = "--project --surface pane|window --store <absolute directory> [--origin <JSON>] --root <absolute directory> [--view files|changes] [--path <relative path>] [--line <n>] [--compare uncommitted|staged|unstaged|commit:<rev>|range:<base>..<head>|branch:<base>...<head>]"

    enum Failure: Error, CustomStringConvertible {
        case invalid(String)
        var description: String { switch self { case .invalid(let text): text } }
    }

    static func parse(_ arguments: [String]) throws -> ProjectLaunch {
        let allowed: Set<String> = ["--surface", "--store", "--origin", "--root", "--view", "--path", "--line", "--compare"]
        var values: [String: String] = [:]
        var index = 0
        while index < arguments.count {
            let word = arguments[index]
            guard allowed.contains(word), values[word] == nil, index + 1 < arguments.count else { throw Failure.invalid(usage) }
            values[word] = arguments[index + 1]
            index += 2
        }
        func absolute(_ value: String?) -> String? {
            guard let value, value.hasPrefix("/"), value.utf8.count <= 4096, !value.utf8.contains(0) else { return nil }
            return value
        }
        guard let surface = values["--surface"].flatMap(EditorLaunch.Surface.init), let store = absolute(values["--store"]),
              let root = absolute(values["--root"]) else { throw Failure.invalid(usage) }
        var view = ProjectSubject.View.files
        if let text = values["--view"] {
            guard let parsed = ProjectSubject.View(rawValue: text) else { throw Failure.invalid(usage) }
            view = parsed
        }
        var compare: ProjectCompare?
        if let text = values["--compare"] {
            guard let parsed = ProjectCompare(argument: text) else { throw Failure.invalid("The comparison \(text) is invalid. \(usage)") }
            compare = parsed
            if values["--view"] == nil { view = .changes }
        }
        if let path = values["--path"], !ProjectPath.isValid(path) { throw Failure.invalid("The path must be relative to the root. \(usage)") }
        var line: Int?
        if let text = values["--line"] {
            guard let number = Int(text), number > 0 else { throw Failure.invalid(usage) }
            line = number
        }
        var origin: LaunchOrigin?
        if let json = values["--origin"] {
            guard json.utf8.count <= 8192, let decoded = try? JSONDecoder().decode(LaunchOrigin.self, from: Data(json.utf8)), decoded.isUsable else {
                throw Failure.invalid("The project launch origin is invalid.")
            }
            origin = decoded
        }
        let subject = ProjectSubject(root: root, view: view, path: values["--path"], line: line, compare: compare, compareDefault: compare == nil)
        return ProjectLaunch(surface: surface, store: store, origin: origin, subject: subject)
    }
}

/// One window's view of a project and of the documents it opens. The document surface stays
/// under the project page, so that its page keeps rendering; the project page covers it while
/// the project is shown.
@MainActor
final class ProjectContainer: NSView {
    let document: ReaderSurface
    let project: ProjectSurface
    private(set) var showingProject = true
    /// The shown document came from the project, so Back returns there.
    private(set) var documentFromProject = false
    /// The outcome of the last Markdown file that the project opened, in words.
    private(set) var lastOpen: String?

    init(document: ReaderSurface, project: ProjectSurface) {
        self.document = document
        self.project = project
        super.init(frame: document.frame)
        autoresizingMask = [.width, .height]
        document.frame = bounds; document.autoresizingMask = [.width, .height]
        project.frame = bounds; project.autoresizingMask = [.width, .height]
        addSubview(document)
        addSubview(project)
        project.onOpenFile = { [weak self] path in self?.openFile(path) }
        project.onReturnFocus = { [weak document] in
            guard let action = document?.onReturnFocus else { return false }
            action()
            return true
        }
        project.onView = { [weak self] view in
            guard let self, self.showingProject else { return }
            self.document.workspace?.projectView = view
        }
        document.projectBack = { [weak self] in self?.back() ?? false }
        project.reviewLink = { [weak document] in
            guard let workspace = document?.workspace, let client = workspace.collaboration, let conversation = client.conversation else { return nil }
            return ProjectReviewLink(conversation: conversation, comments: workspace.reviewComments,
                submit: { [weak client] request, annotations, overall, revision, root in
                    guard let client else { return .refused("The conversation connection is not available.") }
                    return await client.submitBatch(requestId: request, threadId: request, annotations: annotations, overall: overall,
                                                    authoredRevision: revision, root: root)
                },
                ask: { [weak client] request, thread, text, question in
                    guard let client else { return .refused("The conversation connection is not available.") }
                    return await client.submitAnnotation(requestId: request, threadId: thread, text: text, quote: nil, code: question)
                },
                isFresh: { [weak client] request in client?.isFreshPrompt(requestId: request) ?? true })
        }
    }
    required init?(coder: NSCoder) { nil }

    /// Puts a container around a document surface in its window or pane, or returns the one that
    /// holds it already.
    static func wrap(_ surface: ReaderSurface, project: () -> ProjectSurface) -> ProjectContainer {
        if let existing = surface.projectContainer { return existing }
        let window = surface.window
        let parent = surface.superview
        let frame = surface.frame
        let ownsWindow = window?.contentView === surface
        if ownsWindow { window?.contentView = NSView(frame: frame) } else { surface.removeFromSuperview() }
        let container = ProjectContainer(document: surface, project: project())
        container.frame = frame
        container.document.frame = container.bounds
        container.project.frame = container.bounds
        if ownsWindow { window?.contentView = container } else { parent?.addSubview(container) }
        return container
    }

    /// Shows the project page, and a subject in it when one is given.
    @discardableResult
    func showProject(_ subject: ProjectSubject?) async -> Bool {
        returnToProject()
        guard let subject else { return true }
        let accepted = await project.show(subject)
        if accepted, showingProject { document.workspace?.projectView = project.view }
        return accepted
    }

    /// Shows the project page again without changing its subject.
    func returnToProject() {
        showingProject = true
        documentFromProject = false
        document.model.backLabel = nil
        project.isHidden = false
        document.workspace?.projectView = project.view
        window?.makeFirstResponder(project.page.webView)
    }

    func showDocument(fromProject: Bool) {
        showingProject = false
        documentFromProject = fromProject
        document.model.backLabel = fromProject ? "Back to project" : nil
        project.isHidden = true
        document.workspace?.projectView = nil
        window?.makeFirstResponder(document.model.page.webView)
    }

    /// Back from a document that the project opened.
    @discardableResult
    func back() -> Bool {
        guard !showingProject, documentFromProject else { return false }
        returnToProject()
        return true
    }

    var canGoBack: Bool { !showingProject && documentFromProject }

    /// Opens a Markdown file of the project as a local-file document in this window.
    func openFile(_ path: String) {
        let workspace = document.ensureWorkspace()
        showDocument(fromProject: true)
        Task { @MainActor in
            let result = await workspace.openReading(.file(path: path))
            lastOpen = "\(result)"
            guard !showingProject else { return }
            switch result {
            case .shown: break
            case .failed(let reason), .busy(let reason):
                returnToProject()
                _ = try? await project.page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "notice", "tone": "warn", "text": reason, "actions": []])
            }
        }
    }
}

extension ReaderSurface {
    var projectContainer: ProjectContainer? { superview as? ProjectContainer }

    /// A live navigation to a project: the window shows the project page, wrapping this document
    /// surface first when it has none.
    func navigateProject(_ subject: ProjectSubject) async -> LiveResult {
        guard let workspace else { return LiveResult(status: "closed", message: "The reader closed.") }
        let container = ProjectContainer.wrap(self) {
            ProjectSurface(state: state, platform: model.platform, chrome: model.chrome,
                           stateDirectory: AppDelegate.stateDirectory())
        }
        container.project.live = workspace.collaboration != nil
        await waitForPendingChanges()
        guard await container.showProject(subject), let view = container.project.view else {
            return LiveResult(status: "error", message: "The project \(subject.root) could not be shown.")
        }
        workspace.projectView = view
        let id = workspace.id.uuidString, document = workspace.liveDocumentID.uuidString
        return LiveResult(status: "navigated", workspace: id, document: document, handle: id + ":" + document, view: view)
    }
}
