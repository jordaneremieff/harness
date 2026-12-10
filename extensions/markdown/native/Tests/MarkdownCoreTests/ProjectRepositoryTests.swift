import Foundation
import Testing
@testable import MarkdownCore

private let idA = String(repeating: "a", count: 40)
private let idB = String(repeating: "b", count: 40)

/// A temporary git repository that the test itself creates and commits to.
private struct Fixture {
    let root: String

    init() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("project-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        root = ProjectRepository.canonical(directory.path)!
        try git("init", "-q", "-b", "main")
    }

    func remove() { try? FileManager.default.removeItem(atPath: root) }

    @discardableResult
    func git(_ arguments: String...) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = ["-c", "user.name=Check", "-c", "user.email=check@example.com", "-c", "commit.gpgsign=false", "-C", root] + arguments
        process.environment = ["PATH": "/usr/bin:/bin", "HOME": root, "GIT_CONFIG_NOSYSTEM": "1"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw ProjectError.gitFailed(arguments.joined(separator: " ")) }
        return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func write(_ path: String, _ text: String) throws {
        let url = URL(fileURLWithPath: root + "/" + path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: url)
    }

    func commitAll(_ message: String) throws {
        try git("add", "-A")
        try git("commit", "-q", "-m", message)
    }

    var runner: GitRunner { GitRunner(home: root) }
}

@Suite struct ProjectGitArgumentTests {
    @Test func everyCallHasTheFixedPrefix() throws {
        let arguments = try GitRequest.diffIndex(idA).arguments(root: "/srv/project")
        #expect(arguments == ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
                              "-C", "/srv/project", "diff-index", "-z", "--name-status", "--no-renames", idA])
        #expect(try GitRequest.verifyCommit("main").arguments(root: "/srv/p").suffix(4) == ["rev-parse", "--verify", "--end-of-options", "main^{commit}"])
        #expect(try GitRequest.log(count: 50, revision: nil).arguments(root: "/srv/p").contains("--no-show-signature"))
        #expect(try GitRequest.catFile.arguments(root: "/srv/p").suffix(2) == ["cat-file", "--batch"])
    }

    @Test func typedRevisionsThatCouldBeOptionsAreRefused() {
        for bad in ["-x", "--upload-pack=touch", "a b", "main;rm", "", String(repeating: "a", count: 201), "a\nb", "$(x)", "a|b"] {
            #expect(throws: ProjectError.self) { try GitRequest.verifyCommit(bad).arguments(root: "/srv/p") }
        }
        for good in ["main", "HEAD~2", "v1.0^{tree}", "origin/feature-x", "HEAD@{1}"] {
            #expect((try? GitRequest.verifyCommit(good).arguments(root: "/srv/p")) != nil)
        }
    }

    @Test func laterStepsTakeOnlyFullIds() {
        #expect(throws: ProjectError.self) { try GitRequest.mergeBase("main", idA).arguments(root: "/srv/p") }
        #expect(throws: ProjectError.self) { try GitRequest.diffTree(idA, "HEAD").arguments(root: "/srv/p") }
        #expect(throws: ProjectError.self) { try GitRequest.tree(String(idA.prefix(39))).arguments(root: "/srv/p") }
        #expect(throws: ProjectError.self) { try GitRequest.log(count: 51, revision: nil).arguments(root: "/srv/p") }
        #expect(throws: ProjectError.self) { try GitRequest.showToplevel.arguments(root: "relative") }
        #expect((try? GitRequest.mergeBase(idA, idB).arguments(root: "/srv/p")) != nil)
    }

    @Test func environmentTurnsOffPagersPromptsAndLocks() {
        let environment = GitRequest.environment(home: "/srv/home")
        #expect(environment == ["GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0", "GIT_PAGER": "cat", "GIT_NO_LAZY_FETCH": "1",
                                "LC_ALL": "C", "PATH": "/usr/bin:/bin", "HOME": "/srv/home"])
    }

    @Test func compareArgumentsParse() {
        #expect(ProjectCompare(argument: "uncommitted") == .uncommitted)
        #expect(ProjectCompare(argument: "commit:HEAD~1") == .commit("HEAD~1"))
        #expect(ProjectCompare(argument: "range:v1..v2") == .range("v1", "v2"))
        #expect(ProjectCompare(argument: "branch:main...feature") == .branch("main", "feature"))
        #expect(ProjectCompare(argument: "commit:-x") == nil)
        #expect(ProjectCompare(argument: "range:a...b") == nil)
        #expect(ProjectCompare(argument: "everything") == nil)
    }

    @Test func pathsStayRelativeAndInside() {
        #expect(ProjectPath.isValid("src/a.ts"))
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "a/", "a\0b"] { #expect(!ProjectPath.isValid(bad)) }
        let sorted = ["src-a.ts", "src/x.ts", "src", "a"].sorted(by: ProjectPath.treeOrder)
        #expect(sorted == ["a", "src", "src/x.ts", "src-a.ts"])
        // Changed files keep the page tree's order, so the 5,000-file cut keeps its first files.
        let changes = ["b.ts", "a.ts", "Z/c.ts", "a/b", "a/b/c.ts", "file10.ts", "file9.ts", "src-a.ts", "src/x.ts", "B.ts"]
        #expect(changes.sorted(by: ProjectPath.changeOrder)
            == ["a/b/c.ts", "a/b", "src/x.ts", "Z/c.ts", "a.ts", "B.ts", "b.ts", "file9.ts", "file10.ts", "src-a.ts"])
        #expect(ProjectPath.language("src/App.TSX") == "tsx")
        #expect(ProjectPath.language("Makefile") == "makefile")
        #expect(ProjectPath.language(".gitignore") == "")
    }
}

