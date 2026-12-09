import Foundation
import Testing
import EditorFeature
@testable import MarkdownCore
@testable import MarkdownReader

@Suite struct ProjectLaunchInput {
    @Test func projectArgumentsAreExplicitAndBounded() throws {
        let files = try ProjectLaunch.parse(["--surface", "pane", "--store", "/srv/store", "--root", "/srv/project"])
        #expect(files.subject.view == .files)
        #expect(files.subject.compareDefault)
        let changes = try ProjectLaunch.parse(["--surface", "pane", "--store", "/srv/store", "--root", "/srv/project",
                                               "--compare", "branch:main...feature", "--path", "src/a.ts"])
        #expect(changes.subject.view == .changes)
        #expect(changes.subject.compare == .branch("main", "feature"))
        #expect(!changes.subject.compareDefault)
        let line = try ProjectLaunch.parse(["--surface", "pane", "--store", "/srv/store", "--root", "/srv/project", "--view", "files", "--path", "a.md", "--line", "12"])
        #expect(line.subject.line == 12)
        for bad in [
            ["--surface", "pane", "--store", "/srv/store", "--root", "relative"],
            ["--surface", "window", "--store", "/srv/store", "--root", "/srv/p"],
            ["--store", "/srv/store", "--root", "/srv/p"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--root", "/srv/q"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--compare", "commit:--upload-pack=x"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--path", "../escape"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--line", "0"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--view", "everything"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--unknown", "x"],
            ["--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--origin", "{"],
        ] {
            #expect(throws: (any Error).self) { try ProjectLaunch.parse(bad) }
        }
        let origin = String(decoding: try JSONEncoder().encode(LaunchOrigin(terminal: "Rex", bundleId: "com.superlogical.rex")), as: UTF8.self)
        #expect(try ProjectLaunch.parse(["--surface", "pane", "--store", "/srv/store", "--origin", origin, "--root", "/srv/p"]).origin?.isUsable == true)
    }

    @Test func liveIsAcceptedWithProject() {
        let launch = NativeLaunch.parse(["--project", "--surface", "pane", "--store", "/srv/store", "--root", "/srv/p", "--live", "/srv/live.json"])
        #expect(launch.livePath == "/srv/live.json")
        guard case .project(let project) = launch.mode else { Issue.record("not a project launch"); return }
        #expect(project.subject.root == "/srv/p")
        #expect(launch.mode.isPane)
        guard case .projectCheck(_, _, nil) = LaunchMode.parse(["--project-check", "--out", "/srv/p.json"]) else { Issue.record("no check mode"); return }
        guard case .projectCheck(_, _, "/srv/cases.json") = LaunchMode.parse(["--project-check", "--launch-file", "/srv/cases.json"]) else {
            Issue.record("no launch-file mode"); return
        }
    }

    @Test func navigationSubjectsDecode() throws {
        let data = Data(#"{"requestId":"r","workspace":"w","document":"d","op":"navigate","project":{"root":"/srv/p","view":"changes","compare":{"kind":"commit","rev":"HEAD"}}}"#.utf8)
        let command = try JSONDecoder().decode(LiveCommand.self, from: data)
        let subject = try #require(command.project?.subject)
        #expect(subject.view == .changes)
        #expect(subject.compare == .commit("HEAD"))
        #expect(!subject.compareDefault)
        let bad = Data(#"{"requestId":"r","workspace":"w","document":"d","op":"navigate","project":{"root":"/srv/p","compare":{"kind":"commit","rev":"-x"}}}"#.utf8)
        #expect(try JSONDecoder().decode(LiveCommand.self, from: bad).project?.subject == nil)
        let view = LivePaneView(kind: "project", title: "p", mode: "reading", dirty: false, conflict: false,
                                project: LiveProjectView(root: "/srv/p", view: "changes", path: nil, compare: LiveProjectCompare(.commit(String(repeating: "a", count: 40)))))
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(view)) as? [String: Any]
        #expect(encoded?["storeId"] == nil && encoded?["documentId"] == nil)
        #expect(((encoded?["project"] as? [String: Any])?["compare"] as? [String: Any])?["rev"] as? String == String(repeating: "a", count: 40))
    }
}
