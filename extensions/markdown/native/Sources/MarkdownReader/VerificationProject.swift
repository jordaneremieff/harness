#if READER_CHECKS
import AppKit
import NativePane
import MarkdownCore
import ReaderFeature
import WebKit

/// The Files and Changes journey of the bundled project page, in an offscreen panel that never
/// takes the person's focus. The check builds its own git repositories in a private temporary
/// folder with `git init` and commits of its own, and removes them at the end.
@MainActor
struct ProjectVerification {
    let windows: WindowManager
    let images: URL?

    func run(output: String?) async -> Int32 {
        let workspace = FileManager.default.temporaryDirectory.appendingPathComponent("markdown-reader-project-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: workspace) }
        var checks: [Verification.Check] = []
        var measurements: [String: Any] = [:]
        PlaceLineProbe.findings = []
        OverflowProbe.start(mode: "project-check", images: images)
        do {
            if let images { try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true) }
            try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
            let fixture = try ProjectFixture.make(in: workspace.appendingPathComponent("project"))
            let session = try await ProjectCheckSession.open(fixture: fixture, state: workspace.appendingPathComponent("state"), windows: windows)
            defer { session.close() }
            checks += await session.bridgeChecks()
            checks += await session.pageJourney(images: images)
            checks += await session.codeCommentChecks(images: images)
            checks += await session.launchContractChecks(in: workspace)
            checks.append(await session.zoomKeysAndRow(zoom: windows.zoom))
            await session.longUntrackedName()
            let wrapping = try ProjectFixture.makeWrapping(in: workspace.appendingPathComponent("wrapping"))
            checks += await session.treeLayout(wrapping)
            let context = await session.diffContext(images: images)
            checks += context.checks
            checks.append(await session.crlfLines())
            checks.append(await session.shortContext())
            let large = try ProjectFixture.makeLarge(in: workspace.appendingPathComponent("large"), files: 50_000)
            let timing = await session.timing(large)
            checks.append(timing.check)
            measurements = timing.measurements.merging(context.measurements) { first, _ in first }
        } catch {
            checks.append(.init(name: "setup", pass: false, detail: String(describing: error)))
        }
        checks.append(PlaceLineProbe.check)
        checks.append(OverflowProbe.finish())
        let pass = checks.allSatisfy(\.pass)
        CheckRunner.emit(["pass": pass, "macOS": ProcessInfo.processInfo.operatingSystemVersionString,
                          "checks": checks.map(\.json), "measurements": measurements], to: output)
        return pass ? 0 : 1
    }
}

/// Temporary repositories for the check. Their git commands are the check's own setup; the
/// reader's own git calls go through `GitRunner` only.
struct ProjectFixture {
    let root: String

    static let controller: String = {
        var lines = ["import { Store } from \"./store\";", "", "export class Controller {"]
        for index in 1...80 { lines.append("  step\(index)(value: number): number { return value + \(index); }") }
        lines += ["}", ""]
        return lines.joined(separator: "\n")
    }()

    static func git(_ root: String, _ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = ["-c", "user.name=Project Check", "-c", "user.email=check@example.invalid", "-c", "commit.gpgsign=false",
                             "-c", "core.hooksPath=/dev/null", "-C", root] + arguments
        process.environment = ["PATH": "/usr/bin:/bin", "HOME": root, "GIT_CONFIG_NOSYSTEM": "1", "LC_ALL": "C"]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw ProjectError.gitFailed("setup: git \(arguments.joined(separator: " "))") }
    }

    static func write(_ root: String, _ path: String, _ text: String) throws {
        let url = URL(fileURLWithPath: root + "/" + path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: url)
    }

    /// A small repository on branch `feature` with one commit beyond `main`, and an uncommitted
    /// modification, an untracked addition, a deletion and an exact rename. Git ignores `*.log`
    /// and `vendor/`, which holds more entries than an ignored folder lists before it opens.
    static func make(in directory: URL) throws -> ProjectFixture {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let root = ProjectRepository.canonical(directory.path)!
        try git(root, ["init", "-q", "-b", "main"])
        try write(root, "src/core/controller.ts", controller)
        try write(root, "src/core/store.ts", "export class Store {}\n")
        try write(root, "README.md", "# Project check\n\nThe check opens [the guide](docs/guide.md).\n")
        try write(root, "docs/guide.md", "# Guide\n\nRead the source first.\n")
        try write(root, "notes/rename-me.txt", "These bytes move unchanged.\n")
        try write(root, "old.txt", "This file goes away.\n")
        try git(root, ["add", "-A"])
        try git(root, ["commit", "-q", "-m", "Initial layout"])
        try git(root, ["checkout", "-q", "-b", "feature"])
        try write(root, "src/feature.ts", "export const feature = true;\n")
        try write(root, "src/core/store.ts", "export class Store {\n  size = 0;\n}\n")
        try git(root, ["add", "-A"])
        try git(root, ["commit", "-q", "-m", "Add the feature flag"])
        var edited = controller.components(separatedBy: "\n")
        edited[9] = "  step7(value: number): number { return value * 7; }"
        edited[60] = "  step58(value: number): number { return value - 58; }"
        try write(root, "src/core/controller.ts", edited.joined(separator: "\n"))
        try write(root, "src/new.ts", "export const fresh = 1;\n")
        try FileManager.default.removeItem(atPath: root + "/old.txt")
        try FileManager.default.moveItem(atPath: root + "/notes/rename-me.txt", toPath: root + "/notes/renamed.txt")
        try write(root, ".git/info/exclude", "*.log\nvendor/\n")
        try write(root, "debug.log", "Ignored output.\n")
        for index in 0...ProjectLimits.eagerIgnoredEntries { try write(root, "vendor/dep\(index).js", "export {};\n") }
        return ProjectFixture(root: root)
    }

    /// A repository with 5,000 uncommitted changes: one long file with large counts, then files of
    /// which every seventh has a long name and every thirteenth a name with no place to break.
    static func makeWrapping(in directory: URL) throws -> ProjectFixture {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let root = ProjectRepository.canonical(directory.path)!
        try git(root, ["init", "-q", "-b", "main"])
        let huge = (1...12_000).map { "line \($0)" }.joined(separator: "\n") + "\n"
        try write(root, "aaa/huge.ts", huge)
        try git(root, ["add", "-A"])
        try git(root, ["commit", "-q", "-m", "Base"])
        try write(root, "aaa/huge.ts", huge.replacingOccurrences(of: "line", with: "LINE"))
        let wordy = "with-a-very-long-descriptive-name-that-has-to-wrap-in-the-panel-tree", solid = String(repeating: "x", count: 96)
        for index in 0..<4_999 {
            let folder = root + String(format: "/pkg/d%03d", index / 50)
            try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
            let name = index % 13 == 0 ? String(format: "%04d-", index) + solid : index % 7 == 0 ? String(format: "%04d-", index) + wordy : String(format: "f%04d", index)
            try Data("x\n".utf8).write(to: URL(fileURLWithPath: folder + "/" + name + ".ts"))
        }
        return ProjectFixture(root: root)
    }

    /// A repository with `files` tracked files and a few ordinary uncommitted changes.
    static func makeLarge(in directory: URL, files: Int) throws -> ProjectFixture {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let root = ProjectRepository.canonical(directory.path)!
        try git(root, ["init", "-q", "-b", "main"])
        let perFolder = 100
        for folder in 0..<((files + perFolder - 1) / perFolder) {
            let path = root + "/pkg\(folder / 50)/mod\(folder)"
            try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
            for index in 0..<perFolder where folder * perFolder + index < files {
                try Data("export const value\(index) = \(folder * perFolder + index);\n".utf8).write(to: URL(fileURLWithPath: path + "/file\(index).ts"))
            }
        }
        try git(root, ["add", "-A"])
        try git(root, ["commit", "-q", "-m", "Many files"])
        try write(root, "pkg0/mod0/file0.ts", "export const value0 = -1;\n")
        try write(root, "pkg3/mod170/file5.ts", "export const value5 = -5;\n")
        try write(root, "pkg9/mod499/file99.ts", "export const value99 = -99;\n")
        try write(root, "pkg2/added.ts", "export const added = true;\n")
        return ProjectFixture(root: root)
    }
}

/// One offscreen project window and the helpers of the journey.
@MainActor
final class ProjectCheckSession {
    let fixture: ProjectFixture
    let container: PaneContainer
    let window: NSWindow
    let state: ReadingStateStore
    let stateDirectory: URL
    var project: ProjectSurface { container.project }
    var page: ReaderWebPage { container.project.page }
    private var sequence = 0

    private init(fixture: ProjectFixture, container: PaneContainer, window: NSWindow, state: ReadingStateStore, stateDirectory: URL) {
        self.fixture = fixture; self.container = container; self.window = window; self.state = state; self.stateDirectory = stateDirectory
    }

