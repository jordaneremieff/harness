(() => {
	const api = (globalThis as unknown as { reader: ReaderCoreAPI }).reader;
	type Field = HTMLInputElement | HTMLTextAreaElement;
	type FieldState = { value: string; start: number; end: number };
	type History = { undo: FieldState[]; redo: FieldState[]; kind: string; at: number };
	// Each text field of a page keeps its own Undo and Redo, as a Mac text field does. WebKit keeps
	// one history for the whole page, so the page records the fields' own steps. Typing runs
	// coalesce into one step.
	api.createFieldHistory = () => {
		const histories = new WeakMap<Field, History>();
		function history(field: Field) {
			let known = histories.get(field);
			if (!known) {
				known = { undo: [], redo: [], kind: "", at: 0 };
				histories.set(field, known);
			}
			return known;
		}
		function state(field: Field): FieldState {
			return { value: field.value, start: field.selectionStart ?? 0, end: field.selectionEnd ?? 0 };
		}
		return {
			record(field, kind) {
				const known = history(field),
					now = Date.now(),
					typing = kind === "insertText" || kind === "insertCompositionText";
				if (!(typing && known.kind === kind && now - known.at < 1500)) known.undo.push(state(field));
				if (known.undo.length > 200) known.undo.shift();
				known.redo.length = 0;
				known.kind = kind;
				known.at = now;
			},
			step(field, name) {
				const known = history(field),
					from = name === "undo" ? known.undo : known.redo,
					to = name === "undo" ? known.redo : known.undo,
					previous = from.pop();
				if (!previous) return;
				to.push(state(field));
				known.kind = "";
				field.value = previous.value;
				field.setSelectionRange(previous.start, previous.end);
				field.dispatchEvent(new Event("input", { bubbles: true }));
			},
		};
	};
})();
