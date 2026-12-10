import CoreFoundation
import Foundation
import MarkdownCore

/// The Explorer's mirrored state per pane, shared by the document page and the project page.
public struct ExplorerState: Equatable, Sendable {
    public enum Section: String, Sendable, CaseIterable {
        case files, changes, library, contents
    }

    public struct Files: Equatable, Sendable {
        public var filter: String
        public var toggled: [String]
        public var collapsed: [String]
        public var loaded: [String]

        public init(filter: String = "", toggled: [String] = [], collapsed: [String] = [], loaded: [String] = []) {
            self.filter = filter; self.toggled = toggled; self.collapsed = collapsed; self.loaded = loaded
        }
    }

    public struct Changes: Equatable, Sendable {
        public var compare: ProjectCompare?
        public var filter: String
        public var toggled: [String]
        public var collapsed: [String]

        public init(compare: ProjectCompare? = nil, filter: String = "", toggled: [String] = [], collapsed: [String] = []) {
            self.compare = compare; self.filter = filter; self.toggled = toggled; self.collapsed = collapsed
        }
    }

    public struct Library: Equatable, Sendable {
        public enum Scope: String, Sendable, CaseIterable {
            case inbox, kept, drafts, repository, trash
        }
        public enum Sort: String, Sendable, CaseIterable {
            case updated, read
        }

        public var scope: Scope
        public var sort: Sort
        public var filter: String
        public var selected: [String]

        public init(scope: Scope = .inbox, sort: Sort = .updated, filter: String = "", selected: [String] = []) {
            self.scope = scope; self.sort = sort; self.filter = filter; self.selected = selected
        }
    }

    public var open: Bool
    public var width: Double
    public var section: Section
    public var files: Files
    public var changes: Changes
    public var library: Library

    public init(open: Bool = true, width: Double = 240, section: Section = .files,
                files: Files = Files(), changes: Changes = Changes(), library: Library = Library()) {
        self.open = open; self.width = width; self.section = section
        self.files = files; self.changes = changes; self.library = library
    }

    public init(json: [String: Any]) throws {
        guard Set(json.keys) == ["open", "width", "section", "files", "changes", "library"] else {
            throw ReaderBridgeError.invalid("explorer")
        }
        guard let openValue = json["open"] as? NSNumber, CFGetTypeID(openValue) == CFBooleanGetTypeID() else {
            throw ReaderBridgeError.invalid("open")
        }
        guard let widthNumber = json["width"] as? NSNumber, CFGetTypeID(widthNumber) != CFBooleanGetTypeID() else {
            throw ReaderBridgeError.invalid("width")
        }
        let width = widthNumber.doubleValue
        guard width.isFinite, width >= 0, width <= 4096 else { throw ReaderBridgeError.invalid("width") }
        guard let sectionName = json["section"] as? String, let section = Section(rawValue: sectionName) else {
            throw ReaderBridgeError.invalid("section")
        }
        guard let filesObject = json["files"] as? [String: Any],
              Set(filesObject.keys) == ["filter", "toggled", "collapsed", "loaded"] else {
            throw ReaderBridgeError.invalid("files")
        }
        let filesFilter = try Self.filterString(filesObject["filter"], key: "files.filter")
        let filesToggled = try Self.pathList(filesObject["toggled"], key: "files.toggled")
        let filesCollapsed = try Self.pathList(filesObject["collapsed"], key: "files.collapsed")
        let filesLoaded = try Self.pathList(filesObject["loaded"], key: "files.loaded")

        guard let changesObject = json["changes"] as? [String: Any],
              Set(changesObject.keys) == ["compare", "filter", "toggled", "collapsed"] else {
            throw ReaderBridgeError.invalid("changes")
        }
        let compare: ProjectCompare?
        if changesObject["compare"] is NSNull {
            compare = nil
        } else {
            guard let parsed = ProjectCompare(json: changesObject["compare"]) else {
                throw ReaderBridgeError.invalid("changes.compare")
            }
            compare = parsed
        }
        let changesFilter = try Self.filterString(changesObject["filter"], key: "changes.filter")
        let changesToggled = try Self.pathList(changesObject["toggled"], key: "changes.toggled")
        let changesCollapsed = try Self.pathList(changesObject["collapsed"], key: "changes.collapsed")

        guard let libraryObject = json["library"] as? [String: Any],
              Set(libraryObject.keys) == ["scope", "sort", "filter", "selected"] else {
            throw ReaderBridgeError.invalid("library")
        }
        guard let scopeName = libraryObject["scope"] as? String, let scope = Library.Scope(rawValue: scopeName) else {
            throw ReaderBridgeError.invalid("library.scope")
        }
        guard let sortName = libraryObject["sort"] as? String, let sort = Library.Sort(rawValue: sortName) else {
            throw ReaderBridgeError.invalid("library.sort")
        }
        let libraryFilter = try Self.filterString(libraryObject["filter"], key: "library.filter")
        let librarySelected = try Self.selectionList(libraryObject["selected"], key: "library.selected")

        self.init(
            open: openValue.boolValue,
            width: width,
            section: section,
            files: Files(filter: filesFilter, toggled: filesToggled, collapsed: filesCollapsed, loaded: filesLoaded),
            changes: Changes(compare: compare, filter: changesFilter, toggled: changesToggled, collapsed: changesCollapsed),
            library: Library(scope: scope, sort: sort, filter: libraryFilter, selected: librarySelected)
        )
    }

    public var json: [String: Any] {
        [
            "open": open,
            "width": width,
            "section": section.rawValue,
            "files": [
                "filter": files.filter,
                "toggled": files.toggled,
                "collapsed": files.collapsed,
                "loaded": files.loaded,
            ] as [String: Any],
            "changes": [
                "compare": changes.compare?.json ?? NSNull(),
                "filter": changes.filter,
                "toggled": changes.toggled,
                "collapsed": changes.collapsed,
            ] as [String: Any],
            "library": [
                "scope": library.scope.rawValue,
                "sort": library.sort.rawValue,
                "filter": library.filter,
                "selected": library.selected,
            ] as [String: Any],
        ]
    }

    private static func filterString(_ value: Any?, key: String) throws -> String {
        guard let text = value as? String, text.utf8.count <= 4096 else { throw ReaderBridgeError.invalid(key) }
        return text
    }

    private static func pathList(_ value: Any?, key: String) throws -> [String] {
        guard let items = value as? [Any], items.count <= ProjectLimits.treeEntries else { throw ReaderBridgeError.invalid(key) }
        var result: [String] = []
        result.reserveCapacity(items.count)
        for item in items {
            guard let path = item as? String, ProjectPath.isValid(path) else { throw ReaderBridgeError.invalid(key) }
            result.append(path)
        }
        return result
    }

    private static func selectionList(_ value: Any?, key: String) throws -> [String] {
        guard let items = value as? [Any], items.count <= 5_000 else { throw ReaderBridgeError.invalid(key) }
        var result: [String] = []
        result.reserveCapacity(items.count)
        for item in items {
            guard let text = item as? String, !text.isEmpty, text.utf8.count <= 8192 else {
                throw ReaderBridgeError.invalid(key)
            }
            result.append(text)
        }
        return result
    }
}
