import AppKit
import EditorFeature
import Foundation
import MarkdownCore
import ReaderFeature
import Testing
@testable import MarkdownReader

@MainActor @Suite(.serialized) struct ReaderSurfaceTests {
    private static var fixtureSource: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("ReaderFeatureTests/Fixtures/ReaderHost", isDirectory: true)
    }

    private static var worktreeRoot: URL {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<6 { root.deleteLastPathComponent() }
        return root
    }

    private func stageWebRoot() throws -> URL {
        let root = Self.worktreeRoot.appendingPathComponent(".build/fixture-root/\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            for (source, destination) in [("index.html", "index.html"), ("host.css", "host.css"), ("host.ts", "host.js")] {
                try FileManager.default.copyItem(at: Self.fixtureSource.appendingPathComponent(source),
                                                 to: root.appendingPathComponent(destination))
            }
            return root
        } catch {
            try? FileManager.default.removeItem(at: root)
            throw error
        }
    }

    private func stageProductWeb(_ resources: URL) throws -> URL {
        let stage = Process()
        stage.currentDirectoryURL = Self.worktreeRoot
        stage.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        stage.arguments = ["node", "--input-type=module", "-e", """
            import { stageWeb } from './extensions/markdown/native/build.mts';
            stageWeb(process.argv[1]);
            """, resources.path]
        try stage.run()
        stage.waitUntilExit()
        guard stage.terminationStatus == 0 else { throw CocoaError(.fileReadUnknown) }
        return resources.appendingPathComponent("web", isDirectory: true)
    }

    private func withSurface(product: Bool = false, _ body: @MainActor (ReaderSurface, ReaderModel, URL) async throws -> Void) async throws {
        _ = NSApplication.shared
        let root = product ? Self.worktreeRoot.appendingPathComponent(".build/fixture-root/\(UUID().uuidString)", isDirectory: true) : try stageWebRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let webRoot = product ? try stageProductWeb(root) : root
        let directory = Self.worktreeRoot.appendingPathComponent(".build/reader-surface-tests/\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let state = ReadingStateStore(directory: nil)
        let platform = ReaderPlatform(copyText: { _ in }, openExternal: { _ in false }, reveal: { _ in },
            returnToTerminal: { _ in TerminalReturnResult(pane: .unavailable("test"), application: .failed("test")) })
        let model = ReaderModel(reference: .file(path: directory.appendingPathComponent("document.md").path),
                                platform: platform, state: state, webRoot: webRoot)
        let drafts = directory.appendingPathComponent("drafts", isDirectory: true)
        let surface = ReaderSurface(model: model, state: state, chrome: "pane", draftDirectory: drafts)
        do {
            try await model.page.load()
            try await body(surface, model, drafts)
            if let workspace = surface.workspace { _ = await workspace.retainAll(); await workspace.closeViews() }
            await model.close()
        } catch {
            if let workspace = surface.workspace { _ = await workspace.retainAll(); await workspace.closeViews() }
            await model.close()
            throw error
        }
    }

    /// Waits for native receipt through WebKit's reply promise, not a delay or a private handler.
    private func request(_ type: String, fields: [String: Any], to model: ReaderModel) async throws -> [String: Any] {
        let message = fields.merging(["v": 1, "type": type, "id": UUID().uuidString]) { _, envelope in envelope }
        let result = try await model.page.callJavaScript(
            "return await window.webkit.messageHandlers.reader.postMessage(message);", arguments: ["message": message])
        return try #require(result as? [String: Any])
    }

    private func post(_ type: String, fields: [String: Any], to model: ReaderModel) async throws {
        let reply = try await request(type, fields: fields, to: model)
        #expect(reply["ok"] as? Bool == true)
    }

    private func reportState(to model: ReaderModel, lock: String = "reading", undo: Bool = false,
                             redo: Bool = false, selected: Bool = false, activeBlock: Bool = false,
                             back: Bool = false, forward: Bool = false) async throws {
        var fields: [String: Any] = ["lock": lock, "canUndo": undo, "canRedo": redo,
            "canBack": back, "canForward": forward,
            "hasSelection": selected, "findOpen": false, "scroll": ["blockStart": 0, "offsetY": 0]]
        if activeBlock { fields["activeBlock"] = ["start": 0, "end": 4] }
        try await post("state", fields: fields, to: model)
    }

    @Test func navigationConfirmsTheInstalledRevisionAndResumesExactReadingHandles() async throws {
        let fixture = try PaneRun(); defer { fixture.remove() }
        let store = try DirectoryStore(root: URL(fileURLWithPath: fixture.store))
        let stored = DocumentReference.stored(root: fixture.store, storeId: store.storeId, document: fixture.document)
        let snapshot = try DocumentLoader.load(stored)
        try await withSurface { surface, model, drafts in
            let localFile = fixture.root.appendingPathComponent("start.md")
            try Data("Start here.".utf8).write(to: localFile)
            let local = DocumentReference.file(path: localFile.path)
            let workspace = EditorWorkspace(directory: drafts, store: fixture.store)
            surface.setWorkspace(workspace)
            await workspace.openReading(local)
            let original = workspace.liveDocumentID
            @MainActor func request(_ digest: String? = nil) -> LiveCommand {
                LiveCommand(requestId: UUID().uuidString, workspace: workspace.id.uuidString, document: workspace.liveDocumentID.uuidString,
                            op: "navigate", storeId: store.storeId, documentId: fixture.document, revision: digest == nil ? nil : 1, digest: digest)
            }
            let invalidPin = await workspace.handleLive(request("sha256:" + String(repeating: "f", count: 64)))
            #expect(invalidPin.status == "error")
            #expect(workspace.liveDocumentID == original && workspace.visibleText?.source == "Start here.")

            workspace.pageHeld = NSRange(location: 0, length: 0)
            #expect(await workspace.handleLive(request()).status == "busy")
            workspace.pageHeld = nil
            let shown = await workspace.handleLive(request())
            let first = workspace.liveDocumentID
            #expect(shown.status == "navigated" && first != original)
            #expect(shown.handle == "\(workspace.id.uuidString):\(first.uuidString)")
            #expect(shown.view?.documentId == fixture.document && shown.view?.digest == snapshot.digest && shown.view?.follows == true)
            let receipt = try #require(model.page.presentation)
            #expect(await workspace.handleLive(request()).status == "navigated" && model.page.presentation == receipt)

            let pinned = await workspace.handleLive(request(snapshot.digest))
            #expect(pinned.status == "navigated" && pinned.view?.revision == 1 && pinned.view?.follows == false)
            #expect(workspace.liveDocumentID == first)
            let oldHandle = request()
            await workspace.openReading(local)
            #expect(workspace.liveDocumentID == original && workspace.logicalDocumentKey != nil)
            #expect(await workspace.handleLive(oldHandle).status == "closed")
            #expect(await workspace.handleLive(request()).status == "navigated" && workspace.liveDocumentID == first)
        }
    }

    @Test func savedCommentReadWaitsForTheNewDocumentReceipt() async throws {
        let fixture = try PaneRun(); defer { fixture.remove() }
        let store = try DirectoryStore(root: URL(fileURLWithPath: fixture.store))
        let stored = DocumentReference.stored(root: fixture.store, storeId: store.storeId, document: fixture.document)
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: fixture.store)
            workspace.collaboration = CollaborationClient(configuration: CollaborationConfiguration(version: 1,
                endpoint: URL(string: "http://127.0.0.1:1")!, token: "test", live: CollaborationConfiguration.paneProtocol,
                launchId: UUID().uuidString, conversation: "ordinary:review", hostPid: getpid()),
                workspace: UUID(), document: UUID()) { _ in LiveResult(status: "error") }
            surface.setWorkspace(workspace)
            let local = fixture.root.appendingPathComponent("before.md")
            try Data("Before navigation".utf8).write(to: local)
            await workspace.openReading(.file(path: local.path))
            _ = try await model.page.callJavaScript("""
                const receive = window.reader.receive;
                window.reader.receive = async m => {
                    const accepted = await receive(m);
                    if (m.type === 'document') {
                        window.reviewBeforeReceipt = await window.webkit.messageHandlers.reader.postMessage({
                            v: 1, type: 'query', id: 'review', kind: 'reviewComments', documentKey: m.meta.documentKey
                        });
                    }
                    return accepted;
                };
                return true;
                """)
            guard case .shown = await workspace.openReading(stored) else { Issue.record("Document did not open"); return }
            let early = try #require(try await model.page.callJavaScript("return window.reviewBeforeReceipt;") as? [String: Any])
            #expect(early["ok"] as? Bool == true)
            #expect(early["pending"] as? Bool == true)
            #expect(early["available"] == nil && early["comments"] == nil)
            let key = try #require(workspace.logicalDocumentKey)
            let ready = try await request("query", fields: ["kind": "reviewComments", "documentKey": key.uuidString], to: model)
            #expect(ready["available"] as? Bool == true)
            #expect(ready["pending"] == nil && (ready["comments"] as? [[String: Any]])?.isEmpty == true)
        }
    }

    @Test func renderedImageControlsInspectTheRecordedImageInBothModes() async throws {
        let fixture = try PaneRun(); defer { fixture.remove() }
        let local = fixture.root.appendingPathComponent("images.md")
        try Data("![Missing](missing.png)\n\n![Embedded](data:image/png;base64,iVBORw0KGgo=)\n".utf8).write(to: local)
        try await withSurface(product: true) { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: fixture.store)
            surface.setWorkspace(workspace)
            guard case .shown = await workspace.openReading(.file(path: local.path)) else {
                Issue.record("The image document did not open.")
                return
            }
            for lock in ["reading", "writing"] {
                if lock == "writing" {
                    _ = try await model.page.callJavaScript("document.querySelector('#b-edit').click();")
                }
                for (selector, index) in [("a.img-open img", 1), ("a.img-inspect", 0)] {
                    let actual = try await model.page.callJavaScript("""
                        const image = document.querySelector(selector);
                        const overlay = document.querySelector('#overlay');
                        if (!image || !image.closest('a').getAttribute('href').startsWith('reader-action:inspect-image/')) return false;
                        if (document.querySelector('#b-edit').getAttribute('aria-pressed') !== (lock === 'writing' ? 'true' : 'false')) return false;
                        const applied = new Promise(resolve => {
                            const observer = new MutationObserver(() => {
                                if (!overlay.hidden && overlay.querySelector('.image-view')) finish(true);
                            });
                            function finish(value) { clearTimeout(timer); observer.disconnect(); resolve(value); }
                            const timer = setTimeout(() => finish(false), 750);
                            observer.observe(overlay, { childList: true, attributes: true });
                        });
                        image.click();
                        return await applied;
                        """, arguments: ["selector": selector, "lock": lock])
                    if actual as? Bool != true {
                        let notice = try await model.page.callJavaScript("return document.querySelector('#notices').textContent;") as? String
                        Issue.record("\(lock): \(selector) did not open image inspection. \(notice ?? "")")
                    }
                    #expect(model.inspection.facts?.index == index)
                    #expect(try await model.page.callJavaScript("return document.querySelector('#linkcard').hidden;") as? Bool == true)
                    await model.closeImageInspection()
                }
            }
        }
    }

    @Test func readingFragmentsIgnoreMalformedEscapesAndTargetsOutsideTheDocument() async throws {
        let fixture = try PaneRun(); defer { fixture.remove() }
        let local = fixture.root.appendingPathComponent("fragments.md")
        try Data("[Malformed](#bad%ZZ)\n\n[Outside](#not-in-document)\n\n[Inside](#inside)\n\n## Inside\n".utf8).write(to: local)
        try await withSurface(product: true) { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: fixture.store)
            surface.setWorkspace(workspace)
            guard case .shown = await workspace.openReading(.file(path: local.path)) else {
                Issue.record("The fragment document did not open.")
                return
            }
            let counts = try await model.page.callJavaScript("""
                const doc = document.querySelector('#doc');
                const inside = doc.querySelector('#inside');
                const outside = document.createElement('span');
                outside.id = 'not-in-document';
                document.body.append(outside);
                let errors = 0, outsideJumps = 0, insideJumps = 0;
                const onError = () => { errors++; };
                window.addEventListener('error', onError);
                const box = inside.getBoundingClientRect.bind(inside);
                inside.getBoundingClientRect = () => { insideJumps++; return box(); };
                outside.getBoundingClientRect = () => { outsideJumps++; return new DOMRect(); };
                for (const link of doc.querySelectorAll('a[href^="#"]')) link.click();
                window.removeEventListener('error', onError);
                outside.remove();
                return [errors, outsideJumps, insideJumps];
                """) as? [Int]
            #expect(counts == [0, 0, 1])
        }
    }

    @Test func undoRestoresBatchTextWhileAskCompositionDefersADestinationChange() async throws {
        let fixture = try PaneRun(); defer { fixture.remove() }
        let local = fixture.root.appendingPathComponent("batch.md")
        try Data("A passage for review.".utf8).write(to: local)
        try await withSurface(product: true) { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: fixture.store)
            surface.setWorkspace(workspace)
            _ = try await model.page.callJavaScript("""
                const receive = window.reader.receive;
                window.reader.receive = message => {
                    if (message.type === 'document') window.presentedDocument = message;
                    return receive(message);
                };
                """)
            guard case .shown = await workspace.openReading(.file(path: local.path)) else {
                Issue.record("The batch document did not open.")
                return
            }
            await model.sendCommand("askDocument")
            let removed = try await model.page.callJavaScript("""
                const card = document.querySelector('#askcard');
                const field = card.querySelector('textarea');
                field.value = 'Keep this batch text.';
                field.dispatchEvent(new InputEvent('input', { bubbles: true }));
                [...card.querySelectorAll('button')].find(b => b.textContent.trim() === 'Add to batch').click();
                document.querySelector('#ask-batch-open').click();
                const toast = document.querySelector('#toast');
                const removed = new Promise(resolve => {
                    const observer = new MutationObserver(() => {
                        if (toast.querySelector('button')?.textContent.trim() === 'Undo') finish(true);
                    });
                    function finish(value) { clearTimeout(timer); observer.disconnect(); resolve(value); }
                    const timer = setTimeout(() => finish(false), 1000);
                    observer.observe(toast, { childList: true });
                });
                [...document.querySelectorAll('#ask-batch-list button')].find(b => b.textContent.trim() === 'Remove all').click();
                return await removed;
                """)
            try #require(removed as? Bool == true)
            await model.sendCommand("askDocument")
            let result = try await model.page.callJavaScript("""
                const field = document.querySelector('#askcard textarea');
                const doc = window.presentedDocument;
                field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
                const accepted = await window.reader.receive({ v: 1, type: 'documentMetadata', presentation: doc.presentation,
                    previousDocumentKey: doc.meta.documentKey, meta: { ...doc.meta, documentKey: nextKey } });
                let errors = 0;
                const onError = () => { errors++; };
                window.addEventListener('error', onError);
                document.querySelector('#toast button').click();
                window.removeEventListener('error', onError);
                document.querySelector('#ask-batch-open').click();
                const restored = document.querySelector('.batch-text')?.textContent ?? '';
                field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
                return [accepted, errors, restored];
                """, arguments: ["nextKey": UUID().uuidString]) as? [Any]
            #expect(result?[0] as? Bool == true)
            #expect(result?[1] as? Int == 0)
            #expect(result?[2] as? String == "Keep this batch text.")
        }
    }

    @Test func outlineGripClickPreservesTheDisplayedWidth() async throws {
        try await withSurface(product: true) { _, model, _ in
            await model.sendCommand("applySettings", args: ["outlineWidth": 314])
            let widths = try await model.page.callJavaScript("""
                const grip = document.querySelector('#grip');
                const before = grip.getAttribute('aria-valuenow');
                // A synthetic pointer has no OS capture to grant.
                grip.setPointerCapture = () => {};
                grip.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1 }));
                grip.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
                return [before, grip.getAttribute('aria-valuenow')];
                """) as? [String]
            #expect(widths == ["314", "314"])
        }
    }

    @Test func nativeMenuCommandsReachThePageWithTheirArguments() async throws {
        try await withSurface { surface, model, _ in
            _ = try await model.page.callJavaScript("""
            window.surfaceCommands = [];
            const receive = window.reader.receive;
            window.reader.receive = message => {
                const result = receive(message);
                if (message.type === 'command') {
                    window.surfaceCommands.push(message);
                    document.dispatchEvent(new CustomEvent('surface-command', { detail: message }));
                }
                return result;
            };
            return true;
            """)
            let commands: [(String, [String: Any])] = [
                ("undo", [:]), ("redo", [:]), ("back", [:]), ("forward", [:]), ("find", ["query": "日本語"]),
                ("findNext", [:]), ("findPrevious", [:]), ("format", ["command": "bold"]),
                ("askSelection", [:]), ("copyPassage", [:]), ("toggleLock", [:]),
                ("zoomIn", [:]), ("selectAll", [:]),
            ]
            for (name, args) in commands {
                surface.sendCommand(name, args: args)
                let value = try await model.page.callJavaScript("""
                const existing = window.surfaceCommands.find(message => message.name === name);
                if (existing) return existing;
                return await new Promise((resolve, reject) => {
                    const finish = event => {
                        if (event.detail.name !== name) return;
                        clearTimeout(deadline);
                        document.removeEventListener('surface-command', finish);
                        resolve(event.detail);
                    };
                    const deadline = setTimeout(() => {
                        document.removeEventListener('surface-command', finish);
                        reject(new Error('Native command did not reach the page: ' + name));
                    }, 3000);
                    document.addEventListener('surface-command', finish);
                });
                """, arguments: ["name": name])
                let envelope = try #require(value as? [String: Any])
                #expect(envelope["v"] as? Int == 1)
                #expect(envelope["type"] as? String == "command")
                #expect(envelope["name"] as? String == name)
                let receivedArgs = try #require(envelope["args"] as? [String: Any])
                #expect(NSDictionary(dictionary: receivedArgs).isEqual(to: args))
            }
            #expect(try await model.page.callJavaScript("return window.surfaceCommands.length;") as? Int == commands.count)
        }
    }

    @Test func nativeMenuEnablementFollowsTheReportedPageState() async throws {
        try await withSurface { surface, model, _ in
            try await reportState(to: model)
            #expect(!surface.commandEnabled("undo"))
            #expect(!surface.commandEnabled("redo"))
            #expect(!surface.commandEnabled("back"))
            #expect(!surface.commandEnabled("forward"))
            #expect(!surface.commandEnabled("askSelection"))
            #expect(!surface.commandEnabled("copyPassage"))

            try await reportState(to: model, lock: "reading", undo: true, activeBlock: true, back: true)
            #expect(surface.commandEnabled("undo"))
            #expect(surface.commandEnabled("back"))
            #expect(!surface.commandEnabled("forward"))
            #expect(!surface.commandEnabled("redo"))
            #expect(!surface.commandEnabled("format"))

            try await reportState(to: model, lock: "writing", redo: true, forward: true)
            #expect(!surface.commandEnabled("undo"))
            #expect(!surface.commandEnabled("back"))
            #expect(surface.commandEnabled("forward"))
            #expect(surface.commandEnabled("redo"))
            #expect(!surface.commandEnabled("format"))

            try await reportState(to: model, lock: "writing", selected: true, activeBlock: true)
            #expect(surface.commandEnabled("format"))
            #expect(surface.commandEnabled("askSelection"))
            #expect(surface.commandEnabled("copyPassage"))

            try await reportState(to: model)
            #expect(!surface.commandEnabled("format"))
            #expect(!surface.commandEnabled("askSelection"))
            #expect(!surface.commandEnabled("copyPassage"))
        }
    }

    @Test func hiddenBatchWritesResolveOnlyTheirIssuedDocumentAndLaunchingConversation() async throws {
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            @MainActor func bind(_ conversation: String) {
                workspace.collaboration = CollaborationClient(configuration: CollaborationConfiguration(version: 1,
                    endpoint: URL(string: "http://127.0.0.1:1")!, token: "test", live: CollaborationConfiguration.paneProtocol,
                    launchId: UUID().uuidString, conversation: conversation, hostPid: getpid()),
                    workspace: UUID(), document: UUID()) { _ in LiveResult(status: "error") }
            }
            bind("ordinary:first")
            surface.setWorkspace(workspace)
            let a = model.issueReference(.stored(root: drafts.path, storeId: "store", document: "a"))
            let b = model.issueReference(.stored(root: drafts.path, storeId: "store", document: "b"))
            let local = model.issueReference(.file(path: drafts.appendingPathComponent("local.md").path))
            @MainActor func snapshot(_ key: String) async throws -> [String: Any] {
                try await request("query", fields: ["kind": "reviewDraft", "documentKey": key], to: model)
            }
            let draft: [String: Any] = ["comments": [["text": "for A", "authoredRevision": 2]], "overall": "read this first"]
            let args: [String: Any] = ["documentKey": a, "expectedVersion": 0, "draft": draft]
            @MainActor func set(_ args: [String: Any]) async throws -> [String: Any] {
                try await request("command", fields: ["name": "setReviewDraft", "args": args], to: model)
            }
            #expect(try await set(args)["status"] as? String == "stored")
            #expect(try await snapshot(b)["version"] as? Int == 0)
            #expect(try await snapshot(local)["available"] as? Bool == false)
            #expect(try await set(args)["status"] as? String == "stale")
            bind("ordinary:other")
            #expect(try await snapshot(a)["draft"] == nil)
            bind("ordinary:first")
            let restored = try #require(try await snapshot(a)["draft"] as? [String: Any])
            #expect(restored["overall"] as? String == "read this first")
            #expect(try await set(["documentKey": a, "expectedVersion": 1])["version"] as? Int == 2)
            #expect(try await snapshot(a)["draft"] == nil)
        }
    }

    @Test func draftLibraryReferencesOpenOnlyTheirRetainedDocument() async throws {
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            surface.setWorkspace(workspace)
            workspace.add(DraftRecord(title: "Existing document", source: "Keep this document unchanged.\n"))
            let initial = try #require(workspace.active)
            let retained = DraftRecord(title: "Retained document", source: "Exact 日本語\r\nretained source.\n")
            try await workspace.drafts.save(retained)

            let listing = try await request("query", fields: ["kind": "library", "collection": "drafts", "query": "Retained"], to: model)
            #expect(listing["ok"] as? Bool == true)
            let rows = try #require(listing["rows"] as? [[String: Any]])
            #expect(rows.count == 1)
            let row = try #require(rows.first)
            #expect(Set(row.keys) == ["ref", "kind", "title", "subtitle", "age"])
            #expect(row["title"] as? String == retained.title)
            #expect(row["kind"] as? String == "draft")
            let token = try #require(row["ref"] as? String)
            #expect(!token.isEmpty)
            #expect(!token.contains("/"))
            #expect(!token.contains("\\"))
            #expect(token != retained.id.uuidString && token != retained.branch.uuidString)
            let payload = String(decoding: try JSONSerialization.data(withJSONObject: listing, options: [.withoutEscapingSlashes]), as: UTF8.self)
            #expect(!payload.contains(drafts.path))
            #expect(!payload.contains(drafts.deletingLastPathComponent().path))
            #expect(workspace.active === initial)

            let fabricated = "unissued-" + UUID().uuidString
            let refused = try await request("command", fields: ["name": "open", "args": ["ref": fabricated]], to: model)
            #expect(refused["ok"] as? Bool == false)
            #expect(workspace.selected == initial.id)
            #expect(workspace.active === initial)
            #expect(initial.text.source == "Keep this document unchanged.\n")
            #expect(workspace.documents.count == 1)

            try await post("command", fields: ["name": "open", "args": ["ref": token]], to: model)
            let opened = try #require(workspace.active)
            #expect(opened.session.record.id == retained.id)
            #expect(opened.session.record.parentBranch == retained.branch)
            #expect(opened.text.source.utf8.elementsEqual(retained.source.utf8))
            #expect(workspace.selected == opened.id)
            #expect(workspace.documents.count == 2)

            let generation = opened.text.generation
            let branch = opened.session.record.branch
            let again = try await request("command", fields: ["name": "open", "args": ["ref": fabricated]], to: model)
            #expect(again["ok"] as? Bool == false)
            #expect(workspace.selected == opened.id)
            #expect(workspace.active === opened)
            #expect(opened.session.record.branch == branch)
            #expect(opened.text.generation == generation)
            #expect(opened.text.source.utf8.elementsEqual(retained.source.utf8))
            #expect(workspace.documents.count == 2)
        }
    }

    @Test func aRefusedDraftSwitchRetainsTheDisplayedBuffer() async throws {
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            surface.setWorkspace(workspace)
            let file = drafts.deletingLastPathComponent().appendingPathComponent("reading.md")
            try Data("Read this.".utf8).write(to: file)
            await workspace.openReading(.file(path: file.path))
            _ = try await model.page.callJavaScript("""
            const receive = reader.receive;
            window.refuseDraft = true; window.refusals = 0;
            reader.receive = m => {
                if (m.type === 'document' && window.refuseDraft) { window.refusals++; return false; }
                return receive(m);
            };
            return true;
            """)
            for previousIsDraft in [false, true] {
                let previous = workspace.active, handle = workspace.liveDocumentID
                let presentation = try #require(model.page.presentation), key = model.page.documentKey
                try await post("command", fields: ["name": "newDraft"], to: model)
                #expect(model.page.presentation == presentation && model.page.documentKey == key)
                #expect(workspace.liveDocumentID == handle && workspace.active === previous)
                #expect(workspace.livePaneView.kind == (previousIsDraft ? "scratchpad" : "local-file"))
                #expect(workspace.notice != nil)
                let target = try #require(workspace.documents.last)
                #expect(target !== previous && target.text.source.isEmpty)
                if previousIsDraft {
                    try await post("edits", fields: ["presentation": presentation, "baseGeneration": 0, "generation": 1,
                        "origin": "person", "edits": [["start": 0, "end": 0, "text": "Keep this", "expected": ""]]], to: model)
                    #expect(previous?.text.source == "Keep this" && target.text.source.isEmpty)
                } else {
                    _ = try await model.page.callJavaScript("window.refuseDraft = false; return true;")
                    try await post("command", fields: ["name": "newDraft"], to: model)
                    _ = try await model.page.callJavaScript("window.refuseDraft = true; return true;")
                }
            }
            #expect(try await model.page.callJavaScript("return window.refusals;") as? Int == 2)
        }
    }

    @Test func saveAsRebindsTheDisplayedDraftWithoutDroppingAnEdit() async throws {
        let server = try LiveTestBridge(); defer { server.stop() }
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            surface.setWorkspace(workspace)
            try await post("command", fields: ["name": "newDraft"], to: model)
            let document = try #require(workspace.active), presentation = try #require(model.page.presentation)
            let handle = workspace.liveDocumentID, previous = try #require(model.page.documentKey)
            workspace.startCollaboration(try await server.configuration())
            defer { workspace.collaboration?.stop() }
            _ = try await model.page.callJavaScript("""
            const receive = reader.receive;
            let entered, released, confirmed;
            window.metadataStarted = new Promise(resolve => entered = resolve);
            window.saveConfirmed = new Promise(resolve => confirmed = resolve);
            window.installations = 0;
            reader.receive = async m => {
                if (m.type === 'document') window.installations++;
                if (m.type === 'documentMetadata') {
                    entered(m);
                    await new Promise(resolve => { window.releaseMetadata = resolve; });
                    released = true;
                }
                if (released && m.type === 'saveState') confirmed(true);
                return await receive(m);
            };
            window.bounded = p => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(Error('no receipt')), 5000))]);
            return true;
            """)
            let file = drafts.deletingLastPathComponent().appendingPathComponent("saved-as.md")
            await workspace.saveFile(document, to: file)
            let message = try await model.page.callJavaScript("return await window.bounded(window.metadataStarted);")
            let envelope = try #require(message as? [String: Any])
            #expect(envelope["previousDocumentKey"] as? String == previous)
            let key = try #require(workspace.logicalDocumentKey)
            #expect(key.uuidString != previous && model.page.documentKey == previous)
            let fields: [String: Any] = ["presentation": presentation, "baseGeneration": 0, "generation": 1,
                "origin": "person", "edits": [["start": 0, "end": 0, "text": "Still writing", "expected": ""]]]
            try await post("edits", fields: fields, to: model)
            #expect(document.text.source == "Still writing" && document.text.generation == 1)
            let installations = try await model.page.callJavaScript("window.releaseMetadata(); await window.bounded(window.saveConfirmed); return window.installations;")
            #expect(installations as? Int == 0)
            #expect(model.page.documentKey == key.uuidString && model.page.presentation == presentation)
            #expect(workspace.liveDocumentID == handle && workspace.livePaneView.kind == "local-file")
            #expect(model.source == "Still writing" && workspace.livePaneView.dirty)
            let id = UUID().uuidString
            let reply = try await request("prompt", fields: ["documentKey": key.uuidString, "presentation": presentation,
                "generation": 1, "requestId": id, "threadId": id, "text": "Explain the new text."], to: model)
            #expect(reply["accepted"] as? Bool == true)
            #expect(workspace.collaboration?.currentAdmittedThreadId(for: key) == id)
        }
    }

    @Test func documentEnvelopeAdvertisesTheNativeSourceEditorCapability() async throws {
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            surface.setWorkspace(workspace)
            _ = try await model.page.callJavaScript("""
            window.sourceEditorCapabilities = [];
            const receive = reader.receive;
            reader.receive = message => {
                if (message.type === 'document') window.sourceEditorCapabilities.push(message.sourceEditor ?? null);
                return receive(message);
            };
            return true;
            """)
            try await post("command", fields: ["name": "newDraft"], to: model)
            let value = try await model.page.callJavaScript("return window.sourceEditorCapabilities.at(-1) ?? null;")
            #expect(value as? Int == 1)
        }
    }

    @Test func thePageReceivesConflictAndRepeatedWorkspaceNotices() async throws {
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            surface.setWorkspace(workspace)
            try await post("command", fields: ["name": "newDraft"], to: model)
            let document = try #require(workspace.active)
            _ = try await model.page.callJavaScript("""
            window.statusEvents = [];
            const receive = reader.receive;
            reader.receive = message => {
                window.statusEvents.push(message);
                document.dispatchEvent(new Event('surface-status'));
                return receive(message);
            };
            window.waitForStatus = (type, field, value, count) => new Promise((resolve, reject) => {
                const check = () => {
                    const seen = window.statusEvents.filter(m => m.type === type && m[field] === value);
                    if (seen.length < count) return;
                    clearTimeout(timer); document.removeEventListener('surface-status', check); resolve(seen.at(-1));
                };
                const timer = setTimeout(() => { document.removeEventListener('surface-status', check); reject(Error(type)); }, 3000);
                document.addEventListener('surface-status', check); check();
            });
            return true;
            """)
            @MainActor func wait(_ type: String, _ field: String, _ value: String, count: Int = 1) async throws -> [String: Any] {
                let received = try await model.page.callJavaScript("return await window.waitForStatus(type, field, value, count);",
                    arguments: ["type": type, "field": field, "value": value, "count": count])
                return try #require(received as? [String: Any])
            }
            let conflict = "Save stopped because the same passage changed."
            document.session.setConflict(.init(message: conflict))
            let state = try await wait("saveState", "state", "conflict")
            #expect(state["detail"] as? String == conflict && state["presentation"] as? String == model.page.presentation)
            #expect(state["dirty"] as? Bool == true)
            for count in 1...2 {
                workspace.notice = "Finish your edit first."
                _ = try await wait("notice", "text", "Finish your edit first.", count: count)
            }
            let events = try await model.page.callJavaScript("return window.statusEvents.filter(m => m.state === 'conflict').length;")
            #expect(events as? Int == 1)
        }
    }

    @Test func asksUseTheInstalledReadingTextAcrossDraftSwitches() async throws {
        let server = try LiveTestBridge(); defer { server.stop() }
        try await withSurface { surface, model, drafts in
            let workspace = EditorWorkspace(directory: drafts, store: nil)
            surface.setWorkspace(workspace)
            let file = drafts.deletingLastPathComponent().appendingPathComponent("reading.md")
            let source = "# Visible section\n\nAn exact quote in its paragraph.\n"
            try source.write(to: file, atomically: true, encoding: .utf8)
            let reference = DocumentReference.file(path: file.path)
            await workspace.openReading(reference)
            workspace.startCollaboration(try await server.configuration())
            defer { workspace.collaboration?.stop() }
            @MainActor func waitForBinding() async throws {
                let deadline = ContinuousClock.now + .seconds(5)
                while true {
                    let state = try await server.request(["op": "state"])
                    if state["document"] as? String == workspace.liveDocumentID.uuidString { return }
                    if ContinuousClock.now >= deadline { throw LiveTestBridge.Failure.deadline }
                    await Task.yield()
                }
            }
            try await waitForBinding()
            let key = try #require(model.page.documentKey), presentation = try #require(model.page.presentation)
            let requestId = UUID().uuidString, range = (source as NSString).range(of: "exact quote")
            let annotation: [String: Any] = ["text": "Explain this.", "quote": "exact quote",
                "quoteRange": ["start": range.location, "end": NSMaxRange(range)]]
            let first = annotation.merging(["requestId": requestId, "threadId": requestId, "presentation": presentation,
                "documentKey": key, "generation": 0]) { _, new in new }
            let accepted = try await request("prompt", fields: first, to: model)
            #expect(accepted["accepted"] as? Bool == true)
            #expect(workspace.documents.isEmpty)

            try await post("command", fields: ["name": "newDraft"], to: model)
            let draft = try #require(workspace.active)
            let wrongDocument = try await request("prompt", fields: first, to: model)
            #expect(wrongDocument["accepted"] as? Bool == false)
            #expect(wrongDocument["fresh"] as? Bool == false)
            await workspace.openReading(reference)
            try await waitForBinding()
            let current = try #require(model.page.presentation)
            #expect(current != presentation && model.page.documentKey == key)
            #expect(workspace.active == nil && workspace.documents.contains(where: { $0 === draft }))
            let receipt = try await request("prompt", fields: first, to: model)
            #expect(receipt["accepted"] as? Bool == true)
            let id = UUID().uuidString
            var batch: [String: Any] = ["requestId": id, "threadId": id, "presentation": presentation,
                "documentKey": key, "annotations": [annotation], "generation": 0]
            let stale = try await request("prompt", fields: batch, to: model)
            #expect(stale["fresh"] as? Bool == true && stale["accepted"] as? Bool == false)
            try await post("edits", fields: ["presentation": presentation, "origin": "person", "baseGeneration": 0,
                "generation": 1, "edits": [["start": 0, "end": 0, "text": "old", "expected": ""]]], to: model)
            #expect(model.page.presentation == current && model.source == source && workspace.active == nil)
            batch["presentation"] = current
            let refreshed = try await request("prompt", fields: batch, to: model)
            #expect(refreshed["accepted"] as? Bool == true)
            let state = try await server.request(["op": "state"])
            let prompts = try #require(state["prompts"] as? [[String: Any]])
            #expect(prompts.count == 2)
            for prompt in prompts {
                let text = try #require(prompt["text"] as? String)
                #expect(text.contains("in its paragraph."))
            }
        }
    }

    @Test func metadataLockWithoutCopyDoesNotCreateAnEditWorkspace() async throws {
        try await withSurface { surface, model, drafts in
            #expect(surface.workspace == nil)
            #expect(!FileManager.default.fileExists(atPath: drafts.path))
            try await post("lock", fields: ["lock": "writing", "copy": false], to: model)
            #expect(model.lock == .writing)
            #expect(surface.workspace == nil)
            #expect(!FileManager.default.fileExists(atPath: drafts.path))
            try await post("lock", fields: ["lock": "reading", "copy": false], to: model)
            #expect(model.lock == .reading)
            #expect(surface.workspace == nil)
            #expect(!FileManager.default.fileExists(atPath: drafts.path))
        }
    }
}
