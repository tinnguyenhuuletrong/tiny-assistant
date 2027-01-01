import { h } from "../../lib/dom.ts";
import { applyPalette, onPalette } from "../../lib/palette.ts";

/** The custom UI's page for a chat (`ui:` in tiny.yaml): the daemon serves it, and it follows the chat by itself. */
export function customView(sessionId: number, title: string): HTMLIFrameElement {
	const color = () => {
		if (frame.contentDocument) applyPalette(frame.contentDocument);
	};
	const frame = h("iframe", {
		title,
		src: `/ui/index.html?session=${sessionId}`,
		class: "custom-view",
		onload: color,
	});
	const stop = onPalette(() => (frame.isConnected ? color() : stop()));
	return frame;
}
