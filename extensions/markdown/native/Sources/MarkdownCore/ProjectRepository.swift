import CryptoKit
import Darwin
import Foundation

/// What a project comparison compares. Typed names stay as typed until `ProjectRepository`
/// resolves them to full ids.
public enum ProjectCompare: Equatable, Sendable {
    case uncommitted
    case staged
    case unstaged
    case commit(String)
    case range(String, String)
    case branch(String, String)

    public var kind: String {
        switch self {
        case .uncommitted: "uncommitted"
        case .staged: "staged"
        case .unstaged: "unstaged"
        case .commit: "commit"
        case .range: "range"
        case .branch: "branch"
        }
    }

    /// `uncommitted|staged|unstaged|commit:<rev>|range:<base>..<head>|branch:<base>...<head>`.
    public init?(argument: String) {
        switch argument {
        case "uncommitted": self = .uncommitted
        case "staged": self = .staged
        case "unstaged": self = .unstaged
        default:
            if argument.hasPrefix("commit:") {
                let rev = String(argument.dropFirst(7))
                guard GitRevision.isTyped(rev) else { return nil }
                self = .commit(rev)
            } else if argument.hasPrefix("branch:"), let split = argument.dropFirst(7).range(of: "...") {
                let rest = argument.dropFirst(7)
                let base = String(rest[..<split.lowerBound]), head = String(rest[split.upperBound...])
                guard GitRevision.isTyped(base), GitRevision.isTyped(head) else { return nil }
                self = .branch(base, head)
            } else if argument.hasPrefix("range:"), let split = argument.dropFirst(6).range(of: "..") {
                let rest = argument.dropFirst(6)
                let base = String(rest[..<split.lowerBound]), head = String(rest[split.upperBound...])
                guard GitRevision.isTyped(base), GitRevision.isTyped(head), !head.hasPrefix(".") else { return nil }
                self = .range(base, head)
            } else { return nil }
        }
    }

    public init?(json: Any?) {
        guard let fields = json as? [String: Any], let kind = fields["kind"] as? String else { return nil }
        func name(_ key: String) -> String? {
            guard let value = fields[key] as? String, GitRevision.isTyped(value) else { return nil }
            return value
        }
        switch kind {
        case "uncommitted": self = .uncommitted
        case "staged": self = .staged
        case "unstaged": self = .unstaged
        case "commit": guard let rev = name("rev") else { return nil }; self = .commit(rev)
        case "range": guard let base = name("base"), let head = name("head") else { return nil }; self = .range(base, head)
        case "branch": guard let base = name("base"), let head = name("head") else { return nil }; self = .branch(base, head)
        default: return nil
        }
    }

    public var json: [String: Any] {
        switch self {
        case .uncommitted, .staged, .unstaged: ["kind": kind]
        case .commit(let rev): ["kind": kind, "rev": rev]
        case .range(let base, let head), .branch(let base, let head): ["kind": kind, "base": base, "head": head]
        }
    }
}

/// The place a project shows: a root, a view, and optionally a file, a line and a comparison.
public struct ProjectSubject: Equatable, Sendable {
    public enum View: String, Sendable { case files, changes }
    public var root: String
    public var view: View
    public var path: String?
    public var line: Int?
    public var compare: ProjectCompare?
    /// True when the launch or navigation named no comparison; the page then falls back to the
    /// last commit if nothing is uncommitted.
    public var compareDefault: Bool

    public init(root: String, view: View = .files, path: String? = nil, line: Int? = nil, compare: ProjectCompare? = nil, compareDefault: Bool = false) {
        self.root = root; self.view = view; self.path = path; self.line = line; self.compare = compare; self.compareDefault = compareDefault
    }

    /// Reads a subject that a page or a navigation sent. The root must be absolute and every
    /// part valid; nothing is resolved here.
    public init?(json: Any?) {
        guard let fields = json as? [String: Any], let root = fields["root"] as? String, root.hasPrefix("/"),
              !root.utf8.contains(0), root.utf8.count <= 4096 else { return nil }
        let view = (fields["view"] as? String).flatMap(View.init) ?? .files
        if fields["view"] != nil, fields["view"] as? String != view.rawValue { return nil }
        var path: String?
        if let value = fields["path"] { guard let text = value as? String, ProjectPath.isValid(text) else { return nil }; path = text }
        var line: Int?
        if let value = fields["line"] { guard let number = value as? Int, number > 0 else { return nil }; line = number }
        var compare: ProjectCompare?
        if let value = fields["compare"] { guard let parsed = ProjectCompare(json: value) else { return nil }; compare = parsed }
        self.init(root: root, view: view, path: path, line: line, compare: compare, compareDefault: compare == nil)
    }

    public var json: [String: Any] {
        var result: [String: Any] = ["root": root, "view": view.rawValue]
        if let path { result["path"] = path }
        if let line, view == .files { result["line"] = line }
        if view == .changes { result["compare"] = (compare ?? .uncommitted).json }
        if compareDefault { result["compareDefault"] = true }
        return result
    }
}

public enum ProjectPath {
    /// A root-relative path: "/"-separated, not empty, no leading "/", no empty, "." or ".."
    /// component, no NUL, at most 4096 bytes.
    public static func isValid(_ path: String) -> Bool {
        guard !path.isEmpty, path.utf8.count <= 4096, !path.hasPrefix("/"), !path.utf8.contains(0) else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
    }

    /// Orders paths as a tree lists them: component by component.
    public static func treeOrder(_ a: String, _ b: String) -> Bool {
        var left = a.utf8.makeIterator(), right = b.utf8.makeIterator()
        while true {
            switch (left.next(), right.next()) {
            case (nil, nil): return false
            case (nil, _): return true
            case (_, nil): return false
            case (let x?, let y?):
                if x == y { continue }
                if x == 47 { return true }
                if y == 47 { return false }
                return x < y
            }
        }
    }

    /// Orders changed paths as the project page's tree shows them, so a listing cut at its limit
    /// keeps the first files of the tree: in each folder, folders before files, each by name
    /// without case or accents and with numbers in numeric order, then by bytes.
    public static func changeOrder(_ a: String, _ b: String) -> Bool {
        let left = a.split(separator: "/", omittingEmptySubsequences: false)
        let right = b.split(separator: "/", omittingEmptySubsequences: false)
        for index in 0..<min(left.count, right.count) {
            let leftFolder = index < left.count - 1, rightFolder = index < right.count - 1
            if leftFolder != rightFolder { return leftFolder }
            if left[index] == right[index] { continue }
            switch left[index].compare(right[index], options: [.caseInsensitive, .diacriticInsensitive, .numeric], locale: Self.english) {
            case .orderedAscending: return true
            case .orderedDescending: return false
            case .orderedSame: return left[index].utf8.lexicographicallyPrecedes(right[index].utf8)
            }
        }
        return false
    }
    private static let english = Locale(identifier: "en")

    /// The extensions that open as a Markdown document, in any letter case.
    public static func isMarkdown(_ path: String) -> Bool {
        let lower = path.lowercased()
        return [".md", ".markdown", ".mdown", ".mkd"].contains { lower.hasSuffix($0) }
    }

