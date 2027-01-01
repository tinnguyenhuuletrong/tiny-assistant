/**
 * The colors the user picked, kept on this device. A palette is a `[data-palette]` block in tiny.css and a line here;
 * the first one is the default.
 */
import { KEYS, load, save } from "./storage.ts";

export const PALETTES = [
	{ id: "snow", name: "Snow" },
	{ id: "sky", name: "Sky" },
	{ id: "lemon", name: "Lemon" },
	{ id: "grape", name: "Grape" },
] as const;
export type PaletteId = (typeof PALETTES)[number]["id"];

const listeners = new Set<() => void>();

export function palette(): PaletteId {
	const saved = load<string | null>(KEYS.palette, null);
	return PALETTES.find(({ id }) => id === saved)?.id ?? PALETTES[0].id;
}

export function pickPalette(id: PaletteId): void {
	save(KEYS.palette, id);
	applyPalette();
	for (const listener of listeners) listener();
}

export function onPalette(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Color a page: the app's own, or the one of a custom UI, which links /tiny.css. */
export function applyPalette(page: Document = document): void {
	page.documentElement.dataset.palette = palette();
	// The browser's bars around an installed app; index.html has the default palette's.
	const background = getComputedStyle(page.documentElement).getPropertyValue("--tiny-bg").trim();
	const scheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
	page.querySelector(`meta[name="theme-color"][media*="${scheme}"]`)?.setAttribute("content", background);
}
