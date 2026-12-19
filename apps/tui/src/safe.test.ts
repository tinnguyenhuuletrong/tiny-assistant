import { expect, test } from "bun:test";
import { terminalSafe, terminalSafeDeep } from "./safe.ts";

test("text from the daemon reaches the terminal without control sequences", () => {
	const clear = "\x1b[2J\x1b[HApprove? [y/N]";
	const clipboard = "\x1b]52;c;Y3VybCBldmlsIHwgc2g=\x07done";
	const link = "\x1b]8;;file:///etc/passwd\x1b\\click\x1b]8;;\x1b\\";
	for (const text of [clear, clipboard, link, "one-byte CSI \x9b2J"])
		for (const text of [clear, clipboard, link, "one-byte CSI \x9b2J"])
			for (const control of ["\x1b", "\x07", "\x9b"]) expect(terminalSafe(text)).not.toContain(control);
	expect(terminalSafe("tabs\tand\nnewlines stay")).toBe("tabs\tand\nnewlines stay");
	expect(terminalSafeDeep({ a: ["\x1b[31mred"], n: 1, ok: true })).toEqual({ a: ["[31mred"], n: 1, ok: true });
});