    /// The language key of a file: its lowercased extension, or a known file name.
    public static func language(_ path: String) -> String {
        let name = path.split(separator: "/").last.map(String.init) ?? path
        switch name.lowercased() {
        case "makefile", "gnumakefile": return "makefile"
        case "dockerfile": return "dockerfile"
        default: break
        }
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return "" }
        return name[name.index(after: dot)...].lowercased()
    }
}

/// One side of a comparison.
public enum ProjectSide: Equatable, Sendable {
    case empty
    case tree(String)
    case index
    case worktree

    public var kind: String {
        switch self {
        case .empty: "empty"
        case .tree: "commit"
        case .index: "index"
        case .worktree: "worktree"
        }
    }
}

public struct ProjectResolvedCompare: Equatable, Sendable {
    public var compare: ProjectCompare
    public var base: ProjectSide
    public var head: ProjectSide
    public var baseLabel: String
    public var headLabel: String
    /// The resolved form with full ids, as the live view reports it.
    public var resolved: ProjectCompare

    public var json: [String: Any] {
        func side(_ side: ProjectSide, _ label: String) -> [String: Any] {
            var result: [String: Any] = ["kind": side.kind, "label": label]
            if case .tree(let id) = side { result["id"] = id }
            return result
        }
        return ["base": side(base, baseLabel), "head": side(head, headLabel)]
    }
}

/// One changed file of a comparison.
public struct ProjectChange: Equatable, Sendable {
    public var path: String
    public var oldPath: String?
    /// A, M, D, R or T.
    public var status: String
    public var oldId: String?
    public var newId: String?
    public var added: Int?
    public var removed: Int?
    public var binary: Bool?

    public init(path: String, oldPath: String? = nil, status: String, oldId: String? = nil, newId: String? = nil) {
        self.path = path; self.oldPath = oldPath; self.status = status; self.oldId = oldId; self.newId = newId
    }

    public var json: [String: Any] {
        var result: [String: Any] = ["path": path, "status": status]
        if let oldPath { result["oldPath"] = oldPath }
        if let added { result["added"] = added }
        if let removed { result["removed"] = removed }
        if let binary { result["binary"] = binary }
        return result
    }
}

public struct ProjectComparison: Sendable {
    public var resolved: ProjectResolvedCompare
    public var files: [ProjectChange]
    public var truncated: Bool
    public var token: String
}

/// The bytes of one file on one side.
public enum ProjectContent: Equatable, Sendable {
    case bytes(Data)
    case tooLarge(Int)
    case missing
    /// A symbolic link, shown as its target text and never followed.
    case link(String)
    /// The side names an object that the repository does not hold locally, as in a partial
    /// clone. Lazy fetching is off, so it is not fetched.
    case unavailable
}

public struct ProjectFileView: Sendable {
    public enum State: String, Sendable { case text, binary, tooLarge, missing, unavailable }
    public var path: String
    public var absolute: String
    public var text: String?
    public var lines: Int?
    public var size: Int
    public var state: State
    public var language: String
    /// `sha256:` and the hex digest of the bytes, or empty for a side without a file.
    public var digest: String

    public var json: [String: Any] {
        var result: [String: Any] = ["path": path, "absolute": absolute, "size": size, "state": state.rawValue,
                                     "language": language, "digest": digest]
        if let text { result["text"] = text }
        if let lines { result["lines"] = lines }
        return result
    }
}

public struct ProjectTreeEntry: Equatable, Sendable {
    public enum Kind: String, Sendable { case file, dir, link }
    public enum Status: String, Sendable { case new, ignored }
    public var path: String
    public var kind: Kind
    public var size: Int?
    /// `.new` for an untracked entry that is not ignored, `.ignored` for a gitignored entry, nil for tracked.
    public var status: Status?
    /// True for an ignored directory whose entries load on demand when opened.
    public var lazy = false

    public init(path: String, kind: Kind, size: Int? = nil, status: Status? = nil, lazy: Bool = false) {
        self.path = path; self.kind = kind; self.size = size; self.status = status; self.lazy = lazy
    }

    public var json: [String: Any] {
        var result: [String: Any] = ["path": path, "kind": kind.rawValue]
        if let size { result["size"] = size }
        if let status { result["status"] = status.rawValue }
        if lazy { result["lazy"] = true }
        return result
    }
}

/// Read-only access to one project folder. Listings come from git plumbing with fixed argument
/// lists; file bytes come from `cat-file --batch` or from disk; comparisons run in process.
public struct ProjectRepository: Sendable {
    public struct GitState: Sendable {
        /// The repository's top directory, canonical.
        public var top: String
        /// The main worktree root for repository documents, canonical. For a submodule or when the
        /// common directory is not a `.git` folder, this equals `top`.
        public var mainRoot: String
        /// The project root relative to `top`, empty when they are the same.
        public var prefix: String
        public var head: GitListing.Commit?
    }

    public let root: String
    public let git: GitState?
    /// Why Changes is not available, when `git` is nil.
    public let gitReason: String?
    /// Main worktree root for `.pi/markdown/`, or `root` when the folder is not in a repository.
    public var repositoryRoot: String { git?.mainRoot ?? root }
    let runner: GitRunner

