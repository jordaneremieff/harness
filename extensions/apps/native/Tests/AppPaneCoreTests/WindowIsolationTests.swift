import Foundation
import Testing
@testable import AppPaneCore

struct WindowIsolationTests {
    @Test func distinguishesFreshAttachAndLegacyBrowserRequests() throws {
        let mark = ["--window-isolation-v1", "--app", "Document App"]
        #expect(try PaneRequest.parse(mark).selection(browser: false) == .fresh(path: nil))
        let path = "/fixtures/a document.txt "
        #expect(try PaneRequest.parse(mark + ["--path", path]).selection(browser: false) == .fresh(path: path))
        #expect(try PaneRequest.parse(mark + ["--window", " Report "]).selection(browser: false) == .attach(title: "Report"))
        for args in [["--app", "App"], ["--app", "App", "--window", "Report"], ["--app", "App", "--url", "https://example.com"]] {
            let request = try PaneRequest.parse(args)
            #expect(try request.selection(browser: true) == .browser)
            #expect(throws: PaneRequest.Invalid.self) { try request.selection(browser: false) }
        }
        #expect(throws: PaneRequest.Invalid.self) { try PaneRequest.parse(mark).selection(browser: true) }
    }

    @Test func refusesUnmarkedConflictingOrUnsafeTargets() throws {
        let mark = ["--window-isolation-v1", "--app", "Document App"]
        for args in [["--app", "Document App", "--path", "/file"],
                     mark + ["--path", "/a", "--window", "Report"],
                     mark + ["--path", "/a", "--url", "https://example.com"],
                     mark + ["--path", "/a", "--path", "/b"],
                     mark + ["--url", "https://example.com"],
                     mark + ["--window-isolation-v1"]] {
            #expect(throws: PaneRequest.Invalid.self) { try PaneRequest.parse(args) }
        }
        let maximum = "/" + String(repeating: "é", count: 2047) + "x"
        #expect(try PaneRequest.parse(mark + ["--path", maximum]).path == maximum)
        for bad in ["relative.txt", "~/doc", "/bad\nname", "/bad\u{200b}name", maximum + "x"] {
            #expect(throws: PaneRequest.Invalid.self) { try PaneRequest.parse(mark + ["--path", bad]) }
        }
    }

    @Test func requiresTheExactNewLiveApplication() {
        let bundle = URL(fileURLWithPath: "/Applications/Document App.app")
        let other = URL(fileURLWithPath: "/alternatives/Document App.app")
        func accepts(_ returned: URL?, pid: Int32 = 42, before: Set<Int32> = [15], wasRunning: Bool = false, current: Bool = true) -> Bool {
            WindowIsolation.acceptsLaunch(app: bundle, returned: returned, pid: pid, priorPIDs: before,
                                         wasRunning: wasRunning, isCurrent: current)
        }
        #expect(accepts(bundle))
        #expect(!accepts(bundle, before: [42]))
        #expect(!accepts(bundle, wasRunning: true))
        #expect(!accepts(bundle, current: false))
        #expect(!accepts(bundle, pid: -1))
        #expect(!accepts(other))
        #expect(!accepts(nil))
    }

    @Test func onlyOneWindowForTheRequestedLocalDocumentQualifies() throws {
        let target = try #require(WindowIsolation.document("/fixtures/test document.txt"))
        let returned = WindowIsolation.document("file://localhost/fixtures/subdir/../test%20document.txt")
        let restored = WindowIsolation.document("/restored/test document.txt")
        #expect(WindowIsolation.fresh(documents: [returned], target: target) == .selected(0))
        #expect(WindowIsolation.fresh(documents: [restored], target: target) == .waiting)
        #expect(WindowIsolation.fresh(documents: [nil], target: target) == .waiting)
        #expect(WindowIsolation.fresh(documents: [], target: target) == .waiting)
        #expect(WindowIsolation.fresh(documents: [returned, nil], target: target) == .ambiguous)
        #expect(WindowIsolation.fresh(documents: [returned, returned], target: target) == .ambiguous)
        #expect(WindowIsolation.document("file://server/fixtures/test%20document.txt") == nil)
        #expect(WindowIsolation.document("https://example.com/doc") == nil)
    }

    @Test func attachmentRequiresOneUnambiguousTitle() {
        #expect(WindowIsolation.attach(titles: ["Overview", "Daily Report"], title: "report") == .selected(1))
        #expect(WindowIsolation.attach(titles: ["Daily Report", "Report"], title: "report") == .ambiguous)
        #expect(WindowIsolation.attach(titles: [nil, "Report"], title: "report") == .waiting)
        #expect(WindowIsolation.attach(titles: ["Overview"], title: "report") == .waiting)
    }

    @Test func onlyABorrowedBrowserWindowCanBeReplaced() {
        #expect(!WindowDisposition.isolated.followsReplacement)
        #expect(!WindowDisposition.ownedBrowser.followsReplacement)
        #expect(WindowDisposition.borrowedBrowser.followsReplacement)
        #expect(WindowDisposition.isolated.restoresGeometry(changed: true))
        #expect(!WindowDisposition.isolated.restoresGeometry(changed: false))
        #expect(!WindowDisposition.ownedBrowser.restoresGeometry(changed: true))
        #expect(WindowDisposition.borrowedBrowser.restoresGeometry(changed: false))
    }
}
