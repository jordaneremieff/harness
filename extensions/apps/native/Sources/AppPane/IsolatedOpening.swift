import AppKit
import ApplicationServices
import AppPaneCore
import UniformTypeIdentifiers

@MainActor
extension Opening {
    struct ClaimedWindow {
        let window: DockedWindow
        let lock: WindowLock
    }

    static func isolated(_ entry: AppEntry, selection: PaneRequest.Selection) async throws(Failure) -> ClaimedWindow {
        let bundle = WindowIsolation.canonical(URL(fileURLWithPath: entry.path))
        switch selection {
        case .attach(let title):
            let instances = instances(at: bundle)
            guard instances.count == 1, let application = instances.first else {
                throw Failure(text: "Attach requires one running instance of the exact app. No window was moved.")
            }
            return try await claim(application, matching: .title(title, bundle: bundle))
        case .fresh(let path):
            let target: URL
            do { target = try freshTarget(path, bundle: bundle) }
            catch let error as Failure { throw error }
            catch { throw Failure(text: "Could not prepare a private document: \(error.localizedDescription)") }
            let before = NSWorkspace.shared.runningApplications
            let priorPIDs = Set(before.map(\.processIdentifier))
            let config = NSWorkspace.OpenConfiguration()
            config.createsNewApplicationInstance = true
            config.allowsRunningApplicationSubstitution = false
            config.activates = false
            config.addsToRecentItems = false
            config.promptsUserIfNeeded = false
            let application: NSRunningApplication
            do { application = try await NSWorkspace.shared.open([target], withApplicationAt: bundle, configuration: config) }
            catch { throw Failure(text: "The app did not open the requested document in a new instance: \(error.localizedDescription)") }
            guard WindowIsolation.acceptsLaunch(app: bundle, returned: application.bundleURL, pid: application.processIdentifier,
                                                priorPIDs: priorPIDs, wasRunning: before.contains { $0.isEqual(application) },
                                                isCurrent: current(application, pid: application.processIdentifier)) else {
                throw Failure(text: "The app did not return an isolated instance. No window was moved or closed.")
            }
            return try await claim(application, matching: .document(target))
        case .browser:
            throw Failure(text: "This request uses the browser window contract.")
        }
    }

    private static func freshTarget(_ path: String?, bundle: URL) throws -> URL {
        let workspace = NSWorkspace.shared
        if let path {
            let target = WindowIsolation.canonical(URL(fileURLWithPath: path))
            let values = try target.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey])
            guard values.isRegularFile == true || values.isDirectory == true,
                  workspace.urlsForApplications(toOpen: target).contains(where: { WindowIsolation.canonical($0).path == bundle.path }) else {
                throw Failure(text: "The app does not advertise support for that file or folder. No window was requested.")
            }
            return target
        }
        guard workspace.urlsForApplications(toOpen: .plainText).contains(where: { WindowIsolation.canonical($0).path == bundle.path }) else {
            throw Failure(text: "This app does not advertise plain-text documents. A fresh window needs a supported file or folder.")
        }
        // This file is the proof of which window was requested, and the place where the user
        // may save changes. Keep it even when the pane ends or the open cannot be verified.
        let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                              appropriateFor: nil, create: false).appendingPathComponent("App Pane/Documents", isDirectory: true)
        let directory = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let target = directory.appendingPathComponent("Untitled.txt", isDirectory: false)
        try Data().write(to: target, options: .withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        return WindowIsolation.canonical(target)
    }

    private enum Match {
        case title(String, bundle: URL)
        case document(URL)
    }

    private static func instances(at bundle: URL) -> [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter {
            !$0.isTerminated && $0.bundleURL.map { WindowIsolation.canonical($0).path == bundle.path } == true
        }
    }

    nonisolated static func current(_ application: NSRunningApplication, pid: pid_t) -> Bool {
        guard pid > 0, application.processIdentifier == pid, !application.isTerminated,
              let active = NSRunningApplication(processIdentifier: pid) else { return false }
        return active.isEqual(application) && !active.isTerminated
    }

    private static func choice(in windows: [AXUIElement], matching: Match, before deadline: ContinuousClock.Instant) -> WindowIsolation.Choice {
        switch matching {
        case .title(let title, _):
            var titles: [String?] = []
            for window in windows {
                guard ContinuousClock.now < deadline else { return .waiting }
                titles.append(DockedWindow.string(window, kAXTitleAttribute))
            }
            return WindowIsolation.attach(titles: titles, title: title)
        case .document(let target):
            guard windows.count <= 1 else { return .ambiguous }
            return WindowIsolation.fresh(documents: windows.map(DockedWindow.document), target: target)
        }
    }

    /// WindowServer confirms the unmoved AX frame. Hold the same lock used by a browser pane,
    /// then check the selection again before returning any window the caller can mutate.
    private static func claim(_ application: NSRunningApplication, matching: Match) async throws(Failure) -> ClaimedWindow {
        let deadline = ContinuousClock.now.advanced(by: .seconds(8))
        let pid = application.processIdentifier
        while ContinuousClock.now < deadline {
            guard current(application, pid: pid) else { throw Failure(text: "The selected app instance exited or redirected the request. No window was moved.") }
            if let windows = DockedWindow.windowList(of: pid) {
                guard windows.count <= 128 else { throw Failure(text: "The app returned too many windows to identify one safely.") }
                switch choice(in: windows, matching: matching, before: deadline) {
                case .ambiguous:
                    throw Failure(text: "More than one window fits this request. No window was moved.")
                case .selected(let index):
                    let element = windows[index]
                    guard DockedWindow.isStandard(element) else {
                        throw Failure(text: "The matching window is not a standard, visible window. No window was moved.")
                    }
                    if let frame = DockedWindow.frame(of: element), let number = DockedWindow.windowNumber(pid: pid, frame: frame) {
                        guard let lock = WindowLock.take(pid: pid, number: number) else {
                            throw Failure(text: "The matching window belongs to another pane. No window was moved.")
                        }
                        guard current(application, pid: pid), let now = DockedWindow.windowList(of: pid), now.count <= 128,
                              case .selected(let selected) = choice(in: now, matching: matching, before: deadline),
                              CFEqual(now[selected], element), DockedWindow.isStandard(element),
                              let currentFrame = DockedWindow.frame(of: element), Geometry.close(frame, currentFrame),
                              DockedWindow.windowNumber(pid: pid, frame: currentFrame, onScreen: true) == number,
                              ContinuousClock.now < deadline else {
                            throw Failure(text: "The matching window changed or was not on screen. No window was moved.")
                        }
                        if case .title(_, let bundle) = matching {
                            let running = instances(at: bundle)
                            guard running.count == 1, running[0].isEqual(application) else {
                                throw Failure(text: "The exact app no longer has one running instance. No window was moved.")
                            }
                        }
                        return ClaimedWindow(window: DockedWindow(pid: pid, element: element, application: application,
                                                                 number: number, original: currentFrame), lock: lock)
                    }
                case .waiting: break
                }
            }
            guard !Task.isCancelled else { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        throw Failure(text: "The app did not expose one verifiable matching window. No window was moved or closed.")
    }
}