    public static func canonical(_ path: String) -> String? {
        guard path.hasPrefix("/"), let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        var info = stat()
        let value = String(cString: resolved)
        guard stat(value, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR else { return nil }
        return value
    }

    /// Canonical path of an existing regular file.
    public static func canonicalFile(_ path: String) -> String? {
        guard path.hasPrefix("/"), !path.utf8.contains(0), let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        var info = stat()
        let value = String(cString: resolved)
        guard stat(value, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return nil }
        return value
    }

    /// Opens a project folder. A folder outside any repository, or a machine without git, still
    /// opens; its Changes view says why it is not available.
    public static func open(_ root: String, runner: GitRunner = GitRunner()) throws -> ProjectRepository {
        guard let canonical = canonical(root) else { throw ProjectError.invalidPath(root) }
        guard runner.available else {
            return ProjectRepository(root: canonical, git: nil, gitReason: "git is not installed at \(runner.executable).", runner: runner)
        }
        let top: String
        do {
            let output = try runner.run(root: canonical, .showToplevel)
            let text = String(decoding: output, as: UTF8.self).trimmingCharacters(in: .newlines)
            guard let resolved = Self.canonical(text) else { throw ProjectError.notRepository }
            top = resolved
        } catch ProjectError.gitTimeout {
            return ProjectRepository(root: canonical, git: nil, gitReason: ProjectError.gitTimeout.description, runner: runner)
        } catch {
            return ProjectRepository(root: canonical, git: nil, gitReason: ProjectError.notRepository.description, runner: runner)
        }
        guard canonical == top || canonical.hasPrefix(top + "/") else {
            return ProjectRepository(root: canonical, git: nil, gitReason: ProjectError.notRepository.description, runner: runner)
        }
        let mainRoot = Self.resolveMainRoot(canonical: canonical, top: top, runner: runner)
        let prefix = canonical == top ? "" : String(canonical.dropFirst(top.count + 1))
        var repository = ProjectRepository(root: canonical, git: GitState(top: top, mainRoot: mainRoot, prefix: prefix, head: nil), gitReason: nil, runner: runner)
        if let id = try? repository.headId(), let commit = try? repository.commit(id) {
            repository = ProjectRepository(root: canonical, git: GitState(top: top, mainRoot: mainRoot, prefix: prefix, head: commit), gitReason: nil, runner: runner)
        }
        return repository
    }

    private static func resolveMainRoot(canonical: String, top: String, runner: GitRunner) -> String {
        guard let output = try? runner.run(root: canonical, .gitCommonDir) else { return top }
        let raw = String(decoding: output, as: UTF8.self).trimmingCharacters(in: .newlines)
        guard let commonDir = Self.canonical(raw) else { return top }
        guard (commonDir as NSString).lastPathComponent == ".git" else { return top }
        let parent = (commonDir as NSString).deletingLastPathComponent
        return Self.canonical(parent) ?? top
    }

    init(root: String, git: GitState?, gitReason: String?, runner: GitRunner) {
        self.root = root; self.git = git; self.gitReason = gitReason; self.runner = runner
    }

    // MARK: - Git calls

    func call(_ request: GitRequest, input: Data? = nil) throws -> Data {
        guard git != nil else { throw ProjectError.notRepository }
        return try runner.run(root: root, request, input: input)
    }

    /// A path that git wrote relative to the repository top, made relative to the project root.
    /// Paths outside the root and invalid paths are left out.
    func local(_ topPath: String) -> String? {
        guard let git else { return nil }
        let path: String
        if git.prefix.isEmpty { path = topPath }
        else {
            guard topPath.hasPrefix(git.prefix + "/") else { return nil }
            path = String(topPath.dropFirst(git.prefix.count + 1))
        }
        return ProjectPath.isValid(path) ? path : nil
    }

    func headId() throws -> String? {
        do {
            let id = String(decoding: try call(.verifyHead), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            return GitRevision.isObjectId(id) ? id : nil
        } catch ProjectError.notFound { return nil }
        catch ProjectError.gitFailed { return nil }
    }

    func resolve(_ name: String) throws -> String {
        guard GitRevision.isTyped(name) else { throw ProjectError.invalidRevision(name) }
        let output: Data
        do { output = try call(.verifyCommit(name)) }
        catch ProjectError.gitFailed { throw ProjectError.invalidRevision(name) }
        let id = String(decoding: output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard GitRevision.isObjectId(id) else { throw ProjectError.invalidRevision(name) }
        return id
    }

    func commit(_ id: String) throws -> GitListing.Commit? {
        try GitListing.log(call(.log(count: 1, revision: id))).first
    }

    public func log() throws -> [GitListing.Commit] {
        guard try headId() != nil else { return [] }
        return GitListing.log(try call(.log(count: ProjectLimits.logCount, revision: nil)))
    }

    /// The checked-out branch, read from the repository's HEAD file. Nil for a detached HEAD.
    public func branch() -> String? {
        guard let git else { return nil }
        var gitDirectory = git.top + "/.git"
        var info = stat()
        guard lstat(gitDirectory, &info) == 0 else { return nil }
        if (info.st_mode & S_IFMT) == S_IFREG {
            guard let text = try? String(contentsOfFile: gitDirectory, encoding: .utf8), text.hasPrefix("gitdir: ") else { return nil }
            let target = text.dropFirst(8).trimmingCharacters(in: .whitespacesAndNewlines)
            gitDirectory = target.hasPrefix("/") ? target : git.top + "/" + target
        }
        guard let handle = FileHandle(forReadingAtPath: gitDirectory + "/HEAD"),
              let data = try? handle.read(upToCount: 4096) else { return nil }
        try? handle.close()
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("ref: refs/heads/") else { return nil }
        let name = String(text.dropFirst(16))
        return GitRevision.isTyped(name) ? name : nil
    }

    /// `main`, else `master`, when it names a commit.
    public func defaultBase() -> String? {
        for name in ["main", "master"] where (try? resolve(name)) != nil { return name }
        return nil
    }

    func treeIds(_ id: String) throws -> [String: (mode: String, id: String)] {
        var result: [String: (mode: String, id: String)] = [:]
        for (path, entry) in GitListing.treeEntries(try call(.tree(id))) {
            if let local = local(path) { result[local] = entry }
        }
        return result
    }

    /// Index entries relative to the root. `ls-files` runs in the root and lists only its paths.
    func indexIds() throws -> [String: (mode: String, id: String)] {
        GitListing.indexEntries(try call(.indexEntries)).filter { ProjectPath.isValid($0.key) }
    }

    /// Runs independent calls at the same time and returns their results in order.
    static func parallel(_ work: [@Sendable () throws -> Data]) throws -> [Data] {
        let results = Locked([Result<Data, Error>?](repeating: nil, count: work.count))
        DispatchQueue.concurrentPerform(iterations: work.count) { index in
            let value = Result { try work[index]() }
            results.mutate { $0[index] = value }
        }
        return try results.value.map { try $0!.get() }
    }

    // MARK: - Comparisons

    public func resolve(_ compare: ProjectCompare) throws -> ProjectResolvedCompare {
        func short(_ id: String) -> String { String(id.prefix(7)) }
        switch compare {
        case .uncommitted, .staged, .unstaged:
            guard git != nil else { throw ProjectError.notRepository }
            let head = try headId()
            let base: ProjectSide = head.map { .tree($0) } ?? .empty
            switch compare {
            case .uncommitted: return .init(compare: compare, base: base, head: .worktree, baseLabel: "HEAD", headLabel: "Working tree", resolved: compare)
            case .staged: return .init(compare: compare, base: base, head: .index, baseLabel: "HEAD", headLabel: "Index", resolved: compare)
            default: return .init(compare: compare, base: .index, head: .worktree, baseLabel: "Index", headLabel: "Working tree", resolved: compare)
            }
        case .commit(let rev):
            let id = try resolve(rev)
            let parent = try commit(id)?.parents.first
            return .init(compare: compare, base: parent.map { .tree($0) } ?? .empty, head: .tree(id),
                         baseLabel: parent.map(short) ?? "Empty", headLabel: short(id), resolved: .commit(id))
        case .range(let a, let b):
            let base = try resolve(a), head = try resolve(b)
            return .init(compare: compare, base: .tree(base), head: .tree(head), baseLabel: short(base), headLabel: short(head), resolved: .range(base, head))
        case .branch(let a, let b):
            let base = try resolve(a), head = try resolve(b)
            let merge = String(decoding: try call(.mergeBase(base, head)), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard GitRevision.isObjectId(merge) else { throw ProjectError.gitFailed("\(a) and \(b) have no common commit") }
            return .init(compare: compare, base: .tree(merge), head: .tree(head),
                         baseLabel: GitRevision.isObjectId(a) ? short(a) : a, headLabel: GitRevision.isObjectId(b) ? short(b) : b, resolved: .branch(merge, head))
        }
    }

    /// The changed files of a comparison, with renames paired, sorted, bounded, with counts for
    /// the first files and the change token.
    public func compare(_ compare: ProjectCompare, counts: Bool = true) throws -> ProjectComparison {
        let resolved = try resolve(compare)
        var files = try listing(resolved)
        let truncated = files.count > ProjectLimits.changedFiles
        if truncated { files = Array(files.prefix(ProjectLimits.changedFiles)) }
        let token = token(files, resolved: resolved)
        if counts { fillCounts(&files, resolved: resolved) }
        return ProjectComparison(resolved: resolved, files: files, truncated: truncated, token: token)
    }

    public func token(_ compare: ProjectCompare) throws -> String {
        let resolved = try resolve(compare)
        let files = Array(try listing(resolved).prefix(ProjectLimits.changedFiles))
        return token(files, resolved: resolved)
    }

    func listing(_ resolved: ProjectResolvedCompare) throws -> [ProjectChange] {
        var changes: [ProjectChange] = []
        switch (resolved.base, resolved.head) {
        case (.tree(let tree), .worktree):
            let parts = try Self.parallel([{ try call(.diffIndex(tree)) }, { try call(.untracked) }, { try call(.tree(tree)) }])
            let old = GitListing.treeEntries(parts[2])
            for (status, path) in GitListing.nameStatus(parts[0]) {
                guard let local = local(path) else { continue }
                changes.append(ProjectChange(path: local, status: Self.status(status), oldId: old[path]?.id))
            }
            for path in GitListing.paths(parts[1]) where ProjectPath.isValid(path) {
                changes.append(ProjectChange(path: path, status: "A"))
            }
        case (.empty, .worktree):
            let parts = try Self.parallel([{ try call(.indexEntries) }, { try call(.untracked) }])
            for (path, _) in GitListing.indexEntries(parts[0]) where ProjectPath.isValid(path) {
                if case .missing = (try? worktree(path)) ?? .missing { continue }
                changes.append(ProjectChange(path: path, status: "A"))
            }
            for path in GitListing.paths(parts[1]) where ProjectPath.isValid(path) { changes.append(ProjectChange(path: path, status: "A")) }
        case (.tree(let tree), .index):
            let parts = try Self.parallel([{ try call(.diffIndexCached(tree)) }, { try call(.tree(tree)) }, { try call(.indexEntries) }])
            let old = GitListing.treeEntries(parts[1]), new = GitListing.indexEntries(parts[2])
            for (status, path) in GitListing.nameStatus(parts[0]) {
                guard let local = local(path) else { continue }
                changes.append(ProjectChange(path: local, status: Self.status(status), oldId: old[path]?.id, newId: new[local]?.id))
            }
        case (.empty, .index):
            for (path, entry) in try indexIds() { changes.append(ProjectChange(path: path, status: "A", newId: entry.id)) }
        case (.index, .worktree):
            let parts = try Self.parallel([{ try call(.diffFiles) }, { try call(.indexEntries) }])
            let old = GitListing.indexEntries(parts[1])
            var seen = Set<String>()
            for (status, path) in GitListing.nameStatus(parts[0]) {
                guard let local = local(path), seen.insert(local).inserted else { continue }
                changes.append(ProjectChange(path: local, status: Self.status(status), oldId: old[local]?.id))
            }
        case (.tree(let a), .tree(let b)):
            let parts = try Self.parallel([{ try call(.diffTree(a, b)) }, { try call(.tree(a)) }, { try call(.tree(b)) }])
            let old = GitListing.treeEntries(parts[1]), new = GitListing.treeEntries(parts[2])
            for (status, path) in GitListing.nameStatus(parts[0]) {
                guard let local = local(path) else { continue }
                changes.append(ProjectChange(path: local, status: Self.status(status), oldId: old[path]?.id, newId: new[path]?.id))
            }
        case (.empty, .tree(let b)):
            for (path, entry) in try treeIds(b) { changes.append(ProjectChange(path: path, status: "A", newId: entry.id)) }
        default:
            throw ProjectError.invalidRevision(resolved.compare.kind)
        }
        if resolved.head == .worktree { hashWorktreeAdditions(&changes) }
        changes = Self.pairRenames(changes)
        changes.sort { ProjectPath.changeOrder($0.path, $1.path) }
        return changes
    }

    /// Statuses that `--name-status` writes, in the five the view shows. A conflicted path is
    /// modified; a copy or an unknown status counts as modified.
    static func status(_ value: String) -> String {
        switch value {
        case "A", "D", "M", "T": value
        default: "M"
        }
    }

    /// Working-tree additions get the blob id of their bytes on disk when a removal could pair
    /// with them, so that an exact rename is found without asking git to read the file.
    func hashWorktreeAdditions(_ changes: inout [ProjectChange]) {
        let removedIds = Set(changes.compactMap { $0.status == "D" ? $0.oldId : nil })
        guard !removedIds.isEmpty else { return }
        let sha256 = removedIds.first.map { $0.utf8.count == 64 } ?? false
        var hashed = 0
        for index in changes.indices where changes[index].status == "A" && changes[index].newId == nil {
            guard hashed < ProjectLimits.hashedFiles else { break }
            hashed += 1
            guard case .bytes(let data) = (try? worktree(changes[index].path)) ?? .missing else { continue }
            changes[index].newId = Self.blobId(data, sha256: sha256)
        }
    }

    /// Git's object id of a blob with these bytes.
    public static func blobId(_ data: Data, sha256: Bool) -> String {
        let header = Data("blob \(data.count)\0".utf8)
        if sha256 {
            var hasher = SHA256(); hasher.update(data: header); hasher.update(data: data)
            return hex(hasher.finalize())
        }
        var hasher = Insecure.SHA1(); hasher.update(data: header); hasher.update(data: data)
        return hex(hasher.finalize())
    }

    static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
        let digits = Array("0123456789abcdef".utf8)
        var bytes: [UInt8] = []
        for byte in digest { bytes.append(digits[Int(byte >> 4)]); bytes.append(digits[Int(byte & 15)]) }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// Pairs a removed path with an added path whose blob ids are equal: an exact rename. Every
    /// other change stays a removal or an addition.
    public static func pairRenames(_ changes: [ProjectChange]) -> [ProjectChange] {
        var removed: [String: [Int]] = [:]
        for (index, change) in changes.enumerated() where change.status == "D" {
            if let id = change.oldId { removed[id, default: []].append(index) }
        }
        guard !removed.isEmpty else { return changes }
        var consumed = Set<Int>()
        var result: [ProjectChange] = []
        for change in changes where change.status == "A" {
            guard let id = change.newId, var candidates = removed[id], !candidates.isEmpty else { continue }
            let source = candidates.removeFirst()
            removed[id] = candidates
            consumed.insert(source)
            var renamed = change
            renamed.status = "R"; renamed.oldPath = changes[source].path; renamed.oldId = changes[source].oldId
            result.append(renamed)
        }
        let renamedPaths = Set(result.map(\.path))
        for (index, change) in changes.enumerated() where !consumed.contains(index) {
            if change.status == "A", renamedPaths.contains(change.path) { continue }
            result.append(change)
        }
        return result
    }

    /// The change token: a digest of the sorted (path, status, blob ids, and for a working-tree
    /// side the size and modification time) of every listed file.
    func token(_ files: [ProjectChange], resolved: ProjectResolvedCompare) -> String {
        var lines: [String] = []
        for file in files {
            var line = [file.path, file.oldPath ?? "", file.status, file.oldId ?? "", file.newId ?? ""]
            if resolved.head == .worktree || resolved.base == .worktree {
                var info = stat()
                if lstat(root + "/" + file.path, &info) == 0 {
                    line.append("\(info.st_size):\(info.st_mtimespec.tv_sec).\(info.st_mtimespec.tv_nsec)")
                } else { line.append("absent") }
            }
            lines.append(line.joined(separator: "\0"))
        }
        lines.sort()
        let header = "\(resolved.resolved.json["kind"] ?? ""):\(resolved.base):\(resolved.head)\n"
        return Digest.sha256(Data((header + lines.joined(separator: "\n")).utf8))
    }

    /// Fills the added and removed counts of the first files, as far as the bounds allow.
    func fillCounts(_ files: inout [ProjectChange], resolved: ProjectResolvedCompare) {
        var ids: [String] = []
        for file in files.prefix(ProjectLimits.countedFiles) {
            if let id = file.oldId, file.status != "A" { ids.append(id) }
            if let id = file.newId, file.status != "D", resolved.head != .worktree { ids.append(id) }
        }
        var blobs: [String: GitBlobReader.Blob] = [:]
        if !ids.isEmpty {
            let reader = GitBlobReader(limit: ProjectLimits.fileBytes, totalLimit: ProjectLimits.countedBytes)
            try? runner.run(root: root, .catFile, input: GitBlobReader.input(Array(Set(ids))), sink: reader)
            blobs = reader.blobs
        }
        var budget = ProjectLimits.countedBytes
        for index in files.indices.prefix(ProjectLimits.countedFiles) {
            let file = files[index]
            func side(_ id: String?, worktreePath: String?) -> ProjectContent? {
                if let worktreePath { return try? worktree(worktreePath) }
                guard let id else { return .missing }
                switch blobs[id] {
                case .bytes(let data): return .bytes(data)
                case .tooLarge(let size): return .tooLarge(size)
                default: return nil
                }
            }
            let old: ProjectContent? = file.status == "A" ? .missing : (resolved.base == .worktree ? side(nil, worktreePath: file.oldPath ?? file.path) : side(file.oldId, worktreePath: nil))
            let new: ProjectContent? = file.status == "D" ? .missing : (resolved.head == .worktree ? side(nil, worktreePath: file.path) : side(file.newId, worktreePath: nil))
            guard let old, let new else { continue }
            let size = old.byteCount + new.byteCount
            guard size <= budget else { break }
            budget -= size
            let diff = ProjectDiff.compare(old: old, new: new, context: 0)
            switch diff.state {
            case .binary: files[index].binary = true
            case .text, .eolOnly:
                files[index].added = diff.added; files[index].removed = diff.removed
                if file.status == "A" || file.status == "D" || diff.state == .text { files[index].binary = false }
            case .tooLarge, .unavailable: break
            }
        }
    }

    // MARK: - Files

    /// Reads a file of the working tree. The final component is never followed: a symbolic link
    /// returns its target text. A path whose folders lead outside the root is refused.
    public func worktree(_ path: String) throws -> ProjectContent {
        guard ProjectPath.isValid(path) else { throw ProjectError.invalidPath(path) }
        let absolute = root + "/" + path
        let parent = (absolute as NSString).deletingLastPathComponent
        guard let resolved = Self.canonical(parent) else { return .missing }
        guard resolved == root || resolved.hasPrefix(root + "/") else { throw ProjectError.outsideRoot(path) }
        let file = resolved + "/" + (absolute as NSString).lastPathComponent
        var info = stat()
        guard lstat(file, &info) == 0 else { return .missing }
        switch info.st_mode & S_IFMT {
        case S_IFLNK:
            var buffer = [CChar](repeating: 0, count: 4097)
            let count = readlink(file, &buffer, 4096)
            guard count >= 0 else { return .missing }
            return .link(String(decoding: buffer.prefix(count).map { UInt8(bitPattern: $0) }, as: UTF8.self))
        case S_IFREG:
            guard info.st_size <= Int64(ProjectLimits.fileBytes) else { return .tooLarge(Int(info.st_size)) }
            let descriptor = Darwin.open(file, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
            guard descriptor >= 0 else { return .missing }
            let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
            let data = try handle.read(upToCount: ProjectLimits.fileBytes + 1) ?? Data()
            if data.count > ProjectLimits.fileBytes { return .tooLarge(data.count) }
            return .bytes(data)
        default:
            return .missing
        }
    }

    func blob(_ id: String) throws -> ProjectContent {
        let reader = GitBlobReader()
        try runner.run(root: root, .catFile, input: GitBlobReader.input([id]), sink: reader)
        switch reader.blobs[id] {
        case .bytes(let data): return .bytes(data)
        case .tooLarge(let size): return .tooLarge(size)
        case .missing: return .unavailable
        default: return .missing
        }
    }

    /// The bytes of a file on one side. `ids` is a listing of that side when the caller has one.
    public func content(_ path: String, side: ProjectSide) throws -> ProjectContent {
        guard ProjectPath.isValid(path) else { throw ProjectError.invalidPath(path) }
        switch side {
        case .empty: return .missing
        case .worktree: return try worktree(path)
        case .index:
            guard let entry = try indexIds()[path] else { return .missing }
            return try sideEntry(entry)
        case .tree(let id):
            guard let entry = try treeIds(id)[path] else { return .missing }
            return try sideEntry(entry)
        }
    }

    func sideEntry(_ entry: (mode: String, id: String)) throws -> ProjectContent {
        if entry.mode == "160000" { return .missing }
        let content = try blob(entry.id)
        if entry.mode == "120000", case .bytes(let data) = content { return .link(String(decoding: data, as: UTF8.self)) }
        return content
    }

    /// One file for the Files view. `side` is `head`, `index`, `worktree` or a full commit id.
    public func file(_ path: String, side: String = "worktree") throws -> ProjectFileView {
        let resolvedSide: ProjectSide
        switch side {
        case "worktree": resolvedSide = .worktree
        case "index": resolvedSide = .index
        case "head":
            guard let head = try headId() else { resolvedSide = .empty; break }
            resolvedSide = .tree(head)
        default:
            guard GitRevision.isObjectId(side) else { throw ProjectError.invalidRevision(side) }
            resolvedSide = .tree(try resolve(side))
        }
        let content = try content(path, side: resolvedSide)
        return Self.view(path: path, absolute: root + "/" + path, content: content)
    }

    static func view(path: String, absolute: String, content: ProjectContent) -> ProjectFileView {
        let language = ProjectPath.language(path)
        switch content {
        case .missing:
            return ProjectFileView(path: path, absolute: absolute, size: 0, state: .missing, language: language, digest: "")
        case .unavailable:
            return ProjectFileView(path: path, absolute: absolute, size: 0, state: .unavailable, language: language, digest: "")
        case .tooLarge(let size):
            return ProjectFileView(path: path, absolute: absolute, size: size, state: .tooLarge, language: language,
                                   digest: Digest.sha256(Data("too large \(size)".utf8)))
        case .link(let target):
            return ProjectFileView(path: path, absolute: absolute, text: target, lines: 1, size: target.utf8.count, state: .text,
                                   language: "", digest: Digest.sha256(Data(target.utf8)))
        case .bytes(let data):
            let digest = Digest.sha256(data)
            guard let text = ProjectDiff.text(data) else {
                return ProjectFileView(path: path, absolute: absolute, size: data.count, state: .binary, language: language, digest: digest)
            }
            return ProjectFileView(path: path, absolute: absolute, text: text, lines: ProjectDiff.lines(text).count, size: data.count,
                                   state: .text, language: language, digest: digest)
        }
    }

    /// The file tree: tracked, untracked and gitignored entries with their folders, or a walk of
    /// the folder without git. Small collapsed ignored directories are walked eagerly so their
    /// files are immediately filterable; large ones are marked lazy and expanded on demand.
    public func tree() throws -> (entries: [ProjectTreeEntry], truncated: Bool) {
        var entries: [ProjectTreeEntry] = []
        var truncated = false
        if git != nil {
            enum FolderState: Int { case tracked = 0, new = 1, ignored = 2 }
            var folders: [String: FolderState] = [:]
            func addFolders(_ path: String, state: FolderState) {
                var parent = path
                while let slash = parent.lastIndex(of: "/") {
                    parent = String(parent[..<slash])
                    if let known = folders[parent], known.rawValue <= state.rawValue { break }
                    folders[parent] = state
                }
            }
            let parts = try Self.parallel([{ try call(.indexEntries) }, { try call(.untracked) }, { try call(.ignored) }])
            let index = GitListing.indexEntries(parts[0]).filter { ProjectPath.isValid($0.key) }
            var seen = Set<String>()
            for (path, entry) in index {
                seen.insert(path)
                addFolders(path, state: .tracked)
                let kind: ProjectTreeEntry.Kind = entry.mode == "120000" ? .link : entry.mode == "160000" ? .dir : .file
                entries.append(ProjectTreeEntry(path: path, kind: kind))
            }
            // Untracked files that are not ignored. A nested repository is listed with a final "/".
            for listed in GitListing.paths(parts[1]) {
                let folder = listed.hasSuffix("/")
                let path = folder ? String(listed.dropLast()) : listed
                guard ProjectPath.isValid(path), seen.insert(path).inserted else { continue }
                addFolders(path, state: .new)
                var kind: ProjectTreeEntry.Kind = folder ? .dir : .file
                var info = stat()
                if !folder, lstat(root + "/" + path, &info) == 0, (info.st_mode & S_IFMT) == S_IFLNK { kind = .link }
                entries.append(ProjectTreeEntry(path: path, kind: kind, status: .new))
            }
            // Ignored files and collapsed ignored directories.
            var ignoredDirs: [String] = []
            for listed in GitListing.paths(parts[2]) {
                if listed.hasSuffix("/") {
                    let path = String(listed.dropLast())
                    guard ProjectPath.isValid(path) else { continue }
                    addFolders(path, state: .ignored)
                    ignoredDirs.append(path)
                    continue
                }
                guard ProjectPath.isValid(listed), seen.insert(listed).inserted else { continue }
                addFolders(listed, state: .ignored)
                var info = stat()
                guard lstat(root + "/" + listed, &info) == 0 else { continue }
                let kind: ProjectTreeEntry.Kind = (info.st_mode & S_IFMT) == S_IFLNK ? .link : .file
                let size = (info.st_mode & S_IFMT) == S_IFREG ? Int(info.st_size) : nil
                entries.append(ProjectTreeEntry(path: listed, kind: kind, size: size, status: .ignored))
            }
            var eagerBudget = min(ProjectLimits.eagerIgnoredTotal, max(0, ProjectLimits.treeEntries - entries.count))
            for path in ignoredDirs {
                // Skip directories that git already descended into (another entry has this path as ancestor).
                if folders[path] != nil { continue }
                guard seen.insert(path).inserted else { continue }
                var info = stat()
                guard lstat(root + "/" + path, &info) == 0 else { continue }
                if (info.st_mode & S_IFMT) == S_IFLNK {
                    entries.append(ProjectTreeEntry(path: path, kind: .link, status: .ignored))
                    continue
                }
                guard (info.st_mode & S_IFMT) == S_IFDIR else { continue }
                if let walked = walkIgnored(path, limit: ProjectLimits.eagerIgnoredEntries, budget: &eagerBudget) {
                    entries.append(ProjectTreeEntry(path: path, kind: .dir, status: .ignored))
                    for entry in walked where seen.insert(entry.path).inserted {
                        entries.append(entry)
                    }
                } else {
                    entries.append(ProjectTreeEntry(path: path, kind: .dir, status: .ignored, lazy: true))
                }
            }
            for (folder, state) in folders where !seen.contains(folder) {
                let status: ProjectTreeEntry.Status? = state == .tracked ? nil : (state == .new ? .new : .ignored)
                entries.append(ProjectTreeEntry(path: folder, kind: .dir, status: status))
            }
        } else {
            (entries, truncated) = Self.walk(root)
        }
        entries.sort { ProjectPath.treeOrder($0.path, $1.path) }
        if entries.count > ProjectLimits.treeEntries {
            entries = Self.capped(entries, limit: ProjectLimits.treeEntries)
            truncated = true
        }
        return (entries, truncated)
    }

    /// The entries of a listing past the tree bound: tracked and untracked entries and their
    /// folders stay, whatever their place in the order, and ignored entries fill the rest in tree
    /// order, so ignored folders that sort first cannot evict tracked files.
    static func capped(_ entries: [ProjectTreeEntry], limit: Int) -> [ProjectTreeEntry] {
        let kept = entries.filter { $0.status != .ignored }
        let ignored = entries.filter { $0.status == .ignored }
        let out = kept.count > limit ? Array(kept.prefix(limit)) : kept + Array(ignored.prefix(limit - kept.count))
        return out.sorted { ProjectPath.treeOrder($0.path, $1.path) }
    }

    /// Direct children of one directory under the root, for expanding a lazy ignored directory.
    /// Every path component must be a real directory inside the root; symlinks are never followed.
    public func children(of path: String) throws -> (entries: [ProjectTreeEntry], truncated: Bool) {
        let absolute = try containedDirectory(path)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: absolute)) ?? []
        var entries: [ProjectTreeEntry] = []
        var truncated = false
        let status: ProjectTreeEntry.Status? = git != nil ? .ignored : nil
        for name in names.sorted() where name != ".git" {
            let child = path + "/" + name
            guard ProjectPath.isValid(child) else { continue }
            guard entries.count < ProjectLimits.treeEntries else { truncated = true; break }
            var info = stat()
            guard lstat(root + "/" + child, &info) == 0 else { continue }
            switch info.st_mode & S_IFMT {
            case S_IFDIR: entries.append(ProjectTreeEntry(path: child, kind: .dir, status: status, lazy: true))
            case S_IFLNK: entries.append(ProjectTreeEntry(path: child, kind: .link, status: status))
            case S_IFREG: entries.append(ProjectTreeEntry(path: child, kind: .file, size: Int(info.st_size), status: status))
            default: continue
            }
        }
        entries.sort { ProjectPath.treeOrder($0.path, $1.path) }
        return (entries, truncated)
    }

    /// Verifies that `path` resolves through real directories only and stays strictly inside `root`.
    private func containedDirectory(_ path: String) throws -> String {
        guard ProjectPath.isValid(path) else { throw ProjectError.invalidPath(path) }
        var current = root
        for part in path.split(separator: "/") {
            current += "/" + part
            var info = stat()
            guard lstat(current, &info) == 0 else { throw ProjectError.notFound(path) }
            if (info.st_mode & S_IFMT) == S_IFLNK { throw ProjectError.outsideRoot(path) }
            guard (info.st_mode & S_IFMT) == S_IFDIR else { throw ProjectError.invalidPath(path) }
        }
        guard let resolved = Self.canonical(current), resolved.hasPrefix(root + "/") else {
            throw ProjectError.outsideRoot(path)
        }
        return resolved
    }

    /// Walks one collapsed ignored directory up to `limit` entries and the shared `budget`.
    /// Returns nil when either bound is exceeded so the caller marks the directory lazy instead,
    /// and gives back the budget it took: whatever the order of the folders, a later small ignored
    /// directory is still walked eagerly.
    private func walkIgnored(_ folder: String, limit: Int, budget: inout Int) -> [ProjectTreeEntry]? {
        guard limit > 0, budget > 0, (try? containedDirectory(folder)) != nil else { return nil }
        let start = budget
        var entries: [ProjectTreeEntry] = []
        var pending = [folder]
        while let current = pending.popLast() {
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: root + "/" + current) else { continue }
            for name in names.sorted() where name != ".git" {
                let child = current + "/" + name
                guard ProjectPath.isValid(child) else { continue }
                guard budget > 0, entries.count < limit else { budget = start; return nil }
                budget -= 1
                var info = stat()
                guard lstat(root + "/" + child, &info) == 0 else { continue }
                switch info.st_mode & S_IFMT {
                case S_IFDIR:
                    entries.append(ProjectTreeEntry(path: child, kind: .dir, status: .ignored))
                    pending.append(child)
                case S_IFLNK:
                    entries.append(ProjectTreeEntry(path: child, kind: .link, status: .ignored))
                case S_IFREG:
                    entries.append(ProjectTreeEntry(path: child, kind: .file, size: Int(info.st_size), status: .ignored))
                default: continue
                }
            }
        }
        return entries
    }

    /// Lists a folder without git: `.git` is skipped, links are listed and not followed, and the
    /// walk stops at the entry bound.
    static func walk(_ root: String) -> ([ProjectTreeEntry], Bool) {
        var entries: [ProjectTreeEntry] = []
        var pending = [""]
        while let folder = pending.popLast() {
            let absolute = folder.isEmpty ? root : root + "/" + folder
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: absolute) else { continue }
            for name in names.sorted() where name != ".git" {
                let path = folder.isEmpty ? name : folder + "/" + name
                guard ProjectPath.isValid(path) else { continue }
                guard entries.count < ProjectLimits.treeEntries else { return (entries, true) }
                var info = stat()
                guard lstat(root + "/" + path, &info) == 0 else { continue }
                switch info.st_mode & S_IFMT {
                case S_IFDIR: entries.append(ProjectTreeEntry(path: path, kind: .dir)); pending.append(path)
                case S_IFLNK: entries.append(ProjectTreeEntry(path: path, kind: .link))
                case S_IFREG: entries.append(ProjectTreeEntry(path: path, kind: .file, size: Int(info.st_size)))
                default: continue
                }
            }
        }
        return (entries, false)
    }

    // MARK: - Differences

    /// The unified difference of one file of a comparison.
    public func diff(_ resolved: ProjectResolvedCompare, path: String, oldPath: String?, context: Int?) throws -> ProjectDiff.Result {
        let old = try content(oldPath ?? path, side: resolved.base)
        let new = try content(path, side: resolved.head)
        var result = ProjectDiff.compare(old: old, new: new, context: context)
        result.language = ProjectPath.language(path)
        return result
    }
}

extension ProjectContent {
    var byteCount: Int {
        switch self {
        case .bytes(let data): data.count
        case .link(let text): text.utf8.count
        case .tooLarge(let size): size
        case .missing, .unavailable: 0
        }
    }

