import AppKit
import MarkdownCore
import ReaderFeature
import WebKit

/// The Library journey on a scratch store, in an offscreen panel that never takes the person's
/// focus, with real mouse and key events: the Inbox, Keep with Command-K, Move to Trash and Restore
/// from the head, a bulk Keep, a text search, Open and the Keep toggle on the document, and Back.
/// Every standing change is checked against the bytes on disk before and after it: `standing.json`
/// holds exactly the new standing and `document.json` is unchanged. Changing standing needs the
/// bundled store writer, so run this mode from an installed app bundle.
@MainActor
struct LibraryVerification {
    let windows: WindowManager
    let images: URL?

    func run(output: String?) async -> Int32 {
        let workspace = FileManager.default.temporaryDirectory.appendingPathComponent("markdown-reader-library-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: workspace) }
        var checks: [Verification.Check] = []
        do {
            if let images { try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true) }
            let store = try VerifyStore(root: workspace.appendingPathComponent("store"))
            let context = Context(windows: windows, workspace: workspace, store: store)
            let session = try await LibraryCheckSession.open(context: context, state: windows.state, workspace: workspace)
            defer { session.close() }
            checks += await session.journey(images: images)
        } catch {
            checks.append(.init(name: "setup", pass: false, detail: String(describing: error)))
        }
        let pass = !checks.isEmpty && checks.allSatisfy(\.pass)
        CheckRunner.emit(["pass": pass, "macOS": ProcessInfo.processInfo.operatingSystemVersionString, "checks": checks.map(\.json)], to: output)
        return pass ? 0 : 1
    }
}

@MainActor
final class LibraryCheckSession {
    let context: Context
    let surface: ReaderSurface
    let window: NSWindow
    let root: URL
    /// The scratch documents by name.
    let ids: [String: String]

    private init(context: Context, surface: ReaderSurface, window: NSWindow, ids: [String: String]) {
        self.context = context; self.surface = surface; self.window = window; self.ids = ids
        root = context.store.root
    }

    static let documents: [(name: String, title: String, source: String)] = [
        ("plan", "Release plan", "# Release plan\n\nThe steps for the next release.\n"),
        ("review", "Code review notes", "# Code review notes\n\nComments on the change.\n"),
        ("report", "Investigation report", "# Investigation report\n\nWhat happened\nThe needle was in the cache layer.\n"),
        ("draft", "Draft summary", "# Draft summary\n\nA short summary.\n"),
        ("old", "Old status", "# Old status\n\nLast week's status.\n"),
    ]

    static func open(context: Context, state: ReadingStateStore, workspace: URL) async throws -> LibraryCheckSession {
        var ids: [String: String] = [:]
        for (index, document) in documents.enumerated() {
            let id = VerifyStore.newId()
            // Revision numbers give each document its own update time.
            for revision in 1...(index + 1) { try context.writeStored(id, revision: revision, source: document.source) }
            let pointer = context.store.root.appendingPathComponent("documents/\(id)/document.json")
            var json = try JSONSerialization.jsonObject(with: Data(contentsOf: pointer)) as? [String: Any] ?? [:]
            json["title"] = document.title
            try JSONSerialization.data(withJSONObject: json).write(to: pointer, options: .atomic)
            ids[document.name] = id
        }
        let root = FileAccess.canonicalPath(context.store.root.path)
        let model = ReaderModel(reference: .file(path: "library:" + root), platform: CheckRunner.platform(), state: state)
        let surface = ReaderSurface(model: model, state: state, draftDirectory: workspace.appendingPathComponent("Drafts"))
        let window = CheckRunner.FocusedPanel(contentRect: NSRect(x: -20000, y: -20000, width: 820, height: 760),
                                              styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.isExcludedFromWindowsMenu = true
        window.contentView = surface
        surface.frame = NSRect(x: 0, y: 0, width: 820, height: 760)
        window.orderFrontRegardless()
        surface.libraryStore = root
        await surface.showLibrary()
        guard let library = surface.library else { throw CheckRunner.CheckError.unavailable("The Library page was not created.") }
        library.page.webView.isInspectable = true
        model.page.webView.isInspectable = true
        _ = try? await library.page.callJavaScript("document.documentElement.setAttribute('data-check-mode', ''); return true;")
        return LibraryCheckSession(context: context, surface: surface, window: window, ids: ids)
    }

    func close() {
        surface.library?.close()
        window.close()
    }

    // MARK: - Helpers

    var libraryView: WKWebView? { surface.library?.page.webView }
    var documentView: WKWebView { surface.model.page.webView }

    func js(_ view: WKWebView?, _ body: String, _ arguments: [String: Any] = [:]) async -> Any? {
        guard let view else { return nil }
        return try? await view.callAsyncJavaScript(body, arguments: arguments, in: nil, contentWorld: .page)
    }

    func lib(_ body: String, _ arguments: [String: Any] = [:]) async -> Any? { await js(libraryView, body, arguments) }
    func doc(_ body: String, _ arguments: [String: Any] = [:]) async -> Any? { await js(documentView, body, arguments) }

    func wait(seconds: Double = 5, until condition: () async -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return await condition()
    }

    func settle(_ view: WKWebView?) async {
        _ = await js(view, "await new Promise(r => setTimeout(r, 120)); return true;")
    }

    /// Clicks the centre of the first visible element that matches, with real mouse events.
    @discardableResult
    func click(_ view: WKWebView?, _ selector: String, text: String? = nil, count: Int = 1, flags: NSEvent.ModifierFlags = []) async -> Bool {
        guard let view else { return false }
        let script = """
        const all = [...document.querySelectorAll(s)].filter(e => e.checkVisibility() && (!t || e.textContent.includes(t)));
        const e = all[0]; if (!e) return [];
        e.scrollIntoView({ block: 'nearest' });
        const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];
        """
        let point = await js(view, script, ["s": selector, "t": text ?? ""]) as? [Double] ?? []
        guard point.count == 2 else { return false }
        let location = view.convert(NSPoint(x: point[0], y: view.isFlipped ? point[1] : view.bounds.height - point[1]), to: nil)
        for click in 1...count {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                guard let event = NSEvent.mouseEvent(with: type, location: location, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                                     windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: click,
                                                     pressure: type == .leftMouseDown ? 1 : 0) else { continue }
                NSApp.sendEvent(event)
            }
            _ = await js(view, "await new Promise(r => setTimeout(r, 40)); return true;")
        }
        await settle(view)
        return true
    }

