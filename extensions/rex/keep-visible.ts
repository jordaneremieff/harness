import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RexSettings } from "./settings.ts";
import { CliTransport, type CliResult, type RexTransport } from "./transport.ts";

type Settings = Pick<RexSettings, "executable" | "maxOutputBytes" | "maxWaitMs">;
type Rect = [number, number, number, number];
type Direction = "horizontal" | "vertical";

/** Share of the conversation pane that a floating pane must cover before it moves. */
export const MIN_COVERED_SHARE = 0.05;
/** Largest difference, in window fractions, between creation bounds and current bounds that counts as unchanged. */
const BOUNDS_TOLERANCE = 0.01;
const MAX_PENDING = 64;
/** Failed moves after which a pane stays where it is. */
export const MAX_FAILED_MOVES = 3;

/** A floating pane that this conversation created, with the bounds that the creation requested. */
export interface FloatedPane {
	blockId: string;
	bounds?: readonly number[];
}

/**
 * What one view shows about a pane that this conversation created:
 * - `covering`: it floats unchanged in front of the conversation and covers at least the minimum share;
 * - `focused`: it has the focus of its window, so somebody works in it, and it waits for a later moment;
 * - `clear`: it floats unchanged but leaves the conversation visible, so it stays where it is;
 * - `arranged`: it was moved, resized, minimized, tiled or taken to another window, so it stays where it is;
 * - `missing`: it no longer exists.
 */
export type PaneState = { kind: "covering"; share: number } | { kind: "focused" | "clear" | "arranged" | "missing" };

/** The conversation's window as one view shows it, while the window's arrangement allows a move. */
export interface ConversationWindow {
	/** The block with the focus of the window, when the view names one. */
	focus?: string;
	/** The conversation's rectangle in window fractions. */
	pane: Rect;
	layers: unknown[];
	/** Blocks of the window's tiled layer. */
	tiled: ReadonlySet<string>;
	/** Each block in a layer of the window that is not tiled, with that layer's kind, bounds and state. */
	floating: ReadonlyMap<string, string>;
}

export interface ConversationKeeper {
	start(ctx: ExtensionContext): void;
	/** Floating panes that this conversation created; each waits for a moment that needs the operator. */
	floated(panes: readonly FloatedPane[]): void;
	/** A moment that needs the operator: the run ended with an answer or an error, or a dialog waits. */
	attention(ctx: ExtensionContext): void;
	idle(): Promise<void>;
	shutdown(): Promise<void>;
}

export interface ConversationKeeperOptions {
	settings: Settings;
	env?: NodeJS.ProcessEnv;
	pid?: number;
	createTransport?: () => RexTransport;
}

