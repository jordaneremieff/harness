import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Editor,
	Input,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fitCells, plainLine } from "./view-text.ts";

function replacementText(value: string): string {
	return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

/** A single-line field: a label column, then the native pi-tui Input with its cursor and editing keys. */
export class TextField {
	readonly input: Input;
	label: string;
	private readonly change?: (value: string) => void;

	constructor(label: string, value = "", change?: (value: string) => void) {
		this.label = label;
		// The label column names the field, so the input draws no prompt of its own.
		this.input = new Input({ prompt: "" });
		this.place(value);
		this.change = change;
	}

	/** Replace the value with the cursor after its last character, where typing continues it. */
	private place(value: string): void {
		const safe = replacementText(value);
		this.input.setValue("");
		// A bracketed paste is the input's public way to insert text and move the cursor past it.
		if (safe) this.input.handleInput(`\u001b[200~${safe}\u001b[201~`);
	}

	get focused(): boolean {
		return this.input.focused;
	}

	set focused(value: boolean) {
		this.input.focused = value;
	}

	get value(): string {
		return this.input.getValue();
	}

	set value(value: string) {
		this.place(value);
	}

	/** Keys for the input. Returns true when the value or cursor may have changed. */
	handleInput(data: string): boolean {
		const before = this.input.getValue();
		this.input.handleInput(data);
		const after = this.input.getValue();
		if (after !== before) this.change?.(after);
		return true;
	}

	handleMouse(event: TuiMouseEvent, labelWidth: number): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (event.x < labelWidth) return { handled: true, focus: true };
		// Input handles a press and subtracts its default prompt width even with an empty prompt.
		return this.input.handleMouse({
			...event,
			type: "press",
			x: event.x - labelWidth + 2,
			width: Math.max(1, event.width - labelWidth),
		});
	}

	render(width: number, theme: Theme, labelWidth: number, placeholder = ""): string {
		const label = fitCells(theme.fg(this.focused ? "accent" : "muted", plainLine(this.label)), labelWidth);
		const room = Math.max(1, width - labelWidth);
		if (!this.focused && !this.input.getValue() && placeholder)
			return label + fitCells(theme.fg("dim", placeholder), room);
		const [line = ""] = this.input.render(room);
		return label + fitCells(line, room);
	}

	/** Row of the caret within the rendered row: the field's only row. */
	get caretRow(): number {
		return 0;
	}
}

class AreaEditor extends Editor {
	protected override renderTopBorder(): string {
		return "";
	}
	protected override renderBottomBorder(): string {
		return "";
	}
}

/**
 * A multiline field over the native pi-tui Editor: native cursor, paste, word movement and undo.
 * The newline keys insert a line break. A Form takes Enter first (next field, or submit on the last).
 */
export class TextArea {
	readonly editor: Editor;
	label: string;
	private visible: number;
	private caret?: number;
	private editorTop = 0;
	private readonly change?: (value: string) => void;

	constructor(
		label: string,
		theme: Theme,
		requestRender: () => void,
		value = "",
		rows = 4,
		change?: (value: string) => void,
	) {
		this.label = label;
		this.visible = Math.max(1, rows);
		this.change = change;
		const area = this;
		// The editor sizes its viewport from the terminal height; this host gives it the field's rows.
		const host = {
			terminal: {
				get rows() {
					return Math.ceil(area.visible / 0.3);
				},
				get columns() {
					return 200;
				},
			},
			requestRender,
		};
		this.editor = new AreaEditor(host as unknown as TUI, {
			borderColor: (text) => theme.fg("borderMuted", text),
			selectList: {
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("dim", text),
			},
		});
		this.editor.disableSubmit = true;
		this.editor.setText(value);
	}

	set rows(value: number) {
		this.visible = Math.max(1, value);
	}

	get focused(): boolean {
		return this.editor.focused;
	}

	set focused(value: boolean) {
		this.editor.focused = value;
	}

	get value(): string {
		return this.editor.getExpandedText();
	}

	set value(value: string) {
		this.editor.setText(value);
	}

	handleInput(data: string): boolean {
		const before = this.value;
		// Enter is a line break here; the editor's newline binding inserts one.
		this.editor.handleInput(data === "\r" ? "\n" : data);
		const after = this.value;
		if (after !== before) this.change?.(after);
		return true;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.y < 1) return undefined;
		// The field label takes the editor's top border row. Restore any rows hidden above it.
		return this.editor.handleMouse({
			...event,
			x: Math.max(0, event.x - 1),
			y: event.y + this.editorTop,
			width: Math.max(1, event.width - 2),
		});
	}

	/** The label line, then the editor's rows. */
	render(width: number, theme: Theme): string[] {
		const shown = Math.max(1, this.visible);
		const rows = this.editor.render(Math.max(1, width - 2)).slice(1, -1);
		const caret = rows.findIndex((line) => line.includes(CURSOR_MARKER));
		// The editor lays out at least five rows; the window keeps the caret inside the rows shown.
		const top = caret < 0 ? 0 : Math.max(0, Math.min(Math.max(0, rows.length - shown), caret - shown + 1));
		this.editorTop = top;
		this.caret = caret < 0 ? undefined : 1 + caret - top;
		const label = fitCells(theme.fg(this.focused ? "accent" : "muted", plainLine(this.label)), width);
		const edge = theme.fg(this.focused ? "accent" : "borderMuted", "▏");
		const body = rows.slice(top, top + shown).map((line) => `${edge}${fitCells(line, Math.max(1, width - 1))}`);
		while (body.length < shown) body.push(`${edge}${" ".repeat(Math.max(0, width - 1))}`);
		return [label, ...body];
	}

	/** Row of the caret within the rendered rows, when the field has focus. */
	get caretRow(): number | undefined {
		return this.caret;
	}
}
