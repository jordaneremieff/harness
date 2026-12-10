import Foundation

/// Fixed bounds of the project view. Each one has a sentence in the native README.
public enum ProjectLimits {
    /// Seconds that one git call may take before it is terminated.
    public static let gitSeconds = 5.0
    /// Bytes of output that one git listing may produce.
    public static let listingBytes = 64 * 1024 * 1024
    /// Entries of the file tree, directories included.
    public static let treeEntries = 50_000
    /// Ignored entries walked eagerly inside one collapsed ignored directory; larger ones load on demand.
    public static let eagerIgnoredEntries = 200
    /// Total ignored entries walked eagerly across all collapsed ignored directories in one listing.
    public static let eagerIgnoredTotal = 2_000
    /// Bytes of one shown or compared file.
    public static let fileBytes = 2 * 1024 * 1024
    /// Leading bytes searched for a NUL byte to tell a binary file.
    public static let binaryProbe = 8 * 1024
    /// Lines of one side of a file comparison.
    public static let diffLines = 20_000
    /// Changed files listed for one comparison.
    public static let changedFiles = 5_000
    /// Recent commits listed in the comparison picker.
    public static let logCount = 50
    /// Lines of both sides of one changed run, after the common start and end, that are aligned
    /// line by line. A larger run lists its old lines as removed and its new lines as added.
    public static let alignedLines = 8_000
    /// Files whose added and removed counts the changed-file list computes, and their bytes.
    public static let countedFiles = 300
    public static let countedBytes = 24 * 1024 * 1024
    /// Files of the comparison whose working-tree bytes are hashed to pair exact renames.
    public static let hashedFiles = 2_000
}

public enum ProjectError: Error, Equatable, CustomStringConvertible, Sendable {
    case gitTimeout
    case gitFailed(String)
    case gitUnavailable(String)
    case outputTooLarge
    case invalidRevision(String)
    case invalidPath(String)
    case outsideRoot(String)
    case notRepository
    case notFound(String)

    public var description: String {
        switch self {
        case .gitTimeout: "git did not answer in time"
        case .gitFailed(let detail): detail.isEmpty ? "git refused the request" : "git refused the request: \(detail)"
        case .gitUnavailable(let detail): "git is not available: \(detail)"
        case .outputTooLarge: "git produced more output than the reader accepts"
        case .invalidRevision(let value): "\(value) is not a revision name the reader accepts"
        case .invalidPath(let value): "\(value) is not a path inside the project"
        case .outsideRoot(let value): "\(value) leads outside the project"
        case .notRepository: "This folder is not in a git repository"
        case .notFound(let value): "\(value) does not exist on that side"
        }
    }
}

/// One read-only git request. Every request maps to one fixed argument list; nothing the person
/// or an agent types becomes an option, a pathspec or a command.
public enum GitRequest: Equatable, Sendable {
    case showToplevel
    case gitCommonDir
    /// `rev-parse --verify --end-of-options <x>^{commit}` for a typed name or a full id.
    case verifyCommit(String)
    case verifyHead
    case mergeBase(String, String)
    /// Recent commits, newest first. `revision` is a full id; nil starts at HEAD.
    case log(count: Int, revision: String?)
    /// Index against working tree.
    case diffFiles
    /// Tree against index.
    case diffIndexCached(String)
    /// Tree against working tree.
    case diffIndex(String)
    case diffTree(String, String)
    case untracked
    case ignored
    case indexEntries
    case tree(String)
    case catFile

    public static let executable = "/usr/bin/git"

    /// The environment of every call: no pager, no prompt, no optional locks, no lazy fetch of
    /// missing objects from a promisor remote, the C locale and a fixed search path. HOME stays
    /// so that git reads the person's own configuration, as any git command they run does.
    public static func environment(home: String? = ProcessInfo.processInfo.environment["HOME"]) -> [String: String] {
        var values = ["GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0", "GIT_PAGER": "cat", "GIT_NO_LAZY_FETCH": "1",
                      "LC_ALL": "C", "PATH": "/usr/bin:/bin"]
        if let home, home.hasPrefix("/") { values["HOME"] = home }
        return values
    }

    /// The prefix of every call: no pager, literal pathspecs, no file system monitor, no
    /// untracked cache, and the project root as the working directory.
    public static func prefix(root: String) -> [String] {
        ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-C", root]
    }