function object(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function rect(value: unknown): Rect | undefined {
	if (!Array.isArray(value) || value.length !== 4 || !value.every((n) => typeof n === "number" && Number.isFinite(n)))
		return undefined;
	return value.map((n: number) => Math.min(1, Math.max(0, n))) as Rect;
}

function leaves(layout: unknown): { blockId: string; rect: Rect }[] {
	const found: { blockId: string; rect: Rect }[] = [];
	const pending = [layout];
	while (pending.length && found.length < 256) {
		const node = object(pending.pop());
		const bounds = rect(node.rect);
		if (typeof node.block_id === "string" && bounds) found.push({ blockId: node.block_id, rect: bounds });
		const split = object(node.split);
		if (split.before) pending.push(split.before);
		if (split.after) pending.push(split.after);
	}
	return found;
}

function overlap(a: Rect, b: Rect): number {
	const width = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
	const height = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
	return width > 0 && height > 0 ? width * height : 0;
}

function windows(view: unknown): Record<string, unknown>[] {
	const list = object(view).windows;
	return Array.isArray(list) ? list.map(object) : [];
}

function layersOf(window: Record<string, unknown>): unknown[] {
	return Array.isArray(window.layers) ? window.layers : [];
}

function holds(window: Record<string, unknown>, blockId: string): boolean {
	return layersOf(window).some((layer) => leaves(object(layer).layout).some((leaf) => leaf.blockId === blockId));
}

/**
 * The conversation's window when a move may happen there. Undefined when the view does not hold the
 * conversation, when its window has a zoom, and when the conversation is not in the window's tiled layer:
 * then the operator's arrangement decides what shows. A zoom of the tiled layer stays on behind a floating
 * layer that has focus (`tiled_zoomed_block_id`), and a pane moved into the layout would hide behind it;
 * a server that reports only `zoomed_block_id` ends the zoom with the move.
 */
export function conversationWindow(view: unknown, conversationBlockId: string): ConversationWindow | undefined {
	const window = windows(view).find((candidate) => holds(candidate, conversationBlockId));
	const zoomed = (id: unknown) => typeof id === "string" && id.length > 0;
	if (!window || zoomed(window.zoomed_block_id) || zoomed(window.tiled_zoomed_block_id)) return undefined;
	const layers = layersOf(window);
	const tiledLayer = layers.map(object).find((layer) => layer.kind === "tiled");
	const tiled = leaves(tiledLayer?.layout);
	const pane = tiled.find((leaf) => leaf.blockId === conversationBlockId)?.rect;
	if (!pane || pane[2] <= 0 || pane[3] <= 0) return undefined;
	const floating = new Map<string, string>();
	for (const value of layers) {
		const layer = object(value);
		if (layer.kind === "tiled") continue;
		for (const leaf of leaves(layer.layout))
			floating.set(leaf.blockId, JSON.stringify([layer.kind, layer.bounds, layer.state ?? null]));
	}
	return {
		...(typeof window.focused_block_id === "string" ? { focus: window.focused_block_id } : {}),
		pane,
		layers,
		tiled: new Set(tiled.map((leaf) => leaf.blockId)),
		floating,
	};
}

/**
 * Whether the window's layers that are not tiled are as before a move, apart from the pane that the move took
 * out of them. Another change means that somebody arranges the window, and the decision stops.
 */
export function floatingUnchanged(before: ConversationWindow, after: ConversationWindow, moved: string): boolean {
	for (const [blockId, layer] of after.floating) if (before.floating.get(blockId) !== layer) return false;
	for (const blockId of before.floating.keys()) if (blockId !== moved && !after.floating.has(blockId)) return false;
	return true;
}

/** True when the layer still has the bounds that its creation requested, so nobody has moved or resized it. */
function unchanged(layer: Record<string, unknown>, created: readonly number[] | undefined): boolean {
	if (created === undefined) return true;
	const current = rect(layer.bounds);
	return (
		current !== undefined &&
		created.length === 4 &&
		current.every((value, index) => Math.abs(value - (created[index] ?? Number.NaN)) <= BOUNDS_TOLERANCE)
	);
}

/** The state of one pane that this conversation created, from one view of the conversation's window. */
export function paneState(
	view: unknown,
	window: ConversationWindow,
	blockId: string,
	created: readonly number[] | undefined,
): PaneState {
	if (window.tiled.has(blockId)) return { kind: "arranged" };
	for (const value of window.layers) {
		const layer = object(value);
		if (layer.kind === "tiled") continue;
		const leaf = leaves(layer.layout).find((candidate) => candidate.blockId === blockId);
		if (!leaf) continue;
		// A layer kind other than floating is a presentation that this extension does not know, so it stays. Rex does
		// not draw a minimized layer: somebody put it away, and it covers nothing.
		if (layer.kind !== "floating" || layer.state === "minimized" || !unchanged(layer, created))
			return { kind: "arranged" };
		if (window.focus === blockId) return { kind: "focused" };
		const share = overlap(window.pane, leaf.rect) / (window.pane[2] * window.pane[3]);
		return share >= MIN_COVERED_SHARE ? { kind: "covering", share } : { kind: "clear" };
	}
	return windows(view).some((other) => holds(other, blockId)) ? { kind: "arranged" } : { kind: "missing" };
}

/** Side by side when the conversation's pixels are at least as wide as tall, otherwise one above the other. */
export function dockDirection(size: unknown): Direction {
	const terminal = object(size);
	const width = Number(terminal.columns) * Number(terminal.cell_width_px);
	const height = Number(terminal.rows) * Number(terminal.cell_height_px);
	return Number.isFinite(width) && Number.isFinite(height) && height > width ? "vertical" : "horizontal";
}

function textOf(content: unknown): boolean {
	return (
		Array.isArray(content) &&
		content.some((part) => {
			const value = object(part);
			return value.type === "text" && typeof value.text === "string" && value.text.trim().length > 0;
		})
	);
}

/**
 * Whether a settled run left something for the operator: its last model message is an answer with text
 * or an error. A run that ended in a tool call, such as a quiet turn while background work continues, or that
 * was aborted, did not.
 */
export function runAnswered(branch: readonly unknown[], aborted: boolean): boolean {
	if (aborted) return false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = object(branch[index]);
		if (entry.type !== "message") continue;
		const message = object(entry.message);
		if (message.role === "assistant")
			return message.stopReason === "error" || (message.stopReason !== "aborted" && textOf(message.content));
		if (message.role === "user" || message.role === "toolResult") return false;
	}
	return false;
}