    /// `workspace` carries a live connection when the check talks to a real conversation.
    static func open(fixture: ProjectFixture, state directory: URL, windows: WindowManager,
                     workspace: EditorWorkspace? = nil) async throws -> ProjectCheckSession {
        let state = ReadingStateStore(directory: nil)
        let platform = CheckRunner.platform()
        let paneSession = PaneSession(root: PaneRoot(path: fixture.root), state: state, storeRoot: nil, stateDirectory: directory)
        let model = ReaderModel(reference: .file(path: "project:" + fixture.root), platform: platform, state: state)
        let surface = ReaderSurface(model: model, state: state, workspace: workspace,
                                    draftDirectory: directory.appendingPathComponent("Drafts"))
        let project = ProjectSurface(state: state, platform: platform, stateDirectory: directory, projectService: paneSession.projects)
        project.live = workspace?.collaboration != nil
        let container = PaneContainer(session: paneSession, document: surface, project: project)
        // The panel holds the container itself, so that real events reach both pages.
        let window = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 820, height: 760),
                                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.isExcludedFromWindowsMenu = true
        window.contentView = container
        container.frame = NSRect(x: 0, y: 0, width: 820, height: 760)
        project.page.webView.isInspectable = true
        window.orderFrontRegardless()
        let session = ProjectCheckSession(fixture: fixture, container: container, window: window, state: state, stateDirectory: directory)
        guard await container.showProject(ProjectSubject(root: fixture.root, view: .files, compareDefault: true)) else {
            throw CheckRunner.CheckError.unavailable("The bundled project page did not accept the project (web/project.html is missing or refused it).")
        }
        _ = try? await project.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")
        window.makeFirstResponder(project.page.webView)
        return session
    }

    func close() {
        project.close()
        window.close()
    }

    // MARK: - Helpers

    func js(_ body: String, _ arguments: [String: Any] = [:]) async -> Any? {
        try? await page.callJavaScript(body, arguments: arguments, contentWorld: .page)
    }

    /// Sends one request through the page's own bridge, exactly as the page does, and returns the
    /// validated reply.
    func request(_ type: String, _ fields: [String: Any] = [:]) async -> [String: Any] {
        sequence += 1
        var message = fields
        message["v"] = ReaderBridgeCodec.envelopeVersion; message["type"] = type; message["id"] = "project-check-\(sequence)"
        let reply = await js("return await window.webkit.messageHandlers.reader.postMessage(m);", ["m": message])
        return reply as? [String: Any] ?? ["ok": false, "error": "no reply"]
    }

    func wait(seconds: Double, until condition: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return await condition()
    }

    func capture(_ name: String, images: URL?) async -> String {
        await PlaceLineProbe.run(page.webView, "capture " + name)
        guard let images else { return "" }
        _ = await js(CheckRunner.settleFrame)
        let configuration = WKSnapshotConfiguration()
        let bounds = page.webView.bounds
        configuration.rect = bounds
        configuration.snapshotWidth = NSNumber(value: bounds.width)
        guard let image = try? await page.webView.takeSnapshot(configuration: configuration),
              let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else { return "\(name): not captured" }
        let url = images.appendingPathComponent(name + ".png")
        do { try png.write(to: url); return url.lastPathComponent } catch { return "\(name): \(error)" }
    }

    // MARK: - Native data through the real bridge

    func bridgeChecks() async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        let view = project.view
        checks.append(.init(name: "project-delivered", pass: view?.kind == "project" && view?.project?.root == fixture.root
                && project.repository?.git?.head?.subject == "Add the feature flag",
            detail: "view \(String(describing: view)); head \(project.repository?.git?.head?.subject ?? "none")"))

        let tree = await request("projectTree")
        let entries = (tree["entries"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String }
        let kinds = Dictionary((tree["entries"] as? [[String: Any]] ?? []).compactMap { entry in
            (entry["path"] as? String).map { ($0, entry["kind"] as? String ?? "") } }, uniquingKeysWith: { a, _ in a })
        checks.append(.init(name: "tree-lists-tracked-files-and-folders",
            pass: tree["ok"] as? Bool == true && entries.contains("src/core/controller.ts") && kinds["src/core"] == "dir"
                && entries == entries.sorted(by: ProjectPath.treeOrder) && tree["truncated"] as? Bool == false,
            detail: "\(entries.count) entries: \(entries.prefix(12))"))

        // Untracked files that are not ignored are new entries, with any folder they create;
        // ignored files are ignored entries, and a large ignored folder lists its entries on request.
        try? ProjectFixture.write(fixture.root, "scratch/idea.txt", "An untracked note.\n")
        let withNew = await request("projectTree")
        try? FileManager.default.removeItem(atPath: fixture.root + "/scratch")
        let listed = withNew["entries"] as? [[String: Any]] ?? []
        let statuses = Dictionary(listed.compactMap { entry in
            (entry["path"] as? String).map { ($0, entry["status"] as? String ?? "-") } }, uniquingKeysWith: { a, _ in a })
        let vendor = listed.first { $0["path"] as? String == "vendor" }
        checks.append(.init(name: "tree-marks-new-and-ignored-files",
            pass: statuses["src/new.ts"] == "new" && statuses["scratch/idea.txt"] == "new" && statuses["scratch"] == "new"
                && statuses["src"] == "-" && statuses["src/core/controller.ts"] == "-" && statuses["debug.log"] == "ignored"
                && vendor?["status"] as? String == "ignored" && vendor?["lazy"] as? Bool == true && statuses["vendor/dep0.js"] == nil,
            detail: "src/new.ts \(statuses["src/new.ts"] ?? "absent"), scratch \(statuses["scratch"] ?? "absent"), scratch/idea.txt \(statuses["scratch/idea.txt"] ?? "absent"), src \(statuses["src"] ?? "absent"), debug.log \(statuses["debug.log"] ?? "absent"), vendor \(vendor.map { "\($0)" } ?? "absent")"))
        let opened = await request("projectTree", ["path": "vendor"])
        let children = opened["entries"] as? [[String: Any]] ?? []
        let escape = await request("projectTree", ["path": "../outside"])
        checks.append(.init(name: "tree-lists-an-ignored-folder-on-request",
            pass: children.count == ProjectLimits.eagerIgnoredEntries + 1 && children.first?["path"] as? String == "vendor/dep0.js"
                && children.allSatisfy { $0["status"] as? String == "ignored" } && escape["ok"] as? Bool != true,
            detail: "\(children.count) entries, first \(children.first?["path"] ?? "none"); outside path \(escape)"))

        let file = await request("projectFile", ["path": "src/core/controller.ts"])
        checks.append(.init(name: "file-is-text-with-language",
            pass: file["state"] as? String == "text" && file["language"] as? String == "ts" && (file["lines"] as? Int ?? 0) == 84
                && (file["digest"] as? String ?? "").hasPrefix("sha256:") && file["absolute"] as? String == fixture.root + "/src/core/controller.ts",
            detail: "state \(file["state"] ?? "nil"), lines \(file["lines"] ?? "nil"), language \(file["language"] ?? "nil")"))

        let uncommitted = await request("projectCompare", ["compare": ["kind": "uncommitted"]])
        let files = uncommitted["files"] as? [[String: Any]] ?? []
        func status(_ path: String) -> String { files.first { $0["path"] as? String == path }?["status"] as? String ?? "-" }
        let renamed = files.first { $0["path"] as? String == "notes/renamed.txt" }
        checks.append(.init(name: "uncommitted-modified-added-deleted-renamed",
            pass: status("src/core/controller.ts") == "M" && status("src/new.ts") == "A" && status("old.txt") == "D"
                && status("notes/renamed.txt") == "R" && renamed?["oldPath"] as? String == "notes/rename-me.txt" && files.count == 4
                && (files.first { $0["path"] as? String == "src/core/controller.ts" }?["added"] as? Int) == 2,
            detail: files.map { "\($0["status"] ?? "?") \($0["path"] ?? "?")\(($0["oldPath"] as? String).map { " from \($0)" } ?? "") +\($0["added"] ?? "-") -\($0["removed"] ?? "-")" }.joined(separator: "; ")))

        let commit = await request("projectCompare", ["compare": ["kind": "commit", "rev": "HEAD"]])
        let commitFiles = (commit["files"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String }
        let resolved = commit["resolved"] as? [String: Any]
        let headId = (resolved?["head"] as? [String: Any])?["id"] as? String ?? ""
        checks.append(.init(name: "commit-view-resolves-to-full-id",
            pass: commitFiles == ["src/core/store.ts", "src/feature.ts"] && GitRevision.isObjectId(headId),
            detail: "files \(commitFiles); head \(headId)"))

        let branch = await request("projectCompare", ["compare": ["kind": "branch", "base": "main", "head": "feature"]])
        let branchFiles = (branch["files"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String }
        let log = await request("projectLog")
        checks.append(.init(name: "branch-against-base-and-log",
            pass: branchFiles == ["src/core/store.ts", "src/feature.ts"] && log["branch"] as? String == "feature"
                && log["defaultBase"] as? String == "main" && (log["commits"] as? [Any])?.count == 2,
            detail: "branch files \(branchFiles); log branch \(log["branch"] ?? "nil") base \(log["defaultBase"] ?? "nil") commits \((log["commits"] as? [Any])?.count ?? 0)"))

        let diff = await request("projectDiff", ["compare": ["kind": "uncommitted"], "path": "src/core/controller.ts"])
        let rows = diff["rows"] as? [[String: Any]] ?? []
        let hunks = diff["hunks"] as? [[String: Any]] ?? []
        let full = await request("projectDiff", ["compare": ["kind": "uncommitted"], "path": "src/core/controller.ts", "context": "full"])
        let fullRows = full["rows"] as? [[String: Any]] ?? []
        let words = rows.first { $0["kind"] as? String == "added" }?["words"] as? [[Int]] ?? []
        checks.append(.init(name: "diff-hunks-gaps-words-and-full-context",
            pass: diff["state"] as? String == "text" && hunks.count == 2 && rows.contains { $0["kind"] as? String == "gap" }
                && !words.isEmpty && fullRows.count == 84 + 2 && !fullRows.contains { $0["kind"] as? String == "gap" }
                && diff["oldDigest"] as? String != diff["newDigest"] as? String,
            detail: "rows \(rows.count), hunks \(hunks.map { $0["header"] ?? "" }), full rows \(fullRows.count), words \(words)"))

        let renameDiff = await request("projectDiff", ["compare": ["kind": "uncommitted"], "path": "notes/renamed.txt", "oldPath": "notes/rename-me.txt"])
        checks.append(.init(name: "exact-rename-has-no-line-changes",
            pass: renameDiff["state"] as? String == "text" && (renameDiff["rows"] as? [Any])?.isEmpty == true,
            detail: "state \(renameDiff["state"] ?? "nil"), rows \((renameDiff["rows"] as? [Any])?.count ?? -1)"))

        let token = await request("projectToken", ["compare": ["kind": "uncommitted"]])
        try? ProjectFixture.write(fixture.root, "src/new.ts", "export const fresh = 2;\n")
        let after = await request("projectToken", ["compare": ["kind": "uncommitted"]])
        checks.append(.init(name: "token-changes-after-an-outside-edit",
            pass: token["token"] as? String == uncommitted["token"] as? String && after["token"] as? String != token["token"] as? String,
            detail: "before \(token["token"] ?? "nil"), after \(after["token"] ?? "nil")"))
        try? ProjectFixture.write(fixture.root, "src/new.ts", "export const fresh = 1;\n")

        // An option in a revision field must never reach git: the file it names must not appear.
        let optionTarget = URL(fileURLWithPath: fixture.root).deletingLastPathComponent().appendingPathComponent("option-output-\(UUID().uuidString)").path
        let option = await request("projectCompare", ["compare": ["kind": "commit", "rev": "--output=\(optionTarget)"]])
        let unknown = await request("projectCompare", ["compare": ["kind": "commit", "rev": "no-such-branch"]])
        let outside = await request("projectFile", ["path": "../outside.txt"])
        checks.append(.init(name: "refuses-options-unknown-revisions-and-outside-paths",
            pass: option["ok"] as? Bool == false && unknown["ok"] as? Bool == false && outside["ok"] as? Bool == false
                && !FileManager.default.fileExists(atPath: optionTarget),
            detail: "option: \(option["error"] ?? "accepted"); unknown: \(unknown["error"] ?? "accepted"); outside: \(outside["error"] ?? "accepted")"))

        let oldDigest = diff["oldDigest"] as? String ?? "", newDigest = diff["newDigest"] as? String ?? ""
        let set = await request("projectSetReviewed", ["compare": ["kind": "uncommitted"], "path": "src/core/controller.ts",
                                                       "oldDigest": oldDigest, "newDigest": newDigest, "reviewed": true])
        let reviewed = await request("projectReviewed", ["compare": ["kind": "uncommitted"]])
        let items = reviewed["items"] as? [[String: Any]] ?? []
        let stored = ProjectReviewedStore(directory: stateDirectory, root: fixture.root).file
        checks.append(.init(name: "reviewed-mark-is-stored-outside-the-root",
            pass: set["stored"] as? Bool == true && items.count == 1 && items.first?["newDigest"] as? String == newDigest
                && FileManager.default.fileExists(atPath: stored.path) && !stored.path.hasPrefix(fixture.root),
            detail: "items \(items.count); file \(stored.lastPathComponent)"))

        // The project page never writes under the root: the tree after the journey is unchanged.
        let status = try? GitRunner(home: fixture.root).run(root: fixture.root, .diffFiles)
        checks.append(.init(name: "root-unchanged-by-the-page",
            pass: GitListing.nameStatus(status ?? Data()).count == 3,
            detail: GitListing.nameStatus(status ?? Data()).map { "\($0.status) \($0.path)" }.joined(separator: "; ")))
        await PlaceLineProbe.run(page.webView, "step bridge requests")
        return checks
    }

    // MARK: - Real input

    func key(_ code: UInt16, _ characters: String, flags: NSEvent.ModifierFlags = []) async {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) else { continue }
            window.sendEvent(event)
        }
        _ = await js("await new Promise(r => setTimeout(r, 60)); return true;")
    }

    static let down = String(UnicodeScalar(UInt32(NSDownArrowFunctionKey))!)
    static let up = String(UnicodeScalar(UInt32(NSUpArrowFunctionKey))!)
    static let right = String(UnicodeScalar(UInt32(NSRightArrowFunctionKey))!)
    static let left = String(UnicodeScalar(UInt32(NSLeftArrowFunctionKey))!)

    func type(_ text: String) async {
        for character in text { await key(0, String(character)) }
        _ = await js("await new Promise(r => setTimeout(r, 120)); return true;")
    }

    /// Clicks the centre of the first visible element that matches, in the project page or in the
    /// document page under it.
    @discardableResult
    func click(_ selector: String, text: String? = nil, document: Bool = false) async -> Bool {
        let view = document ? container.document.model.page.webView : page.webView
        let script = """
        const all = [...document.querySelectorAll(s)].filter(e => !e.hidden && e.getClientRects().length && (!t || e.textContent.includes(t)));
        const e = all[0]; if (!e) return [];
        e.scrollIntoView({ block: 'nearest' });
        const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];
        """
        let rect = (try? await view.callAsyncJavaScript(script, arguments: ["s": selector, "t": text ?? ""], in: nil, contentWorld: .page)) as? [Double] ?? []
        guard rect.count == 2 else { return false }
        let point = view.convert(NSPoint(x: rect[0], y: view.isFlipped ? rect[1] : view.bounds.height - rect[1]), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0) else { continue }
            NSApp.sendEvent(event)
            _ = await js("await new Promise(r => setTimeout(r, 60)); return true;")
        }
        _ = await js("await new Promise(r => setTimeout(r, 150)); return true;")
        return true
    }

    func number(_ body: String) async -> Int { (await js(body) as? NSNumber)?.intValue ?? -1 }
    func text(_ body: String) async -> String { await js(body) as? String ?? "" }

    func appearance(dark: Bool) async {
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        NSApp.appearance = window.appearance
        _ = await js("await new Promise(r => setTimeout(r, 250)); return true;")
    }

    func width(_ value: Double) async {
        window.setContentSize(NSSize(width: value, height: 760))
        container.frame = NSRect(x: 0, y: 0, width: value, height: 760)
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
    }

    /// One case of the gate's image list: each width, light (Latte) and dark (Frappé).
    func images(_ name: String, widths: [Double] = [820, 420], to directory: URL?) async -> [String] {
        guard directory != nil else { return [] }
        var written: [String] = []
        for value in widths {
            await width(value)
            for dark in [false, true] {
                await appearance(dark: dark)
                written.append(await capture("project-\(name)-\(Int(value))-\(dark ? "dark" : "light")", images: directory))
            }
        }
        await appearance(dark: false)
        await width(820)
        return written
    }

    func capture(_ name: String, view: WKWebView, images: URL?) async -> String {
        await PlaceLineProbe.run(view, "capture " + name)
        guard let images else { return "" }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = view.bounds
        configuration.snapshotWidth = NSNumber(value: view.bounds.width)
        guard let image = try? await view.takeSnapshot(configuration: configuration),
              let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else { return "\(name): not captured" }
        let url = images.appendingPathComponent(name + ".png")
        do { try png.write(to: url); return url.lastPathComponent } catch { return "\(name): \(error)" }
    }

    func navigate(_ subject: ProjectSubject) async -> Bool {
        await container.showProject(subject)
    }

    static let placeState = "return (document.getElementById('place-state')?.textContent ?? '').trim();"
    static let location = "return (document.getElementById('location')?.textContent ?? '').trim();"
    static let viewName = "return document.getElementById('app')?.dataset.view ?? '';"
    static let changeRows = "return document.querySelectorAll('#changes-list .tree-row[data-kind=\"file\"]').length;"

    // MARK: - The person's journey

    /// The journey through the real page with real key and mouse events. Comparisons that an
    /// agent or the menu names arrive as navigations, as they do in use.
    func pageJourney(images: URL?) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        state.setPresentation(darkTheme: "frappe")
        window.makeFirstResponder(page.webView)

        // Explorer > Files: filter in any order, open with Enter, numbered and highlighted source.
        _ = await click("#explorer-tabs .exp-tab[data-section=\"files\"]")
        let listed = await wait(seconds: 5) { await number("return document.querySelectorAll('#tree .tree-row').length;") > 0 }
        _ = await click("#tree-filter")
        await type("src ctrl")
        let matches = await text("return [...document.querySelectorAll('#tree .tree-row .name')].map(n => n.textContent).join(',');")
        await key(36, "\r")
        let opened = await wait(seconds: 5) { await number("return document.querySelectorAll('#files-lines .ln').length;") == 84 }
        let coloured = await number("return document.querySelectorAll('#files-lines [class*=\"syn-\"]').length;")
        let numbers = await text("return [...document.querySelectorAll('#files-lines .ln .no')].slice(0, 3).map(n => n.dataset.v).join(',');")
        let readOnly = await text(Self.placeState)
        let where_ = await text(Self.location)
        let sourceImages = await self.images("files-source", to: images)
        await PlaceLineProbe.run(page.webView, "step files-filter-open-numbered-highlighted")
        checks.append(.init(name: "files-filter-open-numbered-highlighted",
            pass: listed && matches.contains("controller.ts") && opened && coloured > 20 && numbers == "1,2,3" && readOnly == "Read-only"
                && where_.contains("controller.ts"),
            detail: "matches [\(matches)]; lines \(opened); coloured spans \(coloured); numbers \(numbers); state \(readOnly); place \(where_); images \(sourceImages)"))

        // Keyboard: Escape in the filter clears it, Down and Up move the active row.
        _ = await click("#tree-filter")
        await key(53, "\u{1b}")
        _ = await js("document.getElementById('tree').focus(); return true;")
        let before = await text("return document.getElementById('tree').getAttribute('aria-activedescendant') ?? '';")
        await key(125, Self.down)
        let after = await text("return document.getElementById('tree').getAttribute('aria-activedescendant') ?? '';")
        await key(126, Self.up)
        let back = await text("return document.getElementById('tree').getAttribute('aria-activedescendant') ?? '';")
        let filterEmpty = await text("return document.getElementById('tree-filter').value;").isEmpty
        await PlaceLineProbe.run(page.webView, "step tree-keyboard-moves")
        checks.append(.init(name: "tree-keyboard-moves",
            pass: filterEmpty && !before.isEmpty && before != after && back == before,
            detail: "filter cleared \(filterEmpty); active \(before) → \(after) → \(back)"))

        // Ignored entries are listed and dimmed; a click on a large ignored folder lists its entries.
        let ignoredNames = await text("return [...document.querySelectorAll('#tree .tree-row[data-ignored] .name')].map(n => n.textContent).join(',');")
        let dim = await text("const n = document.querySelector('#tree .tree-row[data-ignored] .name'); return n ? getComputedStyle(n).opacity : '';")
        let vendorClicked = await click("#tree .tree-row[data-ignored][data-kind=\"dir\"]", text: "vendor")
        let vendorListed = await wait(seconds: 5) {
            await number("return [...document.querySelectorAll('#tree .tree-row[data-ignored][data-kind=\"file\"] .name')].filter(n => n.textContent === 'dep0.js').length;") == 1
        }
        let vendorOpen = await text("const r = [...document.querySelectorAll('#tree .tree-row[data-kind=\"dir\"]')].find(r => r.querySelector('.name')?.textContent === 'vendor'); return r?.getAttribute('aria-expanded') ?? '';")
        let ignoredImages = await self.images("files-ignored", to: images)
        _ = await click("#tree .tree-row[data-ignored][data-kind=\"dir\"]", text: "vendor")
        checks.append(.init(name: "files-lists-ignored-entries-and-opens-a-large-ignored-folder",
            pass: ignoredNames.contains("debug.log") && ignoredNames.contains("vendor") && dim == "0.6" && vendorClicked && vendorListed && vendorOpen == "true",
            detail: "ignored rows [\(ignoredNames)]; opacity \(dim); clicked \(vendorClicked); entries listed \(vendorListed); expanded \(vendorOpen); images \(ignoredImages)"))

        // A Markdown file in Explorer > Files opens in a document tab, switches back, and closes.
        let removedControls = await js("""
        return !document.getElementById('b-files') && !document.getElementById('b-changes')
            && !document.getElementById('b-open-reader') && !document.getElementById('b-back');
        """) as? Bool == true
        let removedRequest = (await request("projectOpenFile", ["path": "docs/guide.md"]))["ok"] as? Bool != true
        _ = await click("#tree-filter")
        await type("guide.md")
        let guideMatched = await wait(seconds: 3) {
            await text("return [...document.querySelectorAll('#tree .tree-row .name')].map(n => n.textContent).join(',');").contains("guide.md")
        }
        await key(36, "\r")
        let guide = DocumentReference.file(path: fixture.root + "/docs/guide.md")
        let reader = await wait(seconds: 8) {
            !container.showingProject && container.document.model.snapshot?.reference == guide && container.document.model.page.documentReady
        }
        _ = try? await container.document.model.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); await new Promise(r => setTimeout(r, 400)); " + CheckRunner.settleFrame)
        let docTabState = try? await container.document.model.page.callJavaScript("""
        return {
            hasBack: !!document.getElementById('b-back'),
            tabs: document.querySelectorAll('#tabs .tab').length,
            activeKind: document.querySelector('#tabs .tab[aria-selected="true"]')?.dataset.kind ?? '',
        };
        """) as? [String: Any]
        let noBack = (docTabState?["hasBack"] as? Bool) == false
        let tabCount = (docTabState?["tabs"] as? NSNumber)?.intValue ?? 0
        let activeKind = docTabState?["activeKind"] as? String ?? ""
        let readerImage = await capture("project-files-markdown-reader-820-light", view: container.document.model.page.webView, images: images)
        let switchedToCode = await click("#tabs .tab[data-kind=\"code\"]", document: true)
        let onCode = await wait(seconds: 3) {
            guard container.showingProject else { return false }
            return (await text(Self.location)).contains("controller.ts")
        }
        let switchedToDoc = await click("#tabs .tab[data-kind=\"file\"]")
        let onDoc = await wait(seconds: 3) { !container.showingProject && container.document.model.snapshot?.reference == guide }
        let closedDoc = await click("#tabs .tab[data-kind=\"file\"] .tab-close", document: true)
        let returned = await wait(seconds: 3) { container.showingProject && container.session.tabs.count == 1 }
        let stillThere = await text(Self.location)
        _ = await click("#tree-filter")
        await key(53, "\u{1b}")
        await PlaceLineProbe.run(page.webView, "step markdown-opens-in-tab-switch-and-close")
        checks.append(.init(name: "markdown-opens-in-tab-switch-and-close",
            pass: removedControls && removedRequest && guideMatched && reader && noBack && tabCount == 2 && activeKind == "file"
                && switchedToCode && onCode && switchedToDoc && onDoc && closedDoc && returned && stillThere.contains("controller.ts"),
            detail: "removed old controls/request \(removedControls)/\(removedRequest); guide matched \(guideMatched), opened \(reader), no #b-back \(noBack), tabs \(tabCount) kind \(activeKind); switch to code \(switchedToCode)→\(onCode); back to doc \(switchedToDoc)→\(onDoc); closed \(closedDoc)→\(returned) at \(stillThere); image \(readerImage)"))

        // Explorer > Changes, Uncommitted: modified, untracked, deleted and an exact rename.
        _ = await click("#explorer-tabs .exp-tab[data-section=\"changes\"]")
        let four = await wait(seconds: 5) { await number(Self.changeRows) == 4 }
        let statuses = await text("return [...document.querySelectorAll('#changes-list .tree-row[data-kind=\"file\"] .tile')].map(t => t.dataset.status).sort().join('');")
        await panelSettled()
        _ = await click("#changes-list .tree-row[data-kind=\"file\"]", text: "controller.ts")
        let diffShown = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl[data-kind=\"added\"]').length;") == 2 }
        let uncommittedState = await text(Self.placeState)
        let uncommittedImages = await self.images("changes-uncommitted", to: images)
        await PlaceLineProbe.run(page.webView, "step changes-uncommitted-lists-every-kind")
        checks.append(.init(name: "changes-uncommitted-lists-every-kind",
            pass: four && statuses == "ADMR" && diffShown && uncommittedState == "Uncommitted",
            detail: "rows \(four); statuses \(statuses); diff \(diffShown); state \(uncommittedState); images \(uncommittedImages)"))

        // Hunk navigation with Option-Down.
        _ = await js("document.getElementById('changes-scroll').scrollTop = 0; document.getElementById('changes-scroll').focus(); return true;")
        let scrollStart = await number("return Math.round(document.getElementById('changes-scroll').scrollTop);")
        await key(125, Self.down, flags: [.option])
        await key(125, Self.down, flags: [.option])
        let scrollAfter = await number("return Math.round(document.getElementById('changes-scroll').scrollTop);")
        await key(126, Self.up, flags: [.option])
        let scrollBack = await number("return Math.round(document.getElementById('changes-scroll').scrollTop);")
        await PlaceLineProbe.run(page.webView, "step hunk-navigation")
        checks.append(.init(name: "hunk-navigation",
            pass: scrollAfter > scrollStart && scrollBack < scrollAfter,
            detail: "scroll \(scrollStart) → \(scrollAfter) → \(scrollBack)"))

        // Open in Files and back with Show changes.
        await key(31, "o", flags: [.command, .option])
        let inFiles = await wait(seconds: 5) { await text(Self.viewName) == "files" }
        let filesPlace = await text(Self.location)
        let showChanges = await click("#files-head .text-b", text: "Show changes")
        let inChanges = await wait(seconds: 5) { await text(Self.viewName) == "changes" }
        await PlaceLineProbe.run(page.webView, "step open-in-files-and-show-changes")
        checks.append(.init(name: "open-in-files-and-show-changes",
            pass: inFiles && filesPlace.contains("controller.ts") && showChanges && inChanges,
            detail: "files \(inFiles) at \(filesPlace); Show changes \(showChanges); changes \(inChanges)"))

        // A commit against its parent, and the branch against its base.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .commit("HEAD")))
        let commitShown = await wait(seconds: 5) {
            let state = await text(Self.placeState), rows = await number(Self.changeRows)
            return state.hasSuffix("against parent") && rows == 2
        }
        let commitState = await text(Self.placeState)
        let commitImages = await self.images("changes-commit", to: images)
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .branch("main", "feature")))
        let branchShown = await wait(seconds: 5) {
            let state = await text(Self.placeState), rows = await number(Self.changeRows)
            return state.hasPrefix("Branch feature against") && rows == 2
        }
        let branchState = await text(Self.placeState)
        await PlaceLineProbe.run(page.webView, "step commit-and-branch-comparisons")
        checks.append(.init(name: "commit-and-branch-comparisons",
            pass: commitShown && branchShown, detail: "commit \(commitState); branch \(branchState); images \(commitImages)"))

        // The picker: Recent commits, then the first commit's row.
        let root = (try? GitListing.log(GitRunner(home: fixture.root).run(root: fixture.root, .log(count: 2, revision: nil))))?.last
        _ = await click("#compare-pick")
        let menuOpen = await wait(seconds: 3) { await number("return document.getElementById('comparemenu')?.matches(':popover-open') ? 1 : 0;") == 1 }
        _ = await click("#comparemenu .item", text: "Recent commits")
        let commits = await wait(seconds: 5) { await number("return document.querySelectorAll('#comparemenu .item.commit').length;") == 2 }
        let picked = await click("#comparemenu .item.commit", text: root?.subject ?? "Initial layout")
        let rootFiles = ["README.md", "docs/guide.md", "notes/rename-me.txt", "old.txt", "src/core/controller.ts", "src/core/store.ts"]
        let filesShown = await wait(seconds: 5) { await number(Self.changeRows) == rootFiles.count }
        let pickedState = await text(Self.placeState)
        let pickedLabel = await text("return (document.querySelector('#compare-pick .lbl')?.textContent ?? '').trim();")
        let pickedFiles = await text("return [...document.querySelectorAll('#changes-list .tree-row[data-kind=\"file\"] .name')].map(r => r.textContent).join('|');")
        let short = root.map { String($0.id.prefix(7)) } ?? "?"
        await PlaceLineProbe.run(page.webView, "step picker-chooses-a-recent-commit")
        checks.append(.init(name: "picker-chooses-a-recent-commit",
            pass: menuOpen && commits && picked && filesShown && pickedState == "\(short) against parent"
                && pickedLabel == "\(short) \(root?.subject ?? "Initial layout")"
                && rootFiles.allSatisfy { pickedFiles.contains(($0 as NSString).lastPathComponent) },
            detail: "menu \(menuOpen); commits listed \(commits); picked \(picked); state \"\(pickedState)\"; picker \"\(pickedLabel)\"; files \(filesShown): \(pickedFiles)"))

        // An outside edit shows the refresh notice; the content stays until Refresh.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: "src/core/controller.ts", compare: .uncommitted))
        _ = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl[data-kind=\"added\"]').length;") == 2 }
        // The notice takes its own row above the scroller; inside it, the same line stays first at
        // the same scroll offset.
        let firstRow = "const v = document.getElementById('changes-scroll'), s = v.getBoundingClientRect(); const r = [...document.querySelectorAll('#changes-lines .dl')].find(e => e.getBoundingClientRect().bottom > s.top + 1); return r ? [v.scrollTop, r.textContent] : [];"
        let shownBefore = await js(firstRow) as? [Any] ?? []
        var edited = ProjectFixture.controller.components(separatedBy: "\n")
        edited[9] = "  step7(value: number): number { return value * 7; }"
        edited[60] = "  step58(value: number): number { return value - 58; }"
        edited[30] = "  step28(value: number): number { return value / 28; }"
        try? ProjectFixture.write(fixture.root, "src/core/controller.ts", edited.joined(separator: "\n"))
        _ = await js("window.dispatchEvent(new Event('focus')); return true;")
        let notice = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-notices .notice').length;") > 0 }
        let shownAfter = await js(firstRow) as? [Any] ?? []
        let addedBeforeRefresh = await number("return document.querySelectorAll('#changes-lines .dl[data-kind=\"added\"]').length;")
        let refreshImages = await self.images("refresh-notice", to: images)
        let refreshed = await click("#changes-notices .notice button", text: "Refresh")
        let updated = await wait(seconds: 5) {
            let added = await number("return document.querySelectorAll('#changes-lines .dl[data-kind=\"added\"]').length;")
            let notices = await number("return document.querySelectorAll('#changes-notices .notice').length;")
            return added == 3 && notices == 0
        }
        let stable = (shownBefore.last as? String) == (shownAfter.last as? String)
            && abs(((shownBefore.first as? NSNumber)?.doubleValue ?? -1) - ((shownAfter.first as? NSNumber)?.doubleValue ?? -2)) < 1
        await PlaceLineProbe.run(page.webView, "step refresh-notice-keeps-content-until-refresh")
        checks.append(.init(name: "refresh-notice-keeps-content-until-refresh",
            pass: notice && stable && addedBeforeRefresh == 2 && refreshed && updated,
            detail: "notice \(notice); first row kept \(stable) (\(shownBefore) → \(shownAfter)); added rows before refresh \(addedBeforeRefresh); refreshed \(refreshed) → \(updated); images \(refreshImages)"))

        let tree = await changesTree(images: images)
        checks += tree.checks

        // Narrow: Explorer is a drawer, opened by the Explorer toggle and closed by Escape.
        await width(420)
        let drawerOpened = await click("#b-explorer")
        let open = await text("return document.getElementById('app').dataset.drawer ?? '';") == "open"
        var drawerImages: [String] = []
        if images != nil {
            for dark in [false, true] {
                await appearance(dark: dark)
                drawerImages.append(await capture("project-drawer-420-\(dark ? "dark" : "light")", images: images))
            }
            await appearance(dark: false)
        }
        await key(53, "\u{1b}")
        let closed = await text("return document.getElementById('app').dataset.drawer ?? '';").isEmpty
        await width(820)
        await PlaceLineProbe.run(page.webView, "step narrow-drawer")
        checks.append(.init(name: "narrow-drawer",
            pass: drawerOpened && open && closed, detail: "opened \(open); Escape closed \(closed); images \(drawerImages)"))

        let onEntry = await drawerOnEntry(images: images)
        checks.append(onEntry.check)
        drawerImages += onEntry.images

        let sticky = await stickyColumns(images: images)
        checks += sticky.checks

        var written: [String] = sourceImages
        written += uncommittedImages
        written += commitImages
        written += refreshImages
        written += drawerImages
        written.append(readerImage)
        written += tree.images
        written += sticky.images
        await PlaceLineProbe.run(page.webView, "step images-written")
        checks.append(.init(name: "images-written", pass: images == nil || written.allSatisfy { $0.hasSuffix(".png") },
            detail: images == nil ? "no image directory" : written.joined(separator: ", ")))
        return checks
    }

    // MARK: - The changed-file tree

    /// The rows of the Changes tree in order: kind, level, name and status, as `f3:index.tsA`.
    static let treeRows = """
    return [...document.querySelectorAll('#changes-list .tree-row')].map(r => r.dataset.kind[0] + r.getAttribute('aria-level') + ':'
        + (r.querySelector('.name')?.textContent ?? '') + (r.querySelector('.tile[data-status]')?.dataset.status ?? '')).join('|');
    """

    /// The names in the Changes tree that do not show whole on screen, or "none" with the most
    /// lines a name takes. A name is whole when its box clips nothing, no ellipsis can apply, each
    /// of its line boxes lies inside its row and the panel, and no row overlaps the next.
    static let cutNames = """
    const list = document.getElementById('changes-list'), panel = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('.tree-row')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    if (!rows.length) return 'no rows';
    const bad = []; let most = 1, most_name = '';
    rows.forEach((row, at) => {
        const n = row.querySelector('.name'), box = row.getBoundingClientRect(), style = getComputedStyle(n);
        const next = rows[at + 1]?.getBoundingClientRect();
        if (next && next.top < box.bottom - 0.5) bad.push(`${n.textContent} overlaps the next row`);
        if (n.scrollWidth > n.clientWidth + 0.5 || n.scrollHeight > n.clientHeight + 0.5) bad.push(`${n.textContent} clipped`);
        if (style.textOverflow === 'ellipsis' && style.overflowX !== 'visible') bad.push(`${n.textContent} can elide`);
        const range = document.createRange(); range.selectNodeContents(n);
        const lines = [...range.getClientRects()].filter(r => r.width > 0);
        const outside = lines.some(r => r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5
            || r.left < panel.left - 0.5 || r.right > panel.right + 0.5);
        if (outside) bad.push(`${n.textContent} outside its row`);
        const count = new Set(lines.map(r => Math.round(r.top))).size;
        if (count > most) { most = count; most_name = n.textContent; }
    });
    return bad.length ? bad.join(', ') : `none (most lines ${most}${most_name ? ', ' + most_name : ''})`;
    """

    static let wrappedPath = "src/a/b/c/d/e/a-really-long-component-file-name-for-the-tree.spec.ts"

    /// "ok" with counts when every painted row of the Changes tree holds its content: no name box
    /// overflows, no cell leaves its row or the panel, no row overlaps the next, each group of
    /// counts and Reviewed mark sits on the name's first line or under the whole name, and all the
    /// groups end at one right edge; else the problems.
    static let rowGeometry = """
    const list = document.getElementById('changes-list'), panel = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('.tree-row')].sort((a, b) => Number(a.dataset.row) - Number(b.dataset.row));
    const bad = [], rights = new Set(); let below = 0;
    rows.forEach((row, at) => {
        const box = row.getBoundingClientRect(), n = row.querySelector('.name'), label = n.textContent.slice(0, 30);
        const next = rows[at + 1];
        if (next && Number(next.dataset.row) === Number(row.dataset.row) + 1 && next.getBoundingClientRect().top < box.bottom - 0.5) bad.push(`${label} overlaps the next row`);
        if (n.scrollWidth > n.clientWidth + 0.5) bad.push(`${label} overflows its box`);
        for (const cell of row.querySelectorAll(':scope > *, .cells > *')) {
            const c = cell.getBoundingClientRect(); if (!c.width) continue;
            if (c.left < box.left - 0.5 || c.right > box.right + 0.5 || c.top < box.top - 0.5 || c.bottom > box.bottom + 0.5 || c.right > panel.right + 0.5)
                bad.push(`${label}: ${cell.className} leaves the row`);
        }
        const group = row.querySelector('.cells'); if (!group) return;
        const g = group.getBoundingClientRect(), name = n.getBoundingClientRect();
        rights.add(g.right.toFixed(1));
        if (Math.abs(g.top - name.top) > 0.5) { if (g.top < name.bottom - 0.5) bad.push(`${label}: the counts overlap the name`); else below++; }
    });
    if (rights.size > 1) bad.push(`group right edges ${[...rights].join(',')}`);
    return bad.length ? bad.slice(0, 8).join(', ') : `ok (${rows.length} rows, ${below} with the counts under the name)`;
    """

    /// "whole on N lines" when the diff head shows the path entire: no box in the title clips or
    /// can elide, each line of the path lies inside the head, the tile sits on the path's first
    /// line, and the counts, Reviewed and Open in Files sit below the title; else what fails.
    static let wholeHead = """
    const head = document.getElementById('changes-head'), title = head?.querySelector('.diff-title'), path = title?.querySelector('.path');
    if (!head || head.hidden || !path) return 'no head';
    const box = head.getBoundingClientRect(), notes = [];
    for (const e of title.querySelectorAll('*')) {
        const s = getComputedStyle(e);
        if (e.scrollWidth > e.clientWidth + 0.5 && s.overflowX !== 'visible') notes.push(`${e.className} clipped`);
        if (s.textOverflow === 'ellipsis' && s.overflowX !== 'visible') notes.push(`${e.className} can elide`);
    }
    const range = document.createRange(); range.selectNodeContents(path);
    const lines = [...range.getClientRects()].filter(r => r.width > 0);
    if (lines.some(r => r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5))
        notes.push('path outside the head');
    if (path.textContent !== head.querySelector('.diff-title').title) notes.push('path text differs');
    const tops = [...new Set(lines.map(r => Math.round(r.top)))].sort((a, b) => a - b);
    const tile = title.querySelector('.tile').getBoundingClientRect(), middle = (tile.top + tile.bottom) / 2;
    const first = lines.filter(r => Math.round(r.top) === tops[0])[0];
    if (!first || middle < first.top - 0.5 || middle > first.bottom + 0.5) notes.push('tile not on the first line');
    const facts = head.querySelector('.diff-facts').getBoundingClientRect();
    if (facts.top < title.getBoundingClientRect().bottom - 0.5) notes.push('facts not below the title');
    return notes.length ? notes.join(', ') : `whole on ${tops.length} lines`;
    """

    /// "aligned" when, in the wrapped name's row, the tile, the counts and the Reviewed box sit on
    /// the name's first line and at the same left edges as in the row of huge.ts.
    static let firstLineCells = """
    const rows = [...document.querySelectorAll('#changes-list .tree-row')];
    const row = n => rows.find(r => r.querySelector('.name')?.textContent === n);
    const long = row('a-really-long-component-file-name-for-the-tree.spec.ts'), other = row('huge.ts');
    if (!long || !other) return 'rows missing';
    const range = document.createRange(); range.selectNodeContents(long.querySelector('.name'));
    const first = [...range.getClientRects()].filter(r => r.width > 0).sort((a, b) => a.top - b.top)[0];
    const notes = [];
    for (const sel of ['.tile', '.add', '.del', '.rv-cell']) {
        const a = long.querySelector(sel).getBoundingClientRect(), b = other.querySelector(sel).getBoundingClientRect();
        const middle = (a.top + a.bottom) / 2;
        if (middle < first.top - 0.5 || middle > first.bottom + 0.5) notes.push(`${sel} not on the first line`);
        if (sel !== '.tile' && Math.abs(a.right - b.right) > 0.5) notes.push(`${sel} ${a.right.toFixed(1)} vs ${b.right.toFixed(1)}`);
    }
    return notes.length ? notes.join(', ') : 'aligned';
    """

    /// The facts of the first Changes tree row with this name.
    func treeRow(_ name: String) async -> [String: String] {
        let script = """
        const r = [...document.querySelectorAll('#changes-list .tree-row')].find(r => r.querySelector('.name')?.textContent === name);
        if (!r) return {};
        return { expanded: r.getAttribute('aria-expanded') ?? '', selected: r.getAttribute('aria-selected') ?? '',
                 add: r.querySelector('.add')?.textContent ?? '', del: r.querySelector('.del')?.textContent ?? '',
                 frac: r.querySelector('.frac')?.textContent ?? '', reviewed: r.querySelector('.rv')?.checked ? 'yes' : '',
                 title: r.title };
        """
        let facts = await js(script, ["name": name]) as? [String: Any] ?? [:]
        return facts.mapValues { "\($0)" }
    }

    /// Waits until the Changes panel has not repainted its rows for 300 ms, at most 3 s. A repaint
    /// between the press and the release of a click replaces the row under the pointer.
    func panelSettled() async {
        _ = await js("""
        const space = document.querySelector('#changes-list .vlist-space'); if (!space) return false;
        return await new Promise(done => {
            let timer = 0; const finish = () => { observer.disconnect(); clearTimeout(timer); done(true); };
            const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(finish, 300); });
            observer.observe(space, { childList: true, subtree: true, attributes: true });
            timer = setTimeout(finish, 300); setTimeout(finish, 3000);
        });
        """)
    }

    /// Clicks the first Changes tree row with this name, or the element inside it that `part` selects.
    @discardableResult
    func clickRow(_ name: String, _ part: String = "") async -> Bool {
        await panelSettled()
        let script = """
        const r = [...document.querySelectorAll('#changes-list .tree-row')].find(r => r.querySelector('.name')?.textContent === name);
        const e = r && part ? r.querySelector(part) : r; if (!e) return [];
        e.scrollIntoView({ block: 'nearest' });
        const b = e.getBoundingClientRect(); return [b.left + Math.min(b.width / 2, 60), b.top + b.height / 2];
        """
        let point = await js(script, ["name": name, "part": part]) as? [Double] ?? []
        guard point.count == 2 else { return false }
        await clickPoint(x: point[0], y: point[1])
        return true
    }

    /// The tree at 820 and 1175 px, and in the drawer at 420 px, light and dark.
    func treeImages(_ name: String, to directory: URL?) async -> [String] {
        guard directory != nil else { return [] }
        var written: [String] = []
        for value in [820.0, 1175.0] {
            await width(value)
            for dark in [false, true] {
                await appearance(dark: dark)
                written.append(await capture("project-tree-\(name)-\(Int(value))-\(dark ? "dark" : "light")", images: directory))
            }
        }
        await width(420)
        _ = await click("#b-explorer")
        for dark in [false, true] {
            await appearance(dark: dark)
            written.append(await capture("project-tree-\(name)-drawer-420-\(dark ? "dark" : "light")", images: directory))
        }
        await key(53, "\u{1b}")
        await appearance(dark: false)
        await width(820)
        return written
    }

    /// Drags the panel's grip to a distance from the window's left edge, with real mouse events.
    func dragGrip(to x: Double) async {
        let centre = await js("const r = document.getElementById('grip').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];") as? [Double] ?? []
        guard centre.count == 2 else { return }
        let view = page.webView
        let steps: [(NSEvent.EventType, Double)] = [(.leftMouseDown, centre[0]), (.leftMouseDragged, (centre[0] + x) / 2), (.leftMouseDragged, x), (.leftMouseUp, x)]
        for (type, px) in steps {
            let point = view.convert(NSPoint(x: px, y: view.isFlipped ? centre[1] : view.bounds.height - centre[1]), to: nil)
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else { continue }
            NSApp.sendEvent(event)
            _ = await js("await new Promise(r => setTimeout(r, 60)); return true;")
        }
        _ = await js("await new Promise(r => setTimeout(r, 200)); return true;")
    }

    /// Command-R, the page's Refresh.
    func refreshKey() async { await key(15, "r", flags: [.command]) }

    /// Changes as a folder tree: its structure for nested folders, a chain of single folders, a
    /// rename, a deletion and untracked files, two files of one name; closing and opening folders
    /// by click and by Left and Right; a closed folder's sums and reviewed fraction; the filter;
    /// the next file through a closed folder; and the closed folders kept across Refresh.
    func changesTree(images: URL?) async -> (checks: [Verification.Check], images: [String]) {
        var checks: [Verification.Check] = []
        var written: [String] = []
        // A 24-character name four folders deep (src, core, render, view) is a typical deep row.
        let added = ["lib/parse/deep/index.ts": "export const index = 1;\n", "lib/parse/deep/reader.ts": "export const read = () => 1;\n",
                     "src/core/index.ts": "export * from \"./controller\";\n",
                     "src/core/render/view/column-width-planners.ts": "export const plan = [];\n",
                     "src/core/render/table-layout.ts": "export const layout = {};\n"]
        for (path, text) in added { try? ProjectFixture.write(fixture.root, path, text) }
        defer {
            for path in ["lib", "src/core/index.ts", "src/core/later.ts", "src/core/render"] {
                try? FileManager.default.removeItem(atPath: fixture.root + "/" + path)
            }
        }
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: "src/core/controller.ts", compare: .uncommitted))
        _ = await js("document.getElementById('changes-list').focus(); return true;")
        await refreshKey()

        let nested = "d1:lib/parse/deep|f2:index.tsA|f2:reader.tsA|d1:notes|f2:renamed.txtR|d1:src|d2:core|d3:render|d4:view"
            + "|f5:column-width-planners.tsA|f4:table-layout.tsA|f3:controller.tsM|f3:index.tsA|f2:new.tsA|f1:old.txtD"
        let structured = await wait(seconds: 5) { await text(Self.treeRows) == nested }
        let shownRows = await text(Self.treeRows)
        let role = await text("return document.getElementById('changes-list').getAttribute('role') ?? '';")
        let selectedKept = (await treeRow("controller.ts"))["selected"] == "true"
        // Each row's hover help holds its root-relative path, and a rename its old path.
        let titles = [await treeRow("column-width-planners.ts")["title"] ?? "", await treeRow("lib/parse/deep")["title"] ?? "",
                      await treeRow("renamed.txt")["title"] ?? ""]
        let titled = titles == ["src/core/render/view/column-width-planners.ts", "lib/parse/deep",
                                "notes/renamed.txt\nRenamed from notes/rename-me.txt"]
        // Every file name shows whole at the default panel width, and in the narrow drawer.
        await panelSettled()
        let cutWide = await text(Self.cutNames)
        await width(420)
        _ = await click("#b-explorer")
        await panelSettled()
        let cutDrawer = await text(Self.cutNames)
        await key(53, "\u{1b}")
        await width(820)
        let fileRows = await number(Self.changeRows)
        written += await treeImages("nested", to: images)
        checks.append(.init(name: "changes-tree-structure",
            pass: structured && role == "tree" && selectedKept && titled && fileRows == 9 && cutWide.hasPrefix("none") && cutDrawer.hasPrefix("none"),
            detail: "rows \(shownRows); role \(role); controller.ts still selected after Refresh \(selectedKept); hover help \(titles); names not whole at 820 px: \(cutWide); in the 420 px drawer: \(cutDrawer)"))

        // The sums of a closed folder: the counts of its files and how many are reviewed.
        let listed = (await request("projectCompare", ["compare": ["kind": "uncommitted"]]))["files"] as? [[String: Any]] ?? []
        let under = listed.filter { ($0["path"] as? String ?? "").hasPrefix("src/") }
        let plus = under.reduce(0) { $0 + ($1["added"] as? Int ?? 0) }, minus = under.reduce(0) { $0 + ($1["removed"] as? Int ?? 0) }
        // A modified file and an added one, whose old side has no digest.
        await clickRow("controller.ts", ".rv")
        await clickRow("new.ts", ".rv")
        let marked = await wait(seconds: 5) {
            let modified = await treeRow("controller.ts")["reviewed"], added = await treeRow("new.ts")["reviewed"]
            return modified == "yes" && added == "yes"
        }
        await clickRow("src")
        let closed = await wait(seconds: 3) { await treeRow("src")["expanded"] == "false" }
        let folder = await treeRow("src")
        let wantAdd = plus > 0 ? "+\(plus)" : "", wantDel = minus > 0 ? "\u{2212}\(minus)" : ""
        let hidden = await number(Self.changeRows) == 4
        written += await treeImages("collapsed", to: images)
        checks.append(.init(name: "changes-tree-folder-sums-and-reviewed",
            pass: marked && closed && hidden && folder["add"] == wantAdd && folder["del"] == wantDel && folder["frac"] == "2/\(under.count)" && under.count == 5,
            detail: "marked controller.ts and new.ts \(marked); src closed \(closed), file rows hidden \(hidden); src shows \(folder["add"] ?? "") \(folder["del"] ?? "") \(folder["frac"] ?? ""), wanted \(wantAdd) \(wantDel) 2/\(under.count)"))

        // Right opens the active folder and Left closes it; a click opens and closes it.
        await clickRow("src")
        let clickOpened = await treeRow("src")["expanded"] == "true"
        await clickRow("src")
        let clickClosed = await treeRow("src")["expanded"] == "false"
        await key(124, Self.right)
        let rightOpened = await treeRow("src")["expanded"] == "true"
        let openRows = await number("return document.querySelectorAll('#changes-list .tree-row').length;")
        await key(123, Self.left)
        let leftClosed = await treeRow("src")["expanded"] == "false"
        let foldedRows = await number("return document.querySelectorAll('#changes-list .tree-row').length;")
        checks.append(.init(name: "changes-tree-collapse-by-click-and-keys",
            pass: closed && clickOpened && clickClosed && rightOpened && leftClosed && openRows == 15 && foldedRows == 7,
            detail: "click closes \(closed), opens \(clickOpened), closes \(clickClosed); Right opens \(rightOpened) (\(openRows) rows); Left closes \(leftClosed) (\(foldedRows) rows)"))

        // The next file in the tree's order is inside the closed folder: it opens.
        await clickRow("renamed.txt")
        let onRename = await wait(seconds: 5) { await text(Self.location).hasSuffix("renamed.txt") }
        await key(125, Self.down, flags: [.option, .command])
        let nextShown = await wait(seconds: 5) {
            let place = await text(Self.location), row = await treeRow("column-width-planners.ts")
            return place.hasSuffix("column-width-planners.ts") && row["selected"] == "true"
        }
        let reopened = await treeRow("src")["expanded"] == "true"
        await key(126, Self.up, flags: [.option, .command])
        let previousShown = await wait(seconds: 5) { await treeRow("renamed.txt")["selected"] == "true" }
        checks.append(.init(name: "changes-tree-next-file-opens-a-closed-folder",
            pass: onRename && nextShown && reopened && previousShown,
            detail: "renamed.txt shown \(onRename); Option-Command-Down shows column-width-planners.ts \(nextShown) and opens src \(reopened); Option-Command-Up back \(previousShown)"))

        // The filter shows its matches with their folders open; clearing it restores the closed ones.
        await clickRow("src")
        let filterClosed = await treeRow("src")["expanded"] == "false"
        let columnWidths = "const s = document.getElementById('changes-list').style; return ['--add-w', '--del-w'].map(n => s.getPropertyValue(n)).join(' ');"
        let widthsBefore = await text(columnWidths)
        _ = await click("#changes-filter")
        await type("index")
        let filtered = await text(Self.treeRows)
        // The columns fit the rows in view: the matches have no removed lines.
        let widthsFiltered = await text(columnWidths)
        written += await treeImages("filter", to: images)
        _ = await click("#changes-filter")
        await key(53, "\u{1b}")
        let cleared = await text(Self.treeRows)
        let restored = "d1:lib/parse/deep|f2:index.tsA|f2:reader.tsA|d1:notes|f2:renamed.txtR|d1:src|f1:old.txtD"
        checks.append(.init(name: "changes-tree-filter-opens-matches-and-clearing-restores",
            pass: filterClosed && filtered == "d1:lib/parse/deep|f2:index.tsA|d1:src|d2:core|f3:index.tsA" && cleared == restored
                && widthsBefore == "2ch 2ch" && widthsFiltered == "2ch 0ch",
            detail: "src closed first \(filterClosed); filtered \(filtered); cleared \(cleared); count columns \(widthsBefore) → filtered \(widthsFiltered)"))

        // Refresh keeps the closed folders, the one that holds the shown file too; a file that
        // appears opens the folders above it.
        await clickRow("lib/parse/deep")
        await clickRow("notes")
        try? ProjectFixture.write(fixture.root, "src/core/later.ts", "export const later = true;\n")
        _ = await js("document.getElementById('changes-list').focus(); return true;")
        await refreshKey()
        let kept = "d1:lib/parse/deep|d1:notes|d1:src|d2:core|d3:render|d4:view|f5:column-width-planners.tsA"
            + "|f4:table-layout.tsA|f3:controller.tsM|f3:index.tsA|f3:later.tsA|f2:new.tsA|f1:old.txtD"
        let refreshed = await wait(seconds: 5) { await text(Self.treeRows) == kept }
        let afterRefresh = await text(Self.treeRows)
        let stillShown = await text(Self.location).hasSuffix("renamed.txt")
        // Another comparison and back: the folders stay as they were, the first file's closed one too.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .staged))
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .uncommitted))
        let returned = await wait(seconds: 5) {
            let rows = await text(Self.treeRows), place = await text(Self.location)
            return rows == kept && place.hasSuffix("deep/index.ts")
        }
        let afterReturn = await text(Self.treeRows)
        checks.append(.init(name: "changes-tree-state-kept-across-refresh",
            pass: refreshed && stillShown && returned,
            detail: "after Refresh \(afterRefresh), renamed.txt still shown \(stillShown); after Staged and back \(afterReturn), first file shown \(returned)"))
        // A name too long for one line beside huge counts wraps onto more lines, whole, and its
        // row grows; the tile, counts and Reviewed box stay on the first line.
        let huge = (1...12_000).map { "export const line\($0) = \($0);" }.joined(separator: "\n") + "\n"
        do {
            try ProjectFixture.write(fixture.root, "src/huge.ts", huge)
            try ProjectFixture.git(fixture.root, ["add", "--", "src/huge.ts"])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add a long file"])
            try ProjectFixture.write(fixture.root, "src/huge.ts", huge.replacingOccurrences(of: " = ", with: " = -"))
            try ProjectFixture.write(fixture.root, Self.wrappedPath, "export const spec = true;\n")
            try ProjectFixture.write(fixture.root, "src/a/b/c/d/e/" + String(repeating: "x", count: 96) + ".ts", "export const x = 1;\n")
        } catch {
            checks.append(.init(name: "changes-tree-long-name-wraps-whole", pass: false, detail: "setup: \(error)"))
            return (checks, written)
        }
        await refreshKey()
        let longName = (Self.wrappedPath as NSString).lastPathComponent
        let wrappedListed = await wait(seconds: 8) {
            let wrapped = await treeRow(longName), counted = await treeRow("huge.ts")
            return wrapped["title"] == Self.wrappedPath && counted["add"] == "+12000" && counted["del"] == "\u{2212}12000"
        }
        await panelSettled()
        let wideWhole = await text(Self.cutNames)
        let firstLine = await text(Self.firstLineCells)
        written += await treeImages("wrapped", to: images)
        await width(420)
        _ = await click("#b-explorer")
        await panelSettled()
        let drawerWhole = await text(Self.cutNames)
        let drawerFirstLine = await text(Self.firstLineCells)
        await key(53, "\u{1b}")
        await width(820)
        // The diff head of the long name: the path whole on more lines, the tile on its first line,
        // the counts, Reviewed and Open in Files on a row below.
        await clickRow(longName)
        let headShown = await wait(seconds: 5) { await text(Self.location).hasSuffix(longName) }
        _ = await js("document.getElementById('changes-scroll').scrollTop = 0; return true;")
        let headWide = await text(Self.wholeHead)
        written.append(await capture("project-tree-head-820-light", images: images))
        await width(420)
        await appearance(dark: true)
        let headNarrow = await text(Self.wholeHead)
        written.append(await capture("project-tree-head-420-dark", images: images))
        await appearance(dark: false)
        await width(820)
        checks.append(.init(name: "changes-tree-long-name-wraps-whole",
            pass: wrappedListed && wideWhole.hasPrefix("none") && !wideWhole.hasPrefix("none (most lines 1") && drawerWhole.hasPrefix("none")
                && firstLine == "aligned" && drawerFirstLine == "aligned" && headShown
                && headWide.hasPrefix("whole") && !headWide.hasPrefix("whole on 1 ") && headNarrow.hasPrefix("whole"),
            detail: "listed \(wrappedListed); at 820 px \(wideWhole), first line \(firstLine); in the 420 px drawer \(drawerWhole), first line \(drawerFirstLine); diff head shown \(headShown), at 820 px \(headWide), at 420 px \(headNarrow)"))

        // The panel at its narrowest: the grip stops at 240 px, a name keeps 8 characters, and the
        // counts and Reviewed mark move under a name that leaves them no room.
        // A file twelve folders deep; each folder also holds a file, so no chain compacts.
        for level in 1...12 {
            let folder = (1...level).map { "level\($0)" }.joined(separator: "/")
            try? ProjectFixture.write(fixture.root, "deep/\(folder)/" + (level == 12 ? "the-deepest-file-of-the-tree.ts" : "f\(level).ts"), "export const level = \(level);\n")
        }
        await refreshKey()
        _ = await wait(seconds: 8) { await text("return document.querySelector('#changes-list .tree-row .name')?.textContent ?? '';") == "deep" }
        _ = await js("document.getElementById('changes-list').scrollTop = 0; return true;")
        var narrow: [String] = []
        var narrowOk = true
        for target in [160.0, 180.0, 200.0] {
            await dragGrip(to: target)
            let panelWidth = await number("return Math.round(document.getElementById('explorer').getBoundingClientRect().width);")
            await panelSettled()
            let geometry = await text(Self.rowGeometry), whole = await text(Self.cutNames)
            narrowOk = narrowOk && panelWidth == 200 && geometry.hasPrefix("ok") && whole.hasPrefix("none")
            narrow.append("grip to \(Int(target)): explorer \(panelWidth) px, \(geometry), names \(whole)")
        }
        let deepest = await text("""
        const r = [...document.querySelectorAll('#changes-list .tree-row')].find(r => r.querySelector('.name')?.textContent === 'the-deepest-file-of-the-tree.ts');
        return r ? r.getAttribute('aria-level') : 'missing';
        """)
        written.append(await capture("project-tree-narrow-200-light", images: images))
        _ = await js("document.getElementById('app').style.removeProperty('--explorer-w'); return true;")
        await panelSettled()
        checks.append(.init(name: "changes-tree-narrow-panel-keeps-names-whole",
            pass: narrowOk && deepest == "13", detail: "\(narrow.joined(separator: " || ")); the deepest file at level \(deepest)"))
        try? ProjectFixture.git(fixture.root, ["checkout", "--", "src/huge.ts"])
        for path in ["src/a", "deep"] { try? FileManager.default.removeItem(atPath: fixture.root + "/" + path) }
        await PlaceLineProbe.run(page.webView, "step changes-tree")
        return (checks, written)
    }

    // MARK: - The tree's layout over 5,000 rows

    /// The painted row at the top of the Changes tree: its index and name.
    static let topRow = """
    const list = document.getElementById('changes-list'), view = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('.tree-row')].sort((a, b) => Number(a.dataset.row) - Number(b.dataset.row));
    const top = rows.find(r => r.getBoundingClientRect().bottom > view.top + 0.5);
    return top ? [Number(top.dataset.row), top.querySelector('.name').textContent.slice(0, 24)] : [-1, ''];
    """

    func topRow() async -> (index: Int, name: String) {
        let value = await js(Self.topRow) as? [Any] ?? []
        return ((value.first as? NSNumber)?.intValue ?? -1, value.last as? String ?? "")
    }

    /// The Changes tree of 5,000 files with long names: the scroll height holds steady across a
    /// full scroll, and a change of the panel's width, the drawer or the page zoom keeps the row
    /// at the top.
    func treeLayout(_ wrapping: ProjectFixture) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        _ = await navigate(ProjectSubject(root: wrapping.root, view: .changes, compare: .uncommitted))
        let listed = await wait(seconds: 30) { await number(Self.changeRows) > 10 }
        await panelSettled()

        // The total height through a full scroll, three views at a time, from the top to the end.
        let heights = await js("""
        const list = document.getElementById('changes-list'), out = [list.scrollHeight];
        const pause = () => new Promise(r => setTimeout(r, 16));
        list.scrollTop = 0; await pause(); await pause();
        for (let step = 0; step < 2000 && list.scrollTop + list.clientHeight < list.scrollHeight - 1; step++) {
            list.scrollTop += list.clientHeight * 3; await pause(); await pause();
            out.push(list.scrollHeight);
        }
        return out;
        """) as? [NSNumber] ?? []
        let values = heights.map(\.doubleValue), low = values.min() ?? 0, high = values.max() ?? 0
        let spread = high > 0 ? (high - low) / high : 1
        checks.append(.init(name: "changes-tree-scroll-height-steady",
            pass: listed && values.count > 20 && spread < 0.1,
            detail: String(format: "%d views; height %.0f to %.0f px, a spread of %.1f%%", values.count, low, high, spread * 100)))

        // At 60% down, the grip moves the panel's edge; then the drawer and a page zoom.
        _ = await js("const l = document.getElementById('changes-list'); l.scrollTop = l.scrollHeight * 0.6; await new Promise(r => setTimeout(r, 50)); return true;")
        await panelSettled()
        let start = await topRow()
        var steps: [String] = ["at 60%: row \(start.index) \(start.name)"]
        var kept = start.index > 1000
        func note(_ label: String) async {
            await panelSettled()
            let now = await topRow()
            kept = kept && abs(now.index - start.index) <= 1
            steps.append("\(label): row \(now.index) \(now.name)")
        }
        for target in [260.0, 460.0, 200.0, 340.0] {
            await dragGrip(to: target)
            let panelWidth = await number("return Math.round(document.getElementById('explorer').getBoundingClientRect().width);")
            await note("grip to \(Int(target)) (explorer \(panelWidth) px)")
        }
        _ = await js("document.getElementById('app').style.removeProperty('--explorer-w'); return true;")
        await note("default width")
        await width(420)
        _ = await click("#b-explorer")
        await note("420 px drawer")
        await key(53, "\u{1b}")
        await width(820)
        await note("820 px again")
        page.webView.pageZoom = 1.5
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        await note("page zoom 150%")
        page.webView.pageZoom = 1
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        await note("page zoom 100%")
        checks.append(.init(name: "changes-tree-width-change-keeps-place", pass: kept, detail: steps.joined(separator: " || ")))
        await PlaceLineProbe.run(page.webView, "step changes-tree-layout")
        return checks
    }

    // MARK: - Unchanged lines in a diff

    static let contextPath = "src/context.ts"
    static let bigPath = "src/big.ts"

    /// A 200-line file with lines 60, 140 and 155 changed: gaps of 56 lines at the start, 73 between
    /// the first two changes, 8 between the last two, and 42 at the end. Line 30 holds the only
    /// "findme".
    static func contextText(changed: Set<Int>) -> String {
        (1...200).map { n in
            if n == 30 { return "export const findme = 30;" }
            return "export const value\(n) = \(changed.contains(n) ? -n : n);"
        }.joined(separator: "\n") + "\n"
    }

    /// Page helpers for the context steps: rows by their new number ("-12" for a removed line,
    /// "gap" for a gap row), a gap row by its words, and placing a row in the view.
    static let contextHelpers = """
    if (!window.__errs) {
      window.__errs = [];
      window.addEventListener('unhandledrejection', e => window.__errs.push(String(e.reason?.stack ?? e.reason)));
      window.addEventListener('error', e => window.__errs.push(String(e.error?.stack ?? e.message)));
    }
    window.__ctx = {
      rows() { return [...document.querySelectorAll('#changes-lines .dl')]; },
      id(r) { if (!r) return ''; if (r.classList.contains('gap')) return 'gap'; const n = r.querySelector('.no.new')?.dataset.v; return n || ('-' + (r.querySelector('.no.old')?.dataset.v ?? '')); },
      ids() { return this.rows().map(r => this.id(r)); },
      gaps() { return [...document.querySelectorAll('#changes-lines .dl.gap')].map(g => g.querySelector('.gap-n')?.textContent ?? ''); },
      gap(words) { return [...document.querySelectorAll('#changes-lines .dl.gap')].find(g => g.querySelector('.gap-n')?.textContent === words); },
      view() { return document.getElementById('changes-scroll'); },
      place(e, f) { const v = this.view(), vr = v.getBoundingClientRect(); v.scrollTop += e.getBoundingClientRect().top - vr.top - f * vr.height; },
      top(id) { const r = this.rows().find(r => this.id(r) === id); return r ? r.getBoundingClientRect().top : null; },
      first() { const h = document.getElementById('changes-head'), top = Math.max(this.view().getBoundingClientRect().top, h.hidden ? 0 : h.getBoundingClientRect().bottom); const r = this.rows().find(e => e.getBoundingClientRect().bottom > top + 0.5); return r ? { id: this.id(r), top: r.getBoundingClientRect().top } : {}; },
      copy() { const data = new DataTransfer(); document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })); return data.getData('text/plain'); },
      settle() { return Promise.race([new Promise(r => requestAnimationFrame(r)), new Promise(r => setTimeout(r, 60))]); },
    };
    return true;
    """

    func contextFacts() async -> [String: Any] {
        await js("const c = window.__ctx; return { ids: c.ids(), gaps: c.gaps() };") as? [String: Any] ?? [:]
    }

    /// Places a gap row, clicks one of its controls with a real click and reports what is under the
    /// pointer afterwards, where the row on the far side of the gap moved, and the ten rows that
    /// the click revealed.
    func clickGap(_ words: String, _ how: String) async -> (pass: Bool, detail: String, revealed: [String]) {
        let prepare = """
        const c = window.__ctx, g = c.gap(words); if (!g) return {};
        c.place(g, 0.4); await c.settle();
        const b = g.querySelector(`button[data-how="${how}"]`); if (!b) return {};
        const rows = c.rows(), at = rows.indexOf(g), far = how === 'above' ? rows[at - 1] : rows[at + 1];
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, far: far ? c.id(far) : '', farTop: far ? far.getBoundingClientRect().top : 0, gapTop: g.getBoundingClientRect().top, scroll: c.view().scrollTop };
        """
        let before = await js(prepare, ["words": words, "how": how]) as? [String: Any] ?? [:]
        guard let x = (before["x"] as? NSNumber)?.doubleValue, let y = (before["y"] as? NSNumber)?.doubleValue else {
            return (false, "no \(how) control on \"\(words)\"", [])
        }
        await clickPoint(x: x, y: y)
        let observe = """
        const c = window.__ctx, e = document.elementFromPoint(x, y), g = e?.closest('.dl.gap'), rows = c.rows(), at = rows.indexOf(g);
        return { how: e?.closest('button')?.dataset.how ?? '', gap: g?.querySelector('.gap-n')?.textContent ?? '', gapTop: g ? g.getBoundingClientRect().top : null,
                 farTop: far ? c.top(far) : 0, before: rows.slice(Math.max(0, at - 10), at).map(r => c.id(r)), after: rows.slice(at + 1, at + 11).map(r => c.id(r)),
                 under: c.id(e?.closest('.dl')), underTop: e?.closest('.dl')?.getBoundingClientRect().top ?? null,
                 from: rows.slice(Math.max(0, rows.indexOf(e?.closest('.dl'))), rows.indexOf(e?.closest('.dl')) + 10).map(r => c.id(r)), scroll: c.view().scrollTop };
        """
        let after = await js(observe, ["x": x, "y": y, "far": before["far"] as? String ?? ""]) as? [String: Any] ?? [:]
        let gapMoved = abs(((after["gapTop"] as? NSNumber)?.doubleValue ?? -999) - ((before["gapTop"] as? NSNumber)?.doubleValue ?? 0))
        let farMoved = abs(((after["farTop"] as? NSNumber)?.doubleValue ?? -999) - ((before["farTop"] as? NSNumber)?.doubleValue ?? 0))
        if how == "all" {
            // The run is gone: its first line takes the gap row's place, under the pointer.
            let moved = abs(((after["underTop"] as? NSNumber)?.doubleValue ?? -999) - ((before["gapTop"] as? NSNumber)?.doubleValue ?? 0))
            let shown = after["from"] as? [String] ?? []
            return (after["gap"] as? String == "" && moved < 1,
                    "all on \"\(words)\": line \(after["under"] ?? "?") under the pointer, moved \(String(format: "%.1f", moved)) px from the gap row's place; lines from there \(shown.joined(separator: ","))",
                    shown)
        }
        let revealed = (how == "below" ? after["before"] : after["after"]) as? [String] ?? []
        let underPointer = after["how"] as? String == how
        return (underPointer && gapMoved < 1 && farMoved < 1,
                "\(how) on \"\(words)\": scroll \(before["scroll"] ?? "?") → \(after["scroll"] ?? "?"), row under pointer \(after["under"] ?? "?"); pointer over \(after["how"] ?? "?") of \"\(after["gap"] ?? "")\", gap row moved \(String(format: "%.1f", gapMoved)) px, far row \(before["far"] ?? "?") moved \(String(format: "%.1f", farMoved)) px, revealed \(revealed.joined(separator: ","))",
                revealed)
    }

    /// Images of the shown state at each width, light and dark by default, with the named gap row
    /// placed in view.
    func contextImages(_ name: String, gap words: String?, to directory: URL?, widths: [Double] = [820], dark: [Bool] = [false, true]) async -> [String] {
        guard directory != nil else { return [] }
        var written: [String] = []
        for value in widths {
            await width(value)
            if let words { _ = await js("const c = window.__ctx, g = c.gap(words); if (g) c.place(g, 0.3); return true;", ["words": words]) }
            for mode in dark {
                await appearance(dark: mode)
                written.append(await capture("project-context-\(name)-\(Int(value))-\(mode ? "dark" : "light")", images: directory))
            }
        }
        await appearance(dark: false)
        await width(820)
        return written
    }

    func numbers(_ range: ClosedRange<Int>) -> [String] { range.map(String.init) }

    /// Runs a step that draws the shown diff again, such as Refresh, and waits until it is drawn:
    /// the rows drawn before are marked, and the step is done when rows show and none is marked.
    func redrawn(_ step: () async -> Void) async -> Bool {
        _ = await js("document.querySelectorAll('#changes-lines .dl').forEach(r => { r.dataset.stale = ''; }); return true;")
        await step()
        return await wait(seconds: 10) {
            await self.number("const l = document.getElementById('changes-lines'); return l.querySelector('.dl[data-stale]') ? -1 : l.querySelectorAll('.dl').length;") > 0
        }
    }

    /// Shows the uncommitted diff of `path`, by way of another comparison, and waits until it is
    /// drawn anew with `added` added rows: the rows drawn before are marked, and none of them counts.
    func openDiff(_ path: String, added: Int) async -> Bool {
        _ = await js("document.querySelectorAll('#changes-lines .dl').forEach(r => { r.dataset.stale = ''; }); return true;")
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .staged))
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: path, compare: .uncommitted))
        return await wait(seconds: 10) {
            let title = await self.text("return document.querySelector('#changes-head .diff-title .full')?.textContent ?? '';")
            let rows = await self.number("const l = document.getElementById('changes-lines'); return l.querySelector('.dl[data-stale]') ? -1 : l.querySelectorAll('.dl[data-kind=\"added\"]').length;")
            return title == path && rows == added
        }
    }

    /// Incremental context in the diff with real clicks and keys: Show 10 lines below and above,
    /// the count, a run of ten or fewer, the file's start and end, Show all and Collapse with
    /// their anchored lines, hunk steps, the state across Refresh, Find in hidden lines, and Show
    /// all at the 20,000-line limit with its timings.
    func diffContext(images: URL?) async -> (checks: [Verification.Check], images: [String], measurements: [String: Any]) {
        var checks: [Verification.Check] = []
        var written: [String] = []
        do {
            try ProjectFixture.write(fixture.root, Self.contextPath, Self.contextText(changed: []))
            try ProjectFixture.git(fixture.root, ["add", "--", Self.contextPath])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the context file"])
            try ProjectFixture.write(fixture.root, Self.contextPath, Self.contextText(changed: [60, 140, 155]))
        } catch {
            return ([.init(name: "context-setup", pass: false, detail: "\(error)")], [], [:])
        }
        await width(820)
        let shown = await openDiff(Self.contextPath, added: 3)
        _ = await js(Self.contextHelpers)
        let initial = await contextFacts()
        let gaps = initial["gaps"] as? [String] ?? []
        let controls = await text("const g = window.__ctx.gap('73 unchanged lines'); return g ? [...g.querySelectorAll('button')].map(b => (b.dataset.how) + ':' + (b.title || b.textContent)).join('|') : '';")
        written += await contextImages("gap", gap: "73 unchanged lines", to: images)
        written += await contextImages("gap", gap: "73 unchanged lines", to: images, widths: [1175], dark: [false])
        checks.append(.init(name: "context-gap-row",
            pass: shown && gaps == ["56 unchanged lines", "73 unchanged lines", "Show 8 unchanged lines", "42 unchanged lines"]
                && controls == "below:Show 10 lines below|above:Show 10 lines above|all:73 unchanged lines",
            detail: "diff \(shown); gaps \(gaps); controls \(controls)"))

        // A copy from a line above a gap row to a line below it holds the code lines only.
        let copied = await text("""
        const c = window.__ctx, rows = c.rows(), a = rows.find(r => c.id(r) === '143'), b = rows.find(r => c.id(r) === '152');
        if (!a || !b) return 'no rows';
        const range = document.createRange(); range.setStart(a.querySelector('.tx'), 0); range.setEnd(b.querySelector('.tx'), b.querySelector('.tx').childNodes.length);
        const s = getSelection(); s.removeAllRanges(); s.addRange(range); const out = JSON.stringify([c.copy(), s.toString()]); s.removeAllRanges(); return out;
        """)
        let pair = (try? JSONSerialization.jsonObject(with: Data(copied.utf8))) as? [String] ?? ["", ""]
        checks.append(.init(name: "context-copy-across-a-gap-has-only-code",
            pass: pair[0] == "export const value143 = 143;\nexport const value152 = 152;" && pair[0] == pair[1],
            detail: "copied \(pair[0].debugDescription), the drawn rows' own text \(pair[1].debugDescription)"))

        // Show 10 lines below twice, then Show 10 lines above twice, on the gap between the hunks.
        let below1 = await clickGap("73 unchanged lines", "below")
        let below2 = await clickGap("63 unchanged lines", "below")
        let above1 = await clickGap("53 unchanged lines", "above")
        let header = await text("return window.__ctx.gap('43 unchanged lines')?.querySelector('.hunk-h')?.textContent ?? '';")
        checks.append(.init(name: "context-hunk-header-stays-while-lines-hide", pass: header == "@@ -137,7 +137,7 @@",
            detail: "after Show 10 lines above, the gap row of 43 lines shows \"\(header)\""))
        let above2 = await clickGap("43 unchanged lines", "above")
        let afterFour = await contextFacts()
        checks.append(.init(name: "context-show-10-below-twice",
            pass: below1.pass && below2.pass && below1.revealed == numbers(64...73) && below2.revealed == numbers(74...83),
            detail: "\(below1.detail); \(below2.detail)"))
        checks.append(.init(name: "context-show-10-above-twice",
            pass: above1.pass && above2.pass && above1.revealed == numbers(127...136) && above2.revealed == numbers(117...126)
                && (afterFour["gaps"] as? [String] ?? []).contains("33 unchanged lines"),
            detail: "\(above1.detail); \(above2.detail); gaps \(afterFour["gaps"] ?? [])"))
        written += await contextImages("reveals", gap: "33 unchanged lines", to: images)
        written += await contextImages("narrow", gap: "33 unchanged lines", to: images, widths: [420])
        await PlaceLineProbe.run(page.webView, "step context-reveals")

        // The count shows the rest of the gap; its first line takes the gap row's place.
        let countPlace = await js("""
        const c = window.__ctx, g = c.gap('33 unchanged lines'); if (!g) return {};
        c.place(g, 0.4); await c.settle();
        const r = g.querySelector('.gap-n').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: g.getBoundingClientRect().top };
        """) as? [String: Any] ?? [:]
        var countDetail = "no count control"
        var countPass = false
        if let x = (countPlace["x"] as? NSNumber)?.doubleValue, let y = (countPlace["y"] as? NSNumber)?.doubleValue {
            await clickPoint(x: x, y: y)
            let facts = await contextFacts()
            let ids = facts["ids"] as? [String] ?? []
            let top = await js("return window.__ctx.top('84');") as? NSNumber
            let moved = abs((top?.doubleValue ?? -999) - ((countPlace["top"] as? NSNumber)?.doubleValue ?? 0))
            let start = ids.firstIndex(of: "64") ?? -1
            let run = start >= 0 && start + 73 <= ids.count ? Array(ids[start..<(start + 73)]) : []
            countPass = run == numbers(64...136) && moved < 1
            countDetail = "lines 64-136 in order \(run == numbers(64...136)); line 84 moved \(String(format: "%.1f", moved)) px from the gap row's place; gaps \(facts["gaps"] ?? [])"
        }
        checks.append(.init(name: "context-count-shows-the-gap", pass: countPass, detail: countDetail))

        // Ten or fewer: one control that shows them all.
        let small = await text("const g = window.__ctx.gap('Show 8 unchanged lines'); return g ? [...g.querySelectorAll('button')].map(b => b.dataset.how).join(',') : '';")
        let smallClick = await clickGap("Show 8 unchanged lines", "all")
        let smallIds = (await contextFacts())["ids"] as? [String] ?? []
        let smallStart = smallIds.firstIndex(of: "144") ?? -1
        let smallRun = smallStart >= 0 && smallStart + 8 <= smallIds.count ? Array(smallIds[smallStart..<(smallStart + 8)]) : []
        checks.append(.init(name: "context-ten-or-fewer-one-control",
            pass: small == "all" && smallRun == numbers(144...151) && smallClick.pass,
            detail: "controls \(small); lines \(smallRun); \(smallClick.detail)"))

        // The file's start offers only Show 10 lines above; its end only Show 10 lines below.
        let startControls = await text("const g = window.__ctx.gap('56 unchanged lines'); return g ? [...g.querySelectorAll('button')].map(b => b.dataset.how).join(',') : '';")
        let endControls = await text("const g = window.__ctx.gap('42 unchanged lines'); return g ? [...g.querySelectorAll('button')].map(b => b.dataset.how).join(',') : '';")
        let startClick = await clickGap("56 unchanged lines", "above")
        let endClick = await clickGap("42 unchanged lines", "below")
        let edges = await contextFacts()
        let edgeIds = edges["ids"] as? [String] ?? []
        checks.append(.init(name: "context-file-start-and-end",
            pass: startControls == "above,all" && endControls == "below,all" && startClick.pass && endClick.pass
                && startClick.revealed == numbers(47...56) && endClick.revealed == numbers(159...168)
                && edgeIds.first == "gap" && edgeIds.last == "gap" && (edges["gaps"] as? [String] ?? []) == ["46 unchanged lines", "32 unchanged lines"],
            detail: "start controls \(startControls), end controls \(endControls); \(startClick.detail); \(endClick.detail); gaps \(edges["gaps"] ?? [])"))
        await PlaceLineProbe.run(page.webView, "step context-count-small-edges")

        // Show all with a real click on the head control, which sits above the lines: the first row
        // in view, the gap at the file's start, gives its place to its first line.
        _ = await js("window.__ctx.view().scrollTop = 0; return true;")
        let firstBefore = await js("return window.__ctx.first();") as? [String: Any] ?? [:]
        let allHelp = await text("return document.querySelector('#changes-head .all-b')?.title ?? '';")
        let allClicked = await click("#changes-head .all-b")
        let allShown = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl.gap').length;") == 0 }
        let firstAfter = await js("return window.__ctx.first();") as? [String: Any] ?? [:]
        let allIds = (await contextFacts())["ids"] as? [String] ?? []
        let collapseHelp = await text("return document.querySelector('#changes-head .all-b')?.title ?? '';")
        let firstMoved = abs(((firstAfter["top"] as? NSNumber)?.doubleValue ?? -999) - ((firstBefore["top"] as? NSNumber)?.doubleValue ?? 0))
        written += await contextImages("all", gap: nil, to: images)
        written += await contextImages("all", gap: nil, to: images, widths: [1175], dark: [false])
        checks.append(.init(name: "context-show-all-keeps-the-first-line",
            pass: allClicked && allShown && allIds.count == 203 && allHelp == "Show all lines (⌥⌘A)" && collapseHelp == "Collapse to changes (⌥⌘A)"
                && firstBefore["id"] as? String == "gap" && firstAfter["id"] as? String == "1" && firstMoved < 1,
            detail: "help \"\(allHelp)\" → \"\(collapseHelp)\"; rows \(allIds.count); first line \(firstBefore["id"] ?? "?") → \(firstAfter["id"] ?? "?") moved \(String(format: "%.1f", firstMoved)) px"))

        // Hunk steps with every line shown: one stop per hunk, at the hunk's first line.
        _ = await js("window.__ctx.view().scrollTop = 0; window.__ctx.view().focus(); return true;")
        var stops: [String] = []
        for _ in 0..<3 {
            await key(125, Self.down, flags: [.option])
            stops.append((await js("return window.__ctx.first();") as? [String: Any])?["id"] as? String ?? "?")
        }
        await key(126, Self.up, flags: [.option])
        let back = (await js("return window.__ctx.first();") as? [String: Any])?["id"] as? String ?? "?"
        checks.append(.init(name: "context-hunk-steps-by-change",
            pass: stops == ["57", "137", "152"] && back == "137", detail: "Option-Down stops \(stops); Option-Up \(back)"))

        // Collapse to changes with its key: the first changed line in view stays where it was.
        _ = await js("const c = window.__ctx, r = c.rows().find(r => c.id(r) === '140'); c.place(r, 0.5); return true;")
        let changedBefore = await js("return window.__ctx.top('140');") as? NSNumber
        await key(0, "å", flags: [.command, .option])
        let collapsed = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl.gap').length;") == 4 }
        let changedAfter = await js("return window.__ctx.top('140');") as? NSNumber
        let changedMoved = abs((changedAfter?.doubleValue ?? -999) - (changedBefore?.doubleValue ?? 0))
        let defaultGaps = (await contextFacts())["gaps"] as? [String] ?? []
        checks.append(.init(name: "context-collapse-keeps-the-changed-line",
            pass: collapsed && changedMoved < 1 && defaultGaps == ["56 unchanged lines", "73 unchanged lines", "Show 8 unchanged lines", "42 unchanged lines"],
            detail: "gaps \(defaultGaps); line 140 moved \(String(format: "%.1f", changedMoved)) px"))
        await PlaceLineProbe.run(page.webView, "step context-all-collapse")

        // Revealed lines stay across Refresh while both sides are unchanged, and go when one changed.
        // Each Refresh draws the diff anew; the check waits for that drawing, as the state before and
        // after a Refresh that keeps the lines is the same.
        let kept = await clickGap("73 unchanged lines", "below")
        let refreshed = await redrawn { await self.refreshKey() }
        let keptFacts = await contextFacts()
        let keptIds = keptFacts["ids"] as? [String] ?? []
        try? ProjectFixture.write(fixture.root, Self.contextPath, Self.contextText(changed: [60, 100, 140, 155]))
        let redrawnAfterChange = await redrawn { await self.refreshKey() }
        let resetFacts = await contextFacts()
        let reset = (resetFacts["gaps"] as? [String] ?? []) == ["56 unchanged lines", "33 unchanged lines", "33 unchanged lines", "Show 8 unchanged lines", "42 unchanged lines"]
        let resetIds = resetFacts["ids"] as? [String] ?? []
        // Two Refreshes in a row around a change of the file, after a reveal: the second may come
        // while the first still draws. The page ends with the file as it is now, without an error.
        let fourGaps = ["56 unchanged lines", "73 unchanged lines", "Show 8 unchanged lines", "42 unchanged lines"]
        let fiveGaps = ["56 unchanged lines", "33 unchanged lines", "33 unchanged lines", "Show 8 unchanged lines", "42 unchanged lines"]
        var overlaps: [String] = []
        for round in 0..<4 {
            let changed: Set<Int> = round % 2 == 0 ? [60, 140, 155] : [60, 100, 140, 155]
            _ = await js("document.querySelector('#changes-lines button[data-how=\"below\"]')?.click(); await new Promise(r => setTimeout(r, 300)); return true;")
            await refreshKey()
            try? ProjectFixture.write(fixture.root, Self.contextPath, Self.contextText(changed: changed))
            await refreshKey()
            let want = round % 2 == 0 ? fourGaps : fiveGaps
            let settled = await wait(seconds: 10) { ((await self.contextFacts())["gaps"] as? [String] ?? []) == want }
            let seen = await js("const l = document.getElementById('changes-lines'); return { gaps: window.__ctx.gaps(), rows: l.querySelectorAll('.dl').length, chunks: l.querySelectorAll('.chunk').length, empty: [...l.querySelectorAll('.chunk')].filter(c => !c.children.length).length, head: document.querySelector('#changes-head .diff-title .full')?.textContent, hidden: document.getElementById('changes-head').hidden, toast: document.getElementById('toast')?.textContent, notices: document.getElementById('changes-notices').textContent };") as? [String: Any] ?? [:]
            overlaps.append("\(want.count) gaps \(settled)" + (settled ? "" : " (saw \(seen))"))
        }
        let overlapErrors = await text("return JSON.stringify(window.__errs ?? []);")
        let overlapPass = overlaps.allSatisfy { $0.hasSuffix("true") } && overlapErrors == "[]"
        let finalFacts = await contextFacts()
        checks.append(.init(name: "context-kept-across-refresh",
            pass: kept.pass && refreshed && numbers(64...73).allSatisfy(keptIds.contains) && redrawnAfterChange && reset && !resetIds.contains("70")
                && overlapPass && (finalFacts["gaps"] as? [String] ?? []) == fiveGaps,
            detail: "Refresh drew anew \(refreshed), lines 64-73 kept \(numbers(64...73).allSatisfy(keptIds.contains)) (gaps \(keptFacts["gaps"] ?? [])); after the file changed, Refresh drew anew \(redrawnAfterChange), default context \(reset) (gaps \(resetFacts["gaps"] ?? [])), line 70 hidden \(!resetIds.contains("70")); two Refreshes around a change, four rounds: \(overlaps.joined(separator: ", ")), page errors \(overlapErrors)"))

        // Find reaches a line that a gap hides and reveals it.
        await key(3, "f", flags: [.command])
        await type("findme")
        let found = await wait(seconds: 5) { await self.text("return document.querySelector('.find .count')?.textContent ?? '';") == "1 of 1" }
        let match = await js("""
        const c = window.__ctx, rows = c.rows(), r = rows.find(r => r.hasAttribute('data-match'));
        const at = rows.indexOf(r);
        return { id: c.id(r), before: rows[at - 1]?.querySelector('.gap-n')?.textContent ?? c.id(rows[at - 1]), after: rows[at + 1]?.querySelector('.gap-n')?.textContent ?? c.id(rows[at + 1]) };
        """) as? [String: Any] ?? [:]
        await key(53, "\u{1b}")
        checks.append(.init(name: "context-find-reveals-a-hidden-line",
            pass: found && match["id"] as? String == "30" && match["before"] as? String == "29 unchanged lines" && match["after"] as? String == "26 unchanged lines",
            detail: "count 1 of 1 \(found); match line \(match["id"] ?? "none") between \"\(match["before"] ?? "")\" and \"\(match["after"] ?? "")\""))
        await PlaceLineProbe.run(page.webView, "step context-refresh-find")

        // Another file and back in the same comparison: the revealed lines are still shown.
        let away = await clickGap("33 unchanged lines", "below")
        let left = await clickRow("controller.ts")
        let otherShown = await wait(seconds: 5) { await self.text("return document.querySelector('#changes-head .diff-title .full')?.textContent ?? '';").hasSuffix("controller.ts") }
        let returned = await clickRow("context.ts")
        let contextBack = await wait(seconds: 5) { await self.text("return document.querySelector('#changes-head .diff-title .full')?.textContent ?? '';").hasSuffix("context.ts") }
        _ = await wait(seconds: 5) { ((await self.contextFacts())["ids"] as? [String] ?? []).contains("64") }
        let backFacts = await contextFacts()
        let backIds = backFacts["ids"] as? [String] ?? []
        checks.append(.init(name: "context-kept-across-another-file",
            pass: away.pass && left && otherShown && returned && contextBack && numbers(64...73).allSatisfy(backIds.contains) && backIds.contains("30"),
            detail: "revealed 64-73 \(away.pass); opened controller.ts \(otherShown); back to context.ts \(contextBack); lines 64-73 shown \(numbers(64...73).allSatisfy(backIds.contains)), line 30 from Find shown \(backIds.contains("30")); gaps \(backFacts["gaps"] ?? [])"))

        let wrapped = await wrapContext(images: images)
        checks += wrapped.checks
        written += wrapped.images

        let big = await bigContext()
        checks += big.checks
        checks.append(.init(name: "context-images-written", pass: images == nil || (written.count == 11 && written.allSatisfy { $0.hasSuffix(".png") }),
            detail: images == nil ? "no image directory" : written.joined(separator: ", ")))
        return (checks, written, big.measurements)
    }

    static let shortPath = "src/short.ts"

    /// A diff shorter than the view: Show 10 lines below on its last gap keeps the gap row and the
    /// control under the pointer, as the space after the text grows for the scroll.
    func shortContext() async -> Verification.Check {
        let lines = (1...40).map { "export const value\($0) = \($0);" }
        do {
            try ProjectFixture.write(fixture.root, Self.shortPath, lines.joined(separator: "\n") + "\n")
            try ProjectFixture.git(fixture.root, ["add", "--", Self.shortPath])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the short file"])
            var edited = lines
            edited[4] = "export const value5 = -5;"
            try ProjectFixture.write(fixture.root, Self.shortPath, edited.joined(separator: "\n") + "\n")
        } catch {
            return .init(name: "context-short-diff-keeps-the-control", pass: false, detail: "setup: \(error)")
        }
        let shown = await openDiff(Self.shortPath, added: 1)
        _ = await js(Self.contextHelpers)
        let fits = await number("const v = document.getElementById('changes-scroll'); return v.scrollHeight <= v.clientHeight + 1 ? 1 : 0;") == 1
        let gaps = await contextFacts()["gaps"] as? [String] ?? []
        let first = await clickGap("32 unchanged lines", "below")
        let second = await clickGap("22 unchanged lines", "below")
        await PlaceLineProbe.run(page.webView, "step context-short-diff")
        return .init(name: "context-short-diff-keeps-the-control",
            pass: shown && fits && gaps == ["Show 1 unchanged line", "32 unchanged lines"] && first.pass && second.pass
                && first.revealed == numbers(9...18) && second.revealed == numbers(19...28),
            detail: "diff \(shown), fits the view \(fits), gaps \(gaps); \(first.detail); \(second.detail)")
    }

    static let crlfPath = "src/crlf.txt"

    /// A file with CRLF line ends diffs line by line: one changed line, its context, and the gaps.
    func crlfLines() async -> Verification.Check {
        let old = (1...20).map { "line \($0)\r\n" }.joined()
        do {
            try ProjectFixture.write(fixture.root, Self.crlfPath, old)
            try ProjectFixture.git(fixture.root, ["add", "--", Self.crlfPath])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the CRLF file"])
            try ProjectFixture.write(fixture.root, Self.crlfPath, old.replacingOccurrences(of: "line 10\r\n", with: "line ten\r\n"))
        } catch {
            return .init(name: "crlf-file-diffs-line-by-line", pass: false, detail: "setup: \(error)")
        }
        let shown = await openDiff(Self.crlfPath, added: 1)
        _ = await js(Self.contextHelpers)
        let rows = await text("""
        return window.__ctx.rows().map(r => r.classList.contains('gap') ? 'gap ' + (r.querySelector('.gap-n')?.textContent ?? '')
            : window.__ctx.id(r) + ' ' + JSON.stringify(r.querySelector('.tx').textContent)).join(' | ');
        """)
        let want = ["gap Show 6 unchanged lines", "7 \"line 7\"", "8 \"line 8\"", "9 \"line 9\"", "-10 \"line 10\"", "10 \"line ten\"",
                    "11 \"line 11\"", "12 \"line 12\"", "13 \"line 13\"", "gap Show 7 unchanged lines"].joined(separator: " | ")
        await PlaceLineProbe.run(page.webView, "step crlf-file-diffs-line-by-line")
        return .init(name: "crlf-file-diffs-line-by-line", pass: shown && rows == want, detail: "diff \(shown); rows \(rows)")
    }

    static let wrapPath = "src/wrapped.ts"

    /// Reveals and Show all with wrapped lines: a 120-line file of long lines, each several rows
    /// tall in the code view, with lines 30 and 100 changed.
    func wrapContext(images: URL?) async -> (checks: [Verification.Check], images: [String]) {
        var checks: [Verification.Check] = []
        func source(changed: Bool) -> String {
            (1...120).map { n in
                let words = (1...12).map { "word\($0) of line \(n)" }.joined(separator: " ")
                return "export const value\(n) = \"\(words)\"; // \(changed && (n == 30 || n == 100) ? "changed" : "kept")"
            }.joined(separator: "\n") + "\n"
        }
        do {
            try ProjectFixture.write(fixture.root, Self.wrapPath, source(changed: false))
            try ProjectFixture.git(fixture.root, ["add", "--", Self.wrapPath])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the wrapped file"])
            try ProjectFixture.write(fixture.root, Self.wrapPath, source(changed: true))
        } catch {
            return ([.init(name: "context-wrap", pass: false, detail: "setup: \(error)")], [])
        }
        let shown = await openDiff(Self.wrapPath, added: 2)
        _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": "applySettings", "args": ["codeWrap": true]])
        _ = await js(CheckRunner.settleFrame)
        let wrapOn = await number("return document.getElementById('app').hasAttribute('data-wrap') ? 1 : 0;") == 1
        // A line of the file is several rows tall.
        let rows = await number("const r = window.__ctx.rows().find(r => window.__ctx.id(r) === '27'); return r ? Math.round(r.getBoundingClientRect().height / parseFloat(getComputedStyle(r.querySelector('.tx')).lineHeight)) : 0;")
        let wrapFacts = await text("const t = window.__ctx.rows().find(r => window.__ctx.id(r) === '27')?.querySelector('.tx'); if (!t) return 'no line 27'; const s = getComputedStyle(t); return `white-space ${s.whiteSpace}, text ${Math.round(t.getBoundingClientRect().width)} px, code ${Math.round(document.getElementById('changes-lines').getBoundingClientRect().width)} px`;")
        let below1 = await clickGap("63 unchanged lines", "below")
        let below2 = await clickGap("53 unchanged lines", "below")
        let above1 = await clickGap("43 unchanged lines", "above")
        let above2 = await clickGap("33 unchanged lines", "above")
        // An image changes the appearance, which applies the stored settings again; it comes last.
        checks.append(.init(name: "context-wrap-reveals-keep-their-place",
            pass: wrapOn && shown && rows >= 2 && [below1, below2, above1, above2].allSatisfy(\.pass)
                && below1.revealed == numbers(34...43) && below2.revealed == numbers(44...53)
                && above1.revealed == numbers(87...96) && above2.revealed == numbers(77...86),
            detail: "wrap on \(wrapOn); diff \(shown); line 27 is \(rows) rows tall (\(wrapFacts)); \([below1, below2, above1, above2].map(\.detail).joined(separator: "; "))"))

        // Show all with a real click on the head control: the control stays under the pointer and
        // the first row in view, the gap at the file's start, gives its place to line 1.
        _ = await js("window.__ctx.view().scrollTop = 0; return true;")
        let point = await js("const r = document.querySelector('#changes-head .all-b').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];") as? [Double] ?? []
        let firstBefore = await js("return window.__ctx.first();") as? [String: Any] ?? [:]
        if point.count == 2 { await clickPoint(x: point[0], y: point[1]) }
        let allShown = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl.gap').length;") == 0 }
        let firstAfter = await js("return window.__ctx.first();") as? [String: Any] ?? [:]
        let underPointer = point.count == 2
            ? await js("return document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') ?? '';", ["x": point[0], "y": point[1]]) as? String ?? ""
            : ""
        let moved = abs(((firstAfter["top"] as? NSNumber)?.doubleValue ?? -999) - ((firstBefore["top"] as? NSNumber)?.doubleValue ?? 0))
        // Collapse with its key, with the changed line 100 in the middle of the view.
        _ = await js("const c = window.__ctx, r = c.rows().find(r => c.id(r) === '100'); c.place(r, 0.5); return true;")
        let changedBefore = await js("return window.__ctx.top('100');") as? NSNumber
        await key(0, "å", flags: [.command, .option])
        let collapsed = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl.gap').length;") == 3 }
        let changedAfter = await js("return window.__ctx.top('100');") as? NSNumber
        let changedMoved = abs((changedAfter?.doubleValue ?? -999) - (changedBefore?.doubleValue ?? 0))
        checks.append(.init(name: "context-wrap-show-all-and-collapse-keep-their-place",
            pass: allShown && underPointer == "Collapse to changes" && firstBefore["id"] as? String == "gap" && firstAfter["id"] as? String == "1" && moved < 1
                && collapsed && changedMoved < 1,
            detail: "Show all \(allShown), control under the pointer \"\(underPointer)\", first row \(firstBefore["id"] ?? "?") → \(firstAfter["id"] ?? "?") moved \(String(format: "%.1f", moved)) px; Collapse \(collapsed), line 100 moved \(String(format: "%.1f", changedMoved)) px"))
        let wrapStill = await number("return document.getElementById('app').hasAttribute('data-wrap') ? 1 : 0;") == 1
        checks.append(.init(name: "context-wrap-stayed-on", pass: wrapStill, detail: "wrap on through the steps \(wrapStill)"))
        let written = await contextImages("wrap", gap: "63 unchanged lines", to: images, dark: [false])
        _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": "applySettings", "args": ["codeWrap": false]])
        await PlaceLineProbe.run(page.webView, "step context-wrap")
        return (checks, written)
    }

    /// Show all on a file at the 20,000-line limit, with a real click: the time until every gap is
    /// open, the rows the page holds, and the time until rows show after jumps through the file.
    func bigContext() async -> (checks: [Verification.Check], measurements: [String: Any]) {
        let lines = (1...ProjectLimits.diffLines).map { "export const value\($0) = \($0);" }
        do {
            try ProjectFixture.write(fixture.root, Self.bigPath, lines.joined(separator: "\n") + "\n")
            try ProjectFixture.git(fixture.root, ["add", "--", Self.bigPath])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the big file"])
            var edited = lines
            edited[4_999] = "export const value5000 = -5000;"
            edited[7_999] = "export const value8000 = -8000;"
            try ProjectFixture.write(fixture.root, Self.bigPath, edited.joined(separator: "\n") + "\n")
        } catch {
            return ([.init(name: "context-show-all-at-20000-lines", pass: false, detail: "setup: \(error)")], [:])
        }
        let shown = await openDiff(Self.bigPath, added: 2)
        let fullStart = Date()
        let wide = await request("projectDiff", ["compare": ["kind": "uncommitted"], "path": Self.bigPath, "context": "full"])
        let fullRead = Date().timeIntervalSince(fullStart)
        let fullRows = (wide["rows"] as? [Any])?.count ?? -1
        _ = await js("""
        window.addEventListener('unhandledrejection', e => { window.__err = String(e.reason?.stack ?? e.reason); });
        window.addEventListener('error', e => { window.__err = String(e.error?.stack ?? e.message); });
        window.__watch = (want) => {
          const lines = document.getElementById('changes-lines'), big = window.__big = {};
          for (const type of ['mousedown', 'keydown']) window.addEventListener(type, () => { big.start ??= performance.now(); }, { capture: true, once: true });
          const toggle = document.querySelector('#changes-head .all-b');
          const done = () => toggle.title.startsWith(want === 'open' ? 'Collapse' : 'Show all');
          const watch = new MutationObserver(() => { if (big.done || !done()) return; big.done = performance.now(); watch.disconnect(); });
          watch.observe(toggle, { attributes: true });
        };
        return true;
        """)
        func elapsed() async -> Double {
            let big = await js("return window.__big;") as? [String: Any] ?? [:]
            guard let start = (big["start"] as? NSNumber)?.doubleValue, let done = (big["done"] as? NSNumber)?.doubleValue else { return -1 }
            return done - start
        }
        // Far rows are not drawn, so the head control tells whether lines are hidden.
        let allOpen = "return document.querySelector('#changes-head .all-b')?.title.startsWith('Collapse') ? 1 : 0;"
        _ = await js("window.__watch('open'); return true;")
        let clicked = await click("#changes-head .all-b")
        let opened = await wait(seconds: 10) { await number(allOpen) == 1 }
        let showMs = await elapsed()
        let held = await number("return document.querySelectorAll('#changes-lines .dl').length;")
        let total = await number("return document.querySelectorAll('#changes-lines .chunk').length;")
        // A jump sets the scroll and sends its scroll event at once; the time is the page's work
        // until the row at the middle of the view is drawn.
        let scroll = await js("""
        const v = document.getElementById('changes-scroll'), out = [];
        for (const f of [0.5, 0.95, 0.1, 0.75]) {
          const t = performance.now(); v.scrollTop = (v.scrollHeight - v.clientHeight) * f; v.dispatchEvent(new Event('scroll'));
          const r = v.getBoundingClientRect(), e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.dl');
          out.push({ f, ms: performance.now() - t, line: e?.querySelector('.no.new')?.dataset.v ?? '' });
        }
        return out;
        """) as? [[String: Any]] ?? []
        // In the middle of the shown file the head stays at the top: its toggle is in view and
        // nothing covers it. A real click on it collapses the file, and the gap row that hides the
        // first line in view stands where that line stood.
        _ = await js("const v = document.getElementById('changes-scroll'); v.scrollTop = (v.scrollHeight - v.clientHeight) / 2; v.dispatchEvent(new Event('scroll')); await new Promise(r => setTimeout(r, 100)); return true;")
        let toggleFacts = await js("""
        const b = document.querySelector('#changes-head .all-b'), v = document.getElementById('changes-scroll').getBoundingClientRect(), r = b.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
        const first = window.__ctx.first();
        return { x, y, inView: r.top >= v.top && r.bottom <= v.bottom, uncovered: !!hit && b.contains(hit), line: Number(first.id), top: first.top, scroll: document.getElementById('changes-scroll').scrollTop };
        """) as? [String: Any] ?? [:]
        let middleLine = (toggleFacts["line"] as? NSNumber)?.intValue ?? -1
        let middleTop = (toggleFacts["top"] as? NSNumber)?.doubleValue ?? -999
        if let x = (toggleFacts["x"] as? NSNumber)?.doubleValue, let y = (toggleFacts["y"] as? NSNumber)?.doubleValue { await clickPoint(x: x, y: y) }
        let collapsedByClick = await wait(seconds: 5) { await self.number(allOpen) == 0 }
        let afterClick = await js("const f = window.__ctx.first(), g = window.__ctx.rows().find(r => r.getBoundingClientRect().top === f.top); return { id: f.id, top: f.top, words: g?.querySelector('.gap-n')?.textContent ?? '' };") as? [String: Any] ?? [:]
        let gapMoved = abs(((afterClick["top"] as? NSNumber)?.doubleValue ?? -999) - middleTop)
        let gapWords = afterClick["words"] as? String ?? ""
        // Find a line that the collapse hid: it shows below the head, not under it.
        await key(3, "f", flags: [.command])
        _ = await js("const f = document.querySelector('.find input'); f.value = ''; return true;")
        await type("value10500 =")
        let foundHidden = await wait(seconds: 5) { await self.text("return document.querySelector('.find .count')?.textContent ?? '';") == "1 of 1" }
        let matchFacts = await js("""
        const r = document.querySelector('#changes-lines .dl[data-match]'), h = document.getElementById('changes-head').getBoundingClientRect(), v = document.getElementById('changes-scroll').getBoundingClientRect();
        if (!r) return {};
        const b = r.getBoundingClientRect();
        return { line: window.__ctx.id(r), top: b.top, headBottom: h.bottom, below: b.top >= h.bottom - 0.5 && b.bottom <= v.bottom + 0.5 };
        """) as? [String: Any] ?? [:]
        await key(53, "\u{1b}")
        // Show all again, for the steps after.
        await key(0, "å", flags: [.command, .option])
        _ = await wait(seconds: 5) { await self.number(allOpen) == 1 }
        let sticky = Verification.Check(name: "context-head-stays-in-reach",
            pass: toggleFacts["inView"] as? Bool == true && toggleFacts["uncovered"] as? Bool == true && middleLine > 8_100 && collapsedByClick && afterClick["id"] as? String == "gap" && gapWords == "11997 unchanged lines" && gapMoved < 1
                && foundHidden && matchFacts["line"] as? String == "10500" && matchFacts["below"] as? Bool == true,
            detail: "scrolled to \(toggleFacts["scroll"] ?? "?"); toggle in view \(toggleFacts["inView"] ?? "?"), uncovered \(toggleFacts["uncovered"] ?? "?"); "
                + "first line \(middleLine) at \(String(format: "%.1f", middleTop)); real click collapsed \(collapsedByClick), first row then \(afterClick["id"] ?? "?") \"\(gapWords)\", moved \(String(format: "%.1f", gapMoved)) px; "
                + "Find \(foundHidden ? "1 of 1" : "none"): line \(matchFacts["line"] ?? "?") top \(matchFacts["top"] ?? "?") under a head ending at \(matchFacts["headBottom"] ?? "?"), below it \(matchFacts["below"] ?? "?")")
        _ = await js("window.__watch('closed'); return true;")
        await key(0, "å", flags: [.command, .option])
        let closed = await wait(seconds: 10) { await number(allOpen) == 0 }
        let collapseMs = await elapsed()
        _ = await js("window.__watch('open'); return true;")
        await key(0, "å", flags: [.command, .option])
        let reopened = await wait(seconds: 10) { await number(allOpen) == 1 }
        let againMs = await elapsed()
        let pageError = await text("return window.__err ?? '';")
        // The page's web process at Show all of the whole file, after the overflow grid: a ceiling
        // far above its working size and below the size at which WebKit ends the process.
        let footprint = OverflowProbe.footprintMB(page.webView)
        let scrollMs = scroll.map { ($0["ms"] as? NSNumber)?.doubleValue ?? 9_999 }
        let scrollLines = scroll.map { $0["line"] as? String ?? "" }
        let measurements: [String: Any] = ["contextLines": ProjectLimits.diffLines, "contextFullReadSeconds": fullRead, "contextShowAllMs": showMs,
                                           "contextCollapseMs": collapseMs, "contextShowAllAgainMs": againMs, "contextRowsHeld": held, "contextJumpMs": scrollMs]
        let pass = pageError.isEmpty && shown && fullRows == ProjectLimits.diffLines + 2 && clicked && opened && closed && reopened
            && [showMs, collapseMs, againMs].allSatisfy { $0 > 0 && $0 < 1_500 }
            && held < 3_000 && scrollMs.allSatisfy { $0 < 100 } && scrollLines.allSatisfy { !$0.isEmpty }
            && (footprint ?? .infinity) < 2_048
        let showAll = Verification.Check(name: "context-show-all-at-20000-lines", pass: pass,
                      detail: "opened \(opened), collapsed \(closed), opened again \(reopened)\(pageError.isEmpty ? "" : "; page error \(pageError)"); " + String(format: "whole-file read %.3f s for %d rows; Show all %.0f ms from the click to every gap open (whole file read once), Collapse %.0f ms, Show all again %.0f ms",
                                     fullRead, fullRows, showMs, collapseMs, againMs)
                        + "; web process footprint \(footprint.map { String(format: "%.0f MiB", $0) } ?? "unread") (ceiling 2048 MiB)"
                        + "; rows held \(held) in \(total) chunks; jumps \(zip(scrollLines, scrollMs).map { "line \($0.0) in \(String(format: "%.1f", $0.1)) ms" }.joined(separator: ", "))")
        var all = measurements
        // Select All and copy with the view in the middle of the file, where the chunks at both ends
        // are empty: the copy holds every line of the whole file, in order, as the rows show them.
        _ = await js("const v = document.getElementById('changes-scroll'); v.scrollTop = v.scrollHeight / 2; v.dispatchEvent(new Event('scroll')); return true;")
        let wholeText = (wide["rows"] as? [[String: Any]] ?? []).map { $0["text"] as? String ?? "" }.joined(separator: "\n")
        let longCopy = await copyAll(view: "changes", expected: wholeText)
        let costs = await scrollCost(view: "changes")
        all["contextScrollCost"] = costs.measurements
        // The same scroll at a page zoom of 2, after the overflow grid: the lines drawn stay a band
        // around the view.
        await PlaceLineProbe.run(page.webView, "step context-drawn-lines-stay-bounded")
        page.webView.pageZoom = 2
        _ = await js(CheckRunner.settleFrame)
        let zoomed = await scrollCost(view: "changes")
        page.webView.pageZoom = 1
        _ = await js(CheckRunner.settleFrame)
        let zoomedDrawn = zoomed.measurements["rowsDrawn"] as? [Int] ?? []
        let zoomedBounded = !zoomedDrawn.isEmpty && zoomedDrawn.allSatisfy { $0 > 0 && $0 < 3_000 }
        // Find reaches a line in a chunk that the scroll emptied, and marks it.
        await key(3, "f", flags: [.command])
        _ = await js("const f = document.querySelector('.find input'); f.value = ''; return true;")
        await type("value2013 ")
        let found = await wait(seconds: 5) { await self.text("return document.querySelector('.find .count')?.textContent ?? '';") == "1 of 1" }
        let marked = await text("const r = document.querySelector('#changes-lines .dl[data-match]'); return r ? window.__ctx.id(r) : '';")
        await key(53, "\u{1b}")
        // Collapse forgets the revealed lines, so the next visit reads the whole file again.
        await key(0, "å", flags: [.command, .option])
        _ = await wait(seconds: 5) { await self.number(allOpen) == 0 }
        let release = Verification.Check(name: "context-drawn-lines-stay-bounded", pass: costs.pass && zoomedBounded && found && marked == "2013",
            detail: costs.detail + "; at zoom 2 rows drawn \(zoomedDrawn.map(String.init).joined(separator: "/"))"
                + "; Find in an emptied chunk: \(found ? "1 of 1" : "not found"), marked line \(marked)")
        let copyCheck = Verification.Check(name: "context-copy-of-every-line", pass: longCopy.pass, detail: longCopy.detail)
        // The Files view shares the lines: the same file, read whole, scrolled the same way.
        _ = await js("document.querySelectorAll('#files-lines .ln').forEach(r => { r.dataset.stale = ''; }); return true;")
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: Self.bigPath))
        let fileShown = await wait(seconds: 10) {
            await self.number("const l = document.getElementById('files-lines'); return document.getElementById('app').dataset.view === 'files' && !l.querySelector('.ln[data-stale]') ? l.querySelectorAll('.ln').length : 0;") > 0
        }
        _ = await js("const v = document.getElementById('files-scroll'); v.scrollTop = v.scrollHeight / 2; v.dispatchEvent(new Event('scroll')); return true;")
        let fileText = (try? String(contentsOfFile: fixture.root + "/" + Self.bigPath, encoding: .utf8))?.split(separator: "\n", omittingEmptySubsequences: false).dropLast().joined(separator: "\n") ?? ""
        let fileCopy = await copyAll(view: "files", expected: fileText)
        let fileCosts = await scrollCost(view: "files")
        all["filesScrollCost"] = fileCosts.measurements
        let files = Verification.Check(name: "files-drawn-lines-stay-bounded", pass: fileShown && fileCosts.pass, detail: fileCosts.detail)
        let fileCopyCheck = Verification.Check(name: "files-copy-of-every-line", pass: fileCopy.pass, detail: fileCopy.detail)
        let quick = await quickClicks()
        return ([showAll, sticky, release, copyCheck, files, fileCopyCheck, quick], all)
    }

    /// Select All with its key in a view, then a copy through the page's copy event; the text
    /// must equal `expected` while most rows are not drawn.
    func copyAll(view: String, expected: String) async -> (pass: Bool, detail: String) {
        _ = await js("document.getElementById(id).focus(); return true;", ["id": "\(view)-scroll"])
        await key(0, "a", flags: [.command])
        let result = await js("""
        const lines = document.getElementById(target), drawn = lines.querySelectorAll('.dl, .ln').length;
        const data = new DataTransfer(); document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
        const s = getSelection(), held = s.rangeCount ? s.getRangeAt(0).toString().length : -1;
        const text = data.getData('text/plain'); s.removeAllRanges();
        return { text, drawn, view: document.getElementById('app').dataset.view, held };
        """, ["target": "\(view)-lines"]) as? [String: Any] ?? [:]
        let text = result["text"] as? String ?? ""
        let drawn = (result["drawn"] as? NSNumber)?.intValue ?? -1
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        let same = !expected.isEmpty && text == expected
        let firstDiffer = zip(lines, expected.split(separator: "\n", omittingEmptySubsequences: false)).enumerated().first { $0.element.0 != $0.element.1 }
        return (same && drawn > 0 && drawn < 3_000 && !text.contains("unchanged lines"),
                "\(view) (page view \(result["view"] ?? "?"), selection of \(result["held"] ?? "?") drawn characters): Select All and copy with \(drawn) rows drawn: \(lines.count) lines, \(text.utf16.count) characters, equal to the file's lines \(same)"
                    + (firstDiffer.map { "; first difference at line \($0.offset + 1): \(String($0.element.0).debugDescription) vs \(String($0.element.1).debugDescription)" } ?? ""))
    }

    /// The case13 method on one view's scroller, with the targets: a step under 30 ms, a theme
    /// change under 200 ms, and at most 3,000 rows drawn.
    func scrollCost(view: String) async -> (pass: Bool, detail: String, measurements: [String: Any]) {
        let target = "\(view)-lines"
        _ = await js("document.getElementById(id).dispatchEvent(new Event('scroll')); return true;", ["id": "\(view)-scroll"])
        // The cost of scrolling after Show all, measured as the review did: ten batches of thirty
        // steps of 1,500 px from the top, each step a scroll, its event and a forced layout; then
        // steps of 60 px, one style change on a row, and a theme change.
        let cost = await js("""
        const v = document.getElementById(scroller), lines = document.getElementById(target);
        const drawn = () => lines.querySelectorAll('.dl, .ln').length;
        const step = (by) => { const t = performance.now(); v.scrollTop += by; v.dispatchEvent(new Event('scroll')); document.body.offsetHeight; v.getBoundingClientRect(); return performance.now() - t; };
        const middle = (list) => { const s = [...list].sort((a, b) => a - b); return { median: s[Math.floor(s.length / 2)], max: s[s.length - 1] }; };
        v.scrollTop = 0; await null;
        const batches = [];
        for (let k = 0; k < 10; k++) { const per = []; for (let i = 0; i < 30; i++) { per.push(step(1500)); await null; } batches.push({ ...middle(per), drawn: drawn() }); }
        v.scrollTop = v.scrollHeight / 2; v.dispatchEvent(new Event('scroll')); await null;
        const small = []; for (let i = 0; i < 30; i++) { small.push(step(60)); await null; }
        let t = performance.now(); const row = lines.querySelector('.dl, .ln'); row.classList.add('probe'); document.body.offsetHeight; row.classList.remove('probe'); document.body.offsetHeight;
        const style = performance.now() - t;
        const html = document.documentElement, theme = html.dataset.theme;
        t = performance.now(); html.dataset.theme = theme === 'dark' ? 'light' : 'dark'; document.body.offsetHeight; v.getBoundingClientRect();
        const themeMs = performance.now() - t;
        if (theme === undefined) delete html.dataset.theme; else html.dataset.theme = theme; document.body.offsetHeight;
        return { batches, small: middle(small), style, theme: themeMs, drawn: drawn() };
        """, ["target": target, "scroller": "\(view)-scroll"]) as? [String: Any] ?? [:]
        let batches = cost["batches"] as? [[String: Any]] ?? []
        let medians = batches.map { ($0["median"] as? NSNumber)?.doubleValue ?? 9_999 }
        let maxima = batches.map { ($0["max"] as? NSNumber)?.doubleValue ?? 9_999 }
        let drawnRows = batches.map { ($0["drawn"] as? NSNumber)?.intValue ?? -1 }
        let small = cost["small"] as? [String: Any] ?? [:]
        let smallMedian = (small["median"] as? NSNumber)?.doubleValue ?? 9_999
        let style = (cost["style"] as? NSNumber)?.doubleValue ?? 9_999, theme = (cost["theme"] as? NSNumber)?.doubleValue ?? 9_999
        let pass = !batches.isEmpty && (medians.max() ?? 9_999) < 30 && smallMedian < 30 && theme < 200 && drawnRows.allSatisfy { $0 > 0 && $0 < 3_000 }
        let detail = "\(view): 1,500 px step medians \(medians.map { String(format: "%.0f", $0) }.joined(separator: "/")) ms (max \(String(format: "%.0f", maxima.max() ?? -1)) ms), rows drawn \(drawnRows.map(String.init).joined(separator: "/")); 60 px step median \(String(format: "%.0f", smallMedian)) ms; style change \(String(format: "%.0f", style)) ms; theme change \(String(format: "%.0f", theme)) ms"
        return (pass, detail, ["stepMedianMs": medians, "stepMaxMs": maxima, "rowsDrawn": drawnRows, "smallStepMedianMs": smallMedian, "styleMs": style, "themeMs": theme])
    }

    /// Two quick clicks on Show 10 lines below while the whole file is still being read show
    /// twenty lines.
    func quickClicks() async -> Verification.Check {
        _ = await openDiff(Self.bigPath, added: 2)
        _ = await js(Self.contextHelpers)
        _ = await wait(seconds: 5) { (await self.contextFacts()["gaps"] as? [String] ?? []).contains("2993 unchanged lines") }
        let before = await contextFacts()["gaps"] as? [String] ?? []
        _ = await js("const b = window.__ctx.gap('2993 unchanged lines')?.querySelector('button[data-how=\"below\"]'); b?.click(); b?.click(); return !!b;")
        let twenty = await wait(seconds: 10) { (await self.contextFacts()["gaps"] as? [String] ?? []).contains("2973 unchanged lines") }
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        let after = await contextFacts()["gaps"] as? [String] ?? []
        return .init(name: "context-quick-clicks-during-the-read", pass: twenty && after.contains("2973 unchanged lines"),
                     detail: "gaps \(before) → \(after)")
    }

    // MARK: - The drawer on entry

    /// "tree" when the drawer is open and on screen with tree rows in it; else what is missing.
    static let treeInDrawer = """
    const app = document.getElementById('app'), panel = document.getElementById('explorer').getBoundingClientRect();
    const rows = [...document.querySelectorAll('#tree .tree-row')].filter(r => { const b = r.getBoundingClientRect(); return b.width && b.left >= panel.left - 0.5 && b.right <= panel.right + 0.5 && b.top < innerHeight; });
    if (app.dataset.drawer !== 'open') return 'drawer closed';
    if (panel.left < -0.5 || panel.right <= 0) return `explorer off screen at ${panel.left.toFixed(0)}`;
    return rows.length ? 'tree' : 'no rows in view';
    """

    /// At 820 px and a page zoom of 150% the Explorer is a drawer (< 680 px). Opening it shows
    /// the tree; switching sections stays in the drawer; choosing a file opens it and closes the drawer.
    func drawerOnEntry(images: URL?) async -> (check: Verification.Check, images: [String]) {
        let root = URL(fileURLWithPath: fixture.root).deletingLastPathComponent().appendingPathComponent("drawer-entry")
        try? ProjectFixture.write(root.path, "notes/plan.md", "# Plan\n")
        try? ProjectFixture.write(root.path, "main.ts", "export const main = 1;\n")
        defer { try? FileManager.default.removeItem(at: root) }
        let canonical = ProjectRepository.canonical(root.path) ?? root.path
        /// A real click on an element under page zoom, whose page pixels are larger than the view's points.
        func zoomedClick(_ selector: String, text: String = "") async -> Bool {
            let point = await js("""
            const e = [...document.querySelectorAll(s)].find(e => e.getClientRects().length && e.textContent.includes(t)); if (!e) return [];
            const r = e.getBoundingClientRect(); return [r.left + Math.min(r.width / 2, 60), r.top + r.height / 2];
            """, ["s": selector, "t": text]) as? [Double] ?? []
            guard point.count == 2 else { return false }
            let zoom = Double(page.webView.pageZoom)
            await clickPoint(x: point[0] * zoom, y: point[1] * zoom)
            return true
        }
        await width(820)
        page.webView.pageZoom = 1.5
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        let narrow = await number("return document.getElementById('app').clientWidth;")
        _ = await navigate(ProjectSubject(root: canonical, view: .files))
        _ = await zoomedClick("#b-explorer")
        let atLaunch = await wait(seconds: 5) { await text(Self.treeInDrawer) == "tree" }
        let launchState = await text(Self.treeInDrawer)
        var written: [String] = []
        written.append(await capture("project-drawer-entry-820-zoom150-light", images: images))
        _ = await zoomedClick("#explorer-tabs .exp-tab[data-section=\"changes\"]")
        let inChanges = await wait(seconds: 5) { await text("return document.querySelector('#explorer-tabs [data-section=\"changes\"]')?.getAttribute('aria-selected') ?? '';") == "true" }
        _ = await zoomedClick("#explorer-tabs .exp-tab[data-section=\"files\"]")
        let onSwitch = await wait(seconds: 5) { await text(Self.treeInDrawer) == "tree" }
        _ = await zoomedClick("#tree .tree-row[data-kind=\"file\"]", text: "main.ts")
        let chosen = await wait(seconds: 5) {
            let lines = await number("return document.querySelectorAll('#files-lines .ln').length;")
            let drawer = await text("return document.getElementById('app').dataset.drawer ?? '';")
            return lines == 1 && drawer.isEmpty
        }
        page.webView.pageZoom = 1
        _ = await js("await new Promise(r => setTimeout(r, 300)); return true;")
        await PlaceLineProbe.run(page.webView, "step files-drawer-on-entry")
        return (.init(name: "files-drawer-opens-on-entry-without-a-file",
            pass: narrow < 680 && atLaunch && inChanges && onSwitch && chosen,
            detail: "page \(narrow) px wide at 150%; drawer opened \(launchState); Changes section \(inChanges); back to Files \(onSwitch); a chosen file shows and closes it \(chosen)"), written)
    }

    // MARK: - Sticky columns and the narrow place line

    static let longFile = "a-really-long-module-name-for-the-check.ts"
    /// A deep path whose last two components do not fit the 420 px place line together.
    static let longPath = "src/core-of-the-application-module/" + longFile

    /// The sticky number and sign columns at 420 px with wrap off, in Changes and in Files: after a
    /// real sideways scroll the cells sit at the code view's left edge on an opaque or row-tinted
    /// surface, and the changed word is inside the view. The same file has a name too long for the
    /// narrow place line, which the probe checks.
    func stickyColumns(images: URL?) async -> (checks: [Verification.Check], images: [String]) {
        var checks: [Verification.Check] = []
        var written: [String] = []
        let fields = (1...14).map { "field\($0): \"value number \($0)\"" }.joined(separator: ", ")
        let before = "export const settings = { \(fields), mode: \"quiet\" };\n"
        let lines = (1...6).map { "export const line\($0) = \($0);\n" }.joined()
        do {
            try ProjectFixture.write(fixture.root, Self.longPath, lines + before + lines)
            try ProjectFixture.git(fixture.root, ["add", "--", Self.longPath])
            try ProjectFixture.git(fixture.root, ["commit", "-q", "-m", "Add the settings line"])
            try ProjectFixture.write(fixture.root, Self.longPath, lines + before.replacingOccurrences(of: "\"quiet\"", with: "\"loud\"") + lines)
        } catch {
            return ([.init(name: "sticky-columns", pass: false, detail: "setup: \(error)")], [])
        }
        // Wrap off is the View panel's choice; the page takes it as the settings command.
        _ = try? await page.send(["v": ReaderBridgeCodec.envelopeVersion, "type": "command", "name": "applySettings", "args": ["codeWrap": false]])
        let wrapOff = await number("return document.getElementById('app').hasAttribute('data-wrap') ? 1 : 0;") == 0
        await width(420)
        await appearance(dark: false)

        /// Scrolls a code view right and measures the sticky cells of one row and, when given, the
        /// changed word.
        func measure(scroller: String, row: String, word: String?) async -> [String: Any] {
            let script = """
            const v = document.getElementById(scroller); const r = [...document.querySelectorAll(rowSel)].find(e => !rowText || e.textContent.includes(rowText));
            if (!v || !r) return { error: 'no view or row' };
            const cells = [...r.querySelectorAll('.no, .sg')].filter(c => c.getBoundingClientRect().width > 0);
            const w = wordSel ? r.querySelector(wordSel) : null;
            const stuck = cells.length ? cells[cells.length - 1].getBoundingClientRect().right : v.getBoundingClientRect().left;
            const want = w ? w.getBoundingClientRect().left - stuck - 24 + v.scrollLeft : 400;
            v.scrollLeft = Math.max(400, want);
            await new Promise(f => setTimeout(f, 120));
            const vr = v.getBoundingClientRect();
            const alpha = (c) => { if (c === 'transparent') return 0; const m = c.match(/^(?:rgba?|color)\\((.*)\\)$/); if (!m) return -1; const slash = m[1].split('/'); if (slash.length > 1) return parseFloat(slash[1]); const p = m[1].replace(/^srgb\\s+/, '').split(/[\\s,]+/).filter(Boolean); return p.length > 3 ? parseFloat(p[3]) : 1; };
            const rowBg = getComputedStyle(r).backgroundColor;
            const out = { scrollLeft: v.scrollLeft, viewLeft: vr.left, viewRight: vr.right, rowBackground: rowBg, cells: cells.map(c => {
                const b = c.getBoundingClientRect(), bg = getComputedStyle(c).backgroundColor;
                return { cls: c.className, left: b.left, right: b.right, background: bg, alpha: alpha(bg), tinted: bg === rowBg };
            }) };
            if (w) { const b = w.getBoundingClientRect(); out.word = { text: w.textContent, left: b.left, right: b.right }; }
            return out;
            """
            return (try? await page.callJavaScript(script, arguments: ["scroller": scroller, "rowSel": row, "rowText": "settings", "wordSel": word ?? ""])) as? [String: Any] ?? ["error": "no result"]
        }
        func judge(_ m: [String: Any], word: Bool) -> (Bool, String) {
            let cells = m["cells"] as? [[String: Any]] ?? []
            let viewLeft = (m["viewLeft"] as? NSNumber)?.doubleValue ?? -1, viewRight = (m["viewRight"] as? NSNumber)?.doubleValue ?? -1
            let scrolled = (m["scrollLeft"] as? NSNumber)?.doubleValue ?? 0
            var pass = !cells.isEmpty && scrolled >= 1
            var notes: [String] = ["scrollLeft \(Int(scrolled))", "view \(Int(viewLeft))…\(Int(viewRight))"]
            var edge = viewLeft
            for cell in cells {
                let left = (cell["left"] as? NSNumber)?.doubleValue ?? -99, right = (cell["right"] as? NSNumber)?.doubleValue ?? -99
                let alpha = (cell["alpha"] as? NSNumber)?.doubleValue ?? -1, tinted = cell["tinted"] as? Bool ?? false
                // The first cell meets the view's left edge; each next cell meets the one before.
                let placed = abs(left - edge) <= 1
                let surface = alpha == 1 || tinted
                pass = pass && placed && surface
                notes.append("\(cell["cls"] ?? "?") left \(String(format: "%.1f", left)) (edge \(String(format: "%.1f", edge))) \(placed ? "stuck" : "MOVED"), background \(cell["background"] ?? "?") alpha \(alpha)\(tinted ? " = row tint" : "")")
                edge = right
            }
            if word {
                let w = m["word"] as? [String: Any]
                let left = (w?["left"] as? NSNumber)?.doubleValue ?? -1, right = (w?["right"] as? NSNumber)?.doubleValue ?? -1
                let inside = w != nil && left >= edge - 0.5 && right <= viewRight + 0.5
                pass = pass && inside
                notes.append("word \"\(w?["text"] ?? "none")\" \(String(format: "%.1f…%.1f", left, right)) \(inside ? "inside" : "OUTSIDE") (columns end at \(String(format: "%.1f", edge)))")
            }
            if let error = m["error"] { pass = false; notes.append("error \(error)") }
            return (pass, notes.joined(separator: "; "))
        }

        // Changes: the uncommitted change of the long line. A navigation to the comparison that is
        // already shown keeps its listed files, so another comparison comes first.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, compare: .staged))
        _ = await navigate(ProjectSubject(root: fixture.root, view: .changes, path: Self.longPath, compare: .uncommitted))
        let diffShown = await wait(seconds: 5) {
            await number("return [...document.querySelectorAll('#changes-lines .dl[data-kind=\"added\"]')].filter(r => r.textContent.includes('settings') && r.querySelector('.w')).length;") == 1
        }
        await PlaceLineProbe.run(page.webView, "narrow 420 changes \(Self.longFile)", narrowName: Self.longFile)
        let changes = await measure(scroller: "changes-scroll", row: "#changes-lines .dl[data-kind=\"added\"]", word: ".w")
        let changesResult = judge(changes, word: true)
        written.append(await capture("project-sticky-changes-420-light", images: images))
        checks.append(.init(name: "sticky-columns-in-changes", pass: wrapOff && diffShown && changesResult.0,
                            detail: "wrap off \(wrapOff); diff \(diffShown); \(changesResult.1)"))

        // Files: the same file, scrolled right.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: Self.longPath))
        let fileShown = await wait(seconds: 5) { await number("return document.querySelectorAll('#files-lines .ln').length;") == 13 }
        await PlaceLineProbe.run(page.webView, "narrow 420 files \(Self.longFile)", narrowName: Self.longFile)
        let files = await measure(scroller: "files-scroll", row: "#files-lines .ln", word: nil)
        let filesResult = judge(files, word: false)
        let filesScrolled = ((files["scrollLeft"] as? NSNumber)?.doubleValue ?? 0) >= 400
        written.append(await capture("project-sticky-files-420-light", images: images))
        checks.append(.init(name: "sticky-columns-in-files", pass: wrapOff && fileShown && filesScrolled && filesResult.0,
                            detail: "wrap off \(wrapOff); file \(fileShown); scrolled 400 px or more \(filesScrolled); \(filesResult.1)"))
        await width(820)
        return (checks, written)
    }

    func clickPoint(x: Double, y: Double) async {
        let view = page.webView
        let point = view.convert(NSPoint(x: x, y: view.isFlipped ? y : view.bounds.height - y), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0) else { continue }
            NSApp.sendEvent(event)
            _ = await js("await new Promise(r => setTimeout(r, 60)); return true;")
        }
        _ = await js("await new Promise(r => setTimeout(r, 200)); return true;")
    }

    // MARK: - Timing

    /// The Changes panel of 5,001 changed files, cut at 5,000: the milliseconds from a navigation
    /// to the painted rows, of native's reply alone, and of a scroll to the last row.
    func panelTiming(_ large: ProjectFixture) async -> [String: Any] {
        for number in 0..<5_001 {
            let folder = number / 100, index = number % 100
            try? Data("export const value\(index) = -\(number);\n".utf8)
                .write(to: URL(fileURLWithPath: large.root + "/pkg\(folder / 50)/mod\(folder)/file\(index).ts"))
        }
        let start = Date()
        let reply = await request("projectCompare", ["compare": ["kind": "uncommitted"]])
        let compareMs = Date().timeIntervalSince(start) * 1000
        var showMs: [Double] = [], endMs: [Double] = []
        for _ in 0..<3 {
            _ = await navigate(ProjectSubject(root: large.root, view: .changes, compare: .staged))
            _ = await wait(seconds: 5) { await number(Self.changeRows) == 0 }
            _ = await js("window.__shown = performance.now(); return true;")
            _ = await navigate(ProjectSubject(root: large.root, view: .changes, compare: .uncommitted))
            let shown = (await js("""
            const met = await new Promise(done => { const tick = () => {
                const note = document.getElementById('changes-note');
                if (document.querySelector('#changes-list .tree-row') && note && !note.hidden && note.textContent.includes('5,000')) done(true);
                else if (performance.now() - window.__shown > 20000) done(false);
                else setTimeout(tick, 4); }; tick(); });
            return met ? performance.now() - window.__shown : -1;
            """) as? NSNumber)?.doubleValue ?? -1
            let ended = (await js("""
            // An offscreen window runs no animation frames: a timer stands in while this measures.
            const frame = window.requestAnimationFrame;
            window.requestAnimationFrame = run => setTimeout(() => run(performance.now()), 0);
            const list = document.getElementById('changes-list'), start = performance.now();
            const met = await new Promise(done => { const tick = () => {
                list.scrollTop = list.scrollHeight;
                const rows = [...list.querySelectorAll('.tree-row')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
                const last = rows[rows.length - 1];
                if (last && last.querySelector('.name')?.textContent === 'file99.ts' && list.scrollTop + list.clientHeight >= list.scrollHeight - 1) done(true);
                else if (performance.now() - start > 20000) done(false);
                else setTimeout(tick, 4); }; tick(); });
            window.requestAnimationFrame = frame;
            return met ? performance.now() - start : -1;
            """) as? NSNumber)?.doubleValue ?? -1
            showMs.append(shown)
            endMs.append(ended)
        }
        let rows = await number("return document.querySelectorAll('#changes-list .tree-row').length;")
        return ["listed": (reply["files"] as? [Any])?.count ?? -1, "truncated": reply["truncated"] as? Bool ?? false,
                "compareMs": compareMs, "showMs": showMs, "scrollToEndMs": endMs, "paintedRows": rows]
    }

    /// The changed-file list of a 50,000-file checkout, through the real bridge.
    func timing(_ large: ProjectFixture) async -> (check: Verification.Check, measurements: [String: Any]) {
        let opened = await container.showProject(ProjectSubject(root: large.root, view: .changes, compareDefault: true))
        var times: [Double] = []
        var files = 0
        var detail = ""
        for _ in 0..<3 {
            let start = Date()
            let reply = await request("projectCompare", ["compare": ["kind": "uncommitted"]])
            times.append(Date().timeIntervalSince(start))
            files = (reply["files"] as? [Any])?.count ?? -1
            if reply["ok"] as? Bool != true { detail = "\(reply["error"] ?? "")" }
        }
        let treeStart = Date()
        let tree = await request("projectTree")
        let treeTime = Date().timeIntervalSince(treeStart)
        let entries = (tree["entries"] as? [Any])?.count ?? -1
        let first = times.first ?? 99, warm = times.dropFirst().min() ?? 99
        let panel = await panelTiming(large)
        var measurements: [String: Any] = ["trackedFiles": 50_000, "changedFiles": files, "compareSeconds": times,
                                           "treeSeconds": treeTime, "treeEntries": entries]
        measurements["panel5000"] = panel
        return (.init(name: "changed-files-of-50000-in-about-a-second",
                      pass: opened && files == 4 && warm <= 1.5 && entries == ProjectLimits.treeEntries && tree["truncated"] as? Bool == true,
                      detail: String(format: "first %.3f s, warm %.3f s, %d changed; tree %.3f s for %d entries %@", first, warm, files, treeTime, entries, detail)),
                measurements)
    }
    /// Exercises the launch parser and offscreen container startup for `--pane`, `--editor`, and `--project` forms.
    func launchContractChecks(in workspace: URL) async -> [Verification.Check] {
        do {
            let store = try VerifyStore(root: workspace.appendingPathComponent("launch-store"))
            let scratchRoot = workspace.appendingPathComponent("launch-cases")
            let mdFile = fixture.root + "/docs/guide.md"
            let cases: [ProjectLaunchVerification.Cases.Case] = [
                .init(name: "launch-pane-root-file",
                      argv: ["--pane", "--root", fixture.root, "--file", mdFile],
                      expect: .init(view: "read", path: mdFile, explorerSection: "files", root: fixture.root)),
                .init(name: "launch-pane-root-explorer-library",
                      argv: ["--pane", "--root", fixture.root, "--store", store.root.path, "--explorer", "library"],
                      expect: .init(view: "empty", explorerSection: "library", root: fixture.root)),
                .init(name: "launch-editor-root-scratchpad",
                      argv: ["--editor", "--surface", "pane", "--store", store.root.path, "--root", fixture.root, "--intent", "scratchpad"],
                      expect: .init(view: "read", explorerSection: "files", root: fixture.root)),
                .init(name: "launch-project-root-files",
                      argv: ["--project", "--surface", "pane", "--store", store.root.path, "--root", fixture.root, "--view", "files", "--path", "src/core/store.ts"],
                      expect: .init(view: "files", path: "src/core/store.ts", explorerSection: "files", root: fixture.root)),
                .init(name: "launch-project-root-empty",
                      argv: ["--project", "--surface", "pane", "--store", store.root.path, "--root", fixture.root],
                      expect: .init(view: "empty", explorerSection: "files", root: fixture.root)),
            ]
            var results: [Verification.Check] = []
            for (index, item) in cases.enumerated() {
                let (check, _) = await ProjectLaunchVerification.execute(item, state: scratchRoot.appendingPathComponent(String(index)))
                results.append(check)
            }
            results.append(await liveNavigateFileToUncommittedChanges(in: scratchRoot.appendingPathComponent("live-nav"), storeRoot: store.root.path))
            return results
        } catch {
            return [.init(name: "launch-contract-cases", pass: false, detail: String(describing: error))]
        }
    }

    /// Regression check: starting a pane on a local `.pi/markdown/*.md` document tab (so `project.page`
    /// is unloaded) and navigating via `markdown_live` to `{ project: { root, changes: "uncommitted" } }`
    /// must deliver root/git metadata cleanly so Explorer > Changes populates changed files instead of
    /// showing `"This folder is not a git repository."`.
    private func liveNavigateFileToUncommittedChanges(in directory: URL, storeRoot: String) async -> Verification.Check {
        let name = "live-navigate-file-to-uncommitted-changes"
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let notesDir = URL(fileURLWithPath: fixture.root).appendingPathComponent(".pi/markdown")
            try FileManager.default.createDirectory(at: notesDir, withIntermediateDirectories: true)
            let notesPath = notesDir.appendingPathComponent("notes.md").path
            try "# Notes\n\nStarted on a local markdown file.\n".write(toFile: notesPath, atomically: true, encoding: .utf8)
            defer { try? FileManager.default.removeItem(atPath: notesPath) }

            let canonicalRoot = ProjectRepository.canonical(fixture.root) ?? fixture.root
            let state = ReadingStateStore(directory: nil)
            let platform = CheckRunner.platform()
            let session = PaneSession(root: PaneRoot(path: canonicalRoot), state: state, storeRoot: storeRoot,
                                      stateDirectory: directory, initialSection: .files)
            let workspace = EditorWorkspace(directory: directory.appendingPathComponent("Drafts"), store: storeRoot)
            workspace.rootPath = canonicalRoot
            let model = ReaderModel(reference: .file(path: notesPath), platform: platform, state: state)
            let surface = ReaderSurface(model: model, state: state, workspace: workspace, draftDirectory: directory.appendingPathComponent("Drafts"))
            let projectSurface = ProjectSurface(state: state, platform: platform, stateDirectory: directory, projectService: session.projects)
            let container = PaneContainer(session: session, document: surface, project: projectSurface)
            let window = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 920, height: 760),
                                                  styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.hidesOnDeactivate = false
            window.isExcludedFromWindowsMenu = true
            window.contentView = container
            container.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            window.orderFrontRegardless()
            defer { projectSurface.close(); window.close(); withExtendedLifetime(surface) {} }

            await container.prepareRoot()
            let opened = await container.openFileTab(path: notesPath, preview: false)
            guard case .shown = opened else {
                return .init(name: name, pass: false, detail: "initial openFileTab failed")
            }
            let projectWasUnloaded = !projectSurface.page.isReady

            let command = LiveCommand(
                requestId: UUID().uuidString,
                workspace: workspace.id.uuidString,
                document: workspace.liveDocumentID.uuidString,
                op: "show",
                project: LiveProjectSubject(root: canonicalRoot, view: "changes", path: nil, line: nil, compare: "uncommitted")
            )
            let nav = await container.handleLiveNavigate(command)
            guard nav.status == "navigated" else {
                return .init(name: name, pass: false, detail: "live navigate status \(nav.status): \(nav.message ?? "")")
            }

            _ = try? await projectSurface.page.callJavaScript(
                "document.querySelector('.exp-tab[data-section=\"changes\"]')?.click(); return true;"
            )

            var items = 0
            var noteHidden = false
            var noteText = ""
            let deadline = Date().addingTimeInterval(5)
            while Date() < deadline {
                let stateAny = try? await projectSurface.page.callJavaScript(
                    """
                    const note = document.querySelector('#changes-note');
                    const rows = document.querySelectorAll('#changes-list .tree-row[data-kind="file"]');
                    return { count: rows.length, noteHidden: !!note?.hidden, noteText: note?.textContent ?? '' };
                    """
                )
                if let dict = stateAny as? [String: Any] {
                    items = dict["count"] as? Int ?? 0
                    noteHidden = dict["noteHidden"] as? Bool ?? false
                    noteText = dict["noteText"] as? String ?? ""
                    if items > 0 && noteHidden { break }
                }
                try? await Task.sleep(for: .milliseconds(50))
            }

            let pass = projectWasUnloaded && items > 0 && noteHidden && !noteText.contains("not a git repository")
            return .init(
                name: name,
                pass: pass,
                detail: "unloadedBefore=\(projectWasUnloaded) items=\(items) noteHidden=\(noteHidden) noteText=\(noteText)"
            )
        } catch {
            return .init(name: name, pass: false, detail: String(describing: error))
        }
    }
}

