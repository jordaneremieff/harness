import Foundation
import MarkdownCore

/// `--project`: shows a project folder in a pane.
struct ProjectLaunch: Sendable {
    let store: String
    let origin: LaunchOrigin?
    let subject: ProjectSubject

    static let usage = "--project --surface pane --store <absolute directory> [--origin <JSON>] --root <absolute directory> [--view files|changes] [--path <relative path>] [--line <n>] [--compare uncommitted|staged|unstaged|commit:<rev>|range:<base>..<head>|branch:<base>...<head>]"

    enum Failure: Error, CustomStringConvertible {
        case invalid(String)
        var description: String { switch self { case .invalid(let text): text } }
    }

    static func parse(_ arguments: [String]) throws -> ProjectLaunch {
        let allowed: Set<String> = ["--surface", "--store", "--origin", "--root", "--view", "--path", "--line", "--compare"]
        var values: [String: String] = [:]
        var index = 0
        while index < arguments.count {
            let word = arguments[index]
            guard allowed.contains(word), values[word] == nil, index + 1 < arguments.count else { throw Failure.invalid(usage) }
            values[word] = arguments[index + 1]
            index += 2
        }
        func absolute(_ value: String?) -> String? {
            guard let value, value.hasPrefix("/"), value.utf8.count <= 4096, !value.utf8.contains(0) else { return nil }
            return value
        }
        guard values["--surface"] == "pane", let store = absolute(values["--store"]),
              let root = absolute(values["--root"]) else { throw Failure.invalid(usage) }
        var view = ProjectSubject.View.files
        if let text = values["--view"] {
            guard let parsed = ProjectSubject.View(rawValue: text) else { throw Failure.invalid(usage) }
            view = parsed
        }
        var compare: ProjectCompare?
        if let text = values["--compare"] {
            guard let parsed = ProjectCompare(argument: text) else { throw Failure.invalid("The comparison \(text) is invalid. \(usage)") }
            compare = parsed
            if values["--view"] == nil { view = .changes }
        }
        if let path = values["--path"], !ProjectPath.isValid(path) { throw Failure.invalid("The path must be relative to the root. \(usage)") }
        var line: Int?
        if let text = values["--line"] {
            guard let number = Int(text), number > 0 else { throw Failure.invalid(usage) }
            line = number
        }
        var origin: LaunchOrigin?
        if let json = values["--origin"] {
            guard json.utf8.count <= 8192, let decoded = try? JSONDecoder().decode(LaunchOrigin.self, from: Data(json.utf8)), decoded.isUsable else {
                throw Failure.invalid("The project launch origin is invalid.")
            }
            origin = decoded
        }
        let subject = ProjectSubject(root: root, view: view, path: values["--path"], line: line, compare: compare, compareDefault: compare == nil)
        return ProjectLaunch(store: store, origin: origin, subject: subject)
    }
}