    var digest: String {
        switch self {
        case .bytes(let data): Digest.sha256(data)
        case .link(let text): Digest.sha256(Data(text.utf8))
        case .tooLarge(let size): Digest.sha256(Data("too large \(size)".utf8))
        case .missing, .unavailable: ""
        }
    }
}

/// The exact line difference of two versions of a file, with word marks on replaced lines.
public enum ProjectDiff {
    public struct Row: Equatable, Sendable {
        public enum Kind: String, Sendable { case context, removed, added, gap }
        public var kind: Kind
        public var old: Int?
        public var new: Int?
        public var text: String
        /// UTF-16 ranges of the words that the other side lacks.
        public var words: [[Int]]
        public var count: Int?

        public var json: [String: Any] {
            var result: [String: Any] = ["kind": kind.rawValue, "text": text]
            if let old { result["old"] = old }
            if let new { result["new"] = new }
            if !words.isEmpty { result["words"] = words }
            if let count { result["count"] = count }
            return result
        }
    }

    public struct Hunk: Equatable, Sendable {
        public var rowIndex: Int
        public var header: String
    }

    public enum State: String, Sendable { case text, binary, tooLarge, eolOnly, unavailable }

    public struct Result: Sendable {
        public var rows: [Row]
        public var hunks: [Hunk]
        public var language: String
        public var oldDigest: String
        public var newDigest: String
        public var state: State
        public var added: Int
        public var removed: Int