@Suite struct ProjectListingTests {
    @Test func nameStatusReadsNulSeparatedPairs() {
        let data = Data("M\0src/a b.ts\0D\0old\0A\0new\0".utf8)
        let entries = GitListing.nameStatus(data)
        #expect(entries.map(\.status) == ["M", "D", "A"])
        #expect(entries.map(\.path) == ["src/a b.ts", "old", "new"])
    }

    @Test func indexEntriesPreferStageZeroThenOurs() {
        let data = Data("100644 \(idA) 1\tc.txt\0100644 \(idB) 2\tc.txt\0120000 \(idA) 0\tlink\0".utf8)
        let entries = GitListing.indexEntries(data)
        #expect(entries["c.txt"]?.id == idB)
        #expect(entries["link"]?.mode == "120000")
    }

    @Test func treeAndLogParse() {
        let tree = GitListing.treeEntries(Data("100644 blob \(idA)\tdir/file\0".utf8))
        #expect(tree["dir/file"]?.id == idA)
        let log = GitListing.log(Data("\(idA)\0aaaaaaa\0\(idB)\01700000000\0First line\0\(idB)\0bbbbbbb\0\01600000000\0Root".utf8))
        #expect(log.count == 2)
        #expect(log[0].parents == [idB])
        #expect(log[1].parents.isEmpty)
        #expect(log[1].subject == "Root")
    }

    @Test func blobReaderHandlesSplitChunksLargeAndMissing() {
        let reader = GitBlobReader(limit: 4)
        let stream = Data("\(idA) blob 3\nabc\n\(idB) blob 6\nabcdef\n\(String(repeating: "c", count: 40)) missing\n".utf8)
        for chunk in stride(from: 0, to: stream.count, by: 5) {
            #expect(reader.receive(stream.subdata(in: chunk..<min(chunk + 5, stream.count))))
        }
        #expect(reader.blobs[idA] == .bytes(Data("abc".utf8)))
        #expect(reader.blobs[idB] == .tooLarge(6))
        #expect(reader.blobs[String(repeating: "c", count: 40)] == .missing)
    }

    @Test func exactRenamesPairByBlobId() {
        let changes = [
            ProjectChange(path: "old.txt", status: "D", oldId: idA),
            ProjectChange(path: "new.txt", status: "A", newId: idA),
            ProjectChange(path: "other.txt", status: "A", newId: idB),
            ProjectChange(path: "gone.txt", status: "D", oldId: String(repeating: "d", count: 40)),
        ]
        let paired = ProjectRepository.pairRenames(changes)
        #expect(paired.count == 3)
        #expect(paired.contains { $0.status == "R" && $0.path == "new.txt" && $0.oldPath == "old.txt" })
        #expect(paired.contains { $0.status == "A" && $0.path == "other.txt" })
        #expect(paired.contains { $0.status == "D" && $0.path == "gone.txt" })
    }
}

@Suite struct ProjectDiffTests {
    @Test func lineEndingsOnlyIsOneState() {
        let result = ProjectDiff.compare(old: .bytes(Data("a\r\nb\r\n".utf8)), new: .bytes(Data("a\nb\n".utf8)), context: 3)
        #expect(result.state == .eolOnly)
        #expect(result.rows.isEmpty)
        #expect(result.oldDigest != result.newDigest)
        let added = ProjectDiff.compare(old: .missing, new: .bytes(Data("x\n".utf8)), context: 3)
        #expect(added.oldDigest == "")
        #expect(added.newDigest.hasPrefix("sha256:"))
    }

