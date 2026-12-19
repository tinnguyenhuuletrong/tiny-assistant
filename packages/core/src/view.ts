/**
 * The library of a custom UI's view, served by the daemon as `/tiny.js` (docs/design/v2/custom-ui.md):
 *
 *   import { connect } from "/tiny.js";
 *   const ui = await connect();                    // the chat from the page's URL: /ui/index.html?session=12
 *   ui.watch(({ board }) => draw(board));          // now, and after every change, by you or the AI
 *   await ui.act("moveNote", { id, x, y });        // one commit; rejects with the action's error
 *
 * It is the same client and the same session feed as the web app and the TUI: the documents are `docs["ui.<name>"]`
 * of the chat's view, so there is no second copy of the state.
 */
import { AssistantClient } from "./client.ts";

export type UIDocs = Record<string, unknown>;

export type UIConnection = {
	/** The chat this view shows. */
	readonly session: number;
	/** The UI's documents now, by name. */
	docs(): UIDocs;
	/** Call `draw` now and after every change of the documents. Returns a function that stops it. */
	watch(draw: (docs: UIDocs) => void): () => void;
	/** Run an action of `state.ts`. Rejects with its error; the change itself arrives through `watch`. */
	act(name: string, args?: unknown): Promise<void>;
	close(): void;
};

const PREFIX = "ui.";

export async function connect(
	options: { session?: number; baseUrl?: string; token?: string; timeoutMs?: number } = {},
): Promise<UIConnection> {
	const session =
		options.session ??
		Number(typeof location === "undefined" ? Number.NaN : new URLSearchParams(location.search).get("session"));
	if (!Number.isInteger(session) || session <= 0) {
		throw new Error("No chat: open this page from a chat, as /ui/index.html?session=<id>");
	}
	const client = new AssistantClient({ baseUrl: options.baseUrl, token: options.token, client: "web", name: "ui" });

	const docs = (): UIDocs => {
		const all = client.views.get(session)?.value.docs ?? {};
		const mine: UIDocs = {};
		for (const [key, value] of Object.entries(all)) if (key.startsWith(PREFIX)) mine[key.slice(PREFIX.length)] = value;
		return mine;
	};

	await new Promise<void>((done, fail) => {
		const timer = setTimeout(() => finish(new Error("The chat did not load")), options.timeoutMs ?? 15_000);
		const stopState = client.subscribe(() => {
			if (client.views.has(session)) finish();
		});
		const stopErrors = client.onError((message, sessionId) => {
			if (sessionId === session) finish(new Error(message));
		});
		function finish(error?: Error) {
			clearTimeout(timer);
			stopState();
			stopErrors();
			if (error) {
				client.close();
				fail(error);
			} else done();
		}
		client.connect();
		client.follow(session);
	});

	return {
		session,
		docs,
		watch(draw) {
			let last = docs();
			draw(last);
			return client.subscribe(() => {
				const next = docs();
				const keys = new Set([...Object.keys(last), ...Object.keys(next)]);
				// The feed replaces a document's object only when it changed: compare by reference.
				if ([...keys].some((key) => last[key] !== next[key])) {
					last = next;
					draw(next);
				}
			});
		},
		act: (name, args) => client.act(session, name, args),
		close: () => client.close(),
	};
}