        public var json: [String: Any] {
            ["rows": rows.map(\.json), "hunks": hunks.map { ["rowIndex": $0.rowIndex, "header": $0.header] },
             "language": language, "oldDigest": oldDigest, "newDigest": newDigest, "state": state.rawValue]
        }
    }

    /// The text of file bytes, or nil for a binary file: a NUL byte in the first bytes, or bytes
    /// that are not UTF-8.
    public static func text(_ data: Data) -> String? {
        if data.prefix(ProjectLimits.binaryProbe).contains(0) { return nil }
        return String(validating: data, as: UTF8.self)
    }

    /// Lines without their line feed. A carriage return stays part of its line, so that the
    /// comparison stays exact.
    public static func lines(_ text: String) -> [String] {
        // Split on the line-feed byte: a Swift Character joins CR LF, so a Character split misses it.
        var lines = text.utf8.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false).map { String(decoding: $0, as: UTF8.self) }
        if lines.last == "" { lines.removeLast() }
        return lines
    }

    public static func compare(old: ProjectContent, new: ProjectContent, context: Int?) -> Result {
        var result = Result(rows: [], hunks: [], language: "", oldDigest: old.digest, newDigest: new.digest, state: .text, added: 0, removed: 0)
        if old == .unavailable || new == .unavailable { result.state = .unavailable; return result }
        func text(_ content: ProjectContent) -> String?? {
            switch content {
            case .missing: return .some("")
            case .link(let target): return .some(target + "\n")
            case .tooLarge, .unavailable: return nil
            case .bytes(let data): return .some(Self.text(data))
            }
        }
        guard let oldText = text(old), let newText = text(new) else { result.state = .tooLarge; return result }
        guard let oldText, let newText else { result.state = .binary; return result }
        let oldLines = lines(oldText), newLines = lines(newText)
        guard oldLines.count <= ProjectLimits.diffLines, newLines.count <= ProjectLimits.diffLines else { result.state = .tooLarge; return result }
        if oldText.utf8.elementsEqual(newText.utf8) { return result }
        if oldText.replacingOccurrences(of: "\r\n", with: "\n").utf8.elementsEqual(newText.replacingOccurrences(of: "\r\n", with: "\n").utf8) {
            result.state = .eolOnly
            return result
        }
        let full = rows(old: oldLines, new: newLines)
        result.added = full.count(where: { $0.kind == .added })
        result.removed = full.count(where: { $0.kind == .removed })
        let shown = context.map { collapse(full, context: $0) } ?? full
        result.rows = shown
        result.hunks = hunks(shown, context: context ?? 3)
        return result
    }

