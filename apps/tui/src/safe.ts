/**
 * Text from the daemon (tool output, model text, workflow logs, titles) can hold terminal control sequences: a fetched
 * page or a tool's output could clear the screen and draw a fake prompt, set the clipboard (OSC 52), or add links the
 * terminal opens itself (OSC 8). The TUI shows that text without them; its own colors are added afterwards.
 */

/** C0 controls except tab and newline, DEL, and C1 controls (ESC starts every sequence; 0x9b is a one-byte CSI). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function terminalSafe(text: string): string {
	return text.replace(CONTROLS, "");
}

/** `value` with every string in it made terminal-safe: for display items and other data from the daemon. */
export function terminalSafeDeep<T>(value: T): T {
	if (typeof value === "string") return terminalSafe(value) as T;
	if (Array.isArray(value)) return value.map(terminalSafeDeep) as T;
	if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, terminalSafeDeep(item)])) as T;
	}
	return value;
}
