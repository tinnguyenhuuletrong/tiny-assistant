import { h } from "../../lib/dom.ts";

/** The custom UI's page for a chat (`ui:` in tiny.yaml): the daemon serves it, and it follows the chat by itself. */
export function customView(sessionId: number, title: string): HTMLIFrameElement {
	return h("iframe", { title, src: `/ui/index.html?session=${sessionId}`, class: "custom-view" });
}
