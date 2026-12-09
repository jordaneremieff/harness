import AgentAppCore
import Foundation

struct AppFailure: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

/// The Agent extension's backend as a child process: one JSON line per request on stdin, one per
/// reply or event on stdout. The child ends with the app, because its stdin closes.
@MainActor
final class Backend {
    struct Launch {
        let node: String
        let script: String
        let owner: String
        let cwd: String
        let agentDir: String?
        let sessionsDir: String?
        /// The Rex pane that opened the app, as captured by Pi; panes an extension view opens go beside it.
        var origin: String? = nil
        /// Settings of the opening Pi process, which the float's login shell does not carry.
        var environment: [String: String] = [:]
    }

    var onEvent: ((String) -> Void)?
    var onExit: ((String) -> Void)?
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let errors = Pipe()
    private var buffer = LineBuffer()
    private var nextId = 1
    private var waiting: [Int: CheckedContinuation<String, Error>] = [:]
    private var lastError = ""
    private var exited = false

    init(_ launch: Launch) {
        process.executableURL = URL(fileURLWithPath: launch.node)
        var arguments = [launch.script, "--owner", launch.owner, "--cwd", launch.cwd]
        if let agentDir = launch.agentDir { arguments += ["--agent-dir", agentDir] }
        if let sessionsDir = launch.sessionsDir { arguments += ["--sessions-dir", sessionsDir] }
        if let origin = launch.origin { arguments += ["--origin", origin] }
        process.arguments = arguments
        process.currentDirectoryURL = URL(fileURLWithPath: launch.cwd, isDirectory: true)
        process.environment = ProcessInfo.processInfo.environment.merging(launch.environment) { _, given in given }
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
    }

    func start() throws {
        // The main queue keeps chunks in arrival order, which separate tasks would not.
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.receive(bytes) } }
        }
        errors.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.diagnose(bytes) } }
        }
        process.terminationHandler = { [weak self] process in
            let status = process.terminationStatus
            let signalled = process.terminationReason == .uncaughtSignal
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.ended(status, signalled: signalled) } }
        }
        try process.run()
    }

    /// Send one request; the answer is the backend's exact reply line, so the page parses it itself.
    func request(_ op: String, _ fields: [String: Any]) async throws -> String {
        guard !exited else { throw AppFailure(exitText()) }
        let id = nextId
        nextId += 1
        var message = fields
        message["id"] = id
        message["op"] = op
        var line = try JSONSerialization.data(withJSONObject: message)
        line.append(0x0A)
        return try await withCheckedThrowingContinuation { continuation in
            waiting[id] = continuation
            do { try input.fileHandleForWriting.write(contentsOf: line) }
            catch {
                waiting[id] = nil
                continuation.resume(throwing: AppFailure("The agent backend stopped accepting requests."))
            }
        }
    }

    /// Close the backend's input. Requests it already admitted, such as a start, finish before it
    /// exits; `done` runs at its exit, or after `grace`, when the process is terminated.
    func stop(grace: TimeInterval = 0, done: (() -> Void)? = nil) {
        try? input.fileHandleForWriting.close()
        guard process.isRunning else { done?(); return }
        if grace <= 0 { process.terminate(); done?(); return }
        onExit = { _ in done?() }
        DispatchQueue.main.asyncAfter(deadline: .now() + grace) { [weak self] in
            guard let self, self.process.isRunning else { return }
            self.process.terminate()
        }
    }

    private func receive(_ bytes: Data) {
        if bytes.isEmpty { return }
        for line in buffer.append(bytes) {
            switch BackendMessage.parse(line) {
            case .reply(let id, _, let json):
                waiting.removeValue(forKey: id)?.resume(returning: json)
            case .event(let json):
                onEvent?(json)
            case .refused(let json):
                // The refused request cannot be matched to its waiter, so every waiter gets the refusal.
                let failure = AppFailure("The agent backend could not read a request.")
                for continuation in waiting.values { continuation.resume(throwing: failure) }
                waiting.removeAll()
                onEvent?(json)
            case nil:
                continue
            }
        }
    }

    private func diagnose(_ bytes: Data) {
        guard !bytes.isEmpty else { return }
        lastError = String(String(decoding: bytes, as: UTF8.self).suffix(600))
        FileHandle.standardError.write(bytes)
    }

    private func ended(_ status: Int32, signalled: Bool = false) {
        exited = true
        output.fileHandleForReading.readabilityHandler = nil
        errors.fileHandleForReading.readabilityHandler = nil
        let text = exitText(status, signalled: signalled)
        let failure = AppFailure(text)
        for continuation in waiting.values { continuation.resume(throwing: failure) }
        waiting.removeAll()
        onExit?(text)
    }

    private func exitText(_ status: Int32? = nil, signalled: Bool = false) -> String {
        let detail = lastError.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = status.map { signalled ? " (signal \($0))" : " (exit \($0))" } ?? ""
        return "The agent backend ended\(code).\(detail.isEmpty ? "" : " " + detail)"
    }
}
