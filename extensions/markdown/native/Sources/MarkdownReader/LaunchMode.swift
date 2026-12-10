import Foundation
import MarkdownCore

struct NativeLaunch {
    let mode: LaunchMode
    let livePath: String?

    static func parse(_ input: [String]) -> Self {
        var arguments = input
        var livePath: String?
        if let index = arguments.firstIndex(of: "--live") {
            guard index + 1 < arguments.count, arguments[index + 1].hasPrefix("/"),
                  arguments.filter({ $0 == "--live" }).count == 1,
                  ["--pane", "--editor", "--project", "--library", "--ask-check", "--code-ask-check"].contains(arguments.first) else {
                return Self(mode: .usage("--live requires one private absolute configuration path with --pane, --editor, --project, --library, --ask-check or --code-ask-check"), livePath: nil)
            }
            livePath = arguments[index + 1]
            arguments.removeSubrange(index...index + 1)
        }
        return Self(mode: LaunchMode.parse(arguments), livePath: livePath)
    }
}

enum LaunchMode {
    /// A launch without arguments, as from Finder or the Dock. The reader opens only inside Rex
    /// panes, so this launch says so and quits.
    case direct
    case editor(EditorLaunch)
    /// Shows a project folder: its files and its changes.
    case project(ProjectLaunch)
    /// Shows the Library of one store.
    case library(LibraryLaunch)
    /// Shows one stored document in a reader window over the terminal pane that runs the
    /// program, for as long as the pane and the reader stay open.
    case pane(PaneTarget)

    enum PaneTarget: Sendable {
        struct Pin: Sendable {
            let revision: Int
            let digest: String
        }

        case document(store: String, document: String, pin: Pin?)
        case request(String)
    }

    private static let paneUsage = "--pane <open request.json> | --pane --store <store directory> [--revision <positive integer> --digest <sha256:digest>] <document ID>"
    /// Renders one document into a PNG image of the page. `review` names the revision to compare
    /// the document's revision with (`previous` for the one before it); the image then shows the
    /// comparison. `darkTheme` names the Catppuccin flavour of the dark appearance; `click` names a
    /// control, by CSS selector, that the export clicks before the capture, to show a menu or panel.
    /// `answer` names a Markdown file: the export asks about the document and shows that file's text
    /// as the agent's answer in the Ask card.
    case exportImage(input: String, output: String, width: Double, maxHeight: Double, appearance: String?, review: String?, darkTheme: String?, click: String?, answer: String?)
    /// Runs the fixed WebKit checks and prints one JSON report. `images` names a directory for
    /// the overflow grid's captures.
    case verify(output: String?, only: String?, images: String?)
    /// Runs the Read and Source journey with real events and writes one JSON report. `images`
    /// names a directory for PNG captures of the real page at each step.
    case sourceCheck(output: String?, images: String?)
    /// Runs the Files and Changes journey of the project page on temporary git repositories and
    /// writes one JSON report, with PNG captures in `images`. With `launchFile`, it instead opens
    /// each `--project` argument list that the file names, as startup does, and reports what the
    /// page shows.
    case projectCheck(output: String?, images: String?, launchFile: String?)
    /// Runs the Library journey on a scratch store with real events and writes one JSON report,
    /// with PNG captures in `images`.
    case libraryCheck(output: String?, images: String?)
    /// Opens one stored document offscreen as a live pane does, with the `--live` connection, and
    /// sends `text` from the Ask card with real key events. It reports what the card shows until the
    /// conversation answers or `seconds` pass.
    case askCheck(store: String, document: String, text: String, seconds: Double, output: String?)
    /// Opens a folder's uncommitted changes offscreen with the `--live` connection, asks about lines
    /// of a file and sends a batch of two comments, through real mouse, menu and key events.
    case codeAskCheck(CodeAskCheck)
    case usage(String)

    /// Check and pane modes show no Dock icon.
    var isAccessory: Bool {
        if case .direct = self { return false }
        return true
    }

    var isCheck: Bool {
        switch self {
        case .direct, .pane, .editor, .project, .library: false
        default: true
        }
    }

    var isPane: Bool {
        switch self {
        case .pane, .editor, .project, .library: true
        default: false
        }
    }