    /// Every line of both versions, aligned, with word marks on each replaced run.
    static func rows(old: [String], new: [String]) -> [Row] {
        var interned: [String: Int] = [:]
        func identifier(_ text: String) -> Int {
            if let known = interned[text] { return known }
            interned[text] = interned.count
            return interned.count - 1
        }
        let changes = SequenceChanges.compute(old.map(identifier), new.map(identifier), limit: ProjectLimits.alignedLines)
        var rows: [Row] = []
        var i = 0, j = 0
        while i < old.count || j < new.count {
            if i < old.count, j < new.count, !changes.removed[i], !changes.inserted[j] {
                rows.append(Row(kind: .context, old: i + 1, new: j + 1, text: display(new[j]), words: [], count: nil))
                i += 1; j += 1
                continue
            }
            let removedFrom = i
            while i < old.count, changes.removed[i] { i += 1 }
            let addedFrom = j
            while j < new.count, changes.inserted[j] { j += 1 }
            guard i > removedFrom || j > addedFrom else { break }
            var removedRows = (removedFrom..<i).map { DiffRow.line(.removed, base: $0 + 1, target: nil, text: old[$0]) }
            var addedRows = (addedFrom..<j).map { DiffRow.line(.added, base: nil, target: $0 + 1, text: new[$0]) }
            if changes.aligned, !removedRows.isEmpty, !addedRows.isEmpty {
                RevisionDiff.markWords(&removedRows, &addedRows, limit: RevisionDiff.Bounds.standard.wordElements)
            }
            rows += removedRows.map { row($0, .removed) }
            rows += addedRows.map { row($0, .added) }
        }
        return rows
    }

