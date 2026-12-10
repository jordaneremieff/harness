#if READER_CHECKS
import AppKit
import WebKit

/// The overflow grid of every check mode. At each state that a mode visits, the probe sets the
/// check window's content width and the web view's page zoom to each combination of the grid
/// whose effective width (width ÷ level) is at least the floor, lets layout settle and measures:
/// the page and each surface scroller never scroll sideways (code views excepted); no visible
/// element reaches past the right edge or is cut by a clipping ancestor, except text that elides
/// by design, whose key part (a tree or changed-file row's name) still shows; the place line
/// passes `PlaceLineProbe.judge`, which never lets the file name elide; and the bar's controls
/// do not overlap. Width and level return to their values before the probe.
@MainActor
enum OverflowProbe {
    static let widths: [Double] = [300, 360, 420, 560, 820, 1175]
    static let levels: [Double] = [0.75, 1, 1.5, 2, 2.5, 3]
    /// Below this effective width the page may scroll sideways as a whole.
    static let floor: Double = 280
    /// Grouped by level, so the page zoom changes once per level and the width within it. A page
    /// that shows code keeps graphics memory for each change of both together, so pairs that change
    /// both at every step exhaust the web process within one check run.
    static var combinations: [(width: Double, level: Double)] {
        levels.flatMap { level in widths.filter { $0 / level >= floor }.map { ($0, level) } }
    }

    /// The fixed views captured for each surface on a clean run.
    static let cleanViews: [(width: Double, level: Double)] = [(420, 2), (820, 1.5)]

    struct Failure {
        var mode: String
        var state: String
        var surface: String
        var width: Double
        var level: Double
        var kind: String
        var selector: String
        var measure: String

        var json: [String: Any] {
            ["mode": mode, "state": state, "surface": surface, "width": width, "level": level, "kind": kind, "selector": selector, "measure": measure]
        }
    }

    static var mode = ""
    static var images: URL?
    static var states = 0
    /// States whose page equals one already probed: the grid sets its own widths and levels, so an
    /// equal page gives equal measures, and a capture of the same state in another width or
    /// appearance is probed once.
    static var repeats = 0
    private static var seen: Set<String> = []
    /// States left out because a menu was open: a new width closes the reader's menus by design,
    /// so a probe there would change the state that the check goes on to use.
    static var withMenu = 0
    static var probes = 0
    static var failures: [Failure] = []
    private static var worst: [String: (count: Int, file: String)] = [:]
    private static var clean: [String: [String]] = [:]
    private static var shown: [WeakView] = []

    private struct WeakView {
        weak var view: WKWebView?
    }

    static func start(mode: String, images: URL?) {
        self.mode = mode
        self.images = images
        states = 0
        probes = 0
        withMenu = 0
        repeats = 0
        seen = []
        failures = []
        worst = [:]
        clean = [:]
        shown = []
    }

    /// Records a reader page that a check shows, for `runShown`.
    static func register(_ view: WKWebView) {
        guard !mode.isEmpty else { return }
        shown.removeAll { $0.view == nil || $0.view === view }
        shown.append(WeakView(view: view))
    }

    /// Probes every registered page that still shows in a window, then forgets them.
    static func runShown(_ label: String) async {
        let views = shown.compactMap(\.view)
        shown = []
        for view in views where view.window?.isVisible == true {
            await run(view, label)
        }
    }

    static func run(_ view: WKWebView, _ label: String) async {
        guard !mode.isEmpty, let window = view.window, window.isVisible else { return }
        let size = window.contentLayoutRect.size
        let zoom = view.pageZoom
        let menuOpen = (try? await view.callAsyncJavaScript("return [...document.querySelectorAll('[role=\"menu\"]')].some(m => m.matches(':popover-open') || (!m.hidden && !m.hasAttribute('popover') && m.checkVisibility()));",
                                                           arguments: [:], in: nil, contentWorld: .page)) as? Bool == true
        if menuOpen { withMenu += 1; return }
        let key = (try? await view.callAsyncJavaScript(stateKey, arguments: [:], in: nil, contentWorld: .page)) as? String ?? UUID().uuidString
        if seen.contains(key) { repeats += 1; return }
        seen.insert(key)
        guard let first = await measure(view) else { return }
        let surface = first.surface
        states += 1
        var found: [(width: Double, level: Double, failures: [Failure])] = []
        for combination in combinations {
            resize(window, width: combination.width, height: size.height)
            if view.pageZoom != combination.level { view.pageZoom = combination.level }
            guard let result = await measure(view) else { continue }
            probes += 1
            let recorded = result.failures.map {
                Failure(mode: mode, state: label, surface: surface, width: combination.width, level: combination.level,
                        kind: $0.kind, selector: $0.selector, measure: $0.measure)
            }
            failures += recorded
            if !recorded.isEmpty { found.append((combination.width, combination.level, recorded)) }
        }
        await captures(view, window: window, height: size.height, surface: surface, found: found)
        // The check that resumes after the probe reads layout and clicks at once, so the page must
        // hold the restored width and level's styles before it returns.
        resize(window, width: size.width, height: size.height)
        view.pageZoom = zoom
        _ = await settle(view)
    }

