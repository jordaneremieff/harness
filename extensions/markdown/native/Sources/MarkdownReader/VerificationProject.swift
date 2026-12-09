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
            checks.append(await session.zoomKeysAndRow(zoom: windows.zoom))
            await session.longUntrackedName()
            let wrapping = try ProjectFixture.makeWrapping(in: workspace.appendingPathComponent("wrapping"))
            checks += await session.treeLayout(wrapping)
            let large = try ProjectFixture.makeLarge(in: workspace.appendingPathComponent("large"), files: 50_000)
            let timing = await session.timing(large)
            checks.append(timing.check)
            measurements = timing.measurements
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
    /// modification, an untracked addition, a deletion and an exact rename.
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
    let container: ProjectContainer
    let window: NSWindow
    let state: ReadingStateStore
    let stateDirectory: URL
    var project: ProjectSurface { container.project }
    var page: ReaderWebPage { container.project.page }
    private var sequence = 0

    private init(fixture: ProjectFixture, container: ProjectContainer, window: NSWindow, state: ReadingStateStore, stateDirectory: URL) {
        self.fixture = fixture; self.container = container; self.window = window; self.state = state; self.stateDirectory = stateDirectory
    }

    /// `workspace` carries a live connection when the check talks to a real conversation.
    static func open(fixture: ProjectFixture, state directory: URL, windows: WindowManager,
                     workspace: EditorWorkspace? = nil) async throws -> ProjectCheckSession {
        let state = ReadingStateStore(directory: nil)
        let platform = CheckRunner.platform()
        let model = ReaderModel(reference: .file(path: "project:" + fixture.root), platform: platform, state: state)
        let surface = ReaderSurface(model: model, state: state, chrome: "window", workspace: workspace,
                                    draftDirectory: directory.appendingPathComponent("Drafts"))
        let project = ProjectSurface(state: state, platform: platform, chrome: "window", stateDirectory: directory)
        project.live = workspace?.collaboration != nil
        let container = ProjectContainer(document: surface, project: project)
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
        // ignored files stay out.
        try? ProjectFixture.write(fixture.root, "scratch/idea.txt", "An untracked note.\n")
        try? ProjectFixture.write(fixture.root, "debug.log", "Ignored output.\n")
        try? ProjectFixture.write(fixture.root, ".git/info/exclude", "*.log\n")
        let withNew = await request("projectTree")
        try? FileManager.default.removeItem(atPath: fixture.root + "/scratch")
        try? FileManager.default.removeItem(atPath: fixture.root + "/debug.log")
        let statuses = Dictionary((withNew["entries"] as? [[String: Any]] ?? []).compactMap { entry in
            (entry["path"] as? String).map { ($0, entry["status"] as? String ?? "-") } }, uniquingKeysWith: { a, _ in a })
        checks.append(.init(name: "tree-marks-new-files-and-leaves-out-ignored",
            pass: statuses["src/new.ts"] == "new" && statuses["scratch/idea.txt"] == "new" && statuses["scratch"] == "new"
                && statuses["src"] == "-" && statuses["src/core/controller.ts"] == "-" && statuses["debug.log"] == nil,
            detail: "src/new.ts \(statuses["src/new.ts"] ?? "absent"), scratch \(statuses["scratch"] ?? "absent"), scratch/idea.txt \(statuses["scratch/idea.txt"] ?? "absent"), src \(statuses["src"] ?? "absent"), debug.log \(statuses["debug.log"] ?? "absent")"))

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

        // Files: filter in any order, open with Enter, numbered and highlighted source.
        _ = await click("#b-files")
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

        // A Markdown file in Files, then the reader with Back.
        _ = await navigate(ProjectSubject(root: fixture.root, view: .files, path: "docs/guide.md"))
        let markdown = await wait(seconds: 5) { await number("return document.querySelectorAll('#files-lines .ln').length;") == 3 }
        let entry = await number("const b = document.getElementById('b-open-reader'); return b && !b.hidden && b.getClientRects().length ? 1 : 0;") == 1
        let markdownImages = await self.images("files-markdown", to: images)
        var clicked = false
        if entry { clicked = await click("#b-open-reader") }
        if !clicked { clicked = (await request("projectOpenFile", ["path": "docs/guide.md"]))["ok"] as? Bool == true }
        let guide = DocumentReference.file(path: fixture.root + "/docs/guide.md")
        let reader = await wait(seconds: 8) {
            !container.showingProject && container.document.model.snapshot?.reference == guide && container.document.model.page.documentReady
        }
        // Check mode stops the page's transitions, which offscreen windows never advance.
        _ = try? await container.document.model.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); await new Promise(r => setTimeout(r, 400)); " + CheckRunner.settleFrame)
        let backShown = await wait(seconds: 3) {
            ((try? await container.document.model.page.callJavaScript("const b = document.getElementById('b-back'); return !!b && !b.hidden && b.getClientRects().length > 0;")) as? Bool) == true
        }
        let floating = ((try? await container.document.model.page.callJavaScript("return [...document.querySelectorAll('[data-role=\"notice\"]')].some(n => n.textContent.includes('Opened from'));")) as? Bool) ?? true
        let readerImage = await capture("project-files-markdown-reader-820-light", view: container.document.model.page.webView, images: images)
        let backClicked = await click("#b-back", document: true)
        let returned = await wait(seconds: 3) { container.showingProject }
        let stillThere = await text(Self.location)
        await PlaceLineProbe.run(page.webView, "step markdown-opens-in-reader-and-back-returns")
        checks.append(.init(name: "markdown-opens-in-reader-and-back-returns",
            pass: markdown && entry && clicked && reader && backShown && !floating && backClicked && returned && stillThere.contains("guide.md")
                && container.lastOpen == "shown",
            detail: "lines \(markdown); entry button \(entry); reader \(reader) (\(container.lastOpen ?? "pending")); #b-back shown \(backShown); floating notice \(floating); back \(backClicked) → \(returned) at \(stillThere); images \(markdownImages) \(readerImage)"))

        // Changes, Uncommitted: modified, untracked, deleted and an exact rename.
        _ = await click("#b-changes")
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

        // Expand the gap between the hunks: the text above it keeps its place.
        let gaps = await number("return document.querySelectorAll('#changes-lines .gap-b').length;")
        let aboveBefore = await js("const g = document.querySelectorAll('#changes-lines .gap-b')[1]?.closest('.dl'); const p = g?.previousElementSibling; return p ? [p.getBoundingClientRect().top, p.textContent] : [];") as? [Any] ?? []
        let rowsBefore = await number("return document.querySelectorAll('#changes-lines .dl').length;")
        _ = await js("""
        const g = document.querySelectorAll('#changes-lines .gap-b')[1]; if (!g) return false;
        const r = g.getBoundingClientRect(); window.__gapPoint = [r.left + 30, r.top + r.height / 2]; return true;
        """)
        let point = await js("return window.__gapPoint ?? [];") as? [Double] ?? []
        if point.count == 2 { await clickPoint(x: point[0], y: point[1]) }
        let expanded = await wait(seconds: 5) { await number("return document.querySelectorAll('#changes-lines .dl').length;") > rowsBefore + 30 }
        let aboveAfter = await js("const g = document.querySelector('#changes-lines .dl[data-kind=\"fold\"]'); const p = g?.previousElementSibling; return p ? [p.getBoundingClientRect().top, p.textContent] : [];") as? [Any] ?? []
        let topBefore = (aboveBefore.first as? NSNumber)?.doubleValue ?? -1, topAfter = (aboveAfter.first as? NSNumber)?.doubleValue ?? -2
        let expandedImages = await self.images("changes-expanded", to: images)
        await PlaceLineProbe.run(page.webView, "step gap-expands-in-place")
        checks.append(.init(name: "gap-expands-in-place",
            pass: gaps >= 2 && expanded && abs(topBefore - topAfter) < 1 && (aboveBefore.last as? String) == (aboveAfter.last as? String),
            detail: "gaps \(gaps); rows \(rowsBefore) → expanded \(expanded); row above at \(topBefore) → \(topAfter); images \(expandedImages)"))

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

        // Narrow: the panel is a drawer, opened by the panel button and closed by Escape.
        await width(420)
        let drawerOpened = await click("#b-outline")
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

        let sticky = await stickyColumns(images: images)
        checks += sticky.checks

        var written: [String] = sourceImages
        written += markdownImages
        written += uncommittedImages
        written += expandedImages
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
        _ = await click("#b-outline")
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
        _ = await click("#b-outline")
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
        _ = await click("#b-outline")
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
        for target in [180.0, 200.0, 220.0] {
            await dragGrip(to: target)
            let panelWidth = await number("return Math.round(document.getElementById('panel').getBoundingClientRect().width);")
            await panelSettled()
            let geometry = await text(Self.rowGeometry), whole = await text(Self.cutNames)
            narrowOk = narrowOk && panelWidth == 240 && geometry.hasPrefix("ok") && whole.hasPrefix("none")
            narrow.append("grip to \(Int(target)): panel \(panelWidth) px, \(geometry), names \(whole)")
        }
        let deepest = await text("""
        const r = [...document.querySelectorAll('#changes-list .tree-row')].find(r => r.querySelector('.name')?.textContent === 'the-deepest-file-of-the-tree.ts');
        return r ? r.getAttribute('aria-level') : 'missing';
        """)
        written.append(await capture("project-tree-narrow-240-light", images: images))
        _ = await js("document.getElementById('app').style.removeProperty('--outline-w'); return true;")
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
            let panelWidth = await number("return Math.round(document.getElementById('panel').getBoundingClientRect().width);")
            await note("grip to \(Int(target)) (panel \(panelWidth) px)")
        }
        _ = await js("document.getElementById('app').style.removeProperty('--outline-w'); return true;")
        await note("default width")
        await width(420)
        _ = await click("#b-outline")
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
}

