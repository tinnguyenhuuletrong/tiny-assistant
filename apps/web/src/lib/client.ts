import { AssistantClient } from "@tiny/core";
import { KEYS, load, save } from "./storage.ts";

/**
 * The web app carries no token: the daemon keeps it in an HttpOnly cookie (set by `/?token=…` or `signIn`), which the
 * browser sends with every request, the WebSocket, and each `<img>` and link. A token in a URL would end up in the
 * history, the download list, and shared links.
 */
export const client = new AssistantClient({ client: "web", name: "web" });

/** Signs in: the daemon checks the token and keeps it in the cookie. False when the token is wrong. */
export async function signIn(token: string): Promise<boolean> {
	const response = await fetch("/api/login", { method: "POST", headers: { authorization: `Bearer ${token}` } });
	return response.ok;
}

// Earlier versions kept the token in localStorage: trade it for the cookie once, and forget it.
const legacy = load<string | null>(KEYS.token, null);
if (legacy) {
	save(KEYS.token, null);
	void signIn(legacy).then((ok) => {
		if (ok) location.reload();
	});
}