export function createConversationKeeper(options: ConversationKeeperOptions): ConversationKeeper {
	return new Keeper(options);
}

class CliCallError extends Error {}

interface Waiting {
	bounds?: readonly number[];
	failures: number;
}

/** One move request: the pane, and the anchor and direction that placed it. */
interface Attempt {
	paneId: string;
	anchor: string;
	direction: Direction;
}

class Keeper implements ConversationKeeper {
	private readonly env: NodeJS.ProcessEnv;
	private readonly pid: number;
	private readonly createTransport: () => RexTransport;
	private readonly pending = new Map<string, Waiting>();
	/** The last pane that this keeper docked, and the direction in which later panes stack beside it. */
	private docked: { blockId: string; direction: Direction } | undefined;
	private active = false;
	private ctx: ExtensionContext | undefined;
	private controller: AbortController | undefined;
	private transport: RexTransport | undefined;
	private running: Promise<void> | undefined;
	private requested = false;
	private warned = false;
	private readonly options: ConversationKeeperOptions;

	constructor(options: ConversationKeeperOptions) {
		this.options = options;
		this.env = options.env ?? process.env;
		this.pid = options.pid ?? process.pid;
		this.createTransport = options.createTransport ?? (() => new CliTransport(options.settings.executable, this.env));
	}

	start(ctx: ExtensionContext): void {
		this.stop();
		this.active = true;
		this.ctx = ctx;
		this.controller = new AbortController();
		this.transport = this.createTransport();
	}

	floated(panes: readonly FloatedPane[]): void {
		if (!this.active) return;
		for (const pane of panes) {
			if (this.pending.size >= MAX_PENDING) break;
			this.pending.set(pane.blockId, { ...(pane.bounds ? { bounds: pane.bounds } : {}), failures: 0 });
		}
	}

	attention(ctx: ExtensionContext): void {
		if (!this.active || this.pending.size === 0) return;
		this.ctx = ctx;
		this.requested = true;
		this.startPump();
	}

	private startPump(): void {
		if (this.running || !this.active || !this.requested) return;
		this.running = this.pump().finally(() => {
			this.running = undefined;
			this.startPump();
		});
	}

	async idle(): Promise<void> {
		while (this.running) await this.running;
	}

	async shutdown(): Promise<void> {
		const running = this.running;
		this.stop();
		await running?.catch(() => undefined);
	}

	private stop(): void {
		this.active = false;
		this.controller?.abort();
		this.transport?.dispose();
		this.controller = undefined;
		this.transport = undefined;
		this.pending.clear();
		this.docked = undefined;
		this.requested = false;
	}

	private async pump(): Promise<void> {
		while (this.requested && this.active) {
			this.requested = false;
			const controller = this.controller;
			const transport = this.transport;
			const ctx = this.ctx;
			if (!controller || !transport || !ctx) return;
			try {
				await this.place(ctx, transport, controller.signal);
			} catch (error) {
				// A failed read changes nothing, so every pane keeps waiting for a later moment.
				if (!controller.signal.aborted) this.warn(ctx, error);
			}
		}
	}

