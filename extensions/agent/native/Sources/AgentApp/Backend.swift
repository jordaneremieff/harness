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
        process.arguments = arguments
        process.currentDirectoryURL = URL(fileURLWithPath: launch.cwd, isDirectory: true)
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
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.ended(status) } }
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

    func stop() {
        try? input.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
    }

    private func receive(_ bytes: Data) {
        if bytes.isEmpty { return }
        for line in buffer.append(bytes) {
            switch BackendMessage.parse(line) {
            case .reply(let id, _, let json):
                waiting.removeValue(forKey: id)?.resume(returning: json)
            case .event(let json):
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

    private func ended(_ status: Int32) {
        exited = true
        output.fileHandleForReading.readabilityHandler = nil
        errors.fileHandleForReading.readabilityHandler = nil
        let failure = AppFailure(exitText(status))
        for continuation in waiting.values { continuation.resume(throwing: failure) }
        waiting.removeAll()
        onExit?(exitText(status))
    }

    private func exitText(_ status: Int32? = nil) -> String {
        let detail = lastError.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = status.map { " (exit \($0))" } ?? ""
        return "The agent backend ended\(code).\(detail.isEmpty ? "" : " " + detail)"
    }
}