    static func parse(_ arguments: [String]) -> LaunchMode {
        guard let first = arguments.first else { return .direct }
        if first == "--editor" {
            do { return .editor(try EditorLaunch.parse(Array(arguments.dropFirst()))) }
            catch { return .usage(String(describing: error)) }
        }
        if first == "--project" {
            do { return .project(try ProjectLaunch.parse(Array(arguments.dropFirst()))) }
            catch { return .usage(String(describing: error)) }
        }
        if first == "--library" {
            guard let launch = LibraryLaunch.parse(Array(arguments.dropFirst())) else { return .usage(LibraryLaunch.usage) }
            return .library(launch)
        }
        var options: [String: String] = [:]
        var positional: [String] = []
        var index = 1
        while index < arguments.count {
            let argument = arguments[index]
            if argument.hasPrefix("--"), index + 1 < arguments.count {
                let key = String(argument.dropFirst(2))
                if first == "--pane", options[key] != nil { return .usage(paneUsage) }
                options[key] = arguments[index + 1]
                index += 2
            } else {
                positional.append(argument)
                index += 1
            }
        }
        switch first {
        case "--pane":
            guard positional.count == 1, let document = positional.first, !document.hasPrefix("--") else { return .usage(paneUsage) }
            if options.isEmpty { return .pane(.request(document)) }
            guard let store = options["store"] else { return .usage(paneUsage) }
            if options.count == 1 { return .pane(.document(store: store, document: document, pin: nil)) }
            if options.count == 3, let number = options["revision"], let revision = Int(number), revision > 0,
               let digest = options["digest"], digest.wholeMatch(of: /sha256:[a-f0-9]{64}/) != nil {
                return .pane(.document(store: store, document: document, pin: .init(revision: revision, digest: digest)))
            }
            return .usage(paneUsage)
        case "--export-image":
            guard let output = options["out"], let input = positional.first else {
                return .usage("--export-image --out <image.png> [--width 900] [--max-height 6000] [--appearance light|dark] [--dark-theme frappe|macchiato|mocha] [--review previous|n] [--click <selector>] [--answer <answer.md>] <file.md | open request>")
            }
            return .exportImage(
                input: input,
                output: output,
                width: options["width"].flatMap(Double.init) ?? 900,
                maxHeight: options["max-height"].flatMap(Double.init) ?? 6000,
                appearance: options["appearance"],
                review: options["review"],
                darkTheme: options["dark-theme"],
                click: options["click"],
                answer: options["answer"]
            )
        case "--ask-check":
            let usage = "--ask-check --store <store directory> --text <question> [--seconds 90] [--out report.json] --live <configuration> <document ID>"
            guard positional.count == 1, let document = positional.first, let store = options["store"], let text = options["text"],
                  !text.isEmpty, Set(options.keys).isSubset(of: ["store", "text", "seconds", "out"]) else { return .usage(usage) }
            let seconds = options["seconds"].map { Double($0) } ?? 90
            guard let seconds, seconds > 0, seconds <= 600 else { return .usage(usage) }
            return .askCheck(store: store, document: document, text: text, seconds: seconds, output: options["out"])
        case "--code-ask-check":
            guard positional.isEmpty, let check = CodeAskCheck(options: options) else { return .usage(CodeAskCheck.usage) }
            return .codeAskCheck(check)
        case "--verify":
            return .verify(output: options["out"], only: options["only"], images: options["images"])
        case "--source-check":
            guard Set(options.keys).isSubset(of: ["out", "images"]), positional.isEmpty else {
                return .usage("--source-check [--out report.json] [--images <directory>]")
            }
            return .sourceCheck(output: options["out"], images: options["images"])
        case "--project-check":
            guard Set(options.keys).isSubset(of: ["out", "images", "launch-file"]), positional.isEmpty else {
                return .usage("--project-check [--out report.json] [--images <directory>] [--launch-file <cases.json>]")
            }
            return .projectCheck(output: options["out"], images: options["images"], launchFile: options["launch-file"])
        case "--library-check":
            guard Set(options.keys).isSubset(of: ["out", "images"]), positional.isEmpty else {
                return .usage("--library-check [--out report.json] [--images <directory>]")
            }
            return .libraryCheck(output: options["out"], images: options["images"])
        default:
            // An unknown option is an error, so that a caller that expects a newer mode never
            // starts an older mode in its place.
            return .usage("unknown option \(first); options: --pane, --editor, --project, --library, --export-image, --verify, --source-check, --project-check, --library-check, --ask-check, --code-ask-check")
        }
    }
}

/// The arguments of `--code-ask-check`.
struct CodeAskCheck: Equatable, Sendable {
    static let usage = "--code-ask-check --root <git folder> --file <path> --lines <a-b> --text <question> --comment <text> [--seconds 90] [--out report.json] --live <configuration>"
    let root: String
    let file: String
    let lines: ClosedRange<Int>
    let text: String
    let comment: String
    let seconds: Double
    let output: String?

    init?(options: [String: String]) {
        guard Set(options.keys).isSubset(of: ["root", "file", "lines", "text", "comment", "seconds", "out"]),
              let root = options["root"], root.hasPrefix("/"), let file = options["file"], ProjectPath.isValid(file),
              let range = options["lines"]?.wholeMatch(of: /([1-9][0-9]*)-([1-9][0-9]*)/), let first = Int(range.1), let last = Int(range.2), first <= last,
              let text = options["text"], !text.isEmpty, let comment = options["comment"], !comment.isEmpty else { return nil }
        let seconds = options["seconds"].map { Double($0) } ?? 90
        guard let seconds, seconds > 0, seconds <= 600 else { return nil }
        self.root = root; self.file = file; lines = first...last; self.text = text; self.comment = comment
        self.seconds = seconds; output = options["out"]
    }
}
