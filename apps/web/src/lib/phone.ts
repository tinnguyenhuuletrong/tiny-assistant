/** What a phone needs beyond its width: room for the keyboard, sideways swipes, and the back gesture. */

/** A keyboard takes more than this; the browser's own bars take less. */
const KEYBOARD_MIN = 120;

/** The height the keyboard leaves free, for what sizes itself in code. */
export const visibleHeight = () => window.visualViewport?.height ?? window.innerHeight;

/**
 * iOS lays its keyboard over the page and scrolls the page to the field. So the app takes the part that stays visible:
 * `--app-top` and `--app-height` say which, and `.keyboard` drops the space kept for the home bar.
 */
export function followKeyboard(root = document.documentElement): void {
	const viewport = window.visualViewport;
	if (!viewport) return;
	const update = () => {
		// Zoomed in, the viewport is a window on the page, not the room for it.
		if (viewport.scale > 1.01) return;
		const open = window.innerHeight - viewport.height > KEYBOARD_MIN;
		root.classList.toggle("keyboard", open);
		if (open) {
			root.style.setProperty("--app-height", `${viewport.height}px`);
			root.style.setProperty("--app-top", `${viewport.offsetTop}px`);
		} else {
			root.style.removeProperty("--app-height");
			root.style.removeProperty("--app-top");
		}
	};
	viewport.addEventListener("resize", update);
	viewport.addEventListener("scroll", update);
	update();
}

/** Where the system's own back gesture starts. */
const EDGE = 24;
const SWIPE = 56;

/** Whether something between the touch and the page scrolls sideways (code, tables, a toolbar). */
function scrollsSideways(from: Element | null): boolean {
	for (let el = from; el; el = el.parentElement)
		if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
	return false;
}

/** Calls back on a clear sideways swipe of one finger. */
export function onSwipe(el: HTMLElement, done: (direction: "left" | "right") => void): void {
	let start: { x: number; y: number } | undefined;
	el.addEventListener(
		"touchstart",
		(event) => {
			const touch = event.touches[0];
			const ours =
				event.touches.length === 1 &&
				touch &&
				touch.clientX > EDGE &&
				touch.clientX < window.innerWidth - EDGE &&
				!(event.target as Element).closest("input, textarea") &&
				!scrollsSideways(event.target as Element);
			start = ours ? { x: touch.clientX, y: touch.clientY } : undefined;
		},
		{ passive: true },
	);
	el.addEventListener(
		"touchend",
		(event) => {
			const touch = event.changedTouches[0];
			if (!start || !touch) return;
			const x = touch.clientX - start.x;
			const y = touch.clientY - start.y;
			start = undefined;
			// Selecting text drags sideways, too.
			if (window.getSelection()?.isCollapsed === false) return;
			if (Math.abs(x) > SWIPE && Math.abs(x) > Math.abs(y) * 2) done(x > 0 ? "right" : "left");
		},
		{ passive: true },
	);
	el.addEventListener("touchcancel", () => {
		start = undefined;
	});
}

type Watcher = { onclose: (() => void) | null; destroy(): void };

/** Android's back gesture closes what is open instead of leaving the chat. Returns how to stop. */
export function onBack(close: () => void): () => void {
	const CloseWatcher = (window as { CloseWatcher?: new () => Watcher }).CloseWatcher;
	if (!CloseWatcher || !matchMedia("(pointer: coarse)").matches) return () => {};
	const watcher = new CloseWatcher();
	watcher.onclose = close;
	return () => watcher.destroy();
}
