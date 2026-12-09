import assert from "node:assert/strict";
import { it } from "node:test";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { DashboardMouse } from "./dashboard-mouse.ts";

const event = (
	x: number,
	y: number,
	width: number,
	height: number,
	patch: Partial<TuiMouseEvent> = {},
): TuiMouseEvent => ({
	type: "click",
	button: "left",
	x,
	y,
	screenX: x,
	screenY: y,
	width,
	height,
	shift: false,
	alt: false,
	ctrl: false,
	clickCount: 1,
	...patch,
});
it("a top region callback returning false never activates an earlier region", () => {
	const mouse = new DashboardMouse();
	mouse.reset(80, 24);
	let earlier = 0;
	mouse.add({ x: 0, y: 0, width: 10, height: 10, click: () => earlier++ });
	mouse.add({ x: 0, y: 0, width: 10, height: 10, click: () => false });
	assert.equal(mouse.handle(event(2, 2, 80, 24)), undefined);
	assert.equal(earlier, 0);
});
