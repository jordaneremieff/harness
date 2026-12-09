import Foundation
import Testing
@testable import AgentAppCore

@Test func lineBufferJoinsSplitLinesAndDropsOversizedOnes() {
    var buffer = LineBuffer()
    #expect(buffer.append(Data("{\"id\":1".utf8)).isEmpty)
    #expect(buffer.append(Data(",\"ok\":true}\n{\"event\":\"x\"}\n\n".utf8)) == [Data("{\"id\":1,\"ok\":true}".utf8), Data("{\"event\":\"x\"}".utf8)])
    let oversized = Data(repeating: 0x61, count: LineBuffer.limit + 1)
    #expect(buffer.append(oversized).isEmpty)
    #expect(buffer.append(Data("tail\n{\"event\":\"y\"}\n".utf8)) == [Data("{\"event\":\"y\"}".utf8)], "the oversized line is dropped whole")
}

@Test func backendMessagesAreRepliesOrEvents() {
    #expect(BackendMessage.parse(Data(#"{"id":3,"ok":false,"error":"no"}"#.utf8)) == .reply(id: 3, ok: false, json: #"{"id":3,"ok":false,"error":"no"}"#))
    #expect(BackendMessage.parse(Data(#"{"event":"conversation"}"#.utf8)) == .event(json: #"{"event":"conversation"}"#))
    #expect(BackendMessage.parse(Data(#"{"id":"3","ok":true}"#.utf8)) == nil)
    #expect(BackendMessage.parse(Data("not json".utf8)) == nil)
    #expect(BackendMessage.parse(Data(#"{"event":"protocol-error","error":"x"}"#.utf8)) == .refused(json: #"{"event":"protocol-error","error":"x"}"#))
}

@Test func pageOperationsSeparateLocalFromBackend() {
    #expect(PageOperation.ready.local && PageOperation.close.local && PageOperation.checkSnapshot.local)
    #expect(!PageOperation.start.local && !PageOperation.`init`.local && !PageOperation.unwatch.local)
    #expect(PageOperation(rawValue: "spawn") == nil)
}

@Test func resourcesServeOnlyTypedFilesInsideTheRoot() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root.appendingPathComponent("app"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    try Data("<p>hi</p>".utf8).write(to: root.appendingPathComponent("index.html"))
    try Data("x".utf8).write(to: root.appendingPathComponent("app/secret.json"))
    let resources = AppResources(root: root)
    let page = try resources.response(for: URL(string: "agent-app://app/index.html?check=1")!)
    #expect(page.response.value(forHTTPHeaderField: "Content-Type") == "text/html; charset=utf-8")
    #expect(page.response.value(forHTTPHeaderField: "Content-Security-Policy")?.contains("connect-src 'none'") == true)
    for address in ["agent-app://app/app/secret.json", "agent-app://app/../index.html", "agent-app://other/index.html", "file:///etc/hosts"] {
        #expect(throws: (any Error).self) { try resources.response(for: URL(string: address)!) }
    }
}