	/**
	 * Moves the waiting panes that cover the conversation, one at a time. Each move follows its own view of
	 * the window with no other request between them, and a pane is decided only from the latest view: Rex
	 * offers no conditional move, so an arrangement that changes between that view and the move can still
	 * lose to the move. A change of the window's focus during the decision stops it.
	 */
	private async place(ctx: ExtensionContext, transport: RexTransport, signal: AbortSignal): Promise<void> {
		const blockId = this.env.REX_BLOCK;
		if (ctx.mode !== "tui" || !blockId) return;
		const sessionId = await this.holder(ctx, transport, signal, blockId);
		if (!sessionId) return;
		const block = { session_id: sessionId, block_id: blockId, args: {} };
		const processes = object(await this.api(ctx, transport, signal, "com.superlogical.terminal.process", block));
		if (object(processes.foreground).pid !== this.pid) return;
		const size = await this.api(ctx, transport, signal, "com.superlogical.terminal.size", block);
		const attempted = new Set<string>();
		let before: { window: ConversationWindow; moved: string } | undefined;
		let unconfirmed: Attempt | undefined;
		for (;;) {
			const view = await this.view(ctx, transport, signal, sessionId, unconfirmed);
			// An unconfirmed move is settled from this view before anything else decides, also when the decision stops.
			if (unconfirmed) this.reconcile(unconfirmed, blockId, view);
			unconfirmed = undefined;
			const window = conversationWindow(view, blockId);
			if (!window || disturbed(before, window)) return;
			const next = this.next(view, window, attempted);
			if (next === undefined) return;
			attempted.add(next);
			before = { window, moved: next };
			const attempt = { paneId: next, ...this.placement(blockId, size, window) };
			const response = await this.call(ctx, transport, signal, "session.move_block", {
				session_id: sessionId,
				block_id: next,
				anchor_block_id: attempt.anchor,
				direction: attempt.direction,
				side: "after",
				ratio: 0.5,
			});
			if (succeeded(response)) this.dock(blockId, attempt);
			else {
				this.warn(ctx, new CliCallError(cliError("session.move_block", response)));
				unconfirmed = attempt;
			}
		}
	}

	/**
	 * The session that holds the conversation's block now: a block keeps its ID when its tab moves to another session.
	 * A lookup without a caller context searches every session.
	 */
	private async holder(
		ctx: ExtensionContext,
		transport: RexTransport,
		signal: AbortSignal,
		blockId: string,
	): Promise<string | undefined> {
		const found = object(
			await this.api(ctx, transport, signal, "target.resolve", { kinds: ["block"], queries: [blockId] }),
		);
		const entry = object(Array.isArray(found.results) ? found.results[0] : undefined);
		const session = object(entry.target).session_id;
		return entry.status === "resolved" && typeof session === "string" && session ? session : undefined;
	}

	/** Settles the waiting panes that this view decides, and returns the first covering pane not yet attempted. */
	private next(view: unknown, window: ConversationWindow, attempted: ReadonlySet<string>): string | undefined {
		let next: string | undefined;
		for (const [paneId, waiting] of [...this.pending]) {
			const state = paneState(view, window, paneId, waiting.bounds);
			if (state.kind === "covering") next ??= attempted.has(paneId) ? undefined : paneId;
			else if (state.kind !== "focused") this.pending.delete(paneId);
		}
		return next;
	}

	/** The view; when it cannot be read after a move that Rex did not confirm, that move counts as failed. */
	private async view(
		ctx: ExtensionContext,
		transport: RexTransport,
		signal: AbortSignal,
		sessionId: string,
		unconfirmed: Attempt | undefined,
	): Promise<unknown> {
		try {
			return await this.api(ctx, transport, signal, "session.view", { session_id: sessionId });
		} catch (error) {
			if (unconfirmed) this.failed(unconfirmed.paneId);
			throw error;
		}
	}

	/** A move that failed or got no answer counts as made only when the view shows the pane tiled beside the conversation. */
	private reconcile(attempt: Attempt, conversationBlockId: string, view: unknown): void {
		if (tiledWith(view, conversationBlockId, attempt.paneId)) this.dock(conversationBlockId, attempt);
		else this.failed(attempt.paneId);
	}

