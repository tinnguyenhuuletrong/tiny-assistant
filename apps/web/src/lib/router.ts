import { chatHash, parseChatHash } from "@tiny/core";

/** Hash routing (`#/`, `#/s/:id`, `#/s/:id/c/:callId` for a tool call in it), so the daemon can serve the build as plain static files. */
export type Route = { name: "home" } | { name: "session"; id: number; callId?: string };

export function route(): Route {
	const chat = parseChatHash(location.hash);
	return chat ? { name: "session", ...chat } : { name: "home" };
}

/** Run `listener` when the route changes; returns the unsubscribe. */
export function onRoute(listener: (route: Route) => void): () => void {
	const handler = () => listener(route());
	window.addEventListener("hashchange", handler);
	return () => window.removeEventListener("hashchange", handler);
}

export function hrefFor(target: Route): string {
	return target.name === "session" ? chatHash(target.id, target.callId) : "#/";
}

export function navigate(target: Route, options: { replace?: boolean } = {}): void {
	const href = hrefFor(target);
	if (location.hash === href) return;
	if (options.replace) {
		history.replaceState(null, "", href);
		window.dispatchEvent(new HashChangeEvent("hashchange"));
	} else {
		location.hash = href;
	}
}