/// `--project-check --launch-file <cases.json>`: the launch contract end to end. Each case is the
/// argument list after the binary path, exactly as a caller builds it. The check parses it with
/// the parser that startup uses, opens it in an offscreen pane container as startup does (without
/// a conversation), and reports the view, file, comparison, Explorer section, and place state.
@MainActor
struct ProjectLaunchVerification {
    let launchFile: String

    struct Cases: Decodable {
        struct Expect: Decodable {
            var view: String
            var path: String?
            var compareKind: String?
            var placeState: String?
            var explorerSection: String?
            var root: String?
        }
        struct Case: Decodable {
            var name: String
            var argv: [String]
            var expect: Expect
        }
        var cases: [Case]
    }

    private struct Invalid: Error, CustomStringConvertible {
        var description: String { "it names no case, a case without a name, or a view other than files, changes, read, or empty" }
    }

    static let usage = "--project-check --launch-file <cases.json> [--out report.json]; the file holds {\"cases\":[{\"name\", \"argv\":[...], \"expect\":{\"view\", \"path\"?, \"compareKind\"?, \"placeState\"?, \"explorerSection\"?, \"root\"?}}]}"

    func run(output: String?) async -> Int32 {
        let cases: Cases
        do {
            let data = try FileAccess.readRegularFile(URL(fileURLWithPath: launchFile), limit: 4 * 1024 * 1024, missing: .notFound(launchFile))
            cases = try JSONDecoder().decode(Cases.self, from: data)
            guard !cases.cases.isEmpty, cases.cases.allSatisfy({ !$0.name.isEmpty && ["files", "changes", "read", "empty"].contains($0.expect.view) }) else {
                throw Invalid()
            }
        } catch {
            FileHandle.standardError.write(Data(TerminalText.line("usage: MarkdownReader \(Self.usage) (\(launchFile): \(error))").utf8))
            return 2
        }
        let state = FileManager.default.temporaryDirectory.appendingPathComponent("markdown-reader-launch-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: state) }
        var checks: [Verification.Check] = []
        var reports: [[String: Any]] = []
        for item in cases.cases {
            let (check, actual) = await Self.execute(item, state: state.appendingPathComponent(String(reports.count)))
            checks.append(check)
            var report: [String: Any] = ["name": item.name, "pass": check.pass, "actual": actual, "detail": check.detail]
            var expected: [String: Any] = ["view": item.expect.view]
            expected["path"] = item.expect.path; expected["compareKind"] = item.expect.compareKind; expected["placeState"] = item.expect.placeState
            expected["explorerSection"] = item.expect.explorerSection; expected["root"] = item.expect.root
            report["expect"] = expected
            reports.append(report)
        }
        let pass = checks.allSatisfy(\.pass)
        CheckRunner.emit(["pass": pass, "macOS": ProcessInfo.processInfo.operatingSystemVersionString,
                          "checks": checks.map(\.json), "cases": reports], to: output)
        return pass ? 0 : 1
    }

    static func execute(_ item: Cases.Case, state directory: URL) async -> (Verification.Check, [String: Any]) {
        let launch = NativeLaunch.parse(item.argv)
        guard launch.livePath == nil else {
            return (.init(name: item.name, pass: false, detail: "this mode opens launches without a conversation; remove --live"), ["parsed": true])
        }
        let rootPath: String
        let storeRoot: String?
        let initialSection: ExplorerState.Section
        var projectOrigin: LaunchOrigin?
        switch launch.mode {
        case .project(let project):
            rootPath = project.subject.root
            storeRoot = project.store
            initialSection = (project.subject.compare != nil || project.subject.view == .changes) ? .changes : .files
            projectOrigin = project.origin
        case .pane(let pane):
            rootPath = pane.root
            storeRoot = pane.store
            initialSection = pane.explorer == .library ? .library : .files
        case .editor(let editor):
            rootPath = editor.root
            storeRoot = editor.store
            initialSection = .files
        case .usage(let text):
            return (.init(name: item.name, pass: false, detail: "parse: \(text)"), ["parsed": false])
        default:
            return (.init(name: item.name, pass: false, detail: "not a --pane, --editor, or --project launch"), ["parsed": false])
        }
        guard let canonicalRoot = ProjectRepository.canonical(rootPath) else {
            return (.init(name: item.name, pass: false, detail: "\(rootPath) is not a folder"), ["parsed": true])
        }

        let state = ReadingStateStore(directory: nil)
        let platform = CheckRunner.platform()
        let session = PaneSession(root: PaneRoot(path: canonicalRoot), state: state, storeRoot: storeRoot,
                                  stateDirectory: directory, initialSection: initialSection)
        let workspace = EditorWorkspace(directory: directory.appendingPathComponent("Drafts"), store: storeRoot)
        workspace.rootPath = canonicalRoot
        let model = ReaderModel(reference: .file(path: "launch:" + canonicalRoot), platform: platform, state: state)
        let surface = ReaderSurface(model: model, state: state, workspace: workspace, draftDirectory: directory.appendingPathComponent("Drafts"))
        let projectSurface = ProjectSurface(state: state, platform: platform, stateDirectory: directory, projectService: session.projects)
        projectSurface.origin = projectOrigin
        let container = PaneContainer(session: session, document: surface, project: projectSurface)
        let window = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 820, height: 760),
                                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.isExcludedFromWindowsMenu = true
        window.contentView = container
        container.frame = NSRect(x: 0, y: 0, width: 820, height: 760)
        window.orderFrontRegardless()
        defer { projectSurface.close(); window.close(); withExtendedLifetime(surface) {} }

        await container.prepareRoot()
        var accepted = false
        switch launch.mode {
        case .project(let project):
            if project.subject.path == nil, project.subject.compare == nil, project.subject.view == .files, item.expect.view == "empty" {
                await container.showEmpty(focusSection: nil)
                accepted = true
            } else {
                accepted = await container.showProject(project.subject)
            }
        case .pane(let pane):
            switch pane.subject {
            case .file(let path):
                if case .shown = await container.openFileTab(path: path, preview: false) { accepted = true }
            case .document(let storePath, let document, let pin):
                if let storeId = try? DirectoryStore(root: URL(fileURLWithPath: storePath)).storeId {
                    let tabPin = pin.map { TabSubject.Pin(revision: $0.revision, digest: $0.digest) }
                    if case .shown = await container.openStoredTab(root: FileAccess.canonicalPath(storePath), storeId: storeId,
                                                                   document: document, pin: tabPin, preview: false) {
                        accepted = true
                    }
                }
            case .request(let path):
                if case .stored(let store, let req, let file) = try? OpenIntake.classify(URL(fileURLWithPath: path)),
                   (try? OpenIntake.accept(store, req, requestFile: file)) != nil {
                    let pin = TabSubject.Pin(revision: req.revision, digest: req.digest)
                    if case .shown = await container.openStoredTab(root: FileAccess.canonicalPath(store.root.path), storeId: store.storeId,
                                                                   document: req.document, pin: pin, preview: false) {
                        accepted = true
                    }
                }
            case .empty:
                await container.showEmpty(focusSection: pane.explorer == .library ? .library : nil)
                accepted = true
            }
        case .editor(let editor):
            if let (record, origin) = try? editor.load() {
                workspace.launchOrigin = origin
                workspace.add(record)
                if let draft = workspace.active {
                    container.registerDraftTab(draft)
                    accepted = true
                }
            }
        default:
            break
        }
        _ = try? await projectSurface.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")
        _ = try? await surface.model.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")

        func observe() async -> [String: Any] {
            var actual: [String: Any] = [
                "accepted": accepted,
                "root": session.root.path,
                "explorerSection": session.explorer.section.rawValue,
                "tabs": session.tabs.count,
            ]
            if container.showingProject {
                let dom = (try? await projectSurface.page.callJavaScript("""
                return [document.getElementById('app')?.dataset.view ?? '', (document.getElementById('place-state')?.textContent ?? '').trim(),
                        (document.getElementById('location')?.textContent ?? '').trim(),
                        String(document.querySelectorAll('#files-lines .ln').length), String(document.querySelectorAll('#changes-lines .dl').length),
                        document.querySelector('#explorer-tabs .exp-tab[aria-selected="true"]')?.dataset.section ?? ''];
                """)) as? [String] ?? []
                actual["view"] = dom.first ?? ""
                actual["placeState"] = dom.count > 1 ? dom[1] : ""
                actual["location"] = dom.count > 2 ? dom[2] : ""
                actual["fileLines"] = Int(dom.count > 3 ? dom[3] : "") ?? 0
                actual["diffRows"] = Int(dom.count > 4 ? dom[4] : "") ?? 0
                if dom.count > 5, !dom[5].isEmpty { actual["domExplorer"] = dom[5] }
                let shown = projectSurface.view?.project
                actual["path"] = shown?.path
                actual["compareKind"] = shown?.compare?.kind
            } else {
                let dom = (try? await surface.model.page.callJavaScript("""
                return [document.getElementById('app')?.dataset.view ?? '', document.getElementById('app')?.dataset.surface ?? '',
                        (document.getElementById('location')?.textContent ?? '').trim(),
                        document.querySelector('#explorer-tabs .exp-tab[aria-selected="true"]')?.dataset.section ?? '',
                        document.getElementById('empty-state')?.hidden === false ? 'empty-shown' : 'doc-shown'];
                """)) as? [String] ?? []
                let dataView = dom.first ?? ""
                let dataSurface = dom.count > 1 ? dom[1] : ""
                actual["view"] = dataView == "empty" ? "empty" : dataSurface
                actual["location"] = dom.count > 2 ? dom[2] : ""
                if dom.count > 3, !dom[3].isEmpty { actual["domExplorer"] = dom[3] }
                actual["emptyState"] = dom.count > 4 ? dom[4] : ""
                actual["documentReady"] = surface.model.page.documentReady
                if case .file(let path) = surface.model.snapshot?.reference {
                    actual["path"] = path
                } else if case .stored(_, _, let docId) = surface.model.snapshot?.reference {
                    actual["path"] = docId
                }
            }
            return actual
        }

        func matches(_ actual: [String: Any]) -> Bool {
            guard actual["accepted"] as? Bool == true else { return false }
            if let root = item.expect.root, let expectedRoot = ProjectRepository.canonical(root),
               actual["root"] as? String != expectedRoot { return false }
            if let section = item.expect.explorerSection {
                guard actual["explorerSection"] as? String == section,
                      actual["domExplorer"] as? String == section else { return false }
            }
            guard actual["view"] as? String == item.expect.view else { return false }
            switch item.expect.view {
            case "files", "changes":
                guard !(actual["placeState"] as? String ?? "").isEmpty else { return false }
                if let path = item.expect.path {
                    guard actual["path"] as? String == path else { return false }
                    let shown = item.expect.view == "files" ? (actual["fileLines"] as? Int ?? 0) : (actual["diffRows"] as? Int ?? 0)
                    guard shown > 0 else { return false }
                }
                if let kind = item.expect.compareKind, actual["compareKind"] as? String != kind { return false }
                if let words = item.expect.placeState, actual["placeState"] as? String != words { return false }
                return true
            case "read":
                guard actual["documentReady"] as? Bool == true else { return false }
                if let path = item.expect.path {
                    let canonical = ProjectRepository.canonicalFile(path) ?? path
                    guard actual["path"] as? String == canonical else { return false }
                }
                return true
            case "empty":
                return actual["emptyState"] as? String == "empty-shown" && (actual["tabs"] as? Int ?? -1) == 0
            default:
                return false
            }
        }

        var actual = await observe()
        let deadline = Date().addingTimeInterval(8)
        while !matches(actual), Date() < deadline {
            try? await Task.sleep(for: .milliseconds(150))
            actual = await observe()
        }
        let pass = matches(actual)
        let detail = ["view", "root", "explorerSection", "domExplorer", "path", "compareKind", "placeState", "location", "fileLines", "diffRows", "emptyState"]
            .map { "\($0) \(actual[$0].map { "\($0)" } ?? "none")" }.joined(separator: "; ")
        return (.init(name: item.name, pass: pass, detail: detail), actual)
    }
}
#endif