    /// The page's state apart from its width and appearance: the page, the app's attributes, open
    /// layers, hidden parts and the text outside the place line and hover help.
    static let stateKey = """
    const app = document.getElementById('app');
    if (!app) return location.pathname + document.body.textContent.length;
    const attrs = [...app.attributes].filter(a => a.name !== 'style').map(a => a.name + '=' + a.value).join(' ');
    const open = [...document.querySelectorAll(':popover-open, dialog[open]')].map(e => e.id).join(',');
    const skip = new Set([...document.querySelectorAll('#location, #tip')]);
    let text = '';
    const walk = n => { for (const c of n.childNodes) { if (skip.has(c)) continue; if (c.nodeType === 3) text += c.data; else walk(c); } };
    walk(app);
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return [location.pathname, attrs, open, app.querySelectorAll('[hidden]').length, app.querySelectorAll('*').length, text.length, h >>> 0].join('|');
    """

    /// The physical footprint of a web view's content process in MiB, read with `footprint`, or
    /// nil when the tool gives none.
    static func footprintMB(_ view: WKWebView) -> Double? {
        guard let pid = (view.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value, pid > 0 else { return nil }
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/footprint")
        process.arguments = ["--pid", String(pid)]
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let out = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        guard let match = out.firstMatch(of: /Footprint: ([0-9.]+) ([KMG])B/), let value = Double(match.1) else { return nil }
        switch match.2 { case "G": return value * 1024; case "K": return value / 1024; default: return value }
    }

    static func resize(_ window: NSWindow, width: Double, height: Double) {
        window.setContentSize(NSSize(width: width, height: height))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private static func captures(_ view: WKWebView, window: NSWindow, height: Double, surface: String, found: [(width: Double, level: Double, failures: [Failure])]) async {
        guard let images else { return }
        if let top = found.max(by: { $0.failures.count < $1.failures.count }), top.failures.count > (worst[surface]?.count ?? 0) {
            resize(window, width: top.width, height: height)
            view.pageZoom = top.level
            if let file = await capture(view, surface: surface, width: top.width, level: top.level) {
                if let previous = worst[surface]?.file, previous != file { try? FileManager.default.removeItem(at: images.appendingPathComponent(previous)) }
                worst[surface] = (top.failures.count, file)
            }
        }
        guard clean[surface] == nil else { return }
        var files: [String] = []
        for item in cleanViews {
            resize(window, width: item.width, height: height)
            view.pageZoom = item.level
            if let file = await capture(view, surface: surface, width: item.width, level: item.level) { files.append(file) }
        }
        clean[surface] = files
    }

    private static func capture(_ view: WKWebView, surface: String, width: Double, level: Double) async -> String? {
        guard let images, await settle(view) else { return nil }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = view.bounds
        configuration.snapshotWidth = NSNumber(value: view.bounds.width)
        guard let image = try? await view.takeSnapshot(configuration: configuration), let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff), let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
        let name = "zoom-\(surface)-\(Int(width))-\(String(format: "%g", level)).png"
        do { try png.write(to: images.appendingPathComponent(name)) } catch { return nil }
        return name
    }

    /// WebKit applies the media-query styles of a new page zoom only after the current task, so the
    /// settle waits a task and then reads layout. An off-screen window delivers no animation frames.
    static func settle(_ view: WKWebView) async -> Bool {
        let script = "await new Promise(r => setTimeout(r, 100)); void document.documentElement.getBoundingClientRect(); void document.body?.offsetWidth; " + CheckRunner.settleFrame
        let first = try? await view.callAsyncJavaScript(script, arguments: [:], in: nil, contentWorld: .page)
        _ = try? await view.callAsyncJavaScript(CheckRunner.settleFrame, arguments: [:], in: nil, contentWorld: .page)
        return first as? Bool == true
    }

    private struct Measured {
        var surface: String
        var failures: [(kind: String, selector: String, measure: String)]
    }

    private static func measure(_ view: WKWebView) async -> Measured? {
        guard await settle(view),
              let value = (try? await view.callAsyncJavaScript(script, arguments: [:], in: nil, contentWorld: .page)) as? [String: Any],
              let surface = value["surface"] as? String else { return nil }
        var rows = (value["failures"] as? [[String: Any]] ?? []).map {
            (kind: $0["kind"] as? String ?? "", selector: $0["selector"] as? String ?? "", measure: $0["measure"] as? String ?? "")
        }
        if let place = await PlaceLineProbe.measure(view) {
            let (pass, values) = PlaceLineProbe.judge(place, narrowName: nil)
            if !pass { rows.append((kind: "place-line-hides-file-name", selector: "#location .tail", measure: values)) }
        }
        return Measured(surface: surface, failures: rows)
    }

    /// The mode's check over every probed state. A run that probed nothing fails. With an image
    /// directory, a surface with failures keeps only its worst capture, and the directory gets
    /// every failure as `overflow-grid-<mode>.json`.
    static func finish() -> Verification.Check {
        var bySurface: [String: Int] = [:]
        for failure in failures { bySurface[failure.surface, default: 0] += 1 }
        if let images {
            for surface in bySurface.keys {
                for file in clean[surface] ?? [] where file != worst[surface]?.file {
                    try? FileManager.default.removeItem(at: images.appendingPathComponent(file))
                }
            }
            let report: [String: Any] = ["mode": mode, "states": states, "probes": probes, "failures": failures.map(\.json)]
            if let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) {
                try? data.write(to: images.appendingPathComponent("overflow-grid-\(mode).json"))
            }
        }
        let surfaces = bySurface.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", ")
        let worstCases = Dictionary(grouping: failures) { "\($0.surface) \(Int($0.width)) px × \(String(format: "%g", $0.level))" }
            .sorted { $0.value.count > $1.value.count }.prefix(6).map { "\($0.key): \($0.value.count)" }.joined(separator: "; ")
        let samples = failures.prefix(12).map { "\($0.state) [\($0.surface) \(Int($0.width))×\(String(format: "%g", $0.level))] \($0.kind) \($0.selector): \($0.measure)" }
        let shotFiles = (worst.values.map(\.file) + clean.filter { bySurface[$0.key] == nil }.flatMap(\.value)).sorted()
        return .init(name: "overflow-grid", pass: states > 0 && failures.isEmpty,
                     detail: "\(states) states × \(combinations.count) combinations probed (\(probes) measured, \(repeats) repeats of a probed state and \(withMenu) with a menu open left out), \(failures.count) failures"
                        + (surfaces.isEmpty ? "" : " by surface: \(surfaces)")
                        + (worstCases.isEmpty ? "" : ". Worst: \(worstCases)")
                        + (samples.isEmpty ? "" : ". " + samples.joined(separator: " | "))
                        + (shotFiles.isEmpty ? "" : ". Images: \(shotFiles.joined(separator: ", "))"))
    }

    /// Measures the page at its present width and zoom. Each failure names its kind, a short
    /// selector and the measure; one record per kind and selector.
    static let script = """
    const root = document.documentElement, vw = root.clientWidth, vh = root.clientHeight;
    const app = document.getElementById('app');
    const surface = !app ? (document.querySelector('[data-role="version-refused"]') ? 'refused' : 'page')
      : app.hasAttribute('data-project') ? (app.dataset.view || 'project')
      : document.querySelector('#overlay:not([hidden])') ? 'overlay' : (app.dataset.surface || 'read');
    const code = '.code, #source-input, #source-highlight, .doc pre, .doc .code-rendered, .doc .table-frame, .reply-md pre, .reply-md .table-frame';
    const scrollExempt = code + ', .project-scroll';
    const failures = [], seen = new Set();
    const label = e => {
      let s = e.tagName.toLowerCase();
      if (e.id) return s + '#' + e.id;
      const classes = [...e.classList].slice(0, 2);
      if (classes.length) s += '.' + classes.join('.');
      const role = e.getAttribute('data-role');
      if (role) s += '[data-role="' + role + '"]';
      const holder = e.parentElement?.closest('[id]');
      return (holder && holder.id !== 'app' ? '#' + holder.id + ' ' : '') + s;
    };
    const add = (kind, e, measure) => {
      const selector = typeof e === 'string' ? e : label(e), key = kind + ' ' + selector;
      if (seen.has(key)) return;
      seen.add(key);
      failures.push({ kind, selector, measure });
    };
    const px = n => Math.round(n * 10) / 10;
    const scrolls = v => v === 'auto' || v === 'scroll';
    const clips = v => v === 'hidden' || v === 'clip';
    const elided = e => getComputedStyle(e).textOverflow === 'ellipsis' && e.scrollWidth > e.clientWidth + 1;
    const se = document.scrollingElement;
    if (se && se.scrollWidth > se.clientWidth + 1) add('page-scrolls-sideways', 'document', 'scrollWidth ' + se.scrollWidth + ' > clientWidth ' + se.clientWidth);
    const clippedBy = (e, r) => {
      for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (scrolls(s.overflowX) || scrolls(s.overflowY)) return null;
        if (s.textOverflow === 'ellipsis') return null;
        const ar = a.getBoundingClientRect();
        const x = clips(s.overflowX), y = clips(s.overflowY);
        const outX = r.right <= ar.left + 1 || r.left >= ar.right - 1, outY = r.bottom <= ar.top + 1 || r.top >= ar.bottom - 1;
        if ((x && outX) || (y && outY)) return null;
        if (x && (r.right > ar.right + 1 || r.left < ar.left - 1)) return [a, 'box ' + px(r.left) + '–' + px(r.right) + ' outside ' + px(ar.left) + '–' + px(ar.right)];
        if (y && (r.bottom > ar.bottom + 1 || r.top < ar.top - 1)) return [a, 'box ' + px(r.top) + '–' + px(r.bottom) + ' outside ' + px(ar.top) + '–' + px(ar.bottom) + ' vertically'];
      }
      return null;
    };
    const check = e => {
      if (!e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const s = getComputedStyle(e);
      if ((scrolls(s.overflowX)) && !e.matches(scrollExempt) && e.scrollWidth > e.clientWidth + 1)
        add('scrolls-sideways', e, 'scrollWidth ' + e.scrollWidth + ' > clientWidth ' + e.clientWidth);
      // A file or diff view is as wide as its longest line; its scroller is the box that must fit.
      if (r.right > vw + 1 && !e.matches('.code')) add('beyond-right-edge', e, 'right ' + px(r.right) + ' > viewport ' + vw);
      const clipped = clippedBy(e, r);
      if (clipped) add('clipped', e, clipped[1] + ' of ' + label(clipped[0]));
      if (clips(s.overflowX) && s.textOverflow !== 'ellipsis' && e.scrollWidth > e.clientWidth + 1 && !e.matches(code))
        add('cuts-its-content', e, 'scrollWidth ' + e.scrollWidth + ' > clientWidth ' + e.clientWidth);
      const row = elided(e) ? e.closest('.tree-row, .file-row') : null;
      const name = row?.querySelector('.name');
      if (name && elided(name)) add('file-name-elided', name, '"' + name.textContent + '" scrollWidth ' + name.scrollWidth + ' > clientWidth ' + name.clientWidth);
    };
    const visit = e => {
      if (!e.getClientRects().length && getComputedStyle(e).display !== 'contents') return;
      check(e);
      if (e.matches(code) || e instanceof SVGElement) return;
      for (const child of e.children) visit(child);
    };
    visit(app ?? document.body);
    for (const bar of document.querySelectorAll('.bar, .tabs')) {
      if (!bar.checkVisibility()) continue;
      const br = bar.getBoundingClientRect();
      const selector = bar.classList.contains('tabs') ? '#b-explorer, #b-all-tabs, #b-new-tab, .tab' : 'button, input, select, [role="button"], .title, .status';
      const controls = [...bar.querySelectorAll(selector)]
        .filter(c => c.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        .map(c => [c, c.getBoundingClientRect()]).filter(([, r]) => r.width >= 1 && r.height >= 1);
      for (const [c, r] of controls) {
        if (r.top < br.top - 1 || r.bottom > br.bottom + 1) add('outside-the-bar', c, 'box ' + px(r.top) + '–' + px(r.bottom) + ' outside bar ' + px(br.top) + '–' + px(br.bottom));
      }
      for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
        const [a, ar] = controls[i], [b, bRect] = controls[j];
        if (a.contains(b) || b.contains(a)) continue;
        const w = Math.min(ar.right, bRect.right) - Math.max(ar.left, bRect.left), h = Math.min(ar.bottom, bRect.bottom) - Math.max(ar.top, bRect.top);
        if (w > 1 && h > 1) add('bar-controls-overlap', label(a) + ' / ' + label(b), 'overlap ' + px(w) + '×' + px(h));
      }
    }
    return { surface, failures, viewport: [vw, vh] };
    """
}
#endif
