/**
 * Markdown with GFM, math, and highlighted code, as a string of HTML. Models write the text, and it becomes the page's
 * HTML, so nothing in it may act: raw HTML is dropped, every other text is escaped, and links take only safe protocols.
 */
import hljs from "highlight.js/lib/common";
import katex from "katex";
import { Marked, Renderer, type Tokens } from "marked";

const SAFE_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;

/**
 * A link to a file: `file://…`, an absolute path, or a relative one (`docs/notes.md`), as models write them. Not a
 * web address, an in-page anchor, or a URL with any other scheme.
 */
function filePath(href: string): string | undefined {
	if (href.startsWith("file://")) return href;
	if (!href || href.startsWith("#") || href.startsWith("//") || href.startsWith("?")) return undefined;
	const colon = href.indexOf(":");
	const slash = href.indexOf("/");
	if (colon !== -1 && (slash === -1 || colon < slash)) return undefined; // has a scheme
	try {
		return decodeURIComponent(href);
	} catch {
		return href;
	}
}

function safeUrl(value: string): string {
	const colon = value.indexOf(":");
	const question = value.indexOf("?");
	const hash = value.indexOf("#");
	const slash = value.indexOf("/");
	if (
		colon === -1 ||
		(slash !== -1 && colon > slash) ||
		(question !== -1 && colon > question) ||
		(hash !== -1 && colon > hash) ||
		SAFE_PROTOCOL.test(value.slice(0, colon))
	)
		return value;
	return "";
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
/** Prose may hold entities (`&copy;`), which stay. */
const escapeProse = (text: string) =>
	text.replace(/&(?!(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][\da-z]*);)|[<>"']/gi, (char) => ESCAPES[char]!);

/** A URL as an attribute. Entities other than `&amp;` stay unread: `javascript&colon;` must not become a protocol. */
const urlAttribute = (url: string) => escape(url.replaceAll("&amp;", "&"));

const titleAttribute = (title: string | null | undefined) => (title ? ` title="${escapeProse(title)}"` : "");

type MathToken = Tokens.Generic & { tex: string; display: boolean };

const renderMath = (token: Tokens.Generic) => {
	const { tex, display } = token as MathToken;
	const html = katex.renderToString(tex, { displayMode: display, strict: "ignore", throwOnError: false });
	return display ? `${html}\n` : html;
};

const mathToken = (type: string, match: RegExpExecArray | null, display: boolean): MathToken | undefined =>
	match ? { type, raw: match[0], tex: (match[1] ?? match[2])!.trim(), display } : undefined;

/** Formulas on lines of their own: `$$…$$` and `\[…\]`. */
const mathBlock = {
	name: "mathBlock",
	level: "block" as const,
	start: (src: string) => /^ {0,3}(?:\$\$|\\\[)/m.exec(src)?.index,
	tokenizer: (src: string) =>
		mathToken(
			"mathBlock",
			/^ {0,3}(?:\$\$((?:(?!\$\$)[\s\S])+)\$\$|\\\[((?:(?!\\\])[^`])+)\\\])[ \t]*(?:\n|$)/.exec(src),
			true,
		),
	renderer: renderMath,
};

/** Formulas in a line. A single `$` counts only where it cannot be money: "$5 and $6" has none. */
const mathInline = {
	name: "mathInline",
	level: "inline" as const,
	start: (src: string) => /\$|\\[([]/.exec(src)?.index,
	tokenizer: (src: string) =>
		mathToken("mathInline", /^(?:\$\$((?:(?!\$\$)[\s\S])+)\$\$|\\\[((?:(?!\\\])[^`])+)\\\])/.exec(src), true) ??
		mathToken(
			"mathInline",
			/^(?:\$(?![\s$])((?:\\[\s\S]|[^$\\])*?)(?<!\s)\$(?![\d$])|\\\(((?:(?!\\\))[^`])+)\\\))/.exec(src),
			false,
		),
	renderer: renderMath,
};

const marked = new Marked({
	gfm: true,
	extensions: [mathBlock, mathInline],
	renderer: {
		html: () => "",
		// Marked leaves text inside a raw `<code>` or `<pre>` unescaped.
		text(token) {
			return "tokens" in token && token.tokens ? this.parser.parseInline(token.tokens) : escapeProse(token.text);
		},
		code({ text, lang }) {
			const language = /^\S*/.exec(lang ?? "")![0];
			const known = language && hljs.getLanguage(language);
			const code = known ? hljs.highlight(text, { language, ignoreIllegals: true }).value : escape(text);
			return `<div class="code-block"><div class="code-block-head"><span class="mono">${escape(language || "text")}</span></div><pre class="scroll-thin"><code${known ? ' class="hljs"' : ""}>${code}\n</code></pre></div>\n`;
		},
		list(list) {
			const tag = list.ordered ? "ol" : "ul";
			const start = list.ordered && list.start !== 1 ? ` start="${Number(list.start)}"` : "";
			const tasks = list.items.some((item) => item.task) ? ' class="contains-task-list"' : "";
			return `<${tag}${start}${tasks}>\n${list.items.map((item) => this.listitem(item)).join("")}</${tag}>\n`;
		},
		listitem(item) {
			return `<li${item.task ? ' class="task-list-item"' : ""}>${this.parser.parse(item.tokens)}</li>\n`;
		},
		table(token) {
			return `<div class="table-wrap scroll-thin">${Renderer.prototype.table.call(this, token)}</div>\n`;
		},
		link({ href, title, tokens }) {
			// A file opens from the chat's folder: the message list knows the chat (see `openFileLinks`).
			const file = filePath(href);
			const target = file
				? `href="#" data-file="${escape(file)}" class="file-link"`
				: `href="${urlAttribute(safeUrl(href))}"`;
			return `<a ${target}${titleAttribute(title)} target="_blank" rel="noopener noreferrer">${this.parser.parseInline(tokens)}</a>`;
		},
		image({ href, title, text }) {
			return `<img src="${urlAttribute(safeUrl(href))}" alt="${escapeProse(text)}"${titleAttribute(title)}>`;
		},
	},
});

export function markdownHtml(text: string): string {
	return marked.parse(text, { async: false });
}