    /// A line as the page shows it: without the carriage return of a CRLF line ending.
    static func display(_ line: String) -> String {
        line.hasSuffix("\r") ? String(line.dropLast()) : line
    }

    static func row(_ source: DiffRow, _ kind: Row.Kind) -> Row {
        var words: [[Int]] = []
        var offset = 0
        let text = display(source.text)
        let limit = text.utf16.count
        for segment in source.segments {
            let length = segment.text.utf16.count
            if segment.changed, offset < limit { words.append([offset, min(offset + length, limit)]) }
            offset += length
        }
        return Row(kind: kind, old: source.baseLine, new: source.targetLine, text: text, words: words, count: nil)
    }

    /// Replaces each run of unchanged lines longer than the context on both sides of a change
    /// with a gap row. A gap names its first hidden old and new line and how many it hides.
    static func collapse(_ rows: [Row], context: Int) -> [Row] {
        var result: [Row] = []
        var index = 0
        while index < rows.count {
            guard rows[index].kind == .context else { result.append(rows[index]); index += 1; continue }
            var end = index
            while end < rows.count, rows[end].kind == .context { end += 1 }
            let head = index == 0 ? 0 : context
            let tail = end == rows.count ? 0 : context
            let count = end - index
            if count > head + tail {
                result += rows[index..<(index + head)]
                let first = rows[index + head]
                result.append(Row(kind: .gap, old: first.old, new: first.new, text: "", words: [], count: count - head - tail))
                result += rows[(end - tail)..<end]
            } else {
                result += rows[index..<end]
            }
            index = end
        }
        return result
    }