    @Test func binaryAndLimits() {
        #expect(ProjectDiff.compare(old: .bytes(Data([0, 1, 2])), new: .bytes(Data("x".utf8)), context: 3).state == .binary)
        #expect(ProjectDiff.compare(old: .bytes(Data([0xFF, 0xFE])), new: .missing, context: 3).state == .binary)
        #expect(ProjectDiff.compare(old: .tooLarge(3_000_000), new: .missing, context: 3).state == .tooLarge)
        let long = Data(String(repeating: "x\n", count: ProjectLimits.diffLines + 1).utf8)
        #expect(ProjectDiff.compare(old: .missing, new: .bytes(long), context: 3).state == .tooLarge)
    }

    @Test func rowsGapsHunksAndWords() {
        let old = (1...30).map { "line \($0)" }
        var new = old
        new[4] = "line five changed"
        new.insert("inserted", at: 25)
        let result = ProjectDiff.compare(old: .bytes(Data((old.joined(separator: "\n") + "\n").utf8)),
                                         new: .bytes(Data((new.joined(separator: "\n") + "\n").utf8)), context: 3)
        #expect(result.state == .text)
        #expect(result.added == 2)
        #expect(result.removed == 1)
        #expect(result.hunks.count == 2)
        let gaps = result.rows.filter { $0.kind == .gap }
        #expect(gaps.count == 3)
        #expect(gaps.first?.old == 1 && gaps.first?.count == 1)
        #expect(result.hunks[0].header == "@@ -2,7 +2,7 @@")
        let added = result.rows.first { $0.kind == .added && $0.text == "line five changed" }
        #expect(added?.words == [[5, 17]])
        let full = ProjectDiff.compare(old: .bytes(Data((old.joined(separator: "\n") + "\n").utf8)),
                                       new: .bytes(Data((new.joined(separator: "\n") + "\n").utf8)), context: nil)
        #expect(full.rows.allSatisfy { $0.kind != .gap })
        #expect(full.rows.count == 32)
        #expect(full.hunks.count == 2)
    }
}

@Suite(.serialized) struct ProjectRepositoryTests {
    @Test func uncommittedListsModifiedAddedDeletedAndRenamed() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.write("src/main.ts", "let a = 1\nlet b = 2\n")
        try fixture.write("README.md", "# Title\n")
        try fixture.write("move/me.txt", "same bytes\n")
        try fixture.write("doomed.txt", "bye\n")
        try fixture.commitAll("first")
        try fixture.write("src/main.ts", "let a = 1\nlet b = 3\n")
        try fixture.write("new.txt", "fresh\n")
        try FileManager.default.removeItem(atPath: fixture.root + "/doomed.txt")
        try FileManager.default.moveItem(atPath: fixture.root + "/move/me.txt", toPath: fixture.root + "/moved.txt")

        let repository = try ProjectRepository.open(fixture.root, runner: fixture.runner)
        #expect(repository.git != nil)
        #expect(repository.git?.head?.subject == "first")
        let comparison = try repository.compare(.uncommitted)
        let byPath = Dictionary(uniqueKeysWithValues: comparison.files.map { ($0.path, $0) })
        #expect(byPath["src/main.ts"]?.status == "M")
        #expect(byPath["src/main.ts"]?.added == 1 && byPath["src/main.ts"]?.removed == 1)
        #expect(byPath["new.txt"]?.status == "A")
        #expect(byPath["doomed.txt"]?.status == "D")
        #expect(byPath["moved.txt"]?.status == "R" && byPath["moved.txt"]?.oldPath == "move/me.txt")
        #expect(comparison.files.count == 4)

        let diff = try repository.diff(comparison.resolved, path: "src/main.ts", oldPath: nil, context: 3)
        #expect(diff.rows.map(\.kind) == [.context, .removed, .added])
        #expect(diff.language == "ts")