    /// One real key press to the panel, as the person types it.
    func key(_ code: UInt16, _ characters: String, flags: NSEvent.ModifierFlags = [], in view: WKWebView?) async {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                               windowNumber: window.windowNumber, context: nil, characters: characters,
                                               charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) else { continue }
            if type == .keyDown, window.performKeyEquivalent(with: event) { continue }
            window.sendEvent(event)
        }
        await settle(view)
    }

    func type(_ text: String, in view: WKWebView?) async {
        for character in text { await key(0, String(character), in: view) }
    }

    func commandK(_ view: WKWebView?) async { await key(40, "k", flags: [.command], in: view) }
    func commandDelete(_ view: WKWebView?) async { await key(51, "\u{7f}", flags: [.command], in: view) }

    func loaded(_ scope: String) async -> Bool {
        await wait { await self.lib("return document.getElementById('library-list')?.dataset.loaded === s;", ["s": scope]) as? Bool == true }
    }

    func counts() async -> [String: Int] {
        let value = await lib("""
        const out = {};
        for (const b of document.querySelectorAll('#scopes .scope[data-scope]')) out[b.dataset.scope] = Number.parseInt(b.querySelector('.count')?.textContent ?? '', 10);
        return out;
        """) as? [String: Any] ?? [:]
        return value.compactMapValues { ($0 as? NSNumber)?.intValue }
    }

    func rowIds() async -> [String] {
        await lib("return [...document.querySelectorAll('#library-list .library-row[data-id]')].map(r => r.dataset.id);") as? [String] ?? []
    }

    func scope(_ name: String) async -> Bool {
        await click(libraryView, "#scopes .scope[data-scope=\"\(name)\"]")
        return await loaded(name)
    }

    func select(_ name: String, flags: NSEvent.ModifierFlags = []) async -> Bool {
        guard let id = ids[name] else { return false }
        await click(libraryView, "#library-list .library-row[data-id=\"\(id)\"]", flags: flags)
        return await wait { await self.lib("return document.querySelector('#library-list .library-row[data-id=\"' + id + '\"]')?.getAttribute('aria-selected') === 'true';", ["id": id]) as? Bool == true }
    }

    func previewShows(_ name: String) async -> Bool {
        guard let id = ids[name] else { return false }
        return await wait { await self.lib("return document.getElementById('preview')?.dataset.document === id;", ["id": id]) as? Bool == true }
    }

    // MARK: - Bytes on disk

    struct Bytes: Equatable {
        var standing: Data?
        var document: Data?
    }

    func bytes(_ name: String) -> Bytes {
        let directory = root.appendingPathComponent("documents/\(ids[name] ?? "")")
        return Bytes(standing: try? Data(contentsOf: directory.appendingPathComponent("standing.json")),
                     document: try? Data(contentsOf: directory.appendingPathComponent("document.json")))
    }

    /// A standing change seen on disk: `document.json` is byte for byte the same, and
    /// `standing.json` holds exactly `expected` (absent for the Inbox), from `from` in the Trash.
    func onDisk(_ name: String, before: Bytes, expected: Standing, from: Standing? = nil) -> (Bool, String) {
        let after = bytes(name)
        let unchanged = before.document != nil && after.document == before.document
        let record = after.standing.map(StandingRecord.parse)
        let matches: Bool = switch expected {
        case .inbox: after.standing == nil
        case .kept: record?.standing == .kept && record?.from == nil
        case .trash: record?.standing == .trash && record?.from == from
        }
        let text = after.standing.map { String(decoding: $0, as: UTF8.self) } ?? "no standing.json"
        return (unchanged && matches, "\(name): document.json unchanged \(unchanged); standing.json \(text)")
    }

    // MARK: - Images

    func shots(_ name: String, view: WKWebView?, to directory: URL?) async -> [String] {
        guard let directory, let view else { return [] }
        var written: [String] = []
        for width in [820.0, 420] {
            window.setContentSize(NSSize(width: width, height: 760))
            surface.frame = NSRect(x: 0, y: 0, width: width, height: 760)
            for dark in [false, true] {
                window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                NSApp.appearance = window.appearance
                _ = await js(view, "await new Promise(r => setTimeout(r, 300)); return true;")
                let configuration = WKSnapshotConfiguration()
                configuration.rect = view.bounds
                configuration.snapshotWidth = NSNumber(value: view.bounds.width)
                let file = "library-\(name)-\(Int(width))-\(dark ? "dark" : "light")"
                guard let image = try? await view.takeSnapshot(configuration: configuration), let tiff = image.tiffRepresentation,
                      let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]),
                      (try? png.write(to: directory.appendingPathComponent(file + ".png"))) != nil else { written.append("\(file): not captured"); continue }
                written.append(file + ".png")
            }
        }
        window.appearance = NSAppearance(named: .aqua)
        NSApp.appearance = window.appearance
        window.setContentSize(NSSize(width: 820, height: 760))
        surface.frame = NSRect(x: 0, y: 0, width: 820, height: 760)
        await settle(view)
        return written
    }

    // MARK: - The journey

    func journey(images: URL?) async -> [Verification.Check] {
        var checks: [Verification.Check] = []
        var written: [String] = []

        // The Inbox lists every document, newest first, with the counts of each scope.
        let inbox = await loaded("inbox")
        let order = await rowIds()
        let newest = Self.documents.reversed().compactMap { ids[$0.name] }
        let firstCounts = await counts()
        written += await shots("inbox", view: libraryView, to: images)
        checks.append(.init(name: "library-inbox-lists-every-document", pass: inbox && order == newest && firstCounts["inbox"] == 5 && firstCounts["kept"] == 0 && firstCounts["trash"] == 0,
                            detail: "listed \(inbox); rows \(order.count), newest first \(order == newest); counts \(firstCounts)"))

        // Keep with Command-K on a selected row.
        let selected = await select("plan")
        let previewed = await previewShows("plan")
        let beforeKeep = bytes("plan")
        await commandK(libraryView)
        let keptCount = await wait { await self.counts()["kept"] == 1 }
        let kept = onDisk("plan", before: beforeKeep, expected: .kept)
        checks.append(.init(name: "library-command-k-keeps-the-selection", pass: selected && previewed && keptCount && kept.0,
                            detail: "selected \(selected); preview \(previewed); Kept count \(keptCount); \(kept.1)"))

        // A bulk Keep: Command-click adds a second row; Command-K keeps both.
        let second = await select("review")
        let added = await select("old", flags: [.command])
        let selectedCount = await lib("return document.querySelectorAll('#library-list .library-row[aria-selected=\"true\"]').length;") as? Int ?? -1
        let beforeBulk = (bytes("review"), bytes("old"))
        await commandK(libraryView)
        let bulkCount = await wait { await self.counts()["kept"] == 3 }
        let bulk = (onDisk("review", before: beforeBulk.0, expected: .kept), onDisk("old", before: beforeBulk.1, expected: .kept))
        checks.append(.init(name: "library-bulk-keep-writes-each-document", pass: second && added && selectedCount == 2 && bulkCount && bulk.0.0 && bulk.1.0,
                            detail: "selected \(selectedCount); Kept count \(bulkCount); \(bulk.0.1); \(bulk.1.1)"))

        // Kept lists the kept documents.
        let keptScope = await scope("kept")
        let keptRows = Set(await rowIds())
        let keptSelected = await select("plan")
        var head: [String] = []
        _ = await wait {
            head = await self.lib("return [document.getElementById('a-keep')?.textContent.trim() ?? '', document.getElementById('a-keep')?.getAttribute('aria-pressed') ?? ''];") as? [String] ?? []
            return head == ["Kept", "true"]
        }
        let mark = await lib("return !!document.querySelector('#library-list .library-row[data-id=\"' + id + '\"] .kept');", ["id": ids["plan"] ?? ""]) as? Bool == true
        written += await shots("kept", view: libraryView, to: images)
        checks.append(.init(name: "library-kept-scope", pass: keptScope && keptRows == Set(["plan", "review", "old"].compactMap { ids[$0] }) && keptSelected && head == ["Kept", "true"] && mark,
                            detail: "listed \(keptScope); rows \(keptRows.count); head of a kept row \(head); keep mark \(mark)"))

        // Move to Trash from the head, then Restore in the Trash, back to the Inbox.
        _ = await scope("inbox")
        let trashSelected = await select("draft")
        let beforeTrash = bytes("draft")
        await click(libraryView, "#a-trash", text: "Move to Trash")
        let trashCount = await wait { await self.counts()["trash"] == 1 }
        let trashed = onDisk("draft", before: beforeTrash, expected: .trash, from: .inbox)
        let toast = await lib("const t = document.getElementById('toast'); return t && !t.hidden ? t.textContent.trim() : '';") as? String ?? ""
        let trashScope = await scope("trash")
        let trashRows = await rowIds()
        _ = await select("draft")
        let restoreLabel = await lib("return document.getElementById('a-trash')?.textContent.trim() ?? '';") as? String ?? ""
        written += await shots("trash", view: libraryView, to: images)
        let beforeRestore = bytes("draft")
        await click(libraryView, "#a-trash", text: "Restore")
        let restoredCount = await wait { await self.counts()["trash"] == 0 }
        let restored = onDisk("draft", before: beforeRestore, expected: .inbox)
        checks.append(.init(name: "library-trash-and-restore", pass: trashSelected && trashCount && trashed.0 && toast.contains("Moved to Trash")
                                && trashScope && trashRows == [ids["draft"] ?? ""] && restoreLabel == "Restore" && restoredCount && restored.0,
                            detail: "trash count \(trashCount); toast \"\(toast)\"; \(trashed.1); Trash rows \(trashRows.count), head \"\(restoreLabel)\"; restored \(restoredCount); \(restored.1)"))

        // Command-Delete moves the selection to the Trash from the list too.
        _ = await scope("inbox")
        let keySelected = await select("report")
        let beforeKey = bytes("report")
        await commandDelete(libraryView)
        let keyTrash = await wait { await self.counts()["trash"] == 1 }
        let keyed = onDisk("report", before: beforeKey, expected: .trash, from: .inbox)
        _ = await scope("trash")
        _ = await select("report")
        let beforeKeyRestore = bytes("report")
        await commandDelete(libraryView)
        let keyRestored = await wait { await self.counts()["trash"] == 0 }
        let keyBack = onDisk("report", before: beforeKeyRestore, expected: .inbox)
        checks.append(.init(name: "library-command-delete-trashes-and-restores", pass: keySelected && keyTrash && keyed.0 && keyRestored && keyBack.0,
                            detail: "trashed \(keyTrash); \(keyed.1); restored \(keyRestored); \(keyBack.1)"))

        // A text search: matches in document text under "In text", with the matching line.
        _ = await scope("inbox")
        await click(libraryView, "#library-filter")
        await type("needle", in: libraryView)
        let searched = await wait(seconds: 10) { await self.lib("return document.getElementById('library-list')?.dataset.searched === 'needle';") as? Bool == true }
        let found = await lib("""
        const g = [...document.querySelectorAll('#library-list .library-group')].find(e => e.textContent.trim() === 'In text');
        const r = [...document.querySelectorAll('#library-list .library-row')].find(e => e.querySelector('.excerpt'));
        return [!!g, r?.dataset.id ?? '', r?.querySelector('.excerpt')?.textContent.trim() ?? '', r?.textContent.includes('line 4') ?? false];
        """) as? [Any] ?? []
        written += await shots("search", view: libraryView, to: images)
        checks.append(.init(name: "library-text-search-shows-the-line", pass: searched && found.count == 4 && found[0] as? Bool == true
                                && found[1] as? String == ids["report"] && (found[2] as? String)?.contains("needle") == true && found[3] as? Bool == true,
                            detail: "searched \(searched); [In text heading, row, excerpt, line 4]: \(found)"))
        // The person clears the filter: Escape in the field.
        await click(libraryView, "#library-filter")
        await key(53, "\u{1b}", in: libraryView)
        let cleared = await wait { await self.lib("return document.getElementById('library-filter')?.value === '';") as? Bool == true }
        checks.append(.init(name: "library-escape-clears-the-filter", pass: cleared,
                            detail: "filter after Escape \"\(await lib("return document.getElementById('library-filter')?.value ?? '';") as? String ?? "?")\""))

        // Open a kept document: the document page shows the Keep toggle pressed; Command-K there
        // takes the keep off on disk; Back returns to the Library at the same place.
        _ = await scope("kept")
        _ = await select("plan")
        let openSelected = await select("plan")
        let headState = await lib("""
        return { selected: [...document.querySelectorAll('#library-list .library-row[aria-selected="true"]')].map(r => r.dataset.id),
                 active: document.querySelector('#library-list .library-row[data-active]')?.dataset.id ?? null,
                 actions: [...document.querySelectorAll('#preview-head button')].map(b => b.id + ':' + b.textContent.trim()) };
        """) as? [String: Any] ?? [:]
        let openShown = await lib("const b = document.getElementById('a-open'); return !!b && b.checkVisibility();") as? Bool == true
        if openShown { await click(libraryView, "#a-open") }
        else { await click(libraryView, "#library-list .library-row[data-id=\"\(ids["plan"] ?? "")\"]", count: 2) }
        let opened = await wait(seconds: 10) {
            !self.surface.showingLibrary && self.surface.model.snapshot?.document?.id == self.ids["plan"] && self.surface.model.page.documentReady
        }
        let toggle = await wait { await self.doc("const b = document.getElementById('b-keep'); return !!b && !b.hidden && b.getAttribute('aria-pressed') === 'true';") as? Bool == true }
        let backLabel = surface.model.backLabel
        written += await shots("document-keep", view: documentView, to: images)
        window.makeFirstResponder(documentView)
        _ = await doc("document.activeElement?.blur?.(); return true;")
        let beforeUnkeep = bytes("plan")
        await click(documentView, "#doc p")
        await commandK(documentView)
        let unpressed = await wait { await self.doc("return document.getElementById('b-keep')?.getAttribute('aria-pressed') === 'false';") as? Bool == true }
        let unkept = onDisk("plan", before: beforeUnkeep, expected: .inbox)
        // The bar's Back control; Command-[ is the pane menu's Go Back, which check modes do not have.
        let backShown = await doc("const b = document.getElementById('b-back'); return !!b && b.checkVisibility() ? b.textContent.trim() || b.getAttribute('aria-label') || '' : '';") as? String ?? ""
        await click(documentView, "#b-back")
        let back = await wait(seconds: 5) { self.surface.showingLibrary }
        let backPlace = await loaded("kept")
        let reselected = await lib("return document.querySelector('#library-list .library-row[aria-selected=\"true\"]')?.dataset.id ?? '';") as? String ?? ""
        let afterCounts = await counts()
        let notice = surface.workspace?.notice ?? "none"
        let toastText = await lib("const t = document.getElementById('toast'); return t && !t.hidden ? t.textContent.trim() : '';") as? String ?? ""
        checks.append(.init(name: "library-open-keep-toggle-and-back", pass: opened && toggle && backLabel == "Back to Library" && unpressed && unkept.0
                                && back && backPlace && afterCounts["kept"] == 2,
                            detail: "selected \(openSelected), head \(headState); Open shown \(openShown) (else a double click); opened \(opened) (notice \(notice); toast \"\(toastText)\"; showing Library \(surface.showingLibrary); document \(surface.model.snapshot?.document?.id ?? "none")); Keep toggle pressed \(toggle); back label \(backLabel ?? "none"); Command-K unpressed \(unpressed); \(unkept.1); Back control '\(backShown)'; back to the Library \(back) at Kept \(backPlace), selected \(reselected == ids["plan"] ? "the opened document" : reselected.isEmpty ? "none" : reselected); counts \(afterCounts)"))

        checks.append(.init(name: "library-images-written", pass: images == nil || (!written.isEmpty && written.allSatisfy { $0.hasSuffix(".png") }),
                            detail: images == nil ? "no image directory" : written.joined(separator: ", ")))
        return checks
    }
}
