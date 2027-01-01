import { startApp } from "./app.ts";
import { client } from "./lib/client.ts";
import { applyPalette } from "./lib/palette.ts";
import { followKeyboard } from "./lib/phone.ts";
import { KEYS, load } from "./lib/storage.ts";

// Reopen the last chat when the app starts without a route (e.g. launched from the home screen).
if (!location.hash || location.hash === "#" || location.hash === "#/") {
	const last = load<number | null>(KEYS.lastSession, null);
	if (typeof last === "number") history.replaceState(null, "", `#/s/${last}`);
}

applyPalette();
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyPalette());
followKeyboard();
client.connect();
const root = document.getElementById("root");
if (root) startApp(root);
