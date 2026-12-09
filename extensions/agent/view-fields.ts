import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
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