	private failed(paneId: string): void {
		const waiting = this.pending.get(paneId);
		if (waiting && ++waiting.failures >= MAX_FAILED_MOVES) this.pending.delete(paneId);
	}

	/** Beside the pane that this keeper docked last when it is still tiled here, otherwise beside the conversation. */
	private placement(
		conversationBlockId: string,
		size: unknown,
		window: ConversationWindow,
	): { anchor: string; direction: Direction } {
		if (this.docked && window.tiled.has(this.docked.blockId))
			return { anchor: this.docked.blockId, direction: this.docked.direction };
		return { anchor: conversationBlockId, direction: dockDirection(size) };
	}

	/** Records a docked pane; later panes stack in its space, so the conversation keeps its share. */
	private dock(conversationBlockId: string, attempt: Attempt): void {
		this.pending.delete(attempt.paneId);
		const direction =
			attempt.anchor === conversationBlockId
				? attempt.direction === "horizontal"
					? "vertical"
					: "horizontal"
				: attempt.direction;
		this.docked = { blockId: attempt.paneId, direction };
	}

	private call(
		ctx: ExtensionContext,
		transport: RexTransport,
		signal: AbortSignal,
		method: string,
		args: Record<string, unknown>,
	): Promise<CliResult> {
		signal.throwIfAborted();
		const prefix = [
			"--autostart=false",
			"--color=never",
			"--timeout=10s",
			...(this.env.REX_SERVER ? ["--server", this.env.REX_SERVER] : []),
		];
		return transport.run([...prefix, "api", "call", method, JSON.stringify(args)], {
			cwd: ctx.cwd,
			signal,
			timeoutMs: this.options.settings.maxWaitMs,
			maxOutputBytes: this.options.settings.maxOutputBytes,
		});
	}

	private async api(
		ctx: ExtensionContext,
		transport: RexTransport,
		signal: AbortSignal,
		method: string,
		args: Record<string, unknown>,
	): Promise<unknown> {
		const response = await this.call(ctx, transport, signal, method, args);
		if (!succeeded(response)) throw new CliCallError(cliError(method, response));
		try {
			return JSON.parse(response.stdout);
		} catch {
			throw new Error(`Rex did not return complete JSON for ${method}.`);
		}
	}

	private warn(ctx: ExtensionContext, error: unknown): void {
		if (this.warned || !ctx.hasUI) return;
		this.warned = true;
		const detail = (error instanceof Error ? error.message : String(error))
			.replace(/[\p{Cc}\p{Cf}]/gu, " ")
			.replace(/\s+/gu, " ")
			.trim()
			.slice(0, 300);
		const subject = "Rex could not move a floating pane off this conversation";
		ctx.ui.notify(detail ? `${subject}: ${detail}` : `${subject}.`, "warning");
	}
}

/** Whether the pane is in the tiled layer of the conversation's window, whatever that window's zoom. */
function tiledWith(view: unknown, conversationBlockId: string, paneId: string): boolean {
	const window = windows(view).find((candidate) => holds(candidate, conversationBlockId));
	const tiledLayer = window
		? layersOf(window)
				.map(object)
				.find((layer) => layer.kind === "tiled")
		: undefined;
	return leaves(tiledLayer?.layout).some((leaf) => leaf.blockId === paneId);
}

/**
 * Whether the focus or the floating layers of the window changed since the view before the last move, apart
 * from that move: then somebody arranges the window, and the remaining panes wait.
 */
function disturbed(
	before: { window: ConversationWindow; moved: string } | undefined,
	after: ConversationWindow,
): boolean {
	return (
		before !== undefined &&
		(after.focus !== before.window.focus || !floatingUnchanged(before.window, after, before.moved))
	);
}

function succeeded(response: CliResult): boolean {
	return response.outcome === "exited" && response.exitCode === 0 && !response.truncated;
}

function cliError(method: string, response: CliResult): string {
	const stderr = response.stderr.replace(/\s+/gu, " ").trim().slice(0, 200);
	if (response.outcome !== "exited") return `${method}: ${response.outcome}`;
	if (response.truncated) return `${method}: output limit`;
	return `${method}: exit ${response.exitCode}${stderr ? `: ${stderr}` : ""}`;
}