    public func arguments(root: String) throws -> [String] {
        guard root.hasPrefix("/"), !root.utf8.contains(0) else { throw ProjectError.invalidPath(root) }
        func id(_ value: String) throws -> String {
            guard GitRevision.isObjectId(value) else { throw ProjectError.invalidRevision(value) }
            return value
        }
        let tail: [String]
        switch self {
        case .showToplevel: tail = ["rev-parse", "--show-toplevel"]
        case .gitCommonDir: tail = ["rev-parse", "--path-format=absolute", "--git-common-dir"]
        case .verifyCommit(let name):
            guard GitRevision.isTyped(name) else { throw ProjectError.invalidRevision(name) }
            tail = ["rev-parse", "--verify", "--end-of-options", name + "^{commit}"]
        case .verifyHead: tail = ["rev-parse", "--verify", "--quiet", "HEAD"]
        case .mergeBase(let a, let b): tail = ["merge-base", try id(a), try id(b)]
        case .log(let count, let revision):
            guard (1...ProjectLimits.logCount).contains(count) else { throw ProjectError.invalidRevision(String(count)) }
            tail = ["log", "-n", String(count), "--no-show-signature", "--format=%H%x00%h%x00%P%x00%ct%x00%s", "-z"]
                + (try revision.map { [try id($0)] } ?? [])
        case .diffFiles: tail = ["diff-files", "-z", "--name-status", "--no-renames"]
        case .diffIndexCached(let tree): tail = ["diff-index", "-z", "--name-status", "--no-renames", "--cached", try id(tree)]
        case .diffIndex(let tree): tail = ["diff-index", "-z", "--name-status", "--no-renames", try id(tree)]
        case .diffTree(let a, let b): tail = ["diff-tree", "-z", "-r", "--name-status", "--no-renames", try id(a), try id(b)]
        case .untracked: tail = ["ls-files", "-z", "-o", "--exclude-standard"]
        case .ignored: tail = ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"]
        case .indexEntries: tail = ["ls-files", "-z", "-s"]
        case .tree(let tree): tail = ["ls-tree", "-r", "-z", "--full-tree", try id(tree)]
        case .catFile: tail = ["cat-file", "--batch"]
        }
        return Self.prefix(root: root) + tail
    }
}

public enum GitRevision {
    /// A revision name as a person or an agent types it: letters, digits and `._/@^~{}-`, at most
    /// 200 characters, not starting with `-`.
    public static func isTyped(_ value: String) -> Bool {
        !value.hasPrefix("-") && value.wholeMatch(of: /[A-Za-z0-9._\/@^~{}\-]{1,200}/) != nil
    }

    /// A full object id: 40 (SHA-1) or 64 (SHA-256) lowercase hexadecimal digits.
    public static func isObjectId(_ value: String) -> Bool {
        (value.utf8.count == 40 || value.utf8.count == 64) && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}

/// Receives the output of a git call as it arrives. It returns false to stop the call.
public protocol GitOutputSink: AnyObject {
    func receive(_ data: Data) -> Bool
}

/// Collects the output up to a byte limit.
public final class GitCollector: GitOutputSink {
    public private(set) var data = Data()
    public private(set) var overflow = false
    let limit: Int
    public init(limit: Int = ProjectLimits.listingBytes) { self.limit = limit }
    public func receive(_ chunk: Data) -> Bool {
        guard data.count + chunk.count <= limit else { overflow = true; return false }
        data.append(chunk)
        return true
    }
}

/// Runs `/usr/bin/git` with a fixed argument list, never through a shell, with a deadline.
public struct GitRunner: Sendable {
    public var executable: String
    public var timeout: Double
    public var home: String?

    public init(executable: String = GitRequest.executable, timeout: Double = ProjectLimits.gitSeconds,
                home: String? = ProcessInfo.processInfo.environment["HOME"]) {
        self.executable = executable; self.timeout = timeout; self.home = home
    }

    public var available: Bool { FileManager.default.isExecutableFile(atPath: executable) }

    /// Runs one request and returns its standard output. A nonzero status throws with the first
    /// line of standard error.
    public func run(root: String, _ request: GitRequest, input: Data? = nil) throws -> Data {
        let collector = GitCollector()
        try run(root: root, request, input: input, sink: collector)
        if collector.overflow { throw ProjectError.outputTooLarge }
        return collector.data
    }

