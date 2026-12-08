import { fullId } from "./ownership.ts";

type ViewField = Record<string, unknown>;
interface PlacementView {
	activeWindow: unknown;
	windows: ViewField[];
}
export const PLACEMENT_RACE =
	"Rex does not make the check and move atomic. A concurrent change to the layout, zoom, or server is possible.";

export function exactPlacementAnchor(value: unknown): value is { window: string; block: string } {
	const target = object(value);
	return (
		Object.keys(target).length === 2 &&
		Object.hasOwn(target, "window") &&
		Object.hasOwn(target, "block") &&
		fullId(target.window, "window") &&
		fullId(target.block, "block")
	);
}

export function placementView(raw: unknown, sessionId: string): PlacementView {
	const view = object(raw);
	if (view.session_id !== sessionId || !Array.isArray(view.windows))
		throw new Error("Rex did not return the exact session layout.");
	const windows = view.windows.map(object);
	if (windows.some((window) => !fullId(window.window_id, "window") || !Array.isArray(window.layers)))
		throw new Error("Rex returned an incomplete window layout.");
	return { windows, activeWindow: view.active_window_id };
}

export function placementFocus(view: PlacementView, destination: string) {
	const { activeWindow, windows } = view;
	if (!fullId(activeWindow, "window")) return undefined;
	const activeBlock = windows.find((window) => window.window_id === activeWindow)?.focused_block_id;
	const destinationBlock = windows.find((window) => window.window_id === destination)?.focused_block_id;
	if (!fullId(activeBlock, "block") || !fullId(destinationBlock, "block")) return undefined;
	return { activeWindow, activeBlock, destinationBlock };
}

export function placementAnchor(windows: ViewField[], windowId: string, anchorId: string, sourceId: string): void {
	const window = windows.find((entry) => entry.window_id === windowId);
	if (!window || !tiledNodes(window).some((node) => node.block_id === anchorId))
		throw new Error("The exact anchor is not tiled in the requested window. Resolve it again; no move was sent.");
	if (
		windows.some((entry) =>
			layers(entry).some((layer) => nodes(layer.layout).some((node) => node.block_id === sourceId)),
		)
	)
		throw new Error("The block is already in a window. No move was sent.");
	// Rex can preserve a tiled zoom behind a floating layer with focus. Refuse either report,
	// including a zoom ID that disagrees with the layout, rather than infer that it is inactive.
	if (windows.some((entry) => entry.zoomed_block_id != null || entry.tiled_zoomed_block_id != null))
		throw new Error("A window in the session has an active zoom. No move was sent.");
}

export function verifiedSplit(window: ViewField, splitId: string, anchorId: string, sourceId: string): boolean {
	return tiledNodes(window).some((node) => {
		const split = object(node.split);
		return (
			split.split_id === splitId &&
			split.direction === "horizontal" &&
			object(split.before).block_id === anchorId &&
			object(split.after).block_id === sourceId
		);
	});
}

function layers(window: ViewField): ViewField[] {
	return Array.isArray(window.layers) ? window.layers.map(object) : [];
}
function tiledNodes(window: ViewField): ViewField[] {
	return layers(window)
		.filter((layer) => layer.kind === "tiled")
		.flatMap((layer) => nodes(layer.layout));
}
function nodes(layout: unknown): ViewField[] {
	const pending = [layout];
	const seen: ViewField[] = [];
	while (pending.length) {
		const node = object(pending.pop());
		seen.push(node);
		const split = object(node.split);
		if (split.before) pending.push(split.before);
		if (split.after) pending.push(split.after);
	}
	return seen;
}
function object(value: unknown): ViewField {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as ViewField) : {};
}
