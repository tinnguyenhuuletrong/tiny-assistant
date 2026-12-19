import { client } from "./client.ts";

/**
 * Follow the client: `listener` runs after every change it sees (the server state, the connection, a session's view),
 * at most once per frame. Views compare what they read with what they drew (each is a new object only when it
 * changed) and redraw only then. Returns the unsubscribe.
 */
export function watchClient(listener: () => void): () => void {
	let pending = false;
	return client.subscribe(() => {
		if (pending) return;
		pending = true;
		requestAnimationFrame(() => {
			pending = false;
			listener();
		});
	});
}