    /// Groups of changes, each with up to `context` unchanged lines around it. Changes closer
    /// than twice the context share a hunk; a gap row always ends one.
    static func hunks(_ rows: [Row], context: Int) -> [Hunk] {
        var result: [Hunk] = []
        var index = 0
        var floor = 0
        while index < rows.count {
            guard rows[index].kind == .removed || rows[index].kind == .added else {
                if rows[index].kind == .gap { floor = index + 1 }
                index += 1
                continue
            }
            var start = index
            while start > floor, start > index - context, rows[start - 1].kind == .context { start -= 1 }
            var end = index
            var scan = index
            while scan < rows.count {
                if rows[scan].kind == .removed || rows[scan].kind == .added { end = scan; scan += 1; continue }
                guard rows[scan].kind == .context else { break }
                var next = scan
                while next < rows.count, rows[next].kind == .context { next += 1 }
                if next < rows.count, rows[next].kind != .gap, next - scan <= 2 * context { scan = next; continue }
                break
            }
            var last = end
            while last + 1 < rows.count, last < end + context, rows[last + 1].kind == .context { last += 1 }
            let slice = rows[start...last]
            let oldNumbers = slice.compactMap { $0.kind == .added ? nil : $0.old }
            let newNumbers = slice.compactMap { $0.kind == .removed ? nil : $0.new }
            let oldStart = oldNumbers.first ?? previousOld(rows, before: start)
            let newStart = newNumbers.first ?? previousNew(rows, before: start)
            result.append(Hunk(rowIndex: start, header: "@@ -\(oldStart),\(oldNumbers.count) +\(newStart),\(newNumbers.count) @@"))
            floor = last + 1
            index = last + 1
        }
        return result
    }

    private static func previousOld(_ rows: [Row], before index: Int) -> Int {
        rows[..<index].last(where: { $0.old != nil && $0.kind != .gap })?.old ?? 0
    }

    private static func previousNew(_ rows: [Row], before index: Int) -> Int {
        rows[..<index].last(where: { $0.new != nil && $0.kind != .gap })?.new ?? 0
    }
}

/// The Reviewed marks of one project: per comparison and path, bound to the two digests. Kept in
/// one JSON file, written atomically, with at most `limit` items.
public struct ProjectReviewedStore: Sendable {
    public static let limit = 5_000
    public let file: URL

    public init(directory: URL, root: String) {
        file = directory.appendingPathComponent("Projects", isDirectory: true)
            .appendingPathComponent(String(Digest.sha256(Data(root.utf8)).dropFirst(7)), isDirectory: true)
            .appendingPathComponent("reviewed.json")
    }

    public struct Item: Codable, Equatable, Sendable {
        public var compare: String
        public var path: String
        public var oldDigest: String
        public var newDigest: String
    }

    /// The key of a comparison: its kind and resolved ids.
    public static func key(_ compare: ProjectCompare) -> String {
        switch compare {
        case .uncommitted, .staged, .unstaged: compare.kind
        case .commit(let rev): "commit:" + rev
        case .range(let a, let b): "range:" + a + ".." + b
        case .branch(let a, let b): "branch:" + a + "..." + b
        }
    }

    public func items() -> [Item] {
        guard let data = try? FileAccess.readRegularFile(file, limit: 8 * 1024 * 1024, missing: .notFound("reviewed.json")),
              let items = try? JSONDecoder().decode([Item].self, from: data) else { return [] }
        return items
    }

    public func items(for compare: ProjectCompare) -> [Item] {
        let key = Self.key(compare)
        return items().filter { $0.compare == key }
    }

    /// Sets or clears one mark. A newer mark of the same comparison and path replaces the older
    /// one; the oldest marks go first beyond the limit.
    public func set(_ compare: ProjectCompare, path: String, oldDigest: String, newDigest: String, reviewed: Bool) throws {
        let key = Self.key(compare)
        var all = items().filter { !($0.compare == key && $0.path == path) }
        if reviewed { all.append(Item(compare: key, path: path, oldDigest: oldDigest, newDigest: newDigest)) }
        if all.count > Self.limit { all.removeFirst(all.count - Self.limit) }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(all).write(to: file, options: .atomic)
    }
}
