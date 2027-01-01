/** Tiny's look in the CSS variables that MCP Apps defines, so an app that uses them fits into the chat. */

/** Standard names by tiny's own (`tiny.css`, without `--tiny-`). A name after `/` is mixed with that much transparency. */
const COLORS: Record<string, string> = {
	"background-primary": "bg",
	"background-secondary": "surface",
	"background-tertiary": "surface-2",
	"background-inverse": "fg",
	"background-info": "accent/12",
	"background-danger": "danger/12",
	"background-success": "success/12",
	"background-warning": "warn/12",
	"background-disabled": "surface-2",
	"text-primary": "fg",
	"text-secondary": "muted",
	"text-tertiary": "faint",
	"text-inverse": "bg",
	"text-info": "accent",
	"text-danger": "danger",
	"text-success": "success",
	"text-warning": "warn",
	"text-disabled": "faint",
	"text-ghost": "muted",
	"border-primary": "border-strong",
	"border-secondary": "border",
	"border-tertiary": "border",
	"border-inverse": "fg",
	"border-info": "accent",
	"border-danger": "danger",
	"border-success": "success",
	"border-warning": "warn",
	"border-disabled": "border",
	"ring-primary": "accent",
	"ring-secondary": "border-strong",
	"ring-inverse": "bg",
	"ring-info": "accent",
	"ring-danger": "danger",
	"ring-success": "success",
	"ring-warning": "warn",
};

/** Size and line height in pixels. */
const FONTS: Record<string, [number, number]> = {
	"text-xs": [12, 16],
	"text-sm": [14, 20],
	"text-md": [16, 24],
	"text-lg": [18, 28],
	"heading-xs": [14, 20],
	"heading-sm": [16, 24],
	"heading-md": [18, 26],
	"heading-lg": [20, 28],
	"heading-xl": [24, 32],
	"heading-2xl": [30, 38],
	"heading-3xl": [36, 44],
};

const FIXED: Record<string, string> = {
	"--color-background-ghost": "transparent",
	"--color-border-ghost": "transparent",
	"--font-sans": 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
	"--font-mono": 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
	"--font-weight-normal": "400",
	"--font-weight-medium": "500",
	"--font-weight-semibold": "600",
	"--font-weight-bold": "700",
	"--border-radius-xs": "4px",
	"--border-radius-sm": "6px",
	"--border-radius-md": "8px",
	"--border-radius-lg": "12px",
	"--border-radius-xl": "16px",
	"--border-radius-full": "9999px",
	"--border-width-regular": "1px",
	"--shadow-hairline": "0 0 0 1px rgb(0 0 0 / 0.06)",
	"--shadow-sm": "0 1px 2px rgb(0 0 0 / 0.08)",
	"--shadow-md": "0 4px 10px rgb(0 0 0 / 0.12)",
	"--shadow-lg": "0 12px 28px rgb(0 0 0 / 0.18)",
	...Object.fromEntries(
		Object.entries(FONTS).flatMap(([name, [size, line]]) => [
			[`--font-${name}-size`, `${size}px`],
			[`--font-${name}-line-height`, `${line}px`],
		]),
	),
};

/** The colors are those of the current theme: send them again when it changes. */
export function hostStyles(): { variables: Record<string, string> } {
	const own = getComputedStyle(document.documentElement);
	const colors = Object.entries(COLORS).map(([name, source]) => {
		const [key, share] = source.split("/");
		const color = own.getPropertyValue(`--tiny-${key}`).trim();
		return [`--color-${name}`, share ? `color-mix(in srgb, ${color} ${share}%, transparent)` : color];
	});
	return { variables: { ...FIXED, ...Object.fromEntries(colors) } };
}
