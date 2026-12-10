import AppKit
import EditorFeature
import MarkdownCore
import NativePane
import ReaderFeature

/// The pane's window and the surface in it, for the menu commands of the key window.
@MainActor
final class WindowManager {
    let state: ReadingStateStore
    let platform: ReaderPlatform
    /// The process's one page zoom, shared by every reader page.
    let zoom: PageZoom
    private var models: [ObjectIdentifier: ReaderModel] = [:]
    private var surfaces: [ObjectIdentifier: ReaderSurface] = [:]
    private var editors: [ObjectIdentifier: EditorWorkspace] = [:]

    init(state: ReadingStateStore, platform: ReaderPlatform, zoom: PageZoom) {
        self.state = state; self.platform = platform; self.zoom = zoom
    }

    /// The unified pane container of the key window, when it has one.
    var keyContainer: PaneContainer? {
        guard let window = NSApp.keyWindow ?? NSApp.mainWindow else { return nil }
        return Self.container(in: window)
    }

    static func container(in window: NSWindow) -> PaneContainer? {
        if let container = window.contentView as? PaneContainer { return container }
        for view in window.contentView?.subviews ?? [] {
            if let container = view as? PaneContainer { return container }
        }
        return nil
    }

    /// While the project page is shown, document-only commands have no document surface to act on.
    var keySurface: ReaderSurface? {
        guard let window = NSApp.keyWindow ?? NSApp.mainWindow else { return nil }
        if let container = Self.container(in: window) { return container.showingProject ? nil : container.document }
        return surfaces[ObjectIdentifier(window)] ?? window.contentView?.subviews.compactMap { $0 as? ReaderSurface }.first
    }

    var keyEditor: EditorWorkspace? {
        keySurface?.workspace ?? NSApp.keyWindow.flatMap { editors[ObjectIdentifier($0)] }
    }

    var keyModel: ReaderModel? {
        keySurface?.model ?? (NSApp.keyWindow ?? NSApp.mainWindow).flatMap { models[ObjectIdentifier($0)] }
    }

    func adopt(_ window: NSWindow, model: ReaderModel) {
        models[ObjectIdentifier(window)] = model
        register(window)
    }

    func adoptEditor(_ window: NSWindow, workspace: EditorWorkspace) {
        editors[ObjectIdentifier(window)] = workspace
        register(window)
    }

    private func register(_ window: NSWindow) {
        if let container = Self.container(in: window) { surfaces[ObjectIdentifier(window)] = container.document }
        else if let surface = window.contentView as? ReaderSurface { surfaces[ObjectIdentifier(window)] = surface }
        else if let surface = window.contentView?.subviews.compactMap({ $0 as? ReaderSurface }).first { surfaces[ObjectIdentifier(window)] = surface }
    }
}