    /// Runs one request and returns false when git ended with status 1 and printed nothing, which
    /// `rev-parse --verify --quiet` uses for a missing name.
    public func run(root: String, _ request: GitRequest, input: Data? = nil, sink: GitOutputSink) throws {
        let arguments = try request.arguments(root: root)
        guard available else { throw ProjectError.gitUnavailable("\(executable) is missing") }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = GitRequest.environment(home: home)
        process.currentDirectoryURL = URL(fileURLWithPath: "/")
        let output = Pipe(), errors = Pipe(), stdin = Pipe()
        process.standardOutput = output; process.standardError = errors
        process.standardInput = input == nil ? FileHandle.nullDevice : stdin
        let finished = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in finished.signal() }
        do { try process.run() } catch { throw ProjectError.gitUnavailable(error.localizedDescription) }
        let reading = DispatchGroup()
        // Only the output thread uses the sink until the call returns.
        nonisolated(unsafe) let receiver = sink
        let stopped = Locked(false)
        let errorText = Locked(Data())
        DispatchQueue.global(qos: .userInitiated).async(group: reading) {
            let handle = output.fileHandleForReading
            while true {
                let chunk = handle.availableData
                if chunk.isEmpty { break }
                if stopped.value { continue }
                if !receiver.receive(chunk) {
                    stopped.value = true
                    process.terminate()
                }
            }
        }
        DispatchQueue.global(qos: .userInitiated).async(group: reading) {
            let handle = errors.fileHandleForReading
            while true {
                let chunk = handle.availableData
                if chunk.isEmpty { break }
                errorText.mutate { if $0.count < 16384 { $0.append(chunk.prefix(16384 - $0.count)) } }
            }
        }
        if let input {
            DispatchQueue.global(qos: .userInitiated).async {
                let handle = stdin.fileHandleForWriting
                try? handle.write(contentsOf: input)
                try? handle.close()
            }
        }
        if finished.wait(timeout: .now() + timeout) == .timedOut {
            process.terminate()
            if finished.wait(timeout: .now() + 0.5) == .timedOut { kill(process.processIdentifier, SIGKILL); finished.wait() }
            _ = reading.wait(timeout: .now() + 1)
            throw ProjectError.gitTimeout
        }
        _ = reading.wait(timeout: .now() + 2)
        if stopped.value { return }
        guard process.terminationReason == .exit, process.terminationStatus == 0 else {
            let text = String(decoding: errorText.value, as: UTF8.self)
            let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
            if process.terminationStatus == 1, line.isEmpty, case .verifyHead = request { throw ProjectError.notFound("HEAD") }
            throw ProjectError.gitFailed(String(line.prefix(400)))
        }
    }
}

/// A value that the reading threads of one git call share.
final class Locked<Value>: @unchecked Sendable {
    private var stored: Value
    private let lock = NSLock()
    init(_ value: Value) { stored = value }
    var value: Value {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
    func mutate(_ change: (inout Value) -> Void) { lock.withLock { change(&stored) } }
}

/// Parsers of the NUL-separated listings. Paths are returned exactly as git wrote them.
public enum GitListing {
    static func fields(_ data: Data) -> [String] {
        var result: [String] = []
        var start = data.startIndex
        for index in data.indices where data[index] == 0 {
            result.append(String(decoding: data[start..<index], as: UTF8.self))
            start = data.index(after: index)
        }
        if start < data.endIndex { result.append(String(decoding: data[start...], as: UTF8.self)) }
        return result
    }

    /// `--name-status -z`: a status field, then a path field, for each entry.
    public static func nameStatus(_ data: Data) -> [(status: String, path: String)] {
        let parts = fields(data)
        var result: [(String, String)] = []
        var index = 0
        while index + 1 < parts.count {
            let status = String(parts[index].prefix(1))
            result.append((status, parts[index + 1]))
            index += 2
        }
        return result
    }

    /// `ls-files -z -s`: `<mode> <id> <stage>\t<path>`. A conflicted path keeps its stage 0 entry,
    /// else stage 2 (this side), else the first one listed.
    public static func indexEntries(_ data: Data) -> [String: (mode: String, id: String)] {
        var result: [String: (mode: String, id: String, stage: String)] = [:]
        for record in fields(data) {
            guard let tab = record.firstIndex(of: "\t") else { continue }
            let head = record[..<tab].split(separator: " ")
            guard head.count == 3 else { continue }
            let path = String(record[record.index(after: tab)...])
            let entry = (String(head[0]), String(head[1]), String(head[2]))
            let rank = ["0": 0, "2": 1]
            if let known = result[path], (rank[known.stage] ?? 2) <= (rank[entry.2] ?? 2) { continue }
            result[path] = entry
        }
        return result.mapValues { ($0.mode, $0.id) }
    }

