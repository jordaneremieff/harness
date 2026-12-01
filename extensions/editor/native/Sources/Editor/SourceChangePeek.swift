import AppKit

@MainActor
final class SourceChangePeek: NSView {
    private let table: FileDiffTablePane
    private let title = NSTextField(labelWithString: "")
    private let previous = WorkspaceButton("", symbol: "chevron.up", help: "Previous Change")
    private let next = WorkspaceButton("", symbol: "chevron.down", help: "Next Change")
    private let dismiss = WorkspaceButton("", symbol: "xmark", help: "Close Change Peek")
    private let revert = WorkspaceButton("Revert Change")
    private let engage = WorkspaceButton("Ask…")
    private let copyOld = WorkspaceButton("Copy Old Text")
    private let showDiff = WorkspaceButton("Show Diff")
    private let header = WorkspaceRegion(.panel, line: .bottom)
    private let actions = WorkspaceRegion(.panel, line: .top)

    var onClose: (() -> Void)?
    var onStep: ((Int, CodeChangeHunkID) -> Void)?
    var onRevert: ((CodeChangeHunkID) -> Void)?
    var onAsk: ((CodeChangeHunkID) -> Void)?
    var onNoteFile: ((CodeChangeHunkID) -> Void)?
    var onCopyOld: ((CodeChangeHunkID) -> Void)?
    var onShowDiff: ((CodeChangeHunkID) -> Void)?
    private(set) var change: CodeChangeHunkID?

    override var isFlipped: Bool { true }

    init(path: String) {
        table = FileDiffTablePane(path: path)
        super.init(frame: .zero)
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel("Change Peek")
        clipsToBounds = true
        table.keepsSourceFocus = true
        [header, table, actions].forEach { addSubview($0) }
        [title, previous, next, dismiss].forEach { header.addSubview($0) }
        [showDiff, revert, engage, copyOld].forEach { actions.addSubview($0) }
        for button in [previous, next, dismiss, showDiff, revert, engage, copyOld] { button.refusesFirstResponder = true }
        title.lineBreakMode = .byTruncatingTail
        dismiss.run = { [weak self] in self?.onClose?() }
        NotificationCenter.default.addObserver(self, selector: #selector(applyLook), name: .workspaceStyleDidChange, object: nil)
        applyLook()
    }
    required init?(coder: NSCoder) { nil }

    func show(_ comparison: CodeChangeDiff, id: CodeChangeHunkID, canRevert: Bool, canAsk: Bool) {
        guard let index = comparison.index(of: id) else { return }
        change = id
        let hunk = comparison.hunks[index]
        table.show(comparison, only: id)
        title.stringValue = "Change \(index + 1) of \(comparison.hunks.count)   +\(hunk.newLines.count)  −\(hunk.oldLines.count)"
        previous.run = { [weak self] in self?.onStep?(-1, id) }
        next.run = { [weak self] in self?.onStep?(1, id) }
        revert.isHidden = !canRevert
        revert.run = { [weak self] in self?.onRevert?(id) }
        engage.title = canAsk ? "Ask…" : "Note on File…"
        engage.setAccessibilityLabel(engage.title)
        engage.isHidden = !canAsk && onNoteFile == nil
        engage.run = { [weak self] in
            if canAsk { self?.onAsk?(id) } else { self?.onNoteFile?(id) }
        }
        copyOld.isHidden = hunk.oldLines.isEmpty
        copyOld.run = { [weak self] in self?.onCopyOld?(id) }
        showDiff.isHidden = onShowDiff == nil
        showDiff.run = { [weak self] in self?.onShowDiff?(id) }
        needsLayout = true
    }

    private var barHeight: CGFloat { max(29, WorkspaceStyle.settings.interfaceSize + 14) }
    private var buttons: [WorkspaceButton] { [showDiff, revert, engage, copyOld].filter { !$0.isHidden } }

    private func actionFrames(width: CGFloat) -> [NSRect] {
        var x: CGFloat = 6, y: CGFloat = 0
        let maxWidth = max(0, width - 12)
        return buttons.map { button in
            let w = min(maxWidth, ceil(button.intrinsicContentSize.width) + 12)
            if x > 6, x + w > width - 6 { x = 6; y += barHeight }
            defer { x += w + 4 }
            return NSRect(x: x, y: y + 3, width: w, height: barHeight - 6)
        }
    }

    private func titleWraps(width: CGFloat) -> Bool {
        let measured = (title.stringValue as NSString).size(withAttributes: [.font: title.font ?? WorkspaceStyle.interfaceFont(-1)]).width
        return ceil(measured) + 96 > width
    }

    func preferredHeight(maximum: CGFloat, width: CGFloat? = nil) -> CGFloat {
        let width = width ?? max(400, bounds.width)
        let headerHeight = barHeight * (titleWraps(width: width) ? 2 : 1)
        let footer = actionFrames(width: width).last.map { $0.maxY + 3 } ?? 0
        let bars = headerHeight + footer
        return bars + table.preferredHeight(maximum: maximum - bars, minimumRows: 2)
    }

    override var isOpaque: Bool { true }
    override func draw(_ dirtyRect: NSRect) { WorkspaceStyle.content.setFill(); dirtyRect.fill() }
    override func mouseDown(with event: NSEvent) {}
    override func cancelOperation(_ sender: Any?) { onClose?() }

    @objc private func applyLook() {
        title.font = WorkspaceStyle.interfaceFont(-1, weight: .medium)
        title.textColor = WorkspaceStyle.theme.text
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let width = bounds.width, bar = barHeight
        let wraps = titleWraps(width: width)
        let headerHeight = bar * (wraps ? 2 : 1)
        let frames = actionFrames(width: width)
        let footer = frames.last.map { $0.maxY + 3 } ?? 0
        header.frame = NSRect(x: 0, y: 0, width: width, height: headerHeight)
        table.frame = NSRect(x: 0, y: headerHeight, width: width, height: max(0, bounds.height - headerHeight - footer))
        actions.frame = NSRect(x: 0, y: bounds.height - footer, width: width, height: footer)
        actions.isHidden = frames.isEmpty
        let buttonY = wraps ? bar : 0
        dismiss.frame = NSRect(x: width - 31, y: buttonY + 3, width: 24, height: bar - 6)
        next.frame = dismiss.frame.offsetBy(dx: -29, dy: 0)
        previous.frame = next.frame.offsetBy(dx: -24, dy: 0)
        let labelHeight = title.intrinsicContentSize.height
        title.frame = NSRect(x: 8, y: floor((bar - labelHeight) / 2),
                             width: max(0, wraps ? width - 16 : previous.frame.minX - 12), height: labelHeight)
        for (button, frame) in zip(buttons, frames) { button.frame = frame }
    }
}
