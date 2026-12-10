import Foundation
import MarkdownCore

/// The web page of the Library place (`library.html`) and the read-only preview of a stored
/// document in it. The preview renders as Read does, and its local images load only through this
/// page's own asset table.
@MainActor
public final class LibraryPage {
    public let page: ReaderWebPage
    private let assets = AssetTable()
    private var previewSequence = 0

    public init(webRoot: URL? = nil) {
        page = ReaderWebPage(root: webRoot ?? Bundle.main.resourceURL!.appendingPathComponent("web"), assets: assets, entry: "library.html")
    }

    /// The preview payload of a stored document's latest revision: its identity, standing and
    /// source path, with its blocks and headings in the shape of a document envelope.
    public func preview(root: String, storeId: String, document: String) async throws -> [String: Any] {
        previewSequence += 1
        let sequence = previewSequence
        let reference = DocumentReference.stored(root: root, storeId: storeId, document: document)
        let prepared = try await Task.detached(priority: .userInitiated) { () -> (DocumentSnapshot, RenderedDocument, Standing) in
            let snapshot = try DocumentLoader.load(reference)
            let rendered = MarkdownRenderer.render(snapshot.source, resolver: snapshot.resolver)
            return (snapshot, rendered, ReaderModel.standing(root: root, document: document))
        }.value
        guard sequence == previewSequence else { throw CancellationError() }
        let (snapshot, rendered, standing) = prepared
        assets.update(rendered.assets)
        let blocks: [[String: Any]] = rendered.blocks.map {
            ["key": $0.key, "start": $0.start, "end": $0.end, "type": $0.type, "map": $0.map, "html": $0.html]
        }
        let headings: [[String: Any]] = rendered.outline.map { heading in
            ["level": heading.level, "text": heading.title, "anchor": heading.id,
             "start": rendered.blocks.first(where: { $0.html.contains("id=\"" + heading.id + "\"") })?.start ?? 0]
        }
        let record = snapshot.document
        return [
            "document": [
                "id": document, "kind": record?.kind.rawValue ?? "published",
                "title": Provenance.displayTitle(snapshot, rendered: rendered),
                "revision": snapshot.revision ?? 0, "standing": standing.rawValue,
                "path": snapshot.location.appendingPathComponent("source.md").path,
            ] as [String: Any],
            "blocks": blocks, "headings": headings,
        ]
    }
}