/// `--project-check --launch-file <cases.json>`: the launch contract end to end. Each case is the
/// argument list after the binary path, exactly as a caller builds it. The check parses it with
/// the parser that startup uses, opens it in an offscreen project window as startup does (without
/// a conversation), and reports the view, file, comparison and place state that the page shows.
@MainActor
struct ProjectLaunchVerification {
    let launchFile: String

    struct Cases: Decodable {
        struct Expect: Decodable {
            var view: String
            var path: String?
            var compareKind: String?
            var placeState: String?
        }
        struct Case: Decodable {
            var name: String
            var argv: [String]
            var expect: Expect
        }
        var cases: [Case]
    }

    private struct Invalid: Error, CustomStringConvertible {
        var description: String { "it names no case, a case without a name, or a view other than files or changes" }
    }

    static let usage = "--project-check --launch-file <cases.json> [--out report.json]; the file holds {\"cases\":[{\"name\", \"argv\":[...], \"expect\":{\"view\", \"path\"?, \"compareKind\"?, \"placeState\"?}}]}"

    func run(output: String?) async -> Int32 {
        let cases: Cases
        do {
            let data = try FileAccess.readRegularFile(URL(fileURLWithPath: launchFile), limit: 4 * 1024 * 1024, missing: .notFound(launchFile))
            cases = try JSONDecoder().decode(Cases.self, from: data)
            guard !cases.cases.isEmpty, cases.cases.allSatisfy({ !$0.name.isEmpty && ["files", "changes"].contains($0.expect.view) }) else {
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
            let (check, actual) = await run(item, state: state.appendingPathComponent(String(reports.count)))
            checks.append(check)
            var report: [String: Any] = ["name": item.name, "pass": check.pass, "actual": actual, "detail": check.detail]
            var expected: [String: Any] = ["view": item.expect.view]
            expected["path"] = item.expect.path; expected["compareKind"] = item.expect.compareKind; expected["placeState"] = item.expect.placeState
            report["expect"] = expected
            reports.append(report)
        }
        let pass = checks.allSatisfy(\.pass)
        CheckRunner.emit(["pass": pass, "macOS": ProcessInfo.processInfo.operatingSystemVersionString,
                          "checks": checks.map(\.json), "cases": reports], to: output)
        return pass ? 0 : 1
    }

    private func run(_ item: Cases.Case, state directory: URL) async -> (Verification.Check, [String: Any]) {
        let launch = NativeLaunch.parse(item.argv)
        guard case .project(let project) = launch.mode else {
            let reason: String = if case .usage(let text) = launch.mode { text } else { "not a --project launch" }
            return (.init(name: item.name, pass: false, detail: "parse: \(reason)"), ["parsed": false])
        }
        guard launch.livePath == nil else {
            return (.init(name: item.name, pass: false, detail: "this mode opens launches without a conversation; remove --live"), ["parsed": true])
        }
        guard ProjectRepository.canonical(project.subject.root) != nil else {
            return (.init(name: item.name, pass: false, detail: "\(project.subject.root) is not a folder"), ["parsed": true])
        }
        let state = ReadingStateStore(directory: nil)
        let platform = CheckRunner.platform()
        let chrome = project.surface.rawValue
        let model = ReaderModel(reference: .file(path: "project:" + project.subject.root), platform: platform, state: state)
        let surface = ReaderSurface(model: model, state: state, chrome: chrome, draftDirectory: directory.appendingPathComponent("Drafts"))
        let projectSurface = ProjectSurface(state: state, platform: platform, chrome: chrome, stateDirectory: directory)
        projectSurface.origin = project.origin
        let container = ProjectContainer(document: surface, project: projectSurface)
        let window = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 820, height: 760),
                                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.isExcludedFromWindowsMenu = true
        window.contentView = container
        container.frame = NSRect(x: 0, y: 0, width: 820, height: 760)
        window.orderFrontRegardless()
        defer { projectSurface.close(); window.close(); withExtendedLifetime(surface) {} }
        let accepted = await container.showProject(project.subject)
        _ = try? await projectSurface.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")

        func observe() async -> [String: Any] {
            let dom = (try? await projectSurface.page.callJavaScript("""
            return [document.getElementById('app')?.dataset.view ?? '', (document.getElementById('place-state')?.textContent ?? '').trim(),
                    (document.getElementById('location')?.textContent ?? '').trim(),
                    String(document.querySelectorAll('#files-lines .ln').length), String(document.querySelectorAll('#changes-lines .dl').length)];
            """)) as? [String] ?? []
            var actual: [String: Any] = ["accepted": accepted, "view": dom.first ?? "", "placeState": dom.count > 1 ? dom[1] : "",
                                         "location": dom.count > 2 ? dom[2] : "",
                                         "fileLines": Int(dom.count > 3 ? dom[3] : "") ?? 0, "diffRows": Int(dom.count > 4 ? dom[4] : "") ?? 0,
                                         "surface": project.surface.rawValue]
            let shown = projectSurface.view?.project
            actual["path"] = shown?.path
            actual["compareKind"] = shown?.compare?.kind
            return actual
        }
        func matches(_ actual: [String: Any]) -> Bool {
            // The page has settled once it states its place.
            guard actual["accepted"] as? Bool == true, actual["view"] as? String == item.expect.view,
                  !(actual["placeState"] as? String ?? "").isEmpty else { return false }
            if let path = item.expect.path {
                guard actual["path"] as? String == path else { return false }
                // The page shows the file, not only the native record of it.
                let shown = item.expect.view == "files" ? (actual["fileLines"] as? Int ?? 0) : (actual["diffRows"] as? Int ?? 0)
                guard shown > 0 else { return false }
            }
            if let kind = item.expect.compareKind, actual["compareKind"] as? String != kind { return false }
            if let words = item.expect.placeState, actual["placeState"] as? String != words { return false }
            return true
        }
        var actual = await observe()
        let deadline = Date().addingTimeInterval(8)
        while !matches(actual), Date() < deadline {
            try? await Task.sleep(for: .milliseconds(150))
            actual = await observe()
        }
        let pass = matches(actual)
        let detail = ["view", "path", "compareKind", "placeState", "location", "fileLines", "diffRows"]
            .map { "\($0) \(actual[$0].map { "\($0)" } ?? "none")" }.joined(separator: "; ")
        return (.init(name: item.name, pass: pass, detail: detail), actual)
    }
}