        // The token changes after an outside edit of an already changed file.
        let before = try repository.token(.uncommitted)
        #expect(before == comparison.token)
        try fixture.write("src/main.ts", "let a = 1\nlet b = 4\n")
        #expect(try repository.token(.uncommitted) != before)
    }

    @Test func commitBranchStagedAndTree() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.write("a.txt", "one\n")
        try fixture.commitAll("root")
        try fixture.git("checkout", "-q", "-b", "feature")
        try fixture.write("a.txt", "one\ntwo\n")
        try fixture.write("b.txt", "bee\n")
        try fixture.commitAll("feature work")
        try fixture.write("b.txt", "bee staged\n")
        try fixture.git("add", "b.txt")

        let repository = try ProjectRepository.open(fixture.root, runner: fixture.runner)
        let commit = try repository.compare(.commit("HEAD"))
        #expect(Set(commit.files.map(\.path)) == ["a.txt", "b.txt"])
        guard case .commit(let id) = commit.resolved.resolved else { Issue.record("unresolved"); return }
        #expect(GitRevision.isObjectId(id))
        let root = try repository.compare(.commit("HEAD~1"))
        #expect(root.files.map(\.status) == ["A"])
        let branch = try repository.compare(.branch("main", "feature"))
        #expect(Set(branch.files.map(\.path)) == ["a.txt", "b.txt"])
        #expect(try repository.compare(.staged).files.map(\.path) == ["b.txt"])
        #expect(try repository.compare(.unstaged).files.isEmpty)
        #expect(throws: ProjectError.self) { try repository.compare(.commit("no-such-branch")) }
        #expect(repository.branch() == "feature")
        #expect(repository.defaultBase() == "main")
        #expect(try repository.log().count == 2)

        let tree = try repository.tree()
        #expect(tree.entries.map(\.path) == ["a.txt", "b.txt"])
        let file = try repository.file("a.txt")
        #expect(file.state == .text && file.lines == 2)
        let head = try repository.file("b.txt", side: "head")
        #expect(head.text == "bee\n")
        #expect(try repository.file("b.txt", side: "index").text == "bee staged\n")
    }

    @Test func missingObjectsAreNotAvailableLocally() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.write("present.txt", "here\n")
        try fixture.commitAll("first")
        // The index names a blob that the object store does not hold, as in a partial clone.
        let absent = "1234567890abcdef1234567890abcdef12345678"
        try fixture.git("update-index", "--add", "--cacheinfo", "100644,\(absent),absent.txt")
        let repository = try ProjectRepository.open(fixture.root, runner: fixture.runner)
        let file = try repository.file("absent.txt", side: "index")
        #expect(file.state == .unavailable)
        #expect(file.digest == "")
        let staged = try repository.compare(.staged)
        #expect(staged.files.map(\.path) == ["absent.txt"])
        let diff = try repository.diff(staged.resolved, path: "absent.txt", oldPath: nil, context: 3)
        #expect(diff.state == .unavailable)
        #expect(diff.rows.isEmpty)
        #expect(diff.newDigest == "")
    }

    @Test func treeListsNewAndIgnoredEntriesWithLazyIgnoredFolders() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.write(".gitignore", "*.log\ncache/\nvendor/\n")
        try fixture.write("src/a.ts", "a\n")
        try fixture.commitAll("first")
        try fixture.write("src/b.ts", "b\n")
        try fixture.write("drafts/deep/c.md", "c\n")
        try fixture.write("build.log", "ignored\n")
        try fixture.write("cache/one.js", "1\n")
        for index in 0..<(ProjectLimits.eagerIgnoredEntries + 1) { try fixture.write("vendor/dep\(index).js", "d\n") }
        try FileManager.default.createSymbolicLink(atPath: fixture.root + "/link", withDestinationPath: "/srv/elsewhere")
        let repository = try ProjectRepository.open(fixture.root, runner: fixture.runner)
        let tree = try repository.tree()
        let byPath = Dictionary(uniqueKeysWithValues: tree.entries.map { ($0.path, $0) })
        #expect(tree.entries.map(\.path) == [".gitignore", "build.log", "cache", "cache/one.js",
            "drafts", "drafts/deep", "drafts/deep/c.md", "link", "src", "src/a.ts", "src/b.ts", "vendor"])
        #expect(tree.truncated == false)
        #expect(byPath["src"]?.status == nil && byPath["src/a.ts"]?.status == nil && byPath["src/b.ts"]?.status == .new)
        #expect(byPath["drafts"]?.status == .new && byPath["drafts/deep/c.md"]?.status == .new)
        #expect(byPath["link"]?.kind == .link && byPath["link"]?.status == .new)
        #expect(byPath["build.log"]?.status == .ignored && byPath["cache/one.js"]?.status == .ignored)
        #expect(byPath["cache"]?.status == .ignored && byPath["cache"]?.json["lazy"] == nil)
        #expect(byPath["vendor"]?.status == .ignored && byPath["vendor"]?.json["lazy"] as? Bool == true)
        #expect(byPath["src/b.ts"]?.json["status"] as? String == "new")
        #expect(byPath["src/a.ts"]?.json["status"] == nil)

        // A lazy ignored folder loads its direct children on demand; every one is ignored and
        // a subdirectory is lazy again. The reader never follows a link out of the root.
        let children = try repository.children(of: "vendor")
        #expect(children.truncated == false && children.entries.count == ProjectLimits.eagerIgnoredEntries + 1)
        #expect(children.entries.first?.path == "vendor/dep0.js" && children.entries.allSatisfy { $0.status == .ignored && $0.lazy == false })
        #expect(throws: ProjectError.self) { try repository.children(of: "../x") }
        #expect(throws: ProjectError.self) { try repository.children(of: "link") }
        #expect(try repository.children(of: "src").entries.map(\.path) == ["src/a.ts", "src/b.ts"])
    }

    @Test func aLazyWalkGivesBackItsBudgetSoALaterSmallIgnoredFolderStaysEager() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.write(".gitignore", (0..<10).map { "big-\($0)/\n" }.joined() + "tiny/\n")
        try fixture.write("root.txt", "tracked\n")
        try fixture.commitAll("first")
        // Each big folder passes the per-folder bound, so its walk fails and it turns lazy; the
        // shared budget must come back whole from every failed walk, whatever the order.
        for folder in 0..<10 {
            for index in 0..<(ProjectLimits.eagerIgnoredEntries + 1) { try fixture.write("big-\(folder)/dep\(index).js", "x\n") }
        }
        try fixture.write("tiny/one.js", "x\n")
        let tree = try ProjectRepository.open(fixture.root, runner: fixture.runner).tree()
        let byPath = Dictionary(uniqueKeysWithValues: tree.entries.map { ($0.path, $0) })
        #expect((0..<10).allSatisfy { byPath["big-\($0)"]?.json["lazy"] as? Bool == true })
        #expect(byPath["tiny"]?.status == .ignored && byPath["tiny"]?.json["lazy"] == nil)
        #expect(byPath["tiny/one.js"]?.status == .ignored)
    }

    @Test func aTreeCutAtItsBoundKeepsTrackedEntriesOverIgnoredOnesThatSortEarlier() {
        let entries = [
            ProjectTreeEntry(path: "a", kind: .dir, status: .ignored, lazy: true),
            ProjectTreeEntry(path: "a/g1.js", kind: .file, status: .ignored),
            ProjectTreeEntry(path: "a/g2.js", kind: .file, status: .ignored),
            ProjectTreeEntry(path: "z", kind: .dir),
            ProjectTreeEntry(path: "z/kept0.ts", kind: .file),
            ProjectTreeEntry(path: "z/kept1.ts", kind: .file),
            ProjectTreeEntry(path: "z/kept2.ts", kind: .file),
        ]
        let capped = ProjectRepository.capped(entries, limit: 5)
        #expect(capped.map(\.path) == ["a", "z", "z/kept0.ts", "z/kept1.ts", "z/kept2.ts"])
        #expect(capped.last?.status == nil && capped.first?.status == .ignored)
        // With no ignored entries, the cut keeps the first entries of the tree order as before.
        let plain = ["b", "b/x", "c", "d"].map { ProjectTreeEntry(path: $0, kind: $0.contains("/") ? .file : .dir) }
        #expect(ProjectRepository.capped(plain, limit: 2).map(\.path) == ["b", "b/x"])
        // A listing of more tracked entries than the bound cuts the tracked entries themselves.
        let many = (0..<4).map { ProjectTreeEntry(path: "k\($0).ts", kind: .file) }
        #expect(ProjectRepository.capped(many + entries.prefix(2), limit: 3).map(\.path) == ["k0.ts", "k1.ts", "k2.ts"])
    }

    @Test func worktreeReadsNeverLeaveTheRoot() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let outside = FileManager.default.temporaryDirectory.appendingPathComponent("outside-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: outside) }
        try Data("secret".utf8).write(to: outside.appendingPathComponent("secret.txt"))
        try FileManager.default.createSymbolicLink(atPath: fixture.root + "/escape", withDestinationPath: outside.path)
        try FileManager.default.createSymbolicLink(atPath: fixture.root + "/link.txt", withDestinationPath: outside.path + "/secret.txt")
        let repository = try ProjectRepository.open(fixture.root, runner: fixture.runner)
        #expect(throws: ProjectError.self) { try repository.worktree("escape/secret.txt") }
        #expect(try repository.worktree("link.txt") == .link(outside.path + "/secret.txt"))
        #expect(throws: ProjectError.self) { try repository.worktree("../x") }
        try Data(count: ProjectLimits.fileBytes + 1).write(to: URL(fileURLWithPath: fixture.root + "/big.bin"))
        #expect(try repository.worktree("big.bin") == .tooLarge(ProjectLimits.fileBytes + 1))
    }

    @Test func folderWithoutGitWalksAndSkipsGitFolder() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("plain-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory.appendingPathComponent(".git"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("docs"), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: directory.appendingPathComponent("docs/a.md"))
        let repository = try ProjectRepository.open(directory.path, runner: GitRunner(executable: "/nonexistent/git"))
        #expect(repository.git == nil)
        #expect(repository.gitReason?.contains("not installed") == true)
        let tree = try repository.tree()
        #expect(tree.entries.map(\.path) == ["docs", "docs/a.md"])
        #expect(tree.entries[1].size == 1)
    }

    @Test func reviewedMarksAreBoundToDigests() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("reviewed-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ProjectReviewedStore(directory: directory, root: "/srv/project")
        try store.set(.uncommitted, path: "a", oldDigest: "sha256:1", newDigest: "sha256:2", reviewed: true)
        try store.set(.commit(idA), path: "a", oldDigest: "sha256:3", newDigest: "sha256:4", reviewed: true)
        #expect(store.items(for: .uncommitted).map(\.newDigest) == ["sha256:2"])
        try store.set(.uncommitted, path: "a", oldDigest: "sha256:1", newDigest: "sha256:2", reviewed: false)
        #expect(store.items(for: .uncommitted).isEmpty)
        #expect(store.items(for: .commit(idA)).count == 1)
    }

    @Test func gitCallsAreTerminatedAtTheDeadline() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("slow-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let script = directory.appendingPathComponent("git")
        try Data("#!/bin/sh\nexec sleep 20\n".utf8).write(to: script)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)
        let runner = GitRunner(executable: script.path, timeout: 0.5, home: directory.path)
        let started = Date()
        #expect(throws: ProjectError.gitTimeout) { try runner.run(root: directory.path, .showToplevel) }
        #expect(Date().timeIntervalSince(started) < 3)
    }

    @Test func repositoryRootResolvesMainWorktreeAndPlainFolder() throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try fixture.write("a.md", "# Title\n")
        try fixture.commitAll("initial")
        let mainRepo = try ProjectRepository.open(fixture.root, runner: fixture.runner)
        #expect(mainRepo.repositoryRoot == mainRepo.root)
        #expect(try GitRequest.gitCommonDir.arguments(root: mainRepo.root).suffix(3) == ["rev-parse", "--path-format=absolute", "--git-common-dir"])

        let linked = FileManager.default.temporaryDirectory.appendingPathComponent("linked-wt-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: linked) }
        try fixture.git("worktree", "add", "-b", "wt-branch", linked.path)
        let linkedRepo = try ProjectRepository.open(linked.path, runner: fixture.runner)
        #expect(linkedRepo.root != mainRepo.root)
        #expect(linkedRepo.repositoryRoot == mainRepo.root)

        let plain = FileManager.default.temporaryDirectory.appendingPathComponent("plain-root-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: plain) }
        let plainRepo = try ProjectRepository.open(plain.path, runner: fixture.runner)
        #expect(plainRepo.git == nil)
        #expect(plainRepo.repositoryRoot == plainRepo.root)

        #expect(ProjectPath.isMarkdown("docs/plan.md"))
        #expect(ProjectPath.isMarkdown("README.MARKDOWN"))
        #expect(ProjectPath.isMarkdown("notes.mdown"))
        #expect(ProjectPath.isMarkdown("draft.mkd"))
        #expect(!ProjectPath.isMarkdown("src/main.swift"))
        #expect(!ProjectPath.isMarkdown("notes.txt"))
    }
}

@Suite struct ProjectLineTests {
    @Test func carriageReturnLineFeedEndsEachLine() {
        #expect(ProjectDiff.lines("a\r\nb\r\n") == ["a\r", "b\r"])
        #expect(ProjectDiff.lines("a\nb") == ["a", "b"])
        #expect(ProjectDiff.lines("") == [])
    }
}
