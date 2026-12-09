(() => {
	const root = globalThis as unknown as { reader: ReaderCoreAPI; readerDeferBoot?: boolean };
	const api = root.reader;
	api.boot = (provided) => {
		const host = provided ?? api.createNativeHost(),
			column = document.querySelector<HTMLElement>('[data-role="document"]'),
			scroll = document.querySelector<HTMLElement>("#page");
		if (!column || !scroll) throw new Error("The reader page has no document surface.");
		const controller = api.createController(host),
			source = api.createSourceEditor(controller),
			editor = api.createEditor(controller, column, { scroll, source }),
			ui = api.createUI(host, controller, editor, source);
		host.send("ready");
		return {
			host,
			controller,
			editor,
			source,
			ui,
			dispose() {
				ui.dispose();
				editor.dispose();
				source.dispose();
				controller.dispose();
				host.dispose();
			},
		};
	};
	if (!root.readerDeferBoot) api.boot();
})();
