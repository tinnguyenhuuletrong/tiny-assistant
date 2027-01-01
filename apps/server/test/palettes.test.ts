// The palettes of apps/web/src/tiny.css: complete, offered in the app, and readable.
import { expect, test } from "bun:test";
import { join } from "node:path";

const web = join(import.meta.dir, "../../web/src");
const css = await Bun.file(join(web, "tiny.css")).text();
const [light = "", dark = ""] = css.split("@media (prefers-color-scheme: dark)");

/** The variables of each `[data-palette]` block. */
function palettes(part: string): Map<string, Map<string, string>> {
	const blocks = part.matchAll(/\[data-palette="(\w+)"\] \{([^}]*)\}/g);
	return new Map(
		[...blocks].map(([, id, body]) => [
			id!,
			new Map([...body!.matchAll(/--tiny-([\w-]+):\s*(#\w{6});/g)].map(([, name, color]) => [name!, color!])),
		]),
	);
}

const schemes = { light: palettes(light), dark: palettes(dark) };
const snow = schemes.light.get("snow")!;
/** A palette's color as the page has it: what a block leaves out comes from Snow. */
const color = (scheme: "light" | "dark", id: string, name: string): string =>
	schemes[scheme].get(id)?.get(name) ??
	(scheme === "dark" ? schemes.dark.get("snow")?.get(name) : undefined) ??
	snow.get(name)!;

function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map((at) => {
		const part = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
		return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(one: string, other: string): number {
	const [low, high] = [luminance(one), luminance(other)].sort((a, b) => a - b);
	return (high! + 0.05) / (low! + 0.05);
}

const TEXT_ON: Record<string, string[]> = {
	bg: ["fg", "muted", "faint"],
	surface: ["fg", "muted", "faint", "accent", "danger", "success", "warn"],
	"surface-2": ["fg", "muted"],
	"code-bg": ["fg", "muted", "faint", "danger", "success"],
	user: ["user-fg"],
	action: ["action-fg"],
	accent: ["accent-fg"],
};

test("the app offers every palette, and each sets the same colors in light and dark", async () => {
	const offered = (await Bun.file(join(web, "lib/palette.ts")).text()).matchAll(/\{ id: "(\w+)"/g);
	const ids = [...offered].map(([, id]) => id!);
	expect(ids[0]).toBe("snow");
	expect([...schemes.light.keys()].sort()).toEqual([...ids].sort());
	expect([...schemes.dark.keys()].sort()).toEqual([...ids].sort());
	const names = [...schemes.light.get("sky")!.keys()].sort();
	for (const id of ids.slice(1))
		for (const scheme of [schemes.light, schemes.dark])
			expect([id, [...scheme.get(id)!.keys()].sort()]).toEqual([id, names]);
});

test("text has a contrast of 4.5 to 1 in every palette", () => {
	const poor: string[] = [];
	for (const scheme of ["light", "dark"] as const)
		for (const id of schemes[scheme].keys())
			for (const [ground, texts] of Object.entries(TEXT_ON))
				for (const text of texts) {
					const ratio = contrast(color(scheme, id, ground), color(scheme, id, text));
					if (ratio < 4.5) poor.push(`${scheme} ${id}: ${text} on ${ground} is ${ratio.toFixed(2)}`);
				}
	expect(poor).toEqual([]);
});
