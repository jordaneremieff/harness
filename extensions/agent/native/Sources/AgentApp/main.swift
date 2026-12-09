import AppKit
import NativePane

@MainActor
private final class Application: NSObject, NSApplicationDelegate {
    enum Mode {
        case pane(Backend.Launch)
        case check(Backend.Launch, script: URL, output: URL)
    }
    private let mode: Mode
    private var host: AgentHost?

    init(_ mode: Mode) { self.mode = mode }

    func applicationWillFinishLaunching(_ notification: Notification) {
        if case .pane = mode { NSApp.mainMenu = AgentHost.menu() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        switch mode {
        case .check(let launch, let script, let output):
            Task { await AgentCheck.run(launch: launch, script: script, output: output) }
        case .pane(let launch):
            do {
                guard let terminal = PaneTerminal() else { throw AppFailure("Open the Agent app in the terminal pane that launched it.") }
                let host = try AgentHost(terminal: terminal, backend: launch)
                self.host = host
                try host.start()
            } catch {
                FileHandle.standardError.write(Data("Agent app: \(error.localizedDescription)\n".utf8))
                exit(2)
            }
        }
    }
}

/// `--node <abs> --backend <abs> --owner <id> --cwd <abs> [--agent-dir <abs>]`, then for a check
/// `--check --script <abs> --out <abs>`.
private func parse(_ args: [String]) -> Application.Mode? {
    var values: [String: String] = [:]
    var environment: [String: String] = [:]
    var check = false
    var index = 0
    while index < args.count {
        let name = args[index]
        if name == "--check" { check = true; index += 1; continue }
        if name == "--env", index + 1 < args.count, let equals = args[index + 1].firstIndex(of: "="),
           args[index + 1].hasPrefix("PI_"), environment.count < 16 {
            environment[String(args[index + 1][..<equals])] = String(args[index + 1][args[index + 1].index(after: equals)...])
            index += 2
            continue
        }
        guard ["--node", "--backend", "--owner", "--cwd", "--agent-dir", "--sessions-dir", "--script", "--out"].contains(name),
              index + 1 < args.count, values[name] == nil else { return nil }
        values[name] = args[index + 1]
        index += 2
    }
    let absolute = ["--node", "--backend", "--cwd", "--agent-dir", "--sessions-dir", "--script", "--out"]
    guard absolute.allSatisfy({ values[$0].map { $0.hasPrefix("/") } ?? true }),
          let node = values["--node"], let script = values["--backend"], let owner = values["--owner"],
          let cwd = values["--cwd"], !owner.isEmpty else { return nil }
    let launch = Backend.Launch(node: node, script: script, owner: owner, cwd: cwd, agentDir: values["--agent-dir"], sessionsDir: values["--sessions-dir"], environment: environment)
    if check {
        guard let file = values["--script"], let out = values["--out"] else { return nil }
        return .check(launch, script: URL(fileURLWithPath: file), output: URL(fileURLWithPath: out, isDirectory: true))
    }
    return values["--script"] == nil && values["--out"] == nil ? .pane(launch) : nil
}

@MainActor
private func run() {
    guard let mode = parse(Array(CommandLine.arguments.dropFirst())) else {
        FileHandle.standardError.write(Data("Usage: AgentApp --node <path> --backend <path> --owner <session> --cwd <path> [--agent-dir <path>] [--sessions-dir <path>] [--env PI_NAME=value]... [--check --script <file.js> --out <directory>]\n".utf8))
        exit(2)
    }
    let app = NSApplication.shared
    let delegate = Application(mode)
    if case .check = mode { app.setActivationPolicy(.prohibited) } else { app.setActivationPolicy(.accessory) }
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
}

run()
