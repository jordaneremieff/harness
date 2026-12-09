import AppKit

// Entry point. `--pane`, `--editor` and `--project` show the reader over the terminal pane that runs
// the program. Without arguments, as from Finder, the reader says that it opens inside Rex and
// quits. The check flags render, verify or measure without user interaction and exit with a
// machine-readable result.
let launch = NativeLaunch.parse(Array(CommandLine.arguments.dropFirst()))
let mode = launch.mode
if case .usage(let message) = mode {
    FileHandle.standardError.write(Data("Markdown Reader: \(message)\n".utf8))
    exit(2)
}
let application = NSApplication.shared
let delegate = AppDelegate(mode: mode, livePath: launch.livePath)
application.delegate = delegate
application.setActivationPolicy(mode.isAccessory ? .accessory : .regular)
application.run()
