import { defineTool, num, obj, opt, str } from "tiny-assistant/define";

/** At most this much of a body is read, whatever the page sends: enough for `max_chars` of text after its markup. */
function byteLimit(maxChars: number): number {
	return Math.min(10_000_000, Math.max(1_000_000, maxChars * 8));
}

/** The first `limit` bytes of the body, as text; the rest is not read. */
async function readUpTo(response: Response, limit: number): Promise<{ text: string; cut: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) return { text: "", cut: false };
	const chunks: Uint8Array[] = [];
	let size = 0;
	let cut = false;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
		if (size >= limit) {
			cut = true;
			await reader.cancel();
			break;
		}
	}
	const bytes = new Uint8Array(Math.min(size, limit));
	let at = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, bytes.length - at);
		bytes.set(part, at);
		at += part.length;
		if (at >= bytes.length) break;
	}
	return { text: new TextDecoder().decode(bytes), cut };
}

/** Drops script, style, noscript, and svg blocks in one pass: an unclosed one drops the rest of the page. */
function dropBlocks(html: string): string {
	// Searched in the original text: lowercasing can change its length, and positions would drift.
	const open = /<(script|style|noscript|svg)\b/gi;
	let out = "";
	let at = 0;
	for (let match = open.exec(html); match; match = open.exec(html)) {
		out += html.slice(at, match.index);
		const close = new RegExp(`</${match[1]}`, "gi");
		close.lastIndex = open.lastIndex;
		const found = close.exec(html);
		if (!found) return out;
		const end = html.indexOf(">", found.index);
		at = end === -1 ? html.length : end + 1;
		open.lastIndex = at;
	}
	return out + html.slice(at);
}

/** HTML as readable text. Every pass is linear, so a hostile page cannot make it slow. */
export function htmlText(html: string): string {
	return dropBlocks(html)
		.replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
		.replace(/<[^<>]*>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Fetch a URL and return its text (HTML is reduced to readable text). */
export default defineTool({
	name: "web_fetch",
	description: "Fetch a web page or API URL and return its content as text. Use for reading docs, articles, JSON APIs.",
	parameters: obj({
		url: str({ description: "Absolute http(s) URL" }),
		max_chars: opt(num({ description: "Truncate the result to this many characters (default 20000)" })),
	}),
	replay: "safe",
	async execute(args, _api, context) {
		const response = await fetch(args.url, {
			headers: { "user-agent": "tiny-assistant/0.1 (+self-hosted)" },
			signal: context.abortSignal
				? AbortSignal.any([context.abortSignal, AbortSignal.timeout(30_000)])
				: AbortSignal.timeout(30_000),
			redirect: "follow",
		});
		const type = response.headers.get("content-type") ?? "";
		const max = args.max_chars ?? 20_000;
		const read = await readUpTo(response, byteLimit(max));
		const text = type.includes("html") ? htmlText(read.text) : read.text;
		const body =
			text.length > max
				? `${text.slice(0, max)}\n…(truncated, ${read.cut ? "more than " : ""}${text.length} chars total)`
				: read.cut
					? `${text}\n…(truncated: the page is larger than tiny reads)`
					: text;
		return {
			output: [{ type: "text", text: `HTTP ${response.status} ${type}\n\n${body}` }],
			isError: !response.ok,
		};
	},
});