    /// `ls-tree -r -z`: `<mode> <type> <id>\t<path>`.
    public static func treeEntries(_ data: Data) -> [String: (mode: String, id: String)] {
        var result: [String: (mode: String, id: String)] = [:]
        for record in fields(data) {
            guard let tab = record.firstIndex(of: "\t") else { continue }
            let head = record[..<tab].split(separator: " ")
            guard head.count == 3 else { continue }
            result[String(record[record.index(after: tab)...])] = (String(head[0]), String(head[2]))
        }
        return result
    }

    public static func paths(_ data: Data) -> [String] { fields(data).filter { !$0.isEmpty } }

    public struct Commit: Equatable, Sendable {
        public var id: String
        public var short: String
        public var parents: [String]
        public var time: Int
        public var subject: String
    }

    /// `log -z --format=%H%x00%h%x00%P%x00%ct%x00%s`: five fields for each commit.
    public static func log(_ data: Data) -> [Commit] {
        let parts = fields(data).map { $0.trimmingCharacters(in: .newlines) }
        var result: [Commit] = []
        var index = 0
        while index + 4 < parts.count {
            let id = parts[index]
            if GitRevision.isObjectId(id) {
                result.append(Commit(id: id, short: parts[index + 1], parents: parts[index + 2].split(separator: " ").map(String.init),
                                     time: Int(parts[index + 3]) ?? 0, subject: parts[index + 4]))
            }
            index += 5
        }
        return result
    }
}

/// Reads `cat-file --batch` output as it arrives. Blobs up to `limit` bytes are kept; a larger
/// one records only its size.
public final class GitBlobReader: GitOutputSink {
    public enum Blob: Equatable, Sendable {
        case bytes(Data)
        case tooLarge(Int)
        case missing
        case notBlob
    }
    public private(set) var blobs: [String: Blob] = [:]
    private var buffer = Data()
    private var pending: (id: String, size: Int, keep: Bool, type: String)?
    private var received = 0
    private let limit: Int
    private let totalLimit: Int

    public init(limit: Int = ProjectLimits.fileBytes, totalLimit: Int = ProjectLimits.listingBytes) {
        self.limit = limit; self.totalLimit = totalLimit
    }

    public func receive(_ chunk: Data) -> Bool {
        buffer.append(chunk)
        while true {
            if let current = pending {
                guard buffer.count >= current.size + 1 else {
                    if !current.keep, buffer.count > 0 {
                        // Skipped content need not stay in memory.
                        let drop = min(buffer.count, current.size)
                        buffer.removeFirst(drop)
                        pending = (current.id, current.size - drop, false, current.type)
                    }
                    return true
                }
                let content = buffer.prefix(current.size)
                if current.type != "blob" { blobs[current.id] = .notBlob }
                else if current.keep { blobs[current.id] = .bytes(Data(content)); received += current.size }
                else if blobs[current.id] == nil { blobs[current.id] = .tooLarge(current.size) }
                buffer.removeFirst(current.size + 1)
                pending = nil
                if received > totalLimit { return false }
                continue
            }
            guard let newline = buffer.firstIndex(of: 10) else { return buffer.count < 4096 }
            let header = String(decoding: buffer[buffer.startIndex..<newline], as: UTF8.self)
            buffer.removeSubrange(buffer.startIndex...newline)
            let parts = header.split(separator: " ")
            if parts.count == 2, parts[1] == "missing" { blobs[String(parts[0])] = .missing; continue }
            guard parts.count == 3, let size = Int(parts[2]), size >= 0 else { return false }
            let keep = size <= limit && parts[1] == "blob"
            pending = (String(parts[0]), size, keep, String(parts[1]))
            if !keep, blobs[String(parts[0])] == nil, parts[1] == "blob" { blobs[String(parts[0])] = .tooLarge(size) }
        }
    }

    /// The request lines for a set of ids.
    public static func input(_ ids: [String]) -> Data {
        Data(ids.filter(GitRevision.isObjectId).map { $0 + "\n" }.joined().utf8)
    }
}

extension ProjectError: LocalizedError {
    public var errorDescription: String? { description }
}
